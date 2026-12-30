import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { withCapabilityAnswer } from './support/capability-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { openingBalanceHelpers } from './support/opening-balance-helpers.ts';
import { stocktakeHelpers } from './support/stocktake-helpers.ts';

// F014-T4 (#396): what the Count Sheet (ใบตรวจนับ) prints of a Stocktake Round's Items, through the composed application with
// real PostgreSQL (Seam A; #392 Q19, #396 R8).
describe('Count Sheet of a Stocktake Round (Seam A - F014-T4)', () => {
  let api: ApiHarness;
  let officer: Actor;
  let reader: Actor;
  let ream: string;

  const { created, unitNamed, brandNamed, materialCategoryNamed } = materialHelpers(() => ({ api, officer, reader }));
  const balances = openingBalanceHelpers(() => ({ api, officer, reader }));
  const { opened, itemsOf, counted, addedLate, removeRounds } = stocktakeHelpers(() => ({ api, officer, reader }));

  beforeAll(async () => {
    api = await startApiHarness();
    officer = await api.actor('officer_count_sheet', 'SUPPLY_OFFICER');
    reader = await api.actor('readonly_count_sheet', 'READ_ONLY');
    ream = await unitNamed('รีม');
  }, 120_000);

  beforeEach(removeRounds);

  afterAll(async () => {
    await api?.close();
  });

  const material = (category: string | null, fields: Record<string, unknown> = {}) => created({ material_category_id: category, base_unit: { unit_id: ream, whole_number_only: false }, ...fields });
  const sheetOf = async (round: string, query = '', actor: Actor = reader) => {
    const res = await api.get(actor, `/stocktake-rounds/${round}/count-sheet?${query}`);
    expect(res.statusCode, res.body).toBe(200);
    return res;
  };
  const namesOn = async (round: string, query = ''): Promise<string[]> => (await sheetOf(round, query)).json().items.map((item: any) => item.name);

  it('gives each Item with what names it and its Base Unit, and no quantity the system knows', async () => {
    const category = await materialCategoryNamed();
    const id = await material(category, { name: 'กระดาษ', brand_id: await brandNamed('ดับเบิ้ลเอ'), model: 'เอสี่', specification: 'แปดสิบแกรม' });
    await balances.confirmed([balances.line(id, ream, '7')]);
    const round = await opened([category]);
    const [item] = (await itemsOf(round)).items;
    await counted(round, item.id, { quantity: '5', unit_id: ream });

    const res = await sheetOf(round);

    expect(res.headers['cache-control']).toBe('no-store');
    // Exactly these: a quantity among them would be a hint to whoever counts.
    expect(res.json()).toEqual({
      items: [{ id: item.id, name: 'กระดาษ', brand_name: 'ดับเบิ้ลเอ', model: 'เอสี่', specification: 'แปดสิบแกรม', base_unit: { unit_id: ream, name: 'รีม' } }],
    });
  });

  it('gives every Item of a Round past the longest page of the list, in the order of the list', async () => {
    const [first, last] = [await materialCategoryNamed('ก หมวดแรก ใบตรวจนับ'), await materialCategoryNamed('ข หมวดหลัง ใบตรวจนับ')];
    // 101 is one more than a page of the list may hold.
    for (let i = 0; i < 100; i += 1) {
      await material(first, { name: `วัสดุ ${String(i).padStart(3, '0')}` });
    }
    await material(last, { name: 'ก อยู่หมวดหลัง' });
    const round = await opened([first, last]);
    await addedLate(round, await material(null, { name: 'ก ไม่มีหมวด' }));

    const names = await namesOn(round);

    expect(names).toHaveLength(102);
    expect(names).toEqual([...Array.from({ length: 100 }, (_, i) => `วัสดุ ${String(i).padStart(3, '0')}`), 'ก อยู่หมวดหลัง', 'ก ไม่มีหมวด']);
    const pages = [await itemsOf(round, { limit: '100' }), await itemsOf(round, { limit: '100', offset: '100' })];
    expect(names).toEqual(pages.flatMap((page) => page.items.map((item: any) => item.name)));
  }, 60_000);

  it('gives the Items of the filter in use, by each filter the list has, and none when none passes', async () => {
    const category = await materialCategoryNamed();
    await material(category, { name: 'ก กระดาษ' });
    await material(category, { name: 'ข ปากกา' });
    const round = await opened([category]);
    const late = await addedLate(round, await material(null, { name: 'ค กระดาษเพิ่ม' }));
    await counted(round, late, { quantity: '0', unit_id: ream });

    expect(await namesOn(round)).toEqual(['ก กระดาษ', 'ข ปากกา', 'ค กระดาษเพิ่ม']);
    expect(await namesOn(round, `search=${encodeURIComponent('กระดาษ')}`)).toEqual(['ก กระดาษ', 'ค กระดาษเพิ่ม']);
    expect(await namesOn(round, `material_category_id=${category}`)).toEqual(['ก กระดาษ', 'ข ปากกา']);
    expect(await namesOn(round, 'count_result=not_counted')).toEqual(['ก กระดาษ', 'ข ปากกา']);
    expect(await namesOn(round, 'late_addition=true')).toEqual(['ค กระดาษเพิ่ม']);
    expect(await namesOn(round, 'count_result=counted')).toEqual(['ค กระดาษเพิ่ม']);
    expect(await namesOn(round, 'count_result=difference')).toEqual([]);
    expect(await namesOn(round, 'count_result=over')).toEqual([]);
  });

  it('answers 404 for an id with no Round, and 400 for one that is not a UUID and for a page or an unknown filter', async () => {
    const none = await api.get(reader, `/stocktake-rounds/${crypto.randomUUID()}/count-sheet`);
    expect(none.statusCode).toBe(404);
    expect(none.json()).toEqual({ statusCode: 404, code: 'NOT_FOUND', error: 'NOT_FOUND', message: 'Stocktake Round not found' });
    const invalid = await api.get(reader, '/stocktake-rounds/not-a-uuid/count-sheet');
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toMatchObject({ code: 'INVALID_ID', message: 'Stocktake Round ID must be a valid UUID string' });
    const category = await materialCategoryNamed();
    await material(category);
    const round = await opened([category]);
    const paged = await api.get(reader, `/stocktake-rounds/${round}/count-sheet?limit=10`);
    expect(paged.statusCode).toBe(400);
    expect(paged.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringContaining('Unrecognized key: "limit"') });
  });

  it('is read by the four roles that hold material:view and refused to the other three, to anyone without a session and when the lookup fails', async () => {
    const category = await materialCategoryNamed();
    await material(category);
    const round = await opened([category]);
    const url = `/stocktake-rounds/${round}/count-sheet`;

    for (const role of ['SUPPLY_OFFICER', 'ADMINISTRATOR', 'READ_ONLY', 'VERIFICATION_STAFF'] as const) {
      await sheetOf(round, '', await api.actor(`count_sheet_${role.toLowerCase()}`, role));
    }
    for (const role of ['ASSET_CUSTODIAN', 'SYSTEM_MAINTAINER', 'REQUESTER'] as const) {
      const res = await api.get(await api.actor(`count_sheet_${role.toLowerCase()}`, role), url);
      expect(res.statusCode, role).toBe(403);
      expect(res.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
    }
    // The Supply Officer holds every other capability of a Stocktake Round.
    const officer = await api.actor('count_sheet_denied', 'SUPPLY_OFFICER');
    const denied = await withCapabilityAnswer(api.app, 'material:view', async () => false, () => api.get(officer, url));
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
    const signedOut = await api.app.inject({ method: 'GET', url });
    expect(signedOut.statusCode).toBe(401);
    expect(signedOut.json().error).toMatchObject({ code: 'UNAUTHORIZED', message: 'Authentication required' });
    const failed = await withCapabilityAnswer(api.app, 'material:view', async () => { throw new Error('lookup failed'); }, () => api.get(reader, url));
    expect(failed.statusCode).toBe(500);
    expect(failed.json().error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected internal server error occurred.' });
  });
});
