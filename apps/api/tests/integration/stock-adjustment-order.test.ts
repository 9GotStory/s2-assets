import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { lockHelpers, type LockedTable } from './support/lock-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialIssueHelpers } from './support/material-issue-helpers.ts';
import { materialReceiptHelpers } from './support/material-receipt-helpers.ts';
import { materialRequestHelpers } from './support/material-request-helpers.ts';
import { openingBalanceHelpers } from './support/opening-balance-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';
import { stockAdjustmentHelpers } from './support/stock-adjustment-helpers.ts';

const DAY = 86_400_000;

// F013-T8 (#340): the order of a Stock Adjustment and of its void against the writes that change what they read (#332
// P5; start decision 7937158409, lock plan L1–L3 and L5–L15). Each test holds a row lock or another write's own
// statement, queues the other write and then the Stock Adjustment or void behind it on independent connections, and
// expects it to read what the other committed: before it, it would pass, or record the old name. The Opening Balance
// writes behind a Stock Adjustment (L4, L16–L19) are in opening-balance-adjustment-holder-order.test.ts.
describe('Stock Adjustment order (Seam A - F013-T8)', () => {
  let api: ApiHarness;
  let requester: Actor;
  let officer: Actor;
  let readonly: Actor;
  let ream: string;
  const clock = () => new Date(Date.now() + 10 * DAY);
  const today = () => bangkokDate(clock());
  const daysBefore = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) - days * DAY).toISOString().slice(0, 10);

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const { item, created, requestOf, allow } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
  const { requestableIn, add } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));
  const receipts = materialReceiptHelpers(() => ({ api, officer, reader: readonly }));
  const openingBalances = openingBalanceHelpers(() => ({ api, officer, reader: readonly }));
  const { issue } = materialIssueHelpers(() => ({ api, officer, issueDate: today() }));
  const { adjust, adjusted, stockAdjustmentOf, voidAdjustment } = stockAdjustmentHelpers(() => ({ api, officer, adjustmentDate: today() }));
  const { whileHolding, whileWriting, untilWaiting } = lockHelpers(() => ({ api }));

  type Answer = { statusCode: number; json: () => any };

  // A Stock Material counted in รีม, with the Alternate Unit `unit` at half a รีม when given: its id and name.
  const stockMaterial = async (unit?: string) => {
    const name = `กระดาษ ${crypto.randomUUID().slice(0, 8)}`;
    const id = await materials.created({
      name,
      base_unit: { unit_id: ream, whole_number_only: false },
      ...(unit === undefined ? {} : { alternate_units: [{ unit_id: unit, conversion_factor: '0.5', whole_number_only: false }] }),
    });
    return { id, name };
  };

  // The Material Issue, not yet sent, of 8 รีม of `material` through a Material Request allowed in full from it.
  const issuing = async (material: string): Promise<() => Promise<Answer>> => {
    const requestable = await requestableIn(ream);
    expect((await add(requestable, material)).statusCode).toBe(200);
    const { material_request_id: id } = await created([item(requestable, '8')]);
    const [requestedItem] = (await requestOf(id)).requested_items.map(({ id: itemId }: any) => itemId) as string[];
    expect((await allow(id, requestedItem, [[material, '8']])).statusCode).toBe(200);
    const { version } = await requestOf(id);
    return () => issue(id, [[requestedItem, material, '8']], { version });
  };

  // Runs `first` with the row `id` of `table` held locked, then `second` queued behind it: once the hold goes, `first`
  // commits and `second` reads what it left.
  const inTurn = (table: LockedTable, id: string, first: () => Promise<Answer>, second: () => Promise<Answer>) =>
    whileHolding(table, id, () => [first(), untilWaiting(table).then(second)], () => untilWaiting(table, 2));

  // A เพิ่ม of 5 รีม of `material` on `date`.
  const adding = (material: string, date: string) => () => adjust([[material, 'INCREASE', '5', ream]], { date });

  const insufficient = (material: { id: string; name: string }, currentStock: string, taken: string, shortfall: string) => ({
    statusCode: 409,
    code: 'INSUFFICIENT_STOCK',
    error: 'INSUFFICIENT_STOCK',
    message: `The write would leave Current Stock below nothing: ${material.name} short by ${shortfall} รีม`,
    shortfalls: [{ stock_material_id: material.id, name: material.name, current_stock: currentStock, taken, shortfall, base_unit: { unit_id: ream, name: 'รีม' } }],
  });

  // NOT_ADJUSTABLE for its date on the As-of Date `asOfDate` of the Opening Balance `balance` of `material`.
  const onAsOfDate = (material: { id: string; name: string }, balance: { id: string; number: string }, asOfDate: string) => {
    const message = `adjustment_date must be after the As-of Date (${asOfDate}) of Opening Balance ${balance.number} of ${material.name}`;
    return {
      statusCode: 409,
      code: 'NOT_ADJUSTABLE',
      error: 'NOT_ADJUSTABLE',
      message: `The Stock Adjustment cannot be saved: ${message}`,
      problems: [
        {
          field: 'adjustment_date',
          message,
          code: 'DATE_NOT_AFTER_OPENING_BALANCE',
          date_field: 'adjustment_date',
          stock_material: { id: material.id, name: material.name },
          in_effect_opening_balance: { opening_balance_id: balance.id, opening_balance_number: balance.number, as_of_date: asOfDate },
        },
      ],
    };
  };

  // The correction of the Opening Balance `id` as its page reads it, changed by `change`.
  const correctionOf = async (id: string, change: (payload: any) => void) => {
    const payload = openingBalances.correctionAsRead(await openingBalances.openingBalanceOf(id));
    change(payload);
    return payload;
  };

  // The facts of a Stock Adjustment's history entry of `kind`.
  const factsOf = async (id: string, kind: 'RECORDED' | 'VOIDED') =>
    (await api.pool.query('SELECT facts FROM stock_adjustment_history WHERE stock_adjustment_id = $1 AND kind = $2', [id, kind])).rows[0].facts;

  // What a Material Correction of the name writes (F008-T5), and a Unit list rename (F009-T5), held uncommitted.
  const stockMaterialRenamed = (id: string, name: string) => ({ sql: 'UPDATE stock_materials SET name = $2, version = version + 1 WHERE id = $1', params: [id, name] });
  const unitRenamed = (id: string, name: string) => ({ sql: 'UPDATE units SET name = $2, version = version + 1 WHERE id = $1', params: [id, name] });

  beforeAll(async () => {
    api = await startApiHarness({ clock });
    requester = await api.actor('requester_adjustment_order', 'REQUESTER');
    officer = await api.actor('officer_adjustment_order', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_adjustment_order', 'READ_ONLY');
    ream = await materials.unitNamed('รีม');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  describe('a Stock Adjustment waits for', () => {
    it('L1: a Material Issue of the same Stock Material, and then its ลด is refused with the stock it left', async () => {
      const paper = await stockMaterial();
      await receipts.received([receipts.line(paper.id, ream, '10')]);
      const issued = await issuing(paper.id);

      const [first, res] = await inTurn('stock_materials', paper.id, issued, () => adjust([[paper.id, 'DECREASE', '5', ream]]));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(201);
      expect(res.json()).toEqual(insufficient(paper, '2', '5', '3'));
    });

    it('L3: a Units write making its Unit Inactive, and then refuses the line in it', async () => {
      const pack = await materials.unitNamed();
      const paper = await stockMaterial(pack);
      const units = materials.unitsAsRead(await materials.materialOf(paper.id));
      const write = { ...units, alternate_units: units.alternate_units.map((unit: any) => (unit.unit_id === pack ? { ...unit, is_active: false } : unit)) };

      const [changed, res] = await inTurn('stock_materials', paper.id, () => materials.replaceUnits(paper.id, write), () => adjust([[paper.id, 'INCREASE', '1', pack]]));

      expect(changed.statusCode).toBe(200);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({
        code: 'NOT_ADJUSTABLE',
        message: 'The Stock Adjustment cannot be saved: lines[0].unit_id names a Unit that is not active on its Stock Material',
      });
      expect(res.json().problems).toEqual([{ field: 'lines[0].unit_id', message: 'lines[0].unit_id names a Unit that is not active on its Stock Material', code: 'INACTIVE_UNIT' }]);
    });

    it('L5: an Opening Balance confirmation of its Stock Material, and then refuses a date on its As-of Date', async () => {
      const paper = await stockMaterial();
      const asOfDate = daysBefore(today(), 2);
      const draft = await openingBalances.draft(openingBalances.complete([openingBalances.line(paper.id, ream, '10')], { as_of_date: asOfDate }));

      const [confirmed, res] = await inTurn('stock_materials', paper.id, () => openingBalances.confirm(draft, 1), adding(paper.id, asOfDate));

      expect(confirmed.statusCode, JSON.stringify(confirmed.json())).toBe(200);
      expect(res.json()).toEqual(onAsOfDate(paper, { id: draft, number: confirmed.json().opening_balance_number }, asOfDate));
    });

    it('L6: an Opening Balance correction moving the As-of Date onto its date, and then refuses it', async () => {
      const paper = await stockMaterial();
      const balance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
      const asOfDate = daysBefore(today(), 1);
      const correction = await correctionOf(balance.id, (payload) => (payload.as_of_date = asOfDate));

      const [corrected, res] = await inTurn('stock_materials', paper.id, () => openingBalances.correct(balance.id, correction), adding(paper.id, asOfDate));

      expect(corrected.statusCode, JSON.stringify(corrected.json())).toBe(200);
      expect(res.json()).toEqual(onAsOfDate(paper, balance, asOfDate));
    });

    it('L7: an Opening Balance correction adding a line for its Stock Material, and then refuses a date on its As-of Date', async () => {
      const paper = await stockMaterial();
      const other = await stockMaterial();
      const asOfDate = daysBefore(today(), 2);
      const balance = await openingBalances.confirmed([openingBalances.line(other.id, ream, '10')], { as_of_date: asOfDate });
      const correction = await correctionOf(balance.id, (payload) => payload.lines.push({ stock_material_id: paper.id, unit_id: ream, quantity: '1', note: null }));

      const [corrected, res] = await inTurn('stock_materials', paper.id, () => openingBalances.correct(balance.id, correction), adding(paper.id, asOfDate));

      expect(corrected.statusCode, JSON.stringify(corrected.json())).toBe(200);
      expect(res.json()).toEqual(onAsOfDate(paper, balance, asOfDate));
    });

    it('L8: an Opening Balance correction voiding the line of its Stock Material, and then records it on a date that line refused', async () => {
      const paper = await stockMaterial();
      const other = await stockMaterial();
      const asOfDate = daysBefore(today(), 2);
      const balance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10'), openingBalances.line(other.id, ream, '10')], { as_of_date: asOfDate });
      expect((await adding(paper.id, asOfDate)()).statusCode).toBe(409);
      const correction = await correctionOf(balance.id, (payload) => {
        const voided = payload.lines.find(({ stock_material_id: id }: { stock_material_id: string }) => id === paper.id);
        payload.lines = payload.lines.filter((line: unknown) => line !== voided);
        payload.voided_line_ids = [voided.line_id];
      });

      const [corrected, res] = await inTurn('stock_materials', paper.id, () => openingBalances.correct(balance.id, correction), adding(paper.id, asOfDate));

      expect(corrected.statusCode, JSON.stringify(corrected.json())).toBe(200);
      expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
      expect((await materials.materialOf(paper.id)).current_stock).toBe('5');
    });

    it('L9: the void of the Opening Balance of its Stock Material, and then records it on a date that Opening Balance refused', async () => {
      const paper = await stockMaterial();
      const asOfDate = daysBefore(today(), 2);
      const balance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')], { as_of_date: asOfDate });
      expect((await adding(paper.id, asOfDate)()).statusCode).toBe(409);
      const { version } = await openingBalances.openingBalanceOf(balance.id);

      const [voided, res] = await inTurn('stock_materials', paper.id, () => openingBalances.voidOpeningBalance(balance.id, version), adding(paper.id, asOfDate));

      expect(voided.statusCode, JSON.stringify(voided.json())).toBe(200);
      expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
      expect((await materials.materialOf(paper.id)).current_stock).toBe('5');
    });

    it('L10: a Material Correction of its Stock Material\'s name, and then records the new name', async () => {
      const paper = await stockMaterial();

      const [res] = await whileWriting(stockMaterialRenamed(paper.id, `${paper.name} ชื่อใหม่`), () => [adding(paper.id, today())()], () => untilWaiting('stock_materials'));

      expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
      expect((await factsOf(res.json().stock_adjustment_id, 'RECORDED')).lines[0].stock_material).toEqual({ id: paper.id, name: `${paper.name} ชื่อใหม่` });
    });

    it('L11: a Unit list rename, and then records the new name of the Unit it was counted in', async () => {
      const pack = await materials.unitNamed();
      const paper = await stockMaterial(pack);

      const [res] = await whileWriting(unitRenamed(pack, `ห่อ ${crypto.randomUUID().slice(0, 8)}`), () => [adjust([[paper.id, 'INCREASE', '2', pack]])], () => untilWaiting('units', 1, 'FOR SHARE'));

      expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
      const renamed = (await api.pool.query('SELECT name FROM units WHERE id = $1', [pack])).rows[0].name;
      const [line] = (await factsOf(res.json().stock_adjustment_id, 'RECORDED')).lines;
      expect([line.unit, line.base_unit]).toEqual([
        { id: pack, name: renamed },
        { id: ream, name: 'รีม' },
      ]);
    });

    it('L12: another Stock Adjustment\'s ลด of the same Stock Material, and then its ลด is refused with the stock that left', async () => {
      const paper = await stockMaterial();
      await receipts.received([receipts.line(paper.id, ream, '10')]);
      const taking = () => adjust([[paper.id, 'DECREASE', '8', ream]]);

      const [first, res] = await inTurn('stock_materials', paper.id, taking, taking);

      expect(first.statusCode, JSON.stringify(first.json())).toBe(201);
      expect(res.json()).toEqual(insufficient(paper, '2', '8', '6'));
    });
  });

  describe('a void of a Stock Adjustment waits for', () => {
    // A Stock Adjustment of a เพิ่ม of 10 รีม of a new Stock Material, in the Unit `unit` when given: its id and the
    // Stock Material.
    const added = async (unit?: string) => {
      const paper = await stockMaterial(unit);
      const { stock_adjustment_id: id } = await adjusted([[paper.id, 'INCREASE', unit === undefined ? '10' : '20', unit ?? ream]]);
      return { id, paper };
    };

    it('L2: a Material Issue of the Stock Material of its เพิ่ม, and then is refused with the stock it left', async () => {
      const { id, paper } = await added();
      const issued = await issuing(paper.id);

      const [first, res] = await inTurn('stock_materials', paper.id, issued, () => voidAdjustment(id, { version: 1 }));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(201);
      expect(res.json()).toEqual(insufficient(paper, '2', '10', '8'));
      expect(await stockAdjustmentOf(id)).toMatchObject({ version: 1, is_voided: false });
    });

    it('L13: another void of it, and then refuses the version it read as stale, with the version the first left', async () => {
      const { id } = await added();

      const [first, second] = await inTurn('stock_adjustments', id, () => voidAdjustment(id, { version: 1 }), () => voidAdjustment(id, { version: 1, reason: 'อีกคนยกเลิก' }));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      expect(second.statusCode).toBe(409);
      expect(second.json()).toMatchObject({
        code: 'STALE_BEFORE_CONFLICT',
        message: 'The Stock Adjustment changed since it was read',
        current_values: { version: 2 },
        expected_values: { version: 1 },
      });
    });

    it('L14: a Material Correction of a voided line\'s Stock Material name, and then records the new name', async () => {
      const { id, paper } = await added();

      const [res] = await whileWriting(stockMaterialRenamed(paper.id, `${paper.name} ชื่อใหม่`), () => [voidAdjustment(id, { version: 1 })], () => untilWaiting('stock_materials'));

      expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
      expect((await factsOf(id, 'VOIDED')).lines[0].stock_material).toEqual({ id: paper.id, name: `${paper.name} ชื่อใหม่` });
    });

    it('L15: a Unit list rename, and then records the new name of the Unit a voided line was counted in', async () => {
      const pack = await materials.unitNamed();
      const { id } = await added(pack);

      const [res] = await whileWriting(unitRenamed(pack, `ห่อ ${crypto.randomUUID().slice(0, 8)}`), () => [voidAdjustment(id, { version: 1 })], () => untilWaiting('units', 1, 'FOR SHARE'));

      expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
      const renamed = (await api.pool.query('SELECT name FROM units WHERE id = $1', [pack])).rows[0].name;
      const [line] = (await factsOf(id, 'VOIDED')).lines;
      expect([line.unit, line.base_unit]).toEqual([
        { id: pack, name: renamed },
        { id: ream, name: 'รีม' },
      ]);
    });
  });
});
