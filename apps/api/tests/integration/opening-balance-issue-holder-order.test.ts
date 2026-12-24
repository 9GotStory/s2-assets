import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { lockHelpers } from './support/lock-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialIssueHelpers } from './support/material-issue-helpers.ts';
import { materialRequestHelpers } from './support/material-request-helpers.ts';
import { materialReturnHelpers } from './support/material-return-helpers.ts';
import { openingBalanceHelpers } from './support/opening-balance-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';

const DAY = 86_400_000;

// F012-T8 (#312): the order of an Opening Balance correction against a Material Issue of the same Stock Material (Q22;
// start decision 7503732674, lock plan O1–O3; F013-T10, #341 start decision 8001415070, O1 and O3–O5). Each test holds
// the Stock Material's row lock, queues a write of a Material Issue and then the correction behind it on independent
// connections, and expects the correction to read what that write left: before it, the correction would pass. An Opening
// Balance confirm behind a Material Issue names an Opening Balance or a Material Receipt in either order, and a Material
// Issue behind an Opening Balance correction is T1's rule: neither is a pair here (SQ4).
describe('Opening Balance holders with a Material Issue, order (Seam A - F012-T8, F013-T10)', () => {
  let api: ApiHarness;
  let requester: Actor;
  let officer: Actor;
  let readonly: Actor;
  let ream: string;
  const clock = () => new Date(Date.now() + 10 * DAY);
  const today = () => bangkokDate(clock());
  const yesterday = () => new Date(Date.parse(`${today()}T00:00:00Z`) - DAY).toISOString().slice(0, 10);

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const { item, created, requestOf, allow } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
  const { requestableIn, add } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));
  const openingBalances = openingBalanceHelpers(() => ({ api, officer, reader: readonly }));
  const { issue, materialIssueOf, correctIssue } = materialIssueHelpers(() => ({ api, officer, issueDate: today() }));
  const { givenBack } = materialReturnHelpers(() => ({ api, officer, returnDate: today() }));
  const { whileHolding, untilWaiting } = lockHelpers(() => ({ api }));

  type Answer = { statusCode: number; json: () => any };

  // The Material Issue, not yet sent, of `quantity` รีม of `stockMaterial` on `issueDate`, through a Material Request
  // allowed in full from it.
  const issuing = async (stockMaterial: string, quantity = '8', issueDate = today()): Promise<() => Promise<Answer>> => {
    const requestable = await requestableIn(ream);
    expect((await add(requestable, stockMaterial)).statusCode).toBe(200);
    const { material_request_id: id } = await created([item(requestable, quantity)]);
    const [requestedItem] = (await requestOf(id)).requested_items.map(({ id: itemId }: any) => itemId) as string[];
    expect((await allow(id, requestedItem, [[stockMaterial, quantity]])).statusCode).toBe(200);
    const { version } = await requestOf(id);
    return () => issue(id, [[requestedItem, stockMaterial, quantity]], { version, issueDate });
  };

  // The one Issue Line of the Material Issue `id`, and its Material Request.
  const issueLineOf = async (id: string): Promise<{ requestId: string; lineId: string }> => {
    const { material_request_id: requestId, lines } = await materialIssueOf(id);
    return { requestId, lineId: lines[0].id };
  };

  // INSUFFICIENT_STOCK of `material` alone, in รีม.
  const insufficient = (material: { id: string; name: string }, currentStock: string, taken: string, shortfall: string) => ({
    statusCode: 409,
    code: 'INSUFFICIENT_STOCK',
    error: 'INSUFFICIENT_STOCK',
    message: `The write would leave Current Stock below nothing: ${material.name} short by ${shortfall} รีม`,
    shortfalls: [{ stock_material_id: material.id, name: material.name, current_stock: currentStock, taken, shortfall, base_unit: { unit_id: ream, name: 'รีม' } }],
  });

  // Runs the write of a Material Issue `issued` on `stockMaterial` held locked, then `write` queued behind it: once the
  // hold goes, the first commits and `write` reads what it left.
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

  it('O1: a correction lowering the quantity of a line waits for a Material Issue and then is refused with the stock it left', async () => {
    const paper = await inReams();
    const openingBalance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
    const issued = await issuing(paper.id);
    const correction = await correctionOf(openingBalance.id, (payload) => (payload.lines[0].quantity = '7'));

    const [first, res] = await writeAfterIssue(paper.id, issued, () => openingBalances.correct(openingBalance.id, correction));

    expect(first.statusCode).toBe(201);
    expect(res.json()).toEqual(insufficient(paper, '2', '3', '1'));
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
        code: 'AS_OF_DATE_NOT_BEFORE_RECORD',
        stock_material: { id: paper.id, name: paper.name },
        record_date: today(),
        message: `lines[0].stock_material_id names ${paper.name}, whose Material Issue ${number} of ${today()} is in effect: as_of_date must be before it`,
        in_effect_material_issue: { material_issue_id: issueId, issue_number: number },
      })
    );
  });

  it('O3: a correction moving a line off its Stock Material waits for a Material Issue of it and then is refused with the stock it left', async () => {
    const paper = await inReams();
    const free = await inReams();
    const openingBalance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
    const issued = await issuing(paper.id);
    const correction = await correctionOf(openingBalance.id, (payload) => (payload.lines[0].stock_material_id = free.id));

    const [first, res] = await writeAfterIssue(paper.id, issued, () => openingBalances.correct(openingBalance.id, correction));

    expect(first.statusCode).toBe(201);
    expect(res.json()).toEqual(insufficient(paper, '2', '10', '8'));
  });

  // 10 รีม opened, 6 handed over yesterday and back ใช้ต่อได้ today: yesterday ends at 4 รีม, or 1 once the Material Issue
  // queued first takes 3 more.
  it('O4: a correction lowering the quantity of a line waits for a Material Issue dated in the past and then is warned about the date the two make below nothing', async () => {
    const paper = await inReams();
    const openingBalance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
    const earlier = await issuing(paper.id, '6', yesterday());
    const handedOver = await earlier();
    expect(handedOver.statusCode).toBe(201);
    const { requestId, lineId } = await issueLineOf(handedOver.json().material_issue_id);
    await givenBack(requestId, [[lineId, true, '6', ream]]);
    const issued = await issuing(paper.id, '3', yesterday());
    const correction = await correctionOf(openingBalance.id, (payload) => (payload.lines[0].quantity = '8'));

    const [first, res] = await writeAfterIssue(paper.id, issued, () => openingBalances.correct(openingBalance.id, correction));

    expect(first.statusCode, JSON.stringify(first.json())).toBe(201);
    expect(res.json()).toMatchObject({
      statusCode: 409,
      code: 'NEGATIVE_RUNNING_BALANCE',
      message: `The write would make the Running Balance go below nothing at an earlier date: ${paper.name} from ${yesterday()}`,
      negative_running_balances: [{ stock_material_id: paper.id, name: paper.name, first_date: yesterday() }],
    });
  });

  // The Stock Material is held by its Material Issue of today alone: 3 รีม handed over and back ใช้ต่อได้, and their
  // Opening Balance voided. No Material Issue can take from it, so an Issue Correction makes the date the rule reads.
  it('O5: a correction adding a line waits for an Issue Correction moving the Issue Date onto the As-of Date and then is refused naming the Material Issue', async () => {
    const [paper, other] = [await inReams(), await inReams()];
    const voided = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '3')]);
    const { material_issue_id: issueId, issue_number: number } = (await (await issuing(paper.id, '3'))()).json();
    const { requestId, lineId } = await issueLineOf(issueId);
    await givenBack(requestId, [[lineId, true, '3', ream]]);
    expect((await openingBalances.voidOpeningBalance(voided.id, (await openingBalances.openingBalanceOf(voided.id)).version)).statusCode).toBe(200);
    const openingBalance = await openingBalances.confirmed([openingBalances.line(other.id, ream, '1')], { as_of_date: yesterday() });
    const correction = await correctionOf(openingBalance.id, (payload) => payload.lines.push(openingBalances.line(paper.id, ream, '3')));

    // The earlier Issue Date makes yesterday below nothing by itself, which the Issue Correction acknowledges.
    const [first, res] = await writeAfterIssue(
      paper.id,
      () => correctIssue(issueId, { header: { issue_date: yesterday() }, version: 1, extra: { acknowledge_negative_running_balance: true } }),
      () => openingBalances.correct(openingBalance.id, correction)
    );

    expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
    expect(res.json()).toEqual(
      notCorrectable({
        field: 'lines[1].stock_material_id',
        code: 'AS_OF_DATE_NOT_BEFORE_RECORD',
        stock_material: { id: paper.id, name: paper.name },
        record_date: yesterday(),
        message: `lines[1].stock_material_id names ${paper.name}, whose Material Issue ${number} of ${yesterday()} is in effect: as_of_date must be before it`,
        in_effect_material_issue: { material_issue_id: issueId, issue_number: number },
      })
    );
  });
});
