import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { withCapabilityAnswer } from './support/capability-helpers.ts';
import { lockHelpers } from './support/lock-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialIssueHelpers } from './support/material-issue-helpers.ts';
import { materialReceiptHelpers } from './support/material-receipt-helpers.ts';
import { materialRequestHelpers } from './support/material-request-helpers.ts';
import { materialReturnHelpers } from './support/material-return-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';

const DAY = 86_400_000;

// F013-T6 (#338, #332): the Supply Officer voids (ยกเลิกรายการ) a Material Issue, whole or some of its Issue Lines, with a
// reason. Each voided line adds a positive Reversal of its จ่ายวัสดุ Stock Movement; a void is refused while a Material
// Return in effect names a line it voids. The histories of the Material Issue and its Material Request record it
// (MRQ-20, MRQ-40, MADJ-02, Q13, Q14, P5–P7, P9; start decision SQ1–SQ7, comment 7877819835). What a void takes off
// counts nowhere afterwards: material-issue-in-effect.test.ts. The order tests are in material-issue-void-order.test.ts.
describe('Material Issue void (Seam A - F013-T6)', () => {
  let api: ApiHarness;
  let requester: Actor;
  let officer: Actor;
  let readonly: Actor;
  let ream: string;
  // The application's today runs ten days after the real one, so a Material Return may fall between the Issue Date and
  // today.
  const clock = () => new Date(Date.now() + 10 * DAY);
  const today = () => bangkokDate(clock());
  const daysBefore = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) - days * DAY).toISOString().slice(0, 10);
  const issueDay = () => daysBefore(today(), 8);

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const { item, created, requestOf, allow } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
  const { requestableIn, add } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));
  const receipts = materialReceiptHelpers(() => ({ api, officer, reader: readonly }));
  const { issued, materialIssueOf, voidIssue } = materialIssueHelpers(() => ({ api, officer, issueDate: issueDay() }));
  const { givenBack, giveBack, returnContextOf, voidReturn } = materialReturnHelpers(() => ({ api, officer, returnDate: today() }));
  const { whileWriting, untilWaitingOnTable } = lockHelpers(() => ({ api }));

  // A Stock Material added as a Compatible Stock Material of `requestable`, counted in รีม, with `stock` received: its id.
  const stocked = async (requestable: string, stock: string) => {
    const stockMaterial = await materials.created({ base_unit: { unit_id: ream, whole_number_only: false } });
    expect((await add(requestable, stockMaterial)).statusCode).toBe(200);
    await receipts.received([receipts.line(stockMaterial, ream, stock)]);
    return stockMaterial;
  };

  // The Stock Material's page and its Stock Movements, oldest first, as a holder of material:view reads them.
  const stockOf = async (stockMaterial: string) => ({
    material: await materials.materialOf(stockMaterial),
    movements: (await api.get(readonly, `/stock-materials/${stockMaterial}/stock-movements?limit=100`)).json().items,
  });

  // A Material Request of one Requested Item of `requestable` asking for `asked`, ให้จ่าย from `stockMaterial`, and a
  // Material Issue of `handed` of it in รีม: their ids, the Requested Item's and the Issue Line's.
  const issuedFor = async (requestable: string, stockMaterial: string, asked: string, handed: string) => {
    const { material_request_id: id } = await created([item(requestable, asked)]);
    const itemId = (await requestOf(id)).requested_items[0].id as string;
    expect((await allow(id, itemId, [[stockMaterial, asked]])).statusCode).toBe(200);
    const { material_issue_id: issueId, issue_number: issueNumber } = await issued(id, [[itemId, stockMaterial, handed]]);
    const lineId = (await materialIssueOf(issueId)).lines[0].id as string;
    return { id, itemId, issueId, issueNumber, lineId };
  };

  // A Material Issue of two lines of one Requested Item asking for 5 รีม, 2 รีม of the planned Stock Material and 1 รีม
  // of another Compatible one: their ids, the Material Request's and the Requested Item's.
  const twoLines = async () => {
    const requestable = await requestableIn(ream);
    const planned = await stocked(requestable, '10');
    const other = await stocked(requestable, '10');
    const { material_request_id: id } = await created([item(requestable, '5')]);
    const itemId = (await requestOf(id)).requested_items[0].id as string;
    expect((await allow(id, itemId, [[planned, '5']])).statusCode).toBe(200);
    const { material_issue_id: issueId, issue_number: issueNumber } = await issued(id, [[itemId, planned, '2'], [itemId, other, '1']]);
    const lines = (await materialIssueOf(issueId)).lines.map(({ id: found }: any) => found as string) as string[];
    return { id, itemId, issueId, issueNumber, planned, other, lines };
  };

  // What a refused void must leave as it was: the Material Issue's page, its Material Request's page and each Stock
  // Material's stock.
  const snapshotOf = async (issueId: string, requestId: string, stockMaterials: string[]) => ({
    issue: await materialIssueOf(issueId),
    request: await requestOf(requestId, officer),
    stock: await Promise.all(stockMaterials.map(stockOf)),
  });

  const expectRefused = async (res: { statusCode: number; json: () => any }, statusCode: number, body: Record<string, unknown>, issueId: string, requestId: string, stockMaterials: string[], before: unknown) => {
    expect(res.statusCode, JSON.stringify(res.json())).toBe(statusCode);
    expect(res.json()).toMatchObject(body);
    expect(await snapshotOf(issueId, requestId, stockMaterials)).toEqual(before);
  };

  beforeAll(async () => {
    api = await startApiHarness({ clock });
    requester = await api.actor('requester_issue_void', 'REQUESTER');
    officer = await api.actor('officer_issue_void', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_issue_void', 'READ_ONLY');
    ream = await materials.unitNamed('รีม');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  describe('Voiding a whole Material Issue (R2, R3, R5)', () => {
    it('voids every line: a positive Reversal of each line\'s Stock Movement on its Effective Date, ยกเลิกแล้ว with the reason, and VOIDED and MATERIAL_ISSUE_VOIDED in the histories', async () => {
      const first = await requestableIn(ream);
      const second = await requestableIn(ream);
      const paper = await stocked(first, '10');
      const pens = await stocked(second, '10');
      const { material_request_id: id } = await created([item(first, '5'), item(second, '5')]);
      const [firstItem, secondItem] = (await requestOf(id)).requested_items.map(({ id: found }: any) => found as string);
      expect((await allow(id, firstItem, [[paper, '5']])).statusCode).toBe(200);
      expect((await allow(id, secondItem, [[pens, '5']])).statusCode).toBe(200);
      const { material_issue_id: issueId, issue_number: issueNumber } = await issued(id, [[secondItem, pens, '2'], [firstItem, paper, '3']]);
      const before = await materialIssueOf(issueId);
      const request = await requestOf(id, officer);
      expect(before).toMatchObject({ version: 1, is_voided: false, can_void: true, can_return: true });
      expect((await stockOf(paper)).material.current_stock).toBe('7');

      const res = await voidIssue(issueId, { reason: 'ไม่ได้จ่ายจริง', version: 1 });

      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({ material_issue_id: issueId, version: 2 });
      const after = await materialIssueOf(issueId);
      expect(after).toMatchObject({ version: 2, is_voided: true, can_void: false, can_return: false });
      const voided = { reason: 'ไม่ได้จ่ายจริง', voided_by: officer.id, voided_by_username: 'officer_issue_void', voided_at: expect.any(String) };
      expect(after.lines.map(({ is_voided, voided: info }: any) => ({ is_voided, voided: info }))).toEqual([
        { is_voided: true, voided },
        { is_voided: true, voided },
      ]);
      expect(after.history).toEqual([
        { version: 1, kind: 'RECORDED', reason: null, recorded_by: officer.id, recorded_by_username: 'officer_issue_void', recorded_at: expect.any(String) },
        { version: 2, kind: 'VOIDED', reason: 'ไม่ได้จ่ายจริง', recorded_by: officer.id, recorded_by_username: 'officer_issue_void', recorded_at: after.lines[0].voided.voided_at },
      ]);
      // Each line's stock comes back by a Reversal on the Issue Date.
      for (const [stockMaterial, handed] of [
        [paper, '3'],
        [pens, '2'],
      ]) {
        const stock = await stockOf(stockMaterial);
        expect(stock.material.current_stock).toBe('10');
        expect(stock.movements.at(-1)).toMatchObject({
          kind: 'REVERSAL',
          effective_date: issueDay(),
          source: { kind: 'MATERIAL_ISSUE', number: issueNumber },
          original_quantity: handed,
          base_quantity: handed,
          recorded_by: officer.id,
        });
        expect(stock.movements.filter(({ kind }: any) => kind === 'REVERSAL')).toHaveLength(1);
      }
      // The Material Request moves to its next version with one entry naming the Material Issue and its Requested Items in
      // the order of its lines.
      const page = await requestOf(id, officer);
      expect(page.version).toBe(request.version + 1);
      expect(page.history.at(-1)).toEqual({
        version: request.version + 1,
        kind: 'MATERIAL_ISSUE_VOIDED',
        requested_item_ids: [secondItem, firstItem],
        issue_number: issueNumber,
        return_number: null,
        replacement_number: null,
        note: null,
        recorded_by: officer.id,
        recorded_by_username: 'officer_issue_void',
        recorded_at: expect.any(String),
      });
    });

    it('voids the whole Material Issue when line_ids names no line', async () => {
      const { issueId, planned, other } = await twoLines();

      const res = await voidIssue(issueId, { lineIds: [], version: 1 });

      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({ material_issue_id: issueId, version: 2 });
      const after = await materialIssueOf(issueId);
      expect(after).toMatchObject({ is_voided: true });
      expect(after.lines.map(({ is_voided: voided }: any) => voided)).toEqual([true, true]);
      expect([(await stockOf(planned)).material.current_stock, (await stockOf(other)).material.current_stock]).toEqual(['10', '10']);
    });
  });

  describe('Voiding some lines (R2, SQ1, SQ4, R5)', () => {
    it('voids one line with its Reversal, keeps the other in effect, takes "จ่ายต่างจากแผน" off the voided line, and a later void naming every line left voids the whole Material Issue', async () => {
      const { id, itemId, issueId, issueNumber, planned, other, lines } = await twoLines();
      const before = await materialIssueOf(issueId);
      expect(before.lines.map(({ is_off_plan }: any) => is_off_plan)).toEqual([false, true]);
      const request = await requestOf(id, officer);

      const res = await voidIssue(issueId, { lineIds: [lines[1]], reason: 'จ่ายผิดยี่ห้อ', version: 1 });

      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({ material_issue_id: issueId, version: 2 });
      const page = await materialIssueOf(issueId);
      expect(page).toMatchObject({ version: 2, is_voided: false, can_void: true, can_return: true });
      // SQ4: "จ่ายต่างจากแผน" counts lines in effect only.
      expect(page.lines.map(({ is_voided, is_off_plan, voided }: any) => ({ is_voided, is_off_plan, reason: voided?.reason ?? null }))).toEqual([
        { is_voided: false, is_off_plan: false, reason: null },
        { is_voided: true, is_off_plan: false, reason: 'จ่ายผิดยี่ห้อ' },
      ]);
      expect((await stockOf(other)).material.current_stock).toBe('10');
      expect((await stockOf(planned)).material.current_stock).toBe('8');
      expect((await stockOf(planned)).movements.filter(({ kind }: any) => kind === 'REVERSAL')).toHaveLength(0);
      expect((await requestOf(id, officer)).history.at(-1)).toMatchObject({ version: request.version + 1, kind: 'MATERIAL_ISSUE_VOIDED', requested_item_ids: [itemId], issue_number: issueNumber });

      // SQ1: naming every line still in effect voids the Material Issue as a whole.
      const last = await voidIssue(issueId, { lineIds: [lines[0]], reason: 'ไม่ได้จ่ายจริง', version: 2 });

      expect(last.statusCode, last.body).toBe(200);
      expect(last.json()).toEqual({ material_issue_id: issueId, version: 3 });
      const voided = await materialIssueOf(issueId);
      expect(voided).toMatchObject({ version: 3, is_voided: true, can_void: false, can_return: false });
      expect(voided.lines.map(({ voided: info }: any) => info.reason)).toEqual(['ไม่ได้จ่ายจริง', 'จ่ายผิดยี่ห้อ']);
      expect(voided.history.map(({ kind, reason }: any) => [kind, reason])).toEqual([
        ['RECORDED', null],
        ['VOIDED', 'จ่ายผิดยี่ห้อ'],
        ['VOIDED', 'ไม่ได้จ่ายจริง'],
      ]);
      expect((await stockOf(planned)).material.current_stock).toBe('10');
    });

    it('names in the Material Request history only the Requested Items of the lines it voids', async () => {
      const first = await requestableIn(ream);
      const second = await requestableIn(ream);
      const paper = await stocked(first, '10');
      const pens = await stocked(second, '10');
      const { material_request_id: id } = await created([item(first, '5'), item(second, '5')]);
      const [firstItem, secondItem] = (await requestOf(id)).requested_items.map(({ id: found }: any) => found as string);
      expect((await allow(id, firstItem, [[paper, '5']])).statusCode).toBe(200);
      expect((await allow(id, secondItem, [[pens, '5']])).statusCode).toBe(200);
      const { material_issue_id: issueId } = await issued(id, [[firstItem, paper, '3'], [secondItem, pens, '3']]);
      const lines = (await materialIssueOf(issueId)).lines.map(({ id: found }: any) => found as string);

      expect((await voidIssue(issueId, { lineIds: [lines[1]], version: 1 })).statusCode).toBe(200);
      expect((await requestOf(id, officer)).history.at(-1)).toMatchObject({ kind: 'MATERIAL_ISSUE_VOIDED', requested_item_ids: [secondItem] });

      expect((await voidIssue(issueId, { version: 2 })).statusCode).toBe(200);
      expect((await requestOf(id, officer)).history.at(-1)).toMatchObject({ kind: 'MATERIAL_ISSUE_VOIDED', requested_item_ids: [firstItem] });
      expect((await stockOf(paper)).material.current_stock).toBe('10');
      expect((await stockOf(pens)).material.current_stock).toBe('10');
    });
  });

  // R4 (#332 Q14, P6): a Material Return in effect stands on the Issue Lines it names.
  describe('Held by a Material Return (HELD_BY_LATER_RECORD, R4)', () => {
    const heldBy = (...returns: { material_return_id: string; return_number: string }[]) => ({
      code: 'HELD_BY_LATER_RECORD',
      message: `The Material Issue is held by later records: ${returns.map(({ return_number: number }) => `Material Return ${number}`).join(', ')}`,
      held_by: returns.map(({ material_return_id, return_number }) => ({ material_return_id, return_number })),
    });

    it('refuses a void while a Return Line in effect names a line it voids, naming each Material Return, lowest number first, and accepts it once those lines or Material Returns are voided', async () => {
      const { id, issueId, planned, other, lines } = await twoLines();
      // The first Material Return names line 0; the second names line 0 and line 1.
      const first = await givenBack(id, [[lines[0], true, '1', ream]]);
      const second = await givenBack(id, [[lines[0], false, '1', ream], [lines[1], true, '1', ream]]);
      const before = await snapshotOf(issueId, id, [planned, other]);

      for (const [lineIds, holders] of [
        [undefined, [first, second]],
        [[lines[0]], [first, second]],
        [[lines[1]], [second]],
      ] as const) {
        const res = await voidIssue(issueId, { lineIds: lineIds === undefined ? undefined : [...lineIds], version: 1 });
        await expectRefused(res, 409, heldBy(...holders), issueId, id, [planned, other], before);
        expect(res.json().held_by).toHaveLength(holders.length);
      }

      // A Return Line voided alone no longer holds its Issue Line, though its Material Return stays in effect.
      const secondLines = (await requestOf(id, officer)).material_returns[1].lines.map(({ id: found }: any) => found as string);
      expect((await voidReturn(second.material_return_id, { lineIds: [secondLines[0]], version: 1 })).statusCode).toBe(200);
      const held = await voidIssue(issueId, { lineIds: [lines[0]], version: 1 });
      expect(held.json()).toEqual({ statusCode: 409, error: 'HELD_BY_LATER_RECORD', ...heldBy(first) });

      expect((await voidReturn(first.material_return_id, { version: 1 })).statusCode).toBe(200);
      const accepted = await voidIssue(issueId, { lineIds: [lines[0]], version: 1 });
      expect(accepted.statusCode, accepted.body).toBe(200);
      expect(await materialIssueOf(issueId)).toMatchObject({ version: 2, is_voided: false });

      // Line 1 stays held by the second Material Return until it is voided as a whole.
      expect((await voidIssue(issueId, { version: 2 })).json()).toMatchObject(heldBy(second));
      expect((await voidReturn(second.material_return_id, { version: 2 })).statusCode).toBe(200);
      expect((await voidIssue(issueId, { version: 2 })).statusCode).toBe(200);
      expect(await materialIssueOf(issueId)).toMatchObject({ version: 3, is_voided: true });
    });

    it('refuses a void naming a voided line with VOIDED before the hold', async () => {
      const { id, issueId, planned, other, lines } = await twoLines();
      expect((await voidIssue(issueId, { lineIds: [lines[1]], version: 1 })).statusCode).toBe(200);
      await givenBack(id, [[lines[0], true, '1', ream]]);
      const before = await snapshotOf(issueId, id, [planned, other]);

      await expectRefused(
        await voidIssue(issueId, { lineIds: [lines[0], lines[1]], version: 2 }),
        409,
        { code: 'VOIDED', message: 'line_ids[1] is a voided Issue Line: it cannot be voided again' },
        issueId,
        id,
        [planned, other],
        before
      );
    });
  });

  describe('Refusals (R1, R4)', () => {
    it('refuses a stale version with the current one, writing nothing', async () => {
      const { id, issueId, planned, other } = await twoLines();
      const before = await snapshotOf(issueId, id, [planned, other]);

      await expectRefused(
        await voidIssue(issueId, { version: 2 }),
        409,
        { code: 'STALE_BEFORE_CONFLICT', message: 'The Material Issue changed since it was read', current_values: { version: 1 }, expected_values: { version: 2 } },
        issueId,
        id,
        [planned, other],
        before
      );
    });

    it('refuses a void of a voided Material Issue, a whole one or one naming its lines, with VOIDED', async () => {
      const { id, issueId, planned, other, lines } = await twoLines();
      expect((await voidIssue(issueId, { version: 1 })).statusCode).toBe(200);
      const before = await snapshotOf(issueId, id, [planned, other]);

      for (const lineIds of [undefined, [lines[0]]]) {
        await expectRefused(
          await voidIssue(issueId, { lineIds, version: 2 }),
          409,
          { code: 'VOIDED', message: 'The Material Issue is voided: it cannot be voided again', current_values: { version: 2 }, expected_values: { version: 2 } },
          issueId,
          id,
          [planned, other],
          before
        );
      }
    });

    it('refuses a void naming a line already voided with VOIDED, voiding none of the others', async () => {
      const { id, issueId, planned, other, lines } = await twoLines();
      expect((await voidIssue(issueId, { lineIds: [lines[1]], version: 1 })).statusCode).toBe(200);
      const before = await snapshotOf(issueId, id, [planned, other]);

      await expectRefused(
        await voidIssue(issueId, { lineIds: [lines[0], lines[1]], version: 2 }),
        409,
        { code: 'VOIDED', message: 'line_ids[1] is a voided Issue Line: it cannot be voided again', current_values: { version: 2 }, expected_values: { version: 2 } },
        issueId,
        id,
        [planned, other],
        before
      );
    });

    it('answers 404 for no Material Issue and 400 for an id that is not one', async () => {
      const missing = await api.post(officer, `/material-issues/${crypto.randomUUID()}/void`, { expected_version: 1, reason: 'บันทึกผิด' }, { 'x-retry-token': crypto.randomUUID() });
      expect(missing.statusCode).toBe(404);
      expect(missing.json()).toMatchObject({ code: 'NOT_FOUND', message: 'Material Issue not found' });
      const notUuid = await api.post(officer, '/material-issues/not-a-uuid/void', { expected_version: 1, reason: 'บันทึกผิด' }, { 'x-retry-token': crypto.randomUUID() });
      expect(notUuid.statusCode).toBe(400);
      expect(notUuid.json()).toMatchObject({ code: 'INVALID_ID', message: 'Material Issue ID must be a valid UUID string' });
    });

    it('needs a nonblank reason of at most 2000 characters, the version and the retry token, writing nothing', async () => {
      const { id, issueId, planned, other } = await twoLines();
      const before = await snapshotOf(issueId, id, [planned, other]);

      for (const [reason, message] of [
        [' \n ', 'reason must not be blank'],
        ['', 'reason must not be blank'],
        ['ก'.repeat(2001), 'reason must be at most 2000 characters'],
      ] as const) {
        await expectRefused(await voidIssue(issueId, { reason, version: 1 }), 400, { code: 'VALIDATION_FAILED', message }, issueId, id, [planned, other], before);
      }
      const unsent = await api.post(officer, `/material-issues/${issueId}/void`, { expected_version: 1 }, { 'x-retry-token': crypto.randomUUID() });
      await expectRefused(unsent, 400, { code: 'VALIDATION_FAILED', message: expect.stringMatching(/^Invalid request payload: reason: /) }, issueId, id, [planned, other], before);
      const versionless = await api.post(officer, `/material-issues/${issueId}/void`, { reason: 'บันทึกผิด' }, { 'x-retry-token': crypto.randomUUID() });
      await expectRefused(versionless, 400, { code: 'VALIDATION_FAILED', message: expect.stringMatching(/^Invalid request payload: expected_version: /) }, issueId, id, [planned, other], before);
      const untokened = await api.post(officer, `/material-issues/${issueId}/void`, { expected_version: 1, reason: 'บันทึกผิด' });
      await expectRefused(untokened, 400, { code: 'VALIDATION_FAILED', message: expect.stringContaining('retry token') }, issueId, id, [planned, other], before);
    });

    it('refuses line_ids naming a line of another Material Issue, a line twice, an id that is no UUID or more than 200 ids, writing nothing', async () => {
      const { id, issueId, planned, other, lines } = await twoLines();
      const another = await twoLines();
      const before = await snapshotOf(issueId, id, [planned, other]);

      for (const [lineIds, message] of [
        [[lines[0], another.lines[0]], 'line_ids[1] is not an Issue Line of this Material Issue'],
        [[lines[1], lines[0], lines[0].toUpperCase()], 'line_ids[2] repeats line_ids[1]'],
        [[lines[0], 'not-a-uuid'], 'line_ids[1] must be a valid UUID'],
      ] as const) {
        await expectRefused(await voidIssue(issueId, { lineIds: [...lineIds], version: 1 }), 400, { code: 'VALIDATION_FAILED', message }, issueId, id, [planned, other], before);
      }
      const tooMany = await voidIssue(issueId, { lineIds: Array.from({ length: 201 }, () => crypto.randomUUID()), version: 1 });
      await expectRefused(tooMany, 400, { code: 'VALIDATION_FAILED', message: expect.stringMatching(/^Invalid request payload: line_ids: /) }, issueId, id, [planned, other], before);
    });
  });

  describe('The retry token (fingerprint plan)', () => {
    it('answers a repeated void with the first answer and voids once', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { issueId } = await issuedFor(requestable, stockMaterial, '5', '4');
      const token = crypto.randomUUID();

      const first = await voidIssue(issueId, { version: 1, token });
      const again = await voidIssue(issueId, { version: 1, token });

      expect(first.statusCode).toBe(200);
      expect(again.statusCode).toBe(200);
      expect(again.json()).toEqual(first.json());
      expect((await stockOf(stockMaterial)).movements.filter(({ kind }: any) => kind === 'REVERSAL')).toHaveLength(1);
      expect((await materialIssueOf(issueId)).history).toHaveLength(2);
    });

    it('refuses the same token with the Material Issue, the version, the reason or the lines changed, writing nothing', async () => {
      const { id, issueId, planned, other, lines } = await twoLines();
      const another = await twoLines();
      const token = crypto.randomUUID();
      const options = { lineIds: [lines[1]], reason: 'บันทึกผิด', version: 1, token };
      expect((await voidIssue(issueId, options)).statusCode).toBe(200);
      const before = await snapshotOf(issueId, id, [planned, other]);
      const anotherBefore = await snapshotOf(another.issueId, another.id, [another.planned, another.other]);

      for (const [label, res] of [
        ['the Material Issue', await voidIssue(another.issueId, { ...options, lineIds: [another.lines[1]] })],
        ['the Material Issue alone', await voidIssue(another.issueId, options)],
        ['the version', await voidIssue(issueId, { ...options, version: 2 })],
        ['the reason', await voidIssue(issueId, { ...options, reason: 'บันทึกซ้ำ' })],
        ['the lines', await voidIssue(issueId, { ...options, lineIds: [lines[0]] })],
      ] as const) {
        expect(res.statusCode, label).toBe(409);
        expect(res.json(), label).toMatchObject({ code: 'RETRY_TOKEN_PAYLOAD_MISMATCH', message: 'Retry token reused with different payload is rejected without writes' });
      }
      expect(await snapshotOf(issueId, id, [planned, other])).toEqual(before);
      expect(await snapshotOf(another.issueId, another.id, [another.planned, another.other])).toEqual(anotherBefore);
    });
  });

  describe('Permissions (R10, Q17)', () => {
    it('voids only for the holder of material-issue:record with the CSRF token, refusing the six other roles and anyone without a session, and fails closed when the lookup fails, writing nothing', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id, issueId } = await issuedFor(requestable, stockMaterial, '5', '2');
      const before = await snapshotOf(issueId, id, [stockMaterial]);
      const others = await Promise.all(
        (['ADMINISTRATOR', 'READ_ONLY', 'ASSET_CUSTODIAN', 'VERIFICATION_STAFF', 'SYSTEM_MAINTAINER', 'REQUESTER'] as const).map((role) => api.actor(`issue_void_${role.toLowerCase()}`, role))
      );
      const body = { expected_version: 1, reason: 'บันทึกผิด' };

      for (const other of [...others, requester]) {
        const res = await voidIssue(issueId, { version: 1, actor: other });
        expect(res.statusCode).toBe(403);
        expect(res.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
      }
      const anonymous = await api.app.inject({ method: 'POST', url: `/material-issues/${issueId}/void`, headers: { 'content-type': 'application/json', 'x-retry-token': crypto.randomUUID() }, payload: body });
      expect([401, 403]).toContain(anonymous.statusCode);
      const withoutCsrf = await api.app.inject({
        method: 'POST',
        url: `/material-issues/${issueId}/void`,
        headers: { 'content-type': 'application/json', 'x-retry-token': crypto.randomUUID(), cookie: officer.cookie },
        payload: body,
      });
      expect(withoutCsrf.statusCode).toBe(403);
      const denied = await withCapabilityAnswer(api.app, 'material-issue:record', async () => false, () => voidIssue(issueId, { version: 1 }));
      expect(denied.statusCode).toBe(403);
      expect(denied.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
      const failed = await withCapabilityAnswer(api.app, 'material-issue:record', async () => { throw new Error('lookup failed'); }, () => voidIssue(issueId, { version: 1 }));
      expect(failed.statusCode).toBe(500);
      expect(failed.json().error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected internal server error occurred.' });
      expect(await snapshotOf(issueId, id, [stockMaterial])).toEqual(before);
      expect((await voidIssue(issueId, { version: 1 })).statusCode).toBe(200);
    });

    it('offers "ยกเลิกรายการ" and "รับคืนวัสดุ" on the page only to a holder of material-issue:record while the Material Issue is not voided, failing closed', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { issueId } = await issuedFor(requestable, stockMaterial, '5', '2');
      const admin = await api.actor('admin_issue_void_page', 'ADMINISTRATOR');

      expect(await materialIssueOf(issueId)).toMatchObject({ can_void: true, can_return: true });
      expect(await materialIssueOf(issueId, admin)).toMatchObject({ can_void: false, can_return: false });
      const denied = await withCapabilityAnswer(api.app, 'material-issue:record', async () => false, () => materialIssueOf(issueId));
      expect(denied).toMatchObject({ can_void: false, can_return: false });
      const failed = await withCapabilityAnswer(api.app, 'material-issue:record', async () => { throw new Error('lookup failed'); }, () => api.get(officer, `/material-issues/${issueId}`));
      expect(failed.statusCode).toBe(500);
      expect(failed.json().error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected internal server error occurred.' });
      expect((await voidIssue(issueId, { version: 1 })).statusCode).toBe(200);
      // SQ6: nothing of a voided Material Issue can come back.
      expect(await materialIssueOf(issueId)).toMatchObject({ can_void: false, can_return: false });
    });
  });

  describe('Reads (R11, SQ2, SQ3)', () => {
    it('shows ยกเลิกแล้ว and the lines in effect on the list, and on the Material Request page with the reason, who and when for the office and the mark alone for the Requester', async () => {
      const { id, itemId, issueId: kept, issueNumber: keptNumber, planned, lines } = await twoLines();
      const { material_issue_id: voidedId, issue_number: voidedNumber } = await issued(id, [[itemId, planned, '1']]);
      expect((await voidIssue(kept, { lineIds: [lines[1]], reason: 'จ่ายผิดยี่ห้อ', version: 1 })).statusCode).toBe(200);
      expect((await voidIssue(voidedId, { reason: 'บันทึกซ้ำ', version: 1 })).statusCode).toBe(200);
      const voidedAt = (await materialIssueOf(voidedId)).history[1].recorded_at as string;
      const lineVoidedAt = (await materialIssueOf(kept)).history[1].recorded_at as string;

      // SQ3: the list counts the lines in effect.
      const list = (await api.get(officer, '/material-issues?limit=100')).json().items;
      expect(list.find(({ id: found }: any) => found === kept)).toMatchObject({ is_voided: false, line_count: 1 });
      expect(list.find(({ id: found }: any) => found === voidedId)).toMatchObject({ is_voided: true, line_count: 0 });

      const office = (await requestOf(id, officer)).material_issues;
      expect(office.map(({ issue_number, is_voided }: any) => ({ issue_number, is_voided }))).toEqual([
        { issue_number: keptNumber, is_voided: false },
        { issue_number: voidedNumber, is_voided: true },
      ]);
      expect(office[0].lines.map(({ is_voided, is_off_plan, voided }: any) => ({ is_voided, is_off_plan, voided }))).toEqual([
        { is_voided: false, is_off_plan: false, voided: null },
        { is_voided: true, is_off_plan: false, voided: { reason: 'จ่ายผิดยี่ห้อ', voided_by: officer.id, voided_by_username: 'officer_issue_void', voided_at: lineVoidedAt } },
      ]);
      expect(office[1].lines[0].voided).toEqual({ reason: 'บันทึกซ้ำ', voided_by: officer.id, voided_by_username: 'officer_issue_void', voided_at: voidedAt });

      const own = (await requestOf(id, requester)).material_issues;
      expect(own).toEqual([
        {
          issue_number: keptNumber,
          issue_date: issueDay(),
          recipient_name: null,
          is_voided: false,
          lines: [
            { requested_item_id: itemId, stock_material_name: expect.any(String), quantity: '2', unit: { unit_id: ream, name: 'รีม' }, is_voided: false },
            { requested_item_id: itemId, stock_material_name: expect.any(String), quantity: '1', unit: { unit_id: ream, name: 'รีม' }, is_voided: true },
          ],
        },
        {
          issue_number: voidedNumber,
          issue_date: issueDay(),
          recipient_name: null,
          is_voided: true,
          lines: [{ requested_item_id: itemId, stock_material_name: expect.any(String), quantity: '1', unit: { unit_id: ream, name: 'รีม' }, is_voided: true }],
        },
      ]);
      expect(JSON.stringify(own)).not.toContain('บันทึกซ้ำ');
    });

    // R11: the page reads its header, lines, version and history in one snapshot, as a void changes them at once. The
    // write that commits while the page waits is a Material Correction of a line's Stock Material name.
    it('reads its page in one snapshot: a rename that commits while the page is being read shows nowhere on it', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { issueId } = await issuedFor(requestable, stockMaterial, '5', '2');
      const before = await materialIssueOf(issueId);

      // The page waits at its lines, which name their Units, after it has read the header; the rename touches no Unit.
      const [page] = await whileWriting(
        { sql: 'LOCK TABLE units IN ACCESS EXCLUSIVE MODE', params: [] },
        () => [api.get(officer, `/material-issues/${issueId}`)],
        async () => {
          await untilWaitingOnTable('units');
          await api.pool.query('UPDATE stock_materials SET name = $2, version = version + 1 WHERE id = $1', [stockMaterial, `${before.lines[0].stock_material_name} ใหม่`]);
        }
      );

      expect(page.statusCode, page.body).toBe(200);
      expect(page.json()).toEqual(before);
      expect((await materialIssueOf(issueId)).lines[0].stock_material_name).toBe(`${before.lines[0].stock_material_name} ใหม่`);
    });
  });

  // R9 (note 7539889760 from T1): a voided Issue Line, or a line of a voided Material Issue, can no longer be returned.
  describe('Returns of a voided line (R9)', () => {
    it('leaves a voided Issue Line and the lines of a voided Material Issue out of the return form and refuses a return naming one with NOT_RETURNABLE', async () => {
      const { id, itemId, issueId, planned, lines } = await twoLines();
      const { material_issue_id: wholeId } = await issued(id, [[itemId, planned, '1']]);
      const wholeLine = (await materialIssueOf(wholeId)).lines[0].id as string;
      const opened = await returnContextOf(id);
      expect(opened.issue_lines.map(({ id: found }: any) => found)).toEqual([...lines, wholeLine]);

      expect((await voidIssue(issueId, { lineIds: [lines[1]], version: 1 })).statusCode).toBe(200);
      expect((await voidIssue(wholeId, { version: 1 })).statusCode).toBe(200);

      expect((await returnContextOf(id)).issue_lines.map(({ id: found }: any) => found)).toEqual([lines[0]]);
      // A form opened before the voids is refused as stale, before the line it names is looked at (#371 R8).
      const stale = await giveBack(id, [[lines[1], true, '1', ream]], { version: opened.version });
      expect(stale.statusCode).toBe(409);
      expect(stale.json()).toMatchObject({ code: 'STALE_BEFORE_CONFLICT', message: 'The Material Request changed since it was read' });
      for (const lineId of [lines[1], wholeLine]) {
        const refused = await giveBack(id, [[lineId, true, '1', ream]]);
        expect(refused.statusCode).toBe(409);
        expect(refused.json()).toMatchObject({
          code: 'NOT_RETURNABLE',
          message: 'The Material Return cannot be saved: lines[0].material_issue_line_id is not an Issue Line in effect of this Material Request',
          problems: [{ field: 'lines[0].material_issue_line_id', message: 'lines[0].material_issue_line_id is not an Issue Line in effect of this Material Request', code: 'UNKNOWN_ISSUE_LINE' }],
        });
      }
      expect((await giveBack(id, [[lines[0], true, '1', ream]])).statusCode).toBe(201);
    });
  });
});
