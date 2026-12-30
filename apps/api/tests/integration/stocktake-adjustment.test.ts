import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { withCapabilityAnswer } from './support/capability-helpers.ts';
import { countedRoundHelpers } from './support/counted-round-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { stockAdjustmentHelpers } from './support/stock-adjustment-helpers.ts';
import { stocktakeHelpers } from './support/stocktake-helpers.ts';

// F014-T6 (#398): a Stock Adjustment (ปรับยอดวัสดุ) whose lines cite the counts they follow from, and what it makes of them:
// ปรับยอดแล้ว or ยังไม่ได้ปรับยอด, through the composed application with real PostgreSQL (Seam A; #392 Q9 to Q14; start decision
// 8201273026). Its refused citations are in stocktake-adjustment-citation.test.ts, and the order of its writes in
// stocktake-adjustment-order.test.ts.
describe('Stock Adjustment from a count (Seam A - F014-T6)', () => {
  let api: ApiHarness;
  let officer: Actor;
  let reader: Actor;
  let ream: string;
  let box: string;
  const today = bangkokDate(new Date());

  const { unitNamed, materialCategoryNamed, materialOf } = materialHelpers(() => ({ api, officer, reader }));
  const { adjusted, stockAdjustmentOf, voided: voidedAdjustment } = stockAdjustmentHelpers(() => ({ api, officer, adjustmentDate: today }));
  const { closed, addedLate, counted, voided, roundOf, roundsOf, itemsOf, itemOf, minuteOf, removeRounds } = stocktakeHelpers(() => ({ api, officer, reader }));
  const { inStock, countedRound } = countedRoundHelpers(() => ({ api, officer, reader, ream, box }));

  beforeAll(async () => {
    api = await startApiHarness();
    officer = await api.actor('officer_adjust_count', 'SUPPLY_OFFICER');
    reader = await api.actor('readonly_adjust_count', 'READ_ONLY');
    [ream, box] = [await unitNamed('รีม ปรับยอด'), await unitNamed('กล่อง ปรับยอด')];
  }, 120_000);

  beforeEach(removeRounds);

  afterAll(async () => {
    await api?.close();
  });

  const inReams = () => ({ unit_id: ream, name: 'รีม ปรับยอด' });
  const stockOf = async (material: string) => (await materialOf(material)).current_stock;
  const statesOf = async (round: string, query: Record<string, string> = {}) =>
    (await itemsOf(round, query)).items.map((item: any) => [item.name, item.adjustment_state, item.stock_adjustment?.base_quantity ?? null]);

  it('makes each count that one Stock Adjustment cites ปรับยอดแล้ว with the quantity adjusted, whatever it is, moves Current Stock only then, and takes a line that cites none beside them', async () => {
    const { round, places } = await countedRound({ 'ก ขาดสาม': '37', 'ข เกินสอง': '42', 'ค ตรง': '40', 'ง ขาดหนึ่ง': '39', 'จ ยังไม่นับ': null });
    const [short, over, waiting] = [places['ก ขาดสาม'], places['ข เกินสอง'], places['ง ขาดหนึ่ง']];
    expect(await statesOf(round)).toEqual([
      ['ก ขาดสาม', 'AWAITING', null],
      ['ข เกินสอง', 'AWAITING', null],
      ['ค ตรง', null, null],
      ['ง ขาดหนึ่ง', 'AWAITING', null],
      ['จ ยังไม่นับ', null, null],
    ]);
    expect(await Promise.all([short, over, waiting].map(({ material }) => stockOf(material)))).toEqual(['40', '40', '40']);
    expect(await roundOf(round)).toMatchObject({ difference_count: 3, awaiting_adjustment_count: 3 });

    // The first as counted; the second the other way, in another Unit and of another quantity; the third cites no count.
    const { stock_adjustment_id: id, adjustment_number: number } = await adjusted([
      [short.material, 'DECREASE', '3', ream, short.count.id],
      [over.material, 'DECREASE', '0.5', box, over.count.id],
      [waiting.material, 'INCREASE', '7', ream],
    ]);

    expect(await statesOf(round)).toEqual([
      ['ก ขาดสาม', 'ADJUSTED', '-3'],
      ['ข เกินสอง', 'ADJUSTED', '-6'],
      ['ค ตรง', null, null],
      ['ง ขาดหนึ่ง', 'AWAITING', null],
      ['จ ยังไม่นับ', null, null],
    ]);
    expect(await Promise.all([short, over, waiting].map(({ material }) => stockOf(material)))).toEqual(['37', '34', '47']);
    // The third is counted no more: it still has its difference, and so do the other two.
    expect(await roundOf(round)).toMatchObject({ difference_count: 3, awaiting_adjustment_count: 1 });
    expect((await roundsOf()).items[0]).toMatchObject({ id: round, awaiting_adjustment_count: 1 });

    const item = await itemOf(round, over.item);
    expect(item.current_count).toEqual(over.count);
    expect(item).toMatchObject({
      adjustment_state: 'ADJUSTED',
      stock_adjustment: { stock_adjustment_id: id, adjustment_number: number, base_quantity: '-6', base_unit: inReams() },
    });
    expect(item.stock_adjustments).toEqual([
      { stock_adjustment_id: id, adjustment_number: number, adjustment_date: today, base_quantity: '-6', base_unit: inReams(), is_voided: false, count_state: 'CURRENT' },
    ]);
    expect((await itemOf(round, waiting.item)).stock_adjustments).toEqual([]);

    const page = await stockAdjustmentOf(id, reader);
    expect(page.lines.map((line: any) => line.cited_count)).toEqual([
      { stocktake_round: { id: round, name: 'รอบ ปรับยอด' }, stocktake_item_id: short.item, state: 'CURRENT' },
      { stocktake_round: { id: round, name: 'รอบ ปรับยอด' }, stocktake_item_id: over.item, state: 'CURRENT' },
      null,
    ]);
  });

  it('filters the Items and the Count Sheet by ยังไม่ได้ปรับยอด and ปรับยอดแล้ว, with the other filters', async () => {
    const { round, places } = await countedRound({ 'ก ขาดปรับ': '37', 'ข ขาดรอ': '38', 'ค เกินรอ': '41', 'ง เกินปรับ': '43', 'จ ตรง': '40', 'ฉ ยังไม่นับ': null });
    // Items are listed by the name of their Material Category first: this one's sorts after the Round's.
    const late = await inStock(await materialCategoryNamed('ฮ ตามมา ปรับยอด'), 'ช ตามมารอ');
    await counted(round, await addedLate(round, late), { quantity: '1', unit_id: ream });
    await adjusted([
      [places['ก ขาดปรับ'].material, 'DECREASE', '3', ream, places['ก ขาดปรับ'].count.id],
      [places['ง เกินปรับ'].material, 'INCREASE', '3', ream, places['ง เกินปรับ'].count.id],
    ]);
    const namesOf = async (query: Record<string, string>) => (await itemsOf(round, query)).items.map(({ name }: any) => name);

    expect(await namesOf({ adjustment: 'awaiting' })).toEqual(['ข ขาดรอ', 'ค เกินรอ', 'ช ตามมารอ']);
    expect(await namesOf({ adjustment: 'adjusted' })).toEqual(['ก ขาดปรับ', 'ง เกินปรับ']);
    expect(await namesOf({ adjustment: 'awaiting', count_result: 'short' })).toEqual(['ข ขาดรอ', 'ช ตามมารอ']);
    expect(await namesOf({ adjustment: 'adjusted', count_result: 'over' })).toEqual(['ง เกินปรับ']);
    expect(await namesOf({ adjustment: 'awaiting', late_addition: 'true' })).toEqual(['ช ตามมารอ']);
    expect(await namesOf({ adjustment: 'awaiting', search: 'เกิน' })).toEqual(['ค เกินรอ']);
    const page = await itemsOf(round, { adjustment: 'awaiting', limit: '1', offset: '1' });
    expect(page).toMatchObject({ total_count: 3, has_more: true, items: [{ name: 'ค เกินรอ' }] });

    const sheet = await api.get(reader, `/stocktake-rounds/${round}/count-sheet?adjustment=adjusted`);
    expect(sheet.statusCode, sheet.body).toBe(200);
    expect(sheet.json().items.map(({ name }: any) => name)).toEqual(['ก ขาดปรับ', 'ง เกินปรับ']);

    const other = await api.get(reader, `/stocktake-rounds/${round}/items?adjustment=voided`);
    expect(other.statusCode, other.body).toBe(400);
    expect(other.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringContaining('Invalid query: adjustment: ') });
  });

  it('is ยังไม่ได้ปรับยอด again when the line alone is voided, and when the whole Stock Adjustment is, and its count may be cited again', async () => {
    const { round, places } = await countedRound({ 'ก แรก': '38', 'ข สอง': '39' });
    const [first, second] = [places['ก แรก'], places['ข สอง']];
    const earlier = await adjusted([
      [first.material, 'DECREASE', '2', ream, first.count.id],
      [second.material, 'DECREASE', '1', ream, second.count.id],
    ]);
    const [firstLine] = (await stockAdjustmentOf(earlier.stock_adjustment_id)).lines;

    await voidedAdjustment(earlier.stock_adjustment_id, { lineIds: [firstLine.id] });
    expect(await statesOf(round)).toEqual([
      ['ก แรก', 'AWAITING', null],
      ['ข สอง', 'ADJUSTED', '-1'],
    ]);
    await voidedAdjustment(earlier.stock_adjustment_id);
    expect(await statesOf(round)).toEqual([
      ['ก แรก', 'AWAITING', null],
      ['ข สอง', 'AWAITING', null],
    ]);
    expect(await roundOf(round)).toMatchObject({ awaiting_adjustment_count: 2 });

    const later = await adjusted([[first.material, 'DECREASE', '4', ream, first.count.id]], { date: '2026-12-02' });
    const item = await itemOf(round, first.item);
    expect(item).toMatchObject({ adjustment_state: 'ADJUSTED', stock_adjustment: { stock_adjustment_id: later.stock_adjustment_id, base_quantity: '-4' } });
    // The last recorded first, whatever its date; the voided line keeps the count it cited.
    expect(item.stock_adjustments.map((line: any) => [line.adjustment_number, line.adjustment_date, line.base_quantity, line.is_voided, line.count_state])).toEqual([
      [later.adjustment_number, '2026-12-02', '-4', false, 'CURRENT'],
      [earlier.adjustment_number, today, '-2', true, 'CURRENT'],
    ]);
    const page = await stockAdjustmentOf(earlier.stock_adjustment_id);
    expect(page.lines.map((line: any) => [line.is_voided, line.cited_count.stocktake_item_id])).toEqual([
      [true, first.item],
      [true, second.item],
    ]);
  });

  it('changes nothing of the Stock Adjustment when the count it cites is recounted or voided, and says so on both sides', async () => {
    const { round, places } = await countedRound({ 'ก นับซ้ำ': '37', 'ข ยกเลิก': '38' });
    const [recounted, corrected] = [places['ก นับซ้ำ'], places['ข ยกเลิก']];
    const { stock_adjustment_id: id } = await adjusted([
      [recounted.material, 'DECREASE', '3', ream, recounted.count.id],
      [corrected.material, 'DECREASE', '2', ream, corrected.count.id],
    ]);
    const before = await stockAdjustmentOf(id);
    const statesOnBothSides = async () => ({
      page: (await stockAdjustmentOf(id)).lines.map((line: any) => line.cited_count.state),
      items: [
        ...(await itemOf(round, recounted.item)).stock_adjustments.map((line: any) => line.count_state),
        ...(await itemOf(round, corrected.item)).stock_adjustments.map((line: any) => line.count_state),
      ],
    });

    const again = await counted(round, recounted.item, { quantity: '36', unit_id: ream, expected_count_id: recounted.count.id });
    expect(again.count_difference).toBe('-1');
    await voided(round, corrected.item, corrected.count.id);

    expect(await statesOnBothSides()).toEqual({ page: ['REPLACED', 'VOIDED'], items: ['REPLACED', 'VOIDED'] });
    // A Recount ends ปรับยอดแล้ว, and the new count waits for its own; the other Item is Not Counted.
    expect(await statesOf(round)).toEqual([
      ['ก นับซ้ำ', 'AWAITING', null],
      ['ข ยกเลิก', null, null],
    ]);
    const after = await stockAdjustmentOf(id);
    expect({ ...after, lines: after.lines.map((line: any) => ({ ...line, cited_count: null })) }).toEqual({ ...before, lines: before.lines.map((line: any) => ({ ...line, cited_count: null })) });
    expect([await stockOf(recounted.material), await stockOf(corrected.material)]).toEqual(['37', '38']);

    // The later count voided, the one it cites is current again, and ปรับยอดแล้ว.
    await voided(round, recounted.item, again.id);
    expect(await statesOnBothSides()).toEqual({ page: ['CURRENT', 'VOIDED'], items: ['CURRENT', 'VOIDED'] });
    expect((await statesOf(round))[0]).toEqual(['ก นับซ้ำ', 'ADJUSTED', '-3']);
  });

  it('names the Round on a citing line, and the Base Unit of what was adjusted, as they are called now', async () => {
    const { round, places } = await countedRound({ 'ก เปลี่ยนชื่อ': '37' });
    const { material, item, count } = places['ก เปลี่ยนชื่อ'];
    const { stock_adjustment_id: id } = await adjusted([[material, 'DECREASE', '3', ream, count.id]]);
    await api.pool.query('UPDATE stocktake_rounds SET name = $2 WHERE id = $1', [round, 'รอบ ชื่อใหม่']);
    await api.pool.query('UPDATE units SET name = $2 WHERE id = $1', [ream, 'รีมใหม่ ปรับยอด']);
    try {
      expect((await stockAdjustmentOf(id)).lines[0].cited_count.stocktake_round).toEqual({ id: round, name: 'รอบ ชื่อใหม่' });
      const page = await itemOf(round, item);
      expect(page.stock_adjustment.base_unit.name).toBe('รีมใหม่ ปรับยอด');
      expect(page.stock_adjustments[0].base_unit.name).toBe('รีมใหม่ ปรับยอด');
    } finally {
      await api.pool.query('UPDATE units SET name = $2 WHERE id = $1', [ream, 'รีม ปรับยอด']);
    }
  });

  it('never makes the Stock Movement of a line citing a count a Movement to Review of it, nor its Reversal, and does for another count of the same Item (Q10)', async () => {
    const { round, places } = await countedRound({ 'ก อ้างอิง': '37' });
    const { material, item, count } = places['ก อ้างอิง'];
    const reviewOf = async () => (await itemOf(round, item)).movements_to_review.items.map((movement: any) => [movement.kind, movement.base_quantity]);
    const markOf = async () => (await itemsOf(round)).items[0].has_movement_to_review;

    const { stock_adjustment_id: citing } = await adjusted([[material, 'DECREASE', '3', ream, count.id]]);
    expect([await reviewOf(), await markOf(), (await roundOf(round)).movement_to_review_count]).toEqual([[], false, 0]);
    const plain = await adjusted([[material, 'INCREASE', '5', ream]]);
    expect([await reviewOf(), await markOf()]).toEqual([[['STOCK_ADJUSTMENT', '5']], true]);
    await voidedAdjustment(plain.stock_adjustment_id);
    await voidedAdjustment(citing);
    expect(await reviewOf()).toEqual([
      ['STOCK_ADJUSTMENT', '5'],
      ['REVERSAL', '-5'],
    ]);

    // A Recount said to be made as the Item joined, before all of them: the citing Stock Adjustment is one of its own.
    const { joined_at: joinedAt } = await itemOf(round, item);
    const again = await counted(round, item, { quantity: '36', unit_id: ream, counted_at: minuteOf(joinedAt), expected_count_id: count.id });
    expect(again.expected_quantity).toBe('40');
    expect(await reviewOf()).toEqual([
      ['STOCK_ADJUSTMENT', '-3'],
      ['STOCK_ADJUSTMENT', '5'],
      ['REVERSAL', '-5'],
      ['REVERSAL', '3'],
    ]);
  });

  it('is recorded from the counts of a Closed Round as from those of an open one (R12)', async () => {
    const { round, places } = await countedRound({ 'ก ปิดแล้ว': '38' });
    const { material, item, count } = places['ก ปิดแล้ว'];
    await closed(round);

    expect(await roundOf(round, officer)).toMatchObject({ state: 'CLOSED', can_adjust: true, awaiting_adjustment_count: 1 });
    const chosen = await api.get(officer, `/stocktake-rounds/${round}/counts-to-adjust?item_ids=${item}`);
    expect(chosen.json().items).toMatchObject([{ stocktake_item_id: item, count_revision_id: count.id }]);
    await adjusted([[material, 'DECREASE', '2', ream, count.id]]);
    expect(await statesOf(round)).toEqual([['ก ปิดแล้ว', 'ADJUSTED', '-2']]);
  });

  describe('The chosen counts as the form reads them (R13)', () => {
    const toAdjust = (round: string, items: string[], actor: Actor = officer) => api.get(actor, `/stocktake-rounds/${round}/counts-to-adjust?item_ids=${items.join(',')}`);

    it("gives each Item ยังไม่ได้ปรับยอด its current count, with its day, and its Stock Material as it is now, in the order of the Round's list, and names the others", async () => {
      const { round, places } = await countedRound({ 'ก ขาด': '37', 'ข เกิน': '42.5', 'ค ปรับแล้ว': '39', 'ง ตรง': '40', 'จ ยังไม่นับ': null, 'ฉ ไม่ได้เลือก': '1' });
      const [short, over, done, match, waiting] = Object.values(places);
      await adjusted([[done.material, 'DECREASE', '1', ream, done.count.id]]);
      // Counted on another day than the other, half past midnight in Bangkok; its Stock Material since then 2 more, renamed,
      // Inactive and with one Unit no longer active.
      await api.pool.query(`UPDATE stocktake_count_revisions SET counted_at = '2026-12-05T17:30:00Z' WHERE id = $1`, [over.count.id]);
      await adjusted([[over.material, 'INCREASE', '2', ream]]);
      await api.pool.query('UPDATE stock_materials SET name = $2, is_active = false WHERE id = $1', [over.material, 'ข เกิน ชื่อใหม่']);
      await api.pool.query('UPDATE stock_material_units SET is_active = false WHERE stock_material_id = $1 AND unit_id = $2', [over.material, box]);
      // One left out is named as the Round's list names it, whatever it is called now.
      await api.pool.query('UPDATE stock_materials SET name = $2 WHERE id = $1', [match.material, 'ง ตรง ชื่อใหม่']);

      const res = await toAdjust(round, [waiting.item, over.item, match.item, done.item, short.item]);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({
        stocktake_round: { id: round, name: 'รอบ ปรับยอด' },
        items: [
          {
            stocktake_item_id: short.item,
            count_revision_id: short.count.id,
            count_difference: '-3',
            counted_on: today,
            stock_material: { id: short.material, name: 'ก ขาด', is_active: true },
            current_stock: '40',
            units: [inReams(), { unit_id: box, name: 'กล่อง ปรับยอด' }],
            has_movement_to_review: false,
          },
          {
            stocktake_item_id: over.item,
            count_revision_id: over.count.id,
            count_difference: '2.5',
            counted_on: '2026-12-06',
            stock_material: { id: over.material, name: 'ข เกิน ชื่อใหม่', is_active: false },
            current_stock: '42',
            units: [inReams()],
            // Its 40 were recorded after the day its count now has (#414).
            has_movement_to_review: true,
          },
        ],
        left_out: [
          { stocktake_item_id: done.item, name: 'ค ปรับแล้ว' },
          { stocktake_item_id: match.item, name: 'ง ตรง' },
          { stocktake_item_id: waiting.item, name: 'จ ยังไม่นับ' },
        ],
      });

      // One recorded after a count, of its day, is to review (#414).
      await adjusted([[short.material, 'DECREASE', '1', ream]]);
      expect((await toAdjust(round, [short.item])).json().items).toMatchObject([{ count_revision_id: short.count.id, count_difference: '-3', has_movement_to_review: true }]);

      // A Recount made since the Item was chosen is the count it gives, with nothing left to review.
      const again = await counted(round, short.item, { quantity: '34', unit_id: ream, expected_count_id: short.count.id });
      expect((await toAdjust(round, [short.item])).json().items).toMatchObject([{ count_revision_id: again.id, count_difference: '-5', has_movement_to_review: false }]);
    });

    it('takes at most 200 ids, each of an Item of the Round', async () => {
      const { round, places } = await countedRound({ 'ก รายการ': '39' });
      const { item } = places['ก รายการ'];
      // One named twice is one Item. 200 ids are looked up, and are of no Item here; 201 are not.
      expect((await toAdjust(round, [item, item])).statusCode).toBe(200);
      const distinct = (count: number) => Array.from({ length: count }, () => crypto.randomUUID());
      const atTheCap = await toAdjust(round, distinct(200));
      expect(atTheCap.statusCode, atTheCap.body).toBe(404);
      expect(atTheCap.json()).toMatchObject({ code: 'NOT_FOUND', message: 'Stocktake Item not found' });
      const tooMany = await toAdjust(round, distinct(201));
      expect(tooMany.statusCode, tooMany.body).toBe(400);
      expect(tooMany.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: 'Invalid query: item_ids: must name at most 200 Stocktake Items' });
      const noUuid = await toAdjust(round, [item, 'x']);
      expect(noUuid.statusCode, noUuid.body).toBe(400);
      expect(noUuid.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: 'Invalid query: item_ids: must be valid UUIDs separated by commas' });
      const noRound = await toAdjust('x', [item]);
      expect(noRound.statusCode, noRound.body).toBe(400);
      expect(noRound.json()).toMatchObject({ code: 'INVALID_ID', message: 'Stocktake Round ID must be a valid UUID string' });

      // An id of no Item, beside one it has.
      const notItsOwn = await toAdjust(round, [item, round]);
      expect(notItsOwn.statusCode, notItsOwn.body).toBe(404);
      expect(notItsOwn.json()).toMatchObject({ code: 'NOT_FOUND', message: 'Stocktake Item not found' });
      // The Item under another Round than its own.
      const otherRound = await toAdjust(item, [item]);
      expect(otherRound.statusCode, otherRound.body).toBe(404);
      expect(otherRound.json()).toMatchObject({ code: 'NOT_FOUND', message: 'Stocktake Item not found' });
    });
  });

  it('shows all of it to the four roles that read stock records and to no other, and offers the Stock Adjustment to the holder of material:manage alone, failing closed (Q15)', async () => {
    const { round, places } = await countedRound({ 'ก สิทธิ์': '39' });
    const { item } = places['ก สิทธิ์'];
    const toAdjust = `/stocktake-rounds/${round}/counts-to-adjust?item_ids=${item}`;
    const paths = [toAdjust, `/stocktake-rounds/${round}/items?adjustment=awaiting`, `/stocktake-rounds/${round}/items/${item}`];
    for (const role of ['SUPPLY_OFFICER', 'ADMINISTRATOR', 'READ_ONLY', 'VERIFICATION_STAFF'] as const) {
      const actor = await api.actor(`adjust_read_${role.toLowerCase()}`, role);
      for (const path of paths) {
        expect((await api.get(actor, path)).statusCode, `${role} ${path}`).toBe(200);
      }
      expect((await roundOf(round, actor)).can_adjust, role).toBe(role === 'SUPPLY_OFFICER');
    }
    for (const role of ['ASSET_CUSTODIAN', 'SYSTEM_MAINTAINER', 'REQUESTER'] as const) {
      const actor = await api.actor(`adjust_read_${role.toLowerCase()}`, role);
      for (const path of paths) {
        const res = await api.get(actor, path);
        expect(res.statusCode, `${role} ${path}`).toBe(403);
        expect(res.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
      }
    }
    // The Supply Officer holds every other capability a gate could ask for instead.
    const denied = await withCapabilityAnswer(api.app, 'material:view', async () => false, () => api.get(officer, toAdjust));
    expect(denied.statusCode, denied.body).toBe(403);
    expect(denied.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
    expect((await withCapabilityAnswer(api.app, 'material:manage', async () => false, () => roundOf(round, officer))).can_adjust).toBe(false);
    const failed = await withCapabilityAnswer(api.app, 'material:manage', async () => { throw new Error('lookup failed'); }, () => api.get(officer, `/stocktake-rounds/${round}`));
    expect(failed.statusCode).toBe(500);
    expect(failed.json().error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected internal server error occurred.' });
  });
});
