import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { lockHelpers } from './support/lock-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { stocktakeHelpers } from './support/stocktake-helpers.ts';

// F014-T3 (#395): the order of a Recount, a Count Correction and a Base Unit change against each write that changes a
// fact they read under their locks (#392 P4; lock plan L1 to L8 of start decision 8171586638). A row lock is granted to
// its waiters in turn.
describe('Order of a Recount, a Count Correction and a Base Unit change (Seam A - F014-T3)', () => {
  let api: ApiHarness;
  let officer: Actor;
  let reader: Actor;
  let ream: string;
  let box: string;

  const { created, unitNamed, materialCategoryNamed, materialOf, replaceUnits } = materialHelpers(() => ({ api, officer, reader }));
  const { opened, count, counted, correctCount, itemOf, itemsOf, removeRounds } = stocktakeHelpers(() => ({ api, officer, reader }));
  const { whileHolding, whileWriting, untilWaiting } = lockHelpers(() => ({ api }));

  beforeAll(async () => {
    api = await startApiHarness();
    officer = await api.actor('officer_recount_order', 'SUPPLY_OFFICER');
    reader = await api.actor('readonly_recount_order', 'READ_ONLY');
    [ream, box] = [await unitNamed('รีม ลำดับซ้ำ'), await unitNamed('กล่อง ลำดับซ้ำ')];
  }, 120_000);

  beforeEach(removeRounds);

  afterAll(async () => {
    await api?.close();
  });

  // A Stock Material with no Stock Movement, in รีม with กล่อง of 12 รีม, alone in an open Round: its id, the Round's and
  // its Item's.
  const inRound = async () => {
    const category = await materialCategoryNamed();
    const material = await created({
      material_category_id: category,
      base_unit: { unit_id: ream, whole_number_only: false },
      alternate_units: [{ unit_id: box, conversion_factor: '12', whole_number_only: false }],
    });
    const round = await opened([category], { name: 'รอบ ลำดับซ้ำ' });
    return { material, round, item: (await itemsOf(round)).items[0].id as string };
  };

  // As `inRound`, counted twice: the two counts too.
  const countedTwice = async () => {
    const place = await inRound();
    const first = await counted(place.round, place.item, { quantity: '1', unit_id: ream });
    const second = await counted(place.round, place.item, { quantity: '2', unit_id: ream, expected_count_id: first.id });
    return { ...place, first, second };
  };

  // Queues `earlier` and then `later` on the Item `item`: their answers.
  type Answer = Awaited<ReturnType<typeof count>>;
  const inTurn = (item: string, earlier: () => Promise<Answer>, later: () => Promise<Answer>) =>
    whileHolding(
      'stocktake_items',
      item,
      () => [earlier(), untilWaiting('stocktake_items').then(later)],
      () => untilWaiting('stocktake_items', 2)
    );

  const expectChanged = (res: Answer, current: unknown) => {
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ code: 'STOCKTAKE_COUNT_CHANGED', message: 'The current count of the Stocktake Item changed since it was read', current_count: current });
  };

  // The Units write that makes กล่อง the Base Unit of the Stock Material whose page is at `version`.
  const changeBase = (material: string, version: number) =>
    replaceUnits(material, {
      expected_version: version,
      base_unit: { unit_id: box, whole_number_only: false },
      alternate_units: [{ unit_id: ream, conversion_factor: '0.5', whole_number_only: false, is_active: true }],
    });
  const baseUnitOf = async (material: string) => (await materialOf(material)).units.find((unit: any) => unit.is_base).unit_id;

  // Waits until one write waits on a row lock in its INSERT into `table`.
  const untilWaitingInItsInsert = (table: string) =>
    expect
      .poll(async () => (await api.pool.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE $1`, [`INSERT INTO ${table}%`])).rows[0].n, { timeout: 10_000, interval: 50 })
      .toBe(1);

  it('refuses a Recount behind a Count Correction of the count it saw, with the count current again (L1)', async () => {
    const { round, item, first, second } = await countedTwice();

    const [voided, recount] = await inTurn(
      item,
      () => correctCount(round, item, second.id),
      () => count(round, item, { quantity: '3', unit_id: ream, expected_count_id: second.id })
    );

    expect(voided.statusCode, voided.body).toBe(201);
    expectChanged(recount, first);
    expect((await itemOf(round, item)).count_revisions).toHaveLength(2);
  });

  it('refuses a Count Correction behind a Recount, with the new count (L2)', async () => {
    const { round, item, second } = await countedTwice();

    const [recount, voided] = await inTurn(
      item,
      () => count(round, item, { quantity: '3', unit_id: ream, expected_count_id: second.id }),
      () => correctCount(round, item, second.id)
    );

    expect(recount.statusCode, recount.body).toBe(201);
    expectChanged(voided, recount.json());
    expect((await itemOf(round, item)).count_revisions.every(({ correction }: any) => correction === null)).toBe(true);
  });

  it('refuses a Recount behind another of the same count, with the first (L3)', async () => {
    const { round, item, second } = await countedTwice();
    const recountOf = (quantity: string) => () => count(round, item, { quantity, unit_id: ream, expected_count_id: second.id });

    const [earlier, later] = await inTurn(item, recountOf('3'), recountOf('4'));

    expect(earlier.statusCode, earlier.body).toBe(201);
    expectChanged(later, earlier.json());
    expect((await itemOf(round, item)).current_count).toEqual(earlier.json());
  });

  it('refuses a Count Correction behind another of the same count, with the count current again (L4)', async () => {
    const { round, item, first, second } = await countedTwice();
    const voidFor = (reason: string) => () => correctCount(round, item, second.id, { reason });

    const [earlier, later] = await inTurn(item, voidFor('คนแรก'), voidFor('คนที่สอง'));

    expect(earlier.statusCode, earlier.body).toBe(201);
    expectChanged(later, first);
    expect((await itemOf(round, item)).count_revisions[0].correction).toMatchObject({ reason: 'คนแรก' });
  });

  it('refuses a Count Correction behind a close of the Round not yet committed, with the state it left (L5)', async () => {
    const { round, item, second } = await countedTwice();

    // SQL closes it, so that the test holds the close before its commit; behind the API's: stocktake-round-close-order.test.ts.
    const [res] = await whileWriting(
      { sql: `UPDATE stocktake_rounds SET state = 'CLOSED' WHERE id = $1`, params: [round] },
      () => [correctCount(round, item, second.id)],
      () => untilWaiting('stocktake_rounds', 1, 'FOR SHARE')
    );

    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ code: 'STOCKTAKE_ROUND_NOT_OPEN', message: 'The Stocktake Round is not open: CLOSED', state: 'CLOSED' });
    expect((await itemOf(round, item)).current_count).toEqual(second);
  });

  it('refuses a Base Unit change behind the first count of the Stock Material, naming its Round (L6)', async () => {
    const { material, round, item } = await inRound();
    const { version } = await materialOf(material);

    // The count stops at its reference to กล่อง, past its locks and reads.
    const [res, changed] = await whileHolding(
      'units',
      box,
      () => [count(round, item, { quantity: '1', unit_id: box }), untilWaitingInItsInsert('stocktake_count_revisions').then(() => changeBase(material, version))],
      () => untilWaiting('stock_materials')
    );

    expect(res.statusCode, res.body).toBe(201);
    expect(changed.statusCode, changed.body).toBe(409);
    expect(changed.json()).toMatchObject({
      code: 'BASE_UNIT_FROZEN',
      message: `base_unit.unit_id must stay ${ream}: a Stock Material with a count in a Stocktake Round keeps its Base Unit`,
      stocktake_rounds_with_count: [{ id: round, name: 'รอบ ลำดับซ้ำ' }],
    });
    expect(await baseUnitOf(material)).toBe(ream);
  });

  it('counts behind a Base Unit change in the Base Unit it left (L7)', async () => {
    const { material, round, item } = await inRound();
    const { version } = await materialOf(material);

    const [changed, res] = await whileHolding(
      'stock_materials',
      material,
      () => [changeBase(material, version), untilWaiting('stock_materials').then(() => count(round, item, { quantity: '4', unit_id: ream }))],
      () => untilWaiting('stock_materials', 1, 'FOR SHARE')
    );

    expect(changed.statusCode, changed.body).toBe(200);
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json()).toMatchObject({ unit: { unit_id: ream }, conversion_factor: '0.5', base_quantity: '2', base_unit: { unit_id: box } });
  });

  it('changes the Base Unit behind a Count Correction of the only count (L8)', async () => {
    const { material, round, item } = await inRound();
    const only = await counted(round, item, { quantity: '1', unit_id: ream });
    const { version } = await materialOf(material);

    // The Count Correction stops at its reference to the count, past its locks.
    const [voided, changed] = await whileWriting(
      { sql: 'SELECT 1 FROM stocktake_count_revisions WHERE id = $1 FOR UPDATE', params: [only.id] },
      () => [correctCount(round, item, only.id), untilWaitingInItsInsert('stocktake_count_corrections').then(() => changeBase(material, version))],
      () => untilWaiting('stock_materials')
    );

    expect(voided.statusCode, voided.body).toBe(201);
    expect(changed.statusCode, changed.body).toBe(200);
    expect(await baseUnitOf(material)).toBe(box);
  });
});
