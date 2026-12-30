import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { openingBalanceHelpers } from './support/opening-balance-helpers.ts';
import { stockAdjustmentHelpers } from './support/stock-adjustment-helpers.ts';
import { stocktakeHelpers } from './support/stocktake-helpers.ts';

// F014-T3 (#395): counting a Stocktake Item again (นับซ้ำ), through the composed application with real PostgreSQL (Seam A;
// #392 Q11, MST-05; start decision 8171586638, R1, R2, R6, F1).
describe('Recounting a Stocktake Item (Seam A - F014-T3)', () => {
  let api: ApiHarness;
  let officer: Actor;
  let reader: Actor;
  let staff: Actor;
  let ream: string;

  const { created, unitNamed, materialCategoryNamed } = materialHelpers(() => ({ api, officer, reader }));
  const balances = openingBalanceHelpers(() => ({ api, officer, reader }));
  const { opened, count, counted, voided, itemOf, itemsOf, roundOf, removeRounds, minuteOf } = stocktakeHelpers(() => ({ api, officer, reader }));
  const { adjusted } = stockAdjustmentHelpers(() => ({ api, officer, adjustmentDate: minuteOf(new Date()).slice(0, 10) }));

  // A Stock Material with `quantity` รีม, alone in an open Round: its id, the Round's and its Item's.
  const inRound = async (quantity = '10') => {
    const category = await materialCategoryNamed();
    const material = await created({ material_category_id: category, base_unit: { unit_id: ream, whole_number_only: false } });
    await balances.confirmed([balances.line(material, ream, quantity)]);
    const round = await opened([category]);
    return { material, round, item: (await itemsOf(round)).items[0].id as string };
  };

  // The history of the Item: each Count Revision's number, quantity and whether it is voided, as the page lists them.
  const historyOf = async (round: string, item: string) =>
    (await itemOf(round, item)).count_revisions.map(({ revision_number, quantity, correction }: any) => [revision_number, quantity, correction !== null]);

  beforeAll(async () => {
    api = await startApiHarness();
    officer = await api.actor('officer_recount', 'SUPPLY_OFFICER');
    reader = await api.actor('readonly_recount', 'READ_ONLY');
    staff = await api.actor('staff_recount', 'VERIFICATION_STAFF');
    ream = await unitNamed('รีม นับซ้ำ');
  }, 120_000);

  beforeEach(removeRounds);

  afterAll(async () => {
    await api?.close();
  });

  it('makes a new current count after one and after two, with no reason, each keeping its own Counted At and Expected Quantity, and lists every one newest first', async () => {
    const { material, round, item } = await inRound('10');
    const first = await counted(round, item, { quantity: '9', unit_id: ream, note: 'ชั้นล่าง' }, { actor: staff });
    expect(first).toMatchObject({ revision_number: 1, expected_quantity: '10', count_difference: '-1' });
    await adjusted([[material, 'DECREASE', '4', ream]]);

    const second = await counted(round, item, { quantity: '6', unit_id: ream, expected_count_id: first.id });
    expect(second).toMatchObject({ revision_number: 2, quantity: '6', expected_quantity: '6', count_difference: '0', note: null, recorded_by: officer.id });
    expect(second.counted_at > first.counted_at).toBe(true);
    // Counted earlier than both, and still the current one, being the one recorded last.
    const joining = minuteOf((await itemOf(round, item)).joined_at);
    const third = await counted(round, item, { quantity: '12', unit_id: ream, counted_at: joining, expected_count_id: second.id });
    expect(third).toMatchObject({ revision_number: 3, expected_quantity: '10', count_difference: '2' });
    expect(third.counted_at < first.counted_at).toBe(true);

    const page = await itemOf(round, item);
    expect(page.current_count).toEqual(third);
    expect(page.count_revisions).toEqual([third, second, first].map((kept) => ({ ...kept, correction: null })));
    expect((await itemsOf(round)).items[0]).toMatchObject({ stock_material_id: material, current_count: third });
    expect(await roundOf(round)).toMatchObject({ counted_count: 1, not_counted_count: 0, difference_count: 1 });
  });

  it('refuses a count that saw another current count, or none, with the current one, and one that saw a count since voided, writing nothing', async () => {
    const { round, item } = await inRound();
    const refusedWith = async (expected: string | null | undefined, current: unknown) => {
      const res = await count(round, item, { quantity: '5', unit_id: ream, expected_count_id: expected }, { actor: staff });
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json()).toEqual({
        statusCode: 409,
        code: 'STOCKTAKE_COUNT_CHANGED',
        error: 'STOCKTAKE_COUNT_CHANGED',
        message: 'The current count of the Stocktake Item changed since it was read',
        current_count: current,
      });
    };
    await refusedWith(crypto.randomUUID(), null);
    const first = await counted(round, item, { quantity: '9', unit_id: ream });
    const second = await counted(round, item, { quantity: '8', unit_id: ream, expected_count_id: first.id.toUpperCase() });

    await refusedWith(first.id, second);
    await refusedWith(null, second);
    await refusedWith(undefined, second);
    expect(await historyOf(round, item)).toEqual([[2, '8', false], [1, '9', false]]);

    await voided(round, item, second.id);
    await refusedWith(second.id, first);
    await voided(round, item, first.id);
    await refusedWith(first.id, null);
    expect(await historyOf(round, item)).toEqual([[2, '8', true], [1, '9', true]]);
  });

  it('numbers a count after the highest one, voided ones included, and is the current one', async () => {
    const { round, item } = await inRound();
    const first = await counted(round, item, { quantity: '9', unit_id: ream });
    const second = await counted(round, item, { quantity: '8', unit_id: ream, expected_count_id: first.id });
    await voided(round, item, second.id);

    const third = await counted(round, item, { quantity: '7', unit_id: ream, expected_count_id: first.id });
    expect(third).toMatchObject({ revision_number: 3 });
    expect((await itemOf(round, item)).current_count).toEqual(third);
    expect(await historyOf(round, item)).toEqual([[3, '7', false], [2, '8', true], [1, '9', false]]);
  });

  it('answers a repeated Recount with the first, and refuses its token with another count seen, writing nothing (F1)', async () => {
    const { round, item } = await inRound();
    const first = await counted(round, item, { quantity: '9', unit_id: ream });
    const token = crypto.randomUUID();
    const recount = { quantity: '8', unit_id: ream, expected_count_id: first.id };
    const second = await counted(round, item, recount, { token });
    expect(await counted(round, item, recount, { token })).toEqual(second);

    const res = await count(round, item, { ...recount, expected_count_id: second.id }, { token });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'RETRY_TOKEN_PAYLOAD_MISMATCH', message: 'Retry token reused with different payload is rejected without writes' });
    expect(await historyOf(round, item)).toEqual([[2, '8', false], [1, '9', false]]);
  });

  it('refuses a count seen that is not a UUID', async () => {
    const { round, item } = await inRound();
    const res = await count(round, item, { quantity: '1', unit_id: ream, expected_count_id: 'abc' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: 'expected_count_id must be a valid UUID' });
    expect(await historyOf(round, item)).toEqual([]);
  });
});
