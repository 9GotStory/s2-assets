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

// F012-T8 (#312): the Material Issue as the third holder an Opening Balance confirmation or correction names (#255 Q28;
// #304 Q13, Q14), and an As-of Date kept before the Issue Date of every Material Issue in effect (Q4, Q14), through the
// composed application with real PostgreSQL (Seam A; start decision 7503732674, R1–R6, SQ1, SQ2). Every state comes
// through the API but two, each planted in the database and said so in its test (SQ2; decision 7503946411).
describe('Opening Balance holders with a Material Issue (Seam A - F012-T8)', () => {
  let api: ApiHarness;
  let requester: Actor;
  let officer: Actor;
  let readonly: Actor;
  let ream: string;
  let pack: string;
  // The application's today runs `ahead` after the real one; a test moves it to make Issue Dates on two days.
  let ahead = 10 * DAY;
  const clock = () => new Date(Date.now() + ahead);
  const today = () => bangkokDate(clock());

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const { item, created, requestOf, allow } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
  const { requestableIn, add } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));
  const receipts = materialReceiptHelpers(() => ({ api, officer, reader: readonly }));
  const openingBalances = openingBalanceHelpers(() => ({ api, officer, reader: readonly }));
  const { issued, voidIssue } = materialIssueHelpers(() => ({ api, officer, issueDate: today() }));
  const { takenBack } = materialReturnHelpers(() => ({ api, officer, returnDate: today() }));

  const tableCount = async (table: string): Promise<number> => (await api.pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;
  const counts = async () => ({
    opening_balance_lines: await tableCount('opening_balance_lines'),
    stock_movements: await tableCount('stock_movements'),
    opening_balance_history: await tableCount('opening_balance_history'),
  });

  // A Stock Material counted in รีม, with ห่อ of 2 รีม as an Alternate Unit: its id and name.
  const stockMaterial = async () => {
    const name = `กระดาษ ${crypto.randomUUID().slice(0, 8)}`;
    const id = await materials.created({ name, base_unit: { unit_id: ream, whole_number_only: false }, alternate_units: [{ unit_id: pack, conversion_factor: '2', whole_number_only: false }] });
    return { id, name };
  };

  // A Material Request for `quantity` รีม made today and allowed in full from `material`: its id and Requested Item.
  const allowed = async (material: string, quantity = '1') => {
    const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
    expect((await add(requestable, material)).statusCode).toBe(200);
    const { material_request_id: id } = await created([item(requestable, quantity)]);
    const [requestedItem] = (await requestOf(id)).requested_items.map(({ id: itemId }: any) => itemId) as string[];
    expect((await allow(id, requestedItem, [[material, quantity]])).statusCode).toBe(200);
    return { id, requestedItem };
  };

  // Hands over `quantity` รีม of `material` on `issueDate`: the Material Issue as `{ id, number }`.
  const handedOver = async (material: string, quantity = '1', issueDate = today()) => {
    const request = await allowed(material, quantity);
    const { material_issue_id: id, issue_number: number } = await issued(request.id, [[request.requestedItem, material, quantity]], { issueDate });
    return { id, number };
  };

  // The problem naming the Material Issue `issue` as what holds the Stock Material `material` of the line `field`.
  const heldByIssue = (field: string, material: { name: string }, issue: { id: string; number: string }) => ({
    field,
    message: `${field} names ${material.name}, a Stock Material with a Stock Movement in effect, from Material Issue ${issue.number}`,
    in_effect_material_issue: { material_issue_id: issue.id, issue_number: issue.number },
  });

  // The problem naming the Material Receipt `receipt`, or the Opening Balance `openingBalance`, as Feature 010 does.
  const heldByReceipt = (field: string, material: { name: string }, receipt: { id: string; number: string }) => ({
    field,
    message: `${field} names ${material.name}, a Stock Material with a Stock Movement in effect, from Material Receipt ${receipt.number}`,
    in_effect_material_receipt: { material_receipt_id: receipt.id, receipt_number: receipt.number },
  });
  const heldByBalance = (field: string, material: { name: string }, openingBalance: { id: string; number: string }) => ({
    field,
    message: `${field} names ${material.name}, a Stock Material with a Stock Movement in effect, from Opening Balance ${openingBalance.number}`,
    in_effect_opening_balance: { opening_balance_id: openingBalance.id, opening_balance_number: openingBalance.number },
  });

  // SQ1: the problem of a line moved off `material`, which the Material Issue `issue` holds.
  const movedOffIssue = (field: string, material: { name: string }, issue: { id: string; number: string }) => ({
    field,
    message: `${field} moves the line off ${material.name}, a Stock Material with a Stock Movement in effect, from Material Issue ${issue.number}`,
    in_effect_material_issue: { material_issue_id: issue.id, issue_number: issue.number },
  });

  // The Units write of `material` with its ห่อ counting `factor` รีม, answered 200.
  const packChanged = async (material: string, factor: string) => {
    const write = materials.unitsAsRead(await materials.materialOf(material));
    const res = await materials.replaceUnits(material, { ...write, alternate_units: [{ ...write.alternate_units[0], conversion_factor: factor }] });
    expect(res.statusCode, res.body).toBe(200);
  };

  // A correction refused for exactly `problems` (#231 Q25).
  const notCorrectable = (problems: Record<string, unknown>[]) => ({
    statusCode: 409,
    code: 'NOT_CORRECTABLE',
    error: 'NOT_CORRECTABLE',
    message: `The Opening Balance cannot be corrected: ${problems.map(({ message }) => message).join('; ')}`,
    problems,
  });

  // A correction of the Opening Balance `id`, as its page reads it changed by `change`: its answer.
  const correction = async (id: string, change: (payload: any) => void) => {
    const payload = openingBalances.correctionAsRead(await openingBalances.openingBalanceOf(id));
    change(payload);
    return openingBalances.correct(id, payload);
  };

  // A correction refused as NOT_CORRECTABLE for exactly `problems`, with nothing written.
  const expectRefused = async (id: string, change: (payload: any) => void, problems: Record<string, unknown>[]) => {
    const balance = await openingBalances.openingBalanceOf(id);
    const before = await counts();
    const res = await correction(id, change);
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toEqual(notCorrectable(problems));
    expect(await counts()).toEqual(before);
    expect(await openingBalances.openingBalanceOf(id)).toEqual(balance);
  };

  beforeAll(async () => {
    api = await startApiHarness({ clock });
    requester = await api.actor('requester_balance_issue', 'REQUESTER');
    officer = await api.actor('officer_balance_issue', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_balance_issue', 'READ_ONLY');
    ream = await materials.unitNamed('รีม');
    pack = await materials.unitNamed('ห่อ');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  describe('a correction of a line on a Stock Material with a Material Issue in effect (Q14, R3)', () => {
    it('refuses a quantity changed, naming the Material Issue with its id, and writes nothing', async () => {
      const paper = await stockMaterial();
      const openingBalance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
      const issue = await handedOver(paper.id);

      await expectRefused(openingBalance.id, (payload) => (payload.lines[0].quantity = '12'), [heldByIssue('lines[0].stock_material_id', paper, issue)]);
    });

    it('refuses a Unit changed and a recalculate that finds another factor, each naming its Material Issue', async () => {
      const paper = await stockMaterial();
      const pens = await stockMaterial();
      const openingBalance = await openingBalances.confirmed([openingBalances.line(paper.id, pack, '5'), openingBalances.line(pens.id, pack, '5')]);
      const paperIssue = await handedOver(paper.id);
      const pensIssue = await handedOver(pens.id);
      await packChanged(pens.id, '3');

      await expectRefused(
        openingBalance.id,
        (payload) => {
          Object.assign(payload.lines[0], { unit_id: ream, quantity: '10' });
          payload.lines[1].recalculate = true;
        },
        [heldByIssue('lines[0].stock_material_id', paper, paperIssue), heldByIssue('lines[1].stock_material_id', pens, pensIssue)]
      );
    });

    it('refuses a line moved off a Stock Material with a Material Issue in effect, naming it on that line (SQ1)', async () => {
      const paper = await stockMaterial();
      const other = await stockMaterial();
      const free = await stockMaterial();
      const openingBalance = await openingBalances.confirmed([openingBalances.line(other.id, ream, '1'), openingBalances.line(paper.id, ream, '10')]);
      const issue = await handedOver(paper.id);

      await expectRefused(openingBalance.id, (payload) => (payload.lines[1].stock_material_id = free.id), [movedOffIssue('lines[1].stock_material_id', paper, issue)]);
    });

    it('accepts a correction that leaves such a line as it was: another field, its note, and a recalculate finding the factor recorded', async () => {
      const paper = await stockMaterial();
      const openingBalance = await openingBalances.confirmed([openingBalances.line(paper.id, pack, '5')]);
      await handedOver(paper.id);

      const res = await correction(openingBalance.id, (payload) => {
        payload.source = 'ทะเบียนคุมวัสดุ';
        payload.note = 'ตรวจนับใหม่';
        payload.lines[0].note = 'ชั้นสอง';
        payload.lines[0].recalculate = true;
      });

      expect(res.statusCode, res.body).toBe(200);
      const after = await openingBalances.openingBalanceOf(openingBalance.id);
      expect(after.source).toBe('ทะเบียนคุมวัสดุ');
      expect(after.lines[0]).toMatchObject({ note: 'ชั้นสอง', quantity: '5' });
      expect((await materials.materialOf(paper.id)).current_stock).toBe('9');
    });

    it('leaves a voided line to the negative-stock rule: accepted while a later Material Receipt covers what was handed over (R4)', async () => {
      const paper = await stockMaterial();
      const other = await stockMaterial();
      const openingBalance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10'), openingBalances.line(other.id, ream, '1')]);
      await receipts.received([receipts.line(paper.id, ream, '3')]);
      await handedOver(paper.id, '3');

      const res = await correction(openingBalance.id, (payload) => {
        payload.voided_line_ids = [payload.lines[0].line_id];
        payload.lines = payload.lines.slice(1);
      });

      expect(res.statusCode, res.body).toBe(200);
      expect((await materials.materialOf(paper.id)).current_stock).toBe('0');
    });
  });

  describe('a confirmation of a Stock Material with a Stock Movement in effect (Q13, R2)', () => {
    // A confirm of a new Draft of one line of `material`, refused NOT_CONFIRMABLE for exactly `problem`, writing nothing.
    const expectNotConfirmable = async (material: { id: string }, problem: (field: string) => Record<string, unknown>) => {
      const id = await openingBalances.draft(openingBalances.complete([openingBalances.line(material.id, ream, '1')]));
      const before = await counts();
      const res = await openingBalances.confirm(id, 1);
      const expected = problem('lines[0].stock_material_id');
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json()).toEqual({ statusCode: 409, code: 'NOT_CONFIRMABLE', error: 'NOT_CONFIRMABLE', message: `The Opening Balance cannot be confirmed: ${expected.message}`, problems: [expected] });
      expect(await counts()).toEqual(before);
    };

    it('names an Opening Balance over a Material Issue', async () => {
      const paper = await stockMaterial();
      const holder = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
      await handedOver(paper.id);

      await expectNotConfirmable(paper, (field) => heldByBalance(field, paper, holder));
    });

    it('names a Material Receipt over a Material Issue', async () => {
      const paper = await stockMaterial();
      const receipt = await receipts.received([receipts.line(paper.id, ream, '10')]);
      await handedOver(paper.id);

      await expectNotConfirmable(paper, (field) => heldByReceipt(field, paper, receipt));
    });

    it('names an Opening Balance over a Material Receipt and a Material Issue', async () => {
      const paper = await stockMaterial();
      const holder = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
      await receipts.received([receipts.line(paper.id, ream, '1')]);
      await handedOver(paper.id);

      await expectNotConfirmable(paper, (field) => heldByBalance(field, paper, holder));
    });

    // The one state of Q13: no write through the API can leave a Stock Material held by a Material Issue alone, because
    // the negative-stock rule refuses the void that would do it. This test puts that state into the database directly,
    // after 5 รีม were handed over: the Material Receipt voided as its void writes it (a Reversal, the line let go of
    // its Stock Movement and marked voided, the version raised), with no history entry (SQ2).
    it('names the Material Issue of the lowest Issue Number when only Material Issues hold it (planted state)', async () => {
      const paper = await stockMaterial();
      const receipt = await receipts.received([receipts.line(paper.id, ream, '10')]);
      const first = await handedOver(paper.id, '3');
      await handedOver(paper.id, '2');
      await api.pool.query(
        `WITH reversed AS (
           INSERT INTO stock_movements (stock_material_id, kind, material_receipt_line_id, reverses_stock_movement_id, effective_date,
                                        original_quantity, original_unit_id, base_unit_id, conversion_factor, base_quantity, recorded_by)
           SELECT stock_material_id, 'REVERSAL', material_receipt_line_id, id, effective_date,
                  original_quantity, original_unit_id, base_unit_id, conversion_factor, -base_quantity, recorded_by
           FROM stock_movements WHERE stock_material_id = $1 AND kind = 'MATERIAL_RECEIPT'
           RETURNING material_receipt_line_id),
         voided AS (
           UPDATE material_receipt_lines SET stock_movement_id = NULL, is_voided = true WHERE id IN (SELECT material_receipt_line_id FROM reversed)
           RETURNING material_receipt_id)
         UPDATE material_receipts SET version = version + 1 WHERE id IN (SELECT material_receipt_id FROM voided)`,
        [paper.id]
      );
      expect((await receipts.receiptOf(receipt.id)).lines[0]).toMatchObject({ is_voided: true });
      expect((await materials.materialOf(paper.id)).current_stock).toBe('-5');

      await expectNotConfirmable(paper, (field) => heldByIssue(field, paper, first));
    });

    // No write through the API leaves a Stock Movement in effect that no Opening Balance, Material Receipt or Material
    // Issue line points at. This test puts that state into the database directly: a Material Receipt line let go of
    // its Stock Movement with no Reversal (SQ2 (a)).
    it('answers the server error only when none of the three holds it (planted state)', async () => {
      const paper = await stockMaterial();
      await receipts.received([receipts.line(paper.id, ream, '10')]);
      await api.pool.query(
        `UPDATE material_receipt_lines SET stock_movement_id = NULL
         WHERE stock_movement_id IN (SELECT id FROM stock_movements WHERE stock_material_id = $1)`,
        [paper.id]
      );
      const id = await openingBalances.draft(openingBalances.complete([openingBalances.line(paper.id, ream, '1')]));
      const before = await counts();

      const res = await openingBalances.confirm(id, 1);

      expect(res.statusCode).toBe(500);
      expect(res.json().error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected internal server error occurred.' });
      expect(await counts()).toEqual(before);
    });
  });

  describe('an As-of Date kept before the Issue Date of every Material Issue in effect (Q4, Q14, R5)', () => {
    // The problem of an As-of Date not before the Issue Date of the Material Issue `issue`.
    const notBeforeIssue = (field: string, material: { name: string }, issue: { id: string; number: string }, issueDate: string) => ({
      field,
      message: `${field} names ${material.name}, whose Material Issue ${issue.number} of ${issueDate} is in effect: as_of_date must be before it`,
      in_effect_material_issue: { material_issue_id: issue.id, issue_number: issue.number },
    });
    const dayBefore = (date: string) => new Date(Date.parse(`${date}T00:00:00Z`) - DAY).toISOString().slice(0, 10);

    it('refuses the As-of Date moved onto the Issue Date, naming the Material Issue, and accepts the day before', async () => {
      const paper = await stockMaterial();
      const openingBalance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
      const issue = await handedOver(paper.id);

      await expectRefused(openingBalance.id, (payload) => (payload.as_of_date = today()), [notBeforeIssue('lines[0].stock_material_id', paper, issue, today())]);

      const res = await correction(openingBalance.id, (payload) => (payload.as_of_date = dayBefore(today())));
      expect(res.statusCode, res.body).toBe(200);
      expect((await openingBalances.openingBalanceOf(openingBalance.id)).as_of_date).toBe(dayBefore(today()));
    });

    it('names the Material Issue of the earliest Issue Date, though another has the lower Issue Number', async () => {
      const paper = await stockMaterial();
      const openingBalance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
      const madeOn = today();
      const later = await allowed(paper.id);
      const earlier = await allowed(paper.id);
      ahead += DAY;
      try {
        // Recorded first, on the next day; then the other, dated back to the day both were made.
        const first = await issued(later.id, [[later.requestedItem, paper.id, '1']], { issueDate: today() });
        const second = await issued(earlier.id, [[earlier.requestedItem, paper.id, '1']], { issueDate: madeOn });
        expect(Number(second.issue_number)).toBeGreaterThan(Number(first.issue_number));

        await expectRefused(openingBalance.id, (payload) => (payload.as_of_date = today()), [
          notBeforeIssue('lines[0].stock_material_id', paper, { id: second.material_issue_id, number: second.issue_number }, madeOn),
        ]);
        await expectRefused(openingBalance.id, (payload) => (payload.as_of_date = madeOn), [
          notBeforeIssue('lines[0].stock_material_id', paper, { id: second.material_issue_id, number: second.issue_number }, madeOn),
        ]);
      } finally {
        ahead -= DAY;
      }
    });

    it('lists the Material Receipt first and then the Material Issue when both are on or before it', async () => {
      const paper = await stockMaterial();
      const openingBalance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
      const receipt = await receipts.received([receipts.line(paper.id, ream, '1')], { received_date: '2026-10-01' });
      const issue = await handedOver(paper.id);

      await expectRefused(openingBalance.id, (payload) => (payload.as_of_date = today()), [
        {
          field: 'lines[0].stock_material_id',
          message: `lines[0].stock_material_id names ${paper.name}, whose Material Receipt ${receipt.number} of 2026-10-01 is in effect: as_of_date must be before it`,
          in_effect_material_receipt: { material_receipt_id: receipt.id, receipt_number: receipt.number },
        },
        notBeforeIssue('lines[0].stock_material_id', paper, issue, today()),
      ]);
    });
  });

  describe('the holder a correction names: another Opening Balance, then a Material Receipt, then a Material Issue (Q14, R3)', () => {
    it('names the Material Receipt over the Material Issue, for a new line and for a changed one', async () => {
      const paper = await stockMaterial();
      const glue = await stockMaterial();
      const openingBalance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
      const paperReceipt = await receipts.received([receipts.line(paper.id, ream, '1')]);
      const glueReceipt = await receipts.received([receipts.line(glue.id, ream, '1')]);
      await handedOver(paper.id);
      await handedOver(glue.id);

      await expectRefused(
        openingBalance.id,
        (payload) => {
          payload.lines[0].quantity = '11';
          payload.lines.push(openingBalances.line(glue.id, ream, '1'));
        },
        [heldByReceipt('lines[0].stock_material_id', paper, paperReceipt), heldByReceipt('lines[1].stock_material_id', glue, glueReceipt)]
      );
    });

    it('names another Opening Balance over a Material Receipt and a Material Issue', async () => {
      const paper = await stockMaterial();
      const other = await stockMaterial();
      const openingBalance = await openingBalances.confirmed([openingBalances.line(other.id, ream, '1')]);
      const holder = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
      await receipts.received([receipts.line(paper.id, ream, '1')]);
      await handedOver(paper.id);

      await expectRefused(openingBalance.id, (payload) => payload.lines.push(openingBalances.line(paper.id, ream, '1')), [heldByBalance('lines[1].stock_material_id', paper, holder)]);
    });

    it('names another Opening Balance over a Material Issue alone', async () => {
      const paper = await stockMaterial();
      const other = await stockMaterial();
      const openingBalance = await openingBalances.confirmed([openingBalances.line(other.id, ream, '1')]);
      const holder = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
      await handedOver(paper.id);

      await expectRefused(openingBalance.id, (payload) => (payload.lines[0].stock_material_id = paper.id), [heldByBalance('lines[0].stock_material_id', paper, holder)]);
    });
  });

  // F013-T6 (#338 R6, #332 P3): a voided Material Issue, whose Stock Movements are reversed, holds nothing.
  describe('a voided Material Issue holds nothing (F013-T6 R6)', () => {
    it('accepts a changed line once the Material Issue that held its Stock Material is voided', async () => {
      const paper = await stockMaterial();
      const openingBalance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
      const issue = await handedOver(paper.id);
      await expectRefused(openingBalance.id, (payload) => (payload.lines[0].quantity = '12'), [heldByIssue('lines[0].stock_material_id', paper, issue)]);

      expect((await voidIssue(issue.id, { version: 1 })).statusCode).toBe(200);

      const res = await correction(openingBalance.id, (payload) => (payload.lines[0].quantity = '12'));
      expect(res.statusCode, res.body).toBe(200);
      expect((await materials.materialOf(paper.id)).current_stock).toBe('12');
    });

    it('accepts the As-of Date moved onto the Issue Date of a voided Material Issue', async () => {
      const paper = await stockMaterial();
      const openingBalance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
      const issue = await handedOver(paper.id);

      expect((await voidIssue(issue.id, { version: 1 })).statusCode).toBe(200);

      const res = await correction(openingBalance.id, (payload) => (payload.as_of_date = today()));
      expect(res.statusCode, res.body).toBe(200);
      expect((await openingBalances.openingBalanceOf(openingBalance.id)).as_of_date).toBe(today());
    });

    // Reached through the API, with no planted state: the Opening Balance that held the stock is voided once a Material
    // Return without a Material Request brings back what was handed over, so the Material Issue is the first holder.
    it('names on a confirmation the holder after a voided Material Issue', async () => {
      const paper = await stockMaterial();
      const holder = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
      const issue = await handedOver(paper.id, '3');
      const { material_return_id: returnId, return_number: returnNumber } = await takenBack('คืนจากงานก่อนใช้ระบบ', [[paper.id, true, '3', ream]]);
      const voided = await openingBalances.voidOpeningBalance(holder.id, (await openingBalances.openingBalanceOf(holder.id)).version);
      expect(voided.statusCode, voided.body).toBe(200);
      expect((await materials.materialOf(paper.id)).current_stock).toBe('0');
      const draft = await openingBalances.draft(openingBalances.complete([openingBalances.line(paper.id, ream, '1')]));
      const held = await openingBalances.confirm(draft, 1);
      expect(held.statusCode).toBe(409);
      expect(held.json().problems).toEqual([heldByIssue('lines[0].stock_material_id', paper, issue)]);

      expect((await voidIssue(issue.id, { version: 1 })).statusCode).toBe(200);

      const next = await openingBalances.confirm(draft, 1);
      expect(next.statusCode).toBe(409);
      expect(next.json().problems).toEqual([
        {
          field: 'lines[0].stock_material_id',
          message: `lines[0].stock_material_id names ${paper.name}, a Stock Material named by Material Return ${returnNumber} in effect`,
          in_effect_material_return: { material_return_id: returnId, return_number: returnNumber },
        },
      ]);
    });
  });
});
