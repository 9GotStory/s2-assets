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
  const { replace, replaced, replacementOf } = replacementHelpers(() => ({ api, officer, replacementDate: today() }));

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
  const problem = (field: string, message: string) => ({ field, message: `${field} ${message}` });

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
        ...problem(`lines[${position}].quantity`, `takes its Return Line at position 0 beyond its replaceable of ${replaceable} รีม`),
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
          { field: 'reason', message: 'reason is required' },
          { field: 'replacement_date', message: `replacement_date must not be after today (${today()}, Asia/Bangkok)` },
          problem('lines[0].material_return_line_id', 'is a Usable Return Line: only what came back Unusable is replaced'),
          problem('lines[1].material_return_line_id', 'is a voided Return Line'),
          problem('lines[2].material_return_line_id', 'is not a Return Line of this Material Return'),
          problem('lines[3].stock_material_id', 'is neither the Stock Material that came back nor a current Compatible Stock Material of the Requestable Material'),
          problem('lines[4].stock_material_id', 'is neither the Stock Material that came back nor a current Compatible Stock Material of the Requestable Material'),
        ]
      );
      await expectNotReplaceable(await replace(returnId, []), id, stockMaterials, before, [{ field: 'lines', message: 'lines must hold at least one line' }]);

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
        problem('lines[0].stock_material_id', `names ${(await materials.materialOf(returned)).name}, which does not count the Request Unit as an active Unit`),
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
          problem('lines[0].quantity', 'must be a decimal number'),
          problem('lines[1].unit_id', 'names a Unit that is not active on its Stock Material'),
          problem('lines[2].unit_id', 'names a Unit its Stock Material does not have'),
          // 1 แผ่น is a third of a รีม: refused, never rounded (Q25).
          problem('lines[3].quantity', 'does not come out in the Request Unit (รีม) within four decimal places'),
          problem('lines[4].quantity', 'gives a Base Quantity that is not whole, as its Base Unit counts in whole numbers'),
          problem('lines[5].quantity', 'must have at most four decimal places'),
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
        { field: 'replacement_date', message: `replacement_date must not be before the Material Return Date (${returnDay()}) of Material Return ${(await api.get(officer, `/material-returns/${returnId}`)).json().return_number}` },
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
          {
            ...problem('lines[1].stock_material_id', `names ${(await materials.materialOf(opened)).name}, whose Opening Balance ${openingBalance.number} is as of ${asOf}: replacement_date must be after it`),
            in_effect_opening_balance: { opening_balance_id: openingBalance.id, opening_balance_number: openingBalance.number, as_of_date: asOf },
          },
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
      expect(loose.json().problems).toEqual([{ field: 'material_return_id', message: `Material Return ${looseNumber} has no Material Request: nothing is replaced from it` }]);

      const { id, returnId, returnLineId } = await returnedUnusable(requestable, stockMaterial, '2', '2', '1');
      const returnNumber = (await api.get(officer, `/material-returns/${returnId}`)).json().return_number;
      expect((await voidReturn(returnId)).statusCode).toBe(200);
      const before = await snapshotOf(id, [stockMaterial]);
      await expectNotReplaceable(await replace(returnId, [[returnLineId, stockMaterial, '1', ream]]), id, [stockMaterial], before, [
        { field: 'material_return_id', message: `Material Return ${returnNumber} is voided: nothing is replaced from it` },
        problem('lines[0].material_return_line_id', 'is a voided Return Line'),
      ]);

      const missing = await replace(crypto.randomUUID(), [[returnLineId, stockMaterial, '1', ream]], { version: 1 });
      expect(missing.statusCode).toBe(404);
      expect((await api.pool.query('SELECT count(*)::int AS n FROM replacements WHERE material_return_id = ANY($1::uuid[])', [[looseId, returnId]])).rows[0].n).toBe(0);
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
      await expectNotReplaceable(await replace(returnId, lines, { reason: '' }), id, [returned, exact], before, [{ field: 'reason', message: 'reason is required' }]);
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
