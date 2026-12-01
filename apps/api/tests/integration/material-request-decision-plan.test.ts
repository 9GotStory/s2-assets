import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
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
  // The Unit the Requestable Materials here are asked for in, and a smaller one some Stock Materials count in.
  let ream: string;
  let sheet: string;

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const { offeredIn, item, created, requestOf, decide, allow } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
  const { add, end } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));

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
  const expectNotDecidable = async (res: Answer, id: string, before: unknown, problems: { field: string; message: string }[]) => {
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'NOT_DECIDABLE', message: `The Decision cannot be saved: ${problems.map(({ message }) => message).join('; ')}` });
    expect(res.json().problems).toEqual(problems);
    expect(await requestOf(id, officer)).toEqual(before);
  };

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
          { stock_material: { id: stockMaterial, name: stockName }, quantity: '5', base_unit: { unit_id: ream, name: 'รีม' }, conversion_factor: '1', base_quantity: '5' },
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
          { stock_material: { id: stock, name: 'A กระดาษ A4 (คลัง)' }, quantity: '2', base_unit: { unit_id: ream, name: 'รีม' }, conversion_factor: '1', base_quantity: '2' },
          { stock_material: { id: copier, name: 'B กระดาษถ่ายเอกสาร' }, quantity: '1', base_unit: { unit_id: sheet, name: 'แผ่น' }, conversion_factor: '500', base_quantity: '500' },
        ],
      });
      expect(res.json()).toMatchObject({ state: 'DECIDED' });
    });
  });

  describe('the reason (Q8, SQ1)', () => {
    it('needs a reason when the plan adds up to less than the Requested Quantity, refused as NOT_DECIDABLE naming it, and writes nothing', async () => {
      const { requestable, stockMaterial } = await offeredIn();
      const { id, itemId } = await requestFor(requestable, '5');
      const before = await requestOf(id, officer);
      const problem = { field: 'reason', message: 'reason is required when the Allowed Quantity 3 is below the Requested Quantity 5' };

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
    // A decide refused as VALIDATION_FAILED with `message`, and the Material Request `id` left as `before`.
    const expectInvalid = async (res: Answer, message: string, id: string, before: unknown) => {
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: 'VALIDATION_FAILED', message });
      expect(await requestOf(id, officer)).toEqual(before);
    };

    it('refuses ให้จ่าย with no Planned Allocation or more than 50 and ไม่ให้จ่าย with any, before it reads the Material Request', async () => {
      const { requestable, stockMaterial } = await offeredIn();
      const { id, itemId } = await requestFor(requestable, '5');
      const before = await requestOf(id, officer);
      const none = 'planned_allocations must hold at least one Planned Allocation when the outcome is ALLOWED';
      const fiftyOne = Array.from({ length: 51 }, (): [string, string] => [crypto.randomUUID(), '1']);

      await expectInvalid(await allow(id, itemId, []), none, id, before);
      await expectInvalid(await decide(id, itemId, { outcome: 'ALLOWED', reason: null }), none, id, before);
      await expectInvalid(await allow(id, itemId, fiftyOne), 'planned_allocations must hold at most 50 Planned Allocations', id, before);
      await expectInvalid(await decide(id, itemId, { plan: [{ stock_material_id: stockMaterial, quantity: '5' }] }), 'planned_allocations must be empty when the outcome is DENIED', id, before);
      // No Material Request has this id, and the plan is refused first.
      await expectInvalid(await allow(crypto.randomUUID(), itemId, [], { version: 1 }), none, id, before);
      // Fifty is the most a Decision holds.
      const fifty: string[] = [];
      for (let n = 0; n < 49; n++) {
        fifty.push(await compatible(requestable));
      }
      await expectInvalid(await allow(id, itemId, [[stockMaterial, '1'], ...fifty.map((stock): [string, string] => [stock, '0'])]), 'planned_allocations[1].quantity must be greater than 0', id, before);
      await expectNotDecidable(await allow(id, itemId, [[stockMaterial, '1'], ...fifty.map((stock): [string, string] => [stock, '1'])]), id, before, [
        { field: 'planned_allocations', message: 'planned_allocations add up to 50, above the Requested Quantity 5' },
      ]);
    });

    it('refuses a Stock Material that is not a UUID or is named twice, naming both rows, and a quantity that is not a decimal above 0 of at most four places', async () => {
      const { requestable, stockMaterial } = await offeredIn();
      const other = await compatible(requestable);
      const { id, itemId } = await requestFor(requestable, '5');
      const before = await requestOf(id, officer);

      for (const [plan, message] of [
        [[[stockMaterial, '1'], ['กระดาษ', '1']], 'planned_allocations[1].stock_material_id must be a valid UUID'],
        [[[stockMaterial, '1'], [other, '1'], [stockMaterial.toUpperCase(), '1']], 'planned_allocations[2].stock_material_id repeats the Stock Material of planned_allocations[0]'],
        [[[stockMaterial, 'หนึ่ง']], 'planned_allocations[0].quantity must be a decimal number'],
        [[[stockMaterial, '0']], 'planned_allocations[0].quantity must be greater than 0'],
        [[[stockMaterial, '1.00001']], 'planned_allocations[0].quantity must have at most four decimal places'],
        [[[stockMaterial, '100000000000000']], 'planned_allocations[0].quantity is too large'],
      ] as [[string, string][], string][]) {
        await expectInvalid(await allow(id, itemId, plan, { reason: 'มีไม่พอ' }), message, id, before);
      }
    });
  });

  describe('the rules a plan meets under the lock (NOT_DECIDABLE, #270 P5)', () => {
    const notCompatible = (row: number) => ({
      field: `planned_allocations[${row}].stock_material_id`,
      message: `planned_allocations[${row}].stock_material_id is not a Compatible Stock Material of the Requestable Material`,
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
        { field: 'planned_allocations', message: 'planned_allocations add up to 6, above the Requested Quantity 5' },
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
      });

      await expectNotDecidable(await allow(id, itemId, [[stockMaterial, '3'], [withoutUnit, '1'], [inactiveUnit, '1']]), id, before, [unusable(1), unusable(2)]);
    });

    it('refuses a fraction while the Requestable Material counts in whole numbers, though the Stock Material does not (MC-07)', async () => {
      const { requestable } = await offeredIn();
      const fractional = await compatible(requestable, { units: { base_unit: { unit_id: ream, whole_number_only: false } } });
      const { id, itemId } = await requestFor(requestable, '5');
      const before = await requestOf(id, officer);

      await expectNotDecidable(await allow(id, itemId, [[fractional, '1.5']], { reason: 'มีไม่พอ' }), id, before, [
        { field: 'planned_allocations[0].quantity', message: 'planned_allocations[0].quantity must be a whole number, as its Requestable Material counts in whole numbers' },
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
        { field: 'planned_allocations[0].quantity', message: 'planned_allocations[0].quantity must be a whole number in its Unit' },
        { field: 'planned_allocations[1].quantity', message: 'planned_allocations[1].quantity gives a Base Quantity with more than four decimal places' },
        { field: 'planned_allocations[2].quantity', message: 'planned_allocations[2].quantity gives a Base Quantity that is not whole, as its Base Unit counts in whole numbers' },
        { field: 'planned_allocations[3].quantity', message: 'planned_allocations[3].quantity gives a Base Quantity that is too large' },
      ]);
      // The same rows within the rules save, each at its own factor.
      const res = await allow(id, itemId, [[wholeReams, '1'], [halfSheet, '0.0002'], [wholeSheets, '1'], [huge, '1']], { reason: 'มีไม่พอ' });
      expect(res.statusCode).toBe(200);
      expect(res.json().requested_items[0].decision.planned_allocations.map(({ quantity, base_quantity }: any) => [quantity, base_quantity]).sort()).toEqual(
        [['0.0002', '0.0001'], ['1', '1'], ['1', '3'], ['1', '99999999999999']].sort()
      );
    });
  });
});
