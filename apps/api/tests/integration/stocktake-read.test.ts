import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { withCapabilityAnswer } from './support/capability-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { stocktakeHelpers } from './support/stocktake-helpers.ts';

// F014-T1 (#393): the "รอบตรวจนับวัสดุ" list, a Stocktake Round's page and its Stocktake Items, which every holder of
// material:view reads, through the composed application with real PostgreSQL (Seam A; #392 Q15, Q18; start decision
// 8133116223, R11, R12).
describe('Stocktake Round reads (Seam A - F014-T1)', () => {
  let api: ApiHarness;
  let officer: Actor;
  let reader: Actor;
  let ream: string;

  const { created, unitNamed, brandNamed, materialCategoryNamed } = materialHelpers(() => ({ api, officer, reader }));
  const { opened, roundOf, roundsOf, itemsOf, removeRounds } = stocktakeHelpers(() => ({ api, officer, reader }));

  const lookupFails = async () => {
    throw new Error('lookup failed');
  };

  beforeAll(async () => {
    api = await startApiHarness();
    officer = await api.actor('officer_stocktake_read', 'SUPPLY_OFFICER');
    reader = await api.actor('readonly_stocktake_read', 'READ_ONLY');
    ream = await unitNamed('รีม');
  }, 120_000);

  beforeEach(removeRounds);

  afterAll(async () => {
    await api?.close();
  });

  const material = (category: string | null, name: string, fields: Record<string, unknown> = {}) =>
    created({ name, material_category_id: category, base_unit: { unit_id: ream, whole_number_only: false }, ...fields });

  describe('The "รอบตรวจนับวัสดุ" list (R11)', () => {
    // Until T7 (#399): no API closes a Round, and none voids one until T4 (#396), so the Rounds that are not open are
    // planted with SQL (#393 SQ2). T7 closes them through the API instead.
    const planted = async (name: string, state: 'CLOSED' | 'VOIDED', startDate: string, recordedAt: string): Promise<string> =>
      (
        await api.pool.query(
          'INSERT INTO stocktake_rounds (name, fiscal_year, start_date, state, opened_by, recorded_at) VALUES ($1, 2568, $2, $3, $4, $5) RETURNING id',
          [name, startDate, state, officer.id, recordedAt]
        )
      ).rows[0].id;

    it('lists every Round a page at a time, the last recorded first whatever its start date, each with its label, start date, state and number of Items', async () => {
      const oldest = await planted('รอบแรก', 'CLOSED', '2026-09-30', '2026-01-01T00:00:00.000Z');
      // Two recorded at one moment, which the page break splits: the larger id first.
      const tied = [await planted('รอบที่ปิด', 'CLOSED', '2026-05-01', '2026-05-01T00:00:00.000Z'), await planted('รอบที่ยกเลิก', 'VOIDED', '2026-05-01', '2026-05-01T00:00:00.000Z')].sort().reverse();
      const category = await materialCategoryNamed();
      await material(category, 'กระดาษ');
      await material(category, 'ซอง');
      const open = await opened([category], { name: 'รอบที่เปิด', fiscal_year: 2570 });

      const first = await roundsOf('limit=2');
      const second = await roundsOf('limit=2&offset=2');

      expect(first.items.map((round: any) => round.id)).toEqual([open, tied[0]]);
      expect(second.items.map((round: any) => round.id)).toEqual([tied[1], oldest]);
      expect(first).toMatchObject({ limit: 2, offset: 0, total_count: 4, has_more: true });
      expect(second).toMatchObject({ limit: 2, offset: 2, total_count: 4, has_more: false });
      const { start_date: startDate } = await roundOf(open);
      expect(first.items[0]).toEqual({ id: open, name: 'รอบที่เปิด', fiscal_year: 2570, start_date: startDate, state: 'OPEN', item_count: 2 });
      expect(second.items[1]).toEqual({ id: oldest, name: 'รอบแรก', fiscal_year: 2568, start_date: '2026-09-30', state: 'CLOSED', item_count: 0 });
      expect([first.items[1], second.items[0]].map((round: any) => round.state).sort()).toEqual(['CLOSED', 'VOIDED']);

      const past = await roundsOf('offset=9');
      expect(past).toMatchObject({ items: [], limit: 25, total_count: 4, has_more: false });
    });

    it('says whether the reader may open one by stocktake:manage alone, and fails closed when the lookup fails', async () => {
      expect((await roundsOf('', officer)).can_open).toBe(true);
      expect((await roundsOf('', reader)).can_open).toBe(false);
      expect((await withCapabilityAnswer(api.app, 'stocktake:manage', async () => false, () => roundsOf('', officer))).can_open).toBe(false);
      const failed = await withCapabilityAnswer(api.app, 'stocktake:manage', lookupFails, () => api.get(officer, '/stocktake-rounds'));
      expect(failed.statusCode).toBe(500);
      expect(failed.json().error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected internal server error occurred.' });
    });
  });

  describe("A Round's Items (R12)", () => {
    it('orders them by Material Category then name, whatever the case, ไม่มีหมวด last, a page at a time', async () => {
      const [alpha, beta] = [await materialCategoryNamed('alpha หมวด'), await materialCategoryNamed('Beta หมวด')];
      const none = await material(null, 'aaa ไม่มีหมวด');
      const cherry = await material(beta, 'cherry');
      const banana = await material(alpha, 'Banana');
      // Two of one name, which the page break splits.
      await material(alpha, 'apple', { model: 'รุ่นหนึ่ง' });
      await material(alpha, 'apple', { model: 'รุ่นสอง' });
      const round = await opened([alpha, beta, 'none']);

      const all = await itemsOf(round);
      expect(all.items.map((item: any) => item.name)).toEqual(['apple', 'apple', 'Banana', 'cherry', 'aaa ไม่มีหมวด']);
      expect(all.items.slice(2).map((item: any) => item.stock_material_id)).toEqual([banana, cherry, none]);
      const apples = all.items.slice(0, 2).map((item: any) => item.id);
      expect(apples).toEqual([...apples].sort());

      const pages = [await itemsOf(round, { limit: '1' }), await itemsOf(round, { limit: '3', offset: '1' }), await itemsOf(round, { offset: '4' })];
      expect(pages.flatMap((page) => page.items)).toEqual(all.items);
      expect(pages[0]).toMatchObject({ limit: 1, offset: 0, total_count: 5, has_more: true });
      expect(pages[2]).toMatchObject({ limit: 25, offset: 4, total_count: 5, has_more: false });
      expect(await itemsOf(round, { offset: '50' })).toMatchObject({ items: [], total_count: 5, has_more: false });
    });

    it('filters by a Material Category or ไม่มีหมวด, and finds text in the name, Brand or Model but not the Specification', async () => {
      const [paper, ink] = [await materialCategoryNamed(), await materialCategoryNamed()];
      const byName = await material(paper, 'กระดาษ ABC100%');
      const byBrand = await material(paper, 'ซอง', { brand_id: await brandNamed('ยี่ห้อ abc100% เอ') });
      const byModel = await material(ink, 'หมึก', { model: 'x-Abc100%' });
      await material(ink, 'ปากกา', { specification: 'abc100%' });
      await material(ink, 'ดินสอ abc1000');
      const none = await material(null, 'ไม่มีหมวด abc100%');
      const round = await opened([paper, ink, 'none']);
      const found = async (query: Record<string, string>) => {
        const page = await itemsOf(round, { limit: '100', ...query });
        expect(page.total_count).toBe(page.items.length);
        return page.items.map((item: any) => item.stock_material_id);
      };

      expect((await found({ search: ' abc100% ' })).sort()).toEqual([byName, byBrand, byModel, none].sort());
      for (const id of [paper, ` ${paper} `, paper.toUpperCase()]) {
        expect((await found({ material_category_id: id })).sort(), id).toEqual([byName, byBrand].sort());
      }
      expect(await found({ material_category_id: 'none', search: 'abc100%' })).toEqual([none]);
      expect(await found({ material_category_id: ink, search: 'abc100%' })).toEqual([byModel]);
      expect(await found({ search: 'ไม่มีคำนี้' })).toEqual([]);
    });

    it("answers another Round's Items to neither", async () => {
      const [first, second] = [await materialCategoryNamed(), await materialCategoryNamed()];
      const inFirst = await material(first, 'กระดาษ');
      await material(second, 'ซอง');
      const firstRound = await opened([first], { name: 'รอบก่อน' });
      // Until T7 (#399): the first Round is closed with SQL, so that a second may open (#393 SQ2).
      await api.pool.query(`UPDATE stocktake_rounds SET state = 'CLOSED' WHERE id = $1`, [firstRound]);
      const secondRound = await opened([second], { name: 'รอบหลัง' });

      expect((await itemsOf(firstRound)).items).toMatchObject([{ stock_material_id: inFirst }]);
      expect((await itemsOf(secondRound)).total_count).toBe(1);
      expect(await roundOf(firstRound)).toMatchObject({ item_count: 1, chosen_material_categories: [{ id: first }], item_material_categories: [{ id: first }] });
      expect((await roundOf(firstRound)).history).toHaveLength(1);
    });
  });

  it('refuses a query it does not take, and answers 404 for an id with no Round and 400 for one that is not a UUID', async () => {
    const category = await materialCategoryNamed();
    await material(category, 'กระดาษ');
    const round = await opened([category]);
    for (const [url, message] of [
      ['/stocktake-rounds?state=OPEN', 'state'],
      ['/stocktake-rounds?limit=101', 'limit'],
      [`/stocktake-rounds/${round}/items?limit=0`, 'limit'],
      [`/stocktake-rounds/${round}/items?material_category_id=all`, 'material_category_id'],
      [`/stocktake-rounds/${round}/items?search=%20`, 'search: must not be blank'],
      [`/stocktake-rounds/${round}/items?search=a%0Ab`, 'search: must not contain control characters'],
      [`/stocktake-rounds/${round}/items?search=${'a'.repeat(201)}`, 'search: must be at most 200 characters'],
      [`/stocktake-rounds/${round}/items?result=x`, 'result'],
    ]) {
      const res = await api.get(reader, url);
      expect(res.statusCode, url).toBe(400);
      expect(res.json(), url).toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringContaining(message) });
    }
    for (const path of ['', '/items']) {
      const missing = await api.get(reader, `/stocktake-rounds/${crypto.randomUUID()}${path}`);
      expect(missing.statusCode).toBe(404);
      expect(missing.json()).toMatchObject({ code: 'NOT_FOUND', message: 'Stocktake Round not found' });
      const notUuid = await api.get(reader, `/stocktake-rounds/abc${path}`);
      expect(notUuid.statusCode).toBe(400);
      expect(notUuid.json()).toMatchObject({ code: 'INVALID_ID', message: 'Stocktake Round ID must be a valid UUID string' });
      for (const id of [round.toUpperCase(), `%20${round}%20`]) {
        expect((await api.get(reader, `/stocktake-rounds/${id}${path}`)).statusCode, `${id}${path}`).toBe(200);
      }
    }
  });

  it('answers every read to the holders of material:view, the Supply Officer, the Administrator, the Read-only User and Verification Staff, refusing the three other roles, anyone without a session and a Supply Officer whose material:view is denied, and fails closed when the lookup fails', async () => {
    const category = await materialCategoryNamed();
    await material(category, 'กระดาษ');
    const round = await opened([category]);
    const actorsOf = (roles: readonly ('ADMINISTRATOR' | 'VERIFICATION_STAFF' | 'ASSET_CUSTODIAN' | 'SYSTEM_MAINTAINER' | 'REQUESTER')[]) =>
      Promise.all(roles.map((role) => api.actor(`stocktake_read_${role.toLowerCase()}`, role)));
    const holders = [officer, reader, ...(await actorsOf(['ADMINISTRATOR', 'VERIFICATION_STAFF']))];
    const others = await actorsOf(['ASSET_CUSTODIAN', 'SYSTEM_MAINTAINER', 'REQUESTER']);

    for (const url of ['/stocktake-rounds', `/stocktake-rounds/${round}`, `/stocktake-rounds/${round}/items`]) {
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
      const failed = await withCapabilityAnswer(api.app, 'material:view', lookupFails, () => api.get(officer, url));
      expect(failed.statusCode, url).toBe(500);
      expect(failed.json().error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected internal server error occurred.' });
      expect((await api.app.inject({ method: 'GET', url })).statusCode, url).toBe(401);
    }
  });
});
