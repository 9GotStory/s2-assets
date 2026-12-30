import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { withCapabilityAnswer } from './support/capability-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { openingBalanceHelpers } from './support/opening-balance-helpers.ts';
import { stocktakeHelpers } from './support/stocktake-helpers.ts';

// F014-T2 (#394): how far the count of a Stocktake Round has come: its figures, its Items by the result of their count,
// an Item's page and the next Item Not Counted, through the composed application with real PostgreSQL (Seam A; #392 Q16,
// Q18; start decision 8149671816, SQ1, R8 to R10, R12, R13).
describe('What a Stocktake Round shows of its counts (Seam A - F014-T2)', () => {
  let api: ApiHarness;
  let officer: Actor;
  let reader: Actor;
  let ream: string;
  let box: string;

  const { created, unitNamed, brandNamed, materialCategoryNamed } = materialHelpers(() => ({ api, officer, reader }));
  const balances = openingBalanceHelpers(() => ({ api, officer, reader }));
  const { opened, counted, roundOf, roundsOf, itemsOf, itemOf, removeRounds } = stocktakeHelpers(() => ({ api, officer, reader }));

  beforeAll(async () => {
    api = await startApiHarness();
    officer = await api.actor('officer_count_read', 'SUPPLY_OFFICER');
    reader = await api.actor('readonly_count_read', 'READ_ONLY');
    [ream, box] = [await unitNamed('รีม อ่าน'), await unitNamed('กล่อง อ่าน')];
  }, 120_000);

  beforeEach(removeRounds);

  afterAll(async () => {
    await api?.close();
  });

  const material = async (category: string | null, name: string, quantity?: string, fields: Record<string, unknown> = {}) => {
    const id = await created({ name, material_category_id: category, base_unit: { unit_id: ream, whole_number_only: false }, ...fields });
    if (quantity !== undefined) {
      await balances.confirmed([balances.line(id, ream, quantity)]);
    }
    return id;
  };
  // The Items of the Round `round`, by name.
  const itemIds = async (round: string): Promise<Record<string, string>> => Object.fromEntries((await itemsOf(round, { limit: '100' })).items.map((item: any) => [item.name, item.id]));
  const namesOf = async (round: string, query: Record<string, string> = {}): Promise<string[]> => (await itemsOf(round, { limit: '100', ...query })).items.map((item: any) => item.name);
  const nextOf = async (round: string, item: string, query: Record<string, string> = {}) => {
    const res = await api.get(reader, `/stocktake-rounds/${round}/items/${item}/next-not-counted?${new URLSearchParams(query)}`);
    expect(res.statusCode, res.body).toBe(200);
    return res.json().next_item;
  };

  it('filters the Items by the result of their count, beside the other filters, and gives the figures on the Round page and the list', async () => {
    const [paper, ink] = [await materialCategoryNamed(), await materialCategoryNamed()];
    // Names in the list's order: the Material Categories' names are random, so each filter is read by name.
    for (const [name, category, quantity] of [
      ['ก นับตรง', paper, '4'],
      ['ข นับขาด', paper, '4'],
      ['ค นับเกิน', paper, '4'],
      ['ง นับศูนย์', ink, '4'],
      ['จ ยังไม่นับ', ink, '4'],
      ['ฉ ยังไม่นับ', paper, '4'],
      ['ช นับตรงที่ศูนย์', ink, undefined],
    ] as const) {
      await material(category, name, quantity);
    }
    const round = await opened([paper, ink]);
    const ids = await itemIds(round);
    expect(await roundOf(round)).toMatchObject({ item_count: 7, counted_count: 0, not_counted_count: 7, difference_count: 0 });
    for (const [name, quantity] of [['ก นับตรง', '4'], ['ข นับขาด', '3.5'], ['ค นับเกิน', '5'], ['ง นับศูนย์', '0'], ['ช นับตรงที่ศูนย์', '0']]) {
      await counted(round, ids[name], { quantity, unit_id: ream });
    }

    const figures = { item_count: 7, counted_count: 5, not_counted_count: 2, difference_count: 3 };
    expect(await roundOf(round)).toMatchObject(figures);
    expect((await roundsOf()).items[0]).toMatchObject({ id: round, ...figures });

    expect((await namesOf(round, { count_result: 'not_counted' })).sort()).toEqual(['จ ยังไม่นับ', 'ฉ ยังไม่นับ']);
    expect((await namesOf(round, { count_result: 'match' })).sort()).toEqual(['ก นับตรง', 'ช นับตรงที่ศูนย์']);
    expect((await namesOf(round, { count_result: 'short' })).sort()).toEqual(['ข นับขาด', 'ง นับศูนย์']);
    expect(await namesOf(round, { count_result: 'over' })).toEqual(['ค นับเกิน']);
    // F014-T7 (#399 SQ1): as many as the figures say.
    expect((await namesOf(round, { count_result: 'counted' })).sort()).toEqual(['ก นับตรง', 'ข นับขาด', 'ค นับเกิน', 'ง นับศูนย์', 'ช นับตรงที่ศูนย์']);
    expect((await namesOf(round, { count_result: 'difference' })).sort()).toEqual(['ข นับขาด', 'ค นับเกิน', 'ง นับศูนย์']);
    expect(await namesOf(round, { count_result: 'short', material_category_id: paper })).toEqual(['ข นับขาด']);
    expect(await namesOf(round, { count_result: 'not_counted', search: 'ฉ' })).toEqual(['ฉ ยังไม่นับ']);
    expect(await itemsOf(round, { count_result: 'not_counted', limit: '1' })).toMatchObject({ total_count: 2, has_more: true });

    const rows = (await itemsOf(round, { search: 'ข นับขาด' })).items;
    expect(rows).toHaveLength(1);
    expect(rows[0].current_count).toMatchObject({ quantity: '3.5', expected_quantity: '4', count_difference: '-0.5' });
    expect((await itemsOf(round, { search: 'จ ยังไม่นับ' })).items[0].current_count).toBeNull();
  });

  it("gives an Item's page: the identity and Snapshot Quantity it joined with, when it joined, its Round, its Units and whether the reader may count it by stocktake:record alone", async () => {
    const [category, brand] = [await materialCategoryNamed('หมวด หน้าอ่าน'), await brandNamed('ยี่ห้อ หน้าอ่าน')];
    const id = await material(category, 'กระดาษ หน้าอ่าน', '7', {
      brand_id: brand,
      model: 'เอสี่',
      specification: '80 แกรม',
      alternate_units: [{ unit_id: box, conversion_factor: '12', whole_number_only: true }],
    });
    const before = Date.now();
    const round = await opened([category], { name: 'รอบ หน้าอ่าน' });
    const item = (await itemsOf(round)).items[0].id;

    const page = await itemOf(round, item, officer);
    expect(page).toEqual({
      id: item,
      stock_material_id: id,
      name: 'กระดาษ หน้าอ่าน',
      brand_name: 'ยี่ห้อ หน้าอ่าน',
      model: 'เอสี่',
      specification: '80 แกรม',
      material_category: { id: category, name: 'หมวด หน้าอ่าน' },
      base_unit: { unit_id: ream, name: 'รีม อ่าน' },
      is_active: true,
      snapshot_quantity: '7',
      has_stock_movement: true,
      current_count: null,
      late_addition: null,
      round: { id: round, name: 'รอบ หน้าอ่าน', state: 'OPEN' },
      joined_at: expect.any(String),
      units: [
        { unit_id: ream, name: 'รีม อ่าน', unit_is_active: true, is_base: true, conversion_factor: '1', whole_number_only: false, is_active: true },
        { unit_id: box, name: 'กล่อง อ่าน', unit_is_active: true, is_base: false, conversion_factor: '12', whole_number_only: true, is_active: true },
      ],
      count_revisions: [],
      movements_to_review: { items: [], base_quantity: '0' },
      adjustment_state: null,
      stock_adjustment: null,
      stock_adjustments: [],
      can_record: true,
      can_correct: true,
    });
    // The database's clock and this one's are the host's, seconds apart at most.
    expect(Math.abs(new Date(page.joined_at).getTime() - before)).toBeLessThan(60_000);

    expect((await itemOf(round, item, reader)).can_record).toBe(false);
    expect((await withCapabilityAnswer(api.app, 'stocktake:record', async () => false, () => itemOf(round, item, officer))).can_record).toBe(false);
    const failed = await withCapabilityAnswer(api.app, 'stocktake:record', async () => { throw new Error('lookup failed'); }, () => api.get(officer, `/stocktake-rounds/${round}/items/${item}`));
    expect(failed.statusCode).toBe(500);
    expect(failed.json().error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected internal server error occurred.' });
  });

  it('names the next Item Not Counted after one in the order of the list, under the same Material Category and search, starts again from the first, and names none once none is left (SQ1)', async () => {
    const [alpha, beta] = [await materialCategoryNamed('aa ถัดไป'), await materialCategoryNamed('bb ถัดไป')];
    // In the order of the list: 1 and 2 of alpha, 3 and 4 of beta, then 5 with none.
    for (const [name, category] of [['item 1 x', alpha], ['item 2', alpha], ['item 3 x', beta], ['item 4', beta], ['item 5 x', null]] as const) {
      await material(category, name);
    }
    const round = await opened([alpha, beta, 'none']);
    const all = await namesOf(round);
    expect(all.filter((name) => name.startsWith('item '))).toEqual(['item 1 x', 'item 2', 'item 3 x', 'item 4', 'item 5 x']);
    const ids = await itemIds(round);
    const next = async (from: string, query: Record<string, string> = {}) => (await nextOf(round, ids[from], { search: 'item', ...query }))?.name ?? null;
    const countOne = (name: string) => counted(round, ids[name], { quantity: '0', unit_id: ream });

    expect(await nextOf(round, ids['item 2'], { search: 'item' })).toEqual({ id: ids['item 3 x'], name: 'item 3 x' });
    expect(await next('item 1 x', { search: 'x' })).toBe('item 3 x');
    expect(await next('item 1 x', { material_category_id: beta })).toBe('item 3 x');
    expect(await next('item 1 x', { material_category_id: 'none' })).toBe('item 5 x');

    await countOne('item 3 x');
    expect(await next('item 2')).toBe('item 4');
    await countOne('item 5 x');
    // Past the last one it starts again from the first.
    expect(await next('item 4')).toBe('item 1 x');
    expect(await next('item 4', { material_category_id: beta })).toBe('item 4');
    await countOne('item 4');
    expect(await next('item 4', { material_category_id: beta })).toBeNull();
    expect(await next('item 4')).toBe('item 1 x');
    await countOne('item 1 x');
    await countOne('item 2');
    expect(await nextOf(round, ids['item 2'], { search: 'item' })).toBeNull();
  });

  it('refuses a query it does not take, and answers 404 for an Item of another Round or none and 400 for an id that is not a UUID', async () => {
    const category = await materialCategoryNamed();
    await material(category, 'กระดาษ');
    const round = await opened([category]);
    const item = (await itemsOf(round)).items[0].id;
    for (const [url, message] of [
      [`/stocktake-rounds/${round}/items?count_result=all`, 'count_result: Invalid option'],
      [`/stocktake-rounds/${round}/items/${item}/next-not-counted?count_result=short`, 'query: Unrecognized key: "count_result"'],
      [`/stocktake-rounds/${round}/items/${item}/next-not-counted?material_category_id=all`, "material_category_id: must be a valid UUID or 'none'"],
      [`/stocktake-rounds/${round}/items/${item}/expected-quantity?at=x`, 'query: Unrecognized key: "at"'],
    ]) {
      const res = await api.get(reader, url);
      expect(res.statusCode, url).toBe(400);
      expect(res.json(), url).toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringContaining(message) });
    }
    // An id in either case, with a space around it, names the Item, its count with it.
    await counted(round, item, { quantity: '1', unit_id: ream });
    expect((await api.get(reader, `/stocktake-rounds/${round.toUpperCase()}/items/%20${item.toUpperCase()}`)).json()).toEqual(await itemOf(round, item, reader));
    for (const path of ['', '/expected-quantity', '/next-not-counted']) {
      for (const [roundId, itemId] of [[crypto.randomUUID(), item], [round, crypto.randomUUID()]]) {
        const missing = await api.get(reader, `/stocktake-rounds/${roundId}/items/${itemId}${path}`);
        expect(missing.statusCode, path).toBe(404);
        expect(missing.json()).toMatchObject({ code: 'NOT_FOUND', message: 'Stocktake Item not found' });
      }
      for (const [roundId, itemId] of [['abc', item], [round, 'abc']]) {
        const notUuid = await api.get(reader, `/stocktake-rounds/${roundId}/items/${itemId}${path}`);
        expect(notUuid.statusCode, path).toBe(400);
        expect(notUuid.json()).toMatchObject({ code: 'INVALID_ID', message: 'Stocktake Round ID and Stocktake Item ID must be valid UUID strings' });
      }
    }
  });

  it('answers every read to the holders of material:view, refusing the three other roles, anyone without a session and a Supply Officer whose material:view is denied, and fails closed when the lookup fails', async () => {
    const category = await materialCategoryNamed();
    await material(category, 'กระดาษ');
    const round = await opened([category]);
    const item = (await itemsOf(round)).items[0].id;
    const actorsOf = (roles: readonly ('ADMINISTRATOR' | 'VERIFICATION_STAFF' | 'ASSET_CUSTODIAN' | 'SYSTEM_MAINTAINER' | 'REQUESTER')[]) =>
      Promise.all(roles.map((role) => api.actor(`count_read_${role.toLowerCase()}`, role)));
    const holders = [officer, reader, ...(await actorsOf(['ADMINISTRATOR', 'VERIFICATION_STAFF']))];
    const others = await actorsOf(['ASSET_CUSTODIAN', 'SYSTEM_MAINTAINER', 'REQUESTER']);

    for (const path of ['', '/expected-quantity', '/next-not-counted']) {
      const url = `/stocktake-rounds/${round}/items/${item}${path}`;
      for (const holder of holders) {
        const res = await api.get(holder, url);
        expect(res.statusCode, url).toBe(200);
        expect(res.headers['cache-control'], url).toBe('no-store');
      }
      const denied = await withCapabilityAnswer(api.app, 'material:view', async () => false, () => api.get(officer, url));
      for (const res of [denied, ...(await Promise.all(others.map((other) => api.get(other, url))))]) {
        expect(res.statusCode, url).toBe(403);
        expect(res.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
      }
      const failed = await withCapabilityAnswer(api.app, 'material:view', async () => { throw new Error('lookup failed'); }, () => api.get(officer, url));
      expect(failed.statusCode, url).toBe(500);
      expect(failed.json().error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected internal server error occurred.' });
      const signedOut = await api.app.inject({ method: 'GET', url });
      expect(signedOut.statusCode, url).toBe(401);
      expect(signedOut.json().error, url).toMatchObject({ code: 'UNAUTHORIZED', message: 'Authentication required' });
    }
  });
});
