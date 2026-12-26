import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { withCapabilityAnswer } from './support/capability-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialReceiptHelpers } from './support/material-receipt-helpers.ts';
import { stockAdjustmentHelpers, type AdjustmentLine } from './support/stock-adjustment-helpers.ts';

const DAY = 86_400_000;

// F013-T8 (#340): the void ("ยกเลิกรายการ") of a Stock Adjustment, by line or as a whole, with a reason (MADJ-05, Q8,
// P7), through the composed application with real PostgreSQL (Seam A; start decision 7937158409, R9, R10).
describe('Stock Adjustment void (Seam A - F013-T8)', () => {
  let api: ApiHarness;
  let officer: Actor;
  // A second Supply Officer, who voids what the first recorded: who voided is not who recorded.
  let colleague: Actor;
  let readonly: Actor;
  let ream: string;
  let pack: string;
  const clock = () => new Date(Date.now() + 10 * DAY);
  const today = () => bangkokDate(clock());
  const daysBefore = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) - days * DAY).toISOString().slice(0, 10);

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const receipts = materialReceiptHelpers(() => ({ api, officer, reader: readonly }));
  const { adjusted, stockAdjustmentOf, voidAdjustment, voided } = stockAdjustmentHelpers(() => ({ api, officer, adjustmentDate: today() }));

  // A Stock Material counted in รีม, with ห่อ of 2 รีม as an Alternate Unit: its id and name.
  const stockMaterial = async () => {
    const name = `กระดาษ ${crypto.randomUUID().slice(0, 8)}`;
    const id = await materials.created({ name, base_unit: { unit_id: ream, whole_number_only: false }, alternate_units: [{ unit_id: pack, conversion_factor: '2', whole_number_only: false }] });
    return { id, name };
  };

  // Such a Stock Material with `quantity` รีม received.
  const stocked = async (quantity: string) => {
    const material = await stockMaterial();
    await receipts.received([receipts.line(material.id, ream, quantity)]);
    return material;
  };

  const stockOf = async (id: string) => ({
    material: await materials.materialOf(id),
    movements: (await api.get(readonly, `/stock-materials/${id}/stock-movements?limit=100`)).json().items,
  });

  // A Stock Adjustment of `lines`: its id, Adjustment Number and the ids of its Adjustment Lines in their order.
  const recorded = async (lines: AdjustmentLine[], date?: string) => {
    const { stock_adjustment_id: id, adjustment_number: number } = await adjusted(lines, { date });
    const page = await stockAdjustmentOf(id);
    return { id, number, lineIds: page.lines.map((line: any) => line.id) as string[] };
  };

  // What a refused void must leave as it was: each Stock Adjustment's page and each Stock Material's stock.
  const snapshotOf = async (adjustmentIds: string[], materialIds: string[]) => ({
    adjustments: await Promise.all(adjustmentIds.map((id) => stockAdjustmentOf(id))),
    stock: await Promise.all(materialIds.map(stockOf)),
  });

  beforeAll(async () => {
    api = await startApiHarness({ clock });
    officer = await api.actor('officer_adjustment_void', 'SUPPLY_OFFICER');
    colleague = await api.actor('colleague_adjustment_void', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_adjustment_void', 'READ_ONLY');
    ream = await materials.unitNamed('รีม');
    pack = await materials.unitNamed('ห่อ');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  describe('Voiding lines and the whole (MADJ-05, Q8; R9)', () => {
    it('voids one Adjustment Line with a reason: a Reversal on its date naming the Stock Adjustment, its stock back, the line ยกเลิกแล้ว with who and why, version 2, the other line in effect; then the other line, which voids the whole', async () => {
      const spoiled = await stocked('10');
      const found = await stockMaterial();
      const date = daysBefore(today(), 3);
      const { id, number, lineIds } = await recorded(
        [
          [spoiled.id, 'DECREASE', '2', pack],
          [found.id, 'INCREASE', '1.5', ream],
        ],
        date
      );
      expect((await stockOf(spoiled.id)).material.current_stock).toBe('6');

      const res = await voidAdjustment(id, { lineIds: [lineIds[0]], reason: '  นับผิดชั้น  ', version: 1, actor: colleague });

      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({ stock_adjustment_id: id, version: 2 });
      const stock = await stockOf(spoiled.id);
      expect(stock.material.current_stock).toBe('10');
      expect(stock.movements.filter(({ kind }: any) => kind === 'REVERSAL')).toEqual([
        expect.objectContaining({
          kind: 'REVERSAL',
          effective_date: date,
          source: { kind: 'STOCK_ADJUSTMENT', id, number },
          original_quantity: '2',
          original_unit: { unit_id: pack, name: 'ห่อ' },
          base_quantity: '4',
          recorded_by: colleague.id,
        }),
      ]);
      expect((await stockOf(found.id)).material.current_stock).toBe('1.5');
      const page = await stockAdjustmentOf(id);
      const voidedFacts = { reason: 'นับผิดชั้น', voided_by: colleague.id, voided_by_username: 'colleague_adjustment_void', voided_at: expect.any(String) };
      expect(page).toMatchObject({ version: 2, is_voided: false, can_void: true });
      expect(page.lines.map(({ id: lineId, is_voided, voided: info }: any) => ({ lineId, is_voided, voided: info }))).toEqual([
        { lineId: lineIds[0], is_voided: true, voided: voidedFacts },
        { lineId: lineIds[1], is_voided: false, voided: null },
      ]);
      expect(page.history.map(({ version, kind, reason, voided_line_ids, recorded_by }: any) => ({ version, kind, reason, voided_line_ids, recorded_by }))).toEqual([
        { version: 1, kind: 'RECORDED', reason: null, voided_line_ids: [], recorded_by: officer.id },
        { version: 2, kind: 'VOIDED', reason: 'นับผิดชั้น', voided_line_ids: [lineIds[0]], recorded_by: colleague.id },
      ]);
      const stored = await api.pool.query('SELECT is_voided, stock_movement_id FROM stock_adjustment_lines WHERE stock_adjustment_id = $1 ORDER BY position', [id]);
      expect(stored.rows).toEqual([
        { is_voided: true, stock_movement_id: null },
        { is_voided: false, stock_movement_id: expect.any(String) },
      ]);

      expect(await voided(id, { lineIds: [lineIds[1]], reason: 'ไม่พบของจริง' })).toEqual({ stock_adjustment_id: id, version: 3 });

      expect((await stockOf(found.id)).material.current_stock).toBe('0');
      const whole = await stockAdjustmentOf(id);
      expect(whole).toMatchObject({ version: 3, is_voided: true, can_void: false });
      expect(whole.lines.map(({ is_voided, voided: info }: any) => ({ is_voided, reason: info.reason }))).toEqual([
        { is_voided: true, reason: 'นับผิดชั้น' },
        { is_voided: true, reason: 'ไม่พบของจริง' },
      ]);
      expect(whole.history.at(-1)).toMatchObject({ version: 3, kind: 'VOIDED', reason: 'ไม่พบของจริง', voided_line_ids: [lineIds[1]] });
    });

    it('voids the whole Stock Adjustment when it names no line, an empty list, or every line in effect, a line voided before left as it was', async () => {
      const first = await stocked('10');
      const second = await stocked('10');
      const lines: AdjustmentLine[] = [
        [first.id, 'DECREASE', '1', ream],
        [second.id, 'INCREASE', '2', ream],
      ];

      const none = await recorded(lines);
      expect(await voided(none.id)).toEqual({ stock_adjustment_id: none.id, version: 2 });
      expect(await stockAdjustmentOf(none.id)).toMatchObject({ is_voided: true, can_void: false });
      // The lines it voided, in their order.
      expect((await stockAdjustmentOf(none.id)).history.at(-1).voided_line_ids).toEqual(none.lineIds);

      const empty = await recorded(lines);
      expect(await voided(empty.id, { lineIds: [] })).toEqual({ stock_adjustment_id: empty.id, version: 2 });
      expect(await stockAdjustmentOf(empty.id)).toMatchObject({ is_voided: true });

      // Its first line voided before: the second is every line in effect, and no line names the whole of what is left.
      const every = await recorded(lines);
      await voided(every.id, { lineIds: [every.lineIds[0]], reason: 'ครั้งแรก' });
      expect(await stockAdjustmentOf(every.id)).toMatchObject({ is_voided: false });
      expect(await voided(every.id, { lineIds: [every.lineIds[1]], reason: 'ครั้งที่สอง' })).toEqual({ stock_adjustment_id: every.id, version: 3 });
      expect(await stockAdjustmentOf(every.id)).toMatchObject({ is_voided: true });
      const rest = await recorded(lines);
      await voided(rest.id, { lineIds: [rest.lineIds[1]], reason: 'ครั้งแรก' });
      await voided(rest.id, { reason: 'ที่เหลือ' });
      const page = await stockAdjustmentOf(rest.id);
      expect(page).toMatchObject({ version: 3, is_voided: true });
      expect(page.lines.map(({ voided: info }: any) => info.reason)).toEqual(['ที่เหลือ', 'ครั้งแรก']);
      expect(page.history.at(-1).voided_line_ids).toEqual([rest.lineIds[0]]);

      // Every line of the four is voided, so both are back at what was received.
      expect((await stockOf(first.id)).material.current_stock).toBe('10');
      expect((await stockOf(second.id)).material.current_stock).toBe('10');
    });

    it('records the VOIDED entry with each voided line\'s names as they are when it is voided', async () => {
      const material = await stockMaterial();
      const { id, number, lineIds } = await recorded([[material.id, 'INCREASE', '3', pack]]);
      const renamed = `กระดาษเปลี่ยนชื่อ ${crypto.randomUUID().slice(0, 8)}`;
      const current = await materials.materialOf(material.id);
      expect(
        (await materials.correct(material.id, { expected_version: current.version, name: renamed, brand_id: null, model: null, specification: null, reason: 'สะกดผิด', explicit_continuation: true }))
          .statusCode
      ).toBe(200);

      await voided(id, { reason: 'บันทึกซ้ำ' });

      const { rows } = await api.pool.query(`SELECT version, facts, reason, recorded_by FROM stock_adjustment_history WHERE stock_adjustment_id = $1 AND kind = 'VOIDED'`, [id]);
      expect(rows).toEqual([
        {
          version: 2,
          reason: 'บันทึกซ้ำ',
          recorded_by: officer.id,
          facts: {
            adjustment_number: number,
            lines: [
              {
                line_id: lineIds[0],
                position: 0,
                stock_material: { id: material.id, name: renamed },
                direction: 'INCREASE',
                quantity: '3',
                unit: { id: pack, name: 'ห่อ' },
                base_unit: { id: ream, name: 'รีม' },
                conversion_factor: '2',
                base_quantity: '6',
              },
            ],
          },
        },
      ]);
    });
  });

  describe('The stock rule (INSUFFICIENT_STOCK, MSL-04; R9)', () => {
    it('refuses the void of a เพิ่ม whose stock has since gone, with คงเหลือ, what it takes back and the shortfall, takes one that leaves exactly nothing, and never refuses the void of a ลด', async () => {
      const material = await stockMaterial();
      const other = await stocked('1');
      const up = await recorded([
        [material.id, 'INCREASE', '3', pack],
        [other.id, 'INCREASE', '1', ream],
      ]);
      const down = await recorded([
        [material.id, 'DECREASE', '4.5', ream],
        [other.id, 'DECREASE', '2', ream],
      ]);
      // material: +6 −4.5 = 1.5; other: 1 +1 −2 = 0.
      const before = await snapshotOf([up.id, down.id], [material.id, other.id]);

      const res = await voidAdjustment(up.id);

      expect(res.statusCode, res.body).toBe(409);
      const inListOrder: string[] = res.json().shortfalls.map(({ name }: any) => name);
      expect(res.json()).toMatchObject({
        code: 'INSUFFICIENT_STOCK',
        message: `The write would leave Current Stock below nothing: ${inListOrder.map((name) => `${name} short by ${name === material.name ? '4.5' : '1'} รีม`).join('; ')}`,
      });
      expect([...res.json().shortfalls].sort((a: any, b: any) => a.taken.localeCompare(b.taken))).toEqual([
        { stock_material_id: other.id, name: other.name, current_stock: '0', taken: '1', shortfall: '1', base_unit: { unit_id: ream, name: 'รีม' } },
        { stock_material_id: material.id, name: material.name, current_stock: '1.5', taken: '6', shortfall: '4.5', base_unit: { unit_id: ream, name: 'รีม' } },
      ]);
      expect(await snapshotOf([up.id, down.id], [material.id, other.id])).toEqual(before);

      // The void of the ลด gives stock, at nothing or not: material 6, other 2; then the เพิ่ม leaves 0 and 1.
      await voided(down.id);
      expect((await stockOf(material.id)).material.current_stock).toBe('6');
      await voided(up.id, { lineIds: [up.lineIds[0]] });
      expect((await stockOf(material.id)).material.current_stock).toBe('0');
      expect((await stockOf(other.id)).material.current_stock).toBe('2');
    });
  });

  describe('Refusals and their order (R9, R10)', () => {
    it('refuses an id that is no UUID, a Stock Adjustment that is not there, a blank reason, a line id repeated, no UUID or not of it, and a request of the wrong shape, changing nothing', async () => {
      const material = await stocked('5');
      const { id, lineIds } = await recorded([[material.id, 'DECREASE', '1', ream]]);
      const stranger = await recorded([[material.id, 'DECREASE', '1', ream]]);
      const before = await snapshotOf([id, stranger.id], [material.id]);
      const body = { expected_version: 1, reason: 'บันทึกผิด' };
      const send = (target: string, payload: Record<string, unknown>) => api.post(officer, `/stock-adjustments/${target}/void`, payload, { 'x-retry-token': crypto.randomUUID() });

      const invalid = await send('ไม่ใช่รหัส', body);
      expect(invalid.statusCode).toBe(400);
      expect(invalid.json()).toMatchObject({ code: 'INVALID_ID', message: 'Stock Adjustment ID must be a valid UUID string' });
      const missing = await send(crypto.randomUUID(), body);
      expect(missing.statusCode).toBe(404);
      expect(missing.json()).toMatchObject({ code: 'NOT_FOUND', message: 'Stock Adjustment not found' });
      for (const [label, payload, message] of [
        ['a blank reason', { ...body, reason: '   ' }, 'reason must not be blank'],
        ['a reason of 2001 characters', { ...body, reason: 'ห'.repeat(2001) }, 'reason must be at most 2000 characters'],
        ['a line id that is no UUID', { ...body, line_ids: [lineIds[0], 'บรรทัด'] }, 'line_ids[1] must be a valid UUID'],
        ['a line id repeated', { ...body, line_ids: [stranger.lineIds[0], lineIds[0], lineIds[0].toUpperCase()] }, 'line_ids[2] repeats line_ids[1]'],
        ['a line of another Stock Adjustment', { ...body, line_ids: [lineIds[0], stranger.lineIds[0]] }, 'line_ids[1] is not an Adjustment Line of this Stock Adjustment'],
        ['a line that is nowhere', { ...body, line_ids: [crypto.randomUUID()] }, 'line_ids[0] is not an Adjustment Line of this Stock Adjustment'],
      ] as const) {
        const res = await send(id, payload);
        expect(res.statusCode, label).toBe(400);
        expect(res.json(), label).toMatchObject({ code: 'VALIDATION_FAILED', message });
        // A void's 400 names no problem (#371 R2).
        expect(res.json().problems, label).toBeUndefined();
      }
      for (const [label, payload, message] of [
        ['no version', { reason: body.reason }, 'expected_version'],
        ['a version of 0', { ...body, expected_version: 0 }, 'expected_version'],
        ['no reason', { expected_version: 1 }, 'reason'],
        // The shape's own message: without the cap the rule under the lock answers 400 for line_ids[0] instead.
        ['201 line ids', { ...body, line_ids: Array.from({ length: 201 }, () => crypto.randomUUID()) }, 'Invalid request payload: line_ids: '],
        ['a date', { ...body, adjustment_date: today() }, 'adjustment_date'],
      ] as const) {
        const res = await send(id, payload);
        expect(res.statusCode, label).toBe(400);
        expect(res.json(), label).toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringContaining(message) });
      }
      const noToken = await api.post(officer, `/stock-adjustments/${id}/void`, body);
      expect(noToken.statusCode).toBe(400);
      expect(noToken.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringContaining('A retry token is required') });
      expect(await snapshotOf([id, stranger.id], [material.id])).toEqual(before);
    });

    it('refuses a version that is not the current one, a voided Stock Adjustment and a voided line, each with the current version', async () => {
      const material = await stocked('5');
      const other = await stocked('5');
      const { id, lineIds } = await recorded([
        [material.id, 'DECREASE', '1', ream],
        [other.id, 'DECREASE', '1', ream],
      ]);
      await voided(id, { lineIds: [lineIds[0]] });
      const partly = await snapshotOf([id], [material.id, other.id]);

      const stale = await voidAdjustment(id, { version: 1 });
      expect(stale.statusCode).toBe(409);
      expect(stale.json()).toMatchObject({ code: 'STALE_BEFORE_CONFLICT', message: 'The Stock Adjustment changed since it was read', current_values: { version: 2 }, expected_values: { version: 1 } });
      const again = await voidAdjustment(id, { version: 2, lineIds: [lineIds[1], lineIds[0]] });
      expect(again.statusCode).toBe(409);
      expect(again.json()).toMatchObject({
        code: 'VOIDED',
        message: 'line_ids[1] is a voided Adjustment Line: it cannot be voided again',
        current_values: { version: 2 },
        expected_values: { version: 2 },
      });
      expect(await snapshotOf([id], [material.id, other.id])).toEqual(partly);

      await voided(id);
      const whole = await snapshotOf([id], [material.id, other.id]);
      const gone = await voidAdjustment(id, { version: 3 });
      expect(gone.statusCode).toBe(409);
      expect(gone.json()).toMatchObject({
        code: 'VOIDED',
        message: 'The Stock Adjustment is voided: it cannot be voided again',
        current_values: { version: 3 },
        expected_values: { version: 3 },
      });
      expect(await snapshotOf([id], [material.id, other.id])).toEqual(whole);
    });

    it('answers a stale version before VOIDED (O2), a line not of it before a voided line whichever comes first (O3), and a voided line before the stock it would take (O4)', async () => {
      const material = await stockMaterial();
      const other = await stockMaterial();
      const { id, lineIds } = await recorded([
        [material.id, 'INCREASE', '2', ream],
        [other.id, 'INCREASE', '2', ream],
      ]);
      const stranger = await recorded([[material.id, 'DECREASE', '2', ream]]);
      await voided(id, { lineIds: [lineIds[1]] });
      // The เพิ่ม of `material` is in effect with its stock gone; the line of `other` is voided.

      // O3: the voided line named first, then the stranger's, and the other way round.
      for (const named of [[lineIds[1], stranger.lineIds[0]], [stranger.lineIds[0], lineIds[1]]]) {
        const res = await voidAdjustment(id, { lineIds: named });
        expect(res.statusCode).toBe(400);
        expect(res.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: `line_ids[${named.indexOf(stranger.lineIds[0])}] is not an Adjustment Line of this Stock Adjustment` });
      }
      // O4: the short เพิ่ม named first, then the voided line, and the other way round.
      for (const named of [[lineIds[0], lineIds[1]], [lineIds[1], lineIds[0]]]) {
        const res = await voidAdjustment(id, { lineIds: named });
        expect(res.statusCode).toBe(409);
        expect(res.json()).toMatchObject({ code: 'VOIDED', message: `line_ids[${named.indexOf(lineIds[1])}] is a voided Adjustment Line: it cannot be voided again` });
      }
      const short = await voidAdjustment(id, { lineIds: [lineIds[0]] });
      expect(short.statusCode).toBe(409);
      expect(short.json()).toMatchObject({ code: 'INSUFFICIENT_STOCK', message: `The write would leave Current Stock below nothing: ${material.name} short by 2 รีม` });

      // O2: voided as a whole at version 3, a void that read version 2 is stale, not VOIDED.
      await voided(stranger.id);
      await voided(id);
      const stale = await voidAdjustment(id, { version: 2 });
      expect(stale.statusCode).toBe(409);
      expect(stale.json()).toMatchObject({ code: 'STALE_BEFORE_CONFLICT', message: 'The Stock Adjustment changed since it was read', current_values: { version: 3 }, expected_values: { version: 2 } });
    });
  });

  describe('Authorization and failure (Q17, P7; R16)', () => {
    it('voids only for the holder of material:manage with the CSRF token, refusing the six other roles and anyone without a session, and fails closed when the lookup fails, changing nothing', async () => {
      const material = await stocked('5');
      const { id } = await recorded([[material.id, 'DECREASE', '1', ream]]);
      const before = await snapshotOf([id], [material.id]);
      const body = { expected_version: 1, reason: 'บันทึกผิด' };
      const others = await Promise.all(
        (['ADMINISTRATOR', 'READ_ONLY', 'ASSET_CUSTODIAN', 'VERIFICATION_STAFF', 'SYSTEM_MAINTAINER', 'REQUESTER'] as const).map((role) => api.actor(`adjustment_void_${role.toLowerCase()}`, role))
      );

      for (const other of others) {
        const res = await voidAdjustment(id, { version: 1, actor: other });
        expect(res.statusCode).toBe(403);
        expect(res.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
      }
      const anonymous = await api.app.inject({ method: 'POST', url: `/stock-adjustments/${id}/void`, headers: { 'content-type': 'application/json', 'x-retry-token': crypto.randomUUID() }, payload: body });
      // No session carries no CSRF token either, and a write meets that check first.
      expect(anonymous.statusCode).toBe(403);
      const withoutCsrf = await api.app.inject({
        method: 'POST',
        url: `/stock-adjustments/${id}/void`,
        headers: { 'content-type': 'application/json', 'x-retry-token': crypto.randomUUID(), cookie: officer.cookie },
        payload: body,
      });
      expect(withoutCsrf.statusCode).toBe(403);
      const denied = await withCapabilityAnswer(api.app, 'material:manage', async () => false, () => voidAdjustment(id, { version: 1 }));
      expect(denied.statusCode).toBe(403);
      expect(denied.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
      const failed = await withCapabilityAnswer(api.app, 'material:manage', async () => { throw new Error('lookup failed'); }, () => voidAdjustment(id, { version: 1 }));
      expect(failed.statusCode).toBe(500);
      expect(failed.json().error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected internal server error occurred.' });
      expect(await snapshotOf([id], [material.id])).toEqual(before);
      expect((await voidAdjustment(id, { version: 1 })).statusCode).toBe(200);
    });
  });

  describe('The retry token (P5, P6; R8)', () => {
    it('answers a repeated void with the first, though the version has moved, and refuses the same token with another payload, one field at a time, changing nothing', async () => {
      const material = await stocked('10');
      const { id, lineIds } = await recorded([
        [material.id, 'DECREASE', '1', ream],
        [(await stocked('10')).id, 'DECREASE', '1', ream],
      ]);
      const stranger = await recorded([[material.id, 'DECREASE', '1', ream]]);
      const token = crypto.randomUUID();
      const options = { version: 1, reason: 'บันทึกผิด', lineIds: [lineIds[0]], token };

      const first = await voidAdjustment(id, options);
      const again = await voidAdjustment(id, { ...options, reason: ' บันทึกผิด ', lineIds: [lineIds[0].toUpperCase()] });

      expect(first.statusCode, first.body).toBe(200);
      expect(again.statusCode, again.body).toBe(200);
      expect(again.json()).toEqual(first.json());
      expect((await stockOf(material.id)).movements.filter(({ kind }: any) => kind === 'REVERSAL')).toHaveLength(1);
      const before = await snapshotOf([id, stranger.id], [material.id]);

      for (const [label, res] of [
        ['the version', await voidAdjustment(id, { ...options, version: 2 })],
        ['the reason', await voidAdjustment(id, { ...options, reason: 'นับผิด' })],
        ['the lines', await voidAdjustment(id, { ...options, lineIds: [lineIds[1]] })],
        ['no line', await voidAdjustment(id, { ...options, lineIds: undefined })],
        ['the Stock Adjustment', await voidAdjustment(stranger.id, { ...options, lineIds: [lineIds[0]] })],
      ] as const) {
        expect(res.statusCode, label).toBe(409);
        expect(res.json(), label).toMatchObject({ code: 'RETRY_TOKEN_PAYLOAD_MISMATCH', message: 'Retry token reused with different payload is rejected without writes' });
      }
      expect(await snapshotOf([id, stranger.id], [material.id])).toEqual(before);
    });
  });
});
