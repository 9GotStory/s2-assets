import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialIssueHelpers } from './support/material-issue-helpers.ts';
import { materialReceiptHelpers } from './support/material-receipt-helpers.ts';
import { materialRequestHelpers } from './support/material-request-helpers.ts';
import { materialReturnHelpers } from './support/material-return-helpers.ts';
import { openingBalanceHelpers } from './support/opening-balance-helpers.ts';
import { replacementHelpers } from './support/replacement-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';

const DAY = 86_400_000;

// F013-T5 (#337, #332): the Supply Officer records a Replacement (จ่ายทดแทน) from a Material Return of a Material
// Request: each line names an Unusable Return Line in effect, the Stock Material handed out in its place (the one that
// came back or a current Compatible Stock Material), a quantity and a Unit, never together beyond what the Return Line
// brought back in the Request Unit; it takes stock out with a จ่ายทดแทน Stock Movement and is counted apart as ทดแทนแล้ว,
// leaving every Feature 012 figure and state as it was (MRQ-40, Q7, Q16, Q20, Q21, Q25, P2–P9, ADR 0007; start decision
// SQ1–SQ8, comment 7676604337). The order tests are in replacement-order.test.ts.
describe('Replacement (Seam A - F013-T5)', () => {
  let api: ApiHarness;
  let requester: Actor;
  let officer: Actor;
  let readonly: Actor;
  let ream: string;
  let sheet: string;
  // The application's today runs ten days after the real one, so a Replacement may fall between the Material Return
  // Date and today.
  const clock = () => new Date(Date.now() + 10 * DAY);
  const today = () => bangkokDate(clock());
  const daysBefore = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) - days * DAY).toISOString().slice(0, 10);
  const issueDay = () => daysBefore(today(), 8);
  const returnDay = () => daysBefore(today(), 5);

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const { item, created, requestOf, allow, cancelItem } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
  const { requestableIn, add, end } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));
  const receipts = materialReceiptHelpers(() => ({ api, officer, reader: readonly }));
  const openingBalances = openingBalanceHelpers(() => ({ api, officer, reader: readonly }));
  const { issued } = materialIssueHelpers(() => ({ api, officer, issueDate: issueDay() }));
  const { givenBack, takenBack, returnContextOf, voidReturn } = materialReturnHelpers(() => ({ api, officer, returnDate: returnDay() }));
  const { replace, replaced, replacementOf, voidReplacement } = replacementHelpers(() => ({ api, officer, replacementDate: today() }));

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
  // `handed` of it handed over in รีม, then `unusable` of it come back ใช้ต่อไม่ได้: its id, the Requested Item's, the
  // Material Return's and the Unusable Return Line's.
  const returnedUnusable = async (requestable: string, stockMaterial: string, asked: string, handed: string, unusable: string) => {
    const { material_request_id: id } = await created([item(requestable, asked)]);
    const itemId = (await requestOf(id)).requested_items[0].id as string;
    expect((await allow(id, itemId, [[stockMaterial, asked]])).statusCode).toBe(200);
    const { material_issue_id: issueId } = await issued(id, [[itemId, stockMaterial, handed]]);
    const issueLineId = (await returnContextOf(id)).issue_lines.find(({ material_issue_id: found }: any) => found === issueId).id as string;
    const { material_return_id: returnId } = await givenBack(id, [[issueLineId, false, unusable, ream]]);
    const returnLineId = (await api.get(officer, `/material-returns/${returnId}`)).json().lines[0].id as string;
    return { id, itemId, returnId, returnLineId };
  };

  // The Stock Material's page and its Stock Movements, oldest first, as a holder of material:view reads them.
  const stockOf = async (stockMaterial: string) => ({
    material: await materials.materialOf(stockMaterial),
    movements: (await api.get(readonly, `/stock-materials/${stockMaterial}/stock-movements?limit=100`)).json().items,
  });

  const snapshotOf = async (id: string, stockMaterials: string[]) => ({
    request: await requestOf(id, officer),
    stock: await Promise.all(stockMaterials.map(stockOf)),
  });

  // A Replacement refused with exactly `problems` (SQ2, the shape of NOT_RETURNABLE), leaving the Material Request `id`
  // and the stock of `stockMaterials` as they were read before.
  const expectNotReplaceable = async (res: { statusCode: number; json: () => any; body: string }, id: string, stockMaterials: string[], before: unknown, problems: Record<string, unknown>[]) => {
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ code: 'NOT_REPLACEABLE', message: `The Replacement cannot be saved: ${problems.map(({ message }) => message).join('; ')}` });
    expect(res.json().problems).toEqual(problems);
    expect(await snapshotOf(id, stockMaterials)).toEqual(before);
  };
  // #370: each problem with the code of its rule and the figures of its Thai text.
  const problem = (field: string, message: string, code: string, figures: Record<string, unknown> = {}) => ({ field, message: `${field} ${message}`, code, ...figures });

  beforeAll(async () => {
    api = await startApiHarness({ clock });
    requester = await api.actor('requester_replacement', 'REQUESTER');
    officer = await api.actor('officer_replacement', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_replacement', 'READ_ONLY');
    ream = await materials.unitNamed('รีม');
    sheet = await materials.unitNamed('แผ่น');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  describe('Recording a Replacement (MRQ-40, Q7, Q16, R1–R6)', () => {
    it('hands out the Stock Material that came back in place of an Unusable Return Line: a จ่ายทดแทน Stock Movement on its date, ทดแทนแล้ว on the Requested Item, and every Feature 012 figure and state as it was', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id, itemId, returnId, returnLineId } = await returnedUnusable(requestable, stockMaterial, '5', '4', '2');
      const { version, requested_items: [before] } = await requestOf(id, officer);
      expect(before).toMatchObject({ state: 'PARTLY_ISSUED', issued_quantity: '4', remaining_to_issue: '1', returned_quantity: '2', replaced_quantity: '0' });
      const replacementDate = daysBefore(today(), 2);

      const res = await replaced(returnId, [[returnLineId, stockMaterial, '1.5', ream]], { replacementDate });

      expect(res).toEqual({ replacement_id: expect.any(String), replacement_number: expect.stringMatching(/^\d+$/) });
      const stock = await stockOf(stockMaterial);
      expect(stock.material.current_stock).toBe('4.5');
      expect(stock.movements.at(-1)).toMatchObject({
        kind: 'REPLACEMENT',
        effective_date: replacementDate,
        source: { kind: 'REPLACEMENT', id: null, number: res.replacement_number },
        original_quantity: '1.5',
        base_quantity: '-1.5',
        recorded_by: officer.id,
      });
      const after = await requestOf(id, officer);
      expect(after.requested_items[0]).toEqual({ ...before, replaced_quantity: '1.5' });
      expect(after.requested_items[0].id).toBe(itemId);
      expect(after.history.at(-1)).toMatchObject({ kind: 'REPLACEMENT_ISSUED', requested_item_ids: [itemId], replacement_number: res.replacement_number, note: null });
      expect(after.version).toBe(version + 1);
      expect(after.history.at(-1).version).toBe(version + 1);
    });
  });

  describe('Replaceable (R3, P4)', () => {
    it('caps the lines naming one Return Line, across Stock Materials and with earlier Replacements in effect, at what came back Unusable, naming its replaceable in the Request Unit; exactly equal is accepted', async () => {
      const requestable = await requestableIn(ream);
      const returned = await stocked(requestable, '10');
      const compatible = await stocked(requestable, '10');
      const { id, returnId, returnLineId } = await returnedUnusable(requestable, returned, '5', '5', '3');
      await replaced(returnId, [[returnLineId, returned, '1', ream]]);
      const beyond = (position: number, replaceable: string) => ({
        ...problem(`lines[${position}].quantity`, `takes its Return Line at position 0 beyond its replaceable of ${replaceable} รีม`, 'ABOVE_REPLACEABLE'),
        material_return_line_id: returnLineId,
        replaceable,
        request_unit: { unit_id: ream, name: 'รีม' },
      });
      const before = await snapshotOf(id, [returned, compatible]);

      await expectNotReplaceable(
        await replace(returnId, [
          [returnLineId, compatible, '1.5', ream],
          [returnLineId, returned, '0.5001', ream],
        ]),
        id,
        [returned, compatible],
        before,
        [beyond(0, '2'), beyond(1, '2')]
      );
      expect(before.request.requested_items[0].replaced_quantity).toBe('1');

      await replaced(returnId, [
        [returnLineId, compatible, '1.5', ream],
        [returnLineId, returned, '0.5', ream],
      ]);
      const full = await snapshotOf(id, [returned, compatible]);
      expect(full.request.requested_items[0].replaced_quantity).toBe('3');
      await expectNotReplaceable(await replace(returnId, [[returnLineId, returned, '0.0001', ream]]), id, [returned, compatible], full, [beyond(0, '0')]);
    });
  });

  describe('Rules when it is saved (NOT_REPLACEABLE, R2, Q7, Q25; SQ2–SQ4)', () => {
    it('takes only an Unusable Return Line in effect of this Material Return, in the Stock Material that came back, even with its compatibility ended, or a current Compatible Stock Material, Inactive too, naming every problem at once', async () => {
      const requestable = await requestableIn(ream);
      const returned = await stocked(requestable, '10');
      const inactive = await stocked(requestable, '10');
      const ended = await stocked(requestable, '10');
      const stranger = await materials.created({ base_unit: { unit_id: ream, whole_number_only: false } });
      await receipts.received([receipts.line(stranger, ream, '10')]);
      const { material_request_id: id } = await created([item(requestable, '6')]);
      const itemId = (await requestOf(id)).requested_items[0].id as string;
      expect((await allow(id, itemId, [[returned, '6']])).statusCode).toBe(200);
      // Two Material Issues, as a Material Return names an Issue Line Unusable once.
      await issued(id, [[itemId, returned, '4']]);
      await issued(id, [[itemId, returned, '2']]);
      const [issueLineId, secondIssueLineId] = (await returnContextOf(id)).issue_lines.map(({ id: lineId }: any) => lineId as string);
      const { material_return_id: returnId } = await givenBack(id, [
        [issueLineId, true, '1', ream],
        [issueLineId, false, '2', ream],
        [secondIssueLineId, false, '1', ream],
      ]);
      const [usable, unusable, toVoid] = (await api.get(officer, `/material-returns/${returnId}`)).json().lines.map(({ id: lineId }: any) => lineId as string);
      expect((await voidReturn(returnId, { lineIds: [toVoid] })).statusCode).toBe(200);
      const { material_return_id: otherId } = await givenBack(id, [[secondIssueLineId, false, '1', ream]]);
      const other = (await api.get(officer, `/material-returns/${otherId}`)).json().lines[0].id as string;
      expect((await end(requestable, ended)).statusCode).toBe(200);
      const stockMaterials = [returned, inactive, ended, stranger];
      const before = await snapshotOf(id, stockMaterials);

      await expectNotReplaceable(
        await replace(
          returnId,
          [
            [usable, returned, '1', ream],
            [toVoid, returned, '1', ream],
            [other, returned, '1', ream],
            [unusable, ended, '1', ream],
            [unusable, stranger, '1', ream],
          ],
          { reason: '   ', replacementDate: daysBefore(today(), -1) }
        ),
        id,
        stockMaterials,
        before,
        [
          problem('reason', 'is required', 'REQUIRED'),
          problem('replacement_date', `must not be after today (${today()}, Asia/Bangkok)`, 'AFTER_TODAY', { today: today() }),
          problem('lines[0].material_return_line_id', 'is a Usable Return Line: only what came back Unusable is replaced', 'USABLE_RETURN_LINE'),
          problem('lines[1].material_return_line_id', 'is a voided Return Line', 'VOIDED_RETURN_LINE'),
          problem('lines[2].material_return_line_id', 'is not a Return Line of this Material Return', 'UNKNOWN_RETURN_LINE'),
          problem('lines[3].stock_material_id', 'is neither the Stock Material that came back nor a current Compatible Stock Material of the Requestable Material', 'NEITHER_RETURNED_NOR_COMPATIBLE_STOCK_MATERIAL'),
          problem('lines[4].stock_material_id', 'is neither the Stock Material that came back nor a current Compatible Stock Material of the Requestable Material', 'NEITHER_RETURNED_NOR_COMPATIBLE_STOCK_MATERIAL'),
        ]
      );
      await expectNotReplaceable(await replace(returnId, []), id, stockMaterials, before, [problem('lines', 'must hold at least one line', 'NO_LINE')]);

      // The one that came back, its compatibility ended, and an Inactive Compatible Stock Material (Q7).
      expect((await end(requestable, returned)).statusCode).toBe(200);
      expect((await materials.inactivate(inactive, { expected_version: (await materials.materialOf(inactive)).version })).statusCode).toBe(200);
      await replaced(returnId, [
        [unusable, returned, '1', ream],
        [unusable, inactive, '1', ream],
      ]);
      expect((await requestOf(id, officer)).requested_items[0].replaced_quantity).toBe('2');
    });

    it('refuses the Stock Material that came back once the Request Unit is no longer an active Unit of it, which only an ended compatibility allows (SQ4)', async () => {
      const requestable = await requestableIn(ream);
      const returned = await stocked(requestable, '30', { base_unit: { unit_id: sheet, whole_number_only: false }, alternate_units: [{ unit_id: ream, conversion_factor: '3', whole_number_only: false }] });
      const { id, returnId, returnLineId } = await returnedUnusable(requestable, returned, '2', '2', '1');
      expect((await end(requestable, returned)).statusCode).toBe(200);
      const units = materials.unitsAsRead(await materials.materialOf(returned));
      const alternate = units.alternate_units.map((unit: any) => (unit.unit_id === ream ? { ...unit, is_active: false } : unit));
      expect((await materials.replaceUnits(returned, { ...units, alternate_units: alternate })).statusCode).toBe(200);
      const before = await snapshotOf(id, [returned]);

      await expectNotReplaceable(await replace(returnId, [[returnLineId, returned, '3', sheet]]), id, [returned], before, [
        problem('lines[0].stock_material_id', `names ${(await materials.materialOf(returned)).name}, which does not count the Request Unit as an active Unit`, 'REQUEST_UNIT_NOT_ACTIVE', { request_unit: { unit_id: ream, name: 'รีม' } }),
      ]);
    });

    it('applies the quantity rules of its Unit and Base Unit, an active Unit of the Stock Material, and the quantity exact in the Request Unit within four decimal places, with no whole-number rule (Q25, SQ4)', async () => {
      const box = await materials.unitNamed();
      const strangerUnit = await materials.unitNamed();
      // The Requestable Material counts รีม in whole numbers.
      const requestable = await requestableIn(ream);
      const returned = await stocked(requestable, '300', {
        base_unit: { unit_id: sheet, whole_number_only: true },
        alternate_units: [
          { unit_id: ream, conversion_factor: '3', whole_number_only: false },
          { unit_id: box, conversion_factor: '100', whole_number_only: false },
        ],
      });
      const fine = await stocked(requestable, '300', { base_unit: { unit_id: sheet, whole_number_only: false }, alternate_units: [{ unit_id: ream, conversion_factor: '3', whole_number_only: false }] });
      const { id, returnId, returnLineId } = await returnedUnusable(requestable, returned, '4', '4', '3');
      const units = materials.unitsAsRead(await materials.materialOf(returned));
      const alternate = units.alternate_units.map((unit: any) => (unit.unit_id === box ? { ...unit, is_active: false } : unit));
      expect((await materials.replaceUnits(returned, { ...units, alternate_units: alternate })).statusCode).toBe(200);
      const stockMaterials = [returned, fine];
      const before = await snapshotOf(id, stockMaterials);

      await expectNotReplaceable(
        await replace(returnId, [
          [returnLineId, returned, 'สอง', sheet],
          [returnLineId, returned, '1', box],
          [returnLineId, returned, '1', strangerUnit],
          [returnLineId, returned, '1', sheet],
          [returnLineId, returned, '0.5', ream],
          [returnLineId, fine, '0.00001', ream],
        ]),
        id,
        stockMaterials,
        before,
        [
          problem('lines[0].quantity', 'must be a decimal number', 'NOT_A_DECIMAL'),
          problem('lines[1].unit_id', 'names a Unit that is not active on its Stock Material', 'INACTIVE_UNIT'),
          problem('lines[2].unit_id', 'names a Unit its Stock Material does not have', 'UNKNOWN_UNIT'),
          // 1 แผ่น is a third of a รีม: refused, never rounded (Q25).
          problem('lines[3].quantity', 'does not come out in the Request Unit (รีม) within four decimal places', 'NOT_EXACT_IN_REQUEST_UNIT', { request_unit: { unit_id: ream, name: 'รีม' } }),
          problem('lines[4].quantity', 'gives a Base Quantity that is not whole, as its Base Unit counts in whole numbers', 'BASE_QUANTITY_NOT_WHOLE'),
          problem('lines[5].quantity', 'must have at most four decimal places', 'TOO_MANY_DECIMAL_PLACES'),
        ]
      );

      // 3 แผ่น is one รีม; 0.5 รีม is no whole number of the Requestable Material's รีม, which a Replacement does not ask.
      const { replacement_id: replacementId } = await replaced(returnId, [
        [returnLineId, returned, '3', sheet],
        [returnLineId, fine, '0.5', ream],
      ]);
      expect((await requestOf(id, officer)).requested_items[0].replaced_quantity).toBe('1.5');
      expect((await replacementOf(replacementId)).lines.map(({ request_unit_quantity: figure, base_quantity: base }: any) => [figure, base])).toEqual([
        ['1', '3'],
        ['0.5', '1.5'],
      ]);
    });

    it('keeps the Replacement Date no later than today and no earlier than the Material Return Date, both edges accepted (R2)', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id, returnId, returnLineId } = await returnedUnusable(requestable, stockMaterial, '3', '3', '3');
      const before = await snapshotOf(id, [stockMaterial]);

      await expectNotReplaceable(await replace(returnId, [[returnLineId, stockMaterial, '1', ream]], { replacementDate: daysBefore(returnDay(), 1) }), id, [stockMaterial], before, [
        problem(
          'replacement_date',
          `must not be before the Material Return Date (${returnDay()}) of Material Return ${(await api.get(officer, `/material-returns/${returnId}`)).json().return_number}`,
          'BEFORE_RETURN_DATE',
          { return_date: returnDay() }
        ),
      ]);

      await replaced(returnId, [[returnLineId, stockMaterial, '1', ream]], { replacementDate: returnDay() });
      await replaced(returnId, [[returnLineId, stockMaterial, '1', ream]], { replacementDate: today() });
      expect((await stockOf(stockMaterial)).movements.slice(-2).map(({ effective_date: date }: any) => date)).toEqual([returnDay(), today()]);
    });

    it('keeps the Replacement Date after the As-of Date of the Opening Balance in effect of each Stock Material, naming it, the day after accepted (SQ3)', async () => {
      const requestable = await requestableIn(ream);
      const returned = await stocked(requestable, '10');
      const opened = await materials.created({ base_unit: { unit_id: ream, whole_number_only: false } });
      expect((await add(requestable, opened)).statusCode).toBe(200);
      const asOf = daysBefore(today(), 3);
      const openingBalance = await openingBalances.confirmed([openingBalances.line(opened, ream, '10')], { as_of_date: asOf });
      const { id, returnId, returnLineId } = await returnedUnusable(requestable, returned, '3', '3', '3');
      const { name: openedName } = await materials.materialOf(opened);
      const before = await snapshotOf(id, [returned, opened]);

      await expectNotReplaceable(
        await replace(
          returnId,
          [
            [returnLineId, returned, '1', ream],
            [returnLineId, opened, '1', ream],
          ],
          { replacementDate: asOf }
        ),
        id,
        [returned, opened],
        before,
        [
          problem(
            'lines[1].stock_material_id',
            `names ${openedName}, whose Opening Balance ${openingBalance.number} is as of ${asOf}: replacement_date must be after it`,
            'DATE_NOT_AFTER_OPENING_BALANCE',
            {
              date_field: 'replacement_date',
              stock_material: { id: opened, name: openedName },
              in_effect_opening_balance: { opening_balance_id: openingBalance.id, opening_balance_number: openingBalance.number, as_of_date: asOf },
            }
          ),
        ]
      );

      await replaced(returnId, [[returnLineId, opened, '1', ream]], { replacementDate: daysBefore(today(), 2) });
      expect((await stockOf(opened)).material.current_stock).toBe('9');
    });

    it('replaces nothing from a Material Return without a Material Request, or voided, and answers 404 for no Material Return (Q20)', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { material_return_id: looseId, return_number: looseNumber } = await takenBack('คืนจากงานก่อนใช้ระบบ', [[stockMaterial, false, '1', ream]]);
      const looseLine = (await api.get(officer, `/material-returns/${looseId}`)).json().lines[0].id as string;
      const loose = await replace(looseId, [[looseLine, stockMaterial, '1', ream]], { version: 1 });
      expect(loose.statusCode, loose.body).toBe(409);
      expect(loose.json().problems).toEqual([
        { field: 'material_return_id', message: `Material Return ${looseNumber} has no Material Request: nothing is replaced from it`, code: 'MATERIAL_RETURN_WITHOUT_REQUEST' },
      ]);

      const { id, returnId, returnLineId } = await returnedUnusable(requestable, stockMaterial, '2', '2', '1');
      const returnNumber = (await api.get(officer, `/material-returns/${returnId}`)).json().return_number;
      expect((await voidReturn(returnId)).statusCode).toBe(200);
      const before = await snapshotOf(id, [stockMaterial]);
      await expectNotReplaceable(await replace(returnId, [[returnLineId, stockMaterial, '1', ream]]), id, [stockMaterial], before, [
        { field: 'material_return_id', message: `Material Return ${returnNumber} is voided: nothing is replaced from it`, code: 'MATERIAL_RETURN_VOIDED' },
        problem('lines[0].material_return_line_id', 'is a voided Return Line', 'VOIDED_RETURN_LINE'),
      ]);

      const missing = await replace(crypto.randomUUID(), [[returnLineId, stockMaterial, '1', ream]], { version: 1 });
      expect(missing.statusCode).toBe(404);
      expect(missing.json()).toMatchObject({ code: 'NOT_FOUND', message: 'Material Return not found' });
      expect((await api.pool.query('SELECT count(*)::int AS n FROM replacements WHERE material_return_id = ANY($1::uuid[])', [[looseId, returnId]])).rows[0].n).toBe(0);
    });
  });

  describe("The request's shape (R1, P8)", () => {
    it('refuses a request of the wrong shape with 400 before reading the Material Request, and keeps ผู้รับวัสดุ, the reason and the note trimmed at their limits', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id, returnId, returnLineId } = await returnedUnusable(requestable, stockMaterial, '3', '3', '3');
      const before = await snapshotOf(id, [stockMaterial]);
      const line = { material_return_line_id: returnLineId, stock_material_id: stockMaterial, quantity: '1', unit_id: ream };
      // #370 R2: with its one problem where the form can cause it, and none where it cannot.
      const invalid = async (res: { statusCode: number; json: () => any }, message: unknown, reason?: Record<string, unknown>) => {
        expect(res.statusCode).toBe(400);
        expect(res.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: message instanceof RegExp ? expect.stringMatching(message) : message });
        expect(res.json().problems).toEqual(reason && [{ ...reason, message }]);
        expect(await snapshotOf(id, [stockMaterial])).toEqual(before);
      };
      const post = (body: Record<string, unknown>, token: string | null = crypto.randomUUID()) =>
        api.post(
          officer,
          `/material-returns/${returnId}/replacements`,
          { expected_version: before.request.version, replacement_date: today(), reason: 'ชำรุด', lines: [line], ...body },
          token === null ? {} : { 'x-retry-token': token }
        );

      await invalid(await post({ lines: [{ ...line, quantity: 1 }] }), /^Invalid request payload: lines\.0\.quantity/);
      await invalid(await post({ lines: [{ ...line, is_usable: false }] }), /^Invalid request payload: lines\.0/);
      await invalid(await post({ lines: Array.from({ length: 201 }, () => ({ ...line, material_return_line_id: crypto.randomUUID() })) }), /^Invalid request payload: lines/);
      await invalid(await post({ expected_version: undefined }), /^Invalid request payload: expected_version/);
      await invalid(await post({ reason: undefined }), /^Invalid request payload: reason/);
      await invalid(await post({ lines: undefined }), /^Invalid request payload: lines/);
      await invalid(await post({}, null), expect.stringContaining('retry token'));
      await invalid(await post({ lines: [line, { ...line, material_return_line_id: 'บรรทัด' }] }), 'lines[1].material_return_line_id must be a valid UUID');
      await invalid(await post({ lines: [line, { ...line, stock_material_id: 'กระดาษ' }] }), 'lines[1].stock_material_id must be a valid UUID');
      await invalid(await post({ lines: [line, { ...line, unit_id: 'รีม' }] }), 'lines[1].unit_id must be a valid UUID');
      const notADate = { field: 'replacement_date', code: 'NOT_A_DATE' };
      await invalid(await post({ replacement_date: '2026-02-30' }), 'replacement_date must be a date (YYYY-MM-DD)', notADate);
      await invalid(await post({ replacement_date: `${today()}T00:00:00Z` }), 'replacement_date must be a date (YYYY-MM-DD)', notADate);
      await invalid(await post({ recipient_name: 'ก'.repeat(201) }), 'recipient_name must be at most 200 characters', { field: 'recipient_name', code: 'TOO_LONG', max_length: 200 });
      await invalid(await post({ recipient_name: 'สมหญิง\nรับแทน' }), 'recipient_name must not contain control characters', { field: 'recipient_name', code: 'CONTROL_CHARACTERS' });
      await invalid(await post({ reason: 'ก'.repeat(2001) }), 'reason must be at most 2000 characters', { field: 'reason', code: 'TOO_LONG', max_length: 2000 });
      await invalid(await post({ reason: 'ชำรุด\u0007' }), 'reason must not contain control characters', { field: 'reason', code: 'CONTROL_CHARACTERS' });
      await invalid(await post({ note: 'ก'.repeat(2001) }), 'note must be at most 2000 characters', { field: 'note', code: 'TOO_LONG', max_length: 2000 });
      await invalid(await post({ note: 'ใช้\u0007ไม่ได้' }), 'note must not contain control characters', { field: 'note', code: 'CONTROL_CHARACTERS' });
      // Two hundred lines pass the shape, and the rules read under the lock name each.
      const twoHundred = await post({ lines: Array.from({ length: 200 }, () => ({ ...line, material_return_line_id: crypto.randomUUID() })) });
      expect(twoHundred.statusCode).toBe(409);
      expect(twoHundred.json()).toMatchObject({ code: 'NOT_REPLACEABLE', message: expect.stringMatching(/^The Replacement cannot be saved: lines\[0\]/) });
      expect(twoHundred.json().problems).toHaveLength(200);
      const notUuid = await api.post(officer, '/material-returns/abc/replacements', { expected_version: 1, replacement_date: today(), reason: 'ชำรุด', lines: [line] }, { 'x-retry-token': crypto.randomUUID() });
      expect(notUuid.statusCode).toBe(400);
      expect(notUuid.json()).toMatchObject({ code: 'INVALID_ID', message: 'Material Return ID must be a valid UUID string' });

      // At the limits, trimmed.
      const atLimits = await post({ recipient_name: ` ${'ก'.repeat(200)} `, reason: ` ${'ข'.repeat(2000)} `, note: ` ${'ค'.repeat(2000)} ` });
      expect(atLimits.statusCode, atLimits.body).toBe(201);
      expect(await replacementOf(atLimits.json().replacement_id)).toMatchObject({ recipient_name: 'ก'.repeat(200), reason: 'ข'.repeat(2000), note: 'ค'.repeat(2000) });
      // A blank ผู้รับวัสดุ and note are stored as absent, at the version the first left.
      const blank = await post({ expected_version: before.request.version + 1, recipient_name: '   ', note: ' \n ' });
      expect(blank.statusCode, blank.body).toBe(201);
      expect(await replacementOf(blank.json().replacement_id)).toMatchObject({ recipient_name: null, note: null });
    });
  });

  describe('Stale version and the retry token (SQ1, P5, P6)', () => {
    it('refuses a Replacement at a version the Material Request no longer has, with its current state, writing nothing', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id, returnId, returnLineId } = await returnedUnusable(requestable, stockMaterial, '3', '2', '1');
      const before = await snapshotOf(id, [stockMaterial]);

      const res = await replace(returnId, [[returnLineId, stockMaterial, '1', ream]], { version: before.request.version - 1 });

      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({
        code: 'STALE_BEFORE_CONFLICT',
        message: 'The Material Request changed since it was read',
        current_values: { version: before.request.version, state: 'PARTLY_ISSUED' },
        expected_values: { version: before.request.version - 1 },
      });
      expect(await snapshotOf(id, [stockMaterial])).toEqual(before);
    });

    it("answers a repeated save with the first Replacement, the quantity as stored and a blank ผู้รับวัสดุ as absent alike, and lets a refused one's token carry the corrected request", async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id, returnId, returnLineId } = await returnedUnusable(requestable, stockMaterial, '3', '3', '2');
      const version = (await requestOf(id, officer)).version;
      const token = crypto.randomUUID();

      const first = await replace(returnId, [[returnLineId, stockMaterial, '1.5', ream]], { version, token, extra: { recipient_name: '  ' } });
      const again = await replace(returnId, [[returnLineId, stockMaterial, '1.50', ream]], { version, token, extra: { recipient_name: null } });

      expect(first.statusCode).toBe(201);
      expect(again.statusCode).toBe(201);
      expect(again.json()).toEqual(first.json());
      expect((await requestOf(id, officer)).replacements).toHaveLength(1);
      expect((await stockOf(stockMaterial)).movements.filter(({ kind }: any) => kind === 'REPLACEMENT')).toHaveLength(1);

      const retried = crypto.randomUUID();
      const refused = await replace(returnId, [[returnLineId, stockMaterial, '9', ream]], { version: version + 1, token: retried });
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({ code: 'NOT_REPLACEABLE', message: expect.stringMatching(/^The Replacement cannot be saved: /) });
      expect((await replace(returnId, [[returnLineId, stockMaterial, '0.5', ream]], { version: version + 1, token: retried })).statusCode).toBe(201);
    });

    it('refuses the same token with another payload, one field at a time, writing nothing (fingerprint plan)', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '20');
      const compatible = await stocked(requestable, '20');
      const { id, itemId, returnId, returnLineId } = await returnedUnusable(requestable, stockMaterial, '6', '3', '1');
      // A second Unusable Return Line of this Material Return, of a later Material Issue, and another Material Return.
      const later = await issued(id, [[itemId, stockMaterial, '2']]);
      const laterIssueLine = (await returnContextOf(id)).issue_lines.find(({ material_issue_id: found }: any) => found === later.material_issue_id).id as string;
      const other = await givenBack(id, [[laterIssueLine, false, '1', ream]]);
      const otherLine = (await api.get(officer, `/material-returns/${other.material_return_id}`)).json().lines[0].id as string;
      const version = (await requestOf(id, officer)).version;
      const token = crypto.randomUUID();
      const lines: [string, string, string, string][] = [[returnLineId, stockMaterial, '0.5', ream]];
      const options = { version, replacementDate: today(), reason: 'ชำรุด', extra: { recipient_name: 'สมหญิง', note: 'ห้องประชุม' }, token };
      expect((await replace(returnId, lines, options)).statusCode).toBe(201);
      const before = await snapshotOf(id, [stockMaterial, compatible]);
      const box = await materials.unitNamed();

      for (const [label, res] of [
        // The lines alike: only the Material Return in the path differs.
        ['the Material Return', await replace(other.material_return_id, lines, options)],
        ['the version', await replace(returnId, lines, { ...options, version: version + 1 })],
        ['the Replacement Date', await replace(returnId, lines, { ...options, replacementDate: returnDay() })],
        ['ผู้รับวัสดุ', await replace(returnId, lines, { ...options, extra: { ...options.extra, recipient_name: 'สมศรี' } })],
        ['the reason', await replace(returnId, lines, { ...options, reason: 'แตก' })],
        ['the note', await replace(returnId, lines, { ...options, extra: { ...options.extra, note: null } })],
        ["a line's Return Line", await replace(returnId, [[otherLine, stockMaterial, '0.5', ream]], options)],
        ["a line's Stock Material", await replace(returnId, [[returnLineId, compatible, '0.5', ream]], options)],
        ["a line's quantity", await replace(returnId, [[returnLineId, stockMaterial, '0.25', ream]], options)],
        ["a line's Unit", await replace(returnId, [[returnLineId, stockMaterial, '0.5', box]], options)],
        ['one more line', await replace(returnId, [...lines, [returnLineId, compatible, '0.25', ream]], options)],
      ] as const) {
        expect(res.statusCode, label).toBe(409);
        expect(res.json(), label).toMatchObject({ code: 'RETRY_TOKEN_PAYLOAD_MISMATCH', message: 'Retry token reused with different payload is rejected without writes' });
      }
      expect(await snapshotOf(id, [stockMaterial, compatible])).toEqual(before);
    });

    it('answers a repeated void with the first answer and voids once, and refuses the same token with the Replacement, the version, the reason or the lines changed, writing nothing', async () => {
      const first = await replacedTwo();
      const second = await replacedTwo();
      const lines = (await replacementOf(first.replacement_id)).lines.map(({ id: lineId }: any) => lineId as string);
      const token = crypto.randomUUID();
      const options = { lineIds: [lines[0]], reason: 'บันทึกผิด', version: 1, token };

      const voided = await voidReplacement(first.replacement_id, options);
      const again = await voidReplacement(first.replacement_id, options);

      expect(voided.statusCode, voided.body).toBe(200);
      expect(again.json()).toEqual(voided.json());
      expect((await stockOf(first.stockMaterials[1])).movements.filter(({ kind }: any) => kind === 'REVERSAL')).toHaveLength(1);
      const before = { first: await replacementOf(first.replacement_id), second: await replacementOf(second.replacement_id) };
      for (const [label, res] of [
        ['the Replacement', await voidReplacement(second.replacement_id, options)],
        ['the version', await voidReplacement(first.replacement_id, { ...options, version: 2 })],
        ['the reason', await voidReplacement(first.replacement_id, { ...options, reason: 'จ่ายผิด' })],
        ['the lines', await voidReplacement(first.replacement_id, { ...options, lineIds: [lines[1]] })],
        ['no lines', await voidReplacement(first.replacement_id, { ...options, lineIds: undefined })],
      ] as const) {
        expect(res.statusCode, label).toBe(409);
        expect(res.json(), label).toMatchObject({ code: 'RETRY_TOKEN_PAYLOAD_MISMATCH', message: 'Retry token reused with different payload is rejected without writes' });
      }
      expect({ first: await replacementOf(first.replacement_id), second: await replacementOf(second.replacement_id) }).toEqual(before);
    });
  });

  describe("Today's Current Stock (R4, MSL-04)", () => {
    it('refuses a Replacement that would leave a Stock Material below nothing, its lines summed, naming only that one with คงเหลือ and the shortfall, after every other rule passes, and accepts it at exactly nothing', async () => {
      const requestable = await requestableIn(ream);
      const returned = await stocked(requestable, '5');
      const exact = await stocked(requestable, '1');
      const { id, returnId, returnLineId } = await returnedUnusable(requestable, returned, '4', '4', '3');
      expect((await stockOf(returned)).material.current_stock).toBe('1');
      const name = (await materials.materialOf(returned)).name as string;
      const before = await snapshotOf(id, [returned, exact]);
      const lines: [string, string, string, string][] = [
        [returnLineId, returned, '1', ream],
        [returnLineId, exact, '1', ream],
        [returnLineId, returned, '1', ream],
      ];

      // A rule broken as well: NOT_REPLACEABLE alone.
      await expectNotReplaceable(await replace(returnId, lines, { reason: '' }), id, [returned, exact], before, [problem('reason', 'is required', 'REQUIRED')]);
      const res = await replace(returnId, lines);

      expect(res.statusCode, res.body).toBe(409);
      expect(res.json()).toMatchObject({
        code: 'INSUFFICIENT_STOCK',
        message: `The write would leave Current Stock below nothing: ${name} short by 1 รีม`,
        shortfalls: [{ stock_material_id: returned, name, current_stock: '1', taken: '2', shortfall: '1', base_unit: { unit_id: ream, name: 'รีม' } }],
      });
      expect(res.json().shortfalls).toHaveLength(1);
      expect(await snapshotOf(id, [returned, exact])).toEqual(before);

      await replaced(returnId, lines.slice(0, 2));
      expect((await stockOf(returned)).material.current_stock).toBe('0');
      expect((await stockOf(exact)).material.current_stock).toBe('0');
    });
  });

  // A Material Request of two Requested Items, each of its own Requestable Material and Stock Material, 2 รีม handed
  // over and 1 รีม come back ใช้ต่อไม่ได้ on one Material Return, then replaced in the order second, first: its ids.
  const replacedTwo = async () => {
    const [first, second] = [await requestableIn(ream), await requestableIn(ream)];
    const stockMaterials = [await stocked(first, '10'), await stocked(second, '10')];
    const { material_request_id: id } = await created([item(first, '2'), item(second, '2')]);
    const itemIds = (await requestOf(id)).requested_items.map(({ id: itemId }: any) => itemId as string) as string[];
    for (const [index, itemId] of itemIds.entries()) {
      expect((await allow(id, itemId, [[stockMaterials[index], '2']])).statusCode).toBe(200);
    }
    await issued(id, [
      [itemIds[0], stockMaterials[0], '2'],
      [itemIds[1], stockMaterials[1], '2'],
    ]);
    const issueLines = (await returnContextOf(id)).issue_lines;
    const issueLineOf = (itemId: string) => issueLines.find(({ requested_item_id: found }: any) => found === itemId).id as string;
    const { material_return_id: returnId, return_number: returnNumber } = await givenBack(id, [
      [issueLineOf(itemIds[0]), false, '1', ream],
      [issueLineOf(itemIds[1]), false, '1', ream],
    ]);
    const returnLines = (await api.get(officer, `/material-returns/${returnId}`)).json().lines.map(({ id: lineId }: any) => lineId as string) as string[];
    const replacementDate = daysBefore(today(), 2);
    const recorded = await replaced(
      returnId,
      [
        [returnLines[1], stockMaterials[1], '1', ream],
        [returnLines[0], stockMaterials[0], '0.5', ream],
      ],
      { replacementDate, extra: { recipient_name: '  นางสาวผู้รับ  ', note: 'ส่งที่ห้องธุรการ' } }
    );
    return { id, itemIds, stockMaterials, returnId, returnNumber, returnLines, replacementDate, ...recorded };
  };

  describe("A Replacement's page and its history (R6, R10)", () => {
    it('reads its number, date, Material Return, Material Request, Requester, ผู้รับวัสดุ, reason, note, who and when, each line with the Return Line it replaces, and RECORDED; the Material Request history names its Requested Items in the order of its lines', async () => {
      const { id, itemIds, stockMaterials, returnId, returnNumber, returnLines, replacementDate, replacement_id: replacementId, replacement_number: replacementNumber } = await replacedTwo();
      const request = await requestOf(id, officer);
      const nameOf = async (stockMaterial: string) => (await materials.materialOf(stockMaterial)).name as string;
      const requestableNameOf = (index: number) => request.requested_items[index].requestable_material_name as string;
      const inReams = { unit_id: ream, name: 'รีม' };

      const page = await replacementOf(replacementId);

      expect(page).toEqual({
        id: replacementId,
        replacement_number: replacementNumber,
        replacement_date: replacementDate,
        material_return_id: returnId,
        return_number: returnNumber,
        material_request_id: id,
        request_number: request.request_number,
        requested_by: requester.id,
        requested_by_username: 'requester_replacement',
        recipient_name: 'นางสาวผู้รับ',
        reason: 'ชำรุดจากการใช้งาน',
        note: 'ส่งที่ห้องธุรการ',
        recorded_by: officer.id,
        recorded_by_username: 'officer_replacement',
        recorded_at: expect.any(String),
        version: 1,
        is_voided: false,
        can_void: true,
        lines: [
          {
            id: expect.any(String),
            position: 0,
            return_line: { id: returnLines[1], position: 1, stock_material_name: await nameOf(stockMaterials[1]) },
            requested_item_id: itemIds[1],
            requestable_material_name: requestableNameOf(1),
            stock_material_id: stockMaterials[1],
            stock_material_name: await nameOf(stockMaterials[1]),
            quantity: '1',
            unit: inReams,
            request_unit: inReams,
            request_unit_quantity: '1',
            base_quantity: '1',
            base_unit: inReams,
            is_voided: false,
            voided: null,
          },
          {
            id: expect.any(String),
            position: 1,
            return_line: { id: returnLines[0], position: 0, stock_material_name: await nameOf(stockMaterials[0]) },
            requested_item_id: itemIds[0],
            requestable_material_name: requestableNameOf(0),
            stock_material_id: stockMaterials[0],
            stock_material_name: await nameOf(stockMaterials[0]),
            quantity: '0.5',
            unit: inReams,
            request_unit: inReams,
            request_unit_quantity: '0.5',
            base_quantity: '0.5',
            base_unit: inReams,
            is_voided: false,
            voided: null,
          },
        ],
        history: [{ version: 1, kind: 'RECORDED', reason: null, recorded_by: officer.id, recorded_by_username: 'officer_replacement', recorded_at: page.recorded_at }],
      });
      expect(request.history.at(-1)).toEqual({
        version: request.version,
        kind: 'REPLACEMENT_ISSUED',
        requested_item_ids: [itemIds[1], itemIds[0]],
        issue_number: null,
        return_number: null,
        replacement_number: replacementNumber,
        note: null,
        recorded_by: officer.id,
        recorded_by_username: 'officer_replacement',
        recorded_at: expect.any(String),
      });
      // Its RECORDED facts, with the names as they were (#175 P6).
      const facts = (await api.pool.query(`SELECT facts FROM replacement_history WHERE replacement_id = $1 AND kind = 'RECORDED'`, [replacementId])).rows[0].facts;
      expect(facts).toMatchObject({
        replacement_number: replacementNumber,
        return_number: returnNumber,
        replacement_date: replacementDate,
        recipient_name: 'นางสาวผู้รับ',
        lines: [
          { position: 0, material_return_line_id: returnLines[1], requested_item_id: itemIds[1], stock_material: { id: stockMaterials[1], name: await nameOf(stockMaterials[1]) }, quantity: '1', unit: { id: ream, name: 'รีม' }, request_unit_quantity: '1' },
          { position: 1, material_return_line_id: returnLines[0], requested_item_id: itemIds[0], quantity: '0.5', request_unit_quantity: '0.5' },
        ],
      });
      const missing = await api.get(officer, `/replacements/${crypto.randomUUID()}`);
      expect(missing.statusCode).toBe(404);
      expect(missing.json()).toMatchObject({ code: 'NOT_FOUND', message: 'Replacement not found' });
      const notUuid = await api.get(officer, '/replacements/not-a-uuid');
      expect(notUuid.statusCode).toBe(400);
      expect(notUuid.json()).toMatchObject({ code: 'INVALID_ID', message: 'Replacement ID must be a valid UUID string' });
    });
  });

  describe('Voiding a Replacement (R8)', () => {
    // The Replacement's page, its Material Request's and the stock of its Stock Materials.
    const voidSnapshotOf = async (replacementId: string, id: string, stockMaterials: string[]) => ({ replacement: await replacementOf(replacementId), ...(await snapshotOf(id, stockMaterials)) });

    it('voids one line: a Reversal giving its stock back on the Replacement Date, ทดแทนแล้ว and the Replaceable back, VOIDED and REPLACEMENT_VOIDED naming only its Requested Item; then a void naming every line left voids the whole', async () => {
      const { id, itemIds, stockMaterials, returnId, returnLines, replacementDate, replacement_id: replacementId, replacement_number: replacementNumber } = await replacedTwo();
      const request = await requestOf(id, officer);
      const lines = (await replacementOf(replacementId)).lines.map(({ id: lineId }: any) => lineId as string);
      // 10 received, 2 handed over, 1 come back ใช้ต่อไม่ได้ with no stock, 1 handed out in its place.
      expect((await stockOf(stockMaterials[1])).material.current_stock).toBe('7');

      const res = await voidReplacement(replacementId, { lineIds: [lines[0]], reason: 'จ่ายผิดชนิด', version: 1 });

      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({ replacement_id: replacementId, version: 2 });
      const stock = await stockOf(stockMaterials[1]);
      expect(stock.material.current_stock).toBe('8');
      expect(stock.movements.at(-1)).toMatchObject({
        kind: 'REVERSAL',
        effective_date: replacementDate,
        source: { kind: 'REPLACEMENT', id: null, number: replacementNumber },
        original_quantity: '1',
        base_quantity: '1',
        recorded_by: officer.id,
      });
      expect((await stockOf(stockMaterials[0])).material.current_stock).toBe('7.5');
      const page = await replacementOf(replacementId);
      const voided = { reason: 'จ่ายผิดชนิด', voided_by: officer.id, voided_by_username: 'officer_replacement', voided_at: expect.any(String) };
      expect(page).toMatchObject({ version: 2, is_voided: false, can_void: true });
      expect(page.lines.map(({ is_voided, voided: info }: any) => ({ is_voided, voided: info }))).toEqual([
        { is_voided: true, voided },
        { is_voided: false, voided: null },
      ]);
      expect(page.history.at(-1)).toEqual({ version: 2, kind: 'VOIDED', reason: 'จ่ายผิดชนิด', recorded_by: officer.id, recorded_by_username: 'officer_replacement', recorded_at: page.lines[0].voided.voided_at });
      const after = await requestOf(id, officer);
      expect(after.version).toBe(request.version + 1);
      expect(after.requested_items.map(({ replaced_quantity: figure }: any) => figure)).toEqual(['0.5', '0']);
      expect(after.history.at(-1)).toMatchObject({ kind: 'REPLACEMENT_VOIDED', requested_item_ids: [itemIds[1]], replacement_number: replacementNumber, note: null });
      // What came back on the second Requested Item may be replaced again.
      await replaced(returnId, [[returnLines[1], stockMaterials[1], '1', ream]]);

      const whole = await voidReplacement(replacementId, { lineIds: [lines[1]], version: 2 });

      expect(whole.statusCode, whole.body).toBe(200);
      expect(await replacementOf(replacementId)).toMatchObject({ version: 3, is_voided: true, can_void: false, lines: [{ is_voided: true }, { is_voided: true, voided: { reason: 'บันทึกผิด' } }] });
      expect((await stockOf(stockMaterials[0])).material.current_stock).toBe('8');
      expect((await requestOf(id, officer)).history.at(-1)).toMatchObject({ kind: 'REPLACEMENT_VOIDED', requested_item_ids: [itemIds[0]] });
    });

    it('voids the whole Replacement when it names no line, a Reversal for each line', async () => {
      const { id, itemIds, stockMaterials, replacement_id: replacementId } = await replacedTwo();

      const res = await voidReplacement(replacementId, { version: 1 });

      expect(res.statusCode, res.body).toBe(200);
      expect(await replacementOf(replacementId)).toMatchObject({ version: 2, is_voided: true, can_void: false, lines: [{ is_voided: true }, { is_voided: true }] });
      expect((await stockOf(stockMaterials[0])).material.current_stock).toBe('8');
      expect((await stockOf(stockMaterials[1])).material.current_stock).toBe('8');
      const page = await requestOf(id, officer);
      expect(page.requested_items.map(({ replaced_quantity: figure }: any) => figure)).toEqual(['0', '0']);
      expect(page.history.at(-1)).toMatchObject({ kind: 'REPLACEMENT_VOIDED', requested_item_ids: [itemIds[1], itemIds[0]] });
    });

    it('refuses in order, as a Material Return void does: 404, a stale version, a voided Replacement with VOIDED before its lines, then a line not of it with 400 before a voided line with VOIDED, writing nothing', async () => {
      const { id, stockMaterials, replacement_id: replacementId } = await replacedTwo();
      const other = await replacedTwo();
      const lines = (await replacementOf(replacementId)).lines.map(({ id: lineId }: any) => lineId as string);
      const otherLine = (await replacementOf(other.replacement_id)).lines[0].id as string;
      expect((await voidReplacement(replacementId, { lineIds: [lines[0]], version: 1 })).statusCode).toBe(200);
      const before = await voidSnapshotOf(replacementId, id, stockMaterials);
      const refused = async (res: { statusCode: number; json: () => any }, statusCode: number, body: Record<string, unknown>) => {
        expect(res.statusCode).toBe(statusCode);
        expect(res.json()).toMatchObject(body);
        expect(await voidSnapshotOf(replacementId, id, stockMaterials)).toEqual(before);
      };

      const missing = await api.post(officer, `/replacements/${crypto.randomUUID()}/void`, { expected_version: 1, reason: 'บันทึกผิด' }, { 'x-retry-token': crypto.randomUUID() });
      expect(missing.statusCode).toBe(404);
      expect(missing.json()).toMatchObject({ code: 'NOT_FOUND', message: 'Replacement not found' });
      await refused(await api.post(officer, '/replacements/not-a-uuid/void', { expected_version: 2, reason: 'บันทึกผิด' }, { 'x-retry-token': crypto.randomUUID() }), 400, {
        code: 'INVALID_ID',
        message: 'Replacement ID must be a valid UUID string',
      });
      // Stale before VOIDED: the line it names is voided too.
      await refused(await voidReplacement(replacementId, { lineIds: [lines[0]], version: 1 }), 409, {
        code: 'STALE_BEFORE_CONFLICT',
        message: 'The Replacement changed since it was read',
        current_values: { version: 2 },
        expected_values: { version: 1 },
      });
      // A line not of it before the voided line it names.
      await refused(await voidReplacement(replacementId, { lineIds: [lines[1], lines[0], otherLine], version: 2 }), 400, {
        code: 'VALIDATION_FAILED',
        message: 'line_ids[2] is not a Replacement Line of this Replacement',
      });
      await refused(await voidReplacement(replacementId, { lineIds: [lines[1], lines[0]], version: 2 }), 409, {
        code: 'VOIDED',
        message: 'line_ids[1] is a voided Replacement Line: it cannot be voided again',
        current_values: { version: 2 },
        expected_values: { version: 2 },
      });
      expect((await voidReplacement(replacementId, { version: 2 })).statusCode).toBe(200);
      const voidedBefore = await voidSnapshotOf(replacementId, id, stockMaterials);
      // A voided Replacement is refused before any line it names is read, a line of another Replacement too (R8, as T4).
      for (const lineIds of [undefined, [lines[1]], [otherLine]]) {
        const res = await voidReplacement(replacementId, { lineIds, version: 3 });
        expect(res.statusCode).toBe(409);
        expect(res.json()).toMatchObject({ code: 'VOIDED', message: 'The Replacement is voided: it cannot be voided again', current_values: { version: 3 }, expected_values: { version: 3 } });
        expect(await voidSnapshotOf(replacementId, id, stockMaterials)).toEqual(voidedBefore);
      }
    });

    it('needs a nonblank reason of at most 2000 characters, the version, the retry token and line_ids of distinct UUIDs, at most 200, writing nothing', async () => {
      const { id, stockMaterials, replacement_id: replacementId } = await replacedTwo();
      const lines = (await replacementOf(replacementId)).lines.map(({ id: lineId }: any) => lineId as string);
      const before = await voidSnapshotOf(replacementId, id, stockMaterials);
      const refused = async (res: { statusCode: number; json: () => any }, message: unknown) => {
        expect(res.statusCode).toBe(400);
        expect(res.json()).toMatchObject({ code: 'VALIDATION_FAILED', message });
        expect(await voidSnapshotOf(replacementId, id, stockMaterials)).toEqual(before);
      };

      for (const [reason, message] of [
        [' \n ', 'reason must not be blank'],
        ['', 'reason must not be blank'],
        ['ก'.repeat(2001), 'reason must be at most 2000 characters'],
      ] as const) {
        await refused(await voidReplacement(replacementId, { reason, version: 1 }), message);
      }
      for (const [lineIds, message] of [
        [[lines[1], lines[0], lines[0].toUpperCase()], 'line_ids[2] repeats line_ids[1]'],
        [[lines[0], 'not-a-uuid'], 'line_ids[1] must be a valid UUID'],
        [Array.from({ length: 201 }, () => crypto.randomUUID()), expect.stringMatching(/^Invalid request payload: line_ids: /)],
      ] as const) {
        await refused(await voidReplacement(replacementId, { lineIds: [...lineIds], version: 1 }), message);
      }
      await refused(await api.post(officer, `/replacements/${replacementId}/void`, { expected_version: 1 }, { 'x-retry-token': crypto.randomUUID() }), expect.stringMatching(/^Invalid request payload: reason: /));
      await refused(await api.post(officer, `/replacements/${replacementId}/void`, { reason: 'บันทึกผิด' }, { 'x-retry-token': crypto.randomUUID() }), expect.stringMatching(/^Invalid request payload: expected_version: /));
      await refused(await api.post(officer, `/replacements/${replacementId}/void`, { expected_version: 1, reason: 'บันทึกผิด' }), expect.stringContaining('retry token'));
    });
  });

  describe('Whatever the state (R5, ADR 0007)', () => {
    it('replaces for a Requested Item จ่ายเสร็จแล้ว and one whose remainder was cancelled, changing no figure or state but ทดแทนแล้ว', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '20');
      const complete = await returnedUnusable(requestable, stockMaterial, '3', '3', '1');
      const cancelled = await returnedUnusable(requestable, stockMaterial, '5', '2', '1');
      expect((await cancelItem(cancelled.id, cancelled.itemId)).statusCode).toBe(200);

      for (const { id, returnId, returnLineId } of [complete, cancelled]) {
        const before = await requestOf(id, officer);
        await replaced(returnId, [[returnLineId, stockMaterial, '1', ream]]);
        const after = await requestOf(id, officer);
        expect(after.requested_items[0]).toEqual({ ...before.requested_items[0], replaced_quantity: '1' });
        expect(after.state).toBe(before.state);
      }
      expect((await requestOf(complete.id, officer)).requested_items[0]).toMatchObject({ state: 'ISSUE_COMPLETE', is_remainder_cancelled: false });
      expect((await requestOf(cancelled.id, officer)).requested_items[0]).toMatchObject({ state: 'ISSUE_COMPLETE', is_remainder_cancelled: true, remaining_to_issue: '0' });
    });
  });
});
