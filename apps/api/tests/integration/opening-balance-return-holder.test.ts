import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialIssueHelpers } from './support/material-issue-helpers.ts';
import { materialReceiptHelpers } from './support/material-receipt-helpers.ts';
import { materialRequestHelpers } from './support/material-request-helpers.ts';
import { materialReturnHelpers } from './support/material-return-helpers.ts';
import { openingBalanceHelpers } from './support/opening-balance-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';

const DAY = 86_400_000;

// F013-T3 (#335): a Material Return without a Material Request as the fourth holder an Opening Balance confirmation or
// correction names, after an Opening Balance, a Material Receipt and a Material Issue, and an As-of Date kept before the
// Material Return Date of each of its Return Lines in effect, Usable or Unusable (#332 Q11, Q29, story 88; start
// decision 7576221664 R8, SQ1), through the composed application with real PostgreSQL (Seam A). The order tests are in
// opening-balance-return-holder-order.test.ts.
describe('Opening Balance holders with a Material Return without a Material Request (Seam A - F013-T3)', () => {
  let api: ApiHarness;
  let requester: Actor;
  let officer: Actor;
  let readonly: Actor;
  let ream: string;
  // The application's today runs ten days after the real one, past every date the tests name.
  const clock = () => new Date(Date.now() + 10 * DAY);
  const today = () => bangkokDate(clock());

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const { item, created, requestOf, allow } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
  const { requestableIn, add } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));
  const receipts = materialReceiptHelpers(() => ({ api, officer, reader: readonly }));
  const openingBalances = openingBalanceHelpers(() => ({ api, officer, reader: readonly }));
  const { issued } = materialIssueHelpers(() => ({ api, officer, issueDate: today() }));
  const { takenBack, givenBack, returnContextOf } = materialReturnHelpers(() => ({ api, officer, returnDate: today() }));

  const tableCount = async (table: string): Promise<number> => (await api.pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;
  const counts = async () => ({
    opening_balance_lines: await tableCount('opening_balance_lines'),
    stock_movements: await tableCount('stock_movements'),
    opening_balance_history: await tableCount('opening_balance_history'),
  });

  // A Stock Material counted in รีม: its id and name.
  const stockMaterial = async () => {
    const name = `กระดาษ ${crypto.randomUUID().slice(0, 8)}`;
    const id = await materials.created({ name, base_unit: { unit_id: ream, whole_number_only: false } });
    return { id, name };
  };

  // A Material Return without a Material Request of `quantity` รีม of `material`, Usable or not, on `returnDate`: its id
  // and Return Number.
  const takenBackOn = async (material: string, returnDate: string, isUsable = true, quantity = '5') => {
    const { material_return_id: id, return_number: number } = await takenBack('คืนจากงานก่อนใช้ระบบ', [[material, isUsable, quantity, ream]], { returnDate });
    return { id, number };
  };

  // Hands over `quantity` รีม of `material` today on a Material Request allowed in full: the Material Issue as
  // `{ id, number }` and the Material Request with its Issue Line.
  const handedOver = async (material: string, quantity = '1') => {
    const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
    expect((await add(requestable, material)).statusCode).toBe(200);
    const { material_request_id: requestId } = await created([item(requestable, quantity)]);
    const [requestedItem] = (await requestOf(requestId)).requested_items.map(({ id: itemId }: any) => itemId) as string[];
    expect((await allow(requestId, requestedItem, [[material, quantity]])).statusCode).toBe(200);
    const { material_issue_id: id, issue_number: number } = await issued(requestId, [[requestedItem, material, quantity]]);
    const lineId = (await returnContextOf(requestId)).issue_lines[0].id as string;
    return { id, number, requestId, lineId };
  };

  // The problem naming the Material Return `materialReturn` as what holds the Stock Material `material` of the line
  // `field` (SQ1: named by it, whatever its lines move).
  const heldByReturn = (field: string, material: { id: string; name: string }, materialReturn: { id: string; number: string }) => ({
    field,
    code: 'STOCK_MATERIAL_HELD',
    stock_material: { id: material.id, name: material.name },
    message: `${field} names ${material.name}, a Stock Material named by Material Return ${materialReturn.number} in effect`,
    in_effect_material_return: { material_return_id: materialReturn.id, return_number: materialReturn.number },
  });
  const heldByIssue = (field: string, material: { id: string; name: string }, issue: { id: string; number: string }) => ({
    field,
    code: 'STOCK_MATERIAL_HELD',
    stock_material: { id: material.id, name: material.name },
    message: `${field} names ${material.name}, a Stock Material with a Stock Movement in effect, from Material Issue ${issue.number}`,
    in_effect_material_issue: { material_issue_id: issue.id, issue_number: issue.number },
  });
  const heldByReceipt = (field: string, material: { id: string; name: string }, receipt: { id: string; number: string }) => ({
    field,
    code: 'STOCK_MATERIAL_HELD',
    stock_material: { id: material.id, name: material.name },
    message: `${field} names ${material.name}, a Stock Material with a Stock Movement in effect, from Material Receipt ${receipt.number}`,
    in_effect_material_receipt: { material_receipt_id: receipt.id, receipt_number: receipt.number },
  });
  const heldByBalance = (field: string, material: { id: string; name: string }, openingBalance: { id: string; number: string }) => ({
    field,
    code: 'STOCK_MATERIAL_HELD',
    stock_material: { id: material.id, name: material.name },
    message: `${field} names ${material.name}, a Stock Material with a Stock Movement in effect, from Opening Balance ${openingBalance.number}`,
    in_effect_opening_balance: { opening_balance_id: openingBalance.id, opening_balance_number: openingBalance.number },
  });

  // R8: the problem of an As-of Date moved onto or after the Material Return Date `date` of `materialReturn`.
  const returnOnAsOf = (field: string, material: { id: string; name: string }, materialReturn: { id: string; number: string }, date: string) => ({
    field,
    code: 'AS_OF_DATE_NOT_BEFORE_RECORD',
    stock_material: { id: material.id, name: material.name },
    record_date: date,
    message: `${field} names ${material.name}, whose Material Return ${materialReturn.number} of ${date} is in effect: as_of_date must be before it`,
    in_effect_material_return: { material_return_id: materialReturn.id, return_number: materialReturn.number },
  });

  // A correction refused as NOT_CORRECTABLE for exactly `problems`, with nothing written.
  const expectRefused = async (id: string, change: (payload: any) => void, problems: Record<string, unknown>[]) => {
    const balance = await openingBalances.openingBalanceOf(id);
    const before = await counts();
    const payload = openingBalances.correctionAsRead(balance);
    change(payload);
    const res = await openingBalances.correct(id, payload);
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toEqual({
      statusCode: 409,
      code: 'NOT_CORRECTABLE',
      error: 'NOT_CORRECTABLE',
      message: `The Opening Balance cannot be corrected: ${problems.map(({ message }) => message).join('; ')}`,
      problems,
    });
    expect(await counts()).toEqual(before);
    expect(await openingBalances.openingBalanceOf(id)).toEqual(balance);
  };

  // A correction of the Opening Balance `id` changed by `change`, accepted.
  const expectCorrected = async (id: string, change: (payload: any) => void) => {
    const payload = openingBalances.correctionAsRead(await openingBalances.openingBalanceOf(id));
    change(payload);
    const res = await openingBalances.correct(id, payload);
    expect(res.statusCode, res.body).toBe(200);
  };

  beforeAll(async () => {
    api = await startApiHarness({ clock });
    requester = await api.actor('requester_balance_return', 'REQUESTER');
    officer = await api.actor('officer_balance_return', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_balance_return', 'READ_ONLY');
    ream = await materials.unitNamed('รีม');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  describe('a confirmation of a Stock Material a Material Return without a Material Request names (Q29, R8, SQ1)', () => {
    it('names the Material Return of the lowest Return Number, for a Usable line, and for an Unusable line that moved no stock', async () => {
      const usable = await stockMaterial();
      const unusable = await stockMaterial();
      const first = await takenBackOn(usable.id, '2026-10-10');
      await takenBackOn(usable.id, '2026-10-01');
      const broken = await takenBackOn(unusable.id, '2026-10-10', false);
      expect((await materials.materialOf(unusable.id)).current_stock).toBeNull();
      const id = await openingBalances.draft(openingBalances.complete([openingBalances.line(usable.id, ream, '1'), openingBalances.line(unusable.id, ream, '1')]));
      const before = await counts();

      const res = await openingBalances.confirm(id, 1);

      const problems = [heldByReturn('lines[0].stock_material_id', usable, first), heldByReturn('lines[1].stock_material_id', unusable, broken)];
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json()).toEqual({
        statusCode: 409,
        code: 'NOT_CONFIRMABLE',
        error: 'NOT_CONFIRMABLE',
        message: `The Opening Balance cannot be confirmed: ${problems.map(({ message }) => message).join('; ')}`,
        problems,
      });
      expect(await counts()).toEqual(before);
    });

    it('names, in that order, another Opening Balance, then a Material Receipt, then a Material Issue before a Material Return', async () => {
      const opened = await stockMaterial();
      const received = await stockMaterial();
      const handed = await stockMaterial();
      const balance = await openingBalances.confirmed([openingBalances.line(opened.id, ream, '10')]);
      const receipt = await receipts.received([receipts.line(received.id, ream, '10')]);
      for (const material of [opened.id, received.id, handed.id]) {
        await takenBackOn(material, '2026-10-20');
      }
      // A Material Issue of what came back alone: no Opening Balance or Material Receipt before it.
      const issue = await handedOver(handed.id);
      await handedOver(opened.id);
      await handedOver(received.id);
      const id = await openingBalances.draft(
        openingBalances.complete([openingBalances.line(opened.id, ream, '1'), openingBalances.line(received.id, ream, '1'), openingBalances.line(handed.id, ream, '1')])
      );

      const res = await openingBalances.confirm(id, 1);

      expect(res.statusCode, res.body).toBe(409);
      const held = [
        heldByBalance('lines[0].stock_material_id', opened, balance),
        heldByReceipt('lines[1].stock_material_id', received, receipt),
        heldByIssue('lines[2].stock_material_id', handed, issue),
      ];
      expect(res.json()).toMatchObject({ code: 'NOT_CONFIRMABLE', message: `The Opening Balance cannot be confirmed: ${held.map(({ message }) => message).join('; ')}` });
      expect(res.json().problems).toEqual(held);
    });
  });

  describe('a correction of a line on a Stock Material a Material Return without a Material Request names (Q29, R8)', () => {
    it('refuses a quantity changed and a line added, naming the Material Return; a change of another field is accepted', async () => {
      const paper = await stockMaterial();
      const pens = await stockMaterial();
      const balance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
      const paperReturn = await takenBackOn(paper.id, '2026-10-20');
      const pensReturn = await takenBackOn(pens.id, '2026-10-20', false);

      await expectRefused(balance.id, (payload) => (payload.lines[0].quantity = '12'), [heldByReturn('lines[0].stock_material_id', paper, paperReturn)]);
      await expectRefused(balance.id, (payload) => payload.lines.push({ stock_material_id: pens.id, unit_id: ream, quantity: '1', note: null }), [
        heldByReturn('lines[1].stock_material_id', pens, pensReturn),
      ]);
      await expectCorrected(balance.id, (payload) => (payload.lines[0].note = 'ชั้นสอง'));
    });

    it('keeps the As-of Date before the Material Return Date of each such Return Line, Unusable too, naming the earliest, after the Material Receipt\'s and the Material Issue\'s problems; the day before is accepted', async () => {
      const paper = await stockMaterial();
      const toner = await stockMaterial();
      const balance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10'), openingBalances.line(toner.id, ream, '10')]);
      const receipt = await receipts.received([receipts.line(paper.id, ream, '1')]);
      const issue = await handedOver(paper.id);
      const paperReturn = await takenBackOn(paper.id, '2026-11-10', false);
      await takenBackOn(toner.id, '2026-10-15', false);
      // A later Return Number on an earlier date: the earliest is named.
      const tonerReturn = await takenBackOn(toner.id, '2026-10-12');

      await expectRefused(balance.id, (payload) => (payload.as_of_date = today()), [
        {
          field: 'lines[0].stock_material_id',
          code: 'AS_OF_DATE_NOT_BEFORE_RECORD',
          stock_material: paper,
          record_date: '2026-11-01',
          message: `lines[0].stock_material_id names ${paper.name}, whose Material Receipt ${receipt.number} of 2026-11-01 is in effect: as_of_date must be before it`,
          in_effect_material_receipt: { material_receipt_id: receipt.id, receipt_number: receipt.number },
        },
        {
          field: 'lines[0].stock_material_id',
          code: 'AS_OF_DATE_NOT_BEFORE_RECORD',
          stock_material: paper,
          record_date: today(),
          message: `lines[0].stock_material_id names ${paper.name}, whose Material Issue ${issue.number} of ${today()} is in effect: as_of_date must be before it`,
          in_effect_material_issue: { material_issue_id: issue.id, issue_number: issue.number },
        },
        returnOnAsOf('lines[0].stock_material_id', paper, paperReturn, '2026-11-10'),
        returnOnAsOf('lines[1].stock_material_id', toner, tonerReturn, '2026-10-12'),
      ]);
      await expectRefused(balance.id, (payload) => (payload.as_of_date = '2026-10-12'), [returnOnAsOf('lines[1].stock_material_id', toner, tonerReturn, '2026-10-12')]);
      await expectCorrected(balance.id, (payload) => (payload.as_of_date = '2026-10-11'));
    });

    it('names no Material Return of a Material Request: an As-of Date moved onto its date names only its Material Issue', async () => {
      const paper = await stockMaterial();
      const balance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
      const issue = await handedOver(paper.id, '2');
      await givenBack(issue.requestId, [[issue.lineId, true, '1', ream]], { returnDate: today() });

      await expectRefused(balance.id, (payload) => (payload.as_of_date = today()), [
        {
          field: 'lines[0].stock_material_id',
          code: 'AS_OF_DATE_NOT_BEFORE_RECORD',
          stock_material: paper,
          record_date: today(),
          message: `lines[0].stock_material_id names ${paper.name}, whose Material Issue ${issue.number} of ${today()} is in effect: as_of_date must be before it`,
          in_effect_material_issue: { material_issue_id: issue.id, issue_number: issue.number },
        },
      ]);
    });
  });
});
