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
import { openingBalanceHelpers } from './support/opening-balance-helpers.ts';
import { replacementHelpers } from './support/replacement-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';

const DAY = 86_400_000;

// F013-T4 (#336, #332): the Supply Officer voids (ยกเลิกรายการ) a Material Return, whole or some of its Return Lines,
// with a reason. A voided Usable line adds a Reversal of its รับคืนวัสดุ Stock Movement, refused when today's Current
// Stock would go below nothing; an Unusable line moves none. What was voided counts as returnable again, and the
// histories of the Material Return and its Material Request record the void (MADJ-02, MSL-04, Q6, Q17, P5–P7, P9; start
// decision SQ1–SQ4, comment 7671914792). The order tests are in material-return-void-order.test.ts.
describe('Material Return void (Seam A - F013-T4)', () => {
  let api: ApiHarness;
  let requester: Actor;
  let officer: Actor;
  let readonly: Actor;
  let ream: string;
  let sheet: string;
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
  const openingBalances = openingBalanceHelpers(() => ({ api, officer, reader: readonly }));
  const { issued } = materialIssueHelpers(() => ({ api, officer, issueDate: issueDay() }));
  const { givenBack, giveBack, returnContextOf, takenBack, materialReturnOf, voidReturn } = materialReturnHelpers(() => ({ api, officer, returnDate: today() }));
  const { whileWriting, untilWaitingOnTable } = lockHelpers(() => ({ api }));
  const { replaced, voidReplacement } = replacementHelpers(() => ({ api, officer, replacementDate: today() }));

  type Answer = { statusCode: number; json: () => any };

  // A Stock Material added as a Compatible Stock Material of `requestable`, counted in รีม unless `units` says
  // otherwise, with `stock` of its Base Unit received: its id.
  const stocked = async (requestable: string, stock: string, units: Record<string, unknown> = {}) => {
    const stockMaterial = await materials.created({ base_unit: { unit_id: ream, whole_number_only: false }, ...units });
    expect((await add(requestable, stockMaterial)).statusCode).toBe(200);
    const base = ((units.base_unit as { unit_id: string } | undefined) ?? { unit_id: ream }).unit_id;
    await receipts.received([receipts.line(stockMaterial, base, stock)]);
    return stockMaterial;
  };

  // A Material Request of one Requested Item of `requestable` asking for `asked`, ให้จ่าย from `stockMaterial` and
  // `handed` of it handed over in รีม: its id, the Requested Item's and the Issue Line's.
  const issuedFor = async (requestable: string, stockMaterial: string, asked: string, handed: string) => {
    const { material_request_id: id } = await created([item(requestable, asked)]);
    const itemId = (await requestOf(id)).requested_items[0].id as string;
    expect((await allow(id, itemId, [[stockMaterial, asked]])).statusCode).toBe(200);
    const { material_issue_id: issueId } = await issued(id, [[itemId, stockMaterial, handed]]);
    const lineId = (await returnContextOf(id)).issue_lines.find(({ material_issue_id: found }: any) => found === issueId).id as string;
    return { id, itemId, lineId };
  };

  // The Stock Material's page and its Stock Movements, oldest first, as a holder of material:view reads them.
  const stockOf = async (stockMaterial: string) => ({
    material: await materials.materialOf(stockMaterial),
    movements: (await api.get(readonly, `/stock-materials/${stockMaterial}/stock-movements?limit=100`)).json().items,
  });

  // What a refused void must leave as it was: the Material Return's page, its Material Request's page when it has one
  // and each Stock Material's stock.
  const snapshotOf = async (returnId: string, requestId: string | null, stockMaterials: string[]) => ({
    materialReturn: await materialReturnOf(returnId),
    request: requestId === null ? null : await requestOf(requestId, officer),
    stock: await Promise.all(stockMaterials.map(stockOf)),
  });

  const expectRefused = async (res: Answer, statusCode: number, body: Record<string, unknown>, returnId: string, requestId: string | null, stockMaterials: string[], before: unknown) => {
    expect(res.statusCode, JSON.stringify(res.json())).toBe(statusCode);
    expect(res.json()).toMatchObject(body);
    expect(await snapshotOf(returnId, requestId, stockMaterials)).toEqual(before);
  };

  beforeAll(async () => {
    api = await startApiHarness({ clock });
    requester = await api.actor('requester_return_void', 'REQUESTER');
    officer = await api.actor('officer_return_void', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_return_void', 'READ_ONLY');
    ream = await materials.unitNamed('รีม');
    sheet = await materials.unitNamed('แผ่น');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  describe('Voiding a whole Material Return (Q6, R2, R4, R8)', () => {
    it('voids every line: a Reversal of the Usable line\'s Stock Movement on its Effective Date and none for the Unusable one, ยกเลิกแล้ว with the reason, and VOIDED and MATERIAL_RETURN_VOIDED in the histories', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id, itemId, lineId } = await issuedFor(requestable, stockMaterial, '5', '4');
      const returnDate = daysBefore(today(), 3);
      const { material_return_id: returnId, return_number: returnNumber } = await givenBack(id, [[lineId, true, '1', ream], [lineId, false, '2', ream]], { returnDate });
      const before = await materialReturnOf(returnId);
      const request = await requestOf(id, officer);
      expect(before).toMatchObject({ version: 1, is_voided: false, can_void: true });
      expect((await stockOf(stockMaterial)).material.current_stock).toBe('7');

      const res = await voidReturn(returnId, { reason: 'บันทึกผิดใบ', version: 1 });

      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({ material_return_id: returnId, version: 2 });
      const after = await materialReturnOf(returnId);
      expect(after).toMatchObject({ version: 2, is_voided: true, can_void: false });
      const voided = { reason: 'บันทึกผิดใบ', voided_by: officer.id, voided_by_username: 'officer_return_void', voided_at: expect.any(String) };
      expect(after.lines.map(({ is_voided, voided: info }: any) => ({ is_voided, voided: info }))).toEqual([
        { is_voided: true, voided },
        { is_voided: true, voided },
      ]);
      expect(after.history).toEqual([
        { version: 1, kind: 'RECORDED', reason: null, recorded_by: officer.id, recorded_by_username: 'officer_return_void', recorded_at: expect.any(String) },
        { version: 2, kind: 'VOIDED', reason: 'บันทึกผิดใบ', recorded_by: officer.id, recorded_by_username: 'officer_return_void', recorded_at: after.lines[0].voided.voided_at },
      ]);
      // The Usable line's 1 รีม goes back out by a Reversal on the Material Return Date; the Unusable one moves nothing.
      const stock = await stockOf(stockMaterial);
      expect(stock.material.current_stock).toBe('6');
      expect(stock.movements.at(-1)).toMatchObject({
        kind: 'REVERSAL',
        effective_date: returnDate,
        source: { kind: 'MATERIAL_RETURN', id: null, number: returnNumber },
        original_quantity: '1',
        base_quantity: '-1',
        recorded_by: officer.id,
      });
      expect(stock.movements.filter(({ kind }: any) => kind === 'REVERSAL')).toHaveLength(1);
      // The Material Request moves to its next version with one entry naming the Material Return and its Requested Item.
      const page = await requestOf(id, officer);
      expect(page.version).toBe(request.version + 1);
      expect(page.requested_items[0].returned_quantity).toBe('0');
      expect(page.history.at(-1)).toEqual({
        version: request.version + 1,
        kind: 'MATERIAL_RETURN_VOIDED',
        requested_item_ids: [itemId],
        issue_number: null,
        return_number: returnNumber,
        replacement_number: null,
        note: null,
        recorded_by: officer.id,
        recorded_by_username: 'officer_return_void',
        recorded_at: expect.any(String),
      });
    });
  });
  describe('Voiding some lines (R3, SQ1, R8)', () => {
    it('voids an Unusable line alone with no Reversal, keeps the Usable line in effect, and a later void naming every line left voids the whole Material Return', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id, itemId, lineId } = await issuedFor(requestable, stockMaterial, '5', '4');
      const { material_return_id: returnId, return_number: returnNumber } = await givenBack(id, [[lineId, true, '1', ream], [lineId, false, '2', ream]]);
      const [usable, unusable] = (await materialReturnOf(returnId)).lines.map(({ id: found }: any) => found as string);
      const request = await requestOf(id, officer);

      const res = await voidReturn(returnId, { lineIds: [unusable], reason: 'ไม่ได้ชำรุด', version: 1 });

      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({ material_return_id: returnId, version: 2 });
      const page = await materialReturnOf(returnId);
      expect(page).toMatchObject({ version: 2, is_voided: false, can_void: true });
      expect(page.lines.map(({ is_voided, voided }: any) => ({ is_voided, reason: voided?.reason ?? null }))).toEqual([
        { is_voided: false, reason: null },
        { is_voided: true, reason: 'ไม่ได้ชำรุด' },
      ]);
      const stock = await stockOf(stockMaterial);
      expect(stock.material.current_stock).toBe('7');
      expect(stock.movements.filter(({ kind }: any) => kind === 'REVERSAL')).toHaveLength(0);
      const after = await requestOf(id, officer);
      expect(after.requested_items[0].returned_quantity).toBe('1');
      expect(after.history.at(-1)).toMatchObject({ version: request.version + 1, kind: 'MATERIAL_RETURN_VOIDED', requested_item_ids: [itemId], return_number: returnNumber });

      // SQ1: naming every line still in effect voids the Material Return as a whole.
      const last = await voidReturn(returnId, { lineIds: [usable], reason: 'รับคืนซ้ำ', version: 2 });

      expect(last.statusCode, last.body).toBe(200);
      expect(last.json()).toEqual({ material_return_id: returnId, version: 3 });
      const voided = await materialReturnOf(returnId);
      expect(voided).toMatchObject({ version: 3, is_voided: true, can_void: false });
      expect(voided.lines.map(({ voided: info }: any) => info.reason)).toEqual(['รับคืนซ้ำ', 'ไม่ได้ชำรุด']);
      expect(voided.history.map(({ kind, reason }: any) => [kind, reason])).toEqual([
        ['RECORDED', null],
        ['VOIDED', 'ไม่ได้ชำรุด'],
        ['VOIDED', 'รับคืนซ้ำ'],
      ]);
      expect((await stockOf(stockMaterial)).material.current_stock).toBe('6');
      expect((await requestOf(id, officer)).requested_items[0].returned_quantity).toBe('0');
    });

    it('names in the Material Request history only the Requested Items of the lines it voids, in the order of their lines', async () => {
      const first = await requestableIn(ream);
      const second = await requestableIn(ream);
      const paper = await stocked(first, '10');
      const pens = await stocked(second, '10');
      const { material_request_id: id } = await created([item(first, '5'), item(second, '5')]);
      const [firstItem, secondItem] = (await requestOf(id)).requested_items.map(({ id: found }: any) => found as string);
      expect((await allow(id, firstItem, [[paper, '5']])).statusCode).toBe(200);
      expect((await allow(id, secondItem, [[pens, '5']])).statusCode).toBe(200);
      await issued(id, [[firstItem, paper, '3'], [secondItem, pens, '3']]);
      const lines = (await returnContextOf(id)).issue_lines;
      const lineOf = (itemId: string) => lines.find(({ requested_item_id: found }: any) => found === itemId).id as string;
      const { material_return_id: returnId } = await givenBack(id, [[lineOf(secondItem), true, '1', ream], [lineOf(firstItem), true, '1', ream], [lineOf(firstItem), false, '1', ream]]);
      const returnLines = (await materialReturnOf(returnId)).lines.map(({ id: found }: any) => found as string);

      expect((await voidReturn(returnId, { lineIds: [returnLines[2]], version: 1 })).statusCode).toBe(200);
      expect((await requestOf(id, officer)).history.at(-1)).toMatchObject({ kind: 'MATERIAL_RETURN_VOIDED', requested_item_ids: [firstItem] });

      expect((await voidReturn(returnId, { version: 2 })).statusCode).toBe(200);
      expect((await requestOf(id, officer)).history.at(-1)).toMatchObject({ kind: 'MATERIAL_RETURN_VOIDED', requested_item_ids: [secondItem, firstItem] });
      expect((await stockOf(paper)).material.current_stock).toBe('7');
      expect((await stockOf(pens)).material.current_stock).toBe('7');
    });
  });

  describe('Today\'s Current Stock (R5, MSL-04)', () => {
    it('refuses a void that would leave a Stock Material below nothing, naming only that one with คงเหลือ and the shortfall, and accepts it at exactly nothing', async () => {
      const requestable = await requestableIn(ream);
      const short = await stocked(requestable, '1');
      const exact = await materials.created({ base_unit: { unit_id: ream, whole_number_only: false } });
      // The Material Return is dated before the Material Issue that hands over what it brought back, so that no date
      // ends below nothing (F013-T9 #342 R8).
      const { material_return_id: returnId } = await takenBack('คืนจากงานก่อนใช้ระบบ', [[short, true, '2', ream], [exact, true, '2', ream]], {
        returnDate: daysBefore(issueDay(), 1),
      });
      await issuedFor(requestable, short, '2', '2');
      const name = (await materials.materialOf(short)).name as string;
      expect((await stockOf(short)).material.current_stock).toBe('1');
      expect((await stockOf(exact)).material.current_stock).toBe('2');
      const before = await snapshotOf(returnId, null, [short, exact]);

      const res = await voidReturn(returnId, { version: 1 });

      await expectRefused(
        res,
        409,
        {
          code: 'INSUFFICIENT_STOCK',
          message: `The write would leave Current Stock below nothing: ${name} short by 1 รีม`,
          shortfalls: [{ stock_material_id: short, name, current_stock: '1', taken: '2', shortfall: '1', base_unit: { unit_id: ream, name: 'รีม' } }],
        },
        returnId,
        null,
        [short, exact],
        before
      );
      expect(res.json().shortfalls).toHaveLength(1);

      await receipts.received([receipts.line(short, ream, '1')]);
      const accepted = await voidReturn(returnId, { version: 1 });

      expect(accepted.statusCode, accepted.body).toBe(200);
      expect((await stockOf(short)).material.current_stock).toBe('0');
      expect((await stockOf(exact)).material.current_stock).toBe('0');
    });
  });

  describe('What a void gives back (R7, note 7551443316)', () => {
    it('counts only Return Lines in effect: the returnable of the Issue Line rises by the voided line and คืนแล้ว drops, so a return up to it is accepted and one beyond refused', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id, lineId } = await issuedFor(requestable, stockMaterial, '5', '4');
      const { material_return_id: returnId } = await givenBack(id, [[lineId, true, '3', ream], [lineId, false, '1', ream]]);
      expect((await returnContextOf(id)).issue_lines[0].returnable).toBe('0');
      const unusable = (await materialReturnOf(returnId)).lines[1].id as string;

      expect((await voidReturn(returnId, { lineIds: [unusable], version: 1 })).statusCode).toBe(200);

      expect((await returnContextOf(id)).issue_lines[0].returnable).toBe('1');
      expect((await requestOf(id, officer)).requested_items[0].returned_quantity).toBe('3');
      const beyond = await giveBack(id, [[lineId, false, '2', ream]]);
      expect(beyond.statusCode).toBe(409);
      expect(beyond.json()).toMatchObject({ code: 'NOT_RETURNABLE', message: expect.stringMatching(/^The Material Return cannot be saved: lines\[0\]/) });
      expect((await giveBack(id, [[lineId, false, '1', ream]])).statusCode).toBe(201);
      expect((await requestOf(id, officer)).requested_items[0].returned_quantity).toBe('4');
    });

    it('no longer holds a Stock Material against an Opening Balance once the line of a Material Return without a Material Request that named it is voided', async () => {
      const stockMaterial = await materials.created({ base_unit: { unit_id: ream, whole_number_only: false } });
      const { material_return_id: returnId } = await takenBack('คืนจากงานก่อนใช้ระบบ', [[stockMaterial, false, '1', ream]]);
      const openingBalance = await openingBalances.draft(openingBalances.complete([openingBalances.line(stockMaterial, ream, '4')]));
      const held = await openingBalances.confirm(openingBalance, 1);
      expect(held.statusCode).toBe(409);
      expect(held.json()).toMatchObject({ code: 'NOT_CONFIRMABLE', message: expect.stringContaining('a Stock Material named by Material Return') });

      expect((await voidReturn(returnId, { version: 1 })).statusCode).toBe(200);

      const confirmed = await openingBalances.confirm(openingBalance, 1);
      expect(confirmed.statusCode, confirmed.body).toBe(200);
    });
  });

  describe('Without a Material Request (R9)', () => {
    it('voids a Usable line of a Material Return without a Material Request with its Reversal and no Material Request history', async () => {
      const stockMaterial = await materials.created({ base_unit: { unit_id: sheet, whole_number_only: true }, alternate_units: [{ unit_id: ream, conversion_factor: '500', whole_number_only: false }] });
      const returnDate = daysBefore(today(), 2);
      const { material_return_id: returnId, return_number: returnNumber } = await takenBack('คืนจากงานก่อนใช้ระบบ', [[stockMaterial, true, '2', ream], [stockMaterial, false, '1', ream]], { returnDate });
      const usable = (await materialReturnOf(returnId)).lines[0].id as string;
      const historyCount = async () => (await api.pool.query('SELECT count(*)::int AS n FROM material_request_history')).rows[0].n;
      const before = await historyCount();

      const res = await voidReturn(returnId, { lineIds: [usable], reason: 'นับซ้ำ', version: 1 });

      expect(res.statusCode, res.body).toBe(200);
      const stock = await stockOf(stockMaterial);
      expect(stock.material.current_stock).toBe('0');
      expect(stock.movements.at(-1)).toMatchObject({
        kind: 'REVERSAL',
        effective_date: returnDate,
        source: { kind: 'MATERIAL_RETURN', id: null, number: returnNumber },
        original_quantity: '2',
        original_unit: { unit_id: ream, name: 'รีม' },
        base_quantity: '-1000',
      });
      expect(await historyCount()).toBe(before);
      expect(await materialReturnOf(returnId)).toMatchObject({ version: 2, is_voided: false, history: [{ kind: 'RECORDED' }, { kind: 'VOIDED', reason: 'นับซ้ำ' }] });
    });
  });

  describe('Refusals (R1, R6)', () => {
    // A Material Return of a Usable and an Unusable line of one Issue Line: its id, its Material Request's and its lines'.
    const twoLines = async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id } = await issuedFor(requestable, stockMaterial, '5', '4').then(async (found) => {
        await givenBack(found.id, [[found.lineId, true, '1', ream], [found.lineId, false, '1', ream]]);
        return found;
      });
      const materialReturn = (await requestOf(id, officer)).material_returns[0];
      return { id, stockMaterial, returnId: materialReturn.id as string, lines: materialReturn.lines.map(({ id: found }: any) => found as string) as string[] };
    };

    it('refuses a stale version with the current one, writing nothing', async () => {
      const { id, stockMaterial, returnId } = await twoLines();
      const before = await snapshotOf(returnId, id, [stockMaterial]);

      const res = await voidReturn(returnId, { version: 2 });

      await expectRefused(
        res,
        409,
        { code: 'STALE_BEFORE_CONFLICT', message: 'The Material Return changed since it was read', current_values: { version: 1 }, expected_values: { version: 2 } },
        returnId,
        id,
        [stockMaterial],
        before
      );
    });

    it('refuses a void of a voided Material Return, a whole one or one naming its lines, with VOIDED', async () => {
      const { id, stockMaterial, returnId, lines } = await twoLines();
      expect((await voidReturn(returnId, { version: 1 })).statusCode).toBe(200);
      const before = await snapshotOf(returnId, id, [stockMaterial]);

      for (const lineIds of [undefined, [lines[0]]]) {
        const res = await voidReturn(returnId, { lineIds, version: 2 });
        await expectRefused(
          res,
          409,
          { code: 'VOIDED', message: 'The Material Return is voided: it cannot be voided again', current_values: { version: 2 }, expected_values: { version: 2 } },
          returnId,
          id,
          [stockMaterial],
          before
        );
      }
    });

    it('refuses a void naming a line already voided with VOIDED, voiding none of the others', async () => {
      const { id, stockMaterial, returnId, lines } = await twoLines();
      expect((await voidReturn(returnId, { lineIds: [lines[1]], version: 1 })).statusCode).toBe(200);
      const before = await snapshotOf(returnId, id, [stockMaterial]);

      const res = await voidReturn(returnId, { lineIds: [lines[0], lines[1]], version: 2 });

      await expectRefused(
        res,
        409,
        { code: 'VOIDED', message: 'line_ids[1] is a voided Return Line: it cannot be voided again', current_values: { version: 2 }, expected_values: { version: 2 } },
        returnId,
        id,
        [stockMaterial],
        before
      );
    });

    it('answers 404 for no Material Return and 400 for an id that is not one', async () => {
      const missing = await api.post(officer, `/material-returns/${crypto.randomUUID()}/void`, { expected_version: 1, reason: 'บันทึกผิด' }, { 'x-retry-token': crypto.randomUUID() });
      expect(missing.statusCode).toBe(404);
      expect(missing.json()).toMatchObject({ code: 'NOT_FOUND', message: 'Material Return not found' });
      const notUuid = await api.post(officer, '/material-returns/not-a-uuid/void', { expected_version: 1, reason: 'บันทึกผิด' }, { 'x-retry-token': crypto.randomUUID() });
      expect(notUuid.statusCode).toBe(400);
      expect(notUuid.json()).toMatchObject({ code: 'INVALID_ID', message: 'Material Return ID must be a valid UUID string' });
    });

    it('needs a nonblank reason of at most 2000 characters, the version and the retry token, writing nothing', async () => {
      const { id, stockMaterial, returnId } = await twoLines();
      const before = await snapshotOf(returnId, id, [stockMaterial]);

      for (const [reason, message] of [
        [' \n ', 'reason must not be blank'],
        ['', 'reason must not be blank'],
        ['ก'.repeat(2001), 'reason must be at most 2000 characters'],
      ] as const) {
        const res = await voidReturn(returnId, { reason, version: 1 });
        await expectRefused(res, 400, { code: 'VALIDATION_FAILED', message }, returnId, id, [stockMaterial], before);
        // A void's 400 names no problem (#371 R2).
        expect(res.json()).toEqual({ statusCode: 400, code: 'VALIDATION_FAILED', error: 'VALIDATION_FAILED', message });
      }
      const unsent = await api.post(officer, `/material-returns/${returnId}/void`, { expected_version: 1 }, { 'x-retry-token': crypto.randomUUID() });
      await expectRefused(unsent, 400, { code: 'VALIDATION_FAILED', message: expect.stringMatching(/^Invalid request payload: reason: /) }, returnId, id, [stockMaterial], before);
      const versionless = await api.post(officer, `/material-returns/${returnId}/void`, { reason: 'บันทึกผิด' }, { 'x-retry-token': crypto.randomUUID() });
      await expectRefused(versionless, 400, { code: 'VALIDATION_FAILED', message: expect.stringMatching(/^Invalid request payload: expected_version: /) }, returnId, id, [stockMaterial], before);
      const untokened = await api.post(officer, `/material-returns/${returnId}/void`, { expected_version: 1, reason: 'บันทึกผิด' });
      await expectRefused(untokened, 400, { code: 'VALIDATION_FAILED', message: expect.stringContaining('retry token') }, returnId, id, [stockMaterial], before);
    });

    it('refuses line_ids naming a line of another Material Return, a line twice, an id that is no UUID or more than 200 ids, writing nothing', async () => {
      const { id, stockMaterial, returnId, lines } = await twoLines();
      const other = await twoLines();
      const before = await snapshotOf(returnId, id, [stockMaterial]);

      for (const [lineIds, message] of [
        [[lines[0], other.lines[0]], 'line_ids[1] is not a Return Line of this Material Return'],
        [[lines[1], lines[0], lines[0].toUpperCase()], 'line_ids[2] repeats line_ids[1]'],
        [[lines[0], 'not-a-uuid'], 'line_ids[1] must be a valid UUID'],
      ] as const) {
        await expectRefused(await voidReturn(returnId, { lineIds: [...lineIds], version: 1 }), 400, { code: 'VALIDATION_FAILED', message }, returnId, id, [stockMaterial], before);
      }
      const tooMany = await voidReturn(returnId, { lineIds: Array.from({ length: 201 }, () => crypto.randomUUID()), version: 1 });
      await expectRefused(tooMany, 400, { code: 'VALIDATION_FAILED', message: expect.stringMatching(/^Invalid request payload: line_ids: /) }, returnId, id, [stockMaterial], before);
    });
  });

  describe('The retry token (fingerprint plan)', () => {
    it('answers a repeated void with the first answer and voids once', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id, lineId } = await issuedFor(requestable, stockMaterial, '5', '4');
      const { material_return_id: returnId } = await givenBack(id, [[lineId, true, '2', ream]]);
      const token = crypto.randomUUID();

      const first = await voidReturn(returnId, { version: 1, token });
      const again = await voidReturn(returnId, { version: 1, token });

      expect(first.statusCode).toBe(200);
      expect(again.statusCode).toBe(200);
      expect(again.json()).toEqual(first.json());
      expect((await stockOf(stockMaterial)).movements.filter(({ kind }: any) => kind === 'REVERSAL')).toHaveLength(1);
      expect((await materialReturnOf(returnId)).history).toHaveLength(2);
    });

    it('refuses the same token with the Material Return, the version, the reason or the lines changed, writing nothing', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id, lineId } = await issuedFor(requestable, stockMaterial, '5', '4');
      const { material_return_id: returnId } = await givenBack(id, [[lineId, true, '1', ream], [lineId, false, '1', ream]]);
      const { material_return_id: otherId } = await givenBack(id, [[lineId, true, '1', ream]]);
      const [usable, unusable] = (await materialReturnOf(returnId)).lines.map(({ id: found }: any) => found as string);
      const token = crypto.randomUUID();
      const options = { lineIds: [unusable], reason: 'บันทึกผิด', version: 1, token };
      expect((await voidReturn(returnId, options)).statusCode).toBe(200);
      const before = await snapshotOf(returnId, id, [stockMaterial]);
      const otherBefore = await materialReturnOf(otherId);

      for (const [label, res] of [
        ['the Material Return', await voidReturn(otherId, options)],
        ['the version', await voidReturn(returnId, { ...options, version: 2 })],
        ['the reason', await voidReturn(returnId, { ...options, reason: 'บันทึกซ้ำ' })],
        ['the lines', await voidReturn(returnId, { ...options, lineIds: [usable] })],
      ] as const) {
        expect(res.statusCode, label).toBe(409);
        expect(res.json(), label).toMatchObject({ code: 'RETRY_TOKEN_PAYLOAD_MISMATCH', message: 'Retry token reused with different payload is rejected without writes' });
      }
      expect(await snapshotOf(returnId, id, [stockMaterial])).toEqual(before);
      expect(await materialReturnOf(otherId)).toEqual(otherBefore);
    });
  });

  describe('Permissions (R10, Q17)', () => {
    it('voids only for the holder of material-issue:record with the CSRF token, refusing the six other roles and anyone without a session, and fails closed when the lookup fails, writing nothing', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id, lineId } = await issuedFor(requestable, stockMaterial, '5', '2');
      const { material_return_id: returnId } = await givenBack(id, [[lineId, true, '1', ream]]);
      const before = await snapshotOf(returnId, id, [stockMaterial]);
      const others = await Promise.all(
        (['ADMINISTRATOR', 'READ_ONLY', 'ASSET_CUSTODIAN', 'VERIFICATION_STAFF', 'SYSTEM_MAINTAINER', 'REQUESTER'] as const).map((role) => api.actor(`return_void_${role.toLowerCase()}`, role))
      );
      const body = { expected_version: 1, reason: 'บันทึกผิด' };

      for (const other of [...others, requester]) {
        const res = await voidReturn(returnId, { version: 1, actor: other });
        expect(res.statusCode).toBe(403);
        expect(res.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
      }
      const anonymous = await api.app.inject({ method: 'POST', url: `/material-returns/${returnId}/void`, headers: { 'content-type': 'application/json', 'x-retry-token': crypto.randomUUID() }, payload: body });
      expect([401, 403]).toContain(anonymous.statusCode);
      const withoutCsrf = await api.app.inject({
        method: 'POST',
        url: `/material-returns/${returnId}/void`,
        headers: { 'content-type': 'application/json', 'x-retry-token': crypto.randomUUID(), cookie: officer.cookie },
        payload: body,
      });
      expect(withoutCsrf.statusCode).toBe(403);
      const denied = await withCapabilityAnswer(api.app, 'material-issue:record', async () => false, () => voidReturn(returnId, { version: 1 }));
      expect(denied.statusCode).toBe(403);
      expect(denied.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
      const failed = await withCapabilityAnswer(api.app, 'material-issue:record', async () => { throw new Error('lookup failed'); }, () => voidReturn(returnId, { version: 1 }));
      expect(failed.statusCode).toBe(500);
      expect(failed.json().error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected internal server error occurred.' });
      expect(await snapshotOf(returnId, id, [stockMaterial])).toEqual(before);
      expect((await voidReturn(returnId, { version: 1 })).statusCode).toBe(200);
    });

    it('offers "ยกเลิกรายการ" on the page only to a holder of material-issue:record while the Material Return is not voided, failing closed', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id, lineId } = await issuedFor(requestable, stockMaterial, '5', '2');
      const { material_return_id: returnId } = await givenBack(id, [[lineId, true, '1', ream]]);
      const admin = await api.actor('admin_return_void_page', 'ADMINISTRATOR');

      expect((await materialReturnOf(returnId)).can_void).toBe(true);
      expect((await materialReturnOf(returnId, admin)).can_void).toBe(false);
      const denied = await withCapabilityAnswer(api.app, 'material-issue:record', async () => false, () => materialReturnOf(returnId));
      expect(denied.can_void).toBe(false);
      const failed = await withCapabilityAnswer(api.app, 'material-issue:record', async () => { throw new Error('lookup failed'); }, () => api.get(officer, `/material-returns/${returnId}`));
      expect(failed.statusCode).toBe(500);
      expect(failed.json().error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected internal server error occurred.' });
      expect((await voidReturn(returnId, { version: 1 })).statusCode).toBe(200);
      expect((await materialReturnOf(returnId)).can_void).toBe(false);
    });
  });

  describe('Reads (R11, SQ2)', () => {
    it('shows ยกเลิกแล้ว on the list, and on the Material Request page with the reason, who and when for the office and the mark alone for the Requester', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id, itemId, lineId } = await issuedFor(requestable, stockMaterial, '5', '4');
      const { material_return_id: kept, return_number: keptNumber } = await givenBack(id, [[lineId, true, '1', ream], [lineId, false, '1', ream]]);
      const { material_return_id: voidedId, return_number: voidedNumber } = await givenBack(id, [[lineId, true, '2', ream]]);
      const unusable = (await materialReturnOf(kept)).lines[1].id as string;
      expect((await voidReturn(kept, { lineIds: [unusable], reason: 'ไม่ได้ชำรุดจริง', version: 1 })).statusCode).toBe(200);
      expect((await voidReturn(voidedId, { reason: 'รับคืนซ้ำ', version: 1 })).statusCode).toBe(200);
      const voidedAt = (await materialReturnOf(voidedId)).history[1].recorded_at as string;
      const lineVoidedAt = (await materialReturnOf(kept)).history[1].recorded_at as string;

      const list = (await api.get(officer, '/material-returns?limit=100')).json().items;
      expect(list.find(({ id: found }: any) => found === kept).is_voided).toBe(false);
      expect(list.find(({ id: found }: any) => found === voidedId).is_voided).toBe(true);

      const office = (await requestOf(id, officer)).material_returns;
      expect(office.map(({ return_number, is_voided }: any) => ({ return_number, is_voided }))).toEqual([
        { return_number: keptNumber, is_voided: false },
        { return_number: voidedNumber, is_voided: true },
      ]);
      expect(office[0].lines.map(({ is_voided, voided }: any) => ({ is_voided, voided }))).toEqual([
        { is_voided: false, voided: null },
        { is_voided: true, voided: { reason: 'ไม่ได้ชำรุดจริง', voided_by: officer.id, voided_by_username: 'officer_return_void', voided_at: lineVoidedAt } },
      ]);
      expect(office[1].lines[0].voided).toEqual({ reason: 'รับคืนซ้ำ', voided_by: officer.id, voided_by_username: 'officer_return_void', voided_at: voidedAt });

      const own = (await requestOf(id, requester)).material_returns;
      expect(own).toEqual([
        {
          return_number: keptNumber,
          return_date: today(),
          returned_by_name: null,
          is_voided: false,
          lines: [
            { requested_item_id: itemId, stock_material_name: expect.any(String), is_usable: true, quantity: '1', unit: { unit_id: ream, name: 'รีม' }, is_voided: false },
            { requested_item_id: itemId, stock_material_name: expect.any(String), is_usable: false, quantity: '1', unit: { unit_id: ream, name: 'รีม' }, is_voided: true },
          ],
        },
        {
          return_number: voidedNumber,
          return_date: today(),
          returned_by_name: null,
          is_voided: true,
          lines: [{ requested_item_id: itemId, stock_material_name: expect.any(String), is_usable: true, quantity: '2', unit: { unit_id: ream, name: 'รีม' }, is_voided: true }],
        },
      ]);
      expect(JSON.stringify(own)).not.toContain('รับคืนซ้ำ');
    });

    // R11: the page reads its header, lines and history in one snapshot, as a void changes all three at once. A void
    // takes every table the page reads after its header, so the write that commits while the page waits is a Material
    // Correction of a line's Stock Material name, as L8 of the order test writes it.
    it('reads its page in one snapshot: a rename that commits while the page is being read shows nowhere on it', async () => {
      const stockMaterial = await materials.created({ name: 'กระดาษ ยกเลิก snapshot ชื่อเดิม', base_unit: { unit_id: ream, whole_number_only: false } });
      const { material_return_id: returnId } = await takenBack('คืนจากงานก่อนใช้ระบบ', [[stockMaterial, false, '1', ream]]);
      const before = await materialReturnOf(returnId);

      // The page waits at its lines, which name their Units, after it has read the header; the rename touches no Unit.
      const [page] = await whileWriting(
        { sql: 'LOCK TABLE units IN ACCESS EXCLUSIVE MODE', params: [] },
        () => [api.get(officer, `/material-returns/${returnId}`)],
        async () => {
          await untilWaitingOnTable('units');
          await api.pool.query('UPDATE stock_materials SET name = $2, version = version + 1 WHERE id = $1', [stockMaterial, 'กระดาษ ยกเลิก snapshot ชื่อใหม่']);
        }
      );

      expect(page.statusCode, page.body).toBe(200);
      expect(page.json()).toEqual(before);
      expect((await materialReturnOf(returnId)).lines[0].stock_material_name).toBe('กระดาษ ยกเลิก snapshot ชื่อใหม่');
    });
  });

  // F013-T5 (#337 R9, #332 P6): a Replacement in effect stands on the Unusable Return Line it replaces.
  describe('Held by a Replacement (HELD_BY_LATER_RECORD, #337 R9)', () => {
    // A Material Return of a Usable and an Unusable line of one Issue Line, the Unusable one replaced by two Replacements
    // that take the stock to nothing: their ids and numbers, the Material Return's, its lines' and its Material Request's.
    const heldTwice = async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '5');
      const { id, lineId } = await issuedFor(requestable, stockMaterial, '4', '4');
      const { material_return_id: returnId } = await givenBack(id, [[lineId, true, '1', ream], [lineId, false, '3', ream]]);
      const [usable, unusable] = (await materialReturnOf(returnId)).lines.map(({ id: found }: any) => found as string);
      const first = await replaced(returnId, [[unusable, stockMaterial, '1', ream]]);
      const second = await replaced(returnId, [[unusable, stockMaterial, '1', ream]]);
      expect((await stockOf(stockMaterial)).material.current_stock).toBe('0');
      return { id, stockMaterial, returnId, usable, unusable, first, second };
    };
    const heldBy = (...replacements: { replacement_id: string; replacement_number: string }[]) => ({
      code: 'HELD_BY_LATER_RECORD',
      message: `The Material Return is held by later records: ${replacements.map(({ replacement_number: number }) => `Replacement ${number}`).join(', ')}`,
      held_by: replacements.map(({ replacement_id, replacement_number }) => ({ replacement_id, replacement_number })),
    });

    it('refuses a void of the whole Material Return or of the Unusable line while a Replacement in effect names it, naming each, lowest number first, before today\'s Current Stock; a Usable line alone is not held', async () => {
      const { id, stockMaterial, returnId, usable, unusable, first, second } = await heldTwice();
      const before = await snapshotOf(returnId, id, [stockMaterial]);

      for (const lineIds of [undefined, [unusable], [usable, unusable]]) {
        const res = await voidReturn(returnId, { lineIds, version: 1 });
        await expectRefused(res, 409, heldBy(first, second), returnId, id, [stockMaterial], before);
        expect(res.json().held_by).toHaveLength(2);
      }
      // The Usable line alone is held by nothing; its Reversal would take the stock below nothing.
      const usableOnly = await voidReturn(returnId, { lineIds: [usable], version: 1 });
      expect(usableOnly.statusCode).toBe(409);
      expect(usableOnly.json()).toMatchObject({ code: 'INSUFFICIENT_STOCK', message: expect.stringMatching(/^The write would leave Current Stock below nothing: /) });
    });

    it('refuses a void naming a voided line with VOIDED before the hold, and accepts the void once every Replacement holding the line is voided', async () => {
      const { id, stockMaterial, returnId, usable, unusable, first, second } = await heldTwice();
      await receipts.received([receipts.line(stockMaterial, ream, '1')]);
      expect((await voidReturn(returnId, { lineIds: [usable], version: 1 })).statusCode).toBe(200);
      const before = await snapshotOf(returnId, id, [stockMaterial]);

      await expectRefused(
        await voidReturn(returnId, { lineIds: [unusable, usable], version: 2 }),
        409,
        { code: 'VOIDED', message: 'line_ids[1] is a voided Return Line: it cannot be voided again' },
        returnId,
        id,
        [stockMaterial],
        before
      );
      expect((await voidReplacement(first.replacement_id)).statusCode).toBe(200);
      const held = await voidReturn(returnId, { version: 2 });
      expect(held.statusCode).toBe(409);
      expect(held.json()).toEqual({ statusCode: 409, error: 'HELD_BY_LATER_RECORD', ...heldBy(second) });

      expect((await voidReplacement(second.replacement_id)).statusCode).toBe(200);
      const accepted = await voidReturn(returnId, { version: 2 });

      expect(accepted.statusCode, accepted.body).toBe(200);
      expect(await materialReturnOf(returnId)).toMatchObject({ version: 3, is_voided: true });
    });
  });
});
