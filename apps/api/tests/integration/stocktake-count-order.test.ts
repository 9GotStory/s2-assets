import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { lockHelpers } from './support/lock-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialIssueHelpers } from './support/material-issue-helpers.ts';
import { materialRequestHelpers } from './support/material-request-helpers.ts';
import { openingBalanceHelpers } from './support/opening-balance-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';
import { stocktakeHelpers } from './support/stocktake-helpers.ts';

// F014-T2 (#394): the order of a count against each write that changes a fact it reads under its locks (#392 P4; lock plan
// L1–L6 of start decision 8149671816). A Material Issue stands for every write that adds a Stock Movement, as each locks
// its Stock Materials FOR UPDATE through one helper (SQ4). A row lock is granted to its waiters in turn.
describe('Order of a count (Seam A - F014-T2)', () => {
  let api: ApiHarness;
  let requester: Actor;
  let officer: Actor;
  let reader: Actor;
  let ream: string;
  let box: string;

  const materials = materialHelpers(() => ({ api, officer, reader }));
  const { item, created, requestOf, allow } = materialRequestHelpers(() => ({ api, requester, officer, reader, requestUnit: ream }));
  const { requestableIn, add } = requestableMaterialHelpers(() => ({ api, officer, reader }));
  const balances = openingBalanceHelpers(() => ({ api, officer, reader }));
  const { issue } = materialIssueHelpers(() => ({ api, officer, issueDate: bangkokDate(new Date()) }));
  const { opened, count, itemOf, itemsOf, removeRounds } = stocktakeHelpers(() => ({ api, officer, reader }));
  const { whileHolding, whileWriting, untilWaiting } = lockHelpers(() => ({ api }));

  beforeAll(async () => {
    api = await startApiHarness();
    requester = await api.actor('requester_count_order', 'REQUESTER');
    officer = await api.actor('officer_count_order', 'SUPPLY_OFFICER');
    reader = await api.actor('readonly_count_order', 'READ_ONLY');
    [ream, box] = [await materials.unitNamed('รีม ลำดับ'), await materials.unitNamed('กล่อง ลำดับ')];
  }, 120_000);

  beforeEach(removeRounds);

  afterAll(async () => {
    await api?.close();
  });

  // A Stock Material with 20 รีม, กล่อง at 12 รีม, alone in an open Round: its id, the Round's and its Item's.
  const inRound = async () => {
    const category = await materials.materialCategoryNamed();
    const material = await materials.created({
      material_category_id: category,
      base_unit: { unit_id: ream, whole_number_only: false },
      alternate_units: [{ unit_id: box, conversion_factor: '12', whole_number_only: false }],
    });
    await balances.confirmed([balances.line(material, ream, '20')]);
    const round = await opened([category]);
    return { material, round, stocktakeItem: (await itemsOf(round)).items[0].id as string };
  };

  // A Material Request of 5 รีม ให้จ่าย from `material`: its id and a Material Issue of all of it.
  const issuable = async (material: string) => {
    const requestable = await requestableIn(ream);
    expect((await add(requestable, material)).statusCode).toBe(200);
    const { material_request_id: id } = await created([item(requestable, '5')]);
    const { requested_items: [{ id: requestedItem }] } = await requestOf(id);
    expect((await allow(id, requestedItem, [[material, '5']])).statusCode).toBe(200);
    const { version } = await requestOf(id);
    return { id, issuing: () => issue(id, [[requestedItem, material, '5']], { version }) };
  };

  // How many counts wait on a lock of the rows their INSERT names.
  const untilCountWaitsInItsInsert = () =>
    expect
      .poll(async () => (await api.pool.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE 'INSERT INTO stocktake_count_revisions%'`)).rows[0].n, { timeout: 10_000, interval: 50 })
      .toBe(1);

  // The moment the last Stock Movement of `material` was recorded, against the current count of `stocktakeItem`: whether
  // it is not after Counted At, and whether its recording number is one the count saw (Q24), which no read gives.
  const lastMovementAgainst = async (material: string, stocktakeItem: string) =>
    (
      await api.pool.query(
        `SELECT m.recorded_at <= c.counted_at AS recorded_by_counted_at, m.recording_number <= c.last_recording_number AS seen
         FROM stock_movements m, stocktake_count_revisions c
         WHERE m.stock_material_id = $1 AND c.stocktake_item_id = $2
         ORDER BY m.recording_number DESC LIMIT 1`,
        [material, stocktakeItem]
      )
    ).rows[0];

  it('waits for a close of the Round not yet committed and then is refused with the state it left (L1)', async () => {
    const { round, stocktakeItem } = await inRound();

    // SQL closes it, so that the test holds the close before its commit; behind the API's: stocktake-round-close-order.test.ts.
    const [res] = await whileWriting(
      { sql: `UPDATE stocktake_rounds SET state = 'CLOSED' WHERE id = $1`, params: [round] },
      () => [count(round, stocktakeItem, { quantity: '20', unit_id: ream })],
      () => untilWaiting('stocktake_rounds', 1, 'FOR SHARE')
    );

    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ code: 'STOCKTAKE_ROUND_NOT_OPEN', message: 'The Stocktake Round is not open: CLOSED', state: 'CLOSED' });
    expect((await itemOf(round, stocktakeItem)).current_count).toBeNull();
  });

  it('waits for another count of the same Item and then is refused with the count it left (L2)', async () => {
    const { round, stocktakeItem } = await inRound();

    const [first, second] = await whileHolding(
      'stocktake_items',
      stocktakeItem,
      () => [
        count(round, stocktakeItem, { quantity: '18', unit_id: ream }),
        untilWaiting('stocktake_items').then(() => count(round, stocktakeItem, { quantity: '19', unit_id: ream })),
      ],
      () => untilWaiting('stocktake_items', 2)
    );

    expect(first.statusCode, first.body).toBe(201);
    expect(second.statusCode, second.body).toBe(409);
    expect(second.json()).toMatchObject({ code: 'STOCKTAKE_COUNT_CHANGED', message: 'The current count of the Stocktake Item changed since it was read', current_count: first.json() });
    expect((await itemOf(round, stocktakeItem)).current_count).toEqual(first.json());
  });

  it('waits for a Material Issue that holds the Stock Material and then takes it into the Expected Quantity, counted after the wait (L3)', async () => {
    const { material, round, stocktakeItem } = await inRound();
    const { issuing } = await issuable(material);
    let waitedUntil = 0;

    const [issued, res] = await whileHolding(
      'stock_materials',
      material,
      () => [issuing(), untilWaiting('stock_materials').then(() => count(round, stocktakeItem, { quantity: '15', unit_id: ream }))],
      async () => {
        await untilWaiting('stock_materials', 1, 'FOR SHARE');
        waitedUntil = (await api.pool.query('SELECT clock_timestamp() AS now')).rows[0].now.getTime();
      }
    );

    expect(issued.statusCode, issued.body).toBe(201);
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json()).toMatchObject({ expected_quantity: '15', count_difference: '0' });
    expect(new Date(res.json().counted_at).getTime()).toBeGreaterThanOrEqual(waitedUntil);
    expect(await lastMovementAgainst(material, stocktakeItem)).toEqual({ recorded_by_counted_at: true, seen: true });
    expect((await itemOf(round, stocktakeItem)).movements_to_review.items).toEqual([]);
  });

  it('holds back a Material Issue that comes while it is being saved, which is left out with a later recording number (L4)', async () => {
    const { material, round, stocktakeItem } = await inRound();
    const { issuing } = await issuable(material);

    // The count stops at its reference to กล่อง, past its locks and reads; the Material Issue is in รีม.
    const [res, issued] = await whileHolding(
      'units',
      box,
      () => [count(round, stocktakeItem, { quantity: '1.5', unit_id: box }), untilCountWaitsInItsInsert().then(issuing)],
      () => untilWaiting('stock_materials')
    );

    expect(res.statusCode, res.body).toBe(201);
    expect(issued.statusCode, issued.body).toBe(201);
    expect(res.json()).toMatchObject({ expected_quantity: '20', count_difference: '-2' });
    expect(await lastMovementAgainst(material, stocktakeItem)).toEqual({ recorded_by_counted_at: false, seen: false });
    expect(await materials.materialOf(material)).toMatchObject({ current_stock: '15' });
  });

  it('leaves out a Material Issue begun before it and finished after it, whose Recorded At is earlier and whose recording number is later (L5)', async () => {
    const { material, round, stocktakeItem } = await inRound();
    const { id, issuing } = await issuable(material);
    let res: Awaited<ReturnType<typeof count>> | undefined;

    const [issued] = await whileHolding('material_requests', id, () => [issuing()], async () => {
      await untilWaiting('material_requests');
      res = await count(round, stocktakeItem, { quantity: '20', unit_id: ream });
    });

    expect(issued.statusCode, issued.body).toBe(201);
    expect(res!.statusCode, res!.body).toBe(201);
    expect(res!.json()).toMatchObject({ expected_quantity: '20', count_difference: '0' });
    expect(await lastMovementAgainst(material, stocktakeItem)).toEqual({ recorded_by_counted_at: true, seen: false });
    // So it is a Movement to Review by its recording number alone (F014-T5, #397).
    const page = await itemOf(round, stocktakeItem);
    expect(page.current_count).toEqual(res!.json());
    expect(page.movements_to_review).toMatchObject({ items: [{ kind: 'MATERIAL_ISSUE', base_quantity: '-5', timing: 'SAME_DAY' }], base_quantity: '-5' });
    expect(new Date(page.movements_to_review.items[0].recorded_at).getTime()).toBeLessThanOrEqual(new Date(page.current_count.counted_at).getTime());
  });

  // Each rule read from the Units, against a Units write that changes it (L6).
  describe('behind a Units write that holds the Stock Material (L6)', () => {
    // Queues a Units write that changes กล่อง by `alternate` and the Base Unit by `base`, and adds the Alternate Unit
    // `added`, then a count of `quantity` in `unitId`.
    const countBehind = async (change: { alternate?: Record<string, unknown>; base?: Record<string, unknown>; added?: Record<string, unknown> }, quantity: string, unitId = box) => {
      const { material, round, stocktakeItem } = await inRound();
      const units = materials.unitsAsRead(await materials.materialOf(material));
      const write = { ...units, base_unit: { ...units.base_unit, ...change.base }, alternate_units: [{ ...units.alternate_units[0], ...change.alternate }, ...(change.added ? [change.added] : [])] };
      const [changed, res] = await whileHolding(
        'stock_materials',
        material,
        () => [materials.replaceUnits(material, write), untilWaiting('stock_materials').then(() => count(round, stocktakeItem, { quantity, unit_id: unitId }))],
        () => untilWaiting('stock_materials', 1, 'FOR SHARE')
      );
      expect(changed.statusCode, changed.body).toBe(200);
      return res;
    };

    it('counts at the Conversion Factor it left', async () => {
      const res = await countBehind({ alternate: { conversion_factor: '10' } }, '2');
      expect(res.statusCode, res.body).toBe(201);
      expect(res.json()).toMatchObject({ conversion_factor: '10', base_quantity: '20', count_difference: '0' });
    });

    it('counts in a Unit it added', async () => {
      const pack = await materials.unitNamed('แพ็ก ลำดับ');
      const res = await countBehind({ added: { unit_id: pack, conversion_factor: '5', whole_number_only: false, is_active: true } }, '4', pack);
      expect(res.statusCode, res.body).toBe(201);
      expect(res.json()).toMatchObject({ unit: { unit_id: pack }, conversion_factor: '5', base_quantity: '20' });
    });

    it.each([
      ['a Unit it made Inactive', { alternate: { is_active: false } }, '2', { field: 'unit_id', code: 'INACTIVE_UNIT', message: 'unit_id names a Unit that is not active on its Stock Material' }],
      ['a fraction in a Unit it made whole-number only', { alternate: { whole_number_only: true } }, '1.5', { field: 'quantity', code: 'FRACTION_IN_WHOLE_NUMBER_UNIT', message: 'quantity must be a whole number in its Unit' }],
      [
        'a Base Quantity with a fraction of a Base Unit it made whole-number only',
        { base: { whole_number_only: true } },
        '0.55',
        { field: 'quantity', code: 'BASE_QUANTITY_NOT_WHOLE', message: 'quantity gives a Base Quantity that is not whole, as its Base Unit counts in whole numbers' },
      ],
    ])('refuses %s', async (_, change, quantity, problem) => {
      const res = await countBehind(change, quantity);
      expect(res.statusCode, res.body).toBe(400);
      expect(res.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: problem.message, problems: [problem] });
    });
  });
});
