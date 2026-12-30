import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { withCapabilityAnswer } from './support/capability-helpers.ts';
import { countedRoundHelpers } from './support/counted-round-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { stockAdjustmentHelpers } from './support/stock-adjustment-helpers.ts';
import { stocktakeHelpers } from './support/stocktake-helpers.ts';

// F014-T7 (#399): closing a Stocktake Round and its Reopen, through the composed application with real PostgreSQL (Seam A;
// #392 Q8, Q12, Q14, Q15, P4, P6; start decision 8207816437). The order of these writes is in
// stocktake-round-close-order.test.ts.
describe('Closing and reopening a Stocktake Round (Seam A - F014-T7)', () => {
  let api: ApiHarness;
  let officer: Actor;
  let reader: Actor;
  let ream: string;
  let box: string;
  const today = bangkokDate(new Date());

  const { unitNamed, materialCategoryNamed } = materialHelpers(() => ({ api, officer, reader }));
  const { adjusted } = stockAdjustmentHelpers(() => ({ api, officer, adjustmentDate: today }));
  const {
    opened, roundOf, roundsOf, itemsOf, itemOf, count, counted, correctCount, voided, editRound, voidRound, closeRound, closed, reopenRound, reopened, addLate, addedLate, removeRounds,
  } = stocktakeHelpers(() => ({ api, officer, reader }));
  const { inStock, countedRound } = countedRoundHelpers(() => ({ api, officer, reader, ream, box }));

  beforeAll(async () => {
    api = await startApiHarness();
    officer = await api.actor('officer_round_close', 'SUPPLY_OFFICER');
    reader = await api.actor('readonly_round_close', 'READ_ONLY');
    [ream, box] = [await unitNamed('รีม ปิดรอบ'), await unitNamed('กล่อง ปิดรอบ')];
  }, 120_000);

  beforeEach(removeRounds);

  afterAll(async () => {
    await api?.close();
  });

  // An open Round with something of everything left, each of its figures another number: its Items by name.
  const LEFT = { item_count: 7, counted_count: 5, not_counted_count: 2, difference_count: 4, awaiting_adjustment_count: 3, movement_to_review_count: 1 };
  const withEverythingLeft = async () => {
    const { round, places } = await countedRound({ 'ก ปรับแล้ว': '37', 'ข ขาด': '38', 'ค ขาด': '39', 'ง เกิน': '42', 'จ ตรง': '40', 'ฉ ยังไม่นับ': null, 'ช ยังไม่นับ': null });
    const [done, match] = [places['ก ปรับแล้ว'], places['จ ตรง']];
    // The second line cites no count, so its Stock Movement is one to review.
    await adjusted([
      [done.material, 'DECREASE', '3', ream, done.count.id],
      [match.material, 'INCREASE', '7', ream],
    ]);
    return { round, places };
  };

  type Answer = Awaited<ReturnType<typeof closeRound>>;
  const expectStale = (res: Answer, current: number, expected: number) => {
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({
      code: 'STALE_BEFORE_CONFLICT',
      message: 'The Stocktake Round changed since it was read',
      current_values: { version: current },
      expected_values: { version: expected },
    });
  };
  const expectNotOpen = (res: Answer, state: 'CLOSED' | 'VOIDED', label: string) => {
    expect(res.statusCode, label).toBe(409);
    expect(res.json(), label).toMatchObject({ code: 'STOCKTAKE_ROUND_NOT_OPEN', message: `The Stocktake Round is not open: ${state}`, state });
  };
  const expectMismatch = (res: Answer, label: string) => {
    expect(res.statusCode, label).toBe(409);
    expect(res.json(), label).toMatchObject({ code: 'RETRY_TOKEN_PAYLOAD_MISMATCH', message: 'Retry token reused with different payload is rejected without writes' });
  };

  describe('Close (Q8, R1, R2)', () => {
    it('closes a Round with everything left, asking no reason, keeps its figures of that moment in its history and changes no Item', async () => {
      const { round } = await withEverythingLeft();
      const before = await itemsOf(round);

      const res = await closeRound(round, { expected_version: 1 });

      expect(res.statusCode, res.body).toBe(201);
      expect(res.json()).toEqual({ stocktake_round_id: round, version: 2 });
      const closed = await roundOf(round);
      expect(closed).toMatchObject({ state: 'CLOSED', version: 2, ...LEFT });
      expect(closed.history).toEqual([
        expect.objectContaining({ kind: 'OPENED', figures: null }),
        {
          id: expect.any(String),
          kind: 'CLOSED',
          reason: null,
          changes: [],
          figures: LEFT,
          recorded_by: officer.id,
          recorded_by_username: 'officer_round_close',
          recorded_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/),
        },
      ]);
      expect(await itemsOf(round)).toEqual(before);
    });

    it('closes a Round with nothing left', async () => {
      const { round } = await countedRound({ 'ก ตรง': '40', 'ข ตรง': '40' });

      await closed(round);

      const figures = { item_count: 2, counted_count: 2, not_counted_count: 0, difference_count: 0, awaiting_adjustment_count: 0, movement_to_review_count: 0 };
      expect(await roundOf(round)).toMatchObject({ state: 'CLOSED', history: [{ kind: 'OPENED' }, { kind: 'CLOSED', figures }] });
    });
  });

  describe('Reopen (Q12, R3)', () => {
    it('opens a Closed Round again with a reason, takes every write of an open Round and closes again, with the figures of each closing kept', async () => {
      const { round, places } = await withEverythingLeft();
      const wrong = places['ค ขาด'];
      const match = places['จ ตรง'];
      expect(await closed(round)).toBe(2);

      const res = await reopenRound(round, { expected_version: 2, reason: ' นับผิดตู้\nสองรายการ ' });

      expect(res.statusCode, res.body).toBe(201);
      expect(res.json()).toEqual({ stocktake_round_id: round, version: 3 });
      expect(await roundOf(round)).toMatchObject({ state: 'OPEN', version: 3, ...LEFT });

      await voided(round, wrong.item, wrong.count.id);
      await counted(round, match.item, { quantity: '47', unit_id: ream, expected_count_id: match.count.id });
      await counted(round, places['ฉ ยังไม่นับ'].item, { quantity: '41', unit_id: ream });
      await addedLate(round, await inStock(await materialCategoryNamed(), 'พบภายหลัง'));
      expect((await editRound(round, { expected_version: 3, name: 'รอบ แก้ชื่อแล้ว' })).statusCode).toBe(200);
      expect(await closed(round)).toBe(5);

      const again = await roundOf(round);
      const second = { item_count: 8, counted_count: 5, not_counted_count: 3, difference_count: 4, awaiting_adjustment_count: 3, movement_to_review_count: 0 };
      expect(again).toMatchObject({ name: 'รอบ แก้ชื่อแล้ว', state: 'CLOSED', ...second });
      expect(again.history.map(({ kind, reason, figures }: any) => [kind, reason, figures])).toEqual([
        ['OPENED', null, null],
        ['CLOSED', null, LEFT],
        ['REOPENED', 'นับผิดตู้\nสองรายการ', null],
        ['EDITED', null, null],
        ['CLOSED', null, second],
      ]);
      expect(again.history[2]).toMatchObject({ recorded_by: officer.id, recorded_by_username: 'officer_round_close', recorded_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/) });
    });

    it('needs a reason, of at most 2000 characters with line breaks', async () => {
      const { round } = await countedRound({ 'ก เหตุผล': null });
      await closed(round);

      for (const [reason, problem] of [
        [' ', { field: 'reason', code: 'REQUIRED', message: 'reason must not be blank' }],
        ['ก'.repeat(2001), { field: 'reason', code: 'TOO_LONG', max_length: 2000, message: 'reason must be at most 2000 characters' }],
        ['ก\u0000', { field: 'reason', code: 'CONTROL_CHARACTERS', message: 'reason must not contain control characters' }],
      ] as const) {
        const res = await reopenRound(round, { expected_version: 2, reason });
        expect(res.statusCode, problem.message).toBe(400);
        expect(res.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: problem.message, problems: [problem] });
      }
      const unreasoned = await reopenRound(round, { expected_version: 2 });
      expect(unreasoned.statusCode).toBe(400);
      expect(unreasoned.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringContaining('reason: Invalid input: expected string, received undefined') });
      expect(await roundOf(round)).toMatchObject({ state: 'CLOSED', version: 2 });

      const longest = `บรรทัดหนึ่ง\n${'ก'.repeat(1988)}`;
      expect((await reopenRound(round, { expected_version: 2, reason: longest })).statusCode).toBe(201);
      expect((await roundOf(round)).history[2].reason).toBe(longest);
    });

    it('refuses an open and a voided Round with its state, whatever version it saw, writing nothing', async () => {
      const { round } = await countedRound({ 'ก เปิดอยู่': null });
      const reason = 'ไม่ได้ปิดอยู่';

      for (const [state, versions] of [
        ['OPEN', [1, 9]],
        ['VOIDED', [2, 1]],
      ] as const) {
        const before = await roundOf(round);
        expect(before.state).toBe(state);
        for (const version of versions) {
          const res = await reopenRound(round, { expected_version: version, reason });
          expect(res.statusCode, res.body).toBe(409);
          expect(res.json()).toMatchObject({ code: 'STOCKTAKE_ROUND_NOT_CLOSED', message: `The Stocktake Round is not closed: ${state}`, state });
        }
        expect(await roundOf(round)).toEqual(before);
        if (state === 'OPEN') {
          expect((await voidRound(round, { expected_version: 1, reason: 'เปิดผิด' })).statusCode).toBe(201);
        }
      }
    });

    it('is refused while another Round is open, naming it, and accepted once that one is closed', async () => {
      const { round } = await countedRound({ 'ก รอบแรก': null });
      await closed(round);
      const category = await materialCategoryNamed();
      await inStock(category, 'ข รอบสอง');
      const second = await opened([category], { name: 'รอบ อีกรอบ', fiscal_year: 2570 });

      const refused = await reopenRound(round, { expected_version: 2, reason: 'นับผิด' });

      expect(refused.statusCode, refused.body).toBe(409);
      expect(refused.json()).toMatchObject({
        code: 'ANOTHER_STOCKTAKE_ROUND_OPEN',
        message: 'Another Stocktake Round is open: รอบ อีกรอบ',
        open_round: { id: second, name: 'รอบ อีกรอบ', fiscal_year: 2570, start_date: today },
      });
      expect(await roundOf(round)).toMatchObject({ state: 'CLOSED', version: 2, history: [{ kind: 'OPENED' }, { kind: 'CLOSED' }] });

      await closed(second);
      await reopened(round);
      expect((await roundsOf()).items).toMatchObject([
        { id: second, state: 'CLOSED' },
        { id: round, state: 'OPEN' },
      ]);
    });
  });

  describe('A Closed Round (Q12, Q14, R6, R7)', () => {
    it('refuses a count, a Recount, a Count Correction, a Late Addition, an edit, a void and a close with its state, whatever version they saw, writing nothing', async () => {
      const { round, places } = await countedRound({ 'ก นับแล้ว': '38', 'ข ยังไม่นับ': null });
      const [done, waiting] = [places['ก นับแล้ว'], places['ข ยังไม่นับ']];
      const found = await inStock(await materialCategoryNamed(), 'พบหลังปิด');
      await closed(round);
      const facts = async () => [await roundOf(round), await itemOf(round, done.item), await itemOf(round, waiting.item), await itemsOf(round)];
      const before = await facts();

      for (const [label, write] of [
        ['a count', () => count(round, waiting.item, { quantity: '1', unit_id: ream })],
        ['a Recount', () => count(round, done.item, { quantity: '1', unit_id: ream, expected_count_id: done.count.id })],
        ['a Count Correction', () => correctCount(round, done.item, done.count.id)],
        ['a Late Addition', () => addLate(round, found)],
        ['an edit', () => editRound(round, { expected_version: 2, name: 'ใหม่' })],
        ['an edit that saw it open', () => editRound(round, { expected_version: 1, name: 'ใหม่' })],
        ['a void', () => voidRound(round, { expected_version: 2, reason: 'เปิดผิด' })],
        ['a void that saw it open', () => voidRound(round, { expected_version: 1, reason: 'เปิดผิด' })],
        ['a close', () => closeRound(round, { expected_version: 2 })],
        ['a close that saw it open', () => closeRound(round, { expected_version: 1 })],
      ] as const) {
        expectNotOpen(await write(), 'CLOSED', label);
      }
      expect(await facts()).toEqual(before);
    });

    it('takes a Stock Adjustment from its counts, shows a Movement to Review recorded since, and stays closed with the figures of its closing', async () => {
      const { round, places } = await countedRound({ 'ก ขาด': '38', 'ข เกิน': '41' });
      const [short, over] = [places['ก ขาด'], places['ข เกิน']];
      await closed(round);
      const kept = { item_count: 2, counted_count: 2, not_counted_count: 0, difference_count: 2, awaiting_adjustment_count: 2, movement_to_review_count: 0 };

      await adjusted([[short.material, 'DECREASE', '2', ream, short.count.id]]);
      await adjusted([[over.material, 'INCREASE', '5', ream]]);

      const after = await roundOf(round);
      expect(after).toMatchObject({ state: 'CLOSED', version: 2, ...kept, awaiting_adjustment_count: 1, movement_to_review_count: 1 });
      expect(after.history).toMatchObject([{ kind: 'OPENED' }, { kind: 'CLOSED', figures: kept }]);
      expect((await itemsOf(round)).items).toMatchObject([
        { id: short.item, adjustment_state: 'ADJUSTED', has_movement_to_review: false },
        { id: over.item, adjustment_state: 'AWAITING', has_movement_to_review: true, current_count: { id: over.count.id, expected_quantity: '40' } },
      ]);
    });

    it('lets the next Round be opened', async () => {
      const { round } = await countedRound({ 'ก ปีนี้': '40' });
      await closed(round);

      const next = await countedRound({ 'ก ปีหน้า': null });

      expect((await roundsOf()).items).toMatchObject([
        { id: next.round, state: 'OPEN' },
        { id: round, state: 'CLOSED' },
      ]);
    });
  });

  describe('A close and a Reopen that are refused (R5)', () => {
    it('refuses a close of a voided Round with its state, whatever version it saw', async () => {
      const { round } = await countedRound({ 'ก ยกเลิก': null });
      expect((await voidRound(round, { expected_version: 1, reason: 'เปิดผิด' })).statusCode).toBe(201);

      expectNotOpen(await closeRound(round, { expected_version: 2 }), 'VOIDED', 'of its version');
      expectNotOpen(await closeRound(round, { expected_version: 1 }), 'VOIDED', 'that saw it open');
      expect(await roundOf(round)).toMatchObject({ state: 'VOIDED', version: 2 });
    });

    it('refuses each against a version the Round no longer has, with the one it has, writing nothing', async () => {
      const { round } = await countedRound({ 'ก เก่า': null });
      expect((await editRound(round, { expected_version: 1, name: 'แก้ก่อน' })).statusCode).toBe(200);
      expectStale(await closeRound(round, { expected_version: 1 }), 2, 1);
      expect((await roundOf(round)).state).toBe('OPEN');

      expect(await closed(round)).toBe(3);
      expectStale(await reopenRound(round, { expected_version: 2, reason: 'นับผิด' }), 3, 2);
      expect(await roundOf(round)).toMatchObject({ state: 'CLOSED', version: 3 });
    });

    it('takes no other field and no version below 1', async () => {
      const { round } = await countedRound({ 'ก รูปแบบ': null });

      for (const [write, message] of [
        [() => closeRound(round, {}), 'expected_version: Invalid input: expected number, received undefined'],
        [() => closeRound(round, { expected_version: 0 }), 'expected_version: Too small: expected number to be >=1'],
        [() => closeRound(round, { expected_version: 1, reason: 'ครบแล้ว' }), 'Unrecognized key: "reason"'],
        [() => reopenRound(round, { expected_version: 0, reason: 'นับผิด' }), 'expected_version: Too small: expected number to be >=1'],
        [() => reopenRound(round, { expected_version: 1, reason: 'นับผิด', name: 'ใหม่' }), 'Unrecognized key: "name"'],
      ] as const) {
        const res = await write();
        expect(res.statusCode, message).toBe(400);
        expect(res.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringContaining(message) });
      }
      expect(await roundOf(round)).toMatchObject({ state: 'OPEN', version: 1 });
    });

    it('answers 404 for an id with no Round and 400 for one that is not a UUID', async () => {
      const unknown = crypto.randomUUID();
      const reopening = { expected_version: 1, reason: 'นับผิด' };

      for (const write of [() => closeRound(unknown, { expected_version: 1 }), () => reopenRound(unknown, reopening)]) {
        const res = await write();
        expect(res.statusCode).toBe(404);
        expect(res.json()).toEqual({ statusCode: 404, code: 'NOT_FOUND', error: 'NOT_FOUND', message: 'Stocktake Round not found' });
      }
      for (const write of [() => closeRound('not-a-uuid', { expected_version: 1 }), () => reopenRound('not-a-uuid', reopening)]) {
        const res = await write();
        expect(res.statusCode).toBe(400);
        expect(res.json()).toMatchObject({ code: 'INVALID_ID', message: 'Stocktake Round ID must be a valid UUID string' });
      }
    });
  });

  describe('The retry token', () => {
    it('answers a repeated close and a repeated Reopen with the first, writing once', async () => {
      const { round } = await countedRound({ 'ก ซ้ำ': null });
      const [closeToken, reopenToken] = [crypto.randomUUID(), crypto.randomUUID()];

      const first = await closeRound(round, { expected_version: 1 }, { token: closeToken });
      const again = await closeRound(round.toUpperCase(), { expected_version: 1 }, { token: closeToken });
      expect(first.statusCode, first.body).toBe(201);
      expect(again.statusCode, again.body).toBe(201);
      expect(again.json()).toEqual(first.json());

      const back = await reopenRound(round, { expected_version: 2, reason: 'นับผิด' }, { token: reopenToken });
      const backAgain = await reopenRound(round.toUpperCase(), { expected_version: 2, reason: ' นับผิด ' }, { token: reopenToken });
      expect(back.statusCode, back.body).toBe(201);
      expect(backAgain.statusCode, backAgain.body).toBe(201);
      expect(backAgain.json()).toEqual(back.json());
      expect((await roundOf(round)).history.map((event: any) => event.kind)).toEqual(['OPENED', 'CLOSED', 'REOPENED']);
    });

    it('refuses the token of each with another payload, one field at a time, writing nothing', async () => {
      const { round: earlier } = await countedRound({ 'ก ก่อนหน้า': null });
      await closed(earlier);
      const { round } = await countedRound({ 'ก รอบนี้': null });
      const [closeToken, reopenToken] = [crypto.randomUUID(), crypto.randomUUID()];
      expect((await closeRound(round, { expected_version: 1 }, { token: closeToken })).statusCode).toBe(201);
      expectMismatch(await closeRound(earlier, { expected_version: 1 }, { token: closeToken }), 'the Round of a close');
      expectMismatch(await closeRound(round, { expected_version: 2 }, { token: closeToken }), 'the version of a close');

      const reopening = { expected_version: 2, reason: 'นับผิด' };
      expect((await reopenRound(round, reopening, { token: reopenToken })).statusCode).toBe(201);
      for (const [label, id, changed] of [
        ['the Round of a Reopen', earlier, reopening],
        ['the version of a Reopen', round, { ...reopening, expected_version: 3 }],
        ['the reason of a Reopen', round, { ...reopening, reason: 'เหตุผลอื่น' }],
      ] as const) {
        expectMismatch(await reopenRound(id, changed, { token: reopenToken }), label);
      }
      expect(await roundOf(round)).toMatchObject({ state: 'OPEN', version: 3 });
      expect(await roundOf(earlier)).toMatchObject({ state: 'CLOSED', version: 2 });
    });

    it('is needed by each', async () => {
      const { round } = await countedRound({ 'ก ไม่มีโทเคน': null });
      const unclosed = await api.post(officer, `/stocktake-rounds/${round}/close`, { expected_version: 1 });
      expect(unclosed.statusCode).toBe(400);
      expect(unclosed.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringContaining('retry token') });
      expect((await roundOf(round)).state).toBe('OPEN');

      await closed(round);
      const unopened = await api.post(officer, `/stocktake-rounds/${round}/reopen`, { expected_version: 2, reason: 'นับผิด' });
      expect(unopened.statusCode).toBe(400);
      expect(unopened.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringContaining('retry token') });
      expect(await roundOf(round)).toMatchObject({ state: 'CLOSED', version: 2 });
    });
  });

  describe('Permission (Q15, R1, R3)', () => {
    it('closes only for the holder of stocktake:manage and reopens only for those of stocktake:correct, refusing the other roles of the seven, anyone without a CSRF token and a failed lookup, writing nothing', async () => {
      const { round } = await countedRound({ 'ก สิทธิ์': null });
      const [administrator, ...others] = await Promise.all(
        (['ADMINISTRATOR', 'READ_ONLY', 'ASSET_CUSTODIAN', 'VERIFICATION_STAFF', 'SYSTEM_MAINTAINER', 'REQUESTER'] as const).map((role) => api.actor(`round_close_${role.toLowerCase()}`, role))
      );
      const CLOSE = { path: 'close', capability: 'stocktake:manage', payload: { expected_version: 1 } };
      const REOPEN = { path: 'reopen', capability: 'stocktake:correct', payload: { expected_version: 2, reason: 'นับผิด' } };

      for (const [{ path, capability, payload }, refused, left] of [
        [CLOSE, [administrator, ...others], { state: 'OPEN', version: 1 }],
        [REOPEN, others, { state: 'CLOSED', version: 2 }],
      ] as const) {
        const url = `/stocktake-rounds/${round}/${path}`;
        const send = (actor: Actor = officer) => api.post(actor, url, payload, { 'x-retry-token': crypto.randomUUID() });
        for (const actor of refused) {
          const res = await send(actor);
          expect(res.statusCode).toBe(403);
          expect(res.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
        }
        // The Supply Officer holds the other capability of the two, and is refused all the same.
        const denied = await withCapabilityAnswer(api.app, capability, async () => false, () => send());
        expect(denied.statusCode).toBe(403);
        expect(denied.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
        const failed = await withCapabilityAnswer(api.app, capability, async () => { throw new Error('lookup failed'); }, () => send());
        expect(failed.statusCode).toBe(500);
        expect(failed.json().error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected internal server error occurred.' });
        for (const cookie of [{}, { cookie: officer.cookie }]) {
          const res = await api.app.inject({ method: 'POST', url, payload, headers: { 'content-type': 'application/json', 'x-retry-token': crypto.randomUUID(), ...cookie } });
          // Neither carries a CSRF token, and a write meets that check first.
          expect(res.statusCode).toBe(403);
          expect(res.json().error).toMatchObject({ code: 'CSRF_TOKEN_INVALID', message: 'Permission denied' });
        }
        expect(await roundOf(round)).toMatchObject(left);
        if (path === 'close') {
          await closed(round);
        }
      }

      // The Administrator holds stocktake:correct alone of the two.
      expect((await reopenRound(round, REOPEN.payload, { actor: administrator })).statusCode).toBe(201);
    });
  });
});
