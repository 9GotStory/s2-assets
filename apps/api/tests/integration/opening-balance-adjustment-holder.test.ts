import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialReceiptHelpers } from './support/material-receipt-helpers.ts';
import { openingBalanceHelpers } from './support/opening-balance-helpers.ts';
import { stockAdjustmentHelpers } from './support/stock-adjustment-helpers.ts';

const DAY = 86_400_000;

// F013-T8 (#340): a Stock Adjustment as the sixth holder an Opening Balance confirmation or correction names, after an
// Opening Balance, a Material Receipt, a Material Issue, a Material Return without a Material Request and a
// Replacement, and an As-of Date kept before the date of each Stock Adjustment in effect (#332 Q11, Q29; start decision
// 7937158409 R13), through the composed application with real PostgreSQL (Seam A). That a Replacement is named before it
// is in opening-balance-replacement-holder.test.ts; the order tests are in opening-balance-adjustment-holder-order.test.ts.
describe('Opening Balance holders with a Stock Adjustment (Seam A - F013-T8)', () => {
  let api: ApiHarness;
  let officer: Actor;
  let readonly: Actor;
  let ream: string;
  // The application's today runs ten days after the real one, past every date the tests name.
  const clock = () => new Date(Date.now() + 10 * DAY);
  const today = () => bangkokDate(clock());
  const daysBefore = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) - days * DAY).toISOString().slice(0, 10);

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const receipts = materialReceiptHelpers(() => ({ api, officer, reader: readonly }));
  const openingBalances = openingBalanceHelpers(() => ({ api, officer, reader: readonly }));
  const { adjusted, stockAdjustmentOf, voided, voidAdjustment } = stockAdjustmentHelpers(() => ({ api, officer, adjustmentDate: today() }));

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

  // A Stock Adjustment of one line, `direction` of `quantity` รีม of `material` on `date`: as `{ id, number }`.
  const adjustedOf = async (material: string, direction: 'INCREASE' | 'DECREASE', quantity: string, date?: string) => {
    const { stock_adjustment_id: id, adjustment_number: number } = await adjusted([[material, direction, quantity, ream]], { date });
    return { id, number };
  };

  // The problem naming the Stock Adjustment `adjustment` as what holds the Stock Material `material` of the line `field`.
  const heldByAdjustment = (field: string, material: { id: string; name: string }, adjustment: { id: string; number: string }) => ({
    field,
    code: 'STOCK_MATERIAL_HELD',
    stock_material: { id: material.id, name: material.name },
    message: `${field} names ${material.name}, a Stock Material with a Stock Movement in effect, from Stock Adjustment ${adjustment.number}`,
    in_effect_stock_adjustment: { stock_adjustment_id: adjustment.id, adjustment_number: adjustment.number },
  });
  // The problem of an As-of Date moved onto or after the date `date` of `adjustment`.
  const adjustmentOnAsOf = (field: string, material: { id: string; name: string }, adjustment: { id: string; number: string }, date: string) => ({
    field,
    code: 'AS_OF_DATE_NOT_BEFORE_RECORD',
    stock_material: { id: material.id, name: material.name },
    record_date: date,
    message: `${field} names ${material.name}, whose Stock Adjustment ${adjustment.number} of ${date} is in effect: as_of_date must be before it`,
    in_effect_stock_adjustment: { stock_adjustment_id: adjustment.id, adjustment_number: adjustment.number },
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

  // A Draft of one line of each of `lines`: its id.
  const draftOf = (lines: { id: string }[]) => openingBalances.draft(openingBalances.complete(lines.map((material) => openingBalances.line(material.id, ream, '1'))));

  // The confirmation of the Draft `id` refused as NOT_CONFIRMABLE for exactly `problems`, with nothing written.
  const expectNotConfirmable = async (id: string, problems: Record<string, unknown>[]) => {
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
  };

  beforeAll(async () => {
    api = await startApiHarness({ clock });
    officer = await api.actor('officer_balance_adjustment', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_balance_adjustment', 'READ_ONLY');
    ream = await materials.unitNamed('รีม');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  describe('a confirmation of a Stock Material a Stock Adjustment names (Q11, Q29, R13)', () => {
    it('names the Stock Adjustment of the lowest Adjustment Number with a line in effect on it, a เพิ่ม or a ลด, when only Stock Adjustments hold it, and confirms once each is voided', async () => {
      const paper = await stockMaterial();
      // เพิ่ม 5, ลด 2, เพิ่ม 2: voiding the first leaves exactly nothing, and then the ลด is the lowest in effect.
      const first = await adjustedOf(paper.id, 'INCREASE', '5');
      const taken = await adjustedOf(paper.id, 'DECREASE', '2');
      const last = await adjustedOf(paper.id, 'INCREASE', '2');
      const id = await draftOf([paper]);

      await expectNotConfirmable(id, [heldByAdjustment('lines[0].stock_material_id', paper, first)]);
      await voided(first.id);
      await expectNotConfirmable(id, [heldByAdjustment('lines[0].stock_material_id', paper, taken)]);
      await voided(taken.id);
      await expectNotConfirmable(id, [heldByAdjustment('lines[0].stock_material_id', paper, last)]);
      await voided(last.id);

      const res = await openingBalances.confirm(id, 1);

      expect(res.statusCode, res.body).toBe(200);
    });

    it('is not held by a Stock Adjustment in effect whose line on it is voided, while the Stock Material of its other line is', async () => {
      const paper = await stockMaterial();
      const pens = await stockMaterial();
      const { stock_adjustment_id: adjustmentId, adjustment_number: number } = await adjusted([
        [paper.id, 'INCREASE', '1', ream],
        [pens.id, 'INCREASE', '1', ream],
      ]);
      const page = await stockAdjustmentOf(adjustmentId);
      await voided(adjustmentId, { lineIds: [page.lines[0].id] });
      expect(await stockAdjustmentOf(adjustmentId)).toMatchObject({ is_voided: false });

      await expectNotConfirmable(await draftOf([paper, pens]), [heldByAdjustment('lines[1].stock_material_id', pens, { id: adjustmentId, number })]);
      const res = await openingBalances.confirm(await draftOf([paper]), 1);

      expect(res.statusCode, res.body).toBe(200);
    });

    it('names a Material Receipt before a Stock Adjustment', async () => {
      const paper = await stockMaterial();
      await adjustedOf(paper.id, 'INCREASE', '5');
      const receipt = await receipts.received([receipts.line(paper.id, ream, '2')]);

      await expectNotConfirmable(await draftOf([paper]), [
        {
          field: 'lines[0].stock_material_id',
          code: 'STOCK_MATERIAL_HELD',
          stock_material: paper,
          message: `lines[0].stock_material_id names ${paper.name}, a Stock Material with a Stock Movement in effect, from Material Receipt ${receipt.number}`,
          in_effect_material_receipt: { material_receipt_id: receipt.id, receipt_number: receipt.number },
        },
      ]);
    });
  });

  describe('a correction of a line on a Stock Material a Stock Adjustment names (Q11, Q29, R13)', () => {
    it('refuses a quantity changed, naming the Stock Adjustment, and accepts it once the Stock Adjustment is voided', async () => {
      const paper = await stockMaterial();
      const balance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
      const adjustment = await adjustedOf(paper.id, 'DECREASE', '1');

      await expectRefused(balance.id, (payload) => (payload.lines[0].quantity = '12'), [heldByAdjustment('lines[0].stock_material_id', paper, adjustment)]);
      await voided(adjustment.id);
      await expectCorrected(balance.id, (payload) => (payload.lines[0].quantity = '12'));
    });

    it('refuses a new line on a Stock Material only a Stock Adjustment holds, naming it, and accepts it once the Stock Adjustment is voided', async () => {
      const paper = await stockMaterial();
      const pens = await stockMaterial();
      const balance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
      const adjustment = await adjustedOf(pens.id, 'INCREASE', '3');
      const added = (payload: any) => payload.lines.push(openingBalances.line(pens.id, ream, '4'));

      await expectRefused(balance.id, added, [heldByAdjustment('lines[1].stock_material_id', pens, adjustment)]);
      await voided(adjustment.id);
      await expectCorrected(balance.id, added);
    });

    it('keeps the As-of Date before the date of each Stock Adjustment in effect, naming the earliest, the lowest Adjustment Number on that date; the day before is accepted, and the date itself once each is voided', async () => {
      const paper = await stockMaterial();
      const balance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
      const yesterday = daysBefore(today(), 1);
      // Recorded in turn: one dated today, then two dated yesterday. The earliest date is named, not the lowest number.
      const onToday = await adjustedOf(paper.id, 'INCREASE', '1', today());
      const first = await adjustedOf(paper.id, 'DECREASE', '1', yesterday);
      const second = await adjustedOf(paper.id, 'INCREASE', '2', yesterday);
      const field = 'lines[0].stock_material_id';

      await expectRefused(balance.id, (payload) => (payload.as_of_date = today()), [adjustmentOnAsOf(field, paper, first, yesterday)]);
      await expectRefused(balance.id, (payload) => (payload.as_of_date = yesterday), [adjustmentOnAsOf(field, paper, first, yesterday)]);
      await expectCorrected(balance.id, (payload) => (payload.as_of_date = daysBefore(today(), 2)));
      await voided(first.id);
      await expectRefused(balance.id, (payload) => (payload.as_of_date = yesterday), [adjustmentOnAsOf(field, paper, second, yesterday)]);
      await voided(second.id);
      await expectCorrected(balance.id, (payload) => (payload.as_of_date = yesterday));
      await expectRefused(balance.id, (payload) => (payload.as_of_date = today()), [adjustmentOnAsOf(field, paper, onToday, today())]);
      expect((await voidAdjustment(onToday.id)).statusCode).toBe(200);
      await expectCorrected(balance.id, (payload) => (payload.as_of_date = today()));
    });
  });
});
