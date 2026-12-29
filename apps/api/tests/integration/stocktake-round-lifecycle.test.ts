import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { withCapabilityAnswer } from './support/capability-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { stocktakeHelpers } from './support/stocktake-helpers.ts';

// F014-T4 (#396): editing and voiding a Stocktake Round, through the composed application with real PostgreSQL (Seam A;
// #392 Q2, Q15, P4, P6; start decision 8178847719).
describe('Editing and voiding a Stocktake Round (Seam A - F014-T4)', () => {
  let api: ApiHarness;
  let officer: Actor;
  let reader: Actor;
  let ream: string;
  let category: string;

  const { created, unitNamed, materialCategoryNamed } = materialHelpers(() => ({ api, officer, reader }));
  const { opened, roundOf, roundsOf, itemsOf, itemOf, count: sendCount, counted, correctCount, voided, editRound, voidRound, removeRounds } = stocktakeHelpers(() => ({ api, officer, reader }));

  beforeAll(async () => {
    api = await startApiHarness();
    officer = await api.actor('officer_round_lifecycle', 'SUPPLY_OFFICER');
    reader = await api.actor('readonly_round_lifecycle', 'READ_ONLY');
    ream = await unitNamed('รีม');
    category = await materialCategoryNamed();
    await created({ material_category_id: category, base_unit: { unit_id: ream, whole_number_only: false } });
  }, 120_000);

  beforeEach(removeRounds);

  afterAll(async () => {
    await api?.close();
  });

  // An open Round of the one Stock Material, as each test starts from it.
  const NAME = 'ตรวจนับกลางปี';
  const open = () => opened([category], { name: NAME, fiscal_year: 2569, notes: 'กรรมการสามคน' });

  type Answer = Awaited<ReturnType<typeof editRound>>;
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

  describe('Edit (Q2, R1)', () => {
    it('changes the name, the label and the notes of an open Round, and keeps each before and after in its history with who and when', async () => {
      const id = await open();

      const res = await editRound(id, { expected_version: 1, name: ' ตรวจนับปลายปี ', fiscal_year: 2570, notes: 'กรรมการห้าคน' });

      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({ stocktake_round_id: id, version: 2 });
      const round = await roundOf(id);
      expect(round).toMatchObject({ name: 'ตรวจนับปลายปี', fiscal_year: 2570, notes: 'กรรมการห้าคน', state: 'OPEN', version: 2 });
      expect(round.history).toEqual([
        { id: expect.any(String), kind: 'OPENED', reason: null, changes: [], recorded_by: officer.id, recorded_by_username: 'officer_round_lifecycle', recorded_at: expect.any(String) },
        {
          id: expect.any(String),
          kind: 'EDITED',
          reason: null,
          changes: [
            { field: 'name', before: NAME, after: 'ตรวจนับปลายปี' },
            { field: 'fiscal_year', before: 2569, after: 2570 },
            { field: 'notes', before: 'กรรมการสามคน', after: 'กรรมการห้าคน' },
          ],
          recorded_by: officer.id,
          recorded_by_username: 'officer_round_lifecycle',
          recorded_at: expect.any(String),
        },
      ]);
    });

    it('leaves a field it is not sent as it is, lists only what changed, and takes blank notes as none', async () => {
      const id = await open();

      expect((await editRound(id, { expected_version: 1, fiscal_year: 2570 })).statusCode).toBe(200);
      expect(await roundOf(id)).toMatchObject({ name: NAME, fiscal_year: 2570, notes: 'กรรมการสามคน' });
      expect((await editRound(id, { expected_version: 2, name: NAME, notes: ' ' })).statusCode).toBe(200);

      const round = await roundOf(id);
      expect(round).toMatchObject({ name: NAME, fiscal_year: 2570, notes: null });
      expect(round.history.map((event: any) => event.changes)).toEqual([[], [{ field: 'fiscal_year', before: 2569, after: 2570 }], [{ field: 'notes', before: 'กรรมการสามคน', after: null }]]);
    });

    it('refuses an edit that changes nothing, whether it sends the same values or none', async () => {
      const id = await open();
      const nothing = { code: 'VALIDATION_FAILED', message: 'This edit changes nothing', problems: [{ field: null, code: 'CHANGES_NOTHING', message: 'This edit changes nothing' }] };

      const same = await editRound(id, { expected_version: 1, name: ` ${NAME} `, fiscal_year: 2569, notes: 'กรรมการสามคน' });
      expect(same.statusCode).toBe(400);
      expect(same.json()).toMatchObject(nothing);
      const none = await editRound(id, { expected_version: 1 });
      expect(none.statusCode).toBe(400);
      expect(none.json()).toMatchObject(nothing);
      expect(await roundOf(id)).toMatchObject({ version: 1, history: [{ kind: 'OPENED' }] });
    });

    it('refuses a name or notes blank, too long or with control characters, each with its one problem', async () => {
      const id = await open();

      for (const [change, problem] of [
        [{ name: ' ' }, { field: 'name', code: 'REQUIRED', message: 'name is required' }],
        [{ name: 'ก'.repeat(201) }, { field: 'name', code: 'TOO_LONG', max_length: 200, message: 'name must be at most 200 characters' }],
        [{ name: 'สอง\nบรรทัด' }, { field: 'name', code: 'CONTROL_CHARACTERS', message: 'name must not contain control characters' }],
        [{ notes: 'ก'.repeat(2001) }, { field: 'notes', code: 'TOO_LONG', max_length: 2000, message: 'notes must be at most 2000 characters' }],
        [{ notes: 'ก\u0000' }, { field: 'notes', code: 'CONTROL_CHARACTERS', message: 'notes must not contain control characters' }],
      ] as const) {
        const res = await editRound(id, { expected_version: 1, ...change });
        expect(res.statusCode, problem.message).toBe(400);
        expect(res.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: problem.message, problems: [problem] });
      }
      expect(await roundOf(id)).toMatchObject({ name: NAME, notes: 'กรรมการสามคน', version: 1 });
    });

    it('refuses a label that is not a four-digit year, a start date and other Material Categories, and an edit that names no version', async () => {
      const id = await open();

      for (const [payload, message] of [
        [{ expected_version: 1, fiscal_year: 999 }, 'fiscal_year: Too small: expected number to be >=1000'],
        [{ expected_version: 1, fiscal_year: 10000 }, 'fiscal_year: Too big: expected number to be <=9999'],
        [{ expected_version: 1, name: 'ใหม่', start_date: '2026-10-01' }, 'Unrecognized key: "start_date"'],
        [{ expected_version: 1, name: 'ใหม่', material_category_ids: [] }, 'Unrecognized key: "material_category_ids"'],
        [{ name: 'ใหม่' }, 'expected_version: Invalid input: expected number, received undefined'],
        [{ name: 'ใหม่', expected_version: 0 }, 'expected_version: Too small: expected number to be >=1'],
      ] as const) {
        const res = await editRound(id, payload);
        expect(res.statusCode, message).toBe(400);
        expect(res.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringContaining(message) });
      }
      expect(await roundOf(id)).toMatchObject({ name: NAME, version: 1 });
    });

    it('refuses an edit against a version the Round no longer has, with the one it has', async () => {
      const id = await open();
      expect((await editRound(id, { expected_version: 1, name: 'แก้ก่อน' })).statusCode).toBe(200);

      expectStale(await editRound(id, { expected_version: 1, name: 'แก้ทีหลัง' }), 2, 1);
      expect(await roundOf(id)).toMatchObject({ name: 'แก้ก่อน', version: 2 });
    });
  });

  describe('Void (Q2, R2)', () => {
    it('voids an open Round with no count in effect, which stays shown with its Items and why, and another may be opened', async () => {
      const id = await open();

      const res = await voidRound(id, { expected_version: 1, reason: ' เปิดผิดหมวด ' });

      expect(res.statusCode, res.body).toBe(201);
      expect(res.json()).toEqual({ stocktake_round_id: id, version: 2 });
      const round = await roundOf(id);
      expect(round).toMatchObject({ name: NAME, state: 'VOIDED', version: 2, item_count: 1 });
      expect(round.history[1]).toMatchObject({ kind: 'VOIDED', reason: 'เปิดผิดหมวด', changes: [], recorded_by_username: 'officer_round_lifecycle' });
      const next = await open();
      expect((await roundsOf()).items).toMatchObject([
        { id: next, state: 'OPEN' },
        { id, state: 'VOIDED' },
      ]);
    });

    it('refuses while the Round holds a count in effect, saying how many Items are counted, and voids it once its counts are voided', async () => {
      const three = await materialCategoryNamed();
      for (let made = 0; made < 3; made += 1) {
        await created({ material_category_id: three, base_unit: { unit_id: ream, whole_number_only: false } });
      }
      const id = await opened([three]);
      const [first, second] = (await itemsOf(id)).items;
      const refusedWith = async (countedCount: number) => {
        const refused = await voidRound(id, { expected_version: 1, reason: 'เปิดผิด' });
        expect(refused.statusCode).toBe(409);
        expect(refused.json()).toMatchObject({
          code: 'STOCKTAKE_ROUND_HAS_COUNTS',
          message: `The Stocktake Round holds Items with a count in effect: ${countedCount}`,
          counted_count: countedCount,
        });
        expect(await roundOf(id)).toMatchObject({ state: 'OPEN', version: 1, history: [{ kind: 'OPENED' }] });
      };
      const count = await counted(id, first.id, { quantity: '3', unit_id: ream });
      const other = await counted(id, second.id, { quantity: '1', unit_id: ream });
      const again = await counted(id, second.id, { quantity: '2', unit_id: ream, expected_count_id: other.id });
      await refusedWith(2);

      await voided(id, second.id, again.id);
      await voided(id, second.id, other.id);
      await refusedWith(1);

      await voided(id, first.id, count.id);
      expect((await voidRound(id, { expected_version: 1, reason: 'เปิดผิด' })).statusCode).toBe(201);
      expect((await roundOf(id)).state).toBe('VOIDED');
    });

    it('needs a reason, of at most 2000 characters with line breaks', async () => {
      const id = await open();

      for (const [reason, problem] of [
        [' ', { field: 'reason', code: 'REQUIRED', message: 'reason must not be blank' }],
        ['ก'.repeat(2001), { field: 'reason', code: 'TOO_LONG', max_length: 2000, message: 'reason must be at most 2000 characters' }],
        ['ก\u0000', { field: 'reason', code: 'CONTROL_CHARACTERS', message: 'reason must not contain control characters' }],
      ] as const) {
        const res = await voidRound(id, { expected_version: 1, reason });
        expect(res.statusCode, problem.message).toBe(400);
        expect(res.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: problem.message, problems: [problem] });
      }
      for (const [payload, message] of [
        [{ expected_version: 1 }, 'reason: Invalid input: expected string, received undefined'],
        [{ expected_version: 0, reason: 'เปิดผิด' }, 'expected_version: Too small: expected number to be >=1'],
      ] as const) {
        const res = await voidRound(id, payload);
        expect(res.statusCode, message).toBe(400);
        expect(res.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringContaining(message) });
      }
      expect((await roundOf(id)).state).toBe('OPEN');

      const longest = `บรรทัดหนึ่ง\n${'ก'.repeat(1988)}`;
      expect((await voidRound(id, { expected_version: 1, reason: longest })).statusCode).toBe(201);
      expect((await roundOf(id)).history[1].reason).toBe(longest);
    });

    it('refuses a void against a version the Round no longer has, with the one it has', async () => {
      const id = await open();
      expect((await editRound(id, { expected_version: 1, name: 'แก้ก่อน' })).statusCode).toBe(200);

      expectStale(await voidRound(id, { expected_version: 1, reason: 'เปิดผิด' }), 2, 1);
      expect((await roundOf(id)).state).toBe('OPEN');
    });
  });

  describe('A Round that is not open (R3, P6)', () => {
    it('refuses an edit, a void, a count, a Recount and a Count Correction in a voided Round with its state, whatever version it saw, writing nothing', async () => {
      const id = await open();
      const [item] = (await itemsOf(id)).items;
      const count = await counted(id, item.id, { quantity: '3', unit_id: ream });
      await voided(id, item.id, count.id);
      expect((await voidRound(id, { expected_version: 1, reason: 'เปิดผิด' })).statusCode).toBe(201);
      const before = [await roundOf(id), await itemOf(id, item.id)];

      for (const [label, write] of [
        ['an edit', () => editRound(id, { expected_version: 2, name: 'ใหม่' })],
        ['an edit that saw it open', () => editRound(id, { expected_version: 1, name: 'ใหม่' })],
        ['a void', () => voidRound(id, { expected_version: 2, reason: 'อีกครั้ง' })],
        ['a void that saw it open', () => voidRound(id, { expected_version: 1, reason: 'อีกครั้ง' })],
        ['a count', () => sendCount(id, item.id, { quantity: '1', unit_id: ream })],
        ['a Recount', () => sendCount(id, item.id, { quantity: '1', unit_id: ream, expected_count_id: count.id })],
        ['a Count Correction', () => correctCount(id, item.id, count.id)],
      ] as const) {
        expectNotOpen(await write(), 'VOIDED', label);
      }
      expect([await roundOf(id), await itemOf(id, item.id)]).toEqual(before);
    });

    it('refuses an edit and a void in a Closed Round, with its state', async () => {
      const id = await open();
      // Until T7 (#399) closes a Round, SQL does.
      await api.pool.query(`UPDATE stocktake_rounds SET state = 'CLOSED' WHERE id = $1`, [id]);

      expectNotOpen(await editRound(id, { expected_version: 1, name: 'ใหม่' }), 'CLOSED', 'an edit');
      expectNotOpen(await voidRound(id, { expected_version: 1, reason: 'เปิดผิด' }), 'CLOSED', 'a void');
      expect(await roundOf(id)).toMatchObject({ name: NAME, state: 'CLOSED', version: 1 });
    });

    it('answers 404 for an id with no Round and 400 for one that is not a UUID', async () => {
      const unknown = crypto.randomUUID();
      const edit = { expected_version: 1, name: 'ใหม่' };
      const reason = { expected_version: 1, reason: 'เปิดผิด' };

      for (const write of [() => editRound(unknown, edit), () => voidRound(unknown, reason)]) {
        const res = await write();
        expect(res.statusCode).toBe(404);
        expect(res.json()).toEqual({ statusCode: 404, code: 'NOT_FOUND', error: 'NOT_FOUND', message: 'Stocktake Round not found' });
      }
      for (const write of [() => editRound('not-a-uuid', edit), () => voidRound('not-a-uuid', reason)]) {
        const res = await write();
        expect(res.statusCode).toBe(400);
        expect(res.json()).toMatchObject({ code: 'INVALID_ID', message: 'Stocktake Round ID must be a valid UUID string' });
      }
    });
  });

  describe('The retry token (fingerprint plan F1, F2)', () => {
    it('answers a repeated edit and a repeated void with the first, writing once', async () => {
      const id = await open();
      const token = crypto.randomUUID();
      const first = await editRound(id, { expected_version: 1, name: 'ใหม่' }, { token });
      const again = await editRound(id.toUpperCase(), { expected_version: 1, name: ' ใหม่ ' }, { token });
      expect(first.statusCode, first.body).toBe(200);
      expect(again.statusCode, again.body).toBe(200);
      expect(again.json()).toEqual(first.json());

      const voidToken = crypto.randomUUID();
      const gone = await voidRound(id, { expected_version: 2, reason: 'เปิดผิด' }, { token: voidToken });
      const goneAgain = await voidRound(id.toUpperCase(), { expected_version: 2, reason: ' เปิดผิด ' }, { token: voidToken });
      expect(gone.statusCode, gone.body).toBe(201);
      expect(goneAgain.statusCode, goneAgain.body).toBe(201);
      expect(goneAgain.json()).toEqual(gone.json());
      expect((await roundOf(id)).history.map((event: any) => event.kind)).toEqual(['OPENED', 'EDITED', 'VOIDED']);
    });

    it('refuses the token of an edit with another payload, one field at a time, writing nothing', async () => {
      const earlier = await open();
      expect((await voidRound(earlier, { expected_version: 1, reason: 'เปิดผิด' })).statusCode).toBe(201);
      const id = await open();
      const token = crypto.randomUUID();
      const payload = { expected_version: 1, name: 'ใหม่', fiscal_year: 2570, notes: 'ห้าคน' };
      expect((await editRound(id, payload, { token })).statusCode).toBe(200);

      for (const [label, round, changed] of [
        ['the Round', earlier, payload],
        ['the version', id, { ...payload, expected_version: 2 }],
        ['the name', id, { ...payload, name: 'อื่น' }],
        ['the label', id, { ...payload, fiscal_year: 2571 }],
        ['the notes', id, { ...payload, notes: null }],
      ] as const) {
        expectMismatch(await editRound(round, changed, { token }), label);
      }
      expect(await roundOf(id)).toMatchObject({ version: 2, name: 'ใหม่', fiscal_year: 2570, notes: 'ห้าคน' });
    });

    it('refuses the token of a void with another payload, one field at a time, writing nothing', async () => {
      const id = await open();
      const token = crypto.randomUUID();
      const payload = { expected_version: 1, reason: 'เปิดผิด' };
      expect((await voidRound(id, payload, { token })).statusCode).toBe(201);
      const other = await open();

      for (const [label, round, changed] of [
        ['the Round', other, payload],
        ['the version', id, { ...payload, expected_version: 2 }],
        ['the reason', id, { ...payload, reason: 'เหตุผลอื่น' }],
      ] as const) {
        expectMismatch(await voidRound(round, changed, { token }), label);
      }
      expect((await roundOf(other)).state).toBe('OPEN');
    });

    it('needs a retry token', async () => {
      const id = await open();
      const edited = await api.patch(officer, `/stocktake-rounds/${id}`, { expected_version: 1, name: 'ใหม่' });
      expect(edited.statusCode).toBe(400);
      expect(edited.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringContaining('retry token') });
      const gone = await api.post(officer, `/stocktake-rounds/${id}/void`, { expected_version: 1, reason: 'เปิดผิด' });
      expect(gone.statusCode).toBe(400);
      expect(gone.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringContaining('retry token') });
      expect(await roundOf(id)).toMatchObject({ state: 'OPEN', version: 1 });
    });
  });

  describe('Permission (Q15, R7)', () => {
    // Each write of this ticket's two, with its capability and the roles that hold it.
    const EDIT = { capability: 'stocktake:manage', send: (id: string, actor?: Actor) => editRound(id, { expected_version: 1, name: 'ใหม่' }, { actor }) };
    const VOID = { capability: 'stocktake:correct', send: (id: string, actor?: Actor) => voidRound(id, { expected_version: 1, reason: 'เปิดผิด' }, { actor }) };

    it('edits only for the holder of stocktake:manage and voids only for those of stocktake:correct, refusing the other roles of the seven, anyone without a CSRF token and a failed lookup, writing nothing', async () => {
      const id = await open();
      const [administrator, ...others] = await Promise.all(
        (['ADMINISTRATOR', 'READ_ONLY', 'ASSET_CUSTODIAN', 'VERIFICATION_STAFF', 'SYSTEM_MAINTAINER', 'REQUESTER'] as const).map((role) => api.actor(`round_write_${role.toLowerCase()}`, role))
      );

      for (const [write, refused] of [
        [EDIT, [administrator, ...others]],
        [VOID, others],
      ] as const) {
        for (const actor of refused) {
          const res = await write.send(id, actor);
          expect(res.statusCode).toBe(403);
          expect(res.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
        }
        // The Supply Officer holds the other capability of the two, and is refused all the same.
        const denied = await withCapabilityAnswer(api.app, write.capability, async () => false, () => write.send(id));
        expect(denied.statusCode).toBe(403);
        expect(denied.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
        const failed = await withCapabilityAnswer(api.app, write.capability, async () => { throw new Error('lookup failed'); }, () => write.send(id));
        expect(failed.statusCode).toBe(500);
        expect(failed.json().error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected internal server error occurred.' });
      }
      const headers = { 'content-type': 'application/json', 'x-retry-token': crypto.randomUUID() };
      for (const cookie of [{}, { cookie: officer.cookie }]) {
        for (const request of [
          { method: 'PATCH', url: `/stocktake-rounds/${id}`, payload: { expected_version: 1, name: 'ใหม่' } },
          { method: 'POST', url: `/stocktake-rounds/${id}/void`, payload: { expected_version: 1, reason: 'เปิดผิด' } },
        ] as const) {
          const res = await api.app.inject({ ...request, headers: { ...headers, ...cookie } });
          // Neither carries a CSRF token, and a write meets that check first.
          expect(res.statusCode).toBe(403);
          expect(res.json().error).toMatchObject({ code: 'CSRF_TOKEN_INVALID', message: 'Permission denied' });
        }
      }
      expect(await roundOf(id)).toMatchObject({ name: NAME, state: 'OPEN', version: 1 });

      // The Administrator holds stocktake:correct alone of the two.
      expect((await VOID.send(id, administrator)).statusCode).toBe(201);
    });

    it('says on the page whether the reader may edit it, by stocktake:manage alone, and void it, by stocktake:correct alone, and fails closed when a lookup fails', async () => {
      const id = await open();
      const administrator = await api.actor('round_reads_administrator', 'ADMINISTRATOR');

      expect(await roundOf(id, officer)).toMatchObject({ can_manage: true, can_correct: true });
      expect(await roundOf(id, administrator)).toMatchObject({ can_manage: false, can_correct: true });
      expect(await roundOf(id, reader)).toMatchObject({ can_manage: false, can_correct: false });
      expect(await withCapabilityAnswer(api.app, 'stocktake:manage', async () => false, () => roundOf(id, officer))).toMatchObject({ can_manage: false, can_correct: true });
      expect(await withCapabilityAnswer(api.app, 'stocktake:correct', async () => false, () => roundOf(id, officer))).toMatchObject({ can_manage: true, can_correct: false });
      for (const capability of ['stocktake:manage', 'stocktake:correct']) {
        const failed = await withCapabilityAnswer(api.app, capability, async () => { throw new Error('lookup failed'); }, () => api.get(officer, `/stocktake-rounds/${id}`));
        expect(failed.statusCode).toBe(500);
        expect(failed.json().error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected internal server error occurred.' });
      }
    });
  });
});
