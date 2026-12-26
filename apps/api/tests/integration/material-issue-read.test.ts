import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { withCapabilityAnswer } from './support/capability-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialIssueHelpers } from './support/material-issue-helpers.ts';
import { materialReceiptHelpers } from './support/material-receipt-helpers.ts';
import { materialRequestHelpers } from './support/material-request-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';

const DAY = 86_400_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// F012-T2 (#306, #304): the reads of the Material Issues (การจ่ายวัสดุ): the "จ่ายวัสดุ" list and a Material Issue's page
// for a holder of material-request:view, the Material Issues of a Material Request on its page, the Requester's reduced
// to what Q21 lists, and the Material Issue's id on a Stock Material's movement row for a holder of material-request:view
// only (Q5, Q19, Q21, Q24, P7, P9; start decisions SQ1–SQ3, comment 7429887972).
describe('Material Issue reads (Seam A - F012-T2)', () => {
  let api: ApiHarness;
  let requester: Actor;
  let officer: Actor;
  let readonly: Actor;
  let admin: Actor;
  let ream: string;
  let sheet: string;
  // The application's today runs ten days after the real one, the day every Material Request here is made (Q4).
  const clock = () => new Date(Date.now() + 10 * DAY);
  const today = () => bangkokDate(clock());

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const { item, created, requestOf, allow, decide, reviseAllow } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
  const { requestableIn, add } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));
  const receipts = materialReceiptHelpers(() => ({ api, officer, reader: readonly }));
  const { issued } = materialIssueHelpers(() => ({ api, officer, issueDate: today() }));

  // A Stock Material named `name`, counted in แผ่น with รีม as an Alternate Unit of 500 แผ่น, added as a Compatible Stock
  // Material of `requestable`, with `stock` แผ่น received: its id.
  const inSheetsFor = async (requestable: string, name: string, stock: string) => {
    const stockMaterial = await materials.created({
      name,
      base_unit: { unit_id: sheet, whole_number_only: true },
      alternate_units: [{ unit_id: ream, conversion_factor: '500', whole_number_only: false }],
    });
    expect((await add(requestable, stockMaterial)).statusCode).toBe(200);
    await receipts.received([receipts.line(stockMaterial, sheet, stock)]);
    return stockMaterial;
  };

  // A Material Request by `actor` of one Requested Item asking for `quantity` รีม of `requestable`, ให้จ่าย with `plan`:
  // its id, Request Number and the Requested Item's id.
  const allowedFor = async (requestable: string, quantity: string, plan: [string, string][], actor: Actor = requester) => {
    const { material_request_id: id, request_number: requestNumber } = await created([item(requestable, quantity)], {}, actor);
    const itemId = (await requestOf(id, actor)).requested_items[0].id as string;
    expect((await allow(id, itemId, plan)).statusCode).toBe(200);
    return { id, requestNumber, itemId };
  };

  beforeAll(async () => {
    api = await startApiHarness({ clock });
    requester = await api.actor('requester_issue_read', 'REQUESTER');
    officer = await api.actor('officer_issue_read', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_issue_read', 'READ_ONLY');
    admin = await api.actor('admin_issue_read', 'ADMINISTRATOR');
    ream = await materials.unitNamed('รีม');
    sheet = await materials.unitNamed('แผ่น');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  describe('The "จ่ายวัสดุ" list (Q19, P7; #306 R1, SQ2)', () => {
    it('lists every Material Issue a page at a time, by Issue Number largest first whatever its Issue Date, each with its Issue Date, Material Request, Requester, ผู้รับวัสดุ, number of lines and who recorded it', async () => {
      const otherRequester = await api.actor('other_requester_issue_read', 'REQUESTER');
      const before = (await api.get(officer, '/material-issues')).json().total_count as number;
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const store = await inSheetsFor(requestable, `กระดาษ (คลัง) ${crypto.randomUUID().slice(0, 8)}`, '5000');
      const spare = await inSheetsFor(requestable, `กระดาษ (สำรอง) ${crypto.randomUUID().slice(0, 8)}`, '5000');
      const first = await allowedFor(requestable, '5', [
        [store, '3'],
        [spare, '2'],
      ]);
      const other = await allowedFor(requestable, '1', [[store, '1']], otherRequester);
      // Two Material Issues of one Material Request and one of another, recorded in turn; the last is dated the day
      // before the other two. The Issue Number is unique (material_issues_issue_number_key), so no two rows tie on the
      // order and the page break needs no tie split across it.
      const a1 = await issued(
        first.id,
        [
          [first.itemId, store, '1'],
          [first.itemId, spare, '1'],
        ],
        { extra: { recipient_name: 'ผู้รับแทนฝ่ายธุรการ' } }
      );
      const b1 = await issued(other.id, [[other.itemId, store, '1']]);
      const yesterday = new Date(Date.parse(`${today()}T00:00:00Z`) - DAY).toISOString().slice(0, 10);
      const a2 = await issued(first.id, [[first.itemId, store, '1']], { issueDate: yesterday });
      const row = (issue: { material_issue_id: string; issue_number: string }, request: { id: string; requestNumber: string }, by: Actor, byName: string) => ({
        id: issue.material_issue_id,
        issue_number: issue.issue_number,
        material_request_id: request.id,
        request_number: request.requestNumber,
        requested_by: by.id,
        requested_by_username: byName,
        recorded_by: officer.id,
        recorded_by_username: 'officer_issue_read',
        // F013-T6 (#338 R11): in effect.
        is_voided: false,
      });

      const top = await api.get(officer, '/material-issues?limit=2');
      const next = await api.get(officer, '/material-issues?limit=2&offset=2');

      expect(top.statusCode).toBe(200);
      expect(top.json()).toEqual({
        items: [
          { ...row(a2, first, requester, 'requester_issue_read'), issue_date: yesterday, recipient_name: null, line_count: 1 },
          { ...row(b1, other, otherRequester, 'other_requester_issue_read'), issue_date: today(), recipient_name: null, line_count: 1 },
        ],
        limit: 2,
        offset: 0,
        total_count: before + 3,
        has_more: true,
      });
      expect(next.statusCode).toBe(200);
      expect(next.json()).toMatchObject({ limit: 2, offset: 2, total_count: before + 3, has_more: before > 1 });
      expect(next.json().items[0]).toEqual({ ...row(a1, first, requester, 'requester_issue_read'), issue_date: today(), recipient_name: 'ผู้รับแทนฝ่ายธุรการ', line_count: 2 });
      // A page past the end still says how many there are; 25 rows when no limit is given.
      expect((await api.get(officer, `/material-issues?offset=${before + 3}`)).json()).toEqual({ items: [], limit: 25, offset: before + 3, total_count: before + 3, has_more: false });
    });

    it('takes no filter and refuses a page it cannot read', async () => {
      const filtered = await api.get(officer, '/material-issues?state=issued');
      expect(filtered.statusCode).toBe(400);
      expect(filtered.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: 'Invalid query: query: Unrecognized key: "state"' });
      const tooMany = await api.get(officer, '/material-issues?limit=101');
      expect(tooMany.statusCode).toBe(400);
      expect(tooMany.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: 'Invalid query: limit: must be between 1 and 100' });
    });
  });

  describe('The Material Issues of a Material Request (Q19, Q21, P7; #306 R3, SQ1)', () => {
    // A Material Issue's page as the Material Request's page gives it: all but `can_return` (F013-T2, #334 R5) and its
    // version, history, `can_void` (F013-T6, #338 R11) and `can_correct` (F013-T7, #339 R13), which are the Material Issue
    // page's own.
    const issuePageOf = async (issueId: string) => {
      const { can_return: _canReturn, can_void: _canVoid, can_correct: _canCorrect, version: _version, history: _history, ...page } = (await api.get(officer, `/material-issues/${issueId}`)).json();
      return page;
    };

    // The Requester's part of a Material Issue as the office reads it: what Q21 lists, and nothing else; F013-T6 (#338
    // SQ2): whether it and each line are voided.
    const requesterPartOf = (issue: any) => ({
      issue_number: issue.issue_number,
      issue_date: issue.issue_date,
      recipient_name: issue.recipient_name,
      is_voided: issue.is_voided,
      lines: issue.lines.map((line: any) => ({
        requested_item_id: line.requested_item_id,
        stock_material_name: line.stock_material_name,
        quantity: line.quantity,
        unit: line.unit,
        is_voided: line.is_voided,
      })),
    });

    it('gives a holder of material-request:view each Material Issue as its page does, oldest first, and the Requester only the Issue Number, Issue Date, ผู้รับวัสดุ and per line the Requested Item, the Stock Material\'s name, the quantity and the Unit', async () => {
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const store = await inSheetsFor(requestable, `กระดาษ (คลัง) ${crypto.randomUUID().slice(0, 8)}`, '5000');
      const spare = await inSheetsFor(requestable, `กระดาษ (สำรอง) ${crypto.randomUUID().slice(0, 8)}`, '5000');
      const { id, itemId } = await allowedFor(requestable, '5', [
        [store, '3'],
        [spare, '2'],
      ]);
      expect((await requestOf(id, officer)).material_issues).toEqual([]);
      expect((await requestOf(id)).material_issues).toEqual([]);
      const first = await issued(
        id,
        [
          [itemId, store, '1.5'],
          [itemId, spare, '1'],
        ],
        { extra: { recipient_name: 'ผู้รับแทนฝ่ายธุรการ', note: 'หมายเหตุภายในของงานพัสดุ' } }
      );
      const second = await issued(id, [[itemId, store, '0.5']]);
      const pages = [await issuePageOf(first.material_issue_id), await issuePageOf(second.material_issue_id)];

      const office = await requestOf(id, officer);
      const own = await requestOf(id);

      expect(office.material_issues).toEqual(pages);
      expect(own.material_issues).toEqual(pages.map(requesterPartOf));
      expect(own.material_issues[0]).toEqual({
        issue_number: first.issue_number,
        issue_date: today(),
        recipient_name: 'ผู้รับแทนฝ่ายธุรการ',
        is_voided: false,
        lines: [
          { requested_item_id: itemId, stock_material_name: pages[0].lines[0].stock_material_name, quantity: '1.5', unit: { unit_id: ream, name: 'รีม' }, is_voided: false },
          { requested_item_id: itemId, stock_material_name: pages[0].lines[1].stock_material_name, quantity: '1', unit: { unit_id: ream, name: 'รีม' }, is_voided: false },
        ],
      });
      // Nowhere in the Requester's page: the Material Issues' ids, the note, the Base Quantity or a stock figure. The
      // history keeps who recorded each line (SQ1).
      const text = JSON.stringify(own);
      for (const absent of [first.material_issue_id, second.material_issue_id, 'หมายเหตุภายในของงานพัสดุ', 'base_quantity', 'current_stock', 'request_unit_quantity']) {
        expect(text).not.toContain(absent);
      }
      expect(own.history.at(-1)).toMatchObject({ kind: 'MATERIAL_ISSUED', issue_number: second.issue_number, recorded_by: officer.id, recorded_by_username: 'officer_issue_read' });
    });

    it('gives a person holding both roles the office\'s Material Issues on their own Material Request, and the Requester\'s when material-request:view is denied', async () => {
      const both = await api.actor('both_issue_read', 'REQUESTER');
      await api.pool.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'SUPPLY_OFFICER')`, [both.id]);
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const store = await inSheetsFor(requestable, `กระดาษ (คลัง) ${crypto.randomUUID().slice(0, 8)}`, '5000');
      const { id, itemId } = await allowedFor(requestable, '2', [[store, '2']], both);
      const { material_issue_id: issueId } = await issued(id, [[itemId, store, '1']], { extra: { note: 'หมายเหตุ' } });
      const page = await issuePageOf(issueId);

      expect((await requestOf(id, both)).material_issues).toEqual([page]);
      const denied = await withCapabilityAnswer(api.app, 'material-request:view', async () => false, () => requestOf(id, both));
      expect(denied.material_issues).toEqual([requesterPartOf(page)]);
    });

    it('answers a decide and a revise with the Material Request page holding its Material Issues', async () => {
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const other = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const store = await inSheetsFor(requestable, `กระดาษ (คลัง) ${crypto.randomUUID().slice(0, 8)}`, '5000');
      // A Requestable Material is asked for only while it has a current Compatible Stock Material.
      expect((await add(other, store)).statusCode).toBe(200);
      const { material_request_id: id } = await created([item(requestable, '2'), item(other, '1')]);
      const [itemId, otherItemId] = (await requestOf(id)).requested_items.map(({ id: requested }: { id: string }) => requested);
      expect((await allow(id, itemId, [[store, '2']])).statusCode).toBe(200);
      const { material_issue_id: issueId } = await issued(id, [[itemId, store, '1']]);
      const page = await issuePageOf(issueId);

      const decided = await decide(id, otherItemId, { outcome: 'DENIED', reason: 'ไม่มีในคลัง' });

      expect(decided.statusCode).toBe(200);
      expect(decided.json().material_issues).toEqual([page]);
      const revised = await reviseAllow(id, otherItemId, [[store, '1']]);
      expect(revised.statusCode).toBe(200);
      expect(revised.json().material_issues).toEqual([page]);
    });
  });

  describe('The movement list of a Stock Material (Q19, Q24, MSL-04; #306 R5)', () => {
    it('gives a จ่ายวัสดุ row the Material Issue\'s id for a holder of material-request:view, and its Issue Number alone to the Read-only User, to a Supply Officer whose material-request:view is denied, and fails closed when the lookup fails', async () => {
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const stockMaterial = await inSheetsFor(requestable, `กระดาษ (คลัง) ${crypto.randomUUID().slice(0, 8)}`, '5000');
      const { id, itemId } = await allowedFor(requestable, '2', [[stockMaterial, '2']]);
      const { material_issue_id: issueId, issue_number: issueNumber } = await issued(id, [[itemId, stockMaterial, '1']]);
      const issueRowOf = async (actor: Actor) => {
        const res = await api.get(actor, `/stock-materials/${stockMaterial}/stock-movements`);
        expect(res.statusCode).toBe(200);
        // The Material Receipt that brought the stock in, then the Material Issue that took 500 แผ่น out.
        expect(res.json().items.map(({ kind }: { kind: string }) => kind)).toEqual(['MATERIAL_RECEIPT', 'MATERIAL_ISSUE']);
        return res.json().items[1];
      };

      expect(await issueRowOf(officer)).toMatchObject({ kind: 'MATERIAL_ISSUE', base_quantity: '-500', balance: '4500', source: { kind: 'MATERIAL_ISSUE', id: issueId, number: issueNumber } });
      expect((await issueRowOf(admin)).source).toEqual({ kind: 'MATERIAL_ISSUE', id: issueId, number: issueNumber });
      expect((await issueRowOf(readonly)).source).toEqual({ kind: 'MATERIAL_ISSUE', id: null, number: issueNumber });
      const denied = await withCapabilityAnswer(api.app, 'material-request:view', async () => false, () => issueRowOf(officer));
      expect(denied.source).toEqual({ kind: 'MATERIAL_ISSUE', id: null, number: issueNumber });
      // The Material Receipt row keeps its id for everyone.
      const receiptRow = (await api.get(readonly, `/stock-materials/${stockMaterial}/stock-movements`)).json().items[0];
      expect(receiptRow.source).toEqual({ kind: 'MATERIAL_RECEIPT', id: expect.stringMatching(UUID), number: expect.stringMatching(/^\d+$/) });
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
      expect(failed.body).not.toContain(issueId);
    });
  });

  describe('A Material Issue\'s page (Q19, P7; #306 R2)', () => {
    it('gives its Issue Number, Issue Date, Material Request, Requester, ผู้รับวัสดุ, note, who recorded it and when, and each Issue Line with its Requested Item, Stock Material, the quantity and Unit handed over, the Request Unit quantity and the Base Quantity', async () => {
      const paper = `กระดาษ ${crypto.randomUUID().slice(0, 8)}`;
      const store = `กระดาษ (คลัง) ${crypto.randomUUID().slice(0, 8)}`;
      const requestable = await requestableIn(ream, paper, { wholeNumberOnly: false });
      const stockMaterial = await inSheetsFor(requestable, store, '5000');
      const { id, requestNumber, itemId } = await allowedFor(requestable, '5', [[stockMaterial, '5']]);
      const recordedAfter = Date.now();
      const { material_issue_id: issueId, issue_number: issueNumber } = await issued(id, [[itemId, stockMaterial, '2.5']], {
        extra: { recipient_name: 'ผู้รับแทนฝ่ายธุรการ', note: 'ส่งพร้อมใบนำส่ง' },
      });

      const res = await api.get(officer, `/material-issues/${issueId}`);

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        id: issueId,
        issue_number: issueNumber,
        issue_date: today(),
        material_request_id: id,
        request_number: requestNumber,
        requested_by: requester.id,
        requested_by_username: 'requester_issue_read',
        recipient_name: 'ผู้รับแทนฝ่ายธุรการ',
        note: 'ส่งพร้อมใบนำส่ง',
        recorded_by: officer.id,
        recorded_by_username: 'officer_issue_read',
        recorded_at: expect.any(String),
        lines: [
          {
            id: expect.stringMatching(UUID),
            position: 0,
            requested_item_id: itemId,
            requestable_material_name: paper,
            request_unit: { unit_id: ream, name: 'รีม' },
            stock_material_id: stockMaterial,
            stock_material_name: store,
            quantity: '2.5',
            unit: { unit_id: ream, name: 'รีม' },
            request_unit_quantity: '2.5',
            base_quantity: '1250',
            base_unit: { unit_id: sheet, name: 'แผ่น' },
            // F012-T3 (#307 R11): planned, so not "จ่ายต่างจากแผน".
            is_off_plan: false,
            // F013-T6 (#338 R11): in effect.
            is_voided: false,
            voided: null,
          },
        ],
        // F013-T6 (#338 R11): in effect at its first version, with its RECORDED entry.
        is_voided: false,
        version: 1,
        history: [{ version: 1, kind: 'RECORDED', reason: null, recorded_by: officer.id, recorded_by_username: 'officer_issue_read', recorded_at: res.json().recorded_at }],
        // F013-T2 (#334 R5): the Supply Officer is offered "รับคืนวัสดุ" on it; F013-T6 (#338 R11): and "ยกเลิกรายการ";
        // F013-T7 (#339 R13): and "แก้ไขรายการที่บันทึกผิด".
        can_return: true,
        can_void: true,
        can_correct: true,
      });
      expect(Date.parse(res.json().recorded_at)).toBeGreaterThanOrEqual(recordedAfter - 1000);
      expect(new Date(res.json().recorded_at).toISOString()).toBe(res.json().recorded_at);
    });
  });

  describe('Authorization and failure (Q5, Q24, P9; #306 R6)', () => {
    it('answers the list and the page only to the holders of material-request:view, refusing the five other roles, the Requester on their own Material Issue, anyone without a session, and a Supply Officer whose material-request:view is denied, and fails closed when the lookup fails', async () => {
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const stockMaterial = await inSheetsFor(requestable, `กระดาษ (คลัง) ${crypto.randomUUID().slice(0, 8)}`, '5000');
      const { id, itemId } = await allowedFor(requestable, '2', [[stockMaterial, '2']]);
      const { material_issue_id: issueId } = await issued(id, [[itemId, stockMaterial, '1']]);
      const reads = [(actor: Actor) => api.get(actor, '/material-issues'), (actor: Actor) => api.get(actor, `/material-issues/${issueId}`)];
      const others = await Promise.all(
        (['READ_ONLY', 'ASSET_CUSTODIAN', 'VERIFICATION_STAFF', 'SYSTEM_MAINTAINER', 'REQUESTER'] as const).map((role) => api.actor(`issue_read_${role.toLowerCase()}`, role))
      );

      for (const read of reads) {
        expect((await read(officer)).statusCode).toBe(200);
        expect((await read(admin)).statusCode).toBe(200);
        // The Requester who made the Material Request reads its Material Issues only on its page.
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
      }
      for (const url of ['/material-issues', `/material-issues/${issueId}`]) {
        const anonymous = await api.app.inject({ method: 'GET', url });
        expect([401, 403]).toContain(anonymous.statusCode);
      }
      // Another Requester finds no Material Request to read its Material Issues on (#202 P5).
      const stranger = others[others.length - 1];
      const notTheirs = await api.get(stranger, `/material-requests/${id}`);
      expect(notTheirs.statusCode).toBe(404);
      expect(notTheirs.json()).toMatchObject({ code: 'NOT_FOUND', message: 'Material Request not found' });
    });

    it('answers 404 for an id with no Material Issue and 400 for one that is not a UUID', async () => {
      const missing = await api.get(officer, `/material-issues/${crypto.randomUUID()}`);
      expect(missing.statusCode).toBe(404);
      expect(missing.json()).toMatchObject({ code: 'NOT_FOUND', message: 'Material Issue not found' });
      const notUuid = await api.get(officer, '/material-issues/abc');
      expect(notUuid.statusCode).toBe(400);
      expect(notUuid.json()).toMatchObject({ code: 'INVALID_ID', message: 'Material Issue ID must be a valid UUID string' });
    });
  });
});
