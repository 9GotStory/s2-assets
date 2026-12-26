import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialRequestHelpers } from './support/material-request-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';

// F011-T6 (#276, #270): ending a Compatible Stock Material and making a Stock Material Inactive stay allowed while
// Requested Items that are ให้จ่าย plan it, and leave every Decision as it was (MRQ-30, Q18). Before either, the
// Supply Officer reads how many plan it; afterwards each Planned Allocation says whether it is still a current
// Compatible Stock Material and whether it is Inactive, and the Requested Item carries a warning (Q5, Q18, P6, P10;
// start decisions SQ1–SQ4, comment 7370690022).
describe('Counts and warnings when the catalog changes (Seam A - F011-T6)', () => {
  let api: ApiHarness;
  let requester: Actor;
  let officer: Actor;
  let readonly: Actor;
  let admin: Actor;
  // A Requester who is also a Supply Officer (#270 Authorization).
  let both: Actor;
  // The Unit the Requestable Materials here are asked for in and their Stock Materials count in.
  let ream: string;

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const { item, created, requestOf, allow, decide, reviseAllow, revise, cancelItem } = materialRequestHelpers(() => ({
    api,
    requester,
    officer,
    reader: readonly,
    requestUnit: ream,
  }));
  const { requestableIn, requestableOf, add, end } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));

  // A Stock Material counted in รีม, added as a Compatible Stock Material of each of `requestables`.
  const compatibleWith = async (...requestables: string[]) => {
    const stockMaterial = await materials.created({ name: `วัสดุ ${crypto.randomUUID().slice(0, 8)}`, base_unit: { unit_id: ream } });
    for (const requestable of requestables) {
      expect((await add(requestable, stockMaterial)).statusCode).toBe(200);
    }
    return stockMaterial;
  };

  // A Material Request of one Requested Item asking for `quantity` of `requestable`: its id and the Requested Item's.
  const requestFor = async (requestable: string, quantity = '5') => {
    const { material_request_id: id } = await created([item(requestable, quantity)]);
    return { id, itemId: (await requestOf(id)).requested_items[0].id as string };
  };

  // The Requestable Material read's count for each of its Compatible Stock Materials, by Stock Material id (R2).
  const countsOn = async (requestable: string, actor: Actor = readonly): Promise<Record<string, unknown>> =>
    Object.fromEntries(
      (await requestableOf(requestable, actor)).compatible_stock_materials.map(({ stock_material_id, allowed_requested_item_count }: any) => [stock_material_id, allowed_requested_item_count])
    );

  // The Stock Material read's count (R3).
  const countOf = async (stockMaterial: string, actor: Actor = readonly): Promise<unknown> => (await materials.materialOf(stockMaterial, actor)).allowed_requested_item_count;

  // The Material Request `id` as the Supply Officer reads it, without what T6 derives from today's catalog (the two flags
  // of each Planned Allocation and the Requested Item's warning): what MRQ-30 keeps as it was decided.
  const recordedOf = async (id: string) => {
    const page = await requestOf(id, officer);
    const plan = (rows: any[]) => rows.map(({ is_compatible: _compatible, stock_material: { is_active: _active, ...stockMaterial }, ...row }) => ({ ...row, stock_material: stockMaterial }));
    const decision = (made: any) => made && { ...made, planned_allocations: plan(made.planned_allocations) };
    return {
      ...page,
      requested_items: page.requested_items.map(({ has_plan_warning: _warning, ...requested }: any) => ({
        ...requested,
        decision: decision(requested.decision),
        earlier_decisions: requested.earlier_decisions.map(decision),
      })),
    };
  };

  // Makes the Stock Material `stockMaterial` Inactive at the version its page has now.
  const inactivated = async (stockMaterial: string) => materials.inactivate(stockMaterial, { expected_version: (await materials.materialOf(stockMaterial)).version });

  beforeAll(async () => {
    api = await startApiHarness();
    requester = await api.actor('requester_catalog_change', 'REQUESTER');
    officer = await api.actor('officer_catalog_change', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_catalog_change', 'READ_ONLY');
    admin = await api.actor('admin_catalog_change', 'ADMINISTRATOR');
    both = await api.actor('requester_officer_catalog_change', 'REQUESTER');
    await api.pool.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'SUPPLY_OFFICER')`, [both.id]);
    ream = await materials.unitNamed('รีม');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  it("counts, on the Requestable Material read for its own Requested Items and on the Stock Material read for every one, only the Requested Items that are ให้จ่าย whose current Decision plans it (R1–R4)", async () => {
    const paper = await requestableIn(ream);
    const otherPaper = await requestableIn(ream);
    const copier = await compatibleWith(paper, otherPaper);
    const spare = await compatibleWith(paper);
    const idle = await compatibleWith(paper);
    // Before any Decision, every count is 0.
    expect(await countsOn(paper)).toEqual({ [copier]: 0, [spare]: 0, [idle]: 0 });
    expect(await countOf(copier)).toBe(0);

    // Pending, ให้จ่าย twice, ไม่ให้จ่าย, ให้จ่าย then Cancelled, ให้จ่าย then revised onto another Stock Material, and
    // ให้จ่าย then revised to ไม่ให้จ่าย.
    await requestFor(paper);
    const allowed = await requestFor(paper);
    expect((await allow(allowed.id, allowed.itemId, [[copier, '2']], { reason: 'ให้ตามที่มี' })).statusCode).toBe(200);
    const split = await requestFor(paper);
    expect((await allow(split.id, split.itemId, [[copier, '1'], [spare, '1']], { reason: 'แบ่งสองคลัง' })).statusCode).toBe(200);
    const denied = await requestFor(paper);
    expect((await decide(denied.id, denied.itemId)).statusCode).toBe(200);
    const cancelled = await requestFor(paper);
    expect((await allow(cancelled.id, cancelled.itemId, [[copier, '5']])).statusCode).toBe(200);
    expect((await cancelItem(cancelled.id, cancelled.itemId)).statusCode).toBe(200);
    const moved = await requestFor(paper);
    expect((await allow(moved.id, moved.itemId, [[copier, '5']])).statusCode).toBe(200);
    expect((await reviseAllow(moved.id, moved.itemId, [[spare, '5']])).statusCode).toBe(200);
    const withdrawn = await requestFor(paper);
    expect((await allow(withdrawn.id, withdrawn.itemId, [[copier, '5']])).statusCode).toBe(200);
    expect((await revise(withdrawn.id, withdrawn.itemId, { reason: 'งบประมาณถูกตัด' })).statusCode).toBe(200);
    // The other Requestable Material's ให้จ่าย plans copier too.
    const other = await requestFor(otherPaper);
    expect((await allow(other.id, other.itemId, [[copier, '3']], { reason: 'ให้ตามที่มี' })).statusCode).toBe(200);

    expect(await countsOn(paper)).toEqual({ [copier]: 2, [spare]: 2, [idle]: 0 });
    expect(await countsOn(otherPaper)).toEqual({ [copier]: 1 });
    expect(await countOf(copier)).toBe(3);
    expect(await countOf(spare)).toBe(2);
    expect(await countOf(idle)).toBe(0);
  });

  it('ends a Compatible Stock Material, the last one too, and makes a Stock Material Inactive while ให้จ่าย Requested Items plan them, leaving every Decision and Planned Allocation, the version and the history as they were (MRQ-30, Q18, R6)', async () => {
    const paper = await requestableIn(ream);
    const copier = await compatibleWith(paper);
    const spare = await compatibleWith(paper);
    const split = await requestFor(paper);
    expect((await allow(split.id, split.itemId, [[copier, '2'], [spare, '1']], { reason: 'แบ่งสองคลัง' })).statusCode).toBe(200);
    // One revised already, so that it has an earlier Decision too.
    const revised = await requestFor(paper);
    expect((await allow(revised.id, revised.itemId, [[copier, '1']], { reason: 'ให้ตามที่มี' })).statusCode).toBe(200);
    expect((await reviseAllow(revised.id, revised.itemId, [[copier, '3']])).statusCode).toBe(200);
    const before = [await recordedOf(split.id), await recordedOf(revised.id)];
    expect(await countsOn(paper)).toEqual({ [copier]: 2, [spare]: 1 });

    expect((await end(paper, copier)).statusCode).toBe(200);
    expect((await inactivated(spare)).statusCode).toBe(200);
    // spare is now the last current one.
    expect((await end(paper, spare)).statusCode).toBe(200);

    expect([await recordedOf(split.id), await recordedOf(revised.id)]).toEqual(before);
    // An ended Compatible Stock Material keeps its count, and so does an Inactive Stock Material.
    const page = await requestableOf(paper);
    expect(page.compatible_stock_materials.map(({ stock_material_id, is_current, allowed_requested_item_count }: any) => [stock_material_id, is_current, allowed_requested_item_count])).toEqual(
      expect.arrayContaining([
        [copier, false, 2],
        [spare, false, 1],
      ])
    );
    expect(await countOf(spare)).toBe(1);
    expect((await materials.materialOf(spare)).is_active).toBe(false);
  });

  it("marks each Planned Allocation, of the current and the earlier Decisions, as still a current Compatible Stock Material of its Requested Item's Requestable Material and as active, from today's catalog, and warns on a Requested Item that is ให้จ่าย with an ended or Inactive row in its current Decision, for holders of material-request:view alone (Q5, Q18, P6, P10, SQ1, R7–R9)", async () => {
    const paper = await requestableIn(ream);
    const otherPaper = await requestableIn(ream);
    // copier is ended for paper alone, spare goes Inactive, gone both, plain neither.
    const copier = await compatibleWith(paper, otherPaper);
    const spare = await compatibleWith(paper);
    const gone = await compatibleWith(paper);
    const plain = await compatibleWith(paper);
    const allowedWith = async (plan: [string, string][], requestable = paper) => {
      const request = await requestFor(requestable);
      expect((await allow(request.id, request.itemId, plan, { reason: 'ให้ตามที่มี' })).statusCode).toBe(200);
      return request;
    };
    const endedRow = await allowedWith([
      [copier, '1'],
      [plain, '1'],
    ]);
    const inactiveRow = await allowedWith([[spare, '2']]);
    const bothRow = await allowedWith([[gone, '1']]);
    const untouched = await allowedWith([[plain, '1']]);
    const elsewhere = await allowedWith([[copier, '1']], otherPaper);
    const cancelled = await allowedWith([[copier, '1']]);
    expect((await cancelItem(cancelled.id, cancelled.itemId)).statusCode).toBe(200);
    const movedAway = await allowedWith([[copier, '1']]);
    expect((await reviseAllow(movedAway.id, movedAway.itemId, [[plain, '1']])).statusCode).toBe(200);
    const denied = await requestFor(paper);
    expect((await decide(denied.id, denied.itemId)).statusCode).toBe(200);
    // A Requester who is also a Supply Officer reads their own Material Request in full (#270 Authorization).
    const { material_request_id: ownId } = await created([item(paper, '5')], {}, both);
    const ownItemId = (await requestOf(ownId, both)).requested_items[0].id;
    expect((await allow(ownId, ownItemId, [[copier, '1']], { reason: 'ให้ตามที่มี' })).statusCode).toBe(200);

    // The flags of each Planned Allocation of `decision`, by Stock Material id.
    const flagsOf = (decision: any) =>
      Object.fromEntries(decision.planned_allocations.map(({ stock_material, is_compatible }: any) => [stock_material.id, { is_compatible, is_active: stock_material.is_active }]));
    const itemOf = async (id: string, actor: Actor = officer) => (await requestOf(id, actor)).requested_items[0];
    const now = { is_compatible: true, is_active: true };
    const endedNow = { is_compatible: false, is_active: true };
    const inactiveNow = { is_compatible: true, is_active: false };

    // Before any change, every row is current and active, and no Requested Item warns.
    expect(flagsOf((await itemOf(endedRow.id)).decision)).toEqual({ [copier]: now, [plain]: now });
    expect((await itemOf(endedRow.id)).has_plan_warning).toBe(false);

    expect((await end(paper, copier)).statusCode).toBe(200);
    expect((await end(paper, gone)).statusCode).toBe(200);
    expect((await inactivated(spare)).statusCode).toBe(200);
    expect((await inactivated(gone)).statusCode).toBe(200);

    const endedItem = await itemOf(endedRow.id);
    expect(flagsOf(endedItem.decision)).toEqual({ [copier]: endedNow, [plain]: now });
    expect(endedItem.has_plan_warning).toBe(true);
    const inactiveItem = await itemOf(inactiveRow.id);
    expect(flagsOf(inactiveItem.decision)).toEqual({ [spare]: inactiveNow });
    expect(inactiveItem.has_plan_warning).toBe(true);
    const bothItem = await itemOf(bothRow.id);
    expect(flagsOf(bothItem.decision)).toEqual({ [gone]: { is_compatible: false, is_active: false } });
    expect(bothItem.has_plan_warning).toBe(true);
    expect((await itemOf(untouched.id)).has_plan_warning).toBe(false);
    // Ended for paper only: still a current Compatible Stock Material of otherPaper.
    const elsewhereItem = await itemOf(elsewhere.id);
    expect(flagsOf(elsewhereItem.decision)).toEqual({ [copier]: now });
    expect(elsewhereItem.has_plan_warning).toBe(false);
    // A Cancelled Requested Item keeps its rows' flags and has no warning (SQ1).
    const cancelledItem = await itemOf(cancelled.id);
    expect(cancelledItem.state).toBe('CANCELLED');
    expect(flagsOf(cancelledItem.decision)).toEqual({ [copier]: endedNow });
    expect(cancelledItem.has_plan_warning).toBe(false);
    // Only the current Decision warns; an earlier one's rows carry their flags too.
    const movedItem = await itemOf(movedAway.id);
    expect(flagsOf(movedItem.decision)).toEqual({ [plain]: now });
    expect(flagsOf(movedItem.earlier_decisions[0])).toEqual({ [copier]: endedNow });
    expect(movedItem.has_plan_warning).toBe(false);
    const deniedItem = await itemOf(denied.id);
    expect(deniedItem.state).toBe('DENIED');
    expect(deniedItem.decision.planned_allocations).toEqual([]);
    expect(deniedItem.has_plan_warning).toBe(false);

    // The Administrator, and the Requester who is also a Supply Officer on their own Material Request, read them too.
    const asAdmin = await itemOf(endedRow.id, admin);
    expect(flagsOf(asAdmin.decision)).toEqual({ [copier]: endedNow, [plain]: now });
    expect(asAdmin.has_plan_warning).toBe(true);
    const own = await itemOf(ownId, both);
    expect(flagsOf(own.decision)).toEqual({ [copier]: endedNow });
    expect(own.has_plan_warning).toBe(true);
    // The Requester's payload holds none of it (Q19, P6).
    const asRequester = await itemOf(endedRow.id, requester);
    expect(asRequester).not.toHaveProperty('has_plan_warning');
    expect(asRequester).not.toHaveProperty('earlier_decisions');
    expect(asRequester.decision).not.toHaveProperty('planned_allocations');
    expect(asRequester.decision.allowed_quantity).toBe('2');

    // From today's catalog (R8): copier added again and spare reactivated clear their flags; gone stays both.
    expect((await add(paper, copier)).statusCode).toBe(200);
    expect((await materials.reactivate(spare, { expected_version: (await materials.materialOf(spare)).version })).statusCode).toBe(200);
    const readded = await itemOf(endedRow.id);
    expect(flagsOf(readded.decision)).toEqual({ [copier]: now, [plain]: now });
    expect(readded.has_plan_warning).toBe(false);
    const reactivated = await itemOf(inactiveRow.id);
    expect(flagsOf(reactivated.decision)).toEqual({ [spare]: now });
    expect(reactivated.has_plan_warning).toBe(false);
    expect((await itemOf(bothRow.id)).has_plan_warning).toBe(true);
  });

  it("gives the decide form each row of the current Decision with its Stock Material's name, whether it is still a current Compatible Stock Material and whether it is active, an ended one included though it is no longer offered (SQ1, SQ2, R7)", async () => {
    const paper = await requestableIn(ream);
    const copier = await compatibleWith(paper);
    const spare = await compatibleWith(paper);
    const plain = await compatibleWith(paper);
    const request = await requestFor(paper);
    expect((await allow(request.id, request.itemId, [[copier, '1'], [spare, '1'], [plain, '2']], { reason: 'แบ่งสามคลัง' })).statusCode).toBe(200);
    expect((await end(paper, copier)).statusCode).toBe(200);
    expect((await inactivated(spare)).statusCode).toBe(200);

    const res = await api.get(officer, `/material-requests/${request.id}/requested-items/${request.itemId}/decision-context`);
    expect(res.statusCode).toBe(200);
    const context = res.json();
    const nameOf = async (stockMaterial: string) => (await materials.materialOf(stockMaterial)).name;
    const row = async (stockMaterial: string, quantity: string, is_compatible: boolean, is_active: boolean) => ({
      stock_material_id: stockMaterial,
      name: await nameOf(stockMaterial),
      quantity,
      is_compatible,
      is_active,
    });
    const byId = (rows: any[]) => [...rows].sort((a, b) => a.stock_material_id.localeCompare(b.stock_material_id));
    expect(byId(context.decision.planned_allocations)).toEqual(byId([await row(copier, '1', false, true), await row(spare, '1', true, false), await row(plain, '2', true, true)]));
    // The ended one is offered no more; the Inactive one still is (Q5).
    expect(context.compatible_stock_materials.map(({ stock_material_id }: any) => stock_material_id).sort()).toEqual([spare, plain].sort());

    // A Pending Requested Item has no Decision to start from.
    const pending = await requestFor(paper);
    const pendingContext = await api.get(officer, `/material-requests/${pending.id}/requested-items/${pending.itemId}/decision-context`);
    expect(pendingContext.json().decision).toBeNull();
  });

  it('refuses a revise that keeps a row whose Compatible Stock Material was ended, and saves one that keeps a row whose Stock Material went Inactive after it was planned (Q5, Q18, MRQ-26, P10, R10)', async () => {
    const paper = await requestableIn(ream);
    const copier = await compatibleWith(paper);
    const spare = await compatibleWith(paper);
    const request = await requestFor(paper);
    expect((await allow(request.id, request.itemId, [[copier, '2'], [spare, '1']], { reason: 'แบ่งสองคลัง' })).statusCode).toBe(200);
    expect((await end(paper, copier)).statusCode).toBe(200);
    expect((await inactivated(spare)).statusCode).toBe(200);
    const before = await requestOf(request.id, officer);
    // The rows sent in the order they were planned, copier first.
    const kept = await reviseAllow(request.id, request.itemId, [[copier, '2'], [spare, '1']], { reason: 'ยังใช้ของเดิม' });
    expect(kept.statusCode).toBe(409);
    expect(kept.json()).toMatchObject({
      code: 'NOT_DECIDABLE',
      message: 'The Decision cannot be saved: planned_allocations[0].stock_material_id is not a Compatible Stock Material of the Requestable Material',
    });
    expect(kept.json().problems).toEqual([
      {
        field: 'planned_allocations[0].stock_material_id',
        message: 'planned_allocations[0].stock_material_id is not a Compatible Stock Material of the Requestable Material',
        code: 'NOT_COMPATIBLE_STOCK_MATERIAL',
      },
    ]);
    expect(await requestOf(request.id, officer)).toEqual(before);

    const saved = await reviseAllow(request.id, request.itemId, [[spare, '1']], { reason: 'ใช้ของที่หยุดใช้ที่ยังเหลือ' });
    expect(saved.statusCode).toBe(200);
    const revised = saved.json().requested_items[0];
    expect(revised.decision).toMatchObject({ number: 2, allowed_quantity: '1', reason: 'ใช้ของที่หยุดใช้ที่ยังเหลือ' });
    expect(revised.decision.planned_allocations.map(({ stock_material, is_compatible }: any) => [stock_material.id, is_compatible, stock_material.is_active])).toEqual([[spare, true, false]]);
    // Still Inactive, it still warns.
    expect(revised.has_plan_warning).toBe(true);
  });

  it('gives the counts to every holder of material:view and refuses the Requester both reads, in the Feature 002 shape (R5, R14)', async () => {
    const paper = await requestableIn(ream);
    const copier = await compatibleWith(paper);
    const request = await requestFor(paper);
    expect((await allow(request.id, request.itemId, [[copier, '1']], { reason: 'ให้ตามที่มี' })).statusCode).toBe(200);
    for (const reader of [readonly, admin, officer]) {
      expect(await countsOn(paper, reader)).toEqual({ [copier]: 1 });
      expect(await countOf(copier, reader)).toBe(1);
    }
    for (const url of [`/requestable-materials/${paper}`, `/stock-materials/${copier}`]) {
      const res = await api.get(requester, url);
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
      expect(res.body).not.toContain('allowed_requested_item_count');
    }
  });
});
