import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { withCapabilityAnswer } from './support/capability-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialReceiptHelpers } from './support/material-receipt-helpers.ts';
import { openingBalanceHelpers } from './support/opening-balance-helpers.ts';
import { stockAdjustmentHelpers, type AdjustmentLine } from './support/stock-adjustment-helpers.ts';

const DAY = 86_400_000;

// F013-T8 (#340): the Stock Adjustment (ปรับยอดวัสดุ), a record with a reason that Stock Materials are more or less than
// the Stock Movements say (MADJ-01, MADJ-03–MADJ-06, Q8, Q9, Q12, P2, P7, P8), through the composed application with real
// PostgreSQL (Seam A; start decision 7937158409, R1–R8, R16).
describe('Stock Adjustment (Seam A - F013-T8)', () => {
  let api: ApiHarness;
  let officer: Actor;
  let readonly: Actor;
  let ream: string;
  let pack: string;
  // The application's today runs ten days after the real one, so an As-of Date and a date fit before it.
  const clock = () => new Date(Date.now() + 10 * DAY);
  const today = () => bangkokDate(clock());
  const daysBefore = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) - days * DAY).toISOString().slice(0, 10);
  const tomorrow = () => daysBefore(today(), -1);

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const receipts = materialReceiptHelpers(() => ({ api, officer, reader: readonly }));
  const openingBalances = openingBalanceHelpers(() => ({ api, officer, reader: readonly }));
  const { adjust, adjusted, stockAdjustmentOf } = stockAdjustmentHelpers(() => ({ api, officer, adjustmentDate: today() }));

  type Answer = { statusCode: number; json: () => any };

  // A Stock Material counted in รีม, with ห่อ of 2 รีม as an Alternate Unit: its id and name.
  const stockMaterial = async (overrides: Record<string, unknown> = {}) => {
    const name = `กระดาษ ${crypto.randomUUID().slice(0, 8)}`;
    const id = await materials.created({
      name,
      base_unit: { unit_id: ream, whole_number_only: false },
      alternate_units: [{ unit_id: pack, conversion_factor: '2', whole_number_only: false }],
      ...overrides,
    });
    return { id, name };
  };

  // Such a Stock Material with `quantity` รีม received.
  const stocked = async (quantity: string) => {
    const material = await stockMaterial();
    await receipts.received([receipts.line(material.id, ream, quantity)]);
    return material;
  };

  // The Stock Material's page and its Stock Movements, oldest first, as a holder of material:view reads them.
  const stockOf = async (id: string) => ({
    material: await materials.materialOf(id),
    movements: (await api.get(readonly, `/stock-materials/${id}/stock-movements?limit=100`)).json().items,
  });

  // What a refused write must leave as it was: how many Stock Adjustments there are, and each Stock Material's stock.
  const snapshotOf = async (ids: string[]) => ({
    stock_adjustments: (await api.pool.query('SELECT count(*)::int AS n FROM stock_adjustments')).rows[0].n,
    stock: await Promise.all(ids.map(stockOf)),
  });

  // A Stock Adjustment refused with exactly `problems` (R2, SQ1), leaving `before` as it was.
  const expectNotAdjustable = async (res: Answer, ids: string[], before: unknown, problems: Record<string, unknown>[]) => {
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'NOT_ADJUSTABLE', message: `The Stock Adjustment cannot be saved: ${problems.map(({ message }) => message).join('; ')}` });
    expect(res.json().problems).toEqual(problems);
    expect(await snapshotOf(ids)).toEqual(before);
  };

  // An Opening Balance of `quantity` รีม of the Stock Material `id` as of `asOfDate`, confirmed: its id and number.
  const openedAt = (id: string, asOfDate: string, quantity = '4') => openingBalances.confirmed([openingBalances.line(id, ream, quantity)], { as_of_date: asOfDate });

  // The problem of a date on or before the As-of Date `asOfDate` of `balance`, the Opening Balance in effect of `material`.
  const onAsOf = (material: { id: string; name: string }, balance: { id: string; number: string }, asOfDate: string) => ({
    field: 'adjustment_date',
    message: `adjustment_date must be after the As-of Date (${asOfDate}) of Opening Balance ${balance.number} of ${material.name}`,
    code: 'DATE_NOT_AFTER_OPENING_BALANCE',
    date_field: 'adjustment_date',
    stock_material: { id: material.id, name: material.name },
    in_effect_opening_balance: { opening_balance_id: balance.id, opening_balance_number: balance.number, as_of_date: asOfDate },
  });

  beforeAll(async () => {
    api = await startApiHarness({ clock });
    officer = await api.actor('officer_adjustment', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_adjustment', 'READ_ONLY');
    ream = await materials.unitNamed('รีม');
    pack = await materials.unitNamed('ห่อ');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  describe('Recording one (MADJ-01, MADJ-04, MSL-04, Q8, P2)', () => {
    it('records a เพิ่ม of 1.5 ห่อ and a ลด of 2.5 รีม of two Stock Materials: its id and Adjustment Number, one ปรับยอดวัสดุ Stock Movement each on the date, +3 and -2.5 รีม, and คงเหลือ of each', async () => {
      const found = await stockMaterial();
      const spoiled = await stocked('10');
      const date = daysBefore(today(), 2);

      const res = await adjust(
        [
          [found.id, 'INCREASE', '1.5', pack],
          [spoiled.id, 'DECREASE', '2.5', ream],
        ],
        { date, reason: '  พบของเกินและของชำรุด  ', extra: { evidence_note: 'บันทึกข้อความ ที่ 12/2569' } }
      );

      expect(res.statusCode, res.body).toBe(201);
      const { stock_adjustment_id: id, adjustment_number: number, ...rest } = res.json();
      expect(rest).toEqual({});
      expect(number).toMatch(/^\d+$/);
      const added = await stockOf(found.id);
      expect(added.material.current_stock).toBe('3');
      expect(added.movements).toHaveLength(1);
      expect(added.movements[0]).toMatchObject({
        kind: 'STOCK_ADJUSTMENT',
        effective_date: date,
        original_quantity: '1.5',
        original_unit: { unit_id: pack, name: 'ห่อ' },
        conversion_factor: '2',
        base_quantity: '3',
        base_unit: { unit_id: ream, name: 'รีม' },
        balance: '3',
      });
      const taken = await stockOf(spoiled.id);
      expect(taken.material.current_stock).toBe('7.5');
      const adjustments = taken.movements.filter(({ kind }: any) => kind === 'STOCK_ADJUSTMENT');
      expect(adjustments).toHaveLength(1);
      expect(adjustments[0]).toMatchObject({ effective_date: date, original_quantity: '2.5', original_unit: { unit_id: ream, name: 'รีม' }, conversion_factor: '1', base_quantity: '-2.5' });
      expect(BigInt((await adjusted([[found.id, 'INCREASE', '1', ream]])).adjustment_number)).toBe(BigInt(number) + 1n);
      const stored = await api.pool.query(
        `SELECT trim_scale(l.base_quantity)::text AS base_quantity, m.id AS movement_id
         FROM stock_adjustment_lines l LEFT JOIN stock_movements m ON m.id = l.stock_movement_id AND m.stock_adjustment_line_id = l.id
         WHERE l.stock_adjustment_id = $1 ORDER BY l.position`,
        [id]
      );
      expect(stored.rows).toEqual([
        { base_quantity: '3', movement_id: added.movements[0].id },
        { base_quantity: '-2.5', movement_id: adjustments[0].id },
      ]);
    });

    it('records its RECORDED entry at version 1 with the reason, the evidence note and each line\'s Stock Material, Unit and Base Unit names', async () => {
      const found = await stockMaterial();
      const spoiled = await stocked('10');
      const date = daysBefore(today(), 1);

      const { stock_adjustment_id: id, adjustment_number: number } = await adjusted(
        [
          [spoiled.id, 'DECREASE', '2', pack],
          [found.id, 'INCREASE', '0.25', ream],
        ],
        { date, reason: 'น้ำรั่วใส่ชั้นวาง', extra: { evidence_note: '  รูปถ่ายในแฟ้มพัสดุ  ' } }
      );

      const { rows } = await api.pool.query(`SELECT version, facts, reason, recorded_by FROM stock_adjustment_history WHERE stock_adjustment_id = $1`, [id]);
      const lineIds = (await api.pool.query('SELECT id FROM stock_adjustment_lines WHERE stock_adjustment_id = $1 ORDER BY position', [id])).rows.map((row: any) => row.id);
      expect(rows).toEqual([
        {
          version: 1,
          reason: null,
          recorded_by: officer.id,
          facts: {
            adjustment_number: number,
            adjustment_date: date,
            reason: 'น้ำรั่วใส่ชั้นวาง',
            evidence_note: 'รูปถ่ายในแฟ้มพัสดุ',
            lines: [
              {
                line_id: lineIds[0],
                position: 0,
                stock_material: { id: spoiled.id, name: spoiled.name },
                direction: 'DECREASE',
                quantity: '2',
                unit: { id: pack, name: 'ห่อ' },
                base_unit: { id: ream, name: 'รีม' },
                conversion_factor: '2',
                base_quantity: '-4',
              },
              {
                line_id: lineIds[1],
                position: 1,
                stock_material: { id: found.id, name: found.name },
                direction: 'INCREASE',
                quantity: '0.25',
                unit: { id: ream, name: 'รีม' },
                base_unit: { id: ream, name: 'รีม' },
                conversion_factor: '1',
                base_quantity: '0.25',
              },
            ],
          },
        },
      ]);
    });

    it('takes a เพิ่ม of a Stock Material with no stock and no record before it, and a เพิ่ม and a ลด of Inactive ones (MC-14, Q12)', async () => {
      const fresh = await stockMaterial();
      const inactive = await stocked('2');
      const emptied = await stocked('3');
      for (const { id } of [inactive, emptied]) {
        expect((await materials.inactivate(id, { expected_version: (await materials.materialOf(id)).version })).statusCode).toBe(200);
      }

      // The ลด is dated before the stock it takes off came in: it carries the Negative Running Balance acknowledgement
      // (F013-T9 #342 R8).
      await adjusted(
        [
          [fresh.id, 'INCREASE', '1000', ream],
          [inactive.id, 'INCREASE', '3', pack],
          [emptied.id, 'DECREASE', '3', ream],
        ],
        { date: daysBefore(today(), 400), extra: { acknowledge_negative_running_balance: true } }
      );

      expect((await stockOf(fresh.id)).material).toMatchObject({ current_stock: '1000' });
      expect((await stockOf(inactive.id)).material).toMatchObject({ current_stock: '8', is_active: false });
      expect((await stockOf(emptied.id)).material).toMatchObject({ current_stock: '0', is_active: false });
    });
  });

  describe('Rules when it is saved (NOT_ADJUSTABLE, MADJ-06, MC-06, MC-08, Q8, Q9, P8; R2, R3)', () => {
    it('requires its reason: absent or blank is refused, 2000 characters are taken, more is refused with 400, as a control character is; the evidence note is optional, blank kept as none, with the same limit', async () => {
      const material = await stockMaterial();
      const before = await snapshotOf([material.id]);
      const lines: AdjustmentLine[] = [[material.id, 'INCREASE', '1', ream]];
      const required = [{ field: 'reason', message: 'reason is required', code: 'REQUIRED' }];

      await expectNotAdjustable(await adjust(lines, { reason: null }), [material.id], before, required);
      await expectNotAdjustable(await adjust(lines, { reason: '   ' }), [material.id], before, required);
      // Each 400 carries the one problem it names (#371 R2).
      const tooLong = { code: 'TOO_LONG', max_length: 2000 };
      for (const [label, options, message, problem] of [
        ['a reason of 2001 characters', { reason: 'ห'.repeat(2001) }, 'reason must be at most 2000 characters', { field: 'reason', ...tooLong }],
        ['a reason with a control character', { reason: 'เหตุผล\u0007' }, 'reason must not contain control characters', { field: 'reason', code: 'CONTROL_CHARACTERS' }],
        ['an evidence note of 2001 characters', { extra: { evidence_note: 'ฐ'.repeat(2001) } }, 'evidence_note must be at most 2000 characters', { field: 'evidence_note', ...tooLong }],
        ['an evidence note with a control character', { extra: { evidence_note: 'หลักฐาน\u0007' } }, 'evidence_note must not contain control characters', { field: 'evidence_note', code: 'CONTROL_CHARACTERS' }],
      ] as const) {
        const res = await adjust(lines, options);
        expect(res.statusCode, label).toBe(400);
        expect(res.json(), label).toMatchObject({ code: 'VALIDATION_FAILED', message });
        expect(res.json().problems, label).toEqual([{ ...problem, message }]);
      }
      expect(await snapshotOf([material.id])).toEqual(before);

      const longest = await adjusted(lines, { reason: 'ห'.repeat(2000), extra: { evidence_note: 'ฐ'.repeat(2000) } });
      expect(await stockAdjustmentOf(longest.stock_adjustment_id)).toMatchObject({ reason: 'ห'.repeat(2000), evidence_note: 'ฐ'.repeat(2000) });
      const blank = await adjusted(lines, { extra: { evidence_note: '   ' } });
      expect((await stockAdjustmentOf(blank.stock_adjustment_id)).evidence_note).toBeNull();
      const none = await adjusted(lines);
      expect((await stockAdjustmentOf(none.stock_adjustment_id)).evidence_note).toBeNull();
    });

    it('keeps the date no later than today, and after the As-of Date of the Opening Balance in effect of each Stock Material it names, the day after each accepted (Q8, MSL-07)', async () => {
      const early = await stockMaterial();
      const late = await stockMaterial();
      const open = await stockMaterial();
      const earlyBalance = await openedAt(early.id, daysBefore(today(), 5));
      const lateBalance = await openedAt(late.id, daysBefore(today(), 3));
      const ids = [early.id, late.id, open.id];
      const before = await snapshotOf(ids);
      const lines: AdjustmentLine[] = [
        [open.id, 'INCREASE', '1', ream],
        [early.id, 'DECREASE', '1', ream],
        [late.id, 'INCREASE', '1', ream],
      ];

      await expectNotAdjustable(await adjust(lines, { date: tomorrow() }), ids, before, [
        { field: 'adjustment_date', message: `adjustment_date must not be after today (${today()}, Asia/Bangkok)`, code: 'AFTER_TODAY', today: today() },
      ]);
      // On the later Stock Material's As-of Date, only it refuses; on the earlier's, both do, once each, in line order.
      await expectNotAdjustable(await adjust(lines, { date: daysBefore(today(), 3) }), ids, before, [onAsOf(late, lateBalance, daysBefore(today(), 3))]);
      await expectNotAdjustable(await adjust(lines, { date: daysBefore(today(), 5) }), ids, before, [
        onAsOf(early, earlyBalance, daysBefore(today(), 5)),
        onAsOf(late, lateBalance, daysBefore(today(), 3)),
      ]);

      await adjusted(lines, { date: daysBefore(today(), 2) });
      await adjusted([[open.id, 'INCREASE', '1', ream]], { date: today() });
      expect((await stockOf(early.id)).material.current_stock).toBe('3');
      expect((await stockOf(late.id)).material.current_stock).toBe('5');
      expect((await stockOf(open.id)).material.current_stock).toBe('2');
    });

    it('sets no bound from an Opening Balance that is not in effect: a Draft, a voided one, or none (R3)', async () => {
      const drafted = await stockMaterial();
      const voided = await stockMaterial();
      await openingBalances.draft(openingBalances.complete([openingBalances.line(drafted.id, ream, '4')], { as_of_date: daysBefore(today(), 3) }));
      const balance = await openedAt(voided.id, daysBefore(today(), 3));
      const lines: AdjustmentLine[] = [
        [drafted.id, 'INCREASE', '1', ream],
        [voided.id, 'INCREASE', '2', ream],
      ];
      const before = await snapshotOf([drafted.id, voided.id]);
      await expectNotAdjustable(await adjust(lines, { date: daysBefore(today(), 3) }), [drafted.id, voided.id], before, [onAsOf(voided, balance, daysBefore(today(), 3))]);
      expect((await openingBalances.voidOpeningBalance(balance.id, (await openingBalances.openingBalanceOf(balance.id)).version)).statusCode).toBe(200);

      await adjusted(lines, { date: daysBefore(today(), 6) });

      expect((await stockOf(drafted.id)).material.current_stock).toBe('1');
      expect((await stockOf(voided.id)).material.current_stock).toBe('2');
    });

    it('refuses no line, a Stock Material that is not one, and a Stock Material named again, เพิ่ม or ลด (story 72)', async () => {
      const material = await stocked('5');
      const other = await stockMaterial();
      const ids = [material.id, other.id];
      const before = await snapshotOf(ids);
      const stranger = crypto.randomUUID();
      const again = { code: 'REPEATED_ADJUSTED_STOCK_MATERIAL', repeated_line: 1, stock_material: { id: material.id, name: material.name } };

      await expectNotAdjustable(await adjust([]), ids, before, [{ field: 'lines', message: 'lines must hold at least one line', code: 'NO_LINE' }]);
      await expectNotAdjustable(await adjust([[stranger, 'INCREASE', '1', ream]]), ids, before, [
        { field: 'lines[0].stock_material_id', message: 'lines[0].stock_material_id is not a Stock Material', code: 'UNKNOWN_STOCK_MATERIAL' },
      ]);
      await expectNotAdjustable(
        await adjust([
          [other.id, 'INCREASE', '1', ream],
          [material.id, 'INCREASE', '1', ream],
          [material.id, 'INCREASE', '2', pack],
          [material.id, 'DECREASE', '1', ream],
        ]),
        ids,
        before,
        [
          { field: 'lines[2].stock_material_id', message: 'lines[2].stock_material_id names the Stock Material of lines[1] again', ...again },
          { field: 'lines[3].stock_material_id', message: 'lines[3].stock_material_id names the Stock Material of lines[1] again', ...again },
        ]
      );
    });

    it('applies the quantity rules of its Unit and Base Unit and an active Unit of the Stock Material, never rounding (MC-06, MC-08)', async () => {
      // แผ่น counted whole; รีม of 3 แผ่น in fractions; ห่อ of 2 แผ่น counted whole; กล่อง of 100 แผ่น soon Inactive; a Unit
      // it does not have. One Stock Material per line, as a Stock Adjustment names each once.
      const sheet = await materials.unitNamed();
      const box = await materials.unitNamed();
      const stranger = await materials.unitNamed();
      const counted = async () => {
        const material = await stockMaterial({
          base_unit: { unit_id: sheet, whole_number_only: true },
          alternate_units: [
            { unit_id: ream, conversion_factor: '3', whole_number_only: false },
            { unit_id: pack, conversion_factor: '2', whole_number_only: true },
            { unit_id: box, conversion_factor: '100', whole_number_only: false },
          ],
        });
        const units = materials.unitsAsRead(await materials.materialOf(material.id));
        expect((await materials.replaceUnits(material.id, { ...units, alternate_units: units.alternate_units.map((unit: any) => (unit.unit_id === box ? { ...unit, is_active: false } : unit)) })).statusCode).toBe(200);
        return material;
      };
      const first = await counted();
      const second = await counted();
      const ids = [first.id, second.id];
      const before = await snapshotOf(ids);
      const quantity = (position: number, message: string, code: string) => ({ field: `lines[${position}].quantity`, message: `lines[${position}].quantity ${message}`, code });
      const unit = (position: number, message: string, code: string) => ({ field: `lines[${position}].unit_id`, message: `lines[${position}].unit_id ${message}`, code });

      await expectNotAdjustable(await adjust([[first.id, 'INCREASE', 'สอง', sheet], [second.id, 'DECREASE', '0', sheet]]), ids, before, [
        quantity(0, 'must be a decimal number', 'NOT_A_DECIMAL'),
        quantity(1, 'must be greater than 0', 'NOT_GREATER_THAN_ZERO'),
      ]);
      await expectNotAdjustable(await adjust([[first.id, 'INCREASE', '0.00001', ream], [second.id, 'INCREASE', '1.5', pack]]), ids, before, [
        quantity(0, 'must have at most four decimal places', 'TOO_MANY_DECIMAL_PLACES'),
        quantity(1, 'must be a whole number in its Unit', 'FRACTION_IN_WHOLE_NUMBER_UNIT'),
      ]);
      await expectNotAdjustable(await adjust([[first.id, 'INCREASE', '0.5', ream], [second.id, 'INCREASE', '1', box]]), ids, before, [
        quantity(0, 'gives a Base Quantity that is not whole, as its Base Unit counts in whole numbers', 'BASE_QUANTITY_NOT_WHOLE'),
        unit(1, 'names a Unit that is not active on its Stock Material', 'INACTIVE_UNIT'),
      ]);
      await expectNotAdjustable(await adjust([[first.id, 'INCREASE', '1', stranger]]), ids, before, [unit(0, 'names a Unit its Stock Material does not have', 'UNKNOWN_UNIT')]);
      // One past what NUMERIC(18, 4) holds: the quantity itself, then the Base Quantity of a เพิ่ม (3 แผ่น a รีม) and of a ลด
      // (2 แผ่น a ห่อ), each a rule's refusal.
      await expectNotAdjustable(await adjust([[first.id, 'INCREASE', '100000000000000', ream], [second.id, 'DECREASE', '100000000000000', sheet]]), ids, before, [
        quantity(0, 'is too large', 'OUT_OF_RANGE'),
        quantity(1, 'is too large', 'OUT_OF_RANGE'),
      ]);
      await expectNotAdjustable(await adjust([[first.id, 'INCREASE', '33333333333334', ream], [second.id, 'DECREASE', '50000000000000', pack]]), ids, before, [
        quantity(0, 'gives a Base Quantity that is too large', 'BASE_QUANTITY_OUT_OF_RANGE'),
        quantity(1, 'gives a Base Quantity that is too large', 'BASE_QUANTITY_OUT_OF_RANGE'),
      ]);

      await adjusted([[first.id, 'INCREASE', '2', ream], [second.id, 'INCREASE', '2', pack]]);
      expect((await stockOf(first.id)).material.current_stock).toBe('6');
      expect((await stockOf(second.id)).material.current_stock).toBe('4');
    });

    it('names every problem at once: the reason, then no line, then the date, or the reason, the As-of Date, then each line at its first problem', async () => {
      const material = await stockMaterial();
      const balance = await openedAt(material.id, daysBefore(today(), 4));
      const before = await snapshotOf([material.id]);

      await expectNotAdjustable(await adjust([], { reason: '', date: tomorrow() }), [material.id], before, [
        { field: 'reason', message: 'reason is required', code: 'REQUIRED' },
        { field: 'lines', message: 'lines must hold at least one line', code: 'NO_LINE' },
        { field: 'adjustment_date', message: `adjustment_date must not be after today (${today()}, Asia/Bangkok)`, code: 'AFTER_TODAY', today: today() },
      ]);
      await expectNotAdjustable(await adjust([[material.id, 'INCREASE', '0', ream], [crypto.randomUUID(), 'DECREASE', '1', ream]], { reason: null, date: daysBefore(today(), 4) }), [material.id], before, [
        { field: 'reason', message: 'reason is required', code: 'REQUIRED' },
        onAsOf(material, balance, daysBefore(today(), 4)),
        { field: 'lines[0].quantity', message: 'lines[0].quantity must be greater than 0', code: 'NOT_GREATER_THAN_ZERO' },
        { field: 'lines[1].stock_material_id', message: 'lines[1].stock_material_id is not a Stock Material', code: 'UNKNOWN_STOCK_MATERIAL' },
      ]);
    });

    it('refuses a request of the wrong shape with 400, writing nothing', async () => {
      const material = await stockMaterial();
      const before = await snapshotOf([material.id]);
      const body = { adjustment_date: today(), reason: 'ตรวจนับ', lines: [{ stock_material_id: material.id, direction: 'INCREASE', quantity: '1', unit_id: ream }] };
      // One over the cap, every line valid and distinct.
      const tooMany = Array.from({ length: 201 }, () => ({ ...body.lines[0], stock_material_id: crypto.randomUUID() }));

      for (const [label, payload, message] of [
        ['no reason key', { adjustment_date: body.adjustment_date, lines: body.lines }, 'reason'],
        ['no date', { reason: body.reason, lines: body.lines }, 'adjustment_date'],
        ['no lines key', { adjustment_date: body.adjustment_date, reason: body.reason }, 'lines'],
        ['a version', { ...body, expected_version: 1 }, 'expected_version'],
        ['a direction that is neither', { ...body, lines: [{ ...body.lines[0], direction: 'ลด' }] }, 'lines.0.direction'],
        ['a line with no direction', { ...body, lines: [{ stock_material_id: material.id, quantity: '1', unit_id: ream }] }, 'lines.0.direction'],
        ['a quantity that is a number', { ...body, lines: [{ ...body.lines[0], quantity: 1 }] }, 'lines.0.quantity'],
        ['a line saying whether it is usable', { ...body, lines: [{ ...body.lines[0], is_usable: true }] }, 'is_usable'],
      ] as const) {
        const res = await api.post(officer, '/stock-adjustments', payload, { 'x-retry-token': crypto.randomUUID() });
        expect(res.statusCode, label).toBe(400);
        expect(res.json(), label).toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringContaining(message) });
        expect(res.json().problems, label).toBeUndefined();
      }
      // One over the cap names it, as a form can go past it (#371 SQ1).
      const overCap = await api.post(officer, '/stock-adjustments', { ...body, lines: tooMany }, { 'x-retry-token': crypto.randomUUID() });
      expect(overCap.statusCode).toBe(400);
      expect(overCap.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringMatching(/^Invalid request payload: lines: /) });
      expect(overCap.json().problems).toEqual([{ field: 'lines', message: overCap.json().message, code: 'TOO_MANY_LINES', max_lines: 200 }]);
      // Two hundred lines pass the shape, and the rules read under the lock name each.
      const twoHundred = await api.post(officer, '/stock-adjustments', { ...body, lines: tooMany.slice(0, 200) }, { 'x-retry-token': crypto.randomUUID() });
      expect(twoHundred.statusCode).toBe(409);
      expect(twoHundred.json()).toMatchObject({ code: 'NOT_ADJUSTABLE', message: expect.stringMatching(/^The Stock Adjustment cannot be saved: lines\[0\]/) });
      expect(twoHundred.json().problems).toHaveLength(200);
      for (const [label, payload, message] of [
        ['a second line\'s Stock Material that is no UUID', { ...body, lines: [body.lines[0], { ...body.lines[0], stock_material_id: 'กระดาษ' }] }, 'lines[1].stock_material_id must be a valid UUID'],
        ['a second line\'s Unit that is no UUID', { ...body, lines: [body.lines[0], { ...body.lines[0], unit_id: 'รีม' }] }, 'lines[1].unit_id must be a valid UUID'],
      ] as const) {
        const res = await api.post(officer, '/stock-adjustments', payload, { 'x-retry-token': crypto.randomUUID() });
        expect(res.statusCode, label).toBe(400);
        // No form can cause it, so it names no problem (#371 R2).
        expect(res.json(), label).toEqual({ statusCode: 400, code: 'VALIDATION_FAILED', error: 'VALIDATION_FAILED', message });
      }
      const noDate = await api.post(officer, '/stock-adjustments', { ...body, adjustment_date: '22/12/2569' }, { 'x-retry-token': crypto.randomUUID() });
      expect(noDate.statusCode).toBe(400);
      const mustBeDate = 'adjustment_date must be a date (YYYY-MM-DD)';
      expect(noDate.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: mustBeDate });
      expect(noDate.json().problems).toEqual([{ field: 'adjustment_date', message: mustBeDate, code: 'NOT_A_DATE' }]);
      const noToken = await api.post(officer, '/stock-adjustments', body);
      expect(noToken.statusCode).toBe(400);
      expect(noToken.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringContaining('A retry token is required') });
      expect(await snapshotOf([material.id])).toEqual(before);
    });
  });

  describe('The stock rule (INSUFFICIENT_STOCK, MSL-04, Q8; R6)', () => {
    it('refuses a ลด beyond today\'s Current Stock with คงเหลือ, what it takes and the shortfall of each Stock Material short, takes one that leaves exactly nothing, and never refuses a เพิ่ม', async () => {
      const short = await stocked('5');
      const empty = await stockMaterial();
      const exact = await stocked('4');
      const ids = [short.id, empty.id, exact.id];
      const before = await snapshotOf(ids);
      const lines: AdjustmentLine[] = [
        [exact.id, 'DECREASE', '2', pack],
        [short.id, 'DECREASE', '3', pack],
        [empty.id, 'DECREASE', '0.5', ream],
      ];

      const res = await adjust(lines);

      expect(res.statusCode, res.body).toBe(409);
      const shortfalls = [
        { stock_material_id: short.id, name: short.name, current_stock: '5', taken: '6', shortfall: '1', base_unit: { unit_id: ream, name: 'รีม' } },
        { stock_material_id: empty.id, name: empty.name, current_stock: '0', taken: '0.5', shortfall: '0.5', base_unit: { unit_id: ream, name: 'รีม' } },
      ].sort((a, b) => a.name.localeCompare(b.name, 'th'));
      // Both short ones, in the list's order of their names, which are random here; the one left at nothing is not among them.
      const inListOrder: string[] = res.json().shortfalls.map(({ name }: any) => name);
      expect(res.json()).toMatchObject({
        code: 'INSUFFICIENT_STOCK',
        message: `The write would leave Current Stock below nothing: ${inListOrder.map((name) => `${name} short by ${name === short.name ? '1' : '0.5'} รีม`).join('; ')}`,
      });
      expect([...res.json().shortfalls].sort((a: any, b: any) => a.name.localeCompare(b.name, 'th'))).toEqual(shortfalls);
      expect(await snapshotOf(ids)).toEqual(before);

      await adjusted([
        [exact.id, 'DECREASE', '2', pack],
        [short.id, 'DECREASE', '5', ream],
        [empty.id, 'INCREASE', '0.5', ream],
      ]);
      expect((await stockOf(exact.id)).material.current_stock).toBe('0');
      expect((await stockOf(short.id)).material.current_stock).toBe('0');
      expect((await stockOf(empty.id)).material.current_stock).toBe('0.5');
    });

    it('names the problems of what it holds before the stock it would take (O1)', async () => {
      const material = await stocked('1');
      const before = await snapshotOf([material.id]);

      await expectNotAdjustable(await adjust([[material.id, 'DECREASE', '2', ream]], { reason: ' ' }), [material.id], before, [{ field: 'reason', message: 'reason is required', code: 'REQUIRED' }]);

      const res = await adjust([[material.id, 'DECREASE', '2', ream]]);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'INSUFFICIENT_STOCK', message: `The write would leave Current Stock below nothing: ${material.name} short by 1 รีม` });
    });
  });

  describe('Authorization and failure (Q17, P7; R16)', () => {
    it('records one only for the holder of material:manage with the CSRF token, refusing the six other roles and anyone without a session, and fails closed when the lookup fails, writing nothing', async () => {
      const material = await stockMaterial();
      const before = await snapshotOf([material.id]);
      const lines: AdjustmentLine[] = [[material.id, 'INCREASE', '1', ream]];
      const body = { adjustment_date: today(), reason: 'ตรวจนับ', lines: [{ stock_material_id: material.id, direction: 'INCREASE', quantity: '1', unit_id: ream }] };
      const others = await Promise.all(
        (['ADMINISTRATOR', 'READ_ONLY', 'ASSET_CUSTODIAN', 'VERIFICATION_STAFF', 'SYSTEM_MAINTAINER', 'REQUESTER'] as const).map((role) => api.actor(`adjustment_write_${role.toLowerCase()}`, role))
      );

      for (const other of others) {
        const res = await adjust(lines, { actor: other });
        expect(res.statusCode).toBe(403);
        expect(res.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
      }
      const anonymous = await api.app.inject({ method: 'POST', url: '/stock-adjustments', headers: { 'content-type': 'application/json', 'x-retry-token': crypto.randomUUID() }, payload: body });
      // No session carries no CSRF token either, and a write meets that check first.
      expect(anonymous.statusCode).toBe(403);
      const withoutCsrf = await api.app.inject({
        method: 'POST',
        url: '/stock-adjustments',
        headers: { 'content-type': 'application/json', 'x-retry-token': crypto.randomUUID(), cookie: officer.cookie },
        payload: body,
      });
      expect(withoutCsrf.statusCode).toBe(403);
      const denied = await withCapabilityAnswer(api.app, 'material:manage', async () => false, () => adjust(lines));
      expect(denied.statusCode).toBe(403);
      expect(denied.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
      const failed = await withCapabilityAnswer(api.app, 'material:manage', async () => { throw new Error('lookup failed'); }, () => adjust(lines));
      expect(failed.statusCode).toBe(500);
      expect(failed.json().error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected internal server error occurred.' });
      expect(await snapshotOf([material.id])).toEqual(before);
      expect((await adjust(lines)).statusCode).toBe(201);
    });
  });

  describe('The retry token (P5, P6; R8)', () => {
    it('answers a repeated save with the first Stock Adjustment, the quantity as stored and a blank evidence note as absent alike, and lets a refused one\'s token carry the corrected request', async () => {
      const material = await stockMaterial();
      const token = crypto.randomUUID();

      const first = await adjust([[material.id, 'INCREASE', '1.5', ream]], { token, reason: 'พบเกิน', extra: { evidence_note: '  ' } });
      const again = await adjust([[material.id, 'INCREASE', '1.50', ream]], { token, reason: ' พบเกิน ', extra: { evidence_note: null } });

      expect(first.statusCode).toBe(201);
      expect(again.statusCode).toBe(201);
      expect(again.json()).toEqual(first.json());
      expect((await stockOf(material.id)).movements.filter(({ kind }: any) => kind === 'STOCK_ADJUSTMENT')).toHaveLength(1);

      const retried = crypto.randomUUID();
      const refused = await adjust([[material.id, 'INCREASE', '1', ream]], { token: retried, reason: '' });
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({ code: 'NOT_ADJUSTABLE', message: 'The Stock Adjustment cannot be saved: reason is required' });
      expect((await adjust([[material.id, 'INCREASE', '1', ream]], { token: retried })).statusCode).toBe(201);
      expect((await stockOf(material.id)).material.current_stock).toBe('2.5');
    });

    it('refuses the same token with another payload, one field at a time, writing nothing (fingerprint plan)', async () => {
      const material = await stocked('10');
      const other = await stocked('10');
      const token = crypto.randomUUID();
      const lines: AdjustmentLine[] = [[material.id, 'DECREASE', '1', ream]];
      const options = { date: daysBefore(today(), 1), reason: 'ของชำรุด', extra: { evidence_note: 'รูปถ่าย' }, token };
      expect((await adjust(lines, options)).statusCode).toBe(201);
      const before = await snapshotOf([material.id, other.id]);

      for (const [label, res] of [
        ['the date', await adjust(lines, { ...options, date: today() })],
        ['the reason', await adjust(lines, { ...options, reason: 'ของหาย' })],
        ['the evidence note', await adjust(lines, { ...options, extra: { evidence_note: null } })],
        ['a line\'s Stock Material', await adjust([[other.id, 'DECREASE', '1', ream]], options)],
        ['a line\'s direction', await adjust([[material.id, 'INCREASE', '1', ream]], options)],
        ['a line\'s quantity', await adjust([[material.id, 'DECREASE', '2', ream]], options)],
        ['a line\'s Unit', await adjust([[material.id, 'DECREASE', '1', pack]], options)],
      ] as const) {
        expect(res.statusCode, label).toBe(409);
        expect(res.json(), label).toMatchObject({ code: 'RETRY_TOKEN_PAYLOAD_MISMATCH', message: 'Retry token reused with different payload is rejected without writes' });
      }
      expect(await snapshotOf([material.id, other.id])).toEqual(before);
    });
  });
});
