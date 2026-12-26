import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { withCapabilityAnswer } from './support/capability-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialIssueHelpers } from './support/material-issue-helpers.ts';
import { materialReceiptHelpers } from './support/material-receipt-helpers.ts';
import { materialRequestHelpers } from './support/material-request-helpers.ts';
import { materialReturnHelpers, type ReturnLine } from './support/material-return-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';

const DAY = 86_400_000;

// F013-T1 (#333, #332): the Supply Officer records a Material Return (รับคืนวัสดุ) against a Material Request: Return
// Lines, each naming an Issue Line in effect, Usable (ใช้ต่อได้), which adds a รับคืนวัสดุ Stock Movement putting stock
// back, or Unusable (ใช้ต่อไม่ได้), which moves none, never together beyond what the Issue Line handed over; คืนแล้ว
// follows, and nothing of the Material Issue, the Issued Quantity, the Remaining-to-Issue or the state changes (MRT-01–
// MRT-05, MRQ-38, MRQ-39, Q2–Q6, Q21, Q25, P1–P9; start decisions SQ1–SQ4, comment 7539887648). The order tests are in
// material-return-order.test.ts.
describe('Material Return (Seam A - F013-T1)', () => {
  let api: ApiHarness;
  let requester: Actor;
  let officer: Actor;
  let readonly: Actor;
  let admin: Actor;
  let ream: string;
  let sheet: string;
  // The application's today runs ten days after the real one; the Material Requests are made on the real day and issued
  // two days later, so a Material Return may fall between the Issue Date and today.
  const clock = () => new Date(Date.now() + 10 * DAY);
  const today = () => bangkokDate(clock());
  const daysBefore = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) - days * DAY).toISOString().slice(0, 10);
  const issueDay = () => daysBefore(today(), 8);

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const { item, created, requestOf, allow } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
  const { requestableIn, add } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));
  const receipts = materialReceiptHelpers(() => ({ api, officer, reader: readonly }));
  const { issued } = materialIssueHelpers(() => ({ api, officer, issueDate: issueDay() }));
  const { giveBack, givenBack, returnContextOf } = materialReturnHelpers(() => ({ api, officer, returnDate: today() }));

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

  // The units of a Stock Material counted in แผ่น with รีม as an Alternate Unit of 500 แผ่น.
  const inSheets = () => ({ base_unit: { unit_id: sheet, whole_number_only: true }, alternate_units: [{ unit_id: ream, conversion_factor: '500', whole_number_only: false }] });

  // A Material Request of one Requested Item of `requestable` asking for `asked`, ให้จ่าย from `stockMaterial` and
  // `handed` of it handed over in รีม: its id, the Requested Item's and the Issue Line's, with the Issue Number.
  const issuedFor = async (requestable: string, stockMaterial: string, asked: string, handed: string) => {
    const { material_request_id: id } = await created([item(requestable, asked)]);
    const itemId = (await requestOf(id)).requested_items[0].id as string;
    expect((await allow(id, itemId, [[stockMaterial, asked]])).statusCode).toBe(200);
    const { material_issue_id: issueId, issue_number: issueNumber } = await issued(id, [[itemId, stockMaterial, handed]]);
    const lineId = (await returnContextOf(id)).issue_lines.find(({ material_issue_id: found }: any) => found === issueId).id as string;
    return { id, itemId, issueId, issueNumber, lineId };
  };

  // The Stock Material's page and its Stock Movements, newest last, as a holder of material:view reads them.
  const stockOf = async (stockMaterial: string) => ({
    material: await materials.materialOf(stockMaterial),
    movements: (await api.get(readonly, `/stock-materials/${stockMaterial}/stock-movements?limit=100`)).json().items,
  });

  // What a refused Material Return must leave as it was: the Material Request's page and each Stock Material's stock.
  const snapshotOf = async (id: string, stockMaterials: string[]) => ({
    request: await requestOf(id, officer),
    stock: await Promise.all(stockMaterials.map(stockOf)),
  });

  // A Material Return refused with exactly `problems` (#333 SQ2, the shape of NOT_ISSUABLE), leaving the Material Request
  // `id` and the stock of `stockMaterials` as they were read before.
  const expectNotReturnable = async (res: Answer, id: string, stockMaterials: string[], before: unknown, problems: Record<string, unknown>[]) => {
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'NOT_RETURNABLE', message: `The Material Return cannot be saved: ${problems.map(({ message }) => message).join('; ')}` });
    expect(res.json().problems).toEqual(problems);
    expect(await snapshotOf(id, stockMaterials)).toEqual(before);
  };

  beforeAll(async () => {
    api = await startApiHarness({ clock });
    requester = await api.actor('requester_return', 'REQUESTER');
    officer = await api.actor('officer_return', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_return', 'READ_ONLY');
    admin = await api.actor('admin_return', 'ADMINISTRATOR');
    ream = await materials.unitNamed('รีม');
    sheet = await materials.unitNamed('แผ่น');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  describe('Recording a Material Return (MRT-01, MRT-03, MRT-04, MRT-05, MRQ-38, MRQ-39, Q2, Q4, Q5, P1, P3)', () => {
    it('takes back part of an Issue Line Usable: its id and Return Number, one history line naming it, คืนแล้ว, and one รับคืนวัสดุ Stock Movement on the Material Return Date putting the stock back', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id, itemId, lineId } = await issuedFor(requestable, stockMaterial, '5', '4');
      const before = await requestOf(id, officer);
      expect(before.requested_items[0]).toMatchObject({ issued_quantity: '4', remaining_to_issue: '1', returned_quantity: '0' });
      const returnDate = daysBefore(today(), 3);

      const res = await giveBack(id, [[lineId, true, '1', ream]], { returnDate });

      expect(res.statusCode, res.body).toBe(201);
      expect(res.json()).toEqual({ material_return_id: expect.stringMatching(/^[0-9a-f-]{36}$/), return_number: expect.stringMatching(/^\d+$/) });
      const { return_number: returnNumber } = res.json();
      const page = await requestOf(id, officer);
      // คืนแล้ว follows; จ่ายแล้ว, ค้างจ่าย and the state stay (MRQ-38, MRQ-39).
      expect(page).toMatchObject({ version: before.version + 1, state: before.state, can_issue: before.can_issue, can_return: true });
      expect(page.requested_items[0]).toEqual({ ...before.requested_items[0], returned_quantity: '1' });
      expect(page.history.at(-1)).toEqual({
        version: before.version + 1,
        kind: 'MATERIAL_RETURNED',
        requested_item_ids: [itemId],
        issue_number: null,
        return_number: returnNumber,
        // F013-T5 (#337 R6): a Replacement's Replacement Number, null for every other kind.
        replacement_number: null,
        note: null,
        recorded_by: officer.id,
        recorded_by_username: 'officer_return',
        recorded_at: expect.any(String),
      });
      expect(page.history.slice(0, -1).every(({ return_number }: any) => return_number === null)).toBe(true);
      const after = await stockOf(stockMaterial);
      expect(after.material).toMatchObject({ current_stock: '7' });
      expect(after.movements.at(-1)).toEqual({
        id: expect.any(String),
        kind: 'MATERIAL_RETURN',
        effective_date: returnDate,
        source: { kind: 'MATERIAL_RETURN', id: null, number: returnNumber },
        original_quantity: '1',
        original_unit: { unit_id: ream, name: 'รีม' },
        base_unit: { unit_id: ream, name: 'รีม' },
        conversion_factor: '1',
        base_quantity: '1',
        balance: '7',
        negative_running_balance: false,
        recorded_by: officer.id,
        recorded_by_username: 'officer_return',
        recorded_at: expect.any(String),
      });
    });

    it('takes back Usable and Unusable of one Issue Line in other Units: คืนแล้ว counts both by the Issue Line\'s factor, only the Usable line moves stock, and the page lists the Material Return with its lines', async () => {
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const stockMaterial = await stocked(requestable, '5000', inSheets());
      const { name: stockMaterialName } = await materials.materialOf(stockMaterial);
      const { id, itemId, issueId, issueNumber, lineId } = await issuedFor(requestable, stockMaterial, '5', '4');
      const movementsBefore = (await stockOf(stockMaterial)).movements;

      const { material_return_id: returnId, return_number: returnNumber } = await givenBack(id, [
        [lineId, true, '250', sheet],
        [lineId, false, '1', ream],
      ]);

      const page = await requestOf(id, officer);
      expect(page.requested_items[0]).toMatchObject({ issued_quantity: '4', remaining_to_issue: '1', returned_quantity: '1.5' });
      expect(page.material_returns).toEqual([
        {
          id: returnId,
          return_number: returnNumber,
          return_date: today(),
          returned_by_name: null,
          note: null,
          recorded_by: officer.id,
          recorded_by_username: 'officer_return',
          recorded_at: expect.any(String),
          is_voided: false,
          lines: [
            {
              id: expect.any(String),
              position: 0,
              material_issue_line_id: lineId,
              material_issue_id: issueId,
              issue_number: issueNumber,
              requested_item_id: itemId,
              stock_material_id: stockMaterial,
              stock_material_name: stockMaterialName,
              is_usable: true,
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
              id: expect.any(String),
              position: 1,
              material_issue_line_id: lineId,
              material_issue_id: issueId,
              issue_number: issueNumber,
              requested_item_id: itemId,
              stock_material_id: stockMaterial,
              stock_material_name: stockMaterialName,
              is_usable: false,
              quantity: '1',
              unit: { unit_id: ream, name: 'รีม' },
              request_unit: { unit_id: ream, name: 'รีม' },
              request_unit_quantity: '1',
              base_quantity: '500',
              base_unit: { unit_id: sheet, name: 'แผ่น' },
              is_voided: false,
              voided: null,
            },
          ],
        },
      ]);
      // One รับคืนวัสดุ Stock Movement, for the Usable line in its own Unit and snapshot; none for the Unusable one
      // (MRT-04, MRT-05).
      const after = await stockOf(stockMaterial);
      expect(after.material).toMatchObject({ current_stock: '3250' });
      expect(after.movements).toHaveLength(movementsBefore.length + 1);
      expect(after.movements.at(-1)).toMatchObject({
        kind: 'MATERIAL_RETURN',
        source: { kind: 'MATERIAL_RETURN', id: null, number: returnNumber },
        original_quantity: '250',
        original_unit: { unit_id: sheet, name: 'แผ่น' },
        base_unit: { unit_id: sheet, name: 'แผ่น' },
        conversion_factor: '1',
        base_quantity: '250',
        balance: '3250',
      });
      // Recorded At is the real time, not the Material Return Date (MSL-07).
      expect(Math.abs(Date.parse(after.movements.at(-1).recorded_at) - Date.now())).toBeLessThan(60_000);
      // The movement names the Usable Return Line, which keeps it; the Unusable line keeps none.
      const lines = await api.pool.query(
        `SELECT l.position, l.is_usable, l.stock_movement_id = m.id AS keeps_it, trim_scale(l.request_unit_conversion_factor)::text AS request_unit_conversion_factor
         FROM material_return_lines l LEFT JOIN stock_movements m ON m.material_return_line_id = l.id WHERE l.material_return_id = $1 ORDER BY l.position`,
        [returnId]
      );
      expect(lines.rows).toEqual([
        { position: 0, is_usable: true, keeps_it: true, request_unit_conversion_factor: '500' },
        { position: 1, is_usable: false, keeps_it: null, request_unit_conversion_factor: '500' },
      ]);
    });

    it('takes back lines of two Material Issues and two Requested Items, with Return Numbers that run on: the history names the Requested Items in the order they first appear', async () => {
      const requestable = await requestableIn(ream);
      const otherKind = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '20');
      expect((await add(otherKind, stockMaterial)).statusCode).toBe(200);
      const { material_request_id: id } = await created([item(requestable, '5'), item(otherKind, '5')]);
      const [itemId, otherItem] = (await requestOf(id)).requested_items.map(({ id: found }: any) => found as string);
      expect((await allow(id, itemId, [[stockMaterial, '5']])).statusCode).toBe(200);
      expect((await allow(id, otherItem, [[stockMaterial, '5']])).statusCode).toBe(200);
      const first = await issued(id, [[itemId, stockMaterial, '2']]);
      const second = await issued(id, [[otherItem, stockMaterial, '3'], [itemId, stockMaterial, '1']], { issueDate: daysBefore(today(), 5) });
      const context = await returnContextOf(id);
      // By Issue Number, then position.
      expect(context.issue_lines.map(({ material_issue_id: issueId, requested_item_id: found }: any) => [issueId, found])).toEqual([
        [first.material_issue_id, itemId],
        [second.material_issue_id, otherItem],
        [second.material_issue_id, itemId],
      ]);
      const [firstLine, otherLine, secondLine] = context.issue_lines.map(({ id: found }: any) => found as string);

      const earlier = await givenBack(id, [[firstLine, true, '1', ream]]);
      const later = await givenBack(id, [
        [otherLine, false, '1', ream],
        [secondLine, true, '1', ream],
        [firstLine, false, '1', ream],
      ]);

      expect(BigInt(later.return_number)).toBeGreaterThan(BigInt(earlier.return_number));
      const page = await requestOf(id, officer);
      expect(page.history.slice(-2).map(({ kind, requested_item_ids: ids, return_number: number }: any) => [kind, ids, number])).toEqual([
        ['MATERIAL_RETURNED', [itemId], earlier.return_number],
        ['MATERIAL_RETURNED', [otherItem, itemId], later.return_number],
      ]);
      expect(page.requested_items.map(({ returned_quantity: returned }: any) => returned)).toEqual(['3', '1']);
      expect(page.material_returns.map(({ return_number: number, lines }: any) => [number, lines.map(({ issue_number: issueNumber }: any) => issueNumber)])).toEqual([
        [earlier.return_number, [first.issue_number]],
        [later.return_number, [second.issue_number, second.issue_number, first.issue_number]],
      ]);
      expect((await stockOf(stockMaterial)).material).toMatchObject({ current_stock: '16' });
    });

    it('accepts a Stock Material gone Inactive (Q12), and keeps ผู้นำมาคืน and the note trimmed, storing an empty one as absent', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id, lineId } = await issuedFor(requestable, stockMaterial, '5', '4');
      expect((await materials.inactivate(stockMaterial, { expected_version: (await materials.materialOf(stockMaterial)).version })).statusCode).toBe(200);
      expect((await returnContextOf(id)).issue_lines[0].stock_material).toMatchObject({ id: stockMaterial, is_active: false });

      await givenBack(id, [[lineId, true, '1', ream]], { extra: { returned_by_name: '  สมชาย ใจดี  ', note: '  เหลือจากงานประชุม\nส่งคืน  ' } });
      await givenBack(id, [[lineId, true, '1', ream]], { extra: { returned_by_name: '   ', note: '' } });

      expect((await requestOf(id, officer)).material_returns.map(({ returned_by_name: name, note }: any) => [name, note])).toEqual([
        ['สมชาย ใจดี', 'เหลือจากงานประชุม\nส่งคืน'],
        [null, null],
      ]);
      expect((await stockOf(stockMaterial)).material).toMatchObject({ current_stock: '8', is_active: false });
    });

    it('changes no Feature 012 figure: จ่ายแล้ว, ค้างจ่าย, the states, the Awaiting Issue, the issue form and the Material Issue stay as they were (MRQ-39)', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '20');
      const { id, issueId, lineId } = await issuedFor(requestable, stockMaterial, '5', '4');
      const { material_request_id: pendingId } = await created([item(requestable, '3')]);
      const pendingItem = (await requestOf(pendingId)).requested_items[0].id as string;
      const awaiting = async () => {
        const res = await api.get(officer, `/material-requests/${pendingId}/requested-items/${pendingItem}/decision-context`);
        expect(res.statusCode, res.body).toBe(200);
        return res.json().compatible_stock_materials.map(({ stock_material_id: found, awaiting_issue: figure }: any) => [found, figure]);
      };
      const issueContext = async () => {
        const { version: _version, ...rest } = (await api.get(officer, `/material-requests/${id}/issue-context`)).json();
        return rest;
      };
      const before = { request: await requestOf(id, officer), awaiting: await awaiting(), issueContext: await issueContext(), issue: (await api.get(officer, `/material-issues/${issueId}`)).json() };
      expect(before.awaiting).toEqual([[stockMaterial, '1']]);

      await givenBack(id, [
        [lineId, true, '3', ream],
        [lineId, false, '1', ream],
      ]);

      const page = await requestOf(id, officer);
      expect(page).toMatchObject({ state: before.request.state, can_issue: before.request.can_issue });
      expect(page.requested_items).toEqual(before.request.requested_items.map((found: any) => ({ ...found, returned_quantity: '4' })));
      expect(page.material_issues).toEqual(before.request.material_issues);
      expect(await awaiting()).toEqual(before.awaiting);
      // The issue form reads the Current Stock the Usable line put back, and nothing else changes.
      expect(await issueContext()).toEqual(JSON.parse(JSON.stringify(before.issueContext).replace('"current_stock":"16"', '"current_stock":"19"')));
      expect((await api.get(officer, `/material-issues/${issueId}`)).json()).toEqual(before.issue);
    });
  });

  describe('Rules when it is saved (NOT_RETURNABLE, MRT-02, MRT-03, MC-06, MC-08, MC-14, Q4, Q6, Q25, P6; #333 SQ2–SQ4)', () => {
    it('caps an Issue Line\'s Return Lines, Usable and Unusable together, within one Material Return and across them, at what it handed over, naming its returnable; exactly all of it is accepted', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id, issueNumber, lineId } = await issuedFor(requestable, stockMaterial, '5', '4');
      await givenBack(id, [[lineId, true, '2', ream]]);
      const before = await snapshotOf(id, [stockMaterial]);
      const beyond = (position: number, returnable: string) => ({
        field: `lines[${position}].quantity`,
        message: `lines[${position}].quantity takes its Issue Line of Material Issue ${issueNumber} beyond its returnable of ${returnable} รีม`,
        code: 'ABOVE_RETURNABLE',
        material_issue_line_id: lineId,
        returnable,
        base_unit: { unit_id: ream, name: 'รีม' },
      });

      await expectNotReturnable(await giveBack(id, [[lineId, true, '2.5', ream]], { extra: {} }), id, [stockMaterial], before, [beyond(0, '2')]);
      await expectNotReturnable(
        await giveBack(id, [
          [lineId, true, '1', ream],
          [lineId, false, '1.5', ream],
        ]),
        id,
        [stockMaterial],
        before,
        [beyond(0, '2'), beyond(1, '2')]
      );
      expect((await returnContextOf(id)).issue_lines[0].returnable).toBe('2');

      await givenBack(id, [
        [lineId, true, '1', ream],
        [lineId, false, '1', ream],
      ]);

      expect((await returnContextOf(id)).issue_lines[0].returnable).toBe('0');
      const spent = await snapshotOf(id, [stockMaterial]);
      expect(spent.request.requested_items[0].returned_quantity).toBe('4');
      await expectNotReturnable(await giveBack(id, [[lineId, false, '0.5', ream]]), id, [stockMaterial], spent, [beyond(0, '0')]);
    });

    it('refuses an Issue Line of another Material Request, any line of a Material Request with nothing issued, an Issue Line named twice Usable, and no line at all', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id, issueNumber, lineId } = await issuedFor(requestable, stockMaterial, '5', '2');
      const other = await issuedFor(requestable, stockMaterial, '5', '2');
      const { material_request_id: emptyId } = await created([item(requestable, '1')]);
      const before = await snapshotOf(id, [stockMaterial]);
      const notInEffect = (position: number) => ({
        field: `lines[${position}].material_issue_line_id`,
        message: `lines[${position}].material_issue_line_id is not an Issue Line in effect of this Material Request`,
        code: 'UNKNOWN_ISSUE_LINE',
      });
      const again = { code: 'REPEATED_ISSUE_LINE', stock_material: { id: stockMaterial, name: (await materials.materialOf(stockMaterial)).name }, issue_number: issueNumber };

      await expectNotReturnable(
        await giveBack(id, [
          [other.lineId, true, '1', ream],
          [crypto.randomUUID(), true, '1', ream],
          [lineId, true, '1', ream],
        ]),
        id,
        [stockMaterial],
        before,
        [notInEffect(0), notInEffect(1)]
      );
      await expectNotReturnable(
        await giveBack(id, [
          [lineId, false, '0.5', ream],
          [lineId, true, '0.5', ream],
          [lineId, true, '0.25', ream],
          [lineId, false, '0.25', ream],
        ]),
        id,
        [stockMaterial],
        before,
        [
          { field: 'lines[2].is_usable', message: 'lines[2].is_usable names the Issue Line of lines[1] as Usable again', ...again, repeated_line: 1, is_usable: true },
          { field: 'lines[3].is_usable', message: 'lines[3].is_usable names the Issue Line of lines[0] as Unusable again', ...again, repeated_line: 0, is_usable: false },
        ]
      );
      await expectNotReturnable(await giveBack(id, []), id, [stockMaterial], before, [{ field: 'lines', message: 'lines must hold at least one line', code: 'NO_LINE' }]);

      // A Material Request with nothing issued offers nothing to take back.
      const empty = await snapshotOf(emptyId, []);
      expect(empty.request.can_return).toBe(false);
      expect((await returnContextOf(emptyId)).issue_lines).toEqual([]);
      await expectNotReturnable(await giveBack(emptyId, [[lineId, true, '1', ream]]), emptyId, [], empty, [notInEffect(0)]);
    });

    it('applies the quantity rules of its Unit and Base Unit, an active Unit of the Stock Material, and the Request Unit within four decimal places, never rounding, with no whole-number rule of the Requestable Material (Q25, #333 SQ1, SQ3)', async () => {
      // แผ่น whole numbers, รีม 3 แผ่น in fractions, กล่อง 100 แผ่น soon Inactive; the Requestable Material counts รีม in
      // whole numbers.
      const pack = await materials.unitNamed();
      const box = await materials.unitNamed();
      const stranger = await materials.unitNamed();
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '300', {
        base_unit: { unit_id: sheet, whole_number_only: true },
        alternate_units: [
          { unit_id: ream, conversion_factor: '3', whole_number_only: false },
          { unit_id: box, conversion_factor: '100', whole_number_only: false },
        ],
      });
      // A Stock Material counted in fractions of แผ่น, for the same kind of Requestable Material counted in whole รีม.
      const wholeToo = await requestableIn(ream);
      const fine = await stocked(wholeToo, '300', {
        base_unit: { unit_id: sheet, whole_number_only: false },
        alternate_units: [{ unit_id: ream, conversion_factor: '3', whole_number_only: false }, { unit_id: pack, conversion_factor: '0.5', whole_number_only: false }],
      });
      const { id, lineId } = await issuedFor(requestable, stockMaterial, '20', '20');
      const units = materials.unitsAsRead(await materials.materialOf(stockMaterial));
      expect((await materials.replaceUnits(stockMaterial, { ...units, alternate_units: units.alternate_units.map((unit: any) => (unit.unit_id === box ? { ...unit, is_active: false } : unit)) })).statusCode).toBe(200);
      const fineIssue = await issuedFor(wholeToo, fine, '20', '20');
      const before = await snapshotOf(id, [stockMaterial]);
      const quantity = (position: number, message: string, code: string) => ({ field: `lines[${position}].quantity`, message: `lines[${position}].quantity ${message}`, code });
      const unit = (position: number, message: string, code: string) => ({ field: `lines[${position}].unit_id`, message: `lines[${position}].unit_id ${message}`, code });
      const inexact = (position: number) => ({
        ...quantity(position, 'does not come out in the Request Unit (รีม) within four decimal places', 'NOT_EXACT_IN_REQUEST_UNIT'),
        request_unit: { unit_id: ream, name: 'รีม' },
      });

      await expectNotReturnable(
        await giveBack(id, [
          [lineId, true, 'สอง', sheet],
          [lineId, false, '0', sheet],
        ]),
        id,
        [stockMaterial],
        before,
        [quantity(0, 'must be a decimal number', 'NOT_A_DECIMAL'), quantity(1, 'must be greater than 0', 'NOT_GREATER_THAN_ZERO')]
      );
      await expectNotReturnable(
        await giveBack(id, [
          [lineId, true, '-3', sheet],
          [lineId, false, '0.00001', ream],
        ]),
        id,
        [stockMaterial],
        before,
        [quantity(0, 'must be greater than 0', 'NOT_GREATER_THAN_ZERO'), quantity(1, 'must have at most four decimal places', 'TOO_MANY_DECIMAL_PLACES')]
      );
      await expectNotReturnable(
        await giveBack(id, [
          [lineId, true, '1.5', sheet],
          [lineId, false, '0.5', ream],
        ]),
        id,
        [stockMaterial],
        before,
        [
          quantity(0, 'must be a whole number in its Unit', 'FRACTION_IN_WHOLE_NUMBER_UNIT'),
          quantity(1, 'gives a Base Quantity that is not whole, as its Base Unit counts in whole numbers', 'BASE_QUANTITY_NOT_WHOLE'),
        ]
      );
      await expectNotReturnable(
        await giveBack(id, [
          [lineId, true, '1', box],
          [lineId, false, '1', stranger],
        ]),
        id,
        [stockMaterial],
        before,
        [unit(0, 'names a Unit that is not active on its Stock Material', 'INACTIVE_UNIT'), unit(1, 'names a Unit its Stock Material does not have', 'UNKNOWN_UNIT')]
      );
      // One past what NUMERIC(18, 4) holds: the quantity itself, then the Base Quantity (3 แผ่น a รีม).
      await expectNotReturnable(
        await giveBack(id, [
          [lineId, true, '100000000000000', sheet],
          [lineId, false, '33333333333334', ream],
        ]),
        id,
        [stockMaterial],
        before,
        [quantity(0, 'is too large', 'OUT_OF_RANGE'), quantity(1, 'gives a Base Quantity that is too large', 'BASE_QUANTITY_OUT_OF_RANGE')]
      );
      // 1 แผ่น is a third of a รีม and 2 แผ่น two thirds: refused, never rounded (Q25).
      await expectNotReturnable(
        await giveBack(id, [
          [lineId, true, '1', sheet],
          [lineId, false, '2', sheet],
        ]),
        id,
        [stockMaterial],
        before,
        [inexact(0), inexact(1)]
      );
      // A Base Quantity past four decimal places, in a Base Unit counted in fractions.
      const fineBefore = await snapshotOf(fineIssue.id, [fine]);
      await expectNotReturnable(await giveBack(fineIssue.id, [[fineIssue.lineId, true, '0.0001', pack]]), fineIssue.id, [fine], fineBefore, [
        quantity(0, 'gives a Base Quantity with more than four decimal places', 'BASE_QUANTITY_TOO_MANY_DECIMAL_PLACES'),
      ]);

      // 3 แผ่น is one รีม.
      const { material_return_id: returnId } = await givenBack(id, [
        [lineId, true, '3', sheet],
        [lineId, false, '2', ream],
      ]);
      const page = await requestOf(id, officer);
      expect(page.requested_items[0].returned_quantity).toBe('3');
      expect(page.material_returns.find(({ id: found }: any) => found === returnId).lines.map(({ request_unit_quantity: figure }: any) => figure)).toEqual(['1', '2']);
      // 1.5 รีม is no whole number of the Requestable Material's รีม, which a Material Return does not ask (#333 SQ3).
      await givenBack(fineIssue.id, [[fineIssue.lineId, false, '1.5', ream]]);
      expect((await requestOf(fineIssue.id, officer)).requested_items[0].returned_quantity).toBe('1.5');
    });

    it('keeps the Material Return Date no later than today and no earlier than the Issue Date of each Material Issue it names, both edges accepted (Q6, MSL-07)', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '20');
      const { id, itemId, issueId, issueNumber, lineId } = await issuedFor(requestable, stockMaterial, '9', '4');
      const later = await issued(id, [[itemId, stockMaterial, '4']], { issueDate: daysBefore(today(), 4) });
      const laterLine = (await returnContextOf(id)).issue_lines.find(({ material_issue_id: found }: any) => found === later.material_issue_id).id as string;
      const before = await snapshotOf(id, [stockMaterial]);
      const tomorrow = daysBefore(today(), -1);
      const afterToday = { field: 'return_date', message: `return_date must not be after today (${today()}, Asia/Bangkok)`, code: 'AFTER_TODAY', today: today() };
      const beforeIssue = (issueDate: string, issue: { material_issue_id: string; issue_number: string }) => ({
        field: 'return_date',
        message: `return_date must not be before the Issue Date (${issueDate}) of Material Issue ${issue.issue_number}`,
        code: 'BEFORE_ISSUE_DATE',
        issue_date: issueDate,
        in_effect_material_issue: { material_issue_id: issue.material_issue_id, issue_number: issue.issue_number },
      });
      const first = { material_issue_id: issueId, issue_number: issueNumber };

      await expectNotReturnable(await giveBack(id, [[lineId, true, '1', ream]], { returnDate: tomorrow }), id, [stockMaterial], before, [afterToday]);
      await expectNotReturnable(await giveBack(id, [[lineId, true, '1', ream]], { returnDate: daysBefore(issueDay(), 1) }), id, [stockMaterial], before, [
        beforeIssue(issueDay(), first),
      ]);
      // A date before both Material Issues names each once; one between them names only the later.
      await expectNotReturnable(
        await giveBack(
          id,
          [
            [laterLine, true, '1', ream],
            [lineId, true, '1', ream],
            [laterLine, false, '1', ream],
          ],
          { returnDate: daysBefore(issueDay(), 1) }
        ),
        id,
        [stockMaterial],
        before,
        [beforeIssue(daysBefore(today(), 4), later), beforeIssue(issueDay(), first)]
      );
      await expectNotReturnable(
        await giveBack(
          id,
          [
            [lineId, true, '1', ream],
            [laterLine, true, '1', ream],
          ],
          { returnDate: daysBefore(today(), 5) }
        ),
        id,
        [stockMaterial],
        before,
        [beforeIssue(daysBefore(today(), 4), later)]
      );

      await givenBack(id, [[lineId, true, '1', ream]], { returnDate: issueDay() });
      await givenBack(id, [[laterLine, true, '1', ream]], { returnDate: today() });

      const movements = (await stockOf(stockMaterial)).movements.filter(({ kind }: any) => kind === 'MATERIAL_RETURN');
      expect(movements.map(({ effective_date: date }: any) => date)).toEqual([issueDay(), today()]);
    });

    it('names every problem at once: the date, then each line at its first problem', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id, issueNumber, lineId } = await issuedFor(requestable, stockMaterial, '5', '2');
      const before = await snapshotOf(id, [stockMaterial]);

      await expectNotReturnable(
        await giveBack(
          id,
          [
            [crypto.randomUUID(), true, '1', ream],
            [lineId, true, '0', crypto.randomUUID()],
            [lineId, false, '3', ream],
          ],
          { returnDate: daysBefore(today(), -1) }
        ),
        id,
        [stockMaterial],
        before,
        [
          { field: 'return_date', message: `return_date must not be after today (${today()}, Asia/Bangkok)`, code: 'AFTER_TODAY', today: today() },
          { field: 'lines[0].material_issue_line_id', message: 'lines[0].material_issue_line_id is not an Issue Line in effect of this Material Request', code: 'UNKNOWN_ISSUE_LINE' },
          { field: 'lines[1].unit_id', message: 'lines[1].unit_id names a Unit its Stock Material does not have', code: 'UNKNOWN_UNIT' },
          // The line with no Unit of its Stock Material counts for nothing against the returnable.
          {
            field: 'lines[2].quantity',
            message: `lines[2].quantity takes its Issue Line of Material Issue ${issueNumber} beyond its returnable of 2 รีม`,
            code: 'ABOVE_RETURNABLE',
            material_issue_line_id: lineId,
            returnable: '2',
            base_unit: { unit_id: ream, name: 'รีม' },
          },
        ]
      );
    });

    it('refuses a request of the wrong shape with 400 before reading the Material Request', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id, lineId } = await issuedFor(requestable, stockMaterial, '5', '2');
      const before = await snapshotOf(id, [stockMaterial]);
      const line = { material_issue_line_id: lineId, is_usable: true, quantity: '1', unit_id: ream };
      // With the one problem it names when the form can cause it, `problem`, and none otherwise (#371 R2).
      const invalid = async (res: Answer, message: string | RegExp, problem?: Record<string, unknown>) => {
        expect(res.statusCode).toBe(400);
        expect(res.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: typeof message === 'string' ? message : expect.stringMatching(message) });
        expect(res.json().problems).toEqual(problem && [{ ...problem, message: res.json().message }]);
        expect(await snapshotOf(id, [stockMaterial])).toEqual(before);
      };
      const post = (body: Record<string, unknown>) =>
        api.post(officer, `/material-requests/${id}/material-returns`, { expected_version: before.request.version, return_date: today(), lines: [line], ...body }, { 'x-retry-token': crypto.randomUUID() });

      await invalid(await post({ lines: [{ ...line, is_usable: 'true' }] }), /^Invalid request payload: lines\.0\.is_usable/);
      await invalid(await post({ lines: [{ ...line, quantity: 1 }] }), /^Invalid request payload: lines\.0\.quantity/);
      await invalid(await post({ lines: [{ ...line, stock_material_id: stockMaterial }] }), /^Invalid request payload: lines\.0/);
      await invalid(await post({ lines: Array.from({ length: 201 }, () => ({ ...line, material_issue_line_id: crypto.randomUUID() })) }), /^Invalid request payload: lines: /, { field: 'lines', code: 'TOO_MANY_LINES', max_lines: 200 });
      await invalid(await post({ expected_version: undefined }), /^Invalid request payload: expected_version/);
      await invalid(await post({ lines: [line, { ...line, material_issue_line_id: 'บรรทัด' }] }), 'lines[1].material_issue_line_id must be a valid UUID');
      await invalid(await post({ lines: [line, { ...line, unit_id: 'รีม' }] }), 'lines[1].unit_id must be a valid UUID');
      const notADate = { field: 'return_date', code: 'NOT_A_DATE' };
      await invalid(await post({ return_date: '2026-02-30' }), 'return_date must be a date (YYYY-MM-DD)', notADate);
      await invalid(await post({ return_date: `${today()}T00:00:00Z` }), 'return_date must be a date (YYYY-MM-DD)', notADate);
      await invalid(await post({ returned_by_name: 'ก'.repeat(201) }), 'returned_by_name must be at most 200 characters', { field: 'returned_by_name', code: 'TOO_LONG', max_length: 200 });
      await invalid(await post({ returned_by_name: 'สมชาย\nนำมาคืน' }), 'returned_by_name must not contain control characters', { field: 'returned_by_name', code: 'CONTROL_CHARACTERS' });
      await invalid(await post({ note: 'ก'.repeat(2001) }), 'note must be at most 2000 characters', { field: 'note', code: 'TOO_LONG', max_length: 2000 });
      await invalid(await post({ note: 'ใช้\u0007ไม่ได้' }), 'note must not contain control characters', { field: 'note', code: 'CONTROL_CHARACTERS' });
      // Two hundred lines pass the shape, and the rules read under the lock name each.
      const twoHundred = await post({ lines: Array.from({ length: 200 }, () => ({ ...line, material_issue_line_id: crypto.randomUUID() })) });
      expect(twoHundred.statusCode).toBe(409);
      expect(twoHundred.json()).toMatchObject({ code: 'NOT_RETURNABLE', message: expect.stringMatching(/^The Material Return cannot be saved: lines\[0\]/) });
      expect(twoHundred.json().problems).toHaveLength(200);
      // At the limits.
      expect((await post({ returned_by_name: 'ก'.repeat(200), note: 'ข'.repeat(2000) })).statusCode).toBe(201);
      // No Material Request, or not a UUID.
      const missing = await api.post(officer, `/material-requests/${crypto.randomUUID()}/material-returns`, { expected_version: 1, return_date: today(), lines: [line] }, { 'x-retry-token': crypto.randomUUID() });
      expect(missing.statusCode).toBe(404);
      expect(missing.json()).toMatchObject({ code: 'NOT_FOUND', message: 'Material Request not found' });
      const notUuid = await api.post(officer, '/material-requests/abc/material-returns', { expected_version: 1, return_date: today(), lines: [line] }, { 'x-retry-token': crypto.randomUUID() });
      expect(notUuid.statusCode).toBe(400);
      expect(notUuid.json()).toMatchObject({ code: 'INVALID_ID', message: 'Material Request ID must be a valid UUID string' });
    });
  });

  describe('Reads (Q5, Q17, Q19; #333 R8, R9)', () => {
    it('gives the return form each Issue Line in effect with its Material Issue, what it handed over, its returnable and the active Units of its Stock Material, the Base Unit first', async () => {
      const requestableName = `กระดาษ ${crypto.randomUUID().slice(0, 8)}`;
      const requestable = await requestableIn(ream, requestableName, { wholeNumberOnly: false });
      const inactive = await materials.unitNamed();
      const stockMaterial = await stocked(requestable, '5000', {
        base_unit: { unit_id: sheet, whole_number_only: true },
        alternate_units: [
          { unit_id: ream, conversion_factor: '500', whole_number_only: false },
          { unit_id: inactive, conversion_factor: '10', whole_number_only: true },
        ],
      });
      const { name: stockMaterialName } = await materials.materialOf(stockMaterial);
      const units = materials.unitsAsRead(await materials.materialOf(stockMaterial));
      expect((await materials.replaceUnits(stockMaterial, { ...units, alternate_units: units.alternate_units.map((unit: any) => (unit.unit_id === inactive ? { ...unit, is_active: false } : unit)) })).statusCode).toBe(200);
      const { id, itemId, issueId, issueNumber, lineId } = await issuedFor(requestable, stockMaterial, '5', '4');
      await givenBack(id, [[lineId, false, '250', sheet]]);
      const { request_number: requestNumber, version } = await requestOf(id, officer);

      expect(await returnContextOf(id)).toEqual({
        material_request_id: id,
        request_number: requestNumber,
        version,
        today: today(),
        issue_lines: [
          {
            id: lineId,
            material_issue_id: issueId,
            issue_number: issueNumber,
            issue_date: issueDay(),
            requested_item_id: itemId,
            requestable_material_name: requestableName,
            request_unit: { unit_id: ream, name: 'รีม' },
            stock_material: { id: stockMaterial, name: stockMaterialName, is_active: true },
            quantity: '4',
            unit: { unit_id: ream, name: 'รีม' },
            base_quantity: '2000',
            base_unit: { unit_id: sheet, name: 'แผ่น' },
            request_unit_quantity: '4',
            returnable: '1750',
            units: [
              { unit_id: sheet, name: 'แผ่น', conversion_factor: '1', whole_number_only: true, is_base: true },
              { unit_id: ream, name: 'รีม', conversion_factor: '500', whole_number_only: false, is_base: false },
            ],
          },
        ],
      });
    });

    it('answers the return form only to the holder of material-issue:record, refusing the six other roles and anyone without a session, failing closed', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id } = await issuedFor(requestable, stockMaterial, '5', '2');
      const read = (actor: Actor) => api.get(actor, `/material-requests/${id}/return-context`);
      const others = await Promise.all(
        (['ADMINISTRATOR', 'READ_ONLY', 'ASSET_CUSTODIAN', 'VERIFICATION_STAFF', 'SYSTEM_MAINTAINER', 'REQUESTER'] as const).map((role) => api.actor(`return_read_${role.toLowerCase()}`, role))
      );
      for (const other of [...others, requester]) {
        const res = await read(other);
        expect(res.statusCode).toBe(403);
        expect(res.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
      }
      const anonymous = await api.app.inject({ method: 'GET', url: `/material-requests/${id}/return-context` });
      expect([401, 403]).toContain(anonymous.statusCode);
      const denied = await withCapabilityAnswer(api.app, 'material-issue:record', async () => false, () => read(officer));
      expect(denied.statusCode).toBe(403);
      expect(denied.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
      const failed = await withCapabilityAnswer(api.app, 'material-issue:record', async () => { throw new Error('lookup failed'); }, () => read(officer));
      expect(failed.statusCode).toBe(500);
      expect(failed.json().error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected internal server error occurred.' });
      const allowed = await read(officer);
      expect(allowed.statusCode).toBe(200);
      expect(allowed.headers['cache-control']).toBe('no-store');
      const missing = await api.get(officer, `/material-requests/${crypto.randomUUID()}/return-context`);
      expect(missing.statusCode).toBe(404);
      expect(missing.json()).toMatchObject({ code: 'NOT_FOUND', message: 'Material Request not found' });
      const notUuid = await api.get(officer, '/material-requests/abc/return-context');
      expect(notUuid.statusCode).toBe(400);
      expect(notUuid.json()).toMatchObject({ code: 'INVALID_ID', message: 'Material Request ID must be a valid UUID string' });
    });

    it('gives the Requester คืนแล้ว and what came back, Usable or not, with no stock figure, and offers "รับคืนวัสดุ" only to the holder of material-issue:record while something is issued (Q5, Q17)', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { material_request_id: id } = await created([item(requestable, '5')]);
      const itemId = (await requestOf(id)).requested_items[0].id as string;
      expect((await allow(id, itemId, [[stockMaterial, '5']])).statusCode).toBe(200);
      expect((await requestOf(id, officer)).can_return).toBe(false);
      expect((await requestOf(id, requester)).material_returns).toEqual([]);
      await issued(id, [[itemId, stockMaterial, '3']]);
      const lineId = (await returnContextOf(id)).issue_lines[0].id as string;
      const { name: stockMaterialName } = await materials.materialOf(stockMaterial);
      const { return_number: returnNumber } = await givenBack(id, [
        [lineId, true, '1', ream],
        [lineId, false, '0.5', ream],
      ], { extra: { returned_by_name: 'สมชาย', note: 'หมึกหมด' } });

      const own = await requestOf(id, requester);
      expect(own).toMatchObject({ can_issue: false, can_return: false });
      expect(own.requested_items[0]).toMatchObject({ issued_quantity: '3', remaining_to_issue: '2', returned_quantity: '1.5' });
      expect(own.history.at(-1)).toMatchObject({ kind: 'MATERIAL_RETURNED', return_number: returnNumber, requested_item_ids: [itemId] });
      expect(own.material_returns).toEqual([
        {
          return_number: returnNumber,
          return_date: today(),
          returned_by_name: 'สมชาย',
          is_voided: false,
          lines: [
            { requested_item_id: itemId, stock_material_name: stockMaterialName, is_usable: true, quantity: '1', unit: { unit_id: ream, name: 'รีม' }, is_voided: false },
            { requested_item_id: itemId, stock_material_name: stockMaterialName, is_usable: false, quantity: '0.5', unit: { unit_id: ream, name: 'รีม' }, is_voided: false },
          ],
        },
      ]);
      expect(JSON.stringify(own)).not.toMatch(/current_stock|base_quantity|stock_material_id|material_issue_line_id|หมึกหมด/);
      expect((await requestOf(id, officer)).material_returns[0]).toMatchObject({ note: 'หมึกหมด', lines: [expect.objectContaining({ base_quantity: '1' }), expect.anything()] });
      // The office's part goes by material-request:view, which the Administrator holds without material-issue:record.
      const adminView = await requestOf(id, admin);
      expect(adminView.can_return).toBe(false);
      expect(adminView.material_returns[0]).toMatchObject({ note: 'หมึกหมด', recorded_by_username: expect.any(String) });
      expect((await requestOf(id, officer)).can_return).toBe(true);
      const denied = await withCapabilityAnswer(api.app, 'material-issue:record', async () => false, () => requestOf(id, officer));
      expect(denied.can_return).toBe(false);
    });
  });

  describe('Authorization and failure (Q17, P7)', () => {
    it('records a Material Return only for the holder of material-issue:record with the CSRF token, refusing the six other roles and anyone without a session, and fails closed when the lookup fails, writing nothing', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id, lineId } = await issuedFor(requestable, stockMaterial, '5', '2');
      const before = await snapshotOf(id, [stockMaterial]);
      const version = before.request.version;
      const lines: ReturnLine[] = [[lineId, true, '1', ream]];
      const others = await Promise.all(
        (['ADMINISTRATOR', 'READ_ONLY', 'ASSET_CUSTODIAN', 'VERIFICATION_STAFF', 'SYSTEM_MAINTAINER', 'REQUESTER'] as const).map((role) => api.actor(`return_write_${role.toLowerCase()}`, role))
      );
      const body = { expected_version: version, return_date: today(), lines: [{ material_issue_line_id: lineId, is_usable: true, quantity: '1', unit_id: ream }] };

      for (const other of [...others, requester]) {
        const res = await giveBack(id, lines, { version, actor: other });
        expect(res.statusCode).toBe(403);
        expect(res.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
      }
      const anonymous = await api.app.inject({ method: 'POST', url: `/material-requests/${id}/material-returns`, headers: { 'content-type': 'application/json', 'x-retry-token': crypto.randomUUID() }, payload: body });
      expect([401, 403]).toContain(anonymous.statusCode);
      const withoutCsrf = await api.app.inject({
        method: 'POST',
        url: `/material-requests/${id}/material-returns`,
        headers: { 'content-type': 'application/json', 'x-retry-token': crypto.randomUUID(), cookie: officer.cookie },
        payload: body,
      });
      expect(withoutCsrf.statusCode).toBe(403);
      const denied = await withCapabilityAnswer(api.app, 'material-issue:record', async () => false, () => giveBack(id, lines, { version }));
      expect(denied.statusCode).toBe(403);
      expect(denied.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
      const failed = await withCapabilityAnswer(api.app, 'material-issue:record', async () => { throw new Error('lookup failed'); }, () => giveBack(id, lines, { version }));
      expect(failed.statusCode).toBe(500);
      expect(failed.json().error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected internal server error occurred.' });
      expect(await snapshotOf(id, [stockMaterial])).toEqual(before);
      expect((await giveBack(id, lines, { version })).statusCode).toBe(201);
    });
  });

  describe('Stale version and the retry token (P5, P6)', () => {
    it('refuses a Material Return at a version the Material Request no longer has, with its current state, writing nothing', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id, lineId } = await issuedFor(requestable, stockMaterial, '5', '2');
      const before = await snapshotOf(id, [stockMaterial]);

      const res = await giveBack(id, [[lineId, true, '1', ream]], { version: before.request.version - 1 });

      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({
        code: 'STALE_BEFORE_CONFLICT',
        message: 'The Material Request changed since it was read',
        current_values: { version: before.request.version, state: 'PARTLY_ISSUED' },
        expected_values: { version: before.request.version - 1 },
      });
      expect(await snapshotOf(id, [stockMaterial])).toEqual(before);
    });

    it('answers a repeated save with the first Material Return, the quantity as stored and a blank ผู้นำมาคืน as absent alike, and lets a refused one\'s token carry the corrected request', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id, lineId } = await issuedFor(requestable, stockMaterial, '5', '4');
      const version = (await requestOf(id, officer)).version;
      const token = crypto.randomUUID();

      const first = await giveBack(id, [[lineId, true, '1.5', ream]], { version, token, extra: { returned_by_name: '  ' } });
      const again = await giveBack(id, [[lineId, true, '1.50', ream]], { version, token, extra: { returned_by_name: null } });

      expect(first.statusCode).toBe(201);
      expect(again.statusCode).toBe(201);
      expect(again.json()).toEqual(first.json());
      expect((await requestOf(id, officer)).material_returns).toHaveLength(1);
      expect((await stockOf(stockMaterial)).movements.filter(({ kind }: any) => kind === 'MATERIAL_RETURN')).toHaveLength(1);

      const retried = crypto.randomUUID();
      const refused = await giveBack(id, [[lineId, true, '9', ream]], { version: version + 1, token: retried });
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({ code: 'NOT_RETURNABLE', message: expect.stringMatching(/^The Material Return cannot be saved: /) });
      expect((await giveBack(id, [[lineId, true, '1', ream]], { version: version + 1, token: retried })).statusCode).toBe(201);
    });

    it('refuses the same token with another payload, one field at a time, writing nothing (#333 fingerprint plan)', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '20');
      const { id, itemId, lineId } = await issuedFor(requestable, stockMaterial, '9', '4');
      const later = await issued(id, [[itemId, stockMaterial, '4']]);
      const laterLine = (await returnContextOf(id)).issue_lines.find(({ material_issue_id: found }: any) => found === later.material_issue_id).id as string;
      const other = await issuedFor(requestable, stockMaterial, '5', '2');
      const version = (await requestOf(id, officer)).version;
      const token = crypto.randomUUID();
      const lines: ReturnLine[] = [[lineId, true, '1', ream]];
      const options = { version, returnDate: today(), extra: { returned_by_name: 'สมชาย', note: 'ห้องประชุม' }, token };
      expect((await giveBack(id, lines, options)).statusCode).toBe(201);
      const before = await snapshotOf(id, [stockMaterial]);
      const otherBefore = await snapshotOf(other.id, []);

      for (const [label, res] of [
        ['the Material Request', await giveBack(other.id, [[other.lineId, true, '1', ream]], { ...options, version: (await requestOf(other.id, officer)).version })],
        ['the version', await giveBack(id, lines, { ...options, version: version + 1 })],
        ['the Material Return Date', await giveBack(id, lines, { ...options, returnDate: issueDay() })],
        ['ผู้นำมาคืน', await giveBack(id, lines, { ...options, extra: { ...options.extra, returned_by_name: 'สมศรี' } })],
        ['the note', await giveBack(id, lines, { ...options, extra: { ...options.extra, note: null } })],
        ['a line\'s Issue Line', await giveBack(id, [[laterLine, true, '1', ream]], options)],
        ['a line\'s Usable', await giveBack(id, [[lineId, false, '1', ream]], options)],
        ['a line\'s quantity', await giveBack(id, [[lineId, true, '2', ream]], options)],
        ['a line\'s Unit', await giveBack(id, [[lineId, true, '1', sheet]], options)],
        ['one more line', await giveBack(id, [...lines, [lineId, false, '1', ream]], options)],
      ] as const) {
        expect(res.statusCode, label).toBe(409);
        expect(res.json(), label).toMatchObject({ code: 'RETRY_TOKEN_PAYLOAD_MISMATCH', message: 'Retry token reused with different payload is rejected without writes' });
      }
      expect(await snapshotOf(id, [stockMaterial])).toEqual(before);
      expect(await snapshotOf(other.id, [])).toEqual(otherBefore);
    });
  });
});
