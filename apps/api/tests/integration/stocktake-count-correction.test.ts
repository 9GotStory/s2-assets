import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { withCapabilityAnswer } from './support/capability-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { openingBalanceHelpers } from './support/opening-balance-helpers.ts';
import { stocktakeHelpers } from './support/stocktake-helpers.ts';

// F014-T3 (#395): a Count Correction (แก้ไขรายการที่บันทึกผิด) voids the current count of a Stocktake Item, through the
// composed application with real PostgreSQL (Seam A; #392 Q11, Q15; start decision 8171586638, R3 to R6, F2).
describe('Voiding a count (Seam A - F014-T3)', () => {
  let api: ApiHarness;
  let officer: Actor;
  let reader: Actor;
  let staff: Actor;
  let administrator: Actor;
  let ream: string;

  const { created, unitNamed, materialCategoryNamed, materialOf } = materialHelpers(() => ({ api, officer, reader }));
  const balances = openingBalanceHelpers(() => ({ api, officer, reader }));
  const { opened, counted, correctCount, voided, itemOf, itemsOf, roundOf, removeRounds } = stocktakeHelpers(() => ({ api, officer, reader }));

  // A Stock Material with 10 รีม, alone in an open Round: its id, the Round's and its Item's.
  const inRound = async () => {
    const category = await materialCategoryNamed();
    const material = await created({ material_category_id: category, base_unit: { unit_id: ream, whole_number_only: false } });
    await balances.confirmed([balances.line(material, ream, '10')]);
    const round = await opened([category]);
    return { material, round, item: (await itemsOf(round)).items[0].id as string };
  };

  // Counts the Item `quantities.length` times, each a Recount of the one before: the counts, oldest first.
  const countedAs = async (round: string, item: string, quantities: string[]) => {
    const counts: any[] = [];
    for (const quantity of quantities) {
      counts.push(await counted(round, item, { quantity, unit_id: ream, expected_count_id: counts.at(-1)?.id }, { actor: staff }));
    }
    return counts;
  };

  const namesOf = async (round: string, result: string) => (await itemsOf(round, { count_result: result })).items.map(({ id }: any) => id);

  beforeAll(async () => {
    api = await startApiHarness();
    officer = await api.actor('officer_count_void', 'SUPPLY_OFFICER');
    reader = await api.actor('readonly_count_void', 'READ_ONLY');
    staff = await api.actor('staff_count_void', 'VERIFICATION_STAFF');
    administrator = await api.actor('admin_count_void', 'ADMINISTRATOR');
    ream = await unitNamed('รีม ยกเลิกนับ');
  }, 120_000);

  beforeEach(removeRounds);

  afterAll(async () => {
    await api?.close();
  });

  it('makes the earlier count current again, keeps the voided one with its reason, who and when, and the filters and figures follow', async () => {
    const { material, round, item } = await inRound();
    const [first, second] = await countedAs(round, item, ['10', '7']);
    expect(await roundOf(round)).toMatchObject({ counted_count: 1, not_counted_count: 0, difference_count: 1 });

    const before = Date.now();
    const res = await correctCount(round, item, second.id, { reason: ' นับผิดชั้น\nของอีกรายการ ', actor: administrator });

    expect(res.statusCode, res.body).toBe(201);
    expect(res.json()).toEqual({ current_count: first });
    const page = await itemOf(round, item);
    expect(page.current_count).toEqual(first);
    expect(page.count_revisions).toEqual([
      { ...second, correction: { reason: 'นับผิดชั้น\nของอีกรายการ', recorded_by: administrator.id, recorded_by_username: 'admin_count_void', recorded_at: expect.any(String) } },
      { ...first, correction: null },
    ]);
    // The database's clock and this one's are the host's, seconds apart at most.
    expect(Math.abs(new Date(page.count_revisions[0].correction.recorded_at).getTime() - before)).toBeLessThan(60_000);
    expect(await roundOf(round)).toMatchObject({ counted_count: 1, not_counted_count: 0, difference_count: 0 });
    expect(await namesOf(round, 'match')).toEqual([item]);
    expect(await namesOf(round, 'short')).toEqual([]);
    expect(await materialOf(material)).toMatchObject({ current_stock: '10' });
  });

  it('leaves the Item Not Counted with no earlier count, and counts it again', async () => {
    const { round, item } = await inRound();
    const [only] = await countedAs(round, item, ['7']);

    expect(await voided(round, item, only.id)).toBeNull();
    expect((await itemOf(round, item)).current_count).toBeNull();
    expect(await roundOf(round)).toMatchObject({ counted_count: 0, not_counted_count: 1, difference_count: 0 });
    expect(await namesOf(round, 'not_counted')).toEqual([item]);
    expect(await namesOf(round, 'short')).toEqual([]);
    const next = await api.get(reader, `/stocktake-rounds/${round}/items/${item}/next-not-counted`);
    expect(next.json().next_item).toMatchObject({ id: item });

    const again = await counted(round, item, { quantity: '10', unit_id: ream });
    expect(again).toMatchObject({ revision_number: 2 });
    expect((await itemOf(round, item)).current_count).toEqual(again);
  });

  it('goes past a count voided earlier to the latest one not voided', async () => {
    const { round, item } = await inRound();
    const [first, second] = await countedAs(round, item, ['10', '7']);
    await voided(round, item, second.id);
    const third = await counted(round, item, { quantity: '6', unit_id: ream, expected_count_id: first.id });

    expect(await voided(round, item, third.id)).toEqual(first);
    const page = await itemOf(round, item);
    expect(page.current_count).toEqual(first);
    expect(page.count_revisions.map(({ revision_number, correction }: any) => [revision_number, correction !== null])).toEqual([[3, true], [2, true], [1, false]]);
  });

  it('refuses any count but the current one with the current one: one replaced, one voided, one of another Item and none at all, writing nothing', async () => {
    const category = await materialCategoryNamed();
    for (const name of ['ก ของรายการนี้', 'ข ของอีกรายการ']) {
      await created({ name, material_category_id: category, base_unit: { unit_id: ream, whole_number_only: false } });
    }
    const round = await opened([category]);
    const [item, otherItem] = (await itemsOf(round)).items.map(({ id }: any) => id);
    const [otherCount] = await countedAs(round, otherItem, ['3']);
    const [first, second, third] = await countedAs(round, item, ['10', '7', '6']);
    await voided(round, item, third.id);
    const before = await itemOf(round, item);
    const refusedWith = async (countId: string, current: unknown) => {
      const res = await correctCount(round, item, countId);
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json()).toEqual({
        statusCode: 409,
        code: 'STOCKTAKE_COUNT_CHANGED',
        error: 'STOCKTAKE_COUNT_CHANGED',
        message: 'The current count of the Stocktake Item changed since it was read',
        current_count: current,
      });
    };

    await refusedWith(first.id, second);
    await refusedWith(third.id, second);
    await refusedWith(otherCount.id, second);
    await refusedWith(crypto.randomUUID(), second);
    expect(await itemOf(round, item)).toEqual(before);
    expect((await itemOf(round, otherItem)).current_count).toEqual(otherCount);

    await voided(round, item, second.id);
    await voided(round, item, first.id);
    await refusedWith(first.id, null);
    expect((await itemOf(round, item)).count_revisions).toHaveLength(3);
  });

  it('voids nothing in a Round that is closed or voided, answering its state, before the count is looked at', async () => {
    const { round, item } = await inRound();
    const [only] = await countedAs(round, item, ['7']);
    // Until T4 (#396) voids a Round and T7 (#399) closes one, SQL does.
    const setState = (state: string) => api.pool.query('UPDATE stocktake_rounds SET state = $2 WHERE id = $1', [round, state]);
    const refused = async (state: string, countId: string) => {
      const res = await correctCount(round, item, countId);
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json()).toEqual({ statusCode: 409, code: 'STOCKTAKE_ROUND_NOT_OPEN', error: 'STOCKTAKE_ROUND_NOT_OPEN', message: `The Stocktake Round is not open: ${state}`, state });
    };
    await setState('CLOSED');
    await refused('CLOSED', only.id);
    await refused('CLOSED', crypto.randomUUID());
    await setState('VOIDED');
    await refused('VOIDED', only.id);
    expect((await itemOf(round, item)).current_count).toEqual(only);
  });

  it('needs a reason of at most 2000 characters with no control character, refused with the field and its bound', async () => {
    const { round, item } = await inRound();
    const [only] = await countedAs(round, item, ['7']);
    const problemOf = async (reason: string) => {
      const res = await correctCount(round, item, only.id, { reason });
      expect(res.statusCode, res.body).toBe(400);
      expect(res.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringContaining('reason') });
      return res.json().problems;
    };
    expect(await problemOf(' \n ')).toEqual([{ field: 'reason', code: 'REQUIRED', message: 'reason must not be blank' }]);
    expect(await problemOf('ก'.repeat(2001))).toEqual([expect.objectContaining({ field: 'reason', code: 'TOO_LONG', max_length: 2000 })]);
    expect(await problemOf('นับ\u0007ผิด')).toEqual([expect.objectContaining({ field: 'reason', code: 'CONTROL_CHARACTERS' })]);
    expect((await itemOf(round, item)).current_count).toEqual(only);

    await voided(round, item, only.id, { reason: 'ก'.repeat(2000) });
    expect((await itemOf(round, item)).count_revisions[0].correction.reason).toBe('ก'.repeat(2000));
  });

  it('answers 404 for an Item of another Round or none, and 400 for an id that is not a UUID, a missing retry token or a field it does not take, writing nothing', async () => {
    const { round, item } = await inRound();
    const [only] = await countedAs(round, item, ['7']);
    for (const [roundId, itemId] of [[crypto.randomUUID(), item], [round, crypto.randomUUID()]]) {
      const res = await correctCount(roundId, itemId, only.id);
      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({ code: 'NOT_FOUND', message: 'Stocktake Item not found' });
    }
    for (const [roundId, itemId] of [['abc', item], [round, 'abc']]) {
      const res = await correctCount(roundId, itemId, only.id);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: 'INVALID_ID', message: 'Stocktake Round ID and Stocktake Item ID must be valid UUID strings' });
    }
    const badCount = await correctCount(round, item, 'abc');
    expect(badCount.statusCode).toBe(400);
    expect(badCount.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: 'count_revision_id must be a valid UUID' });
    const url = `/stocktake-rounds/${round}/items/${item}/count-corrections`;
    const payload = { count_revision_id: only.id, reason: 'นับผิด' };
    const tokenless = await api.post(officer, url, payload);
    expect(tokenless.statusCode).toBe(400);
    expect(tokenless.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringContaining('retry token') });
    const unknown = await api.post(officer, url, { ...payload, quantity: '1' }, { 'x-retry-token': crypto.randomUUID() });
    expect(unknown.statusCode).toBe(400);
    expect(unknown.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringContaining('quantity') });
    expect((await itemOf(round, item)).current_count).toEqual(only);
  });

  it('answers a repeated void with the first and records nothing more, and refuses its token with another payload, one field at a time (F2)', async () => {
    const { round, item } = await inRound();
    const [first, second] = await countedAs(round, item, ['10', '7']);
    const token = crypto.randomUUID();
    expect(await voided(round, item, second.id, { reason: 'นับผิด', token })).toEqual(first);
    const after = await itemOf(round, item);
    expect(await voided(round, item, second.id, { reason: ' นับผิด ', token })).toEqual(first);

    for (const [label, roundId, itemId, countId, reason] of [
      ['the Round', crypto.randomUUID(), item, second.id, 'นับผิด'],
      ['the Item', round, crypto.randomUUID(), second.id, 'นับผิด'],
      ['the count', round, item, first.id, 'นับผิด'],
      ['the reason', round, item, second.id, 'นับผิดชั้น'],
    ]) {
      const res = await correctCount(roundId, itemId, countId, { reason, token });
      expect(res.statusCode, label).toBe(409);
      expect(res.json(), label).toMatchObject({ code: 'RETRY_TOKEN_PAYLOAD_MISMATCH', message: 'Retry token reused with different payload is rejected without writes' });
    }
    expect(await itemOf(round, item)).toEqual(after);
  });

  it('voids only for the holders of stocktake:correct with the CSRF token, refusing the five other roles and anyone without a session, and fails closed when the lookup fails, writing nothing', async () => {
    const { round, item } = await inRound();
    const [first, second] = await countedAs(round, item, ['10', '7']);
    const others = [reader, staff, ...(await Promise.all((['ASSET_CUSTODIAN', 'SYSTEM_MAINTAINER', 'REQUESTER'] as const).map((role) => api.actor(`count_void_${role.toLowerCase()}`, role))))];
    for (const other of others) {
      const res = await correctCount(round, item, second.id, { actor: other });
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
    }
    const headers = { 'content-type': 'application/json', 'x-retry-token': crypto.randomUUID() };
    for (const cookie of [{}, { cookie: officer.cookie }]) {
      const res = await api.app.inject({
        method: 'POST',
        url: `/stocktake-rounds/${round}/items/${item}/count-corrections`,
        headers: { ...headers, ...cookie },
        payload: { count_revision_id: second.id, reason: 'นับผิด' },
      });
      // Neither carries a CSRF token, and a write meets that check first.
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toMatchObject({ code: 'CSRF_TOKEN_INVALID', message: 'Permission denied' });
    }
    const denied = await withCapabilityAnswer(api.app, 'stocktake:correct', async () => false, () => correctCount(round, item, second.id));
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
    const failed = await withCapabilityAnswer(api.app, 'stocktake:correct', async () => { throw new Error('lookup failed'); }, () => correctCount(round, item, second.id));
    expect(failed.statusCode).toBe(500);
    expect(failed.json().error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected internal server error occurred.' });
    expect((await itemOf(round, item)).current_count).toEqual(second);

    // The Administrator voids in the first test; this is the Supply Officer.
    expect(await voided(round, item, second.id)).toEqual(first);
  });

  it('tells the page whether the reader may void a count, by stocktake:correct alone, failing closed when the lookup fails', async () => {
    const { round, item } = await inRound();
    for (const [actor, canCorrect] of [[officer, true], [administrator, true], [staff, false], [reader, false]] as const) {
      expect(await itemOf(round, item, actor)).toMatchObject({ can_correct: canCorrect });
    }
    expect((await withCapabilityAnswer(api.app, 'stocktake:correct', async () => false, () => itemOf(round, item, officer))).can_correct).toBe(false);
    const failed = await withCapabilityAnswer(api.app, 'stocktake:correct', async () => { throw new Error('lookup failed'); }, () => api.get(officer, `/stocktake-rounds/${round}/items/${item}`));
    expect(failed.statusCode).toBe(500);
    expect(failed.json().error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected internal server error occurred.' });
  });
});
