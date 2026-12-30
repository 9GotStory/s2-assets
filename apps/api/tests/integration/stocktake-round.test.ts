import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { withCapabilityAnswer } from './support/capability-helpers.ts';
import { lockHelpers } from './support/lock-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { openingBalanceHelpers } from './support/opening-balance-helpers.ts';
import { stockAdjustmentHelpers } from './support/stock-adjustment-helpers.ts';
import { stocktakeHelpers } from './support/stocktake-helpers.ts';

// The day most tests open a Round on: in Fiscal Year 2570, for a count of 2569 (Q2).
const OCTOBER_5 = '2026-10-05T02:00:00.000Z';

// F014-T1 (#393): opening a Stocktake Round (รอบตรวจนับวัสดุ), through the composed application with real PostgreSQL
// (Seam A; #392 Q2, Q3, Q4, Q15; start decision 8133116223).
describe('Opening a Stocktake Round (Seam A - F014-T1)', () => {
  let api: ApiHarness;
  let officer: Actor;
  let reader: Actor;
  let now: string;
  let ream: string;

  const { created, unitNamed, brandNamed, materialCategoryNamed, materialOf, correct, changeDetails, inactivate } = materialHelpers(() => ({ api, officer, reader }));
  const balances = openingBalanceHelpers(() => ({ api, officer, reader }));
  const { adjusted } = stockAdjustmentHelpers(() => ({ api, officer, adjustmentDate: '2026-10-05' }));
  const { openRound, opening, opened, roundOf, roundsOf, itemsOf, removeRounds } = stocktakeHelpers(() => ({ api, officer, reader }));
  const { whileWriting, untilWaiting } = lockHelpers(() => ({ api }));

  const unique = (name: string) => `${name} ${crypto.randomUUID().slice(0, 8)}`;

  // A Stock Material counted in รีม of the Material Category `category`, with `quantity` in its Opening Balance, if any.
  const material = async (category: string | null, { quantity, ...fields }: Record<string, unknown> & { quantity?: string } = {}): Promise<string> => {
    const id = await created({ material_category_id: category, base_unit: { unit_id: ream, whole_number_only: false }, ...fields });
    if (quantity !== undefined) {
      await balances.confirmed([balances.line(id, ream, quantity)]);
    }
    return id;
  };
  const makeInactive = async (id: string) => {
    const res = await inactivate(id, { expected_version: (await materialOf(id)).version });
    expect(res.statusCode, res.body).toBe(200);
  };
  const rename = async (list: 'material-categories' | 'brands' | 'units', id: string, name: string) => {
    const res = await api.post(officer, `/${list}/${id}/rename`, { expected_version: 1, name }, { 'x-retry-token': crypto.randomUUID() });
    expect(res.statusCode, res.body).toBe(200);
  };
  const materialsIn = (page: any): string[] => page.items.map((item: any) => item.stock_material_id);
  const totalRounds = async (): Promise<number> => (await roundsOf()).total_count;

  beforeAll(async () => {
    now = OCTOBER_5;
    api = await startApiHarness({ clock: () => new Date(now) });
    officer = await api.actor('officer_stocktake', 'SUPPLY_OFFICER');
    reader = await api.actor('readonly_stocktake', 'READ_ONLY');
    ream = await unitNamed('รีม');
  }, 120_000);

  beforeEach(async () => {
    now = OCTOBER_5;
    await removeRounds();
  });

  afterAll(async () => {
    await api?.close();
  });

  describe('The scope (Q3, MC-14)', () => {
    // Every kind of Stock Material in one Material Category: the ids of those a Round counts, and of those it leaves out.
    const everyKind = async (category: string | null) => {
      const inStock = await material(category, { quantity: '12' });
      const neverMoved = await material(category);
      const inactiveInStock = await material(category, { quantity: '3' });
      await makeInactive(inactiveInStock);
      const inactiveNeverMoved = await material(category);
      await makeInactive(inactiveNeverMoved);
      const inactiveUsedUp = await material(category, { quantity: '2' });
      await adjusted([[inactiveUsedUp, 'DECREASE', '2', ream]]);
      await makeInactive(inactiveUsedUp);
      return { counted: [inStock, neverMoved, inactiveInStock], leftOut: [inactiveNeverMoved, inactiveUsedUp], inStock, neverMoved, inactiveInStock };
    };

    it('takes every Stock Material of a chosen Material Category that is not Inactive, with or without a Stock Movement, and each Inactive one that still holds stock, with what the system shows of each', async () => {
      const category = await materialCategoryNamed();
      const { counted, inStock, neverMoved, inactiveInStock } = await everyKind(category);
      const elsewhere = await material(await materialCategoryNamed(), { quantity: '5' });
      await material(null, { quantity: '5' });

      const id = await opened([category]);
      const page = await itemsOf(id);

      expect(materialsIn(page).sort()).toEqual([...counted].sort());
      expect(materialsIn(page)).not.toContain(elsewhere);
      expect(page.total_count).toBe(3);
      expect((await roundOf(id)).item_count).toBe(3);
      const itemOf = (materialId: string) => page.items.find((item: any) => item.stock_material_id === materialId);
      expect(itemOf(inStock)).toMatchObject({ snapshot_quantity: '12', has_stock_movement: true, is_active: true });
      expect(itemOf(neverMoved)).toMatchObject({ snapshot_quantity: '0', has_stock_movement: false, is_active: true });
      expect(itemOf(inactiveInStock)).toMatchObject({ snapshot_quantity: '3', has_stock_movement: true, is_active: false });
    });

    it('takes the Stock Materials with no Material Category when ไม่มีหมวด is chosen, alone or beside a Material Category', async () => {
      const category = await materialCategoryNamed();
      const inCategory = await material(category);
      const { counted, leftOut } = await everyKind(null);

      const alone = await opened(['none']);
      const ofNone = materialsIn(await itemsOf(alone, { limit: '100' }));
      expect(ofNone).toEqual(expect.arrayContaining(counted));
      for (const id of [...leftOut, inCategory]) {
        expect(ofNone).not.toContain(id);
      }
      expect((await roundOf(alone)).chosen_material_categories).toEqual([null]);

      await removeRounds();
      const both = await opened([category, 'none']);
      expect(materialsIn(await itemsOf(both, { limit: '100' })).sort()).toEqual([...ofNone, inCategory].sort());
    });

    it('takes the whole catalog when no Material Category is chosen, whether left out or an empty list, by the same rule', async () => {
      const category = await materialCategoryNamed();
      const ofCategory = await everyKind(category);
      const ofNone = await everyKind(null);
      const { material_category_ids: _none, ...leftOut } = opening([]);

      for (const payload of [leftOut, opening([])]) {
        await removeRounds();
        const res = await openRound(payload);
        expect(res.statusCode, res.body).toBe(201);
        const id = res.json().stocktake_round_id;
        expect((await roundOf(id)).chosen_material_categories).toEqual([]);
        const taken = materialsIn(await itemsOf(id, { limit: '100' }));
        expect(taken).toEqual(expect.arrayContaining([...ofCategory.counted, ...ofNone.counted]));
        for (const other of [...ofCategory.leftOut, ...ofNone.leftOut]) {
          expect(taken).not.toContain(other);
        }
      }
    });

    it('takes an Inactive Material Category as a choice, as its Stock Materials are still counted (R6)', async () => {
      const category = await materialCategoryNamed();
      const counted = await material(category);
      const res = await api.post(officer, `/material-categories/${category}/inactivate`, { expected_version: 1 }, { 'x-retry-token': crypto.randomUUID() });
      expect(res.statusCode, res.body).toBe(200);

      expect(materialsIn(await itemsOf(await opened([category])))).toEqual([counted]);
    });
  });

  describe('What a Stocktake Item keeps (MST-02, MST-18)', () => {
    it('keeps the name, Brand, Model, Specification, Material Category, Base Unit, whether Inactive and the Snapshot Quantity from the opening, whatever changes after it', async () => {
      const categoryName = unique('กระดาษ');
      const brandName = unique('ดับเบิ้ลเอ');
      const unitName = unique('รีม');
      const [category, brand, unit] = [await materialCategoryNamed(categoryName), await brandNamed(brandName), await unitNamed(unitName)];
      const name = unique('กระดาษถ่ายเอกสาร');
      const id = await material(category, { name, brand_id: brand, model: 'A4-80', specification: '80 แกรม', base_unit: { unit_id: unit, whole_number_only: false } });
      await balances.confirmed([balances.line(id, unit, '12.5')]);

      const round = await opened([category]);
      const before = await itemsOf(round);
      expect(before.items).toEqual([
        {
          id: expect.any(String),
          stock_material_id: id,
          name,
          brand_name: brandName,
          model: 'A4-80',
          specification: '80 แกรม',
          material_category: { id: category, name: categoryName },
          base_unit: { unit_id: unit, name: unitName },
          is_active: true,
          snapshot_quantity: '12.5',
          has_stock_movement: true,
          current_count: null,
          late_addition: null,
          has_movement_to_review: false,
          adjustment_state: null,
          stock_adjustment: null,
        },
      ]);

      await rename('brands', brand, unique('ยี่ห้อชื่อใหม่'));
      await rename('units', unit, unique('หน่วยชื่อใหม่'));
      const { version } = await materialOf(id);
      expect((await correct(id, { expected_version: version, name: unique('ชื่อใหม่'), brand_id: null, model: 'ใหม่', specification: null, reason: 'พิมพ์ผิด', explicit_continuation: true })).statusCode).toBe(200);
      expect((await changeDetails(id, { expected_version: version + 1, material_category_id: null, note: null, minimum_stock: null })).statusCode).toBe(200);
      await rename('material-categories', category, unique('หมวดชื่อใหม่'));
      await adjusted([[id, 'DECREASE', '2', unit]]);
      await makeInactive(id);

      expect(await itemsOf(round)).toEqual(before);
    });

    it('shows the chosen Material Categories and the filter under the names they had at the opening, ไม่มีหมวด last (SQ1)', async () => {
      const [first, second] = [unique('ก หมวดแรก'), unique('ข หมวดสอง')];
      const [firstId, secondId] = [await materialCategoryNamed(first), await materialCategoryNamed(second)];
      await material(firstId);
      await material(null);
      const round = await opened([secondId, 'none', firstId]);
      await rename('material-categories', firstId, unique('ฮ เปลี่ยนชื่อ'));

      const page = await roundOf(round);
      expect(page.chosen_material_categories).toEqual([{ id: firstId, name: first }, { id: secondId, name: second }, null]);
      // The filter offers what the Items hold: nothing is of the second one.
      expect(page.item_material_categories).toEqual([{ id: firstId, name: first }, null]);
    });

    it('keeps a Snapshot Quantity larger than one Stock Movement may hold (R3)', async () => {
      const category = await materialCategoryNamed();
      const id = await material(category, { quantity: '99999999999999.9999' });
      await adjusted([[id, 'INCREASE', '99999999999999.9999', ream]]);

      expect((await itemsOf(await opened([category]))).items).toMatchObject([{ snapshot_quantity: '199999999999999.9998' }]);
    });
  });

  describe('The Round (Q2)', () => {
    it('keeps its name, notes and label, starts today in Asia/Bangkok, and records who opened it and when in its history', async () => {
      const category = await materialCategoryNamed(unique('หมวดของรอบ'));
      // Two, so that the number of Items is not the version's 1.
      await material(category);
      await material(category);

      const res = await openRound(opening([category], { name: '  ตรวจนับประจำปี  ', notes: ' กรรมการ:\nสมชาย ' }));
      expect(res.statusCode, res.body).toBe(201);
      expect(res.json()).toEqual({ stocktake_round_id: expect.any(String), version: 1 });
      const page = await roundOf(res.json().stocktake_round_id);

      expect(page).toEqual({
        id: res.json().stocktake_round_id,
        name: 'ตรวจนับประจำปี',
        fiscal_year: 2569,
        start_date: '2026-10-05',
        state: 'OPEN',
        item_count: 2,
        counted_count: 0,
        not_counted_count: 2,
        difference_count: 0,
        movement_to_review_count: 0,
        awaiting_adjustment_count: 0,
        notes: 'กรรมการ:\nสมชาย',
        version: 1,
        chosen_material_categories: [{ id: category, name: expect.stringContaining('หมวดของรอบ') }],
        item_material_categories: [{ id: category, name: expect.stringContaining('หมวดของรอบ') }],
        // F014-T4 (#396): what the reader who asks may do to it.
        can_manage: false,
        can_correct: false,
        can_adjust: false,
        history: [{ id: expect.any(String), kind: 'OPENED', reason: null, changes: [], figures: null, recorded_by: officer.id, recorded_by_username: 'officer_stocktake', recorded_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/) }],
      });
    });

    it("offers today's Fiscal Year in Asia/Bangkok for the label, and keeps the one entered apart from the start date", async () => {
      const category = await materialCategoryNamed();
      await material(category);
      // 18:00 UTC on 30 September is 01:00 on 1 October in Bangkok, the first day of Fiscal Year 2570.
      now = '2026-09-30T18:00:00.000Z';
      expect((await roundsOf()).current_fiscal_year).toBe(2570);
      const round = await roundOf(await opened([category], { fiscal_year: 2569 }));
      expect(round).toMatchObject({ start_date: '2026-10-01', fiscal_year: 2569 });

      now = '2026-09-30T16:59:59.000Z';
      expect((await roundsOf()).current_fiscal_year).toBe(2569);
    });

    it('opens beside an open Verification Round (P2)', async () => {
      const custodian = await api.actor('custodian_stocktake', 'ASSET_CUSTODIAN');
      const asset = await api.post(custodian, '/assets', { name: 'โต๊ะทำงาน' }, { 'x-retry-token': crypto.randomUUID() });
      expect(asset.statusCode, asset.body).toBe(201);
      const verification = await api.post(custodian, '/verification-rounds', { name: 'ตรวจครุภัณฑ์ ปี 2569', fiscal_year: 2569 }, { 'x-retry-token': crypto.randomUUID() });
      expect(verification.statusCode, verification.body).toBe(201);
      const category = await materialCategoryNamed();
      await material(category);

      expect((await openRound(opening([category]))).statusCode).toBe(201);
    });
  });

  describe('Refusals', () => {
    it('refuses a scope that holds no Stock Material, writing nothing', async () => {
      const category = await materialCategoryNamed();
      await makeInactive(await material(category));

      const res = await openRound(opening([category]));

      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ statusCode: 409, code: 'EMPTY_STOCKTAKE_SCOPE', error: 'EMPTY_STOCKTAKE_SCOPE', message: 'The Stocktake Round would hold no Stock Material' });
      expect(await totalRounds()).toBe(0);
    });

    it('refuses a second open Round, naming the open one, writing nothing', async () => {
      const category = await materialCategoryNamed();
      await material(category);
      const openId = await opened([category], { name: 'รอบที่เปิดอยู่', fiscal_year: 2568 });

      const res = await openRound(opening([category], { name: 'รอบที่สอง' }));

      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({
        statusCode: 409,
        code: 'ANOTHER_STOCKTAKE_ROUND_OPEN',
        error: 'ANOTHER_STOCKTAKE_ROUND_OPEN',
        message: 'Another Stocktake Round is open: รอบที่เปิดอยู่',
        open_round: { id: openId, name: 'รอบที่เปิดอยู่', fiscal_year: 2568, start_date: '2026-10-05' },
      });
      expect(await totalRounds()).toBe(1);
    });

    it('refuses a name or notes missing, too long or with control characters, each with its one problem', async () => {
      const category = await materialCategoryNamed();
      await material(category);
      const { name: _name, ...noName } = opening([category]);

      for (const [payload, problem] of [
        [opening([category], { name: ' ' }), { field: 'name', code: 'REQUIRED', message: 'name is required' }],
        [opening([category], { name: 'ก'.repeat(201) }), { field: 'name', code: 'TOO_LONG', max_length: 200, message: 'name must be at most 200 characters' }],
        [opening([category], { name: 'สอง\nบรรทัด' }), { field: 'name', code: 'CONTROL_CHARACTERS', message: 'name must not contain control characters' }],
        [opening([category], { notes: 'ก'.repeat(2001) }), { field: 'notes', code: 'TOO_LONG', max_length: 2000, message: 'notes must be at most 2000 characters' }],
        [opening([category], { notes: 'ก\u0000' }), { field: 'notes', code: 'CONTROL_CHARACTERS', message: 'notes must not contain control characters' }],
      ] as const) {
        const res = await openRound(payload);
        expect(res.statusCode, problem.message).toBe(400);
        expect(res.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: problem.message, problems: [problem] });
      }
      const missing = await openRound(noName);
      expect(missing.statusCode).toBe(400);
      expect(missing.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringContaining('Invalid request payload: name: ') });
      expect(await totalRounds()).toBe(0);

      // Each at its bound, and blank notes are none.
      const atBounds = await roundOf(await opened([category], { name: 'ก'.repeat(200), notes: 'ข'.repeat(2000) }));
      expect(atBounds).toMatchObject({ name: 'ก'.repeat(200), notes: 'ข'.repeat(2000) });
      await removeRounds();
      expect((await roundOf(await opened([category], { notes: ' ' }))).notes).toBeNull();
    });

    it('refuses a label that is not a four-digit year, a Material Category that is no id or not on the list, more than 1000 of them and an unknown field', async () => {
      const category = await materialCategoryNamed();
      await material(category);
      const unknown = crypto.randomUUID();

      for (const [payload, message] of [
        [opening([category], { fiscal_year: 999 }), 'fiscal_year: Too small: expected number to be >=1000'],
        [opening([category], { fiscal_year: 10000 }), 'fiscal_year: Too big: expected number to be <=9999'],
        [opening([category], { fiscal_year: 2569.5 }), 'fiscal_year: Invalid input: expected int, received number'],
        [opening([category], { fiscal_year: '2569' }), 'fiscal_year: Invalid input: expected number, received string'],
        [opening(['all']), "material_category_ids must hold valid UUIDs or 'none'"],
        [opening([unknown]), `material_category_ids names no Material Category of the list: ${unknown}`],
        [opening(Array.from({ length: 1000 }, () => crypto.randomUUID())), 'material_category_ids names no Material Category of the list'],
        [opening(Array.from({ length: 1001 }, () => crypto.randomUUID())), 'expected array to have <=1000 items'],
        [opening([category], { start_date: '2026-10-01' }), 'start_date'],
      ] as const) {
        const res = await openRound(payload);
        expect(res.statusCode, message).toBe(400);
        expect(res.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringContaining(message) });
      }
      expect(await totalRounds()).toBe(0);
      expect((await openRound(opening([category], { fiscal_year: 1000 }))).statusCode).toBe(201);
      await removeRounds();
      expect((await openRound(opening([category], { fiscal_year: 9999 }))).statusCode).toBe(201);
    });
  });

  describe('The retry token (fingerprint plan)', () => {
    it('answers a repeated opening with the first Round, the Material Categories in any order and named twice alike, and lets the token of a refused one carry the corrected request', async () => {
      const [a, b] = [await materialCategoryNamed(), await materialCategoryNamed()];
      await material(a);
      const token = crypto.randomUUID();

      const first = await openRound(opening([a, b, 'none'], { notes: ' ' }), token);
      const again = await openRound(opening(['none', b.toUpperCase(), ` ${a} `, b], { name: ' ตรวจนับวัสดุ ปี 2569 ' }), token);
      expect(first.statusCode, first.body).toBe(201);
      expect(again.statusCode, again.body).toBe(201);
      expect(again.json()).toEqual(first.json());
      expect(await totalRounds()).toBe(1);

      const retried = crypto.randomUUID();
      const refused = await openRound(opening([a]), retried);
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({ code: 'ANOTHER_STOCKTAKE_ROUND_OPEN', message: 'Another Stocktake Round is open: ตรวจนับวัสดุ ปี 2569' });
      await removeRounds();
      expect((await openRound(opening([a], { name: 'แก้แล้ว' }), retried)).statusCode).toBe(201);
    });

    it('refuses the same token with another payload, one field at a time, writing nothing', async () => {
      const [a, b] = [await materialCategoryNamed(), await materialCategoryNamed()];
      await material(a);
      await material(b);
      const token = crypto.randomUUID();
      const payload = opening([a], { notes: 'กรรมการ' });
      expect((await openRound(payload, token)).statusCode).toBe(201);

      for (const [label, changed] of [
        ['the name', { ...payload, name: 'ชื่ออื่น' }],
        ['the label', { ...payload, fiscal_year: 2570 }],
        ['the notes', { ...payload, notes: null }],
        ['the Material Categories', { ...payload, material_category_ids: [b] }],
        ['ไม่มีหมวด', { ...payload, material_category_ids: [a, 'none'] }],
        ['the whole catalog', { ...payload, material_category_ids: [] }],
      ] as const) {
        const res = await openRound(changed, token);
        expect(res.statusCode, label).toBe(409);
        expect(res.json(), label).toMatchObject({ code: 'RETRY_TOKEN_PAYLOAD_MISMATCH', message: 'Retry token reused with different payload is rejected without writes' });
      }
      expect(await totalRounds()).toBe(1);
    });

    it('needs a retry token', async () => {
      const category = await materialCategoryNamed();
      await material(category);
      const res = await api.post(officer, '/stocktake-rounds', opening([category]));
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringContaining('retry token') });
      expect(await totalRounds()).toBe(0);
    });
  });

  describe('Order of writes (lock-order plan)', () => {
    // How many openings wait on a lock in a statement that begins with `statement`.
    const untilOpeningWaitsIn = (statement: string) =>
      expect
        .poll(async () => (await api.pool.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ~ $1`, [`^\\s*${statement}`])).rows[0].n, { timeout: 10_000, interval: 50 })
        .toBe(1);

    it('waits for a rename of a chosen Material Category not yet committed, and keeps the new name on the Round and its Items (L1)', async () => {
      const category = await materialCategoryNamed();
      await material(category);
      const renamed = unique('ชื่อที่เพิ่งเปลี่ยน');

      const [res] = await whileWriting(
        { sql: 'UPDATE material_categories SET name = $2, version = version + 1 WHERE id = $1', params: [category, renamed] },
        () => [openRound(opening([category]))],
        () => untilWaiting('material_categories', 1, 'FOR SHARE')
      );

      expect(res.statusCode, res.body).toBe(201);
      const id = res.json().stocktake_round_id;
      expect((await roundOf(id)).chosen_material_categories).toEqual([{ id: category, name: renamed }]);
      expect((await itemsOf(id)).items).toMatchObject([{ material_category: { id: category, name: renamed } }]);
    });

    it('ends openings at once with exactly one open Round, and the others name it (L2)', async () => {
      const category = await materialCategoryNamed();
      await material(category);

      const results = await Promise.all(Array.from({ length: 6 }, (_, index) => openRound(opening([category], { name: `รอบพร้อมกัน ${index}` }))));

      expect(results.map((res) => res.statusCode).sort()).toEqual([201, ...Array(5).fill(409)]);
      const winner = results.find((res) => res.statusCode === 201)!.json().stocktake_round_id;
      for (const refused of results.filter((res) => res.statusCode === 409)) {
        expect(refused.json()).toMatchObject({ code: 'ANOTHER_STOCKTAKE_ROUND_OPEN', message: expect.stringContaining('Another Stocktake Round is open: รอบพร้อมกัน'), open_round: { id: winner } });
      }
      expect(await totalRounds()).toBe(1);
    });

    it('waits for an open Round not yet committed on another connection, and names it once it commits (L2)', async () => {
      const category = await materialCategoryNamed();
      await material(category);

      const [res] = await whileWriting(
        { sql: `INSERT INTO stocktake_rounds (name, fiscal_year, start_date, opened_by) VALUES ('รอบบนอีกการเชื่อมต่อ', 2569, '2026-10-05', $1)`, params: [officer.id] },
        () => [openRound(opening([category]))],
        () => untilOpeningWaitsIn('INSERT INTO stocktake_rounds')
      );

      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'ANOTHER_STOCKTAKE_ROUND_OPEN', message: 'Another Stocktake Round is open: รอบบนอีกการเชื่อมต่อ', open_round: { name: 'รอบบนอีกการเชื่อมต่อ' } });
    });

    it('takes its Items in the order a stock write locks Stock Materials, so that neither ends the other (L3)', async () => {
      const category = await materialCategoryNamed();
      const ids: string[] = [];
      for (let index = 0; index < 4; index++) {
        ids.push(await material(category));
      }
      const [lowest, ...rest] = [...ids].sort();
      const holder = await api.pool.connect();
      let pending: ReturnType<typeof openRound> | undefined;
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT 1 FROM stock_materials WHERE id = $1 FOR UPDATE', [lowest]);
        pending = openRound(opening([category]));
        await untilOpeningWaitsIn('INSERT INTO stocktake_items');
        // The stock write goes on to its other Stock Materials: an opening that held one of them would be a deadlock.
        await holder.query('SELECT 1 FROM stock_materials WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [rest]);
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
        await pending?.catch(() => {});
      }

      const res = await pending!;
      expect(res.statusCode, res.body).toBe(201);
      expect((await roundOf(res.json().stocktake_round_id)).item_count).toBe(4);
    });
  });

  describe('Permission (Q15)', () => {
    it('opens one only for the holder of stocktake:manage with the CSRF token, refusing the six other roles and anyone without a session, and fails closed when the lookup fails, writing nothing', async () => {
      const category = await materialCategoryNamed();
      await material(category);
      const others = await Promise.all(
        (['ADMINISTRATOR', 'READ_ONLY', 'ASSET_CUSTODIAN', 'VERIFICATION_STAFF', 'SYSTEM_MAINTAINER', 'REQUESTER'] as const).map((role) => api.actor(`stocktake_open_${role.toLowerCase()}`, role))
      );

      for (const other of others) {
        const res = await openRound(opening([category]), crypto.randomUUID(), other);
        expect(res.statusCode).toBe(403);
        expect(res.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
      }
      const headers = { 'content-type': 'application/json', 'x-retry-token': crypto.randomUUID() };
      for (const cookie of [{}, { cookie: officer.cookie }]) {
        const res = await api.app.inject({ method: 'POST', url: '/stocktake-rounds', headers: { ...headers, ...cookie }, payload: opening([category]) });
        // Neither carries a CSRF token, and a write meets that check first.
        expect(res.statusCode).toBe(403);
        expect(res.json().error).toMatchObject({ code: 'CSRF_TOKEN_INVALID', message: 'Permission denied' });
      }
      const denied = await withCapabilityAnswer(api.app, 'stocktake:manage', async () => false, () => openRound(opening([category])));
      expect(denied.statusCode).toBe(403);
      expect(denied.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
      const failed = await withCapabilityAnswer(api.app, 'stocktake:manage', async () => { throw new Error('lookup failed'); }, () => openRound(opening([category])));
      expect(failed.statusCode).toBe(500);
      expect(failed.json().error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected internal server error occurred.' });
      expect(await totalRounds()).toBe(0);
      expect((await openRound(opening([category]))).statusCode).toBe(201);
    });
  });
});
