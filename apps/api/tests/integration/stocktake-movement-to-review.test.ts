import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { withCapabilityAnswer } from './support/capability-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialIssueHelpers } from './support/material-issue-helpers.ts';
import { materialReceiptHelpers } from './support/material-receipt-helpers.ts';
import { materialRequestHelpers } from './support/material-request-helpers.ts';
import { openingBalanceHelpers } from './support/opening-balance-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';
import { stockAdjustmentHelpers } from './support/stock-adjustment-helpers.ts';
import { stocktakeHelpers } from './support/stocktake-helpers.ts';

// F014-T5 (#397): the Movements to Review (รายการเคลื่อนไหวที่ต้องตรวจสอบ) of a current count, through the composed application
// with real PostgreSQL (Seam A; #392 Q10, Q24; start decision 8187620255). The overlapping write is in
// stocktake-count-order.test.ts.
describe('Movements to Review of a count (Seam A - F014-T5)', () => {
  let api: ApiHarness;
  let officer: Actor;
  let reader: Actor;
  let requester: Actor;
  let ream: string;
  let box: string;
  const today = bangkokDate(new Date());

  const { created, unitNamed, materialCategoryNamed } = materialHelpers(() => ({ api, officer, reader }));
  const balances = openingBalanceHelpers(() => ({ api, officer, reader }));
  const receipts = materialReceiptHelpers(() => ({ api, officer, reader }));
  const { adjusted, voided: voidedAdjustment } = stockAdjustmentHelpers(() => ({ api, officer, adjustmentDate: today }));
  const { requestableIn, add } = requestableMaterialHelpers(() => ({ api, officer, reader }));
  const requests = materialRequestHelpers(() => ({ api, requester, officer, reader, requestUnit: ream }));
  const { issued } = materialIssueHelpers(() => ({ api, officer, issueDate: today }));
  const { opened, addedLate, counted, voided, roundOf, roundsOf, itemsOf, itemOf, minuteOf, removeRounds } = stocktakeHelpers(() => ({ api, officer, reader }));

  beforeAll(async () => {
    api = await startApiHarness();
    requester = await api.actor('requester_to_review', 'REQUESTER');
    officer = await api.actor('officer_to_review', 'SUPPLY_OFFICER');
    reader = await api.actor('readonly_to_review', 'READ_ONLY');
    [ream, box] = [await unitNamed('รีม ตรวจสอบ'), await unitNamed('กล่อง ตรวจสอบ')];
  }, 120_000);

  beforeEach(removeRounds);

  afterAll(async () => {
    await api?.close();
  });

  // A Stock Material with 40 รีม, กล่อง at 12 รีม, in the Material Category `category`.
  const inStock = async (category: string, name?: string) => {
    const id = await created({
      ...(name && { name }),
      material_category_id: category,
      base_unit: { unit_id: ream, whole_number_only: false },
      alternate_units: [{ unit_id: box, conversion_factor: '12', whole_number_only: false }],
    });
    await balances.confirmed([balances.line(id, ream, '40')]);
    return id;
  };

  // One in stock, alone in an open Round: its id, the Round's and its Item's.
  const inRound = async () => {
    const category = await materialCategoryNamed();
    const material = await inStock(category);
    const round = await opened([category]);
    return { material, round, item: (await itemsOf(round)).items[0].id as string };
  };
  const reviewOf = async (round: string, item: string, actor?: Actor) => (await itemOf(round, item, actor)).movements_to_review;

  it('lists what was recorded after the count and dated on its day or before it, a Reversal of what the count took in among them, by date with their sum, and leaves the count as it was', async () => {
    const { material, round, item } = await inRound();
    const taken = await adjusted([[material, 'DECREASE', '3', ream]], { date: '2026-12-01' });
    const count = await counted(round, item, { quantity: '35', unit_id: ream });
    expect(count).toMatchObject({ expected_quantity: '37', count_difference: '-2' });
    expect(await reviewOf(round, item)).toEqual({ items: [], base_quantity: '0' });

    const onTheDay = await adjusted([[material, 'DECREASE', '5', ream]]);
    await voidedAdjustment(taken.stock_adjustment_id);
    const receipt = await receipts.received([receipts.line(material, box, '1')], { received_date: '2026-11-01' });

    const recorded = { id: expect.any(String), base_unit: { unit_id: ream, name: 'รีม ตรวจสอบ' }, recorded_by: officer.id, recorded_by_username: 'officer_to_review', recorded_at: expect.any(String) };
    const inReams = { original_unit: { unit_id: ream, name: 'รีม ตรวจสอบ' }, conversion_factor: '1' };
    const review = await reviewOf(round, item);
    expect(review).toEqual({
      items: [
        {
          ...recorded,
          kind: 'MATERIAL_RECEIPT',
          effective_date: '2026-11-01',
          original_quantity: '1',
          original_unit: { unit_id: box, name: 'กล่อง ตรวจสอบ' },
          conversion_factor: '12',
          base_quantity: '12',
          source: { kind: 'MATERIAL_RECEIPT', id: receipt.id, number: receipt.number },
          timing: 'BACKDATED',
        },
        {
          ...recorded,
          ...inReams,
          kind: 'REVERSAL',
          effective_date: '2026-12-01',
          original_quantity: '3',
          base_quantity: '3',
          source: { kind: 'STOCK_ADJUSTMENT', id: taken.stock_adjustment_id, number: taken.adjustment_number },
          timing: 'BACKDATED',
        },
        {
          ...recorded,
          ...inReams,
          kind: 'STOCK_ADJUSTMENT',
          effective_date: today,
          original_quantity: '5',
          base_quantity: '-5',
          source: { kind: 'STOCK_ADJUSTMENT', id: onTheDay.stock_adjustment_id, number: onTheDay.adjustment_number },
          timing: 'SAME_DAY',
        },
      ],
      base_quantity: '10',
    });
    for (const movement of review.items) {
      expect(new Date(movement.recorded_at).getTime()).toBeGreaterThan(new Date(count.counted_at).getTime());
    }
    expect((await itemOf(round, item)).current_count).toEqual(count);
  });

  it('takes the day of the count from midnight to midnight in Bangkok, and leaves out what is dated after it', async () => {
    const category = await materialCategoryNamed();
    const items = { 'ก ต้นวัน': '00:00', 'ข ท้ายวัน': '23:59' };
    const materials: string[] = [];
    for (const name of Object.keys(items)) {
      materials.push(await created({ name, material_category_id: category, base_unit: { unit_id: ream, whole_number_only: false } }));
    }
    const round = await opened([category]);
    const daysAgo = (days: number) => bangkokDate(new Date(Date.now() - days * 86_400_000));
    // No count is earlier than its Item joined, and no API joins one in the past.
    await api.pool.query(`UPDATE stocktake_items SET joined_at = joined_at - interval '9 days' WHERE stocktake_round_id = $1`, [round]);
    for (const [index, material] of materials.entries()) {
      // Of each date a quantity of its own.
      for (const [days, quantity] of [[4, '1'], [5, '2'], [6, '4']] as const) {
        await adjusted([[material, 'INCREASE', `${quantity}${index}`, ream]], { date: daysAgo(days) });
      }
    }

    for (const [index, item] of (await itemsOf(round)).items.entries()) {
      const time = Object.values(items)[index];
      const kept = await counted(round, item.id, { quantity: '0', unit_id: ream, counted_at: `${daysAgo(5)}T${time}` });
      expect(kept).toMatchObject({ counted_at: new Date(`${daysAgo(5)}T${time}:00+07:00`).toISOString(), expected_quantity: '0' });
      const { items: movements, base_quantity: sum } = await reviewOf(round, item.id);
      expect(movements.map((movement: any) => [movement.effective_date, movement.base_quantity, movement.timing])).toEqual([
        [daysAgo(6), `4${index}`, 'BACKDATED'],
        [daysAgo(5), `2${index}`, 'SAME_DAY'],
      ]);
      expect(sum).toBe(['60', '62'][index]);
    }
  });

  it('shows what was recorded between an entered Counted At and the saving of the count', async () => {
    const { material, round, item } = await inRound();
    await adjusted([[material, 'DECREASE', '3', ream]]);
    const { joined_at: joinedAt } = await itemOf(round, item);

    const kept = await counted(round, item, { quantity: '40', unit_id: ream, counted_at: minuteOf(joinedAt) });

    expect(kept).toMatchObject({ counted_at: joinedAt, expected_quantity: '40', count_difference: '0' });
    expect(await reviewOf(round, item)).toMatchObject({ items: [{ kind: 'STOCK_ADJUSTMENT', base_quantity: '-3' }], base_quantity: '-3' });
  });

  it('puts those of one Effective Date in the order they were recorded, a Reversal before the new Stock Movement of its correction (R4)', async () => {
    const { material, round, item } = await inRound();
    const { id } = await receipts.received([receipts.line(material, ream, '2')], { received_date: today });
    await counted(round, item, { quantity: '42', unit_id: ream });
    await adjusted([[material, 'DECREASE', '1', ream]]);
    const correction = receipts.correctionAsRead(await receipts.receiptOf(id));
    expect((await receipts.correct(id, { ...correction, lines: [{ ...correction.lines[0], quantity: '3' }] })).statusCode).toBe(200);
    await adjusted([[material, 'DECREASE', '4', ream]]);

    expect((await reviewOf(round, item)).items.map((movement: any) => [movement.kind, movement.base_quantity])).toEqual([
      ['STOCK_ADJUSTMENT', '-1'],
      ['REVERSAL', '-2'],
      ['MATERIAL_RECEIPT', '3'],
      ['STOCK_ADJUSTMENT', '-4'],
    ]);
  });

  it('goes on showing a Stock Movement and its Reversal when both came after the count, with a sum of 0 (R2)', async () => {
    const { material, round, item } = await inRound();
    await counted(round, item, { quantity: '40', unit_id: ream });
    const { stock_adjustment_id: id } = await adjusted([[material, 'DECREASE', '3', ream]]);
    await voidedAdjustment(id);

    const review = await reviewOf(round, item);
    expect(review.items.map((movement: any) => [movement.kind, movement.base_quantity])).toEqual([['STOCK_ADJUSTMENT', '-3'], ['REVERSAL', '3']]);
    expect(review.base_quantity).toBe('0');
    expect((await itemsOf(round)).items[0].has_movement_to_review).toBe(true);
  });

  it('ends with a Recount, comes back when a Count Correction makes the earlier count current again, and is none once the Item is Not Counted', async () => {
    const { material, round, item } = await inRound();
    const first = await counted(round, item, { quantity: '38', unit_id: ream });
    await adjusted([[material, 'DECREASE', '3', ream]]);
    const marked = async () => (await itemsOf(round)).items[0].has_movement_to_review;
    const before = await reviewOf(round, item);
    expect(before.items).toHaveLength(1);
    expect(await marked()).toBe(true);

    const second = await counted(round, item, { quantity: '35', unit_id: ream, expected_count_id: first.id });
    expect(second).toMatchObject({ expected_quantity: '37', count_difference: '-2' });
    expect(await reviewOf(round, item)).toEqual({ items: [], base_quantity: '0' });
    expect(await marked()).toBe(false);

    await voided(round, item, second.id);
    expect(await reviewOf(round, item)).toEqual(before);
    expect(await marked()).toBe(true);

    await voided(round, item, first.id);
    expect(await reviewOf(round, item)).toEqual({ items: [], base_quantity: '0' });
    expect(await marked()).toBe(false);
    expect((await roundOf(round)).movement_to_review_count).toBe(0);
  });

  it('marks each Item that has one, filters the Items and the Count Sheet by it beside the other filters, and counts the Items, not the Stock Movements, on the Round page and in the list (R6, R7)', async () => {
    const [paper, ink, left] = [await materialCategoryNamed(), await materialCategoryNamed(), await materialCategoryNamed()];
    const materials: Record<string, string> = {};
    for (const [name, category] of [
      ['ก ตรงมี', paper],
      ['ข ขาดมี', paper],
      ['ค ขาดไม่มี', paper],
      ['ง ตรงมี', ink],
      ['จ ยังไม่นับ', ink],
      ['ฉ เพิ่มมี', left],
      ['ช เพิ่มไม่มี', left],
    ] as const) {
      materials[name] = await inStock(category, name);
    }
    const round = await opened([paper, ink]);
    await addedLate(round, materials['ฉ เพิ่มมี']);
    await addedLate(round, materials['ช เพิ่มไม่มี']);
    const listed = async (query: Record<string, string> = {}) => (await itemsOf(round, { limit: '100', ...query })).items;
    const namesOf = async (query: Record<string, string>) => (await listed(query)).map((item: any) => item.name).sort();
    const ids = Object.fromEntries((await listed()).map((item: any) => [item.name, item.id]));
    for (const [name, quantity] of [['ก ตรงมี', '40'], ['ข ขาดมี', '39'], ['ค ขาดไม่มี', '38'], ['ง ตรงมี', '40'], ['ฉ เพิ่มมี', '40'], ['ช เพิ่มไม่มี', '40']]) {
      await counted(round, ids[name], { quantity, unit_id: ream });
    }
    expect(await roundOf(round)).toMatchObject({ counted_count: 6, difference_count: 2, movement_to_review_count: 0 });
    // Four Items with one, the first with two, and one Not Counted, which has none.
    for (const name of ['ก ตรงมี', 'ก ตรงมี', 'ข ขาดมี', 'ง ตรงมี', 'จ ยังไม่นับ', 'ฉ เพิ่มมี']) {
      await adjusted([[materials[name], 'DECREASE', '1', ream]]);
    }

    const figures = { item_count: 7, counted_count: 6, not_counted_count: 1, difference_count: 2, movement_to_review_count: 4 };
    expect(await roundOf(round)).toMatchObject(figures);
    expect((await roundsOf()).items[0]).toMatchObject({ id: round, ...figures });
    expect(Object.fromEntries((await listed()).map((item: any) => [item.name, item.has_movement_to_review]))).toEqual({
      'ก ตรงมี': true,
      'ข ขาดมี': true,
      'ค ขาดไม่มี': false,
      'ง ตรงมี': true,
      'จ ยังไม่นับ': false,
      'ฉ เพิ่มมี': true,
      'ช เพิ่มไม่มี': false,
    });

    // Each other filter alone gives one Item more, which has none.
    const toReview = { movement_to_review: 'true' };
    const allToReview = ['ก ตรงมี', 'ข ขาดมี', 'ง ตรงมี', 'ฉ เพิ่มมี'];
    expect(await namesOf(toReview)).toEqual(allToReview);
    expect(await itemsOf(round, { ...toReview, limit: '1' })).toMatchObject({ total_count: 4, has_more: true });
    expect(await namesOf({ ...toReview, material_category_id: paper })).toEqual(['ก ตรงมี', 'ข ขาดมี']);
    expect(await namesOf({ ...toReview, count_result: 'match' })).toEqual(['ก ตรงมี', 'ง ตรงมี', 'ฉ เพิ่มมี']);
    expect(await namesOf({ ...toReview, search: 'ข' })).toEqual(['ข ขาดมี']);
    expect(await namesOf({ ...toReview, late_addition: 'true' })).toEqual(['ฉ เพิ่มมี']);
    const sheet = await api.get(reader, `/stocktake-rounds/${round}/count-sheet?movement_to_review=true`);
    expect(sheet.statusCode, sheet.body).toBe(200);
    expect(sheet.json().items.map((item: any) => item.name).sort()).toEqual(allToReview);

    const refused = await api.get(reader, `/stocktake-rounds/${round}/items?movement_to_review=false`);
    expect(refused.statusCode).toBe(400);
    expect(refused.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringContaining('Invalid query: movement_to_review: ') });
    // An Item Not Counted has none, so what is next takes no such filter (R8).
    const next = await api.get(reader, `/stocktake-rounds/${round}/items/${ids['ก ตรงมี']}/next-not-counted?movement_to_review=true`);
    expect(next.statusCode).toBe(400);
    expect(next.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringContaining('Unrecognized key: "movement_to_review"') });

    // The state of the Round plays no part (R3). Until T7 (#399) no API closes one.
    await api.pool.query(`UPDATE stocktake_rounds SET state = 'CLOSED' WHERE id = $1`, [round]);
    expect(await roundOf(round)).toMatchObject({ state: 'CLOSED', ...figures });
    expect(await namesOf(toReview)).toEqual(allToReview);
    expect((await reviewOf(round, ids['ก ตรงมี'])).items).toHaveLength(2);
  });

  it("gives the id of a Material Issue only to a holder of material-request:view, any other source's to every reader, shows them to the four roles that read stock records and to no other, and fails closed (R5)", async () => {
    const { material, round, item } = await inRound();
    await counted(round, item, { quantity: '40', unit_id: ream });
    const requestable = await requestableIn(ream);
    expect((await add(requestable, material)).statusCode).toBe(200);
    const { material_request_id: request } = await requests.created([requests.item(requestable, '5')]);
    const { requested_items: [{ id: requestedItem }] } = await requests.requestOf(request);
    expect((await requests.allow(request, requestedItem, [[material, '5']])).statusCode).toBe(200);
    const issue = await issued(request, [[requestedItem, material, '5']]);
    const receipt = await receipts.received([receipts.line(material, ream, '2')], { received_date: '2026-11-01' });

    const sourcesOf = async (actor: Actor) => (await reviewOf(round, item, actor)).items.map((movement: any) => movement.source);
    const receiptSource = { kind: 'MATERIAL_RECEIPT', id: receipt.id, number: receipt.number };
    const linked = [receiptSource, { kind: 'MATERIAL_ISSUE', id: issue.material_issue_id, number: issue.issue_number }];
    const unlinked = [receiptSource, { kind: 'MATERIAL_ISSUE', id: null, number: issue.issue_number }];
    const admin = await api.actor('admin_to_review', 'ADMINISTRATOR');
    const staff = await api.actor('staff_to_review', 'VERIFICATION_STAFF');
    expect(await sourcesOf(officer)).toEqual(linked);
    expect(await sourcesOf(admin)).toEqual(linked);
    expect(await sourcesOf(reader)).toEqual(unlinked);
    expect(await sourcesOf(staff)).toEqual(unlinked);
    // The Supply Officer holds every other capability the gate could ask for instead.
    expect(await withCapabilityAnswer(api.app, 'material-request:view', async () => false, () => sourcesOf(officer))).toEqual(unlinked);
    const path = `/stocktake-rounds/${round}/items/${item}`;
    const failed = await withCapabilityAnswer(api.app, 'material-request:view', async () => { throw new Error('lookup failed'); }, () => api.get(officer, path));
    expect(failed.statusCode).toBe(500);
    expect(failed.json().error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected internal server error occurred.' });

    for (const role of ['ASSET_CUSTODIAN', 'SYSTEM_MAINTAINER', 'REQUESTER'] as const) {
      const other = await api.actor(`${role.toLowerCase()}_not_reading`, role);
      for (const url of [path, `/stocktake-rounds/${round}/items?movement_to_review=true`]) {
        const res = await api.get(other, url);
        expect(res.statusCode).toBe(403);
        expect(res.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
      }
    }
  });
});
