import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { withCapabilityAnswer } from './support/capability-helpers.ts';
import { lockHelpers } from './support/lock-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialReceiptHelpers } from './support/material-receipt-helpers.ts';
import { stockAdjustmentHelpers } from './support/stock-adjustment-helpers.ts';

const DAY = 86_400_000;

// F013-T8 (#340): the "ปรับยอดวัสดุ" list and a Stock Adjustment's page, which every holder of material:view reads (Q17,
// Q19, P7), through the composed application with real PostgreSQL (Seam A; start decision 7937158409, R11, R16).
describe('Stock Adjustment reads (Seam A - F013-T8)', () => {
  let api: ApiHarness;
  let officer: Actor;
  let admin: Actor;
  let readonly: Actor;
  let ream: string;
  let pack: string;
  const today = () => bangkokDate(new Date());
  const daysBefore = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) - days * DAY).toISOString().slice(0, 10);

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const receipts = materialReceiptHelpers(() => ({ api, officer, reader: readonly }));
  const { adjusted, stockAdjustmentOf, voided } = stockAdjustmentHelpers(() => ({ api, officer, adjustmentDate: today() }));
  const { whileWriting, untilWaitingOnTable } = lockHelpers(() => ({ api }));

  // A Stock Material counted in รีม, with ห่อ of 2 รีม as an Alternate Unit, and 10 รีม received: its id and name.
  const stocked = async () => {
    const name = `กระดาษ ${crypto.randomUUID().slice(0, 8)}`;
    const id = await materials.created({ name, base_unit: { unit_id: ream, whole_number_only: false }, alternate_units: [{ unit_id: pack, conversion_factor: '2', whole_number_only: false }] });
    await receipts.received([receipts.line(id, ream, '10')]);
    return { id, name };
  };

  const lookupFails = async () => {
    throw new Error('lookup failed');
  };
  const expectFailedClosed = (res: { statusCode: number; json: () => any }) => {
    expect(res.statusCode).toBe(500);
    expect(res.json().error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected internal server error occurred.' });
  };

  beforeAll(async () => {
    api = await startApiHarness();
    officer = await api.actor('officer_adjustment_read', 'SUPPLY_OFFICER');
    admin = await api.actor('admin_adjustment_read', 'ADMINISTRATOR');
    readonly = await api.actor('readonly_adjustment_read', 'READ_ONLY');
    ream = await materials.unitNamed('รีม');
    pack = await materials.unitNamed('ห่อ');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  describe('The "ปรับยอดวัสดุ" list (Q19, P7; R11)', () => {
    it('lists every Stock Adjustment a page at a time, by Adjustment Number largest first whatever its date, each with its date, reason, number of lines, who recorded it and whether it is voided', async () => {
      const before = (await api.get(officer, '/stock-adjustments')).json().total_count as number;
      const material = await stocked();
      const other = await stocked();
      // Three recorded in turn: the last is dated the day before the other two, and the second is voided as a whole. The
      // Adjustment Number is unique (stock_adjustments_adjustment_number_key), so no two rows tie on the order.
      const first = await adjusted(
        [
          [material.id, 'DECREASE', '1', ream],
          [other.id, 'INCREASE', '1', pack],
        ],
        { reason: 'ตรวจนับประจำเดือน' }
      );
      const second = await adjusted([[material.id, 'DECREASE', '2', ream]], { reason: 'บันทึกผิด' });
      await voided(second.stock_adjustment_id);
      const yesterday = daysBefore(today(), 1);
      const third = await adjusted([[other.id, 'DECREASE', '1', ream]], { reason: 'ชำรุดจากน้ำรั่ว', date: yesterday });
      const row = (adjustment: { stock_adjustment_id: string; adjustment_number: string }) => ({
        id: adjustment.stock_adjustment_id,
        adjustment_number: adjustment.adjustment_number,
        recorded_by: officer.id,
        recorded_by_username: 'officer_adjustment_read',
      });

      const top = await api.get(officer, '/stock-adjustments?limit=2');
      const next = await api.get(officer, '/stock-adjustments?limit=2&offset=2');

      expect(top.statusCode).toBe(200);
      expect(top.headers['cache-control']).toBe('no-store');
      expect(top.json()).toEqual({
        items: [
          { ...row(third), adjustment_date: yesterday, reason: 'ชำรุดจากน้ำรั่ว', line_count: 1, is_voided: false },
          { ...row(second), adjustment_date: today(), reason: 'บันทึกผิด', line_count: 1, is_voided: true },
        ],
        limit: 2,
        offset: 0,
        total_count: before + 3,
        has_more: true,
        can_record: true,
      });
      expect(next.statusCode).toBe(200);
      expect(next.json()).toMatchObject({ limit: 2, offset: 2, total_count: before + 3, has_more: before + 3 > 4 });
      expect(next.json().items[0]).toEqual({ ...row(first), adjustment_date: today(), reason: 'ตรวจนับประจำเดือน', line_count: 2, is_voided: false });
      // With no limit, a page of 25 from the first.
      const whole = await api.get(readonly, '/stock-adjustments');
      expect(whole.json()).toMatchObject({ limit: 25, offset: 0, total_count: before + 3 });
      expect(whole.json().items.slice(0, 3).map(({ id }: { id: string }) => id)).toEqual([third.stock_adjustment_id, second.stock_adjustment_id, first.stock_adjustment_id]);
      // A page past the end still says how many there are.
      const past = await api.get(officer, `/stock-adjustments?offset=${before + 3}`);
      expect(past.json()).toEqual({ items: [], limit: 25, offset: before + 3, total_count: before + 3, has_more: false, can_record: true });
    });

    it('takes no filter and refuses a page it cannot read', async () => {
      const filtered = await api.get(officer, '/stock-adjustments?state=voided');
      expect(filtered.statusCode).toBe(400);
      expect(filtered.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: 'Invalid query: query: Unrecognized key: "state"' });
      const tooMany = await api.get(officer, '/stock-adjustments?limit=101');
      expect(tooMany.statusCode).toBe(400);
      expect(tooMany.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: 'Invalid query: limit: must be between 1 and 100' });
    });

    it('tells the list\'s reader whether they may record one: the holder of material:manage alone, not the Administrator, the Read-only User nor a Supply Officer whose material:manage is denied, and fails closed when the lookup fails', async () => {
      await adjusted([[(await stocked()).id, 'DECREASE', '1', ream]]);
      const officerList = (await api.get(officer, '/stock-adjustments?limit=1')).json();
      expect(officerList.can_record).toBe(true);
      expect((await api.get(admin, '/stock-adjustments?limit=1')).json()).toEqual({ ...officerList, can_record: false });
      expect((await api.get(readonly, '/stock-adjustments?limit=1')).json()).toEqual({ ...officerList, can_record: false });
      const denied = await withCapabilityAnswer(api.app, 'material:manage', async () => false, () => api.get(officer, '/stock-adjustments?limit=1'));
      expect(denied.json()).toEqual({ ...officerList, can_record: false });
      const failed = await withCapabilityAnswer(api.app, 'material:manage', lookupFails, () => api.get(officer, '/stock-adjustments?limit=1'));
      expectFailedClosed(failed);
      expect(failed.body).not.toContain(officerList.items[0].id);
    });
  });

  describe('A Stock Adjustment\'s page (Q19, P7; R11)', () => {
    it('gives its Adjustment Number, date, reason, evidence note, who recorded it and when, its version, each Adjustment Line in its order with its Stock Material as it is now, เพิ่ม or ลด, the quantity and Unit and the signed Base Quantity, and its history', async () => {
      const spoiled = await stocked();
      const found = await stocked();
      const yesterday = daysBefore(today(), 1);
      const { stock_adjustment_id: id, adjustment_number: number } = await adjusted(
        [
          [spoiled.id, 'DECREASE', '1.5', pack],
          [found.id, 'INCREASE', '0.25', ream],
        ],
        { date: yesterday, reason: 'ตรวจนับประจำเดือน', extra: { evidence_note: 'บันทึกข้อความ ที่ 12/2569' } }
      );
      // After it is recorded, the first Stock Material is renamed and the second made Inactive: the page reads both as
      // they are now.
      const renamed = `กระดาษเปลี่ยนชื่อ ${crypto.randomUUID().slice(0, 8)}`;
      expect(
        (await materials.correct(spoiled.id, { expected_version: (await materials.materialOf(spoiled.id)).version, name: renamed, brand_id: null, model: null, specification: null, reason: 'สะกดผิด', explicit_continuation: true }))
          .statusCode
      ).toBe(200);
      expect((await materials.inactivate(found.id, { expected_version: (await materials.materialOf(found.id)).version })).statusCode).toBe(200);

      const res = await api.get(officer, `/stock-adjustments/${id}`);

      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      const page = res.json();
      expect(page).toEqual({
        id,
        adjustment_number: number,
        adjustment_date: yesterday,
        reason: 'ตรวจนับประจำเดือน',
        evidence_note: 'บันทึกข้อความ ที่ 12/2569',
        recorded_by: officer.id,
        recorded_by_username: 'officer_adjustment_read',
        recorded_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
        version: 1,
        is_voided: false,
        lines: [
          {
            id: expect.any(String),
            position: 0,
            stock_material_id: spoiled.id,
            stock_material_name: renamed,
            stock_material_is_active: true,
            direction: 'DECREASE',
            quantity: '1.5',
            unit: { unit_id: pack, name: 'ห่อ' },
            conversion_factor: '2',
            base_quantity: '-3',
            base_unit: { unit_id: ream, name: 'รีม' },
            is_voided: false,
            voided: null,
            cited_count: null,
          },
          {
            id: expect.any(String),
            position: 1,
            stock_material_id: found.id,
            stock_material_name: found.name,
            stock_material_is_active: false,
            direction: 'INCREASE',
            quantity: '0.25',
            unit: { unit_id: ream, name: 'รีม' },
            conversion_factor: '1',
            base_quantity: '0.25',
            base_unit: { unit_id: ream, name: 'รีม' },
            is_voided: false,
            voided: null,
            cited_count: null,
          },
        ],
        history: [{ version: 1, kind: 'RECORDED', reason: null, voided_line_ids: [], recorded_by: officer.id, recorded_by_username: 'officer_adjustment_read', recorded_at: page.recorded_at }],
        can_void: true,
      });
      // The list's row is the page's header.
      const { lines, evidence_note: _e, recorded_at: _a, version: _v, history: _h, can_void: _c, ...header } = page;
      expect((await api.get(officer, '/stock-adjustments?limit=1')).json().items[0]).toEqual({ ...header, line_count: lines.length });
    });

    it('offers "ยกเลิกรายการ" to the holder of material:manage alone while it is not voided: not to the Administrator, the Read-only User nor a Supply Officer whose material:manage is denied, and fails closed when the lookup fails', async () => {
      const { stock_adjustment_id: id } = await adjusted([[(await stocked()).id, 'DECREASE', '1', ream]]);
      const page = await stockAdjustmentOf(id);
      expect(page.can_void).toBe(true);

      expect(await stockAdjustmentOf(id, admin)).toEqual({ ...page, can_void: false });
      expect(await stockAdjustmentOf(id, readonly)).toEqual({ ...page, can_void: false });
      expect(await withCapabilityAnswer(api.app, 'material:manage', async () => false, () => stockAdjustmentOf(id))).toEqual({ ...page, can_void: false });
      const failed = await withCapabilityAnswer(api.app, 'material:manage', lookupFails, () => api.get(officer, `/stock-adjustments/${id}`));
      expectFailedClosed(failed);
      expect(failed.body).not.toContain(id);

      await voided(id);
      expect((await stockAdjustmentOf(id)).can_void).toBe(false);
      // A voided one asks no one whether they may void it.
      expect((await withCapabilityAnswer(api.app, 'material:manage', lookupFails, () => api.get(officer, `/stock-adjustments/${id}`))).statusCode).toBe(200);
    });

    it('answers the list and the page to the holders of material:view, the Supply Officer, the Administrator, the Read-only User and Verification Staff, refusing the three other roles, anyone without a session and a Supply Officer whose material:view is denied, and fails closed when the lookup fails', async () => {
      const { stock_adjustment_id: id } = await adjusted([[(await stocked()).id, 'DECREASE', '1', ream]]);
      const reads = [(actor: Actor) => api.get(actor, '/stock-adjustments'), (actor: Actor) => api.get(actor, `/stock-adjustments/${id}`)];
      const staff = await api.actor('adjustment_read_verification_staff', 'VERIFICATION_STAFF');
      const others = await Promise.all((['ASSET_CUSTODIAN', 'SYSTEM_MAINTAINER', 'REQUESTER'] as const).map((role) => api.actor(`adjustment_read_${role.toLowerCase()}`, role)));

      for (const read of reads) {
        for (const holder of [officer, admin, readonly, staff]) {
          expect((await read(holder)).statusCode).toBe(200);
        }
        for (const other of others) {
          const res = await read(other);
          expect(res.statusCode).toBe(403);
          expect(res.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
        }
        const denied = await withCapabilityAnswer(api.app, 'material:view', async () => false, () => read(officer));
        expect(denied.statusCode).toBe(403);
        expect(denied.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
        const failed = await withCapabilityAnswer(api.app, 'material:view', lookupFails, () => read(officer));
        expectFailedClosed(failed);
        expect(failed.body).not.toContain(id);
      }
      for (const url of ['/stock-adjustments', `/stock-adjustments/${id}`]) {
        const anonymous = await api.app.inject({ method: 'GET', url });
        expect(anonymous.statusCode).toBe(401);
      }
    });

    it('answers 404 for an id with no Stock Adjustment and 400 for one that is not a UUID', async () => {
      const missing = await api.get(officer, `/stock-adjustments/${crypto.randomUUID()}`);
      expect(missing.statusCode).toBe(404);
      expect(missing.json()).toMatchObject({ code: 'NOT_FOUND', message: 'Stock Adjustment not found' });
      const notUuid = await api.get(officer, '/stock-adjustments/abc');
      expect(notUuid.statusCode).toBe(400);
      expect(notUuid.json()).toMatchObject({ code: 'INVALID_ID', message: 'Stock Adjustment ID must be a valid UUID string' });
    });

    // R11: the page reads its header, lines and history in one snapshot, as a void changes them at once. The write that
    // commits while the page waits is a rename of a line's Stock Material.
    it('reads its page in one snapshot: a rename that commits while the page is being read shows nowhere on it', async () => {
      const paper = await stocked();
      const { stock_adjustment_id: id } = await adjusted([[paper.id, 'DECREASE', '1', ream]]);
      const before = await stockAdjustmentOf(id);
      expect(before.lines[0].stock_material_name).toBe(paper.name);

      // The page waits at its lines, which name their Units, after it has read the header; the rename touches no Unit.
      const [page] = await whileWriting(
        { sql: 'LOCK TABLE units IN ACCESS EXCLUSIVE MODE', params: [] },
        () => [api.get(officer, `/stock-adjustments/${id}`)],
        async () => {
          await untilWaitingOnTable('units');
          await api.pool.query('UPDATE stock_materials SET name = $2, version = version + 1 WHERE id = $1', [paper.id, `${paper.name} ใหม่`]);
        }
      );

      expect(page.statusCode, page.body).toBe(200);
      expect(page.json()).toEqual(before);
      expect((await stockAdjustmentOf(id)).lines[0].stock_material_name).toBe(`${paper.name} ใหม่`);
    });
  });
});
