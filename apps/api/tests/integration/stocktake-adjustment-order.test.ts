import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { countedRoundHelpers, type CountedPlace } from './support/counted-round-helpers.ts';
import { lockHelpers } from './support/lock-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { stockAdjustmentHelpers } from './support/stock-adjustment-helpers.ts';
import { stocktakeHelpers } from './support/stocktake-helpers.ts';

// F014-T6 (#398): the order of a Stock Adjustment that cites a count against each write that changes whether it may (#392
// P4; lock plan L1 to L7 of start decision 8201273026), on independent connections. Each write queues on the row lock of the
// Stock Material, which is granted to its waiters in turn.
describe('Order of a Stock Adjustment from a count (Seam A - F014-T6)', () => {
  let api: ApiHarness;
  let officer: Actor;
  let reader: Actor;
  let ream: string;
  let box: string;

  const { unitNamed } = materialHelpers(() => ({ api, officer, reader }));
  const { adjust, adjusted, stockAdjustmentOf, voidAdjustment } = stockAdjustmentHelpers(() => ({ api, officer, adjustmentDate: bangkokDate(new Date()) }));
  const { count, counted, correctCount, itemOf, removeRounds } = stocktakeHelpers(() => ({ api, officer, reader }));
  const { countedRound } = countedRoundHelpers(() => ({ api, officer, reader, ream, box }));
  const { whileHolding, untilWaiting } = lockHelpers(() => ({ api }));

  beforeAll(async () => {
    api = await startApiHarness();
    officer = await api.actor('officer_adjust_order', 'SUPPLY_OFFICER');
    reader = await api.actor('readonly_adjust_order', 'READ_ONLY');
    [ream, box] = [await unitNamed('รีม ลำดับปรับ'), await unitNamed('กล่อง ลำดับปรับ')];
  }, 120_000);

  beforeEach(removeRounds);

  afterAll(async () => {
    await api?.close();
  });

  // One Item of 40 รีม counted at 39, ขาด 1.
  const countedShort = async (): Promise<CountedPlace & { round: string }> => {
    const { round, places } = await countedRound({ 'ก ลำดับ': '39' });
    return { round, ...places['ก ลำดับ'] };
  };

  type Answer = Awaited<ReturnType<typeof adjust>>;
  const cite = ({ material }: CountedPlace, countId: string) => adjust([[material, 'DECREASE', '1', ream, countId]]);

  // Queues `earlier`, which locks the Stock Material as `mode` says, and then `later`: their answers.
  const inTurn = ({ material }: CountedPlace, mode: 'FOR SHARE' | 'FOR UPDATE', earlier: () => Promise<Answer>, later: () => Promise<Answer>, laterMode: 'FOR SHARE' | 'FOR UPDATE' = 'FOR UPDATE') =>
    whileHolding(
      'stock_materials',
      material,
      () => [earlier(), untilWaiting('stock_materials', 1, mode).then(later)],
      () => untilWaiting('stock_materials', mode === laterMode ? 2 : 1, laterMode)
    );

  const expectRefused = (res: Answer, reason: Record<string, unknown>, message: string) => {
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({
      code: 'NOT_ADJUSTABLE',
      message: `The Stock Adjustment cannot be saved: lines[0].count_revision_id ${message}`,
      problems: [{ field: 'lines[0].count_revision_id', ...reason }],
    });
  };
  const inReams = () => ({ unit_id: ream, name: 'รีม ลำดับปรับ' });

  it('refuses a Stock Adjustment behind a Recount of the count it cites, with the new count (L1)', async () => {
    const place = await countedShort();

    const [recounted, res] = await inTurn(
      place,
      'FOR SHARE',
      () => count(place.round, place.item, { quantity: '37', unit_id: ream, expected_count_id: place.count.id }),
      () => cite(place, place.count.id)
    );

    expect(recounted.statusCode, recounted.body).toBe(201);
    expectRefused(res, { code: 'COUNT_NOT_CURRENT', current_count: { count_difference: '-3', base_unit: inReams() } }, 'is a count that a Recount replaced');
    expect((await itemOf(place.round, place.item)).stock_adjustments).toEqual([]);
  });

  it('refuses a Stock Adjustment behind a Count Correction of the count it cites, with the count current again (L2)', async () => {
    const place = await countedShort();
    const second = await counted(place.round, place.item, { quantity: '38', unit_id: ream, expected_count_id: place.count.id });

    const [corrected, res] = await inTurn(place, 'FOR SHARE', () => correctCount(place.round, place.item, second.id), () => cite(place, second.id));

    expect(corrected.statusCode, corrected.body).toBe(201);
    expectRefused(res, { code: 'COUNT_VOIDED', current_count: { count_difference: '-1', base_unit: inReams() } }, 'is a voided count');
  });

  it('takes a Stock Adjustment behind the Count Correction that makes the count it cites current again (L3)', async () => {
    const place = await countedShort();
    const second = await counted(place.round, place.item, { quantity: '38', unit_id: ream, expected_count_id: place.count.id });

    const [corrected, res] = await inTurn(place, 'FOR SHARE', () => correctCount(place.round, place.item, second.id), () => cite(place, place.count.id));

    expect(corrected.statusCode, corrected.body).toBe(201);
    expect(res.statusCode, res.body).toBe(201);
    expect((await itemOf(place.round, place.item)).adjustment_state).toBe('ADJUSTED');
  });

  it('refuses the second of two Stock Adjustments that cite one count, naming the first (L4)', async () => {
    const place = await countedShort();

    const [first, second] = await inTurn(place, 'FOR UPDATE', () => cite(place, place.count.id), () => cite(place, place.count.id));

    expect(first.statusCode, first.body).toBe(201);
    expectRefused(second, { code: 'COUNT_ALREADY_CITED', in_effect_stock_adjustment: first.json() }, `is a count that Stock Adjustment ${first.json().adjustment_number} cites already`);
    expect((await itemOf(place.round, place.item)).stock_adjustments).toHaveLength(1);
  });

  it('takes a Stock Adjustment behind the void of the one that cites its count (L5)', async () => {
    const place = await countedShort();
    const earlier = await adjusted([[place.material, 'DECREASE', '1', ream, place.count.id]]);

    const [voided, res] = await inTurn(place, 'FOR UPDATE', () => voidAdjustment(earlier.stock_adjustment_id, { version: 1 }), () => cite(place, place.count.id));

    expect(voided.statusCode, voided.body).toBe(200);
    expect(res.statusCode, res.body).toBe(201);
    expect((await itemOf(place.round, place.item)).stock_adjustment.stock_adjustment_id).toBe(res.json().stock_adjustment_id);
  });

  it('takes a Recount behind the Stock Adjustment that cites the count it replaces, with its Stock Movement in the Expected Quantity (L6)', async () => {
    const place = await countedShort();

    const [res, recounted] = await inTurn(
      place,
      'FOR UPDATE',
      () => cite(place, place.count.id),
      () => count(place.round, place.item, { quantity: '39', unit_id: ream, expected_count_id: place.count.id }),
      'FOR SHARE'
    );

    expect(res.statusCode, res.body).toBe(201);
    expect(recounted.statusCode, recounted.body).toBe(201);
    expect(recounted.json()).toMatchObject({ expected_quantity: '39', count_difference: '0' });
    expect((await stockAdjustmentOf(res.json().stock_adjustment_id)).lines[0]).toMatchObject({ is_voided: false, cited_count: { state: 'REPLACED' } });
  });

  it('takes a Count Correction behind the Stock Adjustment that cites the count it voids, and leaves that as it is (L7)', async () => {
    const place = await countedShort();

    const [res, corrected] = await inTurn(place, 'FOR UPDATE', () => cite(place, place.count.id), () => correctCount(place.round, place.item, place.count.id), 'FOR SHARE');

    expect(res.statusCode, res.body).toBe(201);
    expect(corrected.statusCode, corrected.body).toBe(201);
    expect(corrected.json()).toEqual({ current_count: null });
    expect((await stockAdjustmentOf(res.json().stock_adjustment_id)).lines[0]).toMatchObject({ is_voided: false, cited_count: { state: 'VOIDED' } });
  });
});
