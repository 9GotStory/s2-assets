import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialRequestHelpers } from './support/material-request-helpers.ts';
import { openingBalanceHelpers } from './support/opening-balance-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';

// F011-T5 (#275, #270): while deciding, the Supply Officer reads each Compatible Stock Material's Awaiting Issue (รอจ่าย)
// beside its Current Stock: what the Planned Allocations of the other Requested Items that are ให้จ่าย plan to take of
// it, in its Base Unit. It is context only: never subtracted, never part of Low Stock, never part of a check (MRQ-21,
// MSL-08, MC-19, MC-20, Q15, Q23, P3; start decisions SQ1–SQ4, comment 7366089188). The form read's permissions are
// tested in material-request-decision-plan.test.ts.
describe('Awaiting Issue on the decide form (Seam A - F011-T5)', () => {
  let api: ApiHarness;
  let requester: Actor;
  let officer: Actor;
  let readonly: Actor;
  // The Unit most Requestable Materials here are asked for in, and a smaller one some Stock Materials count in.
  let ream: string;
  let sheet: string;

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const { item, created, requestOf, allow, revise, reviseAllow, cancelItem } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
  const { requestableIn, add } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));
  const openingBalances = openingBalanceHelpers(() => ({ api, officer, reader: readonly }));

  const contextOf = (id: string, itemId: string) => api.get(officer, `/material-requests/${id}/requested-items/${itemId}/decision-context`);

  // The Awaiting Issue the form of the Requested Item `itemId` gives each Compatible Stock Material, by id.
  const awaitingOn = async (id: string, itemId: string): Promise<Record<string, unknown>> => {
    const res = await contextOf(id, itemId);
    expect(res.statusCode).toBe(200);
    return Object.fromEntries(res.json().compatible_stock_materials.map(({ stock_material_id, awaiting_issue }: any) => [stock_material_id, awaiting_issue]));
  };

  // A Material Request of one Requested Item asking for `quantity` of `requestable`: its id and the Requested Item's.
  const requestFor = async (requestable: string, quantity: string) => {
    const { material_request_id: id } = await created([item(requestable, quantity)]);
    return { id, itemId: (await requestOf(id)).requested_items[0].id as string };
  };

  // Copier paper counted in แผ่น, 500 to the รีม: its id.
  const copierPaper = () =>
    materials.created({ name: `กระดาษถ่ายเอกสาร ${crypto.randomUUID().slice(0, 6)}`, base_unit: { unit_id: sheet }, alternate_units: [{ unit_id: ream, conversion_factor: '500' }] });

  beforeAll(async () => {
    api = await startApiHarness();
    requester = await api.actor('requester_awaiting_issue', 'REQUESTER');
    officer = await api.actor('officer_awaiting_issue', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_awaiting_issue', 'READ_ONLY');
    ream = await materials.unitNamed('รีม');
    sheet = await materials.unitNamed('แผ่น');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  it('adds up, in the Base Unit, the plans of two Requestable Materials asked for in different Request Units, and leaves out the Requested Item whose form it is (MRQ-21, Q15, R1, R2, R4)', async () => {
    const stockMaterial = await copierPaper();
    // A second Compatible Stock Material of the Requestable Material asked for in รีม, also counted in แผ่น: its own figure.
    const otherBrand = await copierPaper();
    const inReams = await requestableIn(ream);
    const inSheets = await requestableIn(sheet);
    expect((await add(inReams, stockMaterial)).statusCode).toBe(200);
    expect((await add(inReams, otherBrand)).statusCode).toBe(200);
    expect((await add(inSheets, stockMaterial)).statusCode).toBe(200);
    // 2 รีม is 1000 แผ่น; 300 แผ่น is 300 แผ่น; 1 รีม of the other is 500 แผ่น.
    const byReams = await requestFor(inReams, '3');
    const bySheets = await requestFor(inSheets, '400');
    const pending = await requestFor(inReams, '1');
    expect((await allow(byReams.id, byReams.itemId, [[stockMaterial, '2'], [otherBrand, '1']])).statusCode).toBe(200);
    expect((await allow(bySheets.id, bySheets.itemId, [[stockMaterial, '300']], { reason: 'ให้ตามที่มี' })).statusCode).toBe(200);

    expect(await awaitingOn(pending.id, pending.itemId)).toEqual({ [stockMaterial]: '1300', [otherBrand]: '500' });
    // Each ให้จ่าย Requested Item's own form leaves its own plan out.
    expect(await awaitingOn(byReams.id, byReams.itemId)).toEqual({ [stockMaterial]: '300', [otherBrand]: '0' });
    expect(await awaitingOn(bySheets.id, bySheets.itemId)).toEqual({ [stockMaterial]: '1000' });
  });

  it('counts only the current Decision of a Requested Item that is ให้จ่าย: a revised plan in place of the one before it, nothing once revised to ไม่ให้จ่าย or Cancelled, and never the Requested Item in hand, before or after its own Decisions (MRQ-21, Q15, R3, R4, R5)', async () => {
    const requestable = await requestableIn(ream);
    const other = await requestableIn(ream);
    const stockMaterial = await materials.created({ name: `กระดาษ A4 ${crypto.randomUUID().slice(0, 6)}`, base_unit: { unit_id: ream } });
    expect((await add(requestable, stockMaterial)).statusCode).toBe(200);
    expect((await add(other, stockMaterial)).statusCode).toBe(200);
    // One Material Request of two Requested Items, each of its own Requestable Material, and another whose Pending
    // Requested Item watches the figure.
    const { material_request_id: id } = await created([item(requestable, '5'), item(other, '5')]);
    const [first, second] = (await requestOf(id)).requested_items.map(({ id: itemId }: { id: string }) => itemId as string);
    const watcher = await requestFor(requestable, '1');
    const watched = () => awaitingOn(watcher.id, watcher.itemId);

    // Nothing awaits: "0", never none (SQ3).
    expect(await watched()).toEqual({ [stockMaterial]: '0' });
    expect(await awaitingOn(id, first)).toEqual({ [stockMaterial]: '0' });

    expect((await allow(id, first, [[stockMaterial, '3']], { reason: 'ให้ตามที่มี' })).statusCode).toBe(200);
    expect(await watched()).toEqual({ [stockMaterial]: '3' });
    // Its own form leaves its plan out after its first Decision; the other Requested Item of its Material Request counts it.
    expect(await awaitingOn(id, first)).toEqual({ [stockMaterial]: '0' });
    expect(await awaitingOn(id, second)).toEqual({ [stockMaterial]: '3' });

    // A revised plan counts in place of the one before it, and still not on its own form.
    expect((await reviseAllow(id, first, [[stockMaterial, '2']])).statusCode).toBe(200);
    expect(await watched()).toEqual({ [stockMaterial]: '2' });
    expect(await awaitingOn(id, first)).toEqual({ [stockMaterial]: '0' });

    expect((await allow(id, second, [[stockMaterial, '1']], { reason: 'ให้ตามที่มี' })).statusCode).toBe(200);
    expect(await watched()).toEqual({ [stockMaterial]: '3' });
    expect(await awaitingOn(id, first)).toEqual({ [stockMaterial]: '1' });

    // Revised to ไม่ให้จ่าย, the first counts for nothing, its earlier ให้จ่าย Decisions included.
    expect((await revise(id, first, { outcome: 'DENIED', reason: 'ใช้ของเดิมก่อน' })).statusCode).toBe(200);
    expect(await watched()).toEqual({ [stockMaterial]: '1' });

    // Cancelled, the second counts for nothing.
    expect((await cancelItem(id, second)).statusCode).toBe(200);
    expect(await watched()).toEqual({ [stockMaterial]: '0' });
  });

  it('takes part in no check and is never subtracted: a plan above Current Stock together with the Awaiting Issue is saved by a decide and by a revise, Low Stock ignores it, and the Stock Material page and list read the same stock as before with no figure of it (MRQ-21, MSL-08, MC-19, MC-20, Q7, R6, R7)', async () => {
    const requestable = await requestableIn(ream);
    const name = `กระดาษ A4 ${crypto.randomUUID().slice(0, 6)}`;
    // 10 รีม, Minimum Stock 5.
    const stockMaterial = await materials.created({ name, base_unit: { unit_id: ream }, minimum_stock: '5' });
    expect((await add(requestable, stockMaterial)).statusCode).toBe(200);
    await openingBalances.confirmed([openingBalances.line(stockMaterial, ream, '10')]);
    const stockOnPage = async () => {
      const { current_stock, has_stock_movement, low_stock, ...rest } = await materials.materialOf(stockMaterial);
      return { figures: { current_stock, has_stock_movement, low_stock }, fields: Object.keys(rest).sort() };
    };
    const stockInList = async () => {
      const res = await api.get(readonly, `/stock-materials?search=${encodeURIComponent(name)}`);
      expect(res.statusCode).toBe(200);
      const [{ current_stock, has_stock_movement, low_stock, ...rest }] = res.json().items;
      return { figures: { current_stock, has_stock_movement, low_stock }, fields: Object.keys(rest).sort() };
    };
    const pageBefore = await stockOnPage();
    const listBefore = await stockInList();
    expect(pageBefore.figures).toEqual({ current_stock: '10', has_stock_movement: true, low_stock: false });
    expect(listBefore.figures).toEqual(pageBefore.figures);

    const earlier = await requestFor(requestable, '8');
    expect((await allow(earlier.id, earlier.itemId, [[stockMaterial, '8']])).statusCode).toBe(200);
    const { id, itemId } = await requestFor(requestable, '5');
    const read = await contextOf(id, itemId);
    expect(read.statusCode).toBe(200);
    // 10 in stock and 8 awaiting stand side by side; 10 - 8 is below the Minimum Stock, yet it is not Low Stock (MC-20).
    // The row carries no other figure, so nothing gives their difference.
    const [row] = read.json().compatible_stock_materials;
    expect(row).toMatchObject({ current_stock: '10', has_stock_movement: true, low_stock: false, awaiting_issue: '8' });
    expect(Object.keys(row).sort()).toEqual(['awaiting_issue', 'base_unit', 'current_stock', 'has_stock_movement', 'is_active', 'low_stock', 'name', 'request_unit', 'stock_material_id']);

    // 5 more over 8 awaiting is above the 10 in stock; it saves, and so does a revise to 4 (Q7).
    expect((await allow(id, itemId, [[stockMaterial, '5']])).statusCode).toBe(200);
    expect((await reviseAllow(id, itemId, [[stockMaterial, '4']])).statusCode).toBe(200);
    expect((await awaitingOn(id, itemId))[stockMaterial]).toBe('8');

    expect(await stockOnPage()).toEqual(pageBefore);
    expect(await stockInList()).toEqual(listBefore);
    // The page and the list keep Feature 010's fields alone: no Awaiting Issue and no figure that takes it off (Q15, R6).
    // F011-T6 (#276 R3) adds to the page how many ให้จ่าย Requested Items plan it, a count and no stock figure.
    // F013-T9 (#342 R1) adds to both the first Negative Running Balance date, which no Awaiting Issue enters.
    // F014-T3 (#395 R7) adds to the page the Stocktake Rounds with a count of it, names and no stock figure.
    expect(pageBefore.fields).toEqual([
      'allowed_requested_item_count',
      'brand',
      'can_inactivate',
      'can_manage',
      'can_reactivate',
      'created_by',
      'created_by_username',
      'history',
      'id',
      'is_active',
      'material_category',
      'minimum_stock',
      'model',
      'name',
      'negative_running_balance_date',
      'note',
      'recorded_at',
      'specification',
      'stocktake_rounds_with_count',
      'units',
      'version',
    ]);
    expect(listBefore.fields).toEqual(['base_unit', 'brand', 'id', 'is_active', 'material_category', 'minimum_stock', 'model', 'name', 'negative_running_balance_date', 'specification']);
  });

  it('counts only the Planned Allocations recorded in the Stock Material\'s Base Unit now, leaving out one kept from before a Base Unit change (#275 start decision SQ2)', async () => {
    const requestable = await requestableIn(ream);
    // Counted in รีม, with no Stock Movement, so its Base Unit may still change (MC-21).
    const stockMaterial = await materials.created({ name: `กระดาษ A4 ${crypto.randomUUID().slice(0, 6)}`, base_unit: { unit_id: ream } });
    expect((await add(requestable, stockMaterial)).statusCode).toBe(200);
    const before = await requestFor(requestable, '2');
    expect((await allow(before.id, before.itemId, [[stockMaterial, '2']])).statusCode).toBe(200);
    const watcher = await requestFor(requestable, '1');
    expect(await awaitingOn(watcher.id, watcher.itemId)).toEqual({ [stockMaterial]: '2' });

    // Now counted in แผ่น, 500 to the รีม: 1 รีม planned after it is 500 แผ่น.
    const { version } = await materials.materialOf(stockMaterial);
    const changed = await materials.replaceUnits(stockMaterial, {
      expected_version: version,
      base_unit: { unit_id: sheet, whole_number_only: true },
      alternate_units: [{ unit_id: ream, conversion_factor: '500', whole_number_only: false, is_active: true }],
    });
    expect(changed.statusCode).toBe(200);
    const after = await requestFor(requestable, '1');
    expect((await allow(after.id, after.itemId, [[stockMaterial, '1']])).statusCode).toBe(200);

    const res = await contextOf(watcher.id, watcher.itemId);
    expect(res.json().compatible_stock_materials).toMatchObject([{ stock_material_id: stockMaterial, base_unit: { unit_id: sheet }, awaiting_issue: '500' }]);
  });

  it('gives an Inactive Compatible Stock Material its Awaiting Issue too (Q5, R5)', async () => {
    const requestable = await requestableIn(ream);
    const stockMaterial = await materials.created({ name: `กระดาษ A4 (สำรอง) ${crypto.randomUUID().slice(0, 6)}`, base_unit: { unit_id: ream } });
    expect((await add(requestable, stockMaterial)).statusCode).toBe(200);
    const planned = await requestFor(requestable, '3');
    expect((await allow(planned.id, planned.itemId, [[stockMaterial, '3']])).statusCode).toBe(200);
    expect((await materials.inactivate(stockMaterial, { expected_version: (await materials.materialOf(stockMaterial)).version })).statusCode).toBe(200);
    const { id, itemId } = await requestFor(requestable, '1');

    const res = await contextOf(id, itemId);
    expect(res.json().compatible_stock_materials).toMatchObject([{ stock_material_id: stockMaterial, is_active: false, awaiting_issue: '3' }]);
  });
});
