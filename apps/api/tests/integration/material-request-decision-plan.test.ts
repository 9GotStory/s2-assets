import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { withCapabilityAnswer } from './support/capability-helpers.ts';
import { lockHelpers } from './support/lock-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialRequestHelpers } from './support/material-request-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';

// F011-T2 (#272, #270): the Supply Officer decides a Pending Requested Item as ให้จ่าย with its Planned Allocations
// (วัสดุที่จะจ่าย): each a current Compatible Stock Material and a quantity in the Request Unit, kept with its Conversion
// Snapshot and Base Quantity; their sum is the Allowed Quantity (MRQ-03, MRQ-31–MRQ-33, Q4, Q5, Q10, Q16, Q17, P2, ADR
// 0004; start decisions SQ1–SQ4, comment 7302973329). The order tests are in material-request-decision-order.test.ts.
describe('Planned Allocations of a Decision (Seam A - F011-T2)', () => {
  let api: ApiHarness;
  let requester: Actor;
  let officer: Actor;
  let readonly: Actor;
  let admin: Actor;
  // The Unit the Requestable Materials here are asked for in, and a smaller one some Stock Materials count in.
  let ream: string;
  let sheet: string;

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const { offeredIn, item, created, requestOf, decide, allow, reviseAllow, cancelRequest } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
  const { add, end } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));
  const { whileWriting, untilWaitingOnTable } = lockHelpers(() => ({ api }));

  type Answer = { statusCode: number; json: () => any; body: string };

  // A Stock Material named `name`, counted in รีม unless `units` says otherwise, added as a Compatible Stock Material of
  // `requestable`: its id.
  const compatible = async (requestable: string, { name = `วัสดุ ${crypto.randomUUID().slice(0, 8)}`, units = {} }: { name?: string; units?: Record<string, unknown> } = {}) => {
    const stockMaterial = await materials.created({ name, base_unit: { unit_id: ream }, ...units });
    expect((await add(requestable, stockMaterial)).statusCode).toBe(200);
    return stockMaterial;
  };

  // A Stock Material counted in แผ่น with รีม as an Alternate Unit at `factor` แผ่น, added as a Compatible Stock Material
  // of `requestable`: its id.
  const countedInSheets = (requestable: string, { name, factor = '500', wholeNumberOnly = true, baseWholeNumberOnly = true }: { name?: string; factor?: string; wholeNumberOnly?: boolean; baseWholeNumberOnly?: boolean } = {}) =>
    compatible(requestable, {
      name,
      units: {
        base_unit: { unit_id: sheet, whole_number_only: baseWholeNumberOnly },
        alternate_units: [{ unit_id: ream, conversion_factor: factor, whole_number_only: wholeNumberOnly }],
      },
    });

  // A decide refused with exactly `problems` (#270 P5, F010's NOT_CONFIRMABLE shape), and the Material Request `id` left
  // as it was read before (`before`).
  const expectNotDecidable = async (res: Answer, id: string, before: unknown, problems: Record<string, unknown>[]) => {
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'NOT_DECIDABLE', message: `The Decision cannot be saved: ${problems.map(({ message }) => message).join('; ')}` });
    expect(res.json().problems).toEqual(problems);
    expect(await requestOf(id, officer)).toEqual(before);
  };

  // The Request Unit as a problem carries it (#369).
  const inReams = () => ({ request_unit: { unit_id: ream, name: 'รีม' } });

  // The problem of a plan adding up to `allowed`, above the Requested Quantity `requested`, with both figures (#369).
  const aboveRequested = (allowed: string, requested: string) => ({
    field: 'planned_allocations',
    message: `planned_allocations add up to ${allowed}, above the Requested Quantity ${requested}`,
    code: 'ABOVE_REQUESTED_QUANTITY',
    allowed_quantity: allowed,
    requested_quantity: requested,
    ...inReams(),
  });

  // A Material Request of one Requested Item asking for `quantity` of `requestable`: its id and the Requested Item's.
  const requestFor = async (requestable: string, quantity: string) => {
    const { material_request_id: id } = await created([item(requestable, quantity)]);
    return { id, itemId: (await requestOf(id)).requested_items[0].id as string };
  };

  beforeAll(async () => {
    api = await startApiHarness();
    requester = await api.actor('requester_plan', 'REQUESTER');
    officer = await api.actor('officer_plan', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_plan', 'READ_ONLY');
    admin = await api.actor('admin_plan', 'ADMINISTRATOR');
    ream = await materials.unitNamed('รีม');
    sheet = await materials.unitNamed('แผ่น');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  describe('ให้จ่าย (MRQ-31–MRQ-33, Q4, Q16, P2)', () => {
    it('decides a Requested Item as ให้จ่าย in full with one Planned Allocation: its state, the Allowed Quantity, the plan with its Conversion Snapshot and Base Quantity, and one history entry', async () => {
      const { requestable, stockMaterial } = await offeredIn();
      const stockName = (await materials.materialOf(stockMaterial)).name;
      const { id, itemId } = await requestFor(requestable, '5');

      const res = await allow(id, itemId, [[stockMaterial, '5']]);

      expect(res.statusCode).toBe(200);
      const page = res.json();
      expect(page).toMatchObject({ version: 2, state: 'DECIDED' });
      expect(page.requested_items[0]).toMatchObject({ state: 'ALLOWED', can_decide: false });
      expect(page.requested_items[0].decision).toEqual({
        number: 1,
        allowed_quantity: '5',
        is_partial: false,
        reason: null,
        decided_by: officer.id,
        decided_by_username: 'officer_plan',
        decided_at: expect.any(String),
        planned_allocations: [
          { stock_material: { id: stockMaterial, name: stockName, is_active: true }, quantity: '5', base_unit: { unit_id: ream, name: 'รีม' }, conversion_factor: '1', base_quantity: '5', is_compatible: true },
        ],
      });
      expect(page.history.map(({ kind, requested_item_ids }: any) => ({ kind, requested_item_ids }))).toEqual([
        { kind: 'CREATED', requested_item_ids: null },
        { kind: 'REQUESTED_ITEM_DECIDED', requested_item_ids: [itemId] },
      ]);
      expect(await requestOf(id, officer)).toEqual(page);
    });

    it('decides ให้จ่ายบางส่วน over two Stock Materials, one counting the Request Unit at 500 แผ่น: the Allowed Quantity is their sum, each kept with its Conversion Snapshot and Base Quantity, with the reason', async () => {
      const { requestable } = await offeredIn();
      const stock = await compatible(requestable, { name: 'A กระดาษ A4 (คลัง)' });
      const copier = await countedInSheets(requestable, { name: 'B กระดาษถ่ายเอกสาร' });
      const { id, itemId } = await requestFor(requestable, '5');

      const res = await allow(id, itemId, [[copier, '1'], [stock, '2.0']], { reason: 'มีไม่พอ\nจ่ายเท่าที่มี' });

      expect(res.statusCode).toBe(200);
      expect(res.json().requested_items[0].decision).toMatchObject({
        allowed_quantity: '3',
        is_partial: true,
        reason: 'มีไม่พอ\nจ่ายเท่าที่มี',
        planned_allocations: [
          { stock_material: { id: stock, name: 'A กระดาษ A4 (คลัง)', is_active: true }, quantity: '2', base_unit: { unit_id: ream, name: 'รีม' }, conversion_factor: '1', base_quantity: '2', is_compatible: true },
          { stock_material: { id: copier, name: 'B กระดาษถ่ายเอกสาร', is_active: true }, quantity: '1', base_unit: { unit_id: sheet, name: 'แผ่น' }, conversion_factor: '500', base_quantity: '500', is_compatible: true },
        ],
      });
      expect(res.json()).toMatchObject({ state: 'DECIDED' });
    });

    it('keeps each Planned Allocation as it was decided when the Conversion Factor changes afterwards (R6)', async () => {
      const { requestable } = await offeredIn();
      const copier = await countedInSheets(requestable);
      const { id, itemId } = await requestFor(requestable, '2');
      expect((await allow(id, itemId, [[copier, '2']])).statusCode).toBe(200);
      const decided = (await requestOf(id, officer)).requested_items[0].decision;

      const units = materials.unitsAsRead(await materials.materialOf(copier));
      const changed = { ...units, alternate_units: units.alternate_units.map((unit: any) => ({ ...unit, conversion_factor: '400' })) };
      expect((await materials.replaceUnits(copier, changed)).statusCode).toBe(200);

      expect(decided.planned_allocations).toEqual([expect.objectContaining({ quantity: '2', base_unit: { unit_id: sheet, name: 'แผ่น' }, conversion_factor: '500', base_quantity: '1000' })]);
      expect((await requestOf(id, officer)).requested_items[0].decision).toEqual(decided);
    });
  });

  describe('the reason (Q8, SQ1)', () => {
    it('needs a reason when the plan adds up to less than the Requested Quantity, refused as NOT_DECIDABLE naming it, and writes nothing', async () => {
      const { requestable, stockMaterial } = await offeredIn();
      const { id, itemId } = await requestFor(requestable, '5');
      const before = await requestOf(id, officer);
      const problem = {
        field: 'reason',
        message: 'reason is required when the Allowed Quantity 3 is below the Requested Quantity 5',
        code: 'REQUIRED_BELOW_REQUESTED_QUANTITY',
        allowed_quantity: '3',
        requested_quantity: '5',
        ...inReams(),
      };

      await expectNotDecidable(await allow(id, itemId, [[stockMaterial, '3']]), id, before, [problem]);
      await expectNotDecidable(await allow(id, itemId, [[stockMaterial, '3']], { reason: ' \t ' }), id, before, [problem]);
      const res = await allow(id, itemId, [[stockMaterial, '3']], { reason: '  มีไม่พอ  ' });
      expect(res.statusCode).toBe(200);
      expect(res.json().requested_items[0].decision).toMatchObject({ allowed_quantity: '3', is_partial: true, reason: 'มีไม่พอ' });
    });

    it('takes a plan in full with a reason or without one', async () => {
      const { requestable, stockMaterial } = await offeredIn();
      const first = await requestFor(requestable, '5');
      const second = await requestFor(requestable, '5');

      const withReason = await allow(first.id, first.itemId, [[stockMaterial, '5']], { reason: 'ครบตามที่ขอ' });
      const without = await allow(second.id, second.itemId, [[stockMaterial, '5']], { reason: '' });

      expect(withReason.json().requested_items[0].decision).toMatchObject({ allowed_quantity: '5', is_partial: false, reason: 'ครบตามที่ขอ' });
      expect(without.json().requested_items[0].decision).toMatchObject({ allowed_quantity: '5', is_partial: false, reason: null });
    });
  });

  describe('a plan refused before any lock (VALIDATION_FAILED, #270 P2, P5)', () => {
    // A decide refused as VALIDATION_FAILED with `message` and the one `problem` it carries, or none where the decide
    // form cannot cause it (#369), and the Material Request `id` left as `before`.
    const expectInvalid = async (res: Answer, message: string, id: string, before: unknown, problem?: Record<string, unknown>) => {
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ statusCode: 400, code: 'VALIDATION_FAILED', error: 'VALIDATION_FAILED', message, ...(problem && { problems: [{ ...problem, message }] }) });
      expect(await requestOf(id, officer)).toEqual(before);
    };

    it('refuses ให้จ่าย with no Planned Allocation or more than 50 and ไม่ให้จ่าย with any, before it reads the Material Request', async () => {
      const { requestable, stockMaterial } = await offeredIn();
      const { id, itemId } = await requestFor(requestable, '5');
      const before = await requestOf(id, officer);
      const none = 'planned_allocations must hold at least one Planned Allocation when the outcome is ALLOWED';
      const noLine = { field: 'planned_allocations', code: 'NO_LINE' };
      const fiftyOne = Array.from({ length: 51 }, (): [string, string] => [crypto.randomUUID(), '1']);

      await expectInvalid(await allow(id, itemId, []), none, id, before, noLine);
      await expectInvalid(await decide(id, itemId, { outcome: 'ALLOWED', reason: null }), none, id, before, noLine);
      await expectInvalid(await allow(id, itemId, fiftyOne), 'planned_allocations must hold at most 50 Planned Allocations', id, before, { field: 'planned_allocations', code: 'TOO_MANY_LINES', max_lines: 50 });
      await expectInvalid(await decide(id, itemId, { plan: [{ stock_material_id: stockMaterial, quantity: '5' }] }), 'planned_allocations must be empty when the outcome is DENIED', id, before);
      // No Material Request has this id, and the plan is refused first.
      await expectInvalid(await allow(crypto.randomUUID(), itemId, [], { version: 1 }), none, id, before, noLine);
      // Fifty is the most a Decision holds.
      const fifty: string[] = [];
      for (let n = 0; n < 49; n++) {
        fifty.push(await compatible(requestable));
      }
      await expectInvalid(await allow(id, itemId, [[stockMaterial, '1'], ...fifty.map((stock): [string, string] => [stock, '0'])]), 'planned_allocations[1].quantity must be greater than 0', id, before, {
        field: 'planned_allocations[1].quantity',
        code: 'NOT_GREATER_THAN_ZERO',
      });
      await expectNotDecidable(await allow(id, itemId, [[stockMaterial, '1'], ...fifty.map((stock): [string, string] => [stock, '1'])]), id, before, [aboveRequested('50', '5')]);
    });

    it('refuses a Stock Material that is not a UUID or is named twice, naming both rows, and a quantity that is not a decimal above 0 of at most four places', async () => {
      const { requestable, stockMaterial } = await offeredIn();
      const other = await compatible(requestable);
      const { id, itemId } = await requestFor(requestable, '5');
      const before = await requestOf(id, officer);

      // The decide form lists each Compatible Stock Material once and sends its id, so it causes neither of the first two.
      const quantity = 'planned_allocations[0].quantity';
      for (const [plan, message, code] of [
        [[[stockMaterial, '1'], ['กระดาษ', '1']], 'planned_allocations[1].stock_material_id must be a valid UUID'],
        [[[other, '1'], [stockMaterial, '1'], [stockMaterial.toUpperCase(), '1']], 'planned_allocations[2].stock_material_id repeats the Stock Material of planned_allocations[1]'],
        [[[stockMaterial, 'หนึ่ง']], `${quantity} must be a decimal number`, 'NOT_A_DECIMAL'],
        [[[stockMaterial, '0']], `${quantity} must be greater than 0`, 'NOT_GREATER_THAN_ZERO'],
        [[[stockMaterial, '-1']], `${quantity} must be greater than 0`, 'NOT_GREATER_THAN_ZERO'],
        [[[stockMaterial, '1.00001']], `${quantity} must have at most four decimal places`, 'TOO_MANY_DECIMAL_PLACES'],
        [[[stockMaterial, '100000000000000']], `${quantity} is too large`, 'OUT_OF_RANGE'],
      ] as [[string, string][], string, string?][]) {
        await expectInvalid(await allow(id, itemId, plan, { reason: 'มีไม่พอ' }), message, id, before, code === undefined ? undefined : { field: quantity, code });
      }
    });
  });

  describe('the rules a plan meets under the lock (NOT_DECIDABLE, #270 P5)', () => {
    const notCompatible = (row: number) => ({
      field: `planned_allocations[${row}].stock_material_id`,
      message: `planned_allocations[${row}].stock_material_id is not a Compatible Stock Material of the Requestable Material`,
      code: 'NOT_COMPATIBLE_STOCK_MATERIAL',
    });

    it('plans only a current Compatible Stock Material: an ended one, one never added and no Stock Material at all are each refused on their row, with the sum above the Requested Quantity, all at once (MRQ-33, Q18)', async () => {
      const { requestable, stockMaterial } = await offeredIn();
      const ended = await compatible(requestable);
      expect((await end(requestable, ended)).statusCode).toBe(200);
      const neverAdded = await materials.created({ base_unit: { unit_id: ream } });
      const { id, itemId } = await requestFor(requestable, '5');
      const before = await requestOf(id, officer);

      await expectNotDecidable(await allow(id, itemId, [[stockMaterial, '2'], [ended, '1'], [neverAdded, '1'], [crypto.randomUUID(), '2']]), id, before, [
        notCompatible(1),
        notCompatible(2),
        notCompatible(3),
        aboveRequested('6', '5'),
      ]);
    });

    it('decides a Requestable Material with no current Compatible Stock Material only as ไม่ให้จ่าย (R5)', async () => {
      const { requestable, stockMaterial } = await offeredIn();
      const { id, itemId } = await requestFor(requestable, '5');
      expect((await end(requestable, stockMaterial)).statusCode).toBe(200);
      const before = await requestOf(id, officer);

      await expectNotDecidable(await allow(id, itemId, [[stockMaterial, '5']]), id, before, [notCompatible(0)]);
      const denied = await decide(id, itemId, { reason: 'ไม่มีวัสดุในคลัง' });
      expect(denied.statusCode).toBe(200);
      expect(denied.json().requested_items[0]).toMatchObject({ state: 'DENIED', decision: { allowed_quantity: null, is_partial: false, planned_allocations: [] } });
    });

    it('plans an Inactive Stock Material and one never counted, above any stock, and writes no Stock Movement (Q5, Q7, MRQ-07)', async () => {
      const { requestable } = await offeredIn();
      const inactive = await compatible(requestable);
      expect((await materials.inactivate(inactive, { expected_version: (await materials.materialOf(inactive)).version })).statusCode).toBe(200);
      const { id, itemId } = await requestFor(requestable, '500');
      const movements = async () => (await api.pool.query('SELECT count(*)::int AS n FROM stock_movements')).rows[0].n;
      const before = await movements();

      const res = await allow(id, itemId, [[inactive, '500']]);

      expect(res.statusCode).toBe(200);
      expect(res.json().requested_items[0]).toMatchObject({ state: 'ALLOWED', decision: { allowed_quantity: '500', is_partial: false } });
      expect(await movements()).toBe(before);
    });

    // The Units write and the Compatible Stock Material rules keep the Request Unit an active Unit of each Compatible
    // Stock Material, so these change the database directly (#272 start decision SQ4).
    it('plans a Stock Material only where the Request Unit is an active Unit of it: one without the Unit and one where it is Inactive are refused on their rows (SQ4)', async () => {
      const { requestable, stockMaterial } = await offeredIn();
      const withoutUnit = await countedInSheets(requestable);
      const inactiveUnit = await countedInSheets(requestable);
      await api.pool.query('DELETE FROM stock_material_units WHERE stock_material_id = $1 AND unit_id = $2', [withoutUnit, ream]);
      await api.pool.query('UPDATE stock_material_units SET is_active = false WHERE stock_material_id = $1 AND unit_id = $2', [inactiveUnit, ream]);
      const { id, itemId } = await requestFor(requestable, '5');
      const before = await requestOf(id, officer);
      const unusable = (row: number) => ({
        field: `planned_allocations[${row}].stock_material_id`,
        message: `planned_allocations[${row}].stock_material_id does not count the Request Unit as an active Unit`,
        code: 'REQUEST_UNIT_NOT_ACTIVE',
        ...inReams(),
      });

      await expectNotDecidable(await allow(id, itemId, [[stockMaterial, '3'], [withoutUnit, '1'], [inactiveUnit, '1']]), id, before, [unusable(1), unusable(2)]);
    });

    it('refuses a fraction while the Requestable Material counts in whole numbers, though the Stock Material does not (MC-07)', async () => {
      const { requestable } = await offeredIn();
      const fractional = await compatible(requestable, { units: { base_unit: { unit_id: ream, whole_number_only: false } } });
      const { id, itemId } = await requestFor(requestable, '5');
      const before = await requestOf(id, officer);

      await expectNotDecidable(await allow(id, itemId, [[fractional, '1.5']], { reason: 'มีไม่พอ' }), id, before, [
        {
          field: 'planned_allocations[0].quantity',
          message: 'planned_allocations[0].quantity must be a whole number, as its Requestable Material counts in whole numbers',
          code: 'FRACTION_OF_WHOLE_NUMBER_REQUESTABLE_MATERIAL',
          ...inReams(),
        },
      ]);
    });

    it('refuses each quantity the converter refuses, its Base Unit rules included, on the row (SQ2)', async () => {
      const { requestable } = await offeredIn(ream, { wholeNumberOnly: false });
      const wholeReams = await compatible(requestable);
      const halfSheet = await countedInSheets(requestable, { factor: '0.5', wholeNumberOnly: false, baseWholeNumberOnly: false });
      const wholeSheets = await countedInSheets(requestable, { factor: '3', wholeNumberOnly: false });
      const huge = await countedInSheets(requestable, { factor: '99999999999999', wholeNumberOnly: false });
      const { id, itemId } = await requestFor(requestable, '10');
      const before = await requestOf(id, officer);

      await expectNotDecidable(await allow(id, itemId, [[wholeReams, '0.5'], [halfSheet, '0.0001'], [wholeSheets, '0.5'], [huge, '2']], { reason: 'มีไม่พอ' }), id, before, [
        { field: 'planned_allocations[0].quantity', message: 'planned_allocations[0].quantity must be a whole number in its Unit', code: 'FRACTION_IN_WHOLE_NUMBER_UNIT' },
        { field: 'planned_allocations[1].quantity', message: 'planned_allocations[1].quantity gives a Base Quantity with more than four decimal places', code: 'BASE_QUANTITY_TOO_MANY_DECIMAL_PLACES' },
        { field: 'planned_allocations[2].quantity', message: 'planned_allocations[2].quantity gives a Base Quantity that is not whole, as its Base Unit counts in whole numbers', code: 'BASE_QUANTITY_NOT_WHOLE' },
        { field: 'planned_allocations[3].quantity', message: 'planned_allocations[3].quantity gives a Base Quantity that is too large', code: 'BASE_QUANTITY_OUT_OF_RANGE' },
      ]);
      // The same rows within the rules save, each at its own factor.
      const res = await allow(id, itemId, [[wholeReams, '1'], [halfSheet, '0.0002'], [wholeSheets, '1'], [huge, '1']], { reason: 'มีไม่พอ' });
      expect(res.statusCode).toBe(200);
      expect(res.json().requested_items[0].decision.planned_allocations.map(({ quantity, base_quantity }: any) => [quantity, base_quantity]).sort()).toEqual(
        [['0.0002', '0.0001'], ['1', '1'], ['1', '3'], ['1', '99999999999999']].sort()
      );
    });
  });

  describe('who reads the Planned Allocations (P6)', () => {
    it('gives them to the Supply Officer and the Administrator, and not to the Requester, whose page has no key for them; one holding both roles gets them', async () => {
      const both = await api.actor('requester_officer_plan', 'REQUESTER');
      await api.pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'SUPPLY_OFFICER')", [both.id]);
      const { requestable, stockMaterial } = await offeredIn();
      const { material_request_id: id } = await created([item(requestable, '5')], {}, both);
      const itemId = (await requestOf(id, both)).requested_items[0].id;
      expect((await allow(id, itemId, [[stockMaterial, '5']])).statusCode).toBe(200);

      const [byOfficer, byAdmin, byBoth] = await Promise.all([requestOf(id, officer), requestOf(id, admin), requestOf(id, both)]);
      expect(byOfficer.requested_items[0].decision.planned_allocations).toHaveLength(1);
      expect(byAdmin.requested_items[0].decision).toEqual(byOfficer.requested_items[0].decision);
      expect(byBoth.requested_items[0].decision).toEqual(byOfficer.requested_items[0].decision);
      const { planned_allocations: _plan, ...seenByAll } = byOfficer.requested_items[0].decision;
      const requesterOf = (await created([item(requestable, '5')])).material_request_id;
      const requesterItem = (await requestOf(requesterOf)).requested_items[0].id;
      expect((await allow(requesterOf, requesterItem, [[stockMaterial, '5']])).statusCode).toBe(200);
      const byRequester = (await requestOf(requesterOf, requester)).requested_items[0].decision;
      expect(byRequester).not.toHaveProperty('planned_allocations');
      expect(Object.keys(byRequester).sort()).toEqual(Object.keys(seenByAll).sort());
      expect(byRequester).toMatchObject({ allowed_quantity: '5', is_partial: false });
    });

    // The reader holds material-request:create too and reads their own Material Request, which needs no view.
    it('gives them, and the earlier Decisions (F011-T4), only while the reader holds material-request:view, and fails closed when the lookup fails', async () => {
      const both = await api.actor('requester_officer_plan_gate', 'REQUESTER');
      await api.pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'SUPPLY_OFFICER')", [both.id]);
      const { requestable, stockMaterial } = await offeredIn();
      const { material_request_id: id } = await created([item(requestable, '5')], {}, both);
      const itemId = (await requestOf(id, both)).requested_items[0].id;
      expect((await allow(id, itemId, [[stockMaterial, '5']])).statusCode).toBe(200);
      expect((await reviseAllow(id, itemId, [[stockMaterial, '4']])).statusCode).toBe(200);
      const read = () => api.get(both, `/material-requests/${id}`);

      expect((await read()).json().requested_items[0].decision.planned_allocations).toHaveLength(1);
      expect((await read()).json().requested_items[0].earlier_decisions).toHaveLength(1);
      // F011-T6 (#276 SQ1): the warning too.
      expect((await read()).json().requested_items[0].has_plan_warning).toBe(false);
      const denied = await withCapabilityAnswer(api.app, 'material-request:view', async () => false, read);
      expect(denied.statusCode).toBe(200);
      expect(denied.json().requested_items[0].decision).not.toHaveProperty('planned_allocations');
      expect(denied.json().requested_items[0]).not.toHaveProperty('earlier_decisions');
      expect(denied.json().requested_items[0]).not.toHaveProperty('has_plan_warning');
      const failed = await withCapabilityAnswer(api.app, 'material-request:view', async () => { throw new Error('lookup failed'); }, read);
      expect(failed.statusCode).toBe(500);
      expect(failed.json().error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected internal server error occurred.' });
    });
  });

  describe('what the decide form reads (decision-context, R10)', () => {
    const contextOf = (id: string, itemId: string, actor: Actor = officer) => api.get(actor, `/material-requests/${id}/requested-items/${itemId}/decision-context`);

    it('gives the Supply Officer the Requested Item, its Requestable Material and its current Compatible Stock Materials by name, an Inactive one included, each with its Base Unit and how it counts the Request Unit', async () => {
      const name = `กระดาษ A4 ${crypto.randomUUID().slice(0, 6)}`;
      const { requestable, stockMaterial: ended } = await offeredIn(ream, { name, wholeNumberOnly: false });
      const copier = await countedInSheets(requestable, { name: 'ข กระดาษถ่ายเอกสาร', wholeNumberOnly: false });
      const reams = await compatible(requestable, { name: 'ก กระดาษ A4 (คลัง)' });
      const spare = await compatible(requestable, { name: 'ค กระดาษสำรอง' });
      expect((await materials.inactivate(spare, { expected_version: (await materials.materialOf(spare)).version })).statusCode).toBe(200);
      const without = await countedInSheets(requestable, { name: 'ง กระดาษไม่มีรีม' });
      expect((await end(requestable, ended)).statusCode).toBe(200);
      const { id, itemId } = await requestFor(requestable, '2.5');
      // Unreachable through the API (#272 start decision SQ4).
      await api.pool.query('DELETE FROM stock_material_units WHERE stock_material_id = $1 AND unit_id = $2', [without, ream]);

      const res = await contextOf(id, itemId);

      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      const reamUnit = { unit_id: ream, name: 'รีม' };
      const sheetUnit = { unit_id: sheet, name: 'แผ่น' };
      // F011-T3: none has a Stock Movement (material-request-decision-stock-context.test.ts).
      // F011-T5: and nothing awaits on any (material-request-decision-awaiting-issue.test.ts).
      const noFigures = { current_stock: null, has_stock_movement: false, low_stock: false, awaiting_issue: '0' };
      expect(res.json()).toEqual({
        material_request_id: id,
        version: 1,
        requested_item: { id: itemId, position: 0, requested_quantity: '2.5', request_unit: reamUnit, state: 'PENDING' },
        requestable_material: { id: requestable, name, whole_number_only: false },
        compatible_stock_materials: [
          { stock_material_id: reams, name: 'ก กระดาษ A4 (คลัง)', is_active: true, base_unit: reamUnit, request_unit: { conversion_factor: '1', whole_number_only: true, is_active: true }, ...noFigures },
          { stock_material_id: copier, name: 'ข กระดาษถ่ายเอกสาร', is_active: true, base_unit: sheetUnit, request_unit: { conversion_factor: '500', whole_number_only: false, is_active: true }, ...noFigures },
          { stock_material_id: spare, name: 'ค กระดาษสำรอง', is_active: false, base_unit: reamUnit, request_unit: { conversion_factor: '1', whole_number_only: true, is_active: true }, ...noFigures },
          { stock_material_id: without, name: 'ง กระดาษไม่มีรีม', is_active: true, base_unit: sheetUnit, request_unit: null, ...noFigures },
        ],
        // F011-T4: a Pending Requested Item has no Decision to start a revise from.
        decision: null,
      });
      // Once decided, it gives the Requested Item's state and the version now.
      expect((await allow(id, itemId, [[copier, '2.5']])).statusCode).toBe(200);
      expect((await contextOf(id, itemId)).json()).toMatchObject({ version: 2, requested_item: { state: 'ALLOWED' } });
    });

    it('answers 404 as the decide does, and 400 for an id that is not a UUID', async () => {
      const { requestable } = await offeredIn();
      const { id, itemId } = await requestFor(requestable, '5');
      const other = await requestFor(requestable, '5');

      for (const [res, status, code, message] of [
        [await contextOf(crypto.randomUUID(), itemId), 404, 'NOT_FOUND', 'Material Request not found'],
        [await contextOf(id, crypto.randomUUID()), 404, 'NOT_FOUND', 'Requested Item not found'],
        [await contextOf(id, other.itemId), 404, 'NOT_FOUND', 'Requested Item not found'],
        [await contextOf('not-a-uuid', itemId), 400, 'INVALID_ID', 'Material Request ID must be a valid UUID string'],
        [await contextOf(id, 'not-a-uuid'), 400, 'INVALID_ID', 'Requested Item ID must be a valid UUID string'],
      ] as [Answer, number, string, string][]) {
        expect(res.statusCode).toBe(status);
        expect(res.json()).toMatchObject({ code, message });
      }
    });

    it('reads in one snapshot: a Cancel that commits while the decision-context is being read shows nowhere in it', async () => {
      const { requestable } = await offeredIn();
      const { id, itemId } = await requestFor(requestable, '5');
      const before = await contextOf(id, itemId);
      const version = before.json().version;
      let cancel: Answer | undefined;

      // The read waits at its Requested Item, which names its Request Unit, after it has read the Material Request's
      // version; a Cancel touches no Unit, so it commits meanwhile.
      const [read] = await whileWriting(
        { sql: 'LOCK TABLE units IN ACCESS EXCLUSIVE MODE', params: [] },
        () => [contextOf(id, itemId)],
        async () => {
          await untilWaitingOnTable('units');
          cancel = await cancelRequest(id, { version, note: 'ระหว่างอ่าน' });
        }
      );

      expect(cancel!.statusCode).toBe(200);
      expect(read.statusCode).toBe(200);
      expect(read.json()).toEqual(before.json());
      expect((await contextOf(id, itemId)).json()).toMatchObject({ version: version + 1, requested_item: { state: 'CANCELLED' } });
    });

    it('answers only the holder of material-request:decide, refusing the six other roles and anyone without a session, and fails closed when the lookup fails', async () => {
      const { requestable } = await offeredIn();
      const { id, itemId } = await requestFor(requestable, '5');
      const others = await Promise.all(
        (['ADMINISTRATOR', 'READ_ONLY', 'ASSET_CUSTODIAN', 'VERIFICATION_STAFF', 'SYSTEM_MAINTAINER', 'REQUESTER'] as const).map((role) => api.actor(`context_${role.toLowerCase()}`, role))
      );

      for (const other of others) {
        const res = await contextOf(id, itemId, other);
        expect(res.statusCode).toBe(403);
        expect(res.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
      }
      const anonymous = await api.app.inject({ method: 'GET', url: `/material-requests/${id}/requested-items/${itemId}/decision-context` });
      expect([401, 403]).toContain(anonymous.statusCode);
      const denied = await withCapabilityAnswer(api.app, 'material-request:decide', async () => false, () => contextOf(id, itemId));
      expect(denied.statusCode).toBe(403);
      expect(denied.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
      const failed = await withCapabilityAnswer(api.app, 'material-request:decide', async () => { throw new Error('lookup failed'); }, () => contextOf(id, itemId));
      expect(failed.statusCode).toBe(500);
      expect(failed.json().error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected internal server error occurred.' });
      expect((await contextOf(id, itemId)).statusCode).toBe(200);
    });
  });

  describe('retry token (Q21, R11)', () => {
    it('answers the same plan in another order with the first answer, and refuses one quantity or one Stock Material changed, writing nothing', async () => {
      const { requestable, stockMaterial } = await offeredIn();
      const second = await compatible(requestable);
      const third = await compatible(requestable);
      const { id, itemId } = await requestFor(requestable, '5');
      const token = crypto.randomUUID();
      const first = await allow(id, itemId, [[stockMaterial, '2'], [second, '3']], { version: 1, token });
      expect(first.statusCode).toBe(200);
      const before = await requestOf(id, officer);

      const replay = await allow(id, itemId, [[second, '3.000'], [stockMaterial.toUpperCase(), '2']], { version: 1, token });
      expect(replay.statusCode).toBe(200);
      expect(replay.json()).toEqual(first.json());

      for (const plan of [
        [[stockMaterial, '2'], [second, '2']],
        [[stockMaterial, '2'], [third, '3']],
        [[stockMaterial, '5']],
      ] as [string, string][][]) {
        const res = await allow(id, itemId, plan, { version: 1, token, reason: null });
        expect(res.statusCode).toBe(409);
        expect(res.json()).toMatchObject({ code: 'RETRY_TOKEN_PAYLOAD_MISMATCH', message: 'Retry token reused with different payload is rejected without writes' });
      }
      expect(await requestOf(id, officer)).toEqual(before);
    });
  });
});
