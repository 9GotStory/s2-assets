import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { withCapabilityAnswer } from './support/capability-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialIssueHelpers } from './support/material-issue-helpers.ts';
import { materialReceiptHelpers } from './support/material-receipt-helpers.ts';
import { materialRequestHelpers } from './support/material-request-helpers.ts';
import { materialReturnHelpers } from './support/material-return-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';

const DAY = 86_400_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// F013-T2 (#334, #332): the reads of the Material Returns (รับคืนวัสดุ): the "รับคืนวัสดุ" list and a Material Return's
// page for a holder of material-request:view, the Material Return's id on a Stock Material's movement row for a holder of
// material-request:view only, and "รับคืนวัสดุ" offered on a Material Issue's page to a holder of material-issue:record
// (Q17, Q19, P7, P10; start decision comment 7556543206, R1–R5).
describe('Material Return reads (Seam A - F013-T2)', () => {
  let api: ApiHarness;
  let requester: Actor;
  let officer: Actor;
  let readonly: Actor;
  let admin: Actor;
  let ream: string;
  let sheet: string;
  // The application's today runs ten days after the real one; the Material Requests are issued two days after they are
  // made, so a Material Return may fall between the Issue Date and today.
  const clock = () => new Date(Date.now() + 10 * DAY);
  const today = () => bangkokDate(clock());
  const daysBefore = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) - days * DAY).toISOString().slice(0, 10);
  const issueDay = () => daysBefore(today(), 8);

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const { item, created, requestOf, allow } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
  const { requestableIn, add } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));
  const receipts = materialReceiptHelpers(() => ({ api, officer, reader: readonly }));
  const { issued } = materialIssueHelpers(() => ({ api, officer, issueDate: issueDay() }));
  const { givenBack, returnContextOf } = materialReturnHelpers(() => ({ api, officer, returnDate: today() }));

  // A Stock Material named `name`, counted in แผ่น with รีม as an Alternate Unit of 500 แผ่น, added as a Compatible Stock
  // Material of `requestable`, with 5000 แผ่น received: its id.
  const inSheetsFor = async (requestable: string, name: string) => {
    const stockMaterial = await materials.created({
      name,
      base_unit: { unit_id: sheet, whole_number_only: true },
      alternate_units: [{ unit_id: ream, conversion_factor: '500', whole_number_only: false }],
    });
    expect((await add(requestable, stockMaterial)).statusCode).toBe(200);
    await receipts.received([receipts.line(stockMaterial, sheet, '5000')]);
    return stockMaterial;
  };

  // A Material Request by `actor` of one Requested Item of `requestable` asking for `asked` รีม, ให้จ่าย from `stockMaterial`
  // and `handed` รีม of it handed over: its id and Request Number, the Material Issue's id and Issue Number, and the Issue
  // Line's id.
  const issuedFor = async (requestable: string, stockMaterial: string, asked: string, handed: string, actor: Actor = requester) => {
    const { material_request_id: id, request_number: requestNumber } = await created([item(requestable, asked)], {}, actor);
    const itemId = (await requestOf(id, actor)).requested_items[0].id as string;
    expect((await allow(id, itemId, [[stockMaterial, asked]])).statusCode).toBe(200);
    const { material_issue_id: issueId, issue_number: issueNumber } = await issued(id, [[itemId, stockMaterial, handed]]);
    const lineId = (await returnContextOf(id)).issue_lines.find(({ material_issue_id: found }: any) => found === issueId).id as string;
    return { id, requestNumber, itemId, issueId, issueNumber, lineId };
  };

  beforeAll(async () => {
    api = await startApiHarness({ clock });
    requester = await api.actor('requester_return_read', 'REQUESTER');
    officer = await api.actor('officer_return_read', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_return_read', 'READ_ONLY');
    admin = await api.actor('admin_return_read', 'ADMINISTRATOR');
    ream = await materials.unitNamed('รีม');
    sheet = await materials.unitNamed('แผ่น');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  describe('The "รับคืนวัสดุ" list (Q19, P7; R1)', () => {
    it('lists every Material Return a page at a time, by Return Number largest first whatever its Material Return Date, each with its Material Return Date, Material Request, Requester, ผู้นำมาคืน, number of lines and who recorded it', async () => {
      const otherRequester = await api.actor('other_requester_return_read', 'REQUESTER');
      const before = (await api.get(officer, '/material-returns')).json().total_count as number;
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const store = await inSheetsFor(requestable, `กระดาษ (คลัง) ${crypto.randomUUID().slice(0, 8)}`);
      const first = await issuedFor(requestable, store, '5', '4');
      const other = await issuedFor(requestable, store, '2', '2', otherRequester);
      // Two Material Returns of one Material Request and one of another, recorded in turn; the last is dated the day
      // before the other two. The Return Number is unique (material_returns_return_number_key), so no two rows tie on the
      // order and the page break needs no tie split across it.
      const a1 = await givenBack(
        first.id,
        [
          [first.lineId, true, '1', ream],
          [first.lineId, false, '0.5', ream],
        ],
        { extra: { returned_by_name: 'ผู้นำมาคืนแทนฝ่ายธุรการ' } }
      );
      const b1 = await givenBack(other.id, [[other.lineId, true, '1', ream]]);
      const yesterday = daysBefore(today(), 1);
      const a2 = await givenBack(first.id, [[first.lineId, false, '1', ream]], { returnDate: yesterday });
      const row = (materialReturn: { material_return_id: string; return_number: string }, request: { id: string; requestNumber: string }, by: Actor, byName: string) => ({
        id: materialReturn.material_return_id,
        return_number: materialReturn.return_number,
        material_request_id: request.id,
        request_number: request.requestNumber,
        requested_by: by.id,
        requested_by_username: byName,
        // F013-T3 (#335 R10): a Material Return of a Material Request has no ที่มา.
        source_note: null,
        recorded_by: officer.id,
        recorded_by_username: 'officer_return_read',
        // F013-T4 (#336 R11).
        is_voided: false,
      });

      const top = await api.get(officer, '/material-returns?limit=2');
      const next = await api.get(officer, '/material-returns?limit=2&offset=2');

      expect(top.statusCode).toBe(200);
      expect(top.json()).toEqual({
        items: [
          { ...row(a2, first, requester, 'requester_return_read'), return_date: yesterday, returned_by_name: null, line_count: 1 },
          { ...row(b1, other, otherRequester, 'other_requester_return_read'), return_date: today(), returned_by_name: null, line_count: 1 },
        ],
        limit: 2,
        offset: 0,
        total_count: before + 3,
        has_more: true,
        can_record: true,
      });
      expect(next.statusCode).toBe(200);
      expect(next.json()).toMatchObject({ limit: 2, offset: 2, total_count: before + 3, has_more: before + 3 > 4 });
      expect(next.json().items[0]).toEqual({
        ...row(a1, first, requester, 'requester_return_read'),
        return_date: today(),
        returned_by_name: 'ผู้นำมาคืนแทนฝ่ายธุรการ',
        line_count: 2,
      });
      // With no limit, a page of 25 from the first.
      const whole = await api.get(admin, '/material-returns');
      expect(whole.json()).toMatchObject({ limit: 25, offset: 0, total_count: before + 3 });
      expect(whole.json().items.slice(0, 3).map(({ id }: { id: string }) => id)).toEqual([a2.material_return_id, b1.material_return_id, a1.material_return_id]);
      // A page past the end still says how many there are.
      const past = await api.get(officer, `/material-returns?offset=${before + 3}`);
      expect(past.json()).toEqual({ items: [], limit: 25, offset: before + 3, total_count: before + 3, has_more: false, can_record: true });
    });

    it('takes no filter and refuses a page it cannot read', async () => {
      const filtered = await api.get(officer, '/material-returns?state=voided');
      expect(filtered.statusCode).toBe(400);
      expect(filtered.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: 'Invalid query: query: Unrecognized key: "state"' });
      const tooMany = await api.get(officer, '/material-returns?limit=101');
      expect(tooMany.statusCode).toBe(400);
      expect(tooMany.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: 'Invalid query: limit: must be between 1 and 100' });
    });
  });

  describe('The movement list of a Stock Material (Q17, Q19, story 91; R4)', () => {
    it('gives a รับคืนวัสดุ row the Material Return\'s id for a holder of material-request:view, and its Return Number alone to the Read-only User and to a Supply Officer whose material-request:view is denied, and fails closed when the lookup fails', async () => {
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const stockMaterial = await inSheetsFor(requestable, `กระดาษ (คลัง) ${crypto.randomUUID().slice(0, 8)}`);
      const { id, issueId, issueNumber, lineId } = await issuedFor(requestable, stockMaterial, '2', '2');
      const { material_return_id: returnId, return_number: returnNumber } = await givenBack(id, [[lineId, true, '1', ream]]);
      const rowsOf = async (actor: Actor) => {
        const res = await api.get(actor, `/stock-materials/${stockMaterial}/stock-movements`);
        expect(res.statusCode).toBe(200);
        // The Material Receipt, the Material Issue that took 1000 แผ่น out and the Material Return that put 500 back.
        expect(res.json().items.map(({ kind }: { kind: string }) => kind)).toEqual(['MATERIAL_RECEIPT', 'MATERIAL_ISSUE', 'MATERIAL_RETURN']);
        return res.json().items;
      };

      expect((await rowsOf(officer))[2]).toMatchObject({ kind: 'MATERIAL_RETURN', base_quantity: '500', balance: '4500', source: { kind: 'MATERIAL_RETURN', id: returnId, number: returnNumber } });
      expect((await rowsOf(admin))[2].source).toEqual({ kind: 'MATERIAL_RETURN', id: returnId, number: returnNumber });
      const readOnlyRows = await rowsOf(readonly);
      expect(readOnlyRows[2].source).toEqual({ kind: 'MATERIAL_RETURN', id: null, number: returnNumber });
      expect(readOnlyRows[1].source).toEqual({ kind: 'MATERIAL_ISSUE', id: null, number: issueNumber });
      const denied = await withCapabilityAnswer(api.app, 'material-request:view', async () => false, () => rowsOf(officer));
      expect(denied[2].source).toEqual({ kind: 'MATERIAL_RETURN', id: null, number: returnNumber });
      expect(denied[1].source).toEqual({ kind: 'MATERIAL_ISSUE', id: null, number: issueNumber });
      // The Material Issue row keeps its own id beside it.
      expect((await rowsOf(officer))[1].source).toEqual({ kind: 'MATERIAL_ISSUE', id: issueId, number: issueNumber });
      const failed = await withCapabilityAnswer(
        api.app,
        'material-request:view',
        async () => {
          throw new Error('lookup failed');
        },
        () => api.get(officer, `/stock-materials/${stockMaterial}/stock-movements`)
      );
      expect(failed.statusCode).toBe(500);
      expect(failed.json().error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected internal server error occurred.' });
      expect(failed.body).not.toContain(returnId);
    });
  });

  describe('"รับคืนวัสดุ" on a Material Issue\'s page (Q19, story 1; R5)', () => {
    it('offers it to a holder of material-issue:record alone: not to the Administrator nor to a Supply Officer whose material-issue:record is denied, and fails closed when the lookup fails', async () => {
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const stockMaterial = await inSheetsFor(requestable, `กระดาษ (คลัง) ${crypto.randomUUID().slice(0, 8)}`);
      const { issueId, lineId, id } = await issuedFor(requestable, stockMaterial, '2', '2');
      const pageOf = async (actor: Actor) => {
        const res = await api.get(actor, `/material-issues/${issueId}`);
        expect(res.statusCode).toBe(200);
        return res.json();
      };

      const officerPage = await pageOf(officer);
      expect(officerPage).toMatchObject({ id: issueId, material_request_id: id, can_return: true });
      expect(officerPage.lines.map(({ id: line }: { id: string }) => line)).toEqual([lineId]);
      // F013-T6 (#338 R11): "ยกเลิกรายการ" goes with it; F013-T7 (#339 R13): and "แก้ไขรายการที่บันทึกผิด".
      expect(await pageOf(admin)).toEqual({ ...officerPage, can_return: false, can_void: false, can_correct: false });
      const denied = await withCapabilityAnswer(api.app, 'material-issue:record', async () => false, () => pageOf(officer));
      expect(denied).toEqual({ ...officerPage, can_return: false, can_void: false, can_correct: false });
      // Offered whatever is left to take back: everything handed over has come back.
      await givenBack(id, [[lineId, true, '2', ream]]);
      expect((await pageOf(officer)).can_return).toBe(true);
      const failed = await withCapabilityAnswer(
        api.app,
        'material-issue:record',
        async () => {
          throw new Error('lookup failed');
        },
        () => api.get(officer, `/material-issues/${issueId}`)
      );
      expect(failed.statusCode).toBe(500);
      expect(failed.json().error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected internal server error occurred.' });
      expect(failed.body).not.toContain(issueId);
    });
  });

  describe('A Material Return\'s page (Q19, P7; R2)', () => {
    it('gives its Return Number, Material Return Date, Material Request, Requester, ผู้นำมาคืน, note, who recorded it and when, each Return Line in its order with its Material Issue, Stock Material, ใช้ต่อได้ or not, the quantity and Unit, the Request Unit quantity and the Base Quantity, and its history', async () => {
      const store = `กระดาษ (คลัง) ${crypto.randomUUID().slice(0, 8)}`;
      const spare = `กระดาษ (สำรอง) ${crypto.randomUUID().slice(0, 8)}`;
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const storeId = await inSheetsFor(requestable, store);
      const spareId = await inSheetsFor(requestable, spare);
      const { material_request_id: id, request_number: requestNumber } = await created([item(requestable, '5')]);
      const itemId = (await requestOf(id)).requested_items[0].id as string;
      expect(
        (
          await allow(id, itemId, [
            [storeId, '3'],
            [spareId, '2'],
          ])
        ).statusCode
      ).toBe(200);
      // Two Material Issues, the second from the other Stock Material, so the lines name two Issue Numbers.
      const first = await issued(id, [[itemId, storeId, '2']]);
      const second = await issued(id, [[itemId, spareId, '1']]);
      const lines = (await returnContextOf(id)).issue_lines;
      const lineOf = (issueId: string) => lines.find(({ material_issue_id: found }: any) => found === issueId).id as string;
      const recordedAfter = Date.now();
      const { material_return_id: returnId, return_number: returnNumber } = await givenBack(
        id,
        [
          [lineOf(second.material_issue_id), false, '250', sheet],
          [lineOf(first.material_issue_id), true, '1.5', ream],
        ],
        { returnDate: daysBefore(today(), 2), extra: { returned_by_name: 'สมชาย ฝ่ายธุรการ', note: 'คืนพร้อมกล่อง' } }
      );
      // A later Material Return of the same Material Request, whose line is not this one's.
      const { material_return_id: laterId } = await givenBack(id, [[lineOf(first.material_issue_id), false, '0.5', ream]]);

      const res = await api.get(officer, `/material-returns/${returnId}`);

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        id: returnId,
        return_number: returnNumber,
        return_date: daysBefore(today(), 2),
        material_request_id: id,
        request_number: requestNumber,
        requested_by: requester.id,
        requested_by_username: 'requester_return_read',
        // F013-T3 (#335 R10): a Material Return of a Material Request has no ที่มา.
        source_note: null,
        returned_by_name: 'สมชาย ฝ่ายธุรการ',
        note: 'คืนพร้อมกล่อง',
        recorded_by: officer.id,
        recorded_by_username: 'officer_return_read',
        recorded_at: expect.any(String),
        // F013-T4 (#336 R11): its version, not voided, and "ยกเลิกรายการ" offered to the Supply Officer.
        version: 1,
        is_voided: false,
        can_void: true,
        // F013-T5 (#337 R11): its ใช้ต่อไม่ได้ line is not yet replaced, so "จ่ายทดแทน" is offered.
        can_replace: true,
        lines: [
          {
            id: expect.stringMatching(UUID),
            position: 0,
            material_issue_line_id: lineOf(second.material_issue_id),
            material_issue_id: second.material_issue_id,
            issue_number: second.issue_number,
            requested_item_id: itemId,
            stock_material_id: spareId,
            stock_material_name: spare,
            is_usable: false,
            quantity: '250',
            unit: { unit_id: sheet, name: 'แผ่น' },
            request_unit: { unit_id: ream, name: 'รีม' },
            request_unit_quantity: '0.5',
            base_quantity: '250',
            base_unit: { unit_id: sheet, name: 'แผ่น' },
            is_voided: false,
            voided: null,
          },
          {
            id: expect.stringMatching(UUID),
            position: 1,
            material_issue_line_id: lineOf(first.material_issue_id),
            material_issue_id: first.material_issue_id,
            issue_number: first.issue_number,
            requested_item_id: itemId,
            stock_material_id: storeId,
            stock_material_name: store,
            is_usable: true,
            quantity: '1.5',
            unit: { unit_id: ream, name: 'รีม' },
            request_unit: { unit_id: ream, name: 'รีม' },
            request_unit_quantity: '1.5',
            base_quantity: '750',
            base_unit: { unit_id: sheet, name: 'แผ่น' },
            is_voided: false,
            voided: null,
          },
        ],
        history: [{ version: 1, kind: 'RECORDED', reason: null, recorded_by: officer.id, recorded_by_username: 'officer_return_read', recorded_at: expect.any(String) }],
      });
      const page = res.json();
      expect(Date.parse(page.recorded_at)).toBeGreaterThanOrEqual(recordedAfter - 1000);
      expect(new Date(page.recorded_at).toISOString()).toBe(page.recorded_at);
      expect(page.history[0].recorded_at).toBe(page.recorded_at);
      // The Administrator reads the same page, with no "ยกเลิกรายการ" (F013-T4, #336 R11) and no "จ่ายทดแทน" (F013-T5, #337 R11).
      expect((await api.get(admin, `/material-returns/${returnId}`)).json()).toEqual({ ...page, can_void: false, can_replace: false });
      // The Material Request's page gives the same Material Return, its lines as on its page.
      const { lines: pageLines, material_request_id: _r, request_number: _n, requested_by: _b, requested_by_username: _u, source_note: _s, history: _h, version: _v, can_void: _c, can_replace: _p, ...header } = page;
      const { material_returns: returns } = await requestOf(id, officer);
      expect(returns.map(({ id: found }: { id: string }) => found)).toEqual([returnId, laterId]);
      expect(returns[0]).toEqual({ ...header, lines: pageLines });
      expect((await api.get(officer, `/material-returns/${laterId}`)).json().lines).toEqual(returns[1].lines);
    });

    it('answers the list and the page only to the holders of material-request:view, refusing the five other roles, the Requester on their own Material Return, anyone without a session, and a Supply Officer whose material-request:view is denied, and fails closed when the lookup fails', async () => {
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const stockMaterial = await inSheetsFor(requestable, `กระดาษ (คลัง) ${crypto.randomUUID().slice(0, 8)}`);
      const { id, lineId } = await issuedFor(requestable, stockMaterial, '2', '2');
      const { material_return_id: returnId } = await givenBack(id, [[lineId, false, '1', ream]]);
      const reads = [(actor: Actor) => api.get(actor, '/material-returns'), (actor: Actor) => api.get(actor, `/material-returns/${returnId}`)];
      const others = await Promise.all(
        (['READ_ONLY', 'ASSET_CUSTODIAN', 'VERIFICATION_STAFF', 'SYSTEM_MAINTAINER', 'REQUESTER'] as const).map((role) => api.actor(`return_read_${role.toLowerCase()}`, role))
      );

      for (const read of reads) {
        expect((await read(officer)).statusCode).toBe(200);
        expect((await read(admin)).statusCode).toBe(200);
        // The Requester who made the Material Request reads its Material Returns only on its page.
        for (const other of [...others, requester]) {
          const res = await read(other);
          expect(res.statusCode).toBe(403);
          expect(res.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
        }
        const denied = await withCapabilityAnswer(api.app, 'material-request:view', async () => false, () => read(officer));
        expect(denied.statusCode).toBe(403);
        expect(denied.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
        const failed = await withCapabilityAnswer(
          api.app,
          'material-request:view',
          async () => {
            throw new Error('lookup failed');
          },
          () => read(officer)
        );
        expect(failed.statusCode).toBe(500);
        expect(failed.json().error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected internal server error occurred.' });
        expect(failed.body).not.toContain(returnId);
      }
      for (const url of ['/material-returns', `/material-returns/${returnId}`]) {
        const anonymous = await api.app.inject({ method: 'GET', url });
        expect([401, 403]).toContain(anonymous.statusCode);
      }
      // The Requester reads their Material Return through the Material Request, with no id to open it by (#332 story 96).
      expect((await requestOf(id, requester)).material_returns).toEqual([
        { return_number: expect.stringMatching(/^\d+$/), return_date: today(), returned_by_name: null, is_voided: false, lines: [expect.not.objectContaining({ id: expect.anything() })] },
      ]);
      expect(JSON.stringify((await requestOf(id, requester)).material_returns)).not.toContain(returnId);
    });

    it('answers 404 for an id with no Material Return and 400 for one that is not a UUID', async () => {
      const missing = await api.get(officer, `/material-returns/${crypto.randomUUID()}`);
      expect(missing.statusCode).toBe(404);
      expect(missing.json()).toMatchObject({ code: 'NOT_FOUND', message: 'Material Return not found' });
      const notUuid = await api.get(officer, '/material-returns/abc');
      expect(notUuid.statusCode).toBe(400);
      expect(notUuid.json()).toMatchObject({ code: 'INVALID_ID', message: 'Material Return ID must be a valid UUID string' });
    });
  });
});
