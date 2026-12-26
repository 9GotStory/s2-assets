import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { withCapabilityAnswer } from './support/capability-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialIssueHelpers } from './support/material-issue-helpers.ts';
import { materialReceiptHelpers } from './support/material-receipt-helpers.ts';
import { materialRequestHelpers } from './support/material-request-helpers.ts';
import { materialReturnHelpers, type LooseReturnLine } from './support/material-return-helpers.ts';
import { openingBalanceHelpers } from './support/opening-balance-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';

const DAY = 86_400_000;

// F013-T3 (#335): the Material Return without a Material Request (รับคืนวัสดุที่ไม่มีคำขอ), for material handed out
// before the system kept Material Issues, with its ที่มา and no cap (MRT-02, Q3, Q6, Q12, P7, P8), through the composed
// application with real PostgreSQL (Seam A; start decision 7576221664, R1–R7, R10, SQ2, SQ4).
describe('Material Return without a Material Request (Seam A - F013-T3)', () => {
  let api: ApiHarness;
  let requester: Actor;
  let officer: Actor;
  let readonly: Actor;
  let admin: Actor;
  let ream: string;
  let pack: string;
  // The application's today runs ten days after the real one, so an As-of Date and a Material Return Date fit before it.
  const clock = () => new Date(Date.now() + 10 * DAY);
  const today = () => bangkokDate(clock());
  const daysBefore = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) - days * DAY).toISOString().slice(0, 10);

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const receipts = materialReceiptHelpers(() => ({ api, officer, reader: readonly }));
  const openingBalances = openingBalanceHelpers(() => ({ api, officer, reader: readonly }));
  const { takeBack, takenBack, giveBack } = materialReturnHelpers(() => ({ api, officer, returnDate: today() }));
  const { item, created, requestOf, allow } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
  const { requestableIn, add } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));
  const { issued } = materialIssueHelpers(() => ({ api, officer, issueDate: daysBefore(today(), 1) }));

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

  // The Stock Material's page and its Stock Movements, oldest first, as a holder of material:view reads them.
  const stockOf = async (id: string) => ({
    material: await materials.materialOf(id),
    movements: (await api.get(readonly, `/stock-materials/${id}/stock-movements?limit=100`)).json().items,
  });

  // What a refused write must leave as it was: how many Material Returns there are, and each Stock Material's stock.
  const snapshotOf = async (ids: string[]) => ({
    material_returns: (await api.pool.query('SELECT count(*)::int AS n FROM material_returns')).rows[0].n,
    stock: await Promise.all(ids.map(stockOf)),
  });

  // A Material Return refused with exactly `problems` (#335 R2, as #333 SQ2), leaving `before` as it was.
  const expectNotReturnable = async (res: Answer, ids: string[], before: unknown, problems: Record<string, unknown>[]) => {
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'NOT_RETURNABLE', message: `The Material Return cannot be saved: ${problems.map(({ message }) => message).join('; ')}` });
    expect(res.json().problems).toEqual(problems);
    expect(await snapshotOf(ids)).toEqual(before);
  };

  // An Opening Balance of `quantity` รีม of the Stock Material `id` as of `asOfDate`, confirmed: its id and number.
  const openedAt = (id: string, asOfDate: string, quantity = '4') => openingBalances.confirmed([openingBalances.line(id, ream, quantity)], { as_of_date: asOfDate });

  const materialReturnOf = async (id: string, actor: Actor = officer) => {
    const res = await api.get(actor, `/material-returns/${id}`);
    expect(res.statusCode, res.body).toBe(200);
    return res.json();
  };

  beforeAll(async () => {
    api = await startApiHarness({ clock });
    requester = await api.actor('requester_loose_return', 'REQUESTER');
    officer = await api.actor('officer_loose_return', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_loose_return', 'READ_ONLY');
    admin = await api.actor('admin_loose_return', 'ADMINISTRATOR');
    ream = await materials.unitNamed('รีม');
    pack = await materials.unitNamed('ห่อ');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  describe('Recording one (MRT-02, MRT-04, MRT-05, Q3, Q4, P1)', () => {
    it('takes back a Usable line in ห่อ and an Unusable one in รีม with its ที่มา: its id and Return Number, one รับคืนวัสดุ Stock Movement of the Usable part on the Material Return Date, and a page with ที่มา and no Material Request', async () => {
      const material = await stockMaterial();
      await receipts.received([receipts.line(material.id, ream, '3')]);
      const returnDate = daysBefore(today(), 2);

      const res = await takeBack('  คืนจากงานสัมมนา ปี 2568  ', [
        [material.id, true, '1', pack],
        [material.id, false, '1.5', ream],
      ], { returnDate, extra: { returned_by_name: 'สมชาย', note: 'คืนหลังงาน' } });

      expect(res.statusCode, res.body).toBe(201);
      const { material_return_id: id, return_number: number } = res.json();
      expect(number).toMatch(/^\d+$/);
      const after = await stockOf(material.id);
      expect(after.material.current_stock).toBe('5');
      const returned = after.movements.filter(({ kind }: any) => kind === 'MATERIAL_RETURN');
      expect(returned).toHaveLength(1);
      expect(returned[0]).toMatchObject({ effective_date: returnDate, original_quantity: '1', base_quantity: '2' });

      const page = await materialReturnOf(id);
      expect(page).toMatchObject({
        id,
        return_number: number,
        return_date: returnDate,
        source_note: 'คืนจากงานสัมมนา ปี 2568',
        material_request_id: null,
        request_number: null,
        requested_by: null,
        requested_by_username: null,
        returned_by_name: 'สมชาย',
        note: 'คืนหลังงาน',
      });
      expect(page.lines).toEqual([
        expect.objectContaining({ position: 0, stock_material_id: material.id, stock_material_name: material.name, is_usable: true, quantity: '1', unit: { unit_id: pack, name: 'ห่อ' }, base_quantity: '2', base_unit: { unit_id: ream, name: 'รีม' }, material_issue_line_id: null, material_issue_id: null, issue_number: null, requested_item_id: null, request_unit: null, request_unit_quantity: null }),
        expect.objectContaining({ position: 1, stock_material_id: material.id, is_usable: false, quantity: '1.5', unit: { unit_id: ream, name: 'รีม' }, base_quantity: '1.5', material_issue_line_id: null, request_unit: null, request_unit_quantity: null }),
      ]);
    });

    it('records its RECORDED entry with its ที่มา, no Material Request and each line\'s names, writes no Material Request or its history, and takes the next Return Number', async () => {
      const material = await stockMaterial();
      const requests = async () => (await api.pool.query('SELECT (SELECT count(*)::int FROM material_request_history) AS history, (SELECT COALESCE(sum(version), 0)::int FROM material_requests) AS versions')).rows[0];
      const before = await requests();

      const first = await takenBack('ตู้เก็บของชั้น 2', [[material.id, false, '2', pack]]);
      const second = await takenBack('ตู้เก็บของชั้น 3', [[material.id, true, '1', ream]]);

      expect(BigInt(second.return_number)).toBe(BigInt(first.return_number) + 1n);
      expect(await requests()).toEqual(before);
      const { rows } = await api.pool.query(`SELECT facts FROM material_return_history WHERE material_return_id = $1 AND kind = 'RECORDED' AND version = 1`, [first.material_return_id]);
      expect(rows).toHaveLength(1);
      expect(rows[0].facts).toEqual({
        return_number: first.return_number,
        material_request_id: null,
        source_note: 'ตู้เก็บของชั้น 2',
        return_date: today(),
        returned_by_name: null,
        note: null,
        lines: [
          {
            line_id: expect.any(String),
            position: 0,
            is_usable: false,
            stock_material: { id: material.id, name: material.name },
            quantity: '2',
            unit: { id: pack, name: 'ห่อ' },
            base_unit: { id: ream, name: 'รีม' },
            conversion_factor: '2',
            base_quantity: '4',
          },
        ],
      });
      expect((await materialReturnOf(first.material_return_id)).history).toEqual([expect.objectContaining({ version: 1, kind: 'RECORDED', recorded_by_username: 'officer_loose_return' })]);
      // An Unusable line alone moves no stock (MRT-05).
      expect((await stockOf(material.id)).movements.map(({ kind, base_quantity: base }: any) => [kind, base])).toEqual([['MATERIAL_RETURN', '1']]);
    });

    it('takes back any quantity of a Stock Material with no stock and no record before it, with no cap (Q3), and an Inactive one (MC-14, Q12)', async () => {
      const fresh = await stockMaterial();
      const inactive = await stockMaterial();
      await receipts.received([receipts.line(inactive.id, ream, '2')]);
      expect((await materials.inactivate(inactive.id, { expected_version: (await materials.materialOf(inactive.id)).version })).statusCode).toBe(200);

      await takenBack('ของเก่าก่อนใช้ระบบ', [[fresh.id, true, '1000', ream], [inactive.id, true, '3', pack]], { returnDate: daysBefore(today(), 400) });

      expect((await stockOf(fresh.id)).material).toMatchObject({ current_stock: '1000' });
      expect((await stockOf(inactive.id)).material).toMatchObject({ current_stock: '8', is_active: false });
    });
  });

  describe('Rules when it is saved (NOT_RETURNABLE, MRT-02, MC-06, MC-08, Q3, Q6, P8; #335 R2, R3)', () => {
    it('requires its ที่มา: absent or blank is refused, 200 characters are taken, more is refused with 400, as a control character is', async () => {
      const material = await stockMaterial();
      const before = await snapshotOf([material.id]);
      const lines: LooseReturnLine[] = [[material.id, true, '1', ream]];
      const required = [{ field: 'source_note', message: 'source_note is required', code: 'REQUIRED' }];

      await expectNotReturnable(await takeBack(null, lines), [material.id], before, required);
      await expectNotReturnable(await takeBack('   ', lines), [material.id], before, required);
      // Each 400 carries the one problem it names (#371 R2).
      for (const [label, source, message, reason] of [
        ['201 characters', 'ท'.repeat(201), 'source_note must be at most 200 characters', { code: 'TOO_LONG', max_length: 200 }],
        ['a control character', 'ที่มา\u0007', 'source_note must not contain control characters', { code: 'CONTROL_CHARACTERS' }],
      ] as const) {
        const res = await takeBack(source, lines);
        expect(res.statusCode, label).toBe(400);
        expect(res.json(), label).toMatchObject({ code: 'VALIDATION_FAILED', message });
        expect(res.json().problems, label).toEqual([{ field: 'source_note', message, ...reason }]);
      }
      expect(await snapshotOf([material.id])).toEqual(before);

      const { material_return_id: id } = await takenBack('ท'.repeat(200), lines);
      expect((await materialReturnOf(id)).source_note).toBe('ท'.repeat(200));
    });

    it('keeps the Material Return Date no later than today, and after the As-of Date of the Opening Balance in effect of each Stock Material it names, the day after each accepted (Q6, MSL-07)', async () => {
      const early = await stockMaterial();
      const late = await stockMaterial();
      const open = await stockMaterial();
      const earlyBalance = await openedAt(early.id, daysBefore(today(), 5));
      const lateBalance = await openedAt(late.id, daysBefore(today(), 3));
      const ids = [early.id, late.id, open.id];
      const before = await snapshotOf(ids);
      const lines: LooseReturnLine[] = [[open.id, true, '1', ream], [early.id, true, '1', ream], [late.id, false, '1', ream], [late.id, true, '1', ream]];
      const tomorrow = new Date(Date.parse(`${today()}T00:00:00Z`) + DAY).toISOString().slice(0, 10);
      const onAsOf = (material: { id: string; name: string }, balance: { id: string; number: string }, asOfDate: string) => ({
        field: 'return_date',
        message: `return_date must be after the As-of Date (${asOfDate}) of Opening Balance ${balance.number} of ${material.name}`,
        code: 'DATE_NOT_AFTER_OPENING_BALANCE',
        date_field: 'return_date',
        stock_material: { id: material.id, name: material.name },
        in_effect_opening_balance: { opening_balance_id: balance.id, opening_balance_number: balance.number, as_of_date: asOfDate },
      });

      await expectNotReturnable(await takeBack('คืนจากห้องประชุม', lines, { returnDate: tomorrow }), ids, before, [
        { field: 'return_date', message: `return_date must not be after today (${today()}, Asia/Bangkok)`, code: 'AFTER_TODAY', today: today() },
      ]);
      // On the later Stock Material's As-of Date, only it refuses; on the earlier's, both do, once each, in line order.
      await expectNotReturnable(await takeBack('คืนจากห้องประชุม', lines, { returnDate: daysBefore(today(), 3) }), ids, before, [onAsOf(late, lateBalance, daysBefore(today(), 3))]);
      await expectNotReturnable(await takeBack('คืนจากห้องประชุม', lines, { returnDate: daysBefore(today(), 5) }), ids, before, [
        onAsOf(early, earlyBalance, daysBefore(today(), 5)),
        onAsOf(late, lateBalance, daysBefore(today(), 3)),
      ]);

      await takenBack('คืนจากห้องประชุม', lines, { returnDate: daysBefore(today(), 2) });
      await takenBack('คืนจากห้องประชุม', [[open.id, true, '1', ream]], { returnDate: today() });
      expect((await stockOf(late.id)).material.current_stock).toBe('5');
    });

    it('refuses no line, a Stock Material that is not one, and a Stock Material named twice as Usable or twice as Unusable', async () => {
      const material = await stockMaterial();
      const before = await snapshotOf([material.id]);
      const stranger = crypto.randomUUID();
      const again = { code: 'REPEATED_RETURNED_STOCK_MATERIAL', stock_material: { id: material.id, name: material.name } };

      await expectNotReturnable(await takeBack('คืน', []), [material.id], before, [{ field: 'lines', message: 'lines must hold at least one line', code: 'NO_LINE' }]);
      await expectNotReturnable(await takeBack('คืน', [[material.id, true, '1', ream], [stranger, true, '1', ream]]), [material.id], before, [
        { field: 'lines[1].stock_material_id', message: 'lines[1].stock_material_id is not a Stock Material', code: 'UNKNOWN_STOCK_MATERIAL' },
      ]);
      await expectNotReturnable(await takeBack('คืน', [[material.id, true, '1', ream], [material.id, false, '1', ream], [material.id, true, '2', pack]]), [material.id], before, [
        { field: 'lines[2].is_usable', message: 'lines[2].is_usable names the Stock Material of lines[0] as Usable again', ...again, repeated_line: 0, is_usable: true },
      ]);
      await expectNotReturnable(await takeBack('คืน', [[material.id, true, '1', ream], [material.id, false, '1', ream], [material.id, false, '1', pack]]), [material.id], before, [
        { field: 'lines[2].is_usable', message: 'lines[2].is_usable names the Stock Material of lines[1] as Unusable again', ...again, repeated_line: 1, is_usable: false },
      ]);
    });

    it('applies the quantity rules of its Unit and Base Unit and an active Unit of the Stock Material, never rounding, with no Request Unit (MC-06, MC-08)', async () => {
      // แผ่น counted whole; รีม of 3 แผ่น in fractions; ห่อ of 2 แผ่น counted whole; กล่อง of 100 แผ่น soon Inactive; a Unit
      // it does not have. A Base Quantity past four places is the shared quantityIn's rule, tested in material-return.test.ts.
      const sheet = await materials.unitNamed();
      const box = await materials.unitNamed();
      const stranger = await materials.unitNamed();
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
      const before = await snapshotOf([material.id]);
      const quantity = (position: number, message: string, code: string) => ({ field: `lines[${position}].quantity`, message: `lines[${position}].quantity ${message}`, code });
      const unit = (position: number, message: string, code: string) => ({ field: `lines[${position}].unit_id`, message: `lines[${position}].unit_id ${message}`, code });

      await expectNotReturnable(await takeBack('คืน', [[material.id, true, 'สอง', sheet], [material.id, false, '0', sheet]]), [material.id], before, [
        quantity(0, 'must be a decimal number', 'NOT_A_DECIMAL'),
        quantity(1, 'must be greater than 0', 'NOT_GREATER_THAN_ZERO'),
      ]);
      await expectNotReturnable(await takeBack('คืน', [[material.id, true, '0.00001', ream], [material.id, false, '1.5', pack]]), [material.id], before, [
        quantity(0, 'must have at most four decimal places', 'TOO_MANY_DECIMAL_PLACES'),
        quantity(1, 'must be a whole number in its Unit', 'FRACTION_IN_WHOLE_NUMBER_UNIT'),
      ]);
      await expectNotReturnable(await takeBack('คืน', [[material.id, true, '0.5', ream], [material.id, false, '1', box]]), [material.id], before, [
        quantity(0, 'gives a Base Quantity that is not whole, as its Base Unit counts in whole numbers', 'BASE_QUANTITY_NOT_WHOLE'),
        unit(1, 'names a Unit that is not active on its Stock Material', 'INACTIVE_UNIT'),
      ]);
      await expectNotReturnable(await takeBack('คืน', [[material.id, true, '1', stranger]]), [material.id], before, [unit(0, 'names a Unit its Stock Material does not have', 'UNKNOWN_UNIT')]);
      // One past what NUMERIC(18, 4) holds: the quantity itself, then the Base Quantity (3 แผ่น a รีม).
      await expectNotReturnable(await takeBack('คืน', [[material.id, true, '100000000000000', sheet], [material.id, false, '33333333333334', ream]]), [material.id], before, [
        quantity(0, 'is too large', 'OUT_OF_RANGE'),
        quantity(1, 'gives a Base Quantity that is too large', 'BASE_QUANTITY_OUT_OF_RANGE'),
      ]);

      await takenBack('คืน', [[material.id, true, '2', ream], [material.id, false, '2', pack]]);
      expect((await stockOf(material.id)).material.current_stock).toBe('6');
    });

    it('names every problem at once: ที่มา, then the lines, then the date, or ที่มา, the As-of Date, then each line at its first problem', async () => {
      const material = await stockMaterial();
      const balance = await openedAt(material.id, daysBefore(today(), 4));
      const before = await snapshotOf([material.id]);
      const tomorrow = new Date(Date.parse(`${today()}T00:00:00Z`) + DAY).toISOString().slice(0, 10);

      await expectNotReturnable(await takeBack('', [], { returnDate: tomorrow }), [material.id], before, [
        { field: 'source_note', message: 'source_note is required', code: 'REQUIRED' },
        { field: 'lines', message: 'lines must hold at least one line', code: 'NO_LINE' },
        { field: 'return_date', message: `return_date must not be after today (${today()}, Asia/Bangkok)`, code: 'AFTER_TODAY', today: today() },
      ]);
      await expectNotReturnable(await takeBack(null, [[material.id, true, '0', ream], [crypto.randomUUID(), true, '1', ream]], { returnDate: daysBefore(today(), 4) }), [material.id], before, [
        { field: 'source_note', message: 'source_note is required', code: 'REQUIRED' },
        {
          field: 'return_date',
          message: `return_date must be after the As-of Date (${daysBefore(today(), 4)}) of Opening Balance ${balance.number} of ${material.name}`,
          code: 'DATE_NOT_AFTER_OPENING_BALANCE',
          date_field: 'return_date',
          stock_material: { id: material.id, name: material.name },
          in_effect_opening_balance: { opening_balance_id: balance.id, opening_balance_number: balance.number, as_of_date: daysBefore(today(), 4) },
        },
        { field: 'lines[0].quantity', message: 'lines[0].quantity must be greater than 0', code: 'NOT_GREATER_THAN_ZERO' },
        { field: 'lines[1].stock_material_id', message: 'lines[1].stock_material_id is not a Stock Material', code: 'UNKNOWN_STOCK_MATERIAL' },
      ]);
    });

    it('refuses a request of the wrong shape with 400, writing nothing', async () => {
      const material = await stockMaterial();
      const before = await snapshotOf([material.id]);
      const body = { source_note: 'คืน', return_date: today(), lines: [{ stock_material_id: material.id, is_usable: true, quantity: '1', unit_id: ream }] };
      // One over the cap, every line valid and distinct.
      const tooMany = Array.from({ length: 201 }, () => ({ ...body.lines[0], stock_material_id: crypto.randomUUID() }));

      for (const [label, payload, message] of [
        ['a body of null', 'null', 'source_note'],
        ['no ที่มา key', { return_date: body.return_date, lines: body.lines }, 'source_note'],
        ['a version', { ...body, expected_version: 1 }, 'expected_version'],
        ['a line naming an Issue Line', { ...body, lines: [{ ...body.lines[0], material_issue_line_id: crypto.randomUUID() }] }, 'material_issue_line_id'],
      ] as const) {
        const res = await api.post(officer, '/material-returns', payload, { 'x-retry-token': crypto.randomUUID() });
        expect(res.statusCode, label).toBe(400);
        expect(res.json(), label).toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringContaining(message) });
        expect(res.json().problems, label).toBeUndefined();
      }
      // One over the cap names it, as the form can go past it (#371 SQ1).
      const overCap = await api.post(officer, '/material-returns', { ...body, lines: tooMany }, { 'x-retry-token': crypto.randomUUID() });
      expect(overCap.statusCode).toBe(400);
      expect(overCap.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringMatching(/^Invalid request payload: lines: /) });
      expect(overCap.json().problems).toEqual([{ field: 'lines', message: overCap.json().message, code: 'TOO_MANY_LINES', max_lines: 200 }]);
      // Two hundred lines pass the shape, and the rules read under the lock name each.
      const twoHundred = await api.post(officer, '/material-returns', { ...body, lines: tooMany.slice(0, 200) }, { 'x-retry-token': crypto.randomUUID() });
      expect(twoHundred.statusCode).toBe(409);
      expect(twoHundred.json()).toMatchObject({ code: 'NOT_RETURNABLE', message: expect.stringMatching(/^The Material Return cannot be saved: lines\[0\]/) });
      expect(twoHundred.json().problems).toHaveLength(200);
      // An id that is none names no problem, as no form can cause it; the others do (#371 R2).
      for (const [label, payload, message, problem] of [
        ['a second line\'s Stock Material that is no UUID', { ...body, lines: [body.lines[0], { ...body.lines[0], stock_material_id: 'กระดาษ' }] }, 'lines[1].stock_material_id must be a valid UUID', undefined],
        ['a second line\'s Unit that is no UUID', { ...body, lines: [body.lines[0], { ...body.lines[0], unit_id: 'รีม' }] }, 'lines[1].unit_id must be a valid UUID', undefined],
        ['a date that is no date', { ...body, return_date: '10/12/2569' }, 'return_date must be a date (YYYY-MM-DD)', { field: 'return_date', code: 'NOT_A_DATE' }],
        [
          'ผู้นำมาคืน of 201 characters',
          { ...body, returned_by_name: 'ส'.repeat(201) },
          'returned_by_name must be at most 200 characters',
          { field: 'returned_by_name', code: 'TOO_LONG', max_length: 200 },
        ],
      ] as const) {
        const res = await api.post(officer, '/material-returns', payload, { 'x-retry-token': crypto.randomUUID() });
        expect(res.statusCode, label).toBe(400);
        expect(res.json(), label).toMatchObject({ code: 'VALIDATION_FAILED', message });
        expect(res.json().problems, label).toEqual(problem && [{ ...problem, message }]);
      }
      expect(await snapshotOf([material.id])).toEqual(before);
    });
  });

  describe('Reads (Q17, Q19; #335 R10)', () => {
    it('lists it with its ที่มา and no Material Request or Requester beside one of a Material Request with no ที่มา, and its page gives the same', async () => {
      const material = await stockMaterial();
      await receipts.received([receipts.line(material.id, ream, '10')]);
      const requestable = await requestableIn(ream);
      expect((await add(requestable, material.id)).statusCode).toBe(200);
      const { material_request_id: requestId } = await created([item(requestable, '2')]);
      const itemId = (await requestOf(requestId)).requested_items[0].id as string;
      expect((await allow(requestId, itemId, [[material.id, '2']])).statusCode).toBe(200);
      await issued(requestId, [[itemId, material.id, '2']]);
      const issueLine = (await api.get(officer, `/material-requests/${requestId}/return-context`)).json().issue_lines[0].id as string;
      const linked = await giveBack(requestId, [[issueLine, true, '1', ream]], { version: (await requestOf(requestId, officer)).version });
      expect(linked.statusCode, linked.body).toBe(201);
      const loose = await takenBack('  คืนจากงานกีฬาสี  ', [[material.id, true, '1', ream], [material.id, false, '2', ream]], { extra: { returned_by_name: 'สมหญิง' } });

      const top = (await api.get(admin, '/material-returns?limit=2')).json();

      expect(top.items).toEqual([
        {
          id: loose.material_return_id,
          return_number: loose.return_number,
          return_date: today(),
          material_request_id: null,
          request_number: null,
          requested_by: null,
          requested_by_username: null,
          source_note: 'คืนจากงานกีฬาสี',
          returned_by_name: 'สมหญิง',
          line_count: 2,
          recorded_by: officer.id,
          recorded_by_username: 'officer_loose_return',
          is_voided: false,
        },
        expect.objectContaining({ id: linked.json().material_return_id, material_request_id: requestId, request_number: (await requestOf(requestId)).request_number, requested_by: requester.id, source_note: null }),
      ]);
      expect(await materialReturnOf(linked.json().material_return_id, admin)).toMatchObject({ material_request_id: requestId, source_note: null });
      expect(await materialReturnOf(loose.material_return_id, admin)).toMatchObject({ source_note: 'คืนจากงานกีฬาสี', material_request_id: null, requested_by_username: null });
      // Its lines, with no Issue Line, Requested Item or Request Unit (R10).
      expect((await materialReturnOf(loose.material_return_id, admin)).lines).toEqual([
        expect.objectContaining({ position: 0, material_issue_line_id: null, material_issue_id: null, issue_number: null, requested_item_id: null, is_usable: true, request_unit: null, request_unit_quantity: null }),
        expect.objectContaining({ position: 1, material_issue_line_id: null, material_issue_id: null, issue_number: null, requested_item_id: null, is_usable: false, request_unit: null, request_unit_quantity: null }),
      ]);
    });

    it('tells the list\'s reader whether they may record one: the holder of material-issue:record alone, not the Administrator nor a Supply Officer whose material-issue:record is denied, and fails closed when the lookup fails', async () => {
      const officerList = (await api.get(officer, '/material-returns?limit=1')).json();
      expect(officerList.can_record).toBe(true);
      expect((await api.get(admin, '/material-returns?limit=1')).json()).toEqual({ ...officerList, can_record: false });
      const denied = await withCapabilityAnswer(api.app, 'material-issue:record', async () => false, () => api.get(officer, '/material-returns?limit=1'));
      expect(denied.json()).toEqual({ ...officerList, can_record: false });
      const failed = await withCapabilityAnswer(
        api.app,
        'material-issue:record',
        async () => {
          throw new Error('lookup failed');
        },
        () => api.get(officer, '/material-returns?limit=1')
      );
      expect(failed.statusCode).toBe(500);
      expect(failed.json().error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected internal server error occurred.' });
      expect(failed.body).not.toContain(officerList.items[0].id);
    });
  });

  describe('The Stock Material selector (MC-14, Q12; #335 SQ2)', () => {
    it('lists, for status=active_or_in_stock, every Active Stock Material and each Inactive one with Current Stock above nothing, but not one Inactive at nothing or with no Stock Movement; status=all finds those too', async () => {
      const tag = `ตัวเลือก ${crypto.randomUUID().slice(0, 8)}`;
      const named = (suffix: string) => stockMaterial({ name: `${tag} ${suffix}` });
      const activeEmpty = await named('ก ใช้งาน ไม่มีคงเหลือ');
      const inactiveStocked = await named('ข หยุดใช้ มีคงเหลือ');
      const inactiveSpent = await named('ค หยุดใช้ คงเหลือศูนย์');
      const inactiveEmpty = await named('ง หยุดใช้ ไม่เคยเคลื่อนไหว');
      await receipts.received([receipts.line(inactiveStocked.id, ream, '0.5'), receipts.line(inactiveSpent.id, ream, '2')]);
      // All of it handed out again: Current Stock at nothing, with Stock Movements.
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      expect((await add(requestable, inactiveSpent.id)).statusCode).toBe(200);
      const { material_request_id: requestId } = await created([item(requestable, '2')]);
      const itemId = (await requestOf(requestId)).requested_items[0].id as string;
      expect((await allow(requestId, itemId, [[inactiveSpent.id, '2']])).statusCode).toBe(200);
      await issued(requestId, [[itemId, inactiveSpent.id, '2']]);
      for (const { id } of [inactiveStocked, inactiveSpent, inactiveEmpty]) {
        expect((await materials.inactivate(id, { expected_version: (await materials.materialOf(id)).version })).statusCode).toBe(200);
      }
      const listed = async (status: string) =>
        (await api.get(officer, `/stock-materials?${new URLSearchParams({ status, search: tag })}`)).json().items.map(({ id, current_stock: stock }: any) => [id, stock]);

      expect(await listed('active_or_in_stock')).toEqual([
        [activeEmpty.id, null],
        [inactiveStocked.id, '0.5'],
      ]);
      expect(await listed('all')).toEqual([
        [activeEmpty.id, null],
        [inactiveStocked.id, '0.5'],
        [inactiveSpent.id, '0'],
        [inactiveEmpty.id, null],
      ]);
    });
  });

  describe('Authorization and failure (Q17, P7)', () => {
    it('records one only for the holder of material-issue:record with the CSRF token, refusing the six other roles and anyone without a session, and fails closed when the lookup fails, writing nothing', async () => {
      const material = await stockMaterial();
      const before = await snapshotOf([material.id]);
      const lines: LooseReturnLine[] = [[material.id, true, '1', ream]];
      const body = { source_note: 'คืน', return_date: today(), lines: [{ stock_material_id: material.id, is_usable: true, quantity: '1', unit_id: ream }] };
      const others = await Promise.all(
        (['ADMINISTRATOR', 'READ_ONLY', 'ASSET_CUSTODIAN', 'VERIFICATION_STAFF', 'SYSTEM_MAINTAINER', 'REQUESTER'] as const).map((role) => api.actor(`loose_return_write_${role.toLowerCase()}`, role))
      );

      for (const other of others) {
        const res = await takeBack('คืน', lines, { actor: other });
        expect(res.statusCode).toBe(403);
        expect(res.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
      }
      const anonymous = await api.app.inject({ method: 'POST', url: '/material-returns', headers: { 'content-type': 'application/json', 'x-retry-token': crypto.randomUUID() }, payload: body });
      expect([401, 403]).toContain(anonymous.statusCode);
      const withoutCsrf = await api.app.inject({
        method: 'POST',
        url: '/material-returns',
        headers: { 'content-type': 'application/json', 'x-retry-token': crypto.randomUUID(), cookie: officer.cookie },
        payload: body,
      });
      expect(withoutCsrf.statusCode).toBe(403);
      const denied = await withCapabilityAnswer(api.app, 'material-issue:record', async () => false, () => takeBack('คืน', lines));
      expect(denied.statusCode).toBe(403);
      expect(denied.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
      const failed = await withCapabilityAnswer(api.app, 'material-issue:record', async () => { throw new Error('lookup failed'); }, () => takeBack('คืน', lines));
      expect(failed.statusCode).toBe(500);
      expect(failed.json().error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected internal server error occurred.' });
      expect(await snapshotOf([material.id])).toEqual(before);
      expect((await takeBack('คืน', lines)).statusCode).toBe(201);
    });
  });

  describe('The retry token (P5, P6; #335 R7)', () => {
    it('answers a repeated save with the first Material Return, the quantity as stored and a blank ผู้นำมาคืน as absent alike, and lets a refused one\'s token carry the corrected request', async () => {
      const material = await stockMaterial();
      const token = crypto.randomUUID();

      const first = await takeBack('คืน', [[material.id, true, '1.5', ream]], { token, extra: { returned_by_name: '  ' } });
      const again = await takeBack(' คืน ', [[material.id, true, '1.50', ream]], { token, extra: { returned_by_name: null } });

      expect(first.statusCode).toBe(201);
      expect(again.statusCode).toBe(201);
      expect(again.json()).toEqual(first.json());
      expect((await stockOf(material.id)).movements.filter(({ kind }: any) => kind === 'MATERIAL_RETURN')).toHaveLength(1);

      const retried = crypto.randomUUID();
      const refused = await takeBack('', [[material.id, true, '1', ream]], { token: retried });
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({ code: 'NOT_RETURNABLE', message: 'The Material Return cannot be saved: source_note is required' });
      expect((await takeBack('คืน', [[material.id, true, '1', ream]], { token: retried })).statusCode).toBe(201);
      expect((await stockOf(material.id)).material.current_stock).toBe('2.5');
    });

    it('refuses the same token with another payload, one field at a time, and on a Material Return of a Material Request, writing nothing (#335 fingerprint plan)', async () => {
      const material = await stockMaterial();
      const other = await stockMaterial();
      await receipts.received([receipts.line(material.id, ream, '10')]);
      const requestable = await requestableIn(ream);
      expect((await add(requestable, material.id)).statusCode).toBe(200);
      const { material_request_id: requestId } = await created([item(requestable, '2')]);
      const itemId = (await requestOf(requestId)).requested_items[0].id as string;
      expect((await allow(requestId, itemId, [[material.id, '2']])).statusCode).toBe(200);
      await issued(requestId, [[itemId, material.id, '2']]);
      const issueLine = (await api.get(officer, `/material-requests/${requestId}/return-context`)).json().issue_lines[0].id as string;
      const token = crypto.randomUUID();
      const lines: LooseReturnLine[] = [[material.id, true, '1', ream]];
      const options = { returnDate: today(), extra: { returned_by_name: 'สมชาย', note: 'ห้องประชุม' }, token };
      expect((await takeBack('คืนจากห้องประชุม', lines, options)).statusCode).toBe(201);
      const before = await snapshotOf([material.id, other.id]);
      const request = await requestOf(requestId, officer);

      for (const [label, res] of [
        ['ที่มา', await takeBack('คืนจากห้องสมุด', lines, options)],
        ['the Material Return Date', await takeBack('คืนจากห้องประชุม', lines, { ...options, returnDate: daysBefore(today(), 1) })],
        ['ผู้นำมาคืน', await takeBack('คืนจากห้องประชุม', lines, { ...options, extra: { ...options.extra, returned_by_name: 'สมศรี' } })],
        ['the note', await takeBack('คืนจากห้องประชุม', lines, { ...options, extra: { ...options.extra, note: null } })],
        ['a line\'s Stock Material', await takeBack('คืนจากห้องประชุม', [[other.id, true, '1', ream]], options)],
        ['a line\'s Usable', await takeBack('คืนจากห้องประชุม', [[material.id, false, '1', ream]], options)],
        ['a line\'s quantity', await takeBack('คืนจากห้องประชุม', [[material.id, true, '2', ream]], options)],
        ['a line\'s Unit', await takeBack('คืนจากห้องประชุม', [[material.id, true, '1', pack]], options)],
        ['the Material Request', await giveBack(requestId, [[issueLine, true, '1', ream]], { version: request.version, returnDate: today(), extra: options.extra, token })],
      ] as const) {
        expect(res.statusCode, label).toBe(409);
        expect(res.json(), label).toMatchObject({ code: 'RETRY_TOKEN_PAYLOAD_MISMATCH', message: 'Retry token reused with different payload is rejected without writes' });
      }
      expect(await snapshotOf([material.id, other.id])).toEqual(before);
      expect(await requestOf(requestId, officer)).toEqual(request);
    });
  });
});
