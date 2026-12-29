import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { lockHelpers, type LockedTable } from './support/lock-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { openingBalanceHelpers } from './support/opening-balance-helpers.ts';
import { stocktakeHelpers } from './support/stocktake-helpers.ts';

// F014-T4 (#396): the order of an edit and a void of a Stocktake Round and of a Late Addition against each write that
// changes a fact they read under their locks (#392 P4; lock plan L1 to L17 of start decision 8178847719), and of
// an opening against the void that lets it open (L18). A row lock is granted to its waiters in turn.
describe('Order of an edit, a void and a Late Addition (Seam A - F014-T4)', () => {
  let api: ApiHarness;
  let officer: Actor;
  let reader: Actor;
  let ream: string;
  let box: string;

  const { created, unitNamed, brandNamed, materialCategoryNamed, materialOf, replaceUnits, changeDetails, correct, inactivate } = materialHelpers(() => ({ api, officer, reader }));
  const balances = openingBalanceHelpers(() => ({ api, officer, reader }));
  const { openRound, opened, roundOf, itemsOf, itemOf, count, counted, correctCount, editRound, voidRound, addLate, minuteOf, removeRounds } = stocktakeHelpers(() => ({ api, officer, reader }));
  const { whileHolding, whileWriting, untilWaiting } = lockHelpers(() => ({ api }));

  beforeAll(async () => {
    api = await startApiHarness();
    officer = await api.actor('officer_round_order', 'SUPPLY_OFFICER');
    reader = await api.actor('readonly_round_order', 'READ_ONLY');
    [ream, box] = [await unitNamed('รีม ลำดับรอบ'), await unitNamed('กล่อง ลำดับรอบ')];
  }, 120_000);

  beforeEach(removeRounds);

  afterAll(async () => {
    await api?.close();
  });

  // A Stock Material in รีม with กล่อง of 12 รีม, with `overrides`.
  const material = (overrides: Record<string, unknown> = {}) =>
    created({
      base_unit: { unit_id: ream, whole_number_only: false },
      alternate_units: [{ unit_id: box, conversion_factor: '12', whole_number_only: false }],
      ...overrides,
    });

  // An open Round that holds one Stock Material: its id and its Item's.
  const inRound = async () => {
    const category = await materialCategoryNamed();
    await material({ material_category_id: category });
    const round = await opened([category], { name: 'รอบ ลำดับรอบ' });
    return { round, item: (await itemsOf(round)).items[0].id as string };
  };

  type Answer = Awaited<ReturnType<typeof count>>;
  const editTo = (round: string, name: string) => () => editRound(round, { expected_version: 1, name });
  const voidFor = (round: string, reason = 'เปิดผิด') => () => voidRound(round, { expected_version: 1, reason });

  // Queues `earlier`, an edit or a void, and then `later` on the Round `round`: their answers. A count and a Late Addition
  // lock it FOR SHARE.
  const inTurn = (round: string, earlier: () => Promise<Answer>, later: () => Promise<Answer>, { shares = false } = {}) =>
    whileHolding(
      'stocktake_rounds',
      round,
      () => [earlier(), untilWaiting('stocktake_rounds').then(later)],
      () => (shares ? untilWaiting('stocktake_rounds', 1, 'FOR SHARE') : untilWaiting('stocktake_rounds', 2))
    );

  const expectVoided = (res: Answer) => {
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ code: 'STOCKTAKE_ROUND_NOT_OPEN', message: 'The Stocktake Round is not open: VOIDED', state: 'VOIDED' });
  };
  const expectStale = (res: Answer) => {
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ code: 'STALE_BEFORE_CONFLICT', message: 'The Stocktake Round changed since it was read', current_values: { version: 2 }, expected_values: { version: 1 } });
  };

  // Waits until one write waits on a row lock in its INSERT into `table`.
  const untilWaitingInItsInsert = (table: string) =>
    expect
      .poll(async () => (await api.pool.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE $1`, [`INSERT INTO ${table}%`])).rows[0].n, { timeout: 10_000, interval: 50 })
      .toBe(1);

  it('refuses a void behind the first count of the Round, saying how many it holds (L1)', async () => {
    const { round, item } = await inRound();

    // The count stops at its reference to กล่อง, past its locks and reads.
    const [kept, res] = await whileHolding(
      'units',
      box,
      () => [count(round, item, { quantity: '1', unit_id: box }), untilWaitingInItsInsert('stocktake_count_revisions').then(voidFor(round))],
      () => untilWaiting('stocktake_rounds')
    );

    expect(kept.statusCode, kept.body).toBe(201);
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ code: 'STOCKTAKE_ROUND_HAS_COUNTS', message: 'The Stocktake Round holds Items with a count in effect: 1', counted_count: 1 });
    expect((await roundOf(round)).state).toBe('OPEN');
  });

  it('voids behind a Count Correction of the only count of the Round (L2)', async () => {
    const { round, item } = await inRound();
    const only = await counted(round, item, { quantity: '1', unit_id: ream });

    // The Count Correction stops at its reference to the count, past its locks.
    const [corrected, res] = await whileWriting(
      { sql: 'SELECT 1 FROM stocktake_count_revisions WHERE id = $1 FOR UPDATE', params: [only.id] },
      () => [correctCount(round, item, only.id), untilWaitingInItsInsert('stocktake_count_corrections').then(voidFor(round))],
      () => untilWaiting('stocktake_rounds')
    );

    expect(corrected.statusCode, corrected.body).toBe(201);
    expect(res.statusCode, res.body).toBe(201);
    expect((await roundOf(round)).state).toBe('VOIDED');
  });

  it('refuses a count behind a void, with the state it left (L3)', async () => {
    const { round, item } = await inRound();

    const [gone, res] = await inTurn(round, voidFor(round), () => count(round, item, { quantity: '1', unit_id: ream }), { shares: true });

    expect(gone.statusCode, gone.body).toBe(201);
    expectVoided(res);
    expect((await itemOf(round, item)).current_count).toBeNull();
  });

  it('refuses a Late Addition behind a void, with the state it left (L4)', async () => {
    const { round } = await inRound();
    const found = await material();

    const [gone, res] = await inTurn(round, voidFor(round), () => addLate(round, found), { shares: true });

    expect(gone.statusCode, gone.body).toBe(201);
    expectVoided(res);
    expect((await itemsOf(round)).total_count).toBe(1);
  });

  it('refuses an edit behind a void, with the state it left (L5)', async () => {
    const { round } = await inRound();

    const [gone, res] = await inTurn(round, voidFor(round), editTo(round, 'ชื่อใหม่'));

    expect(gone.statusCode, gone.body).toBe(201);
    expectVoided(res);
    expect((await roundOf(round)).name).toBe('รอบ ลำดับรอบ');
  });

  it('refuses a void behind another, with the state it left (L6)', async () => {
    const { round } = await inRound();

    const [first, second] = await inTurn(round, voidFor(round, 'คนแรก'), voidFor(round, 'คนที่สอง'));

    expect(first.statusCode, first.body).toBe(201);
    expectVoided(second);
    expect((await roundOf(round)).history).toMatchObject([{ kind: 'OPENED' }, { kind: 'VOIDED', reason: 'คนแรก' }]);
  });

  it('refuses an edit behind another of the same version, with the version it left (L7)', async () => {
    const { round } = await inRound();

    const [first, second] = await inTurn(round, editTo(round, 'คนแรก'), editTo(round, 'คนที่สอง'));

    expect(first.statusCode, first.body).toBe(200);
    expectStale(second);
    expect(await roundOf(round)).toMatchObject({ name: 'คนแรก', version: 2 });
  });

  it('refuses a void behind an edit of the version it saw, with the version it left (L8)', async () => {
    const { round } = await inRound();

    const [edited, res] = await inTurn(round, editTo(round, 'ชื่อใหม่'), voidFor(round));

    expect(edited.statusCode, edited.body).toBe(200);
    expectStale(res);
    expect((await roundOf(round)).state).toBe('OPEN');
  });

  it('opens a Round behind the void of the open one, once it commits (L18)', async () => {
    const { round } = await inRound();
    const category = await materialCategoryNamed();
    await material({ material_category_id: category });

    // The void on another connection: the opening waits for it at the one open Round there may be.
    const [res] = await whileWriting(
      { sql: `UPDATE stocktake_rounds SET state = 'VOIDED', version = version + 1 WHERE id = $1`, params: [round] },
      () => [openRound({ name: 'รอบถัดไป', fiscal_year: 2569, material_category_ids: [category] })],
      () => untilWaitingInItsInsert('stocktake_rounds')
    );

    expect(res.statusCode, res.body).toBe(201);
    expect((await roundOf(res.json().stocktake_round_id)).state).toBe('OPEN');
  });

  it('adds a Stock Material once when two add it together, and refuses the other with the Item of the first (L9)', async () => {
    const { round } = await inRound();
    const found = await material({ name: 'เพิ่มพร้อมกัน' });

    const answers = await whileHolding(
      'stock_materials',
      found,
      () => [addLate(round, found), addLate(round, found)],
      () => untilWaiting('stock_materials', 2, 'FOR SHARE')
    );

    const [added, refused] = [...answers].sort((a, b) => a.statusCode - b.statusCode);
    expect(added!.statusCode, added!.body).toBe(201);
    expect(refused!.statusCode, refused!.body).toBe(409);
    expect(refused!.json()).toMatchObject({
      code: 'STOCK_MATERIAL_ALREADY_IN_ROUND',
      message: 'The Stocktake Round already holds the Stock Material: เพิ่มพร้อมกัน',
      stocktake_item: { id: added!.json().stocktake_item_id, name: 'เพิ่มพร้อมกัน' },
    });
    expect((await itemsOf(round)).total_count).toBe(2);
  });

  describe('A Late Addition behind a write that changes what it keeps', () => {
    // Queues `change` and then a Late Addition of `found` to `round` on the row `id` of `table`: the Item as it joined.
    const addedBehind = async (round: string, found: string, change: () => Promise<Answer>, table: LockedTable = 'stock_materials', id: string = found) => {
      const [changed, res] = await whileHolding(
        table,
        id,
        () => [change(), untilWaiting(table).then(() => addLate(round, found))],
        () => untilWaiting(table, 1, 'FOR SHARE')
      );
      expect(changed.statusCode, changed.body).toBe(200);
      expect(res.statusCode, res.body).toBe(201);
      return itemOf(round, res.json().stocktake_item_id);
    };
    const rename = (list: 'brands' | 'material-categories' | 'units', id: string, name: string) => () =>
      api.post(officer, `/${list}/${id}/rename`, { expected_version: 1, name }, { 'x-retry-token': crypto.randomUUID() });

    it('joins behind a confirm of its Opening Balance with the stock it left, at a moment after it (L10)', async () => {
      const { round } = await inRound();
      const found = await material();
      const balance = await balances.draft(balances.complete([balances.line(found, ream, '4')]));

      const item = await addedBehind(round, found, () => balances.confirm(balance, 1));

      expect(item).toMatchObject({ snapshot_quantity: '4', has_stock_movement: true });
      expect(await counted(round, item.id, { quantity: '4', unit_id: ream, counted_at: minuteOf(item.joined_at) })).toMatchObject({ counted_at: item.joined_at, expected_quantity: '4', count_difference: '0' });
    });

    it('joins behind a Material Correction with the identity it left (L11)', async () => {
      const { round } = await inRound();
      const brand = await brandNamed('ยี่ห้อ ลำดับแก้');
      const found = await material({ name: 'ชื่อเดิม' });
      const correction = { expected_version: 1, reason: 'พิมพ์ผิด', name: 'ชื่อที่แก้แล้ว', brand_id: brand, model: 'รุ่นใหม่', specification: 'คุณลักษณะใหม่', explicit_continuation: true };

      expect(await addedBehind(round, found, () => correct(found, correction))).toMatchObject({ name: 'ชื่อที่แก้แล้ว', brand_name: 'ยี่ห้อ ลำดับแก้', model: 'รุ่นใหม่', specification: 'คุณลักษณะใหม่' });
    });

    it('joins behind a change of its Material Category with the one it left (L12)', async () => {
      const { round } = await inRound();
      const [before, after] = [await materialCategoryNamed(), await materialCategoryNamed('หมวด ลำดับย้าย')];
      const found = await material({ material_category_id: before });

      const item = await addedBehind(round, found, () => changeDetails(found, { expected_version: 1, material_category_id: after, note: null, minimum_stock: null }));

      expect(item.material_category).toEqual({ id: after, name: 'หมวด ลำดับย้าย' });
    });

    it('joins behind a Base Unit change with the Base Unit it left (L13)', async () => {
      const { round } = await inRound();
      const found = await material();
      const units = {
        expected_version: 1,
        base_unit: { unit_id: box, whole_number_only: false },
        alternate_units: [{ unit_id: ream, conversion_factor: '0.5', whole_number_only: false, is_active: true }],
      };

      const item = await addedBehind(round, found, () => replaceUnits(found, units));

      expect(item.base_unit).toEqual({ unit_id: box, name: 'กล่อง ลำดับรอบ' });
      expect((await materialOf(found)).units.find((unit: any) => unit.is_base).unit_id).toBe(box);
    });

    it('joins behind the write that makes it Inactive as หยุดใช้ (L14)', async () => {
      const { round } = await inRound();
      const found = await material();

      expect((await addedBehind(round, found, () => inactivate(found, { expected_version: 1 }))).is_active).toBe(false);
    });

    it('joins behind a rename of its Brand, of its Material Category and of its Base Unit under the new name (L15 to L17)', async () => {
      const { round } = await inRound();
      const [brand, category, unit] = [await brandNamed('ยี่ห้อเดิม'), await materialCategoryNamed('หมวดเดิม ลำดับ'), await unitNamed('หน่วยเดิม ลำดับ')];
      const named = () => material({ brand_id: brand, material_category_id: category, base_unit: { unit_id: unit, whole_number_only: false }, alternate_units: [] });

      expect((await addedBehind(round, await named(), rename('brands', brand, 'ยี่ห้อเปลี่ยนแล้ว'), 'brands', brand)).brand_name).toBe('ยี่ห้อเปลี่ยนแล้ว');
      expect((await addedBehind(round, await named(), rename('material-categories', category, 'หมวดเปลี่ยนแล้ว'), 'material_categories', category)).material_category.name).toBe('หมวดเปลี่ยนแล้ว');
      expect((await addedBehind(round, await named(), rename('units', unit, 'หน่วยเปลี่ยนแล้ว'), 'units', unit)).base_unit.name).toBe('หน่วยเปลี่ยนแล้ว');
    });
  });
});
