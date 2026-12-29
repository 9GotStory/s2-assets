import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { withCapabilityAnswer } from './support/capability-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { openingBalanceHelpers } from './support/opening-balance-helpers.ts';
import { stocktakeHelpers } from './support/stocktake-helpers.ts';

// F014-T4 (#396): a Late Addition (เพิ่มเข้ารอบภายหลัง) to a Stocktake Round, through the composed application with real
// PostgreSQL (Seam A; #392 Q3, Q15, P6; start decision 8178847719).
describe('Late Addition to a Stocktake Round (Seam A - F014-T4)', () => {
  let api: ApiHarness;
  let officer: Actor;
  let reader: Actor;
  let ream: string;

  const { created, unitNamed, brandNamed, materialCategoryNamed, materialOf, correct, changeDetails, inactivate } = materialHelpers(() => ({ api, officer, reader }));
  const balances = openingBalanceHelpers(() => ({ api, officer, reader }));
  const { opened, roundOf, itemsOf, itemOf, count, counted, voidRound, addLate, addedLate, minuteOf, removeRounds } = stocktakeHelpers(() => ({ api, officer, reader }));

  beforeAll(async () => {
    api = await startApiHarness();
    officer = await api.actor('officer_late_addition', 'SUPPLY_OFFICER');
    reader = await api.actor('readonly_late_addition', 'READ_ONLY');
    ream = await unitNamed('รีม');
  }, 120_000);

  beforeEach(removeRounds);

  afterAll(async () => {
    await api?.close();
  });

  // A Stock Material counted in รีม of the Material Category `category`, with `quantity` in its Opening Balance, if any.
  const material = async (category: string | null, { quantity, ...fields }: Record<string, unknown> & { quantity?: string } = {}): Promise<string> => {
    const id = await created({ material_category_id: category, base_unit: { unit_id: ream, whole_number_only: false }, ...fields });
    if (quantity !== undefined) {
      await balances.confirmed([balances.line(id, ream, quantity)]);
    }
    return id;
  };
  // An open Round over one Material Category that holds one Stock Material: its id, the category's, the material's and its Item's.
  const round = async () => {
    const category = await materialCategoryNamed();
    const first = await material(category, { name: 'วัสดุตอนเปิดรอบ' });
    const id = await opened([category]);
    return { id, category, first, firstItem: (await itemsOf(id)).items[0].id as string };
  };
  const rename = async (list: 'material-categories' | 'brands', id: string, name: string) => {
    const res = await api.post(officer, `/${list}/${id}/rename`, { expected_version: 1, name }, { 'x-retry-token': crypto.randomUUID() });
    expect(res.statusCode, res.body).toBe(200);
  };
  const databaseNow = async (): Promise<Date> => (await api.pool.query('SELECT clock_timestamp() AS now')).rows[0].now;
  const itemIds = (page: any): string[] => page.items.map((item: any) => item.id);

  describe('What joins (Q3, MST-06, R4 to R6)', () => {
    it('adds a Stock Material the Round left out with a reason, marked with who, when and why, and leaves the Round and the Items of its opening as they were', async () => {
      const { id, firstItem } = await round();
      const [brand, other] = [await brandNamed('ดับเบิ้ลเอ'), await materialCategoryNamed('เครื่องเขียน')];
      const found = await material(other, { name: 'กระดาษที่พบในตู้', brand_id: brand, model: 'เอสี่', specification: 'แปดสิบแกรม', quantity: '7.5' });
      const from = await databaseNow();

      const res = await addLate(id, found.toUpperCase(), { reason: ' พบในตู้ชั้นสอง\nไม่มีในรอบ ' });

      expect(res.statusCode, res.body).toBe(201);
      expect(res.json()).toEqual({ stocktake_item_id: expect.any(String) });
      const itemId = res.json().stocktake_item_id;
      const item = await itemOf(id, itemId);
      const late = { recorded_by: officer.id, recorded_by_username: 'officer_late_addition', recorded_at: item.joined_at, reason: 'พบในตู้ชั้นสอง\nไม่มีในรอบ' };
      expect(item).toMatchObject({
        stock_material_id: found,
        name: 'กระดาษที่พบในตู้',
        brand_name: 'ดับเบิ้ลเอ',
        model: 'เอสี่',
        specification: 'แปดสิบแกรม',
        material_category: { id: other, name: 'เครื่องเขียน' },
        base_unit: { unit_id: ream, name: 'รีม' },
        is_active: true,
        snapshot_quantity: '7.5',
        has_stock_movement: true,
        current_count: null,
        late_addition: late,
      });
      expect(new Date(item.joined_at).getTime()).toBeGreaterThanOrEqual(from.getTime());
      expect(new Date(item.joined_at).getTime()).toBeLessThanOrEqual((await databaseNow()).getTime());

      const { items } = await itemsOf(id);
      expect(items.find((listed: any) => listed.id === itemId).late_addition).toEqual(late);
      expect(items.find((listed: any) => listed.id === firstItem).late_addition).toBeNull();
      expect((await itemOf(id, firstItem)).late_addition).toBeNull();
      // It is no edit of the Round: its version and its history stay.
      expect(await roundOf(id)).toMatchObject({ version: 1, item_count: 2, not_counted_count: 2, history: [{ kind: 'OPENED' }] });
    });

    it('takes an Inactive Stock Material that holds no stock, and one with no Material Category and no Stock Movement', async () => {
      const { id } = await round();
      const stopped = await material(null);
      expect((await inactivate(stopped, { expected_version: 1 })).statusCode).toBe(200);
      const plain = await material(null);

      expect(await itemOf(id, await addedLate(id, stopped))).toMatchObject({ stock_material_id: stopped, is_active: false, snapshot_quantity: '0', has_stock_movement: false });
      expect(await itemOf(id, await addedLate(id, plain))).toMatchObject({ stock_material_id: plain, is_active: true, material_category: null, brand_name: null, snapshot_quantity: '0', has_stock_movement: false });
    });

    it('keeps the identity and the Snapshot Quantity of the moment it joined, whatever changes after it', async () => {
      const { id } = await round();
      const category = await materialCategoryNamed('หมวดตอนเพิ่ม');
      const found = await material(category, { name: 'ชื่อตอนเพิ่ม' });
      const itemId = await addedLate(id, found);
      const joined = await itemOf(id, itemId);

      const { version } = await materialOf(found);
      expect((await correct(found, { expected_version: version, reason: 'พิมพ์ผิด', name: 'ชื่อใหม่', brand_id: null, model: null, specification: null, explicit_continuation: true })).statusCode).toBe(200);
      expect((await changeDetails(found, { expected_version: version + 1, material_category_id: null, note: null, minimum_stock: null })).statusCode).toBe(200);
      await rename('material-categories', category, 'หมวดเปลี่ยนชื่อ');
      await balances.confirmed([balances.line(found, ream, '4')]);

      expect(await itemOf(id, itemId)).toEqual(joined);
      expect(joined).toMatchObject({ name: 'ชื่อตอนเพิ่ม', material_category: { name: 'หมวดตอนเพิ่ม' }, snapshot_quantity: '0' });
    });

    it('is counted like any other Item, at no Counted At before the minute it joined', async () => {
      const { id, firstItem } = await round();
      const itemId = await addedLate(id, await material(null, { quantity: '5' }));
      const { joined_at: joinedAt } = await itemOf(id, itemId);
      expect(new Date(joinedAt).getTime()).toBeGreaterThan(new Date((await itemOf(id, firstItem)).joined_at).getTime());

      const minuteBefore = minuteOf(new Date(new Date(joinedAt).getTime() - 60_000));
      const early = await count(id, itemId, { quantity: '5', unit_id: ream, counted_at: minuteBefore });
      const message = `counted_at must not be before the Stocktake Item joined its Round (${joinedAt})`;
      expect(early.statusCode, early.body).toBe(400);
      expect(early.json()).toMatchObject({ code: 'VALIDATION_FAILED', message, problems: [{ field: 'counted_at', code: 'BEFORE_ITEM_JOINED', joined_at: joinedAt }] });

      expect(await counted(id, itemId, { quantity: '4', unit_id: ream, counted_at: minuteOf(joinedAt) })).toMatchObject({ counted_at: joinedAt, expected_quantity: '5', count_difference: '-1' });
    });
  });

  describe('Refusals (P6)', () => {
    it('refuses a Stock Material already in the Round, from its opening or added before, naming its Item as it joined', async () => {
      const { id, first, firstItem } = await round();
      const found = await material(null, { name: 'เพิ่มไปแล้ว' });
      const added = await addedLate(id, found);
      expect((await correct(first, { expected_version: 1, reason: 'พิมพ์ผิด', name: 'ชื่อปัจจุบัน', brand_id: null, model: null, specification: null, explicit_continuation: true })).statusCode).toBe(200);

      for (const [materialId, item] of [
        [first, { id: firstItem, name: 'วัสดุตอนเปิดรอบ' }],
        [found, { id: added, name: 'เพิ่มไปแล้ว' }],
      ] as const) {
        const res = await addLate(id, materialId, { reason: 'อีกครั้ง' });
        expect(res.statusCode, res.body).toBe(409);
        expect(res.json()).toMatchObject({ code: 'STOCK_MATERIAL_ALREADY_IN_ROUND', message: `The Stocktake Round already holds the Stock Material: ${item.name}`, stocktake_item: item });
      }
      expect((await itemsOf(id)).total_count).toBe(2);
      expect((await itemOf(id, added)).late_addition.reason).toBe('ตกจากรอบ');
    });

    it('needs a Stock Material of the catalog and a reason, of at most 2000 characters with line breaks', async () => {
      const { id } = await round();
      const found = await material(null);

      const unknown = await addLate(id, crypto.randomUUID());
      const message = 'stock_material_id is not a Stock Material';
      expect(unknown.statusCode).toBe(400);
      expect(unknown.json()).toMatchObject({ code: 'VALIDATION_FAILED', message, problems: [{ field: 'stock_material_id', code: 'UNKNOWN_STOCK_MATERIAL', message }] });
      const noId = await addLate(id, 'not-a-uuid');
      expect(noId.statusCode).toBe(400);
      expect(noId.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: 'stock_material_id must be a valid UUID' });

      for (const [reason, problem] of [
        [' ', { field: 'reason', code: 'REQUIRED', message: 'reason must not be blank' }],
        ['ก'.repeat(2001), { field: 'reason', code: 'TOO_LONG', max_length: 2000, message: 'reason must be at most 2000 characters' }],
        ['ก\u0000', { field: 'reason', code: 'CONTROL_CHARACTERS', message: 'reason must not contain control characters' }],
      ] as const) {
        const res = await addLate(id, found, { reason });
        expect(res.statusCode, problem.message).toBe(400);
        expect(res.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: problem.message, problems: [problem] });
      }
      // No reason at all, and the version of the Round, which it does not name (R4).
      for (const [payload, message] of [
        [{ stock_material_id: found }, 'reason: Invalid input: expected string, received undefined'],
        [{ stock_material_id: found, reason: 'พบบนชั้น', expected_version: 1 }, 'Unrecognized key: "expected_version"'],
      ] as const) {
        const res = await api.post(officer, `/stocktake-rounds/${id}/late-additions`, payload, { 'x-retry-token': crypto.randomUUID() });
        expect(res.statusCode, message).toBe(400);
        expect(res.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringContaining(message) });
      }
      expect((await itemsOf(id)).total_count).toBe(1);
      const longest = 'ก'.repeat(2000);
      expect((await itemOf(id, await addedLate(id, found, { reason: longest }))).late_addition.reason).toBe(longest);
    });

    it('refuses one in a voided and in a Closed Round with its state, writing nothing', async () => {
      const found = await material(null);
      const { id: gone } = await round();
      expect((await voidRound(gone, { expected_version: 1, reason: 'เปิดผิด' })).statusCode).toBe(201);
      const { id: closed } = await round();
      // Until T7 (#399) closes a Round, SQL does.
      await api.pool.query(`UPDATE stocktake_rounds SET state = 'CLOSED' WHERE id = $1`, [closed]);

      for (const [id, state] of [
        [gone, 'VOIDED'],
        [closed, 'CLOSED'],
      ] as const) {
        const res = await addLate(id, found);
        expect(res.statusCode, res.body).toBe(409);
        expect(res.json()).toMatchObject({ code: 'STOCKTAKE_ROUND_NOT_OPEN', message: `The Stocktake Round is not open: ${state}`, state });
        expect((await itemsOf(id)).total_count).toBe(1);
      }
    });

    it('answers 404 for an id with no Round and 400 for one that is not a UUID', async () => {
      const found = await material(null);
      const none = await addLate(crypto.randomUUID(), found);
      expect(none.statusCode).toBe(404);
      expect(none.json()).toEqual({ statusCode: 404, code: 'NOT_FOUND', error: 'NOT_FOUND', message: 'Stocktake Round not found' });
      const invalid = await addLate('not-a-uuid', found);
      expect(invalid.statusCode).toBe(400);
      expect(invalid.json()).toMatchObject({ code: 'INVALID_ID', message: 'Stocktake Round ID must be a valid UUID string' });
    });
  });

  describe('The retry token (fingerprint plan F3)', () => {
    it('answers a repeated Late Addition with the first, adding once', async () => {
      const { id } = await round();
      const found = await material(null);
      const token = crypto.randomUUID();
      const first = await addLate(id, found, { token });
      const again = await addLate(id.toUpperCase(), found.toUpperCase(), { token, reason: ' ตกจากรอบ ' });
      expect(first.statusCode, first.body).toBe(201);
      expect(again.statusCode, again.body).toBe(201);
      expect(again.json()).toEqual(first.json());
      expect((await itemsOf(id)).total_count).toBe(2);
    });

    it('refuses the same token with another payload, one field at a time, writing nothing, and needs one', async () => {
      const { id: earlier } = await round();
      expect((await voidRound(earlier, { expected_version: 1, reason: 'เปิดผิด' })).statusCode).toBe(201);
      const { id } = await round();
      const [found, other] = [await material(null), await material(null)];
      const token = crypto.randomUUID();
      await addedLate(id, found, { token });

      for (const [label, roundId, materialId, reason] of [
        ['the Round', earlier, found, 'ตกจากรอบ'],
        ['the Stock Material', id, other, 'ตกจากรอบ'],
        ['the reason', id, found, 'เหตุผลอื่น'],
      ] as const) {
        const res = await addLate(roundId, materialId, { token, reason });
        expect(res.statusCode, label).toBe(409);
        expect(res.json(), label).toMatchObject({ code: 'RETRY_TOKEN_PAYLOAD_MISMATCH', message: 'Retry token reused with different payload is rejected without writes' });
      }
      const none = await api.post(officer, `/stocktake-rounds/${id}/late-additions`, { stock_material_id: other, reason: 'ตกจากรอบ' });
      expect(none.statusCode).toBe(400);
      expect(none.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringContaining('retry token') });
      const more = await api.post(officer, `/stocktake-rounds/${id}/late-additions`, { stock_material_id: other, reason: 'ตกจากรอบ', name: 'อื่น' }, { 'x-retry-token': crypto.randomUUID() });
      expect(more.statusCode).toBe(400);
      expect(more.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringContaining('Unrecognized key: "name"') });
      expect((await itemsOf(id)).total_count).toBe(2);
    });
  });

  describe('Finding them (story 64, SQ2, SQ3)', () => {
    it('filters the Items to those added late, beside the search, the Material Category and the count result, and goes on to the next Not Counted among them', async () => {
      const { id, category, firstItem } = await round();
      const counted1 = await addedLate(id, await material(category, { name: 'ก เพิ่มและนับแล้ว' }));
      const open1 = await addedLate(id, await material(category, { name: 'ข เพิ่มและยังไม่นับ' }));
      const open2 = await addedLate(id, await material(null, { name: 'ค เพิ่มไม่มีหมวด' }));
      await counted(id, counted1, { quantity: '1', unit_id: ream });

      expect(itemIds(await itemsOf(id)).sort()).toEqual([firstItem, counted1, open1, open2].sort());
      const late = { late_addition: 'true' };
      const all = await itemsOf(id, late);
      expect(itemIds(all)).toEqual([counted1, open1, open2]);
      expect(all.total_count).toBe(3);
      expect(itemIds(await itemsOf(id, { ...late, count_result: 'not_counted' }))).toEqual([open1, open2]);
      expect(itemIds(await itemsOf(id, { ...late, material_category_id: 'none' }))).toEqual([open2]);
      expect(itemIds(await itemsOf(id, { ...late, search: 'ข เพิ่ม' }))).toEqual([open1]);

      // After the last of them, the first again: the Item of the opening is Not Counted too, and left out.
      const next = async (from: string, query: string) => {
        const res = await api.get(reader, `/stocktake-rounds/${id}/items/${from}/next-not-counted?${query}`);
        expect(res.statusCode, res.body).toBe(200);
        return res.json().next_item?.id;
      };
      expect(await next(open2, 'late_addition=true')).toBe(open1);
      expect(await next(open1, 'late_addition=true')).toBe(open2);
      expect(await next(open1, '')).toBe(firstItem);

      const refused = await api.get(reader, `/stocktake-rounds/${id}/items?late_addition=false`);
      expect(refused.statusCode).toBe(400);
      expect(refused.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringContaining('Invalid query: late_addition: ') });
    });

    it('lists a Material Category once in the filter after a rename, under the name of the Item that joined last, while each Item and the scope keep theirs', async () => {
      const category = await materialCategoryNamed('ก ชื่อเดิม');
      const other = await materialCategoryNamed('ข หมวดอื่น');
      const first = await material(category);
      await material(other);
      const id = await opened([category, other]);
      const latest = await material(category);
      await rename('material-categories', category, 'ค ชื่อใหม่');
      await addedLate(id, latest);

      const page = await roundOf(id);
      // By name: the newer one goes after the other Material Category.
      expect(page.item_material_categories).toEqual([
        { id: other, name: 'ข หมวดอื่น' },
        { id: category, name: 'ค ชื่อใหม่' },
      ]);
      expect(page.chosen_material_categories).toEqual([
        { id: category, name: 'ก ชื่อเดิม' },
        { id: other, name: 'ข หมวดอื่น' },
      ]);
      const { items } = await itemsOf(id, { material_category_id: category });
      expect(items).toMatchObject([
        { stock_material_id: first, material_category: { id: category, name: 'ก ชื่อเดิม' } },
        { stock_material_id: latest, material_category: { id: category, name: 'ค ชื่อใหม่' } },
      ]);
    });
  });

  describe('Permission (Q15)', () => {
    it('adds only for the holder of stocktake:manage with the CSRF token, refusing the six other roles and anyone without a session, and fails closed when the lookup fails, writing nothing', async () => {
      const { id } = await round();
      const found = await material(null);
      const others = await Promise.all(
        (['ADMINISTRATOR', 'READ_ONLY', 'ASSET_CUSTODIAN', 'VERIFICATION_STAFF', 'SYSTEM_MAINTAINER', 'REQUESTER'] as const).map((role) => api.actor(`late_addition_${role.toLowerCase()}`, role))
      );

      for (const actor of others) {
        const res = await addLate(id, found, { actor });
        expect(res.statusCode).toBe(403);
        expect(res.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
      }
      const headers = { 'content-type': 'application/json', 'x-retry-token': crypto.randomUUID() };
      for (const cookie of [{}, { cookie: officer.cookie }]) {
        const res = await api.app.inject({ method: 'POST', url: `/stocktake-rounds/${id}/late-additions`, headers: { ...headers, ...cookie }, payload: { stock_material_id: found, reason: 'ตกจากรอบ' } });
        // Neither carries a CSRF token, and a write meets that check first.
        expect(res.statusCode).toBe(403);
        expect(res.json().error).toMatchObject({ code: 'CSRF_TOKEN_INVALID', message: 'Permission denied' });
      }
      const denied = await withCapabilityAnswer(api.app, 'stocktake:manage', async () => false, () => addLate(id, found));
      expect(denied.statusCode).toBe(403);
      expect(denied.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
      const failed = await withCapabilityAnswer(api.app, 'stocktake:manage', async () => { throw new Error('lookup failed'); }, () => addLate(id, found));
      expect(failed.statusCode).toBe(500);
      expect(failed.json().error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected internal server error occurred.' });
      expect((await itemsOf(id)).total_count).toBe(1);
      await addedLate(id, found);
    });
  });
});
