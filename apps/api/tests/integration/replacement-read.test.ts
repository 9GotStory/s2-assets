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
import { replacementHelpers } from './support/replacement-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';

const DAY = 86_400_000;

// F013-T5 (#337, #332): what the office and the Requester read of Replacements (จ่ายทดแทน): the form of a Material Return
// (R7), a Replacement's page in one snapshot (R10), ทดแทนแล้ว and the Replacements on a Material Request's page, and
// "จ่ายทดแทน" on a Material Return's page (R11, SQ6), and who may read and write them (R15, Q17).
describe('Replacement reads and permissions (Seam A - F013-T5)', () => {
  let api: ApiHarness;
  let requester: Actor;
  let officer: Actor;
  let readonly: Actor;
  let admin: Actor;
  let ream: string;
  const clock = () => new Date(Date.now() + 10 * DAY);
  const today = () => bangkokDate(clock());
  const daysBefore = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) - days * DAY).toISOString().slice(0, 10);

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const { item, created, requestOf, allow } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
  const { requestableIn, add, end } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));
  const receipts = materialReceiptHelpers(() => ({ api, officer, reader: readonly }));
  const { issued } = materialIssueHelpers(() => ({ api, officer, issueDate: daysBefore(today(), 8) }));
  const { givenBack, takenBack, returnContextOf, materialReturnOf, voidReturn } = materialReturnHelpers(() => ({ api, officer, returnDate: daysBefore(today(), 5) }));
  const { replace, replaced, replacementContextOf, replacementOf, voidReplacement } = replacementHelpers(() => ({ api, officer, replacementDate: today() }));
  const { whileWriting, untilWaitingOnTable } = lockHelpers(() => ({ api }));

  // A Stock Material named `name`, a Compatible Stock Material of `requestable` in รีม, with `stock` received: its id.
  const stocked = async (requestable: string, stock: string | null, name?: string) => {
    const stockMaterial = await materials.created({ ...(name === undefined ? {} : { name }), base_unit: { unit_id: ream, whole_number_only: false } });
    expect((await add(requestable, stockMaterial)).statusCode).toBe(200);
    if (stock !== null) {
      await receipts.received([receipts.line(stockMaterial, ream, stock)]);
    }
    return stockMaterial;
  };

  // A Material Request asking `asked` of `requestable`, all handed over from `stockMaterial`, then a Material Return of
  // `usable` Usable and `unusable` ใช้ต่อไม่ได้: its id, the Requested Item's, the Material Return's and its lines'.
  const returned = async (requestable: string, stockMaterial: string, asked: string, usable: string | null, unusable: string) => {
    const { material_request_id: id } = await created([item(requestable, asked)]);
    const itemId = (await requestOf(id)).requested_items[0].id as string;
    expect((await allow(id, itemId, [[stockMaterial, asked]])).statusCode).toBe(200);
    await issued(id, [[itemId, stockMaterial, asked]]);
    const issueLineId = (await returnContextOf(id)).issue_lines[0].id as string;
    const lines: [string, boolean, string, string][] = [...(usable === null ? [] : [[issueLineId, true, usable, ream] as [string, boolean, string, string]]), [issueLineId, false, unusable, ream]];
    const { material_return_id: returnId, return_number: returnNumber } = await givenBack(id, lines);
    const returnLines = (await materialReturnOf(returnId)).lines.map(({ id: lineId }: any) => lineId as string) as string[];
    return { id, itemId, returnId, returnNumber, returnLines, unusableLine: returnLines.at(-1)! };
  };

  beforeAll(async () => {
    api = await startApiHarness({ clock });
    requester = await api.actor('requester_replacement_read', 'REQUESTER');
    officer = await api.actor('officer_replacement_read', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_replacement_read', 'READ_ONLY');
    admin = await api.actor('admin_replacement_read', 'ADMINISTRATOR');
    ream = await materials.unitNamed('รีม');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  describe('The form (R7)', () => {
    it('gives each Unusable Return Line in effect with its Replaceable, and its Stock Materials: the one that came back first, then the current Compatible ones by name, Inactive too, each with its Current Stock and active Units, at the Material Request\'s version and today', async () => {
      const tag = crypto.randomUUID().slice(0, 6);
      const requestable = await requestableIn(ream);
      const came = await stocked(requestable, '10', `ค กระดาษ ${tag}`);
      const later = await stocked(requestable, null, `ข กระดาษ ${tag}`);
      const earlier = await stocked(requestable, '3', `ก กระดาษ ${tag}`);
      const ended = await stocked(requestable, '3', `ง กระดาษ ${tag}`);
      const { id, itemId, returnId, returnNumber, unusableLine } = await returned(requestable, came, '5', '1', '3');
      expect((await end(requestable, ended)).statusCode).toBe(200);
      expect((await materials.inactivate(earlier, { expected_version: (await materials.materialOf(earlier)).version })).statusCode).toBe(200);
      await replaced(returnId, [[unusableLine, came, '1', ream]]);
      const request = await requestOf(id, officer);
      const inReams = { unit_id: ream, name: 'รีม' };
      const units = [{ unit_id: ream, name: 'รีม', conversion_factor: '1', whole_number_only: false, is_base: true }];
      const offered = (stockMaterial: string, name: string, figures: Record<string, unknown>) => ({ id: stockMaterial, name, base_unit: inReams, units, ...figures });

      const context = await replacementContextOf(returnId);

      expect(context).toEqual({
        material_return_id: returnId,
        return_number: returnNumber,
        return_date: daysBefore(today(), 5),
        material_request_id: id,
        request_number: request.request_number,
        version: request.version,
        is_voided: false,
        today: today(),
        lines: [
          {
            id: unusableLine,
            position: 1,
            requested_item_id: itemId,
            requestable_material_name: request.requested_items[0].requestable_material_name,
            request_unit: inReams,
            returned_stock_material: { id: came, name: `ค กระดาษ ${tag}`, is_active: true },
            quantity: '3',
            unit: inReams,
            request_unit_quantity: '3',
            replaceable: '2',
            stock_materials: [
              // 10 received, 5 handed over, 1 back Usable, 1 handed out in place.
              offered(came, `ค กระดาษ ${tag}`, { is_active: true, is_returned: true, current_stock: '5' }),
              offered(earlier, `ก กระดาษ ${tag}`, { is_active: false, is_returned: false, current_stock: '3' }),
              offered(later, `ข กระดาษ ${tag}`, { is_active: true, is_returned: false, current_stock: null }),
            ],
          },
        ],
      });
    });

    it('offers each line its own Stock Materials: one that came back in a Stock Material whose compatibility ended offers it on that line alone', async () => {
      const requestable = await requestableIn(ream);
      const came = await stocked(requestable, '10');
      const ended = await stocked(requestable, '10');
      const { material_request_id: id } = await created([item(requestable, '4')]);
      const itemId = (await requestOf(id)).requested_items[0].id as string;
      expect((await allow(id, itemId, [[came, '2'], [ended, '2']])).statusCode).toBe(200);
      await issued(id, [
        [itemId, came, '2'],
        [itemId, ended, '2'],
      ]);
      const issueLines = (await returnContextOf(id)).issue_lines.map(({ id: lineId }: any) => lineId as string);
      const { material_return_id: returnId } = await givenBack(
        id,
        issueLines.map((lineId: string) => [lineId, false, '1', ream] as [string, boolean, string, string])
      );
      expect((await end(requestable, ended)).statusCode).toBe(200);

      const context = await replacementContextOf(returnId);

      const offeredOn = Object.fromEntries(context.lines.map((line: any) => [line.returned_stock_material.id, line.stock_materials.map(({ id: offered }: any) => offered)]));
      expect(offeredOn).toEqual({ [came]: [came], [ended]: [ended, came] });
    });

    it('gives no line for a Material Return without a Material Request, or voided, or whose Unusable line alone is voided, and 404 for no Material Return', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { material_return_id: looseId } = await takenBack('คืนจากงานก่อนใช้ระบบ', [[stockMaterial, false, '1', ream]]);
      expect(await replacementContextOf(looseId)).toMatchObject({ material_request_id: null, request_number: null, version: null, is_voided: false, lines: [] });
      const { returnId } = await returned(requestable, stockMaterial, '2', null, '1');
      expect((await voidReturn(returnId)).statusCode).toBe(200);
      expect(await replacementContextOf(returnId)).toMatchObject({ is_voided: true, lines: [] });
      // In effect by its Usable line, its Unusable line voided: nothing to replace.
      const kept = await returned(requestable, stockMaterial, '3', '1', '1');
      expect((await voidReturn(kept.returnId, { lineIds: [kept.unusableLine] })).statusCode).toBe(200);
      expect(await replacementContextOf(kept.returnId)).toMatchObject({ is_voided: false, lines: [] });
      // Its page offers no "จ่ายทดแทน" either (R11).
      expect((await materialReturnOf(kept.returnId)).can_replace).toBe(false);
      const missing = await api.get(officer, `/material-returns/${crypto.randomUUID()}/replacement-context`);
      expect(missing.statusCode).toBe(404);
      expect(missing.json()).toMatchObject({ code: 'NOT_FOUND', message: 'Material Return not found' });
      const notUuid = await api.get(officer, '/material-returns/abc/replacement-context');
      expect(notUuid.statusCode).toBe(400);
      expect(notUuid.json()).toMatchObject({ code: 'INVALID_ID', message: 'Material Return ID must be a valid UUID string' });
    });
  });

  describe('A Material Request\'s page and a Material Return\'s page (R11, SQ6)', () => {
    it('gives every reader ทดแทนแล้ว, the office each Replacement whole, and the Requester only its number, date, ผู้รับวัสดุ and what was handed out, struck through when voided', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { name: stockMaterialName } = await materials.materialOf(stockMaterial);
      const { id, itemId, returnId, unusableLine } = await returned(requestable, stockMaterial, '4', null, '2');
      const { replacement_id: replacementId, replacement_number: replacementNumber } = await replaced(returnId, [[unusableLine, stockMaterial, '1.5', ream]], {
        reason: 'แตกระหว่างใช้',
        extra: { recipient_name: 'สมหญิง', note: 'ส่งที่ห้องธุรการ' },
      });

      const own = await requestOf(id, requester);
      expect(own.requested_items[0].replaced_quantity).toBe('1.5');
      expect(own.history.at(-1)).toMatchObject({ kind: 'REPLACEMENT_ISSUED', replacement_number: replacementNumber, requested_item_ids: [itemId] });
      const line = { requested_item_id: itemId, stock_material_name: stockMaterialName, quantity: '1.5', unit: { unit_id: ream, name: 'รีม' } };
      expect(own.replacements).toEqual([{ replacement_number: replacementNumber, replacement_date: today(), recipient_name: 'สมหญิง', is_voided: false, lines: [{ ...line, is_voided: false }] }]);
      expect(JSON.stringify(own.replacements)).not.toMatch(/แตกระหว่างใช้|ส่งที่ห้องธุรการ|base_quantity|stock_material_id|recorded_by|"id"/);
      // The office's part goes by material-request:view, which the Administrator holds without material-issue:record.
      for (const reader of [officer, admin]) {
        const page = await requestOf(id, reader);
        expect(page.requested_items[0].replaced_quantity).toBe('1.5');
        expect(page.replacements).toEqual([await replacementOf(replacementId).then(({ material_request_id: _r, request_number: _n, requested_by: _b, requested_by_username: _u, version: _v, can_void: _c, history: _h, ...detail }) => detail)]);
      }
      // A จ่ายทดแทน Stock Movement names the Replacement with its id for a holder of material-request:view alone.
      const movementOf = async (reader: Actor) => (await api.get(reader, `/stock-materials/${stockMaterial}/stock-movements?limit=100`)).json().items.at(-1);
      expect(await movementOf(officer)).toMatchObject({ kind: 'REPLACEMENT', source: { kind: 'REPLACEMENT', id: replacementId, number: replacementNumber } });
      expect(await movementOf(readonly)).toMatchObject({ kind: 'REPLACEMENT', source: { kind: 'REPLACEMENT', id: null, number: replacementNumber } });

      expect((await voidReplacement(replacementId)).statusCode).toBe(200);

      const after = await requestOf(id, requester);
      expect(after.requested_items[0].replaced_quantity).toBe('0');
      expect(after.replacements).toEqual([{ replacement_number: replacementNumber, replacement_date: today(), recipient_name: 'สมหญิง', is_voided: true, lines: [{ ...line, is_voided: true }] }]);
    });

    it('offers "จ่ายทดแทน" on a Material Return\'s page only to a holder of material-issue:record, while it is in effect, of a Material Request, with an Unusable line not yet replaced in full, failing closed', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { returnId, unusableLine } = await returned(requestable, stockMaterial, '4', '1', '1');
      const canReplace = async (actor: Actor = officer) => (await materialReturnOf(returnId, actor)).can_replace;

      expect(await canReplace()).toBe(true);
      expect(await canReplace(admin)).toBe(false);
      expect((await withCapabilityAnswer(api.app, 'material-issue:record', async () => false, () => materialReturnOf(returnId))).can_replace).toBe(false);
      const { replacement_id: replacementId } = await replaced(returnId, [[unusableLine, stockMaterial, '1', ream]]);
      expect(await canReplace()).toBe(false);
      expect((await voidReplacement(replacementId)).statusCode).toBe(200);
      expect(await canReplace()).toBe(true);
      expect((await voidReturn(returnId)).statusCode).toBe(200);
      expect(await materialReturnOf(returnId)).toMatchObject({ is_voided: true, can_replace: false });

      // A Material Return without a Material Request with an Unusable line, and one of Usable lines alone.
      const { material_return_id: looseId } = await takenBack('คืนจากงานก่อนใช้ระบบ', [[stockMaterial, false, '1', ream]]);
      expect((await materialReturnOf(looseId)).can_replace).toBe(false);
      const { id: usableRequest } = await returned(requestable, stockMaterial, '2', null, '1');
      const usableIssueLine = (await returnContextOf(usableRequest)).issue_lines[0].id as string;
      const { material_return_id: usableId } = await givenBack(usableRequest, [[usableIssueLine, true, '0.5', ream]]);
      expect((await materialReturnOf(usableId)).can_replace).toBe(false);
    });
  });

  describe("A Replacement's page (R10)", () => {
    // Every table the page reads after its header is read by its lines too, so the write that commits while the page
    // waits is a rename of a line's Stock Material, as the Material Return page's test writes it.
    it('reads its page in one snapshot: a rename that commits while the page is being read shows nowhere on it', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10', 'กระดาษ ทดแทน snapshot ชื่อเดิม');
      const { returnId, unusableLine } = await returned(requestable, stockMaterial, '2', null, '1');
      const { replacement_id: replacementId } = await replaced(returnId, [[unusableLine, stockMaterial, '1', ream]]);
      const before = await replacementOf(replacementId);

      const [page] = await whileWriting(
        { sql: 'LOCK TABLE units IN ACCESS EXCLUSIVE MODE', params: [] },
        () => [api.get(officer, `/replacements/${replacementId}`)],
        async () => {
          await untilWaitingOnTable('units');
          await api.pool.query('UPDATE stock_materials SET name = $2, version = version + 1 WHERE id = $1', [stockMaterial, 'กระดาษ ทดแทน snapshot ชื่อใหม่']);
        }
      );

      expect(page.statusCode, page.body).toBe(200);
      expect(page.json()).toEqual(before);
      expect((await replacementOf(replacementId)).lines[0].stock_material_name).toBe('กระดาษ ทดแทน snapshot ชื่อใหม่');
    });
  });

  describe('Permissions (R15, Q17, P7)', () => {
    const roles = ['READ_ONLY', 'ASSET_CUSTODIAN', 'VERIFICATION_STAFF', 'SYSTEM_MAINTAINER', 'REQUESTER'] as const;
    const forbidden = (res: { statusCode: number; json: () => any }) => {
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
    };
    const failedClosed = (res: { statusCode: number; json: () => any }) => {
      expect(res.statusCode).toBe(500);
      expect(res.json().error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected internal server error occurred.' });
    };
    const lookupFails = async () => {
      throw new Error('lookup failed');
    };

    it('records a Replacement and reads its form only for the holder of material-issue:record with the CSRF token, refusing the six other roles and anyone without a session, failing closed, writing nothing', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id, returnId, unusableLine } = await returned(requestable, stockMaterial, '2', null, '1');
      const others = [admin, requester, ...(await Promise.all(roles.map((role) => api.actor(`replacement_write_${role.toLowerCase()}`, role))))];
      const before = { request: await requestOf(id, officer), stock: await materials.materialOf(stockMaterial) };
      const version = before.request.version;
      const lines: [string, string, string, string][] = [[unusableLine, stockMaterial, '1', ream]];
      const body = { expected_version: version, replacement_date: today(), reason: 'ชำรุด', lines: [{ material_return_line_id: unusableLine, stock_material_id: stockMaterial, quantity: '1', unit_id: ream }] };

      for (const other of others) {
        forbidden(await replace(returnId, lines, { version, actor: other }));
        forbidden(await api.get(other, `/material-returns/${returnId}/replacement-context`));
      }
      const url = `/material-returns/${returnId}/replacements`;
      const anonymous = await api.app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json', 'x-retry-token': crypto.randomUUID() }, payload: body });
      expect([401, 403]).toContain(anonymous.statusCode);
      const anonymousRead = await api.app.inject({ method: 'GET', url: `/material-returns/${returnId}/replacement-context` });
      expect([401, 403]).toContain(anonymousRead.statusCode);
      const withoutCsrf = await api.app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json', 'x-retry-token': crypto.randomUUID(), cookie: officer.cookie }, payload: body });
      expect(withoutCsrf.statusCode).toBe(403);
      forbidden(await withCapabilityAnswer(api.app, 'material-issue:record', async () => false, () => replace(returnId, lines, { version })));
      failedClosed(await withCapabilityAnswer(api.app, 'material-issue:record', lookupFails, () => replace(returnId, lines, { version })));
      forbidden(await withCapabilityAnswer(api.app, 'material-issue:record', async () => false, () => api.get(officer, `/material-returns/${returnId}/replacement-context`)));
      failedClosed(await withCapabilityAnswer(api.app, 'material-issue:record', lookupFails, () => api.get(officer, `/material-returns/${returnId}/replacement-context`)));
      expect({ request: await requestOf(id, officer), stock: await materials.materialOf(stockMaterial) }).toEqual(before);
      const context = await api.get(officer, `/material-returns/${returnId}/replacement-context`);
      expect(context.statusCode).toBe(200);
      expect(context.headers['cache-control']).toBe('no-store');
      expect((await replace(returnId, lines, { version })).statusCode).toBe(201);
    });

    it('voids a Replacement only for the holder of material-issue:record with the CSRF token, and shows its page to a holder of material-request:view, offering "ยกเลิกรายการ" to the first alone, failing closed', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { returnId, unusableLine } = await returned(requestable, stockMaterial, '2', null, '1');
      const { replacement_id: replacementId } = await replaced(returnId, [[unusableLine, stockMaterial, '1', ream]]);
      const others = await Promise.all(roles.map((role) => api.actor(`replacement_void_${role.toLowerCase()}`, role)));
      const before = await replacementOf(replacementId);
      const url = `/replacements/${replacementId}/void`;
      const body = { expected_version: 1, reason: 'บันทึกผิด' };

      for (const other of [admin, ...others]) {
        forbidden(await voidReplacement(replacementId, { version: 1, actor: other }));
      }
      for (const other of others) {
        forbidden(await api.get(other, `/replacements/${replacementId}`));
      }
      const anonymous = await api.app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json', 'x-retry-token': crypto.randomUUID() }, payload: body });
      expect([401, 403]).toContain(anonymous.statusCode);
      const anonymousRead = await api.app.inject({ method: 'GET', url: `/replacements/${replacementId}` });
      expect([401, 403]).toContain(anonymousRead.statusCode);
      const withoutCsrf = await api.app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json', 'x-retry-token': crypto.randomUUID(), cookie: officer.cookie }, payload: body });
      expect(withoutCsrf.statusCode).toBe(403);
      forbidden(await withCapabilityAnswer(api.app, 'material-issue:record', async () => false, () => voidReplacement(replacementId, { version: 1 })));
      failedClosed(await withCapabilityAnswer(api.app, 'material-issue:record', lookupFails, () => voidReplacement(replacementId, { version: 1 })));
      forbidden(await withCapabilityAnswer(api.app, 'material-request:view', async () => false, () => api.get(officer, `/replacements/${replacementId}`)));
      failedClosed(await withCapabilityAnswer(api.app, 'material-request:view', lookupFails, () => api.get(officer, `/replacements/${replacementId}`)));
      expect((await withCapabilityAnswer(api.app, 'material-issue:record', async () => false, () => replacementOf(replacementId))).can_void).toBe(false);
      failedClosed(await withCapabilityAnswer(api.app, 'material-issue:record', lookupFails, () => api.get(officer, `/replacements/${replacementId}`)));
      expect(await replacementOf(replacementId)).toEqual(before);
      expect(before.can_void).toBe(true);
      const adminPage = await api.get(admin, `/replacements/${replacementId}`);
      expect(adminPage.statusCode).toBe(200);
      expect(adminPage.headers['cache-control']).toBe('no-store');
      expect(adminPage.json()).toEqual({ ...before, can_void: false });

      expect((await voidReplacement(replacementId, { version: 1 })).statusCode).toBe(200);
      expect((await replacementOf(replacementId)).can_void).toBe(false);
    });
  });
});
