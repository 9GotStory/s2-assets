import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { lockHelpers } from './support/lock-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { expectNotOpen, expectStale, stocktakeHelpers } from './support/stocktake-helpers.ts';

// F014-T7 (#399): the order of a close and a Reopen of a Stocktake Round against each write that changes a fact they read
// under their locks, and of each write that reads the state they change (#392 P4; lock plan L1 to L15 of start decision
// 8207816437, and L16 to L19 from its review). A row lock is granted to its waiters in turn.
describe('Order of a close and a Reopen (Seam A - F014-T7)', () => {
  let api: ApiHarness;
  let officer: Actor;
  let reader: Actor;
  let ream: string;
  let box: string;

  const { created, unitNamed, materialCategoryNamed } = materialHelpers(() => ({ api, officer, reader }));
  const { openRound, opened, roundOf, itemsOf, itemOf, count, counted, correctCount, editRound, voidRound, closeRound, closed, reopenRound, addLate, removeRounds } = stocktakeHelpers(() => ({ api, officer, reader }));
  const { whileHolding, whileWriting, untilWaiting } = lockHelpers(() => ({ api }));

  beforeAll(async () => {
    api = await startApiHarness();
    officer = await api.actor('officer_close_order', 'SUPPLY_OFFICER');
    reader = await api.actor('readonly_close_order', 'READ_ONLY');
    [ream, box] = [await unitNamed('รีม ลำดับปิด'), await unitNamed('กล่อง ลำดับปิด')];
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

  // A Material Category that holds one Stock Material.
  const categoryOfOne = async () => {
    const category = await materialCategoryNamed();
    await material({ material_category_id: category });
    return category;
  };

  // An open Round that holds one Stock Material: its id and its Item's.
  const inRound = async (name = 'รอบ ลำดับปิด') => {
    const round = await opened([await categoryOfOne()], { name });
    return { round, item: (await itemsOf(round)).items[0].id as string };
  };

  type Answer = Awaited<ReturnType<typeof count>>;
  const closing = (round: string, version = 1) => () => closeRound(round, { expected_version: version });
  const reopening = (round: string, reason = 'นับผิด') => () => reopenRound(round, { expected_version: 2, reason });

  // Queues `earlier`, a write that locks the Round `round` FOR UPDATE, and then `later` on it: their answers. A count, a
  // Count Correction and a Late Addition lock it FOR SHARE.
  const inTurn = (round: string, earlier: () => Promise<Answer>, later: () => Promise<Answer>, { shares = false } = {}) =>
    whileHolding(
      'stocktake_rounds',
      round,
      () => [earlier(), untilWaiting('stocktake_rounds').then(later)],
      () => (shares ? untilWaiting('stocktake_rounds', 1, 'FOR SHARE') : untilWaiting('stocktake_rounds', 2))
    );

  // Waits until one write waits on a lock in its statement that starts with `statement`.
  const untilWaitingIn = (statement: string) =>
    expect
      .poll(async () => (await api.pool.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE $1`, [`${statement}%`])).rows[0].n, { timeout: 10_000, interval: 50 })
      .toBe(1);

  const expectSaved = (res: Answer, status = 201) => expect(res.statusCode, res.body).toBe(status);
  const expectNotClosed = (res: Answer, state: 'OPEN' | 'VOIDED') => {
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ code: 'STOCKTAKE_ROUND_NOT_CLOSED', message: `The Stocktake Round is not closed: ${state}`, state });
  };
  const expectAnotherOpen = (res: Answer, name: string) => {
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ code: 'ANOTHER_STOCKTAKE_ROUND_OPEN', message: `Another Stocktake Round is open: ${name}`, open_round: { name } });
  };
  const closingFiguresOf = async (round: string) => {
    const { state, history } = await roundOf(round);
    return { state, figures: history.at(-1).figures };
  };

  describe('A close behind a write to what it holds, which its figures take in', () => {
    it('counts the Item of a count (L1)', async () => {
      const { round, item } = await inRound();

      // The count stops at its reference to กล่อง, past its locks and reads.
      const [kept, res] = await whileHolding(
        'units',
        box,
        () => [count(round, item, { quantity: '1', unit_id: box }), untilWaitingIn('INSERT INTO stocktake_count_revisions').then(closing(round))],
        () => untilWaiting('stocktake_rounds')
      );

      expectSaved(kept);
      expectSaved(res);
      expect(await closingFiguresOf(round)).toMatchObject({ state: 'CLOSED', figures: { item_count: 1, counted_count: 1, not_counted_count: 0, difference_count: 1, awaiting_adjustment_count: 1 } });
    });

    it('leaves the Item of a Count Correction Not Counted (L2)', async () => {
      const { round, item } = await inRound();
      const only = await counted(round, item, { quantity: '1', unit_id: ream });

      // The Count Correction stops at its reference to the count, past its locks.
      const [corrected, res] = await whileWriting(
        { sql: 'SELECT 1 FROM stocktake_count_revisions WHERE id = $1 FOR UPDATE', params: [only.id] },
        () => [correctCount(round, item, only.id), untilWaitingIn('INSERT INTO stocktake_count_corrections').then(closing(round))],
        () => untilWaiting('stocktake_rounds')
      );

      expectSaved(corrected);
      expectSaved(res);
      expect(await closingFiguresOf(round)).toMatchObject({ state: 'CLOSED', figures: { counted_count: 0, not_counted_count: 1, difference_count: 0, awaiting_adjustment_count: 0 } });
    });

    it('takes in the Item of a Late Addition (L3)', async () => {
      const { round } = await inRound();
      const found = await material();

      // The Late Addition stops at its Stock Material, past its lock of the Round.
      const [added, res] = await whileHolding(
        'stock_materials',
        found,
        () => [addLate(round, found), untilWaiting('stock_materials', 1, 'FOR SHARE').then(closing(round))],
        () => untilWaiting('stocktake_rounds')
      );

      expectSaved(added);
      expectSaved(res);
      expect(await closingFiguresOf(round)).toMatchObject({ state: 'CLOSED', figures: { item_count: 2, not_counted_count: 2 } });
    });
  });

  describe('A write behind a close, refused with the state it left', () => {
    it('refuses a count (L4)', async () => {
      const { round, item } = await inRound();

      const [done, res] = await inTurn(round, closing(round), () => count(round, item, { quantity: '1', unit_id: ream }), { shares: true });

      expectSaved(done);
      expectNotOpen(res, 'CLOSED');
      expect((await itemOf(round, item)).current_count).toBeNull();
      expect(await closingFiguresOf(round)).toMatchObject({ state: 'CLOSED', figures: { counted_count: 0, not_counted_count: 1 } });
    });

    it('refuses a Count Correction (L5)', async () => {
      const { round, item } = await inRound();
      const only = await counted(round, item, { quantity: '1', unit_id: ream });

      const [done, res] = await inTurn(round, closing(round), () => correctCount(round, item, only.id), { shares: true });

      expectSaved(done);
      expectNotOpen(res, 'CLOSED');
      expect((await itemOf(round, item)).current_count).toEqual(only);
    });

    it('refuses a Late Addition (L6)', async () => {
      const { round } = await inRound();
      const found = await material();

      const [done, res] = await inTurn(round, closing(round), () => addLate(round, found), { shares: true });

      expectSaved(done);
      expectNotOpen(res, 'CLOSED');
      expect((await itemsOf(round)).total_count).toBe(1);
    });

    it.each([
      ['an edit', (round: string) => editRound(round, { expected_version: 1, name: 'ชื่อใหม่' })],
      ['a void', (round: string) => voidRound(round, { expected_version: 1, reason: 'เปิดผิด' })],
      ['another close', (round: string) => closeRound(round, { expected_version: 1 })],
    ])('refuses %s (L7)', async (_label, write) => {
      const { round } = await inRound();

      const [done, res] = await inTurn(round, closing(round), () => write(round));

      expectSaved(done);
      expectNotOpen(res, 'CLOSED');
      expect(await roundOf(round)).toMatchObject({ name: 'รอบ ลำดับปิด', state: 'CLOSED', version: 2, history: [{ kind: 'OPENED' }, { kind: 'CLOSED' }] });
    });
  });

  it('refuses a close behind an edit of the version it saw, with the version it left (L8)', async () => {
    const { round } = await inRound();

    const [edited, res] = await inTurn(round, () => editRound(round, { expected_version: 1, name: 'ชื่อใหม่' }), closing(round));

    expectSaved(edited, 200);
    expectStale(res, 2, 1);
    expect((await roundOf(round)).state).toBe('OPEN');
  });

  it('refuses a close behind a void, with the state it left (L9)', async () => {
    const { round } = await inRound();

    const [gone, res] = await inTurn(round, () => voidRound(round, { expected_version: 1, reason: 'เปิดผิด' }), closing(round));

    expectSaved(gone);
    expectNotOpen(res, 'VOIDED');
    expect((await roundOf(round)).state).toBe('VOIDED');
  });

  it('refuses a Reopen behind another, with the state it left (L10)', async () => {
    const { round } = await inRound();
    await closed(round);

    const [first, second] = await inTurn(round, reopening(round, 'คนแรก'), reopening(round, 'คนที่สอง'));

    expectSaved(first);
    expectNotClosed(second, 'OPEN');
    expect((await roundOf(round)).history).toMatchObject([{ kind: 'OPENED' }, { kind: 'CLOSED' }, { kind: 'REOPENED', reason: 'คนแรก' }]);
  });

  it('reopens behind the close whose version it expects (L11)', async () => {
    const { round } = await inRound();

    const [done, back] = await inTurn(round, closing(round), reopening(round));

    expectSaved(done);
    expectSaved(back);
    expect(await roundOf(round)).toMatchObject({ state: 'OPEN', version: 3 });
  });

  it('counts behind a Reopen (L12)', async () => {
    const { round, item } = await inRound();
    await closed(round);

    const [back, res] = await inTurn(round, reopening(round), () => count(round, item, { quantity: '1', unit_id: ream }), { shares: true });

    expectSaved(back);
    expectSaved(res);
    expect((await itemOf(round, item)).current_count).toEqual(res.json());
  });

  it('takes a Count Correction behind a Reopen (L16)', async () => {
    const { round, item } = await inRound();
    const only = await counted(round, item, { quantity: '1', unit_id: ream });
    await closed(round);

    const [back, res] = await inTurn(round, reopening(round), () => correctCount(round, item, only.id), { shares: true });

    expectSaved(back);
    expectSaved(res);
    expect((await itemOf(round, item)).current_count).toBeNull();
  });

  it('takes a Late Addition behind a Reopen (L17)', async () => {
    const { round } = await inRound();
    const found = await material();
    await closed(round);

    const [back, res] = await inTurn(round, reopening(round), () => addLate(round, found), { shares: true });

    expectSaved(back);
    expectSaved(res);
    expect((await itemsOf(round)).total_count).toBe(2);
  });

  it('refuses a Reopen behind a void, with the state it left (L18)', async () => {
    const { round } = await inRound();

    const [gone, res] = await inTurn(round, () => voidRound(round, { expected_version: 1, reason: 'เปิดผิด' }), reopening(round));

    expectSaved(gone);
    expectNotClosed(res, 'VOIDED');
  });

  // SQL makes the earlier write of each, so that the test holds it before its commit: the later waits for it at the one open
  // Round there may be.
  describe('One open Round, between a Reopen and another Round', () => {
    it('refuses a Reopen behind an opening, naming the Round opened (L13)', async () => {
      const { round } = await inRound();
      await closed(round);

      const [res] = await whileWriting(
        { sql: `INSERT INTO stocktake_rounds (name, fiscal_year, start_date, opened_by) VALUES ('รอบ เปิดก่อน', 2570, '2026-12-01', $1)`, params: [officer.id] },
        () => [reopening(round)()],
        () => untilWaitingIn('UPDATE stocktake_rounds')
      );

      expectAnotherOpen(res, 'รอบ เปิดก่อน');
      expect(await roundOf(round)).toMatchObject({ state: 'CLOSED', version: 2 });
    });

    it('refuses an opening behind a Reopen, naming the Round reopened (L14)', async () => {
      const { round } = await inRound('รอบ เปิดอีกครั้ง');
      await closed(round);
      const category = await categoryOfOne();

      const [res] = await whileWriting(
        { sql: `UPDATE stocktake_rounds SET state = 'OPEN', version = version + 1 WHERE id = $1`, params: [round] },
        () => [openRound({ name: 'รอบถัดไป', fiscal_year: 2570, material_category_ids: [category] })],
        () => untilWaitingIn('INSERT INTO stocktake_rounds')
      );

      expectAnotherOpen(res, 'รอบ เปิดอีกครั้ง');
    });

    it('reopens behind the close of the Round that was open (L15)', async () => {
      const { round } = await inRound();
      await closed(round);
      const { round: other } = await inRound('รอบ ที่เปิดอยู่');

      const [res] = await whileWriting(
        { sql: `UPDATE stocktake_rounds SET state = 'CLOSED', version = version + 1 WHERE id = $1`, params: [other] },
        () => [reopening(round)()],
        () => untilWaitingIn('UPDATE stocktake_rounds')
      );

      expectSaved(res);
      expect([(await roundOf(round)).state, (await roundOf(other)).state]).toEqual(['OPEN', 'CLOSED']);
    });

    it('opens a Round behind the close of the one that was open (L19)', async () => {
      const { round } = await inRound();
      const category = await categoryOfOne();

      const [res] = await whileWriting(
        { sql: `UPDATE stocktake_rounds SET state = 'CLOSED', version = version + 1 WHERE id = $1`, params: [round] },
        () => [openRound({ name: 'รอบถัดไป', fiscal_year: 2570, material_category_ids: [category] })],
        () => untilWaitingIn('INSERT INTO stocktake_rounds')
      );

      expectSaved(res);
      expect([(await roundOf(res.json().stocktake_round_id)).state, (await roundOf(round)).state]).toEqual(['OPEN', 'CLOSED']);
    });
  });
});
