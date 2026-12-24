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
import { replacementHelpers } from './support/replacement-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';
import { stockAdjustmentHelpers } from './support/stock-adjustment-helpers.ts';

const DAY = 86_400_000;

// F013-T5 (#337): a Replacement as the fifth holder an Opening Balance confirmation or correction names, after an Opening
// Balance, a Material Receipt, a Material Issue and a Material Return without a Material Request, and an As-of Date kept
// before the Replacement Date of each Replacement in effect (#332 Q29; start decision 7676604337 R12), through the
// composed application with real PostgreSQL (Seam A). The order tests are in opening-balance-replacement-holder-order.test.ts.
describe('Opening Balance holders with a Replacement (Seam A - F013-T5)', () => {
  let api: ApiHarness;
  let requester: Actor;
  let officer: Actor;
  let readonly: Actor;
  let ream: string;
  // The application's today runs ten days after the real one, past every date the tests name.
  const clock = () => new Date(Date.now() + 10 * DAY);
  const today = () => bangkokDate(clock());
  const dayBefore = (date: string) => new Date(Date.parse(`${date}T00:00:00Z`) - DAY).toISOString().slice(0, 10);

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const { item, created, requestOf, allow } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
  const { requestableIn, add } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));
  const receipts = materialReceiptHelpers(() => ({ api, officer, reader: readonly }));
  const openingBalances = openingBalanceHelpers(() => ({ api, officer, reader: readonly }));
  const { issued } = materialIssueHelpers(() => ({ api, officer, issueDate: today() }));
  const { takenBack, givenBack, returnContextOf } = materialReturnHelpers(() => ({ api, officer, returnDate: today() }));
  const { replaced, voidReplacement } = replacementHelpers(() => ({ api, officer, replacementDate: today() }));
  const adjustments = stockAdjustmentHelpers(() => ({ api, officer, adjustmentDate: today() }));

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

  // Hands out `quantity` รีม of `material` today in a Replacement, in place of 2 รีม of another Stock Material that was
  // handed over and came back ใช้ต่อไม่ได้, `material` a Compatible Stock Material of its Requestable Material: the
  // Replacement as `{ id, number }`.
  const replacedWith = async (material: string, quantity = '1') => {
    const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
    const handed = await stockMaterial();
    await receipts.received([receipts.line(handed.id, ream, '2')]);
    expect((await add(requestable, handed.id)).statusCode).toBe(200);
    expect((await add(requestable, material)).statusCode).toBe(200);
    const { material_request_id: requestId } = await created([item(requestable, '2')]);
    const [requestedItem] = (await requestOf(requestId)).requested_items.map(({ id: itemId }: any) => itemId) as string[];
    expect((await allow(requestId, requestedItem, [[handed.id, '2']])).statusCode).toBe(200);
    await issued(requestId, [[requestedItem, handed.id, '2']]);
    const issueLineId = (await returnContextOf(requestId)).issue_lines[0].id as string;
    const { material_return_id: returnId } = await givenBack(requestId, [[issueLineId, false, '2', ream]]);
    const returnLineId = (await api.get(officer, `/material-returns/${returnId}`)).json().lines[0].id as string;
    const { replacement_id: id, replacement_number: number } = await replaced(returnId, [[returnLineId, material, quantity, ream]]);
    return { id, number };
  };

  // The problem naming the Replacement `replacement` as what holds the Stock Material `material` of the line `field`.
  const heldByReplacement = (field: string, material: { id: string; name: string }, replacement: { id: string; number: string }) => ({
    field,
    code: 'STOCK_MATERIAL_HELD',
    stock_material: { id: material.id, name: material.name },
    message: `${field} names ${material.name}, a Stock Material with a Stock Movement in effect, from Replacement ${replacement.number}`,
    in_effect_replacement: { replacement_id: replacement.id, replacement_number: replacement.number },
  });
  // R12: the problem of an As-of Date moved onto or after the Replacement Date `date` of `replacement`.
  const replacementOnAsOf = (field: string, material: { id: string; name: string }, replacement: { id: string; number: string }, date: string) => ({
    field,
    code: 'AS_OF_DATE_NOT_BEFORE_RECORD',
    stock_material: { id: material.id, name: material.name },
    record_date: date,
    message: `${field} names ${material.name}, whose Replacement ${replacement.number} of ${date} is in effect: as_of_date must be before it`,
    in_effect_replacement: { replacement_id: replacement.id, replacement_number: replacement.number },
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

  // A confirmation of a Draft of one line of each of `materials`, refused as NOT_CONFIRMABLE for exactly `problems`.
  const expectNotConfirmable = async (lines: { id: string }[], problems: Record<string, unknown>[]) => {
    const id = await openingBalances.draft(openingBalances.complete(lines.map((material) => openingBalances.line(material.id, ream, '1'))));
    const before = await counts();

    const res = await openingBalances.confirm(id, 1);

    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toEqual({
      statusCode: 409,
      code: 'NOT_CONFIRMABLE',
      error: 'NOT_CONFIRMABLE',
      message: `The Opening Balance cannot be confirmed: ${problems.map(({ message }) => message).join('; ')}`,
      problems,
    });
    expect(await counts()).toEqual(before);
    return id;
  };

  // No write through the API leaves a Stock Material held by a Replacement alone: what it handed out came from an
  // Opening Balance, a Material Receipt, a Material Issue or a Material Return without a Material Request, and the
  // negative-stock rule refuses the void that would take that away. This puts the state into the database directly, as
  // #312 did for a Material Issue (decision 7503946411): the Material Receipts of `material` voided as their void writes
  // them (a Reversal, the line let go of its Stock Movement and marked voided, the version raised), with no history entry.
  const plantReceiptsVoided = async (material: string) => {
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
      [material]
    );
  };

  beforeAll(async () => {
    api = await startApiHarness({ clock });
    requester = await api.actor('requester_balance_replacement', 'REQUESTER');
    officer = await api.actor('officer_balance_replacement', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_balance_replacement', 'READ_ONLY');
    ream = await materials.unitNamed('รีม');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  describe('a confirmation of a Stock Material a Replacement hands out (Q29, R12)', () => {
    it('names a Material Return without a Material Request before a Replacement', async () => {
      const paper = await stockMaterial();
      const { material_return_id: returnId, return_number: returnNumber } = await takenBack('คืนจากงานก่อนใช้ระบบ', [[paper.id, true, '5', ream]]);
      await replacedWith(paper.id);

      await expectNotConfirmable(
        [paper],
        [
          {
            field: 'lines[0].stock_material_id',
            code: 'STOCK_MATERIAL_HELD',
            stock_material: paper,
            message: `lines[0].stock_material_id names ${paper.name}, a Stock Material named by Material Return ${returnNumber} in effect`,
            in_effect_material_return: { material_return_id: returnId, return_number: returnNumber },
          },
        ]
      );
    });

    it('names the Replacement of the lowest Replacement Number when only Replacements hold it, and confirms once each is voided (planted state)', async () => {
      const paper = await stockMaterial();
      await receipts.received([receipts.line(paper.id, ream, '10')]);
      const first = await replacedWith(paper.id, '1');
      const second = await replacedWith(paper.id, '2');
      await plantReceiptsVoided(paper.id);
      expect((await materials.materialOf(paper.id)).current_stock).toBe('-3');

      const id = await expectNotConfirmable([paper], [heldByReplacement('lines[0].stock_material_id', paper, first)]);
      expect((await voidReplacement(first.id)).statusCode).toBe(200);
      await expectNotConfirmable([paper], [heldByReplacement('lines[0].stock_material_id', paper, second)]);
      expect((await voidReplacement(second.id)).statusCode).toBe(200);

      const res = await openingBalances.confirm(id, 1);

      expect(res.statusCode, res.body).toBe(200);
    });

    it('names a Replacement before a Stock Adjustment recorded before it, and the Stock Adjustment once the Replacement is voided (planted state; F013-T8, #340 R13)', async () => {
      const paper = await stockMaterial();
      await receipts.received([receipts.line(paper.id, ream, '10')]);
      const { stock_adjustment_id: adjustmentId, adjustment_number: adjustmentNumber } = await adjustments.adjusted([[paper.id, 'INCREASE', '1', ream]]);
      const replacement = await replacedWith(paper.id, '1');
      await plantReceiptsVoided(paper.id);
      expect((await materials.materialOf(paper.id)).current_stock).toBe('0');

      const id = await expectNotConfirmable([paper], [heldByReplacement('lines[0].stock_material_id', paper, replacement)]);
      expect((await voidReplacement(replacement.id)).statusCode).toBe(200);
      await expectNotConfirmable(
        [paper],
        [
          {
            field: 'lines[0].stock_material_id',
            code: 'STOCK_MATERIAL_HELD',
            stock_material: paper,
            message: `lines[0].stock_material_id names ${paper.name}, a Stock Material with a Stock Movement in effect, from Stock Adjustment ${adjustmentNumber}`,
            in_effect_stock_adjustment: { stock_adjustment_id: adjustmentId, adjustment_number: adjustmentNumber },
          },
        ]
      );
      await adjustments.voided(adjustmentId);

      const res = await openingBalances.confirm(id, 1);

      expect(res.statusCode, res.body).toBe(200);
    });
  });

  describe('a correction of a line on a Stock Material a Replacement hands out (Q29, R12)', () => {
    it('refuses a quantity changed, naming the Replacement, and accepts it once the Replacement is voided', async () => {
      const paper = await stockMaterial();
      const balance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
      const replacement = await replacedWith(paper.id);

      await expectRefused(balance.id, (payload) => (payload.lines[0].quantity = '12'), [heldByReplacement('lines[0].stock_material_id', paper, replacement)]);
      expect((await voidReplacement(replacement.id)).statusCode).toBe(200);
      await expectCorrected(balance.id, (payload) => (payload.lines[0].quantity = '12'));
    });

    it('keeps the As-of Date before the Replacement Date of each Replacement in effect, naming the lowest Replacement Number on that date; the day before is accepted, and the date itself once each is voided', async () => {
      const paper = await stockMaterial();
      const balance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
      const first = await replacedWith(paper.id);
      const second = await replacedWith(paper.id);

      await expectRefused(balance.id, (payload) => (payload.as_of_date = today()), [replacementOnAsOf('lines[0].stock_material_id', paper, first, today())]);
      await expectCorrected(balance.id, (payload) => (payload.as_of_date = dayBefore(today())));
      expect((await voidReplacement(first.id)).statusCode).toBe(200);
      await expectRefused(balance.id, (payload) => (payload.as_of_date = today()), [replacementOnAsOf('lines[0].stock_material_id', paper, second, today())]);
      expect((await voidReplacement(second.id)).statusCode).toBe(200);
      await expectCorrected(balance.id, (payload) => (payload.as_of_date = today()));
    });
  });
});
