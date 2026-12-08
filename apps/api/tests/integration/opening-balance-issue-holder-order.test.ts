import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { lockHelpers } from './support/lock-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialIssueHelpers } from './support/material-issue-helpers.ts';
import { materialRequestHelpers } from './support/material-request-helpers.ts';
import { openingBalanceHelpers } from './support/opening-balance-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';

const DAY = 86_400_000;

// F012-T8 (#312): the order of an Opening Balance correction against a Material Issue of the same Stock Material (Q22;
// start decision 7503732674, lock plan O1–O3). Each test holds the Stock Material's row lock, queues a Material Issue
// and then the correction behind it on independent connections, and expects the correction to read the Material Issue
// it left: before it, the correction would pass. An Opening Balance confirm behind a Material Issue names an Opening
// Balance or a Material Receipt in either order, and a Material Issue behind an Opening Balance correction is T1's rule:
// neither is a pair here (SQ4).
describe('Opening Balance holders with a Material Issue, order (Seam A - F012-T8)', () => {
  let api: ApiHarness;
  let requester: Actor;
  let officer: Actor;
  let readonly: Actor;
  let ream: string;
  const clock = () => new Date(Date.now() + 10 * DAY);
  const today = () => bangkokDate(clock());

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const { item, created, requestOf, allow } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
  const { requestableIn, add } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));
  const openingBalances = openingBalanceHelpers(() => ({ api, officer, reader: readonly }));
  const { issue } = materialIssueHelpers(() => ({ api, officer, issueDate: today() }));
  const { whileHolding, untilWaiting } = lockHelpers(() => ({ api }));

  type Answer = { statusCode: number; json: () => any };

  // The Material Issue, not yet sent, of 8 รีม of `stockMaterial` through a Material Request allowed in full from it.
  const issuing = async (stockMaterial: string): Promise<() => Promise<Answer>> => {
    const requestable = await requestableIn(ream);
    expect((await add(requestable, stockMaterial)).statusCode).toBe(200);
    const { material_request_id: id } = await created([item(requestable, '8')]);
    const [requestedItem] = (await requestOf(id)).requested_items.map(({ id: itemId }: any) => itemId) as string[];
    expect((await allow(id, requestedItem, [[stockMaterial, '8']])).statusCode).toBe(200);
    const { version } = await requestOf(id);
    return () => issue(id, [[requestedItem, stockMaterial, '8']], { version });
  };

  // Runs the Material Issue `issued` on `stockMaterial` held locked, then `write` queued behind it: once the hold goes,
  // the Material Issue commits and `write` reads what it left.
  const writeAfterIssue = async (stockMaterial: string, issued: () => Promise<Answer>, write: () => Promise<Answer>) =>
    whileHolding('stock_materials', stockMaterial, () => [issued(), untilWaiting('stock_materials').then(write)], () => untilWaiting('stock_materials', 2));

  // The correction of the Opening Balance `id` as its page reads it, changed by `change`.
  const correctionOf = async (id: string, change: (payload: any) => void) => {
    const payload = openingBalances.correctionAsRead(await openingBalances.openingBalanceOf(id));
    change(payload);
    return payload;
  };

  // NOT_CORRECTABLE for exactly `problem`.
  const notCorrectable = (problem: { message: string } & Record<string, unknown>) => ({
    statusCode: 409,
    code: 'NOT_CORRECTABLE',
    error: 'NOT_CORRECTABLE',
    message: `The Opening Balance cannot be corrected: ${problem.message}`,
    problems: [problem],
  });

  const inReams = async () => {
    const name = `กระดาษ ${crypto.randomUUID().slice(0, 8)}`;
    return { id: await materials.created({ name, base_unit: { unit_id: ream, whole_number_only: false } }), name };
  };

  beforeAll(async () => {
    api = await startApiHarness({ clock });
    requester = await api.actor('requester_balance_issue_order', 'REQUESTER');
    officer = await api.actor('officer_balance_issue_order', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_balance_issue_order', 'READ_ONLY');
    ream = await materials.unitNamed('รีม');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  it('O1: a correction changing the quantity of a line waits for a Material Issue and then is refused naming it', async () => {
    const paper = await inReams();
    const openingBalance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
    const issued = await issuing(paper.id);
    const correction = await correctionOf(openingBalance.id, (payload) => (payload.lines[0].quantity = '12'));

    const [first, res] = await writeAfterIssue(paper.id, issued, () => openingBalances.correct(openingBalance.id, correction));

    expect(first.statusCode).toBe(201);
    const { material_issue_id: issueId, issue_number: number } = first.json();
    expect(res.json()).toEqual(
      notCorrectable({
        field: 'lines[0].stock_material_id',
        message: `lines[0].stock_material_id names ${paper.name}, a Stock Material with a Stock Movement in effect, from Material Issue ${number}`,
        in_effect_material_issue: { material_issue_id: issueId, issue_number: number },
      })
    );
  });

  it('O2: a correction moving the As-of Date onto the Issue Date waits for the Material Issue and then is refused naming it', async () => {
    const paper = await inReams();
    const openingBalance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
    const issued = await issuing(paper.id);
    const correction = await correctionOf(openingBalance.id, (payload) => (payload.as_of_date = today()));

    const [first, res] = await writeAfterIssue(paper.id, issued, () => openingBalances.correct(openingBalance.id, correction));

    expect(first.statusCode).toBe(201);
    const { material_issue_id: issueId, issue_number: number } = first.json();
    expect(res.json()).toEqual(
      notCorrectable({
        field: 'lines[0].stock_material_id',
        message: `lines[0].stock_material_id names ${paper.name}, whose Material Issue ${number} of ${today()} is in effect: as_of_date must be before it`,
        in_effect_material_issue: { material_issue_id: issueId, issue_number: number },
      })
    );
  });

  it('O3: a correction moving a line off its Stock Material waits for a Material Issue of it and then is refused naming it (SQ1)', async () => {
    const paper = await inReams();
    const free = await inReams();
    const openingBalance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
    const issued = await issuing(paper.id);
    const correction = await correctionOf(openingBalance.id, (payload) => (payload.lines[0].stock_material_id = free.id));

    const [first, res] = await writeAfterIssue(paper.id, issued, () => openingBalances.correct(openingBalance.id, correction));

    expect(first.statusCode).toBe(201);
    const { material_issue_id: issueId, issue_number: number } = first.json();
    expect(res.json()).toEqual(
      notCorrectable({
        field: 'lines[0].stock_material_id',
        message: `lines[0].stock_material_id moves the line off ${paper.name}, a Stock Material with a Stock Movement in effect, from Material Issue ${number}`,
        in_effect_material_issue: { material_issue_id: issueId, issue_number: number },
      })
    );
  });
});
