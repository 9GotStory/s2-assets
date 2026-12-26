import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialIssueHelpers } from './support/material-issue-helpers.ts';
import { materialReceiptHelpers } from './support/material-receipt-helpers.ts';
import { materialRequestHelpers } from './support/material-request-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';

const DAY = 86_400_000;

// F012-T3 (#307, #304): a Material Issue line in any active Unit of its Stock Material, counted back into the Request
// Unit exactly or refused (ADR 0005), and the Compatible Stock Materials the Decision did not plan: offered by the issue
// form while they hold stock, and marked "จ่ายต่างจากแผน" for the office (MRQ-09, MRQ-10, MRQ-23, MRQ-29, MC-06,
// MC-08, MC-09, MC-14, Q7, Q12, Q20, Q21; start decision 7471938187, R1–R15). The order tests U1–U6 are in
// material-issue-order.test.ts.
describe('Material Issue in another Unit and outside the plan (Seam A - F012-T3)', () => {
  let api: ApiHarness;
  let requester: Actor;
  let officer: Actor;
  let readonly: Actor;
  let ream: string;
  let sheet: string;
  let pack: string;
  // The application's today runs ten days after the real one, the day every Material Request here is made (Q4).
  const clock = () => new Date(Date.now() + 10 * DAY);
  const today = () => bangkokDate(clock());

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const { item, created, requestOf, allow, reviseAllow } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
  const { requestableIn, add, end } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));
  const receipts = materialReceiptHelpers(() => ({ api, officer, reader: readonly }));
  const { issue, issued, issueContextOf } = materialIssueHelpers(() => ({ api, officer, issueDate: today() }));

  // Counted in แผ่น, with รีม at 500 แผ่น and ห่อ at 100 แผ่น, none whole-number only unless `units` says so.
  const inSheets = ({ ream: reamUnit = {}, pack: packUnit = {}, base = {} }: { ream?: Record<string, unknown>; pack?: Record<string, unknown>; base?: Record<string, unknown> } = {}) => ({
    base_unit: { unit_id: sheet, whole_number_only: false, ...base },
    alternate_units: [
      { unit_id: ream, conversion_factor: '500', whole_number_only: false, ...reamUnit },
      { unit_id: pack, conversion_factor: '100', whole_number_only: false, ...packUnit },
    ],
  });

  // A Stock Material of `units` added as a Compatible Stock Material of `requestable`, with `stock` of its Base Unit
  // received when given: its id.
  const stocked = async (requestable: string, stock: string | null, units: Record<string, unknown> = inSheets()) => {
    const stockMaterial = await materials.created(units);
    expect((await add(requestable, stockMaterial)).statusCode).toBe(200);
    if (stock !== null) {
      await receipts.received([receipts.line(stockMaterial, (units.base_unit as { unit_id: string }).unit_id, stock)]);
    }
    return stockMaterial;
  };

  // A Material Request of one Requested Item asking for `quantity` of `requestable`, ให้จ่าย with `plan`: its id and the
  // Requested Item's.
  const allowedFor = async (requestable: string, quantity: string, plan: [string, string][]) => {
    const { material_request_id: id } = await created([item(requestable, quantity)]);
    const itemId = (await requestOf(id)).requested_items[0].id as string;
    expect((await allow(id, itemId, plan)).statusCode).toBe(200);
    return { id, itemId };
  };

  // The Stock Material's page and its Stock Movements, newest last, as a holder of material:view reads them.
  const stockOf = async (stockMaterial: string) => ({
    material: await materials.materialOf(stockMaterial),
    movements: (await api.get(readonly, `/stock-materials/${stockMaterial}/stock-movements?limit=100`)).json().items,
  });

  // What an Issue Line stores of what it handed over, by Requested Item, in their order (R7).
  const storedLines = async (itemId: string) =>
    (
      await api.pool.query(
        `SELECT l.stock_material_id, trim_scale(l.quantity)::text AS quantity, l.unit_id, l.base_unit_id, trim_scale(l.conversion_factor)::text AS conversion_factor,
                trim_scale(l.base_quantity)::text AS base_quantity, trim_scale(l.request_unit_quantity)::text AS request_unit_quantity,
                trim_scale(l.request_unit_conversion_factor)::text AS request_unit_conversion_factor
         FROM material_issue_lines l WHERE l.requested_item_id = $1 ORDER BY l.material_issue_id, l.position`,
        [itemId]
      )
    ).rows;

  type Answer = { statusCode: number; json: () => any };

  // What a refused Material Issue must leave as it was: the Material Request's page and each Stock Material's stock.
  const snapshotOf = async (id: string, stockMaterials: string[]) => ({
    request: await requestOf(id, officer),
    stock: await Promise.all(stockMaterials.map(stockOf)),
  });

  // A Material Issue refused with exactly `problems` (P6), leaving what `before` read as it was.
  const expectNotIssuable = async (res: Answer, id: string, stockMaterials: string[], before: unknown, problems: Record<string, unknown>[]) => {
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'NOT_ISSUABLE', message: `The Material Issue cannot be saved: ${problems.map(({ message }) => message).join('; ')}` });
    expect(res.json().problems).toEqual(problems);
    expect(await snapshotOf(id, stockMaterials)).toEqual(before);
  };

  // A Units write of `stockMaterial` that changes its Unit `unitId` by `change`, answered 200.
  const unitChanged = async (stockMaterial: string, unitId: string, change: Record<string, unknown>) => {
    const units = materials.unitsAsRead(await materials.materialOf(stockMaterial));
    const write = {
      ...units,
      base_unit: units.base_unit.unit_id === unitId ? { ...units.base_unit, ...change } : units.base_unit,
      alternate_units: units.alternate_units.map((unit: any) => (unit.unit_id === unitId ? { ...unit, ...change } : unit)),
    };
    const res = await materials.replaceUnits(stockMaterial, write);
    expect(res.statusCode, res.body).toBe(200);
  };

  beforeAll(async () => {
    api = await startApiHarness({ clock });
    requester = await api.actor('requester_issue_units', 'REQUESTER');
    officer = await api.actor('officer_issue_units', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_issue_units', 'READ_ONLY');
    ream = await materials.unitNamed('รีม');
    sheet = await materials.unitNamed('แผ่น');
    pack = await materials.unitNamed('ห่อ');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  describe('A line in any active Unit of its Stock Material (MRQ-09, MRQ-10, MC-06, MC-08, Q12, ADR 0005; R1, R7)', () => {
    it('keeps a line handed over in ห่อ with its quantity, Unit, Conversion Snapshot and Base Quantity, and counts it in รีม by the Request Unit\'s factor; its Stock Movement takes the แผ่น out', async () => {
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const stockMaterial = await stocked(requestable, '5000');
      const { id, itemId } = await allowedFor(requestable, '2', [[stockMaterial, '2']]);

      const { issue_number: issueNumber } = await issued(id, [[itemId, stockMaterial, '3', pack]]);

      expect(await storedLines(itemId)).toEqual([
        {
          stock_material_id: stockMaterial,
          quantity: '3',
          unit_id: pack,
          base_unit_id: sheet,
          conversion_factor: '100',
          base_quantity: '300',
          request_unit_quantity: '0.6',
          request_unit_conversion_factor: '500',
        },
      ]);
      expect((await requestOf(id, officer)).requested_items[0]).toMatchObject({ state: 'PARTLY_ISSUED', issued_quantity: '0.6', remaining_to_issue: '1.4' });
      const after = await stockOf(stockMaterial);
      expect(after.material.current_stock).toBe('4700');
      expect(after.movements.at(-1)).toEqual({
        id: expect.any(String),
        kind: 'MATERIAL_ISSUE',
        effective_date: today(),
        source: { kind: 'MATERIAL_ISSUE', id: null, number: issueNumber },
        original_quantity: '3',
        original_unit: { unit_id: pack, name: 'ห่อ' },
        base_unit: { unit_id: sheet, name: 'แผ่น' },
        conversion_factor: '100',
        base_quantity: '-300',
        balance: '4700',
        negative_running_balance: false,
        recorded_by: officer.id,
        recorded_by_username: 'officer_issue_units',
        recorded_at: expect.any(String),
      });
    });

    it('takes the Request Unit when a line names none, or names null (R1)', async () => {
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const stockMaterial = await stocked(requestable, '5000');
      const other = await stocked(requestable, '5000');
      const { id, itemId } = await allowedFor(requestable, '3', [
        [stockMaterial, '2'],
        [other, '1'],
      ]);

      await issued(id, [
        [itemId, stockMaterial, '2'],
        [itemId, other, '1', null],
      ]);

      expect(await storedLines(itemId)).toEqual([
        { stock_material_id: stockMaterial, quantity: '2', unit_id: ream, base_unit_id: sheet, conversion_factor: '500', base_quantity: '1000', request_unit_quantity: '2', request_unit_conversion_factor: '500' },
        { stock_material_id: other, quantity: '1', unit_id: ream, base_unit_id: sheet, conversion_factor: '500', base_quantity: '500', request_unit_quantity: '1', request_unit_conversion_factor: '500' },
      ]);
    });

    it('keeps the line, the Issued Quantity and Current Stock when a Conversion Factor changes afterwards (MC-08, MC-09, MRQ-30)', async () => {
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const stockMaterial = await stocked(requestable, '5000');
      const { id, itemId } = await allowedFor(requestable, '2', [[stockMaterial, '2']]);
      await issued(id, [[itemId, stockMaterial, '3', pack]]);
      const lines = await storedLines(itemId);
      const page = await requestOf(id, officer);
      const stock = await stockOf(stockMaterial);

      await unitChanged(stockMaterial, pack, { conversion_factor: '200' });
      await unitChanged(stockMaterial, ream, { conversion_factor: '400' });

      expect(await storedLines(itemId)).toEqual(lines);
      expect(lines[0]).toMatchObject({ conversion_factor: '100', request_unit_conversion_factor: '500', request_unit_quantity: '0.6' });
      expect((await requestOf(id, officer)).requested_items[0]).toEqual(page.requested_items[0]);
      const after = await stockOf(stockMaterial);
      expect(after.material.current_stock).toBe('4700');
      expect(after.movements).toEqual(stock.movements);
    });
  });

  describe('Rules of the Unit and the Request Unit quantity (NOT_ISSUABLE, MRQ-29, MC-06, MC-23, ADR 0005; R2–R6)', () => {
    it('refuses a Unit of another Stock Material and a Unit Inactive on this one (R2)', async () => {
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const stockMaterial = await stocked(requestable, '5000');
      const inactivePack = await stocked(requestable, '5000');
      await unitChanged(inactivePack, pack, { is_active: false });
      const box = await materials.unitNamed();
      await materials.created({ base_unit: { unit_id: box, whole_number_only: false } });
      const { id, itemId } = await allowedFor(requestable, '2', [
        [stockMaterial, '1'],
        [inactivePack, '1'],
      ]);
      const before = await snapshotOf(id, [stockMaterial, inactivePack]);

      await expectNotIssuable(
        await issue(id, [
          [itemId, stockMaterial, '1', box],
          [itemId, inactivePack, '1', pack],
        ]),
        id,
        [stockMaterial, inactivePack],
        before,
        [
          { field: 'lines[0].unit_id', message: 'lines[0].unit_id names a Unit its Stock Material does not have', code: 'UNKNOWN_UNIT' },
          { field: 'lines[1].unit_id', message: 'lines[1].unit_id names a Unit that is not active on its Stock Material', code: 'INACTIVE_UNIT' },
        ]
      );
    });

    it('refuses a fraction where the Unit handed over counts in whole numbers, and a Base Quantity that is not exact (R4)', async () => {
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const wholePacks = await stocked(requestable, '5000', inSheets({ pack: { whole_number_only: true } }));
      const quarterPacks = await stocked(requestable, '5000', inSheets({ pack: { conversion_factor: '2.5' } }));
      const { id, itemId } = await allowedFor(requestable, '2', [
        [wholePacks, '1'],
        [quarterPacks, '1'],
      ]);
      const before = await snapshotOf(id, [wholePacks, quarterPacks]);

      await expectNotIssuable(
        await issue(id, [
          [itemId, wholePacks, '1.5', pack],
          [itemId, quarterPacks, '0.0001', pack],
        ]),
        id,
        [wholePacks, quarterPacks],
        before,
        [
          { field: 'lines[0].quantity', message: 'lines[0].quantity must be a whole number in its Unit', code: 'FRACTION_IN_WHOLE_NUMBER_UNIT' },
          { field: 'lines[1].quantity', message: 'lines[1].quantity gives a Base Quantity with more than four decimal places', code: 'BASE_QUANTITY_TOO_MANY_DECIMAL_PLACES' },
        ]
      );
      // Whole, 1 ห่อ is 100 แผ่น and 0.2 รีม.
      await issued(id, [[itemId, wholePacks, '1', pack]]);
      expect((await storedLines(itemId))[0]).toMatchObject({ quantity: '1', base_quantity: '100', request_unit_quantity: '0.2' });
    });

    it('refuses a line that does not come out in the Request Unit within four decimal places, never rounding it (R5)', async () => {
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      // 300 แผ่น to the รีม: 1 ห่อ is a third of a รีม.
      const thirds = await stocked(requestable, '5000', inSheets({ ream: { conversion_factor: '300' } }));
      const { id, itemId } = await allowedFor(requestable, '2', [[thirds, '2']]);
      const before = await snapshotOf(id, [thirds]);

      await expectNotIssuable(await issue(id, [[itemId, thirds, '1', pack]]), id, [thirds], before, [
        {
          field: 'lines[0].quantity',
          message: 'lines[0].quantity does not come out in the Request Unit (รีม) within four decimal places',
          code: 'NOT_EXACT_IN_REQUEST_UNIT',
          request_unit: { unit_id: ream, name: 'รีม' },
        },
      ]);
      await issued(id, [[itemId, thirds, '3', pack]]);
      expect(await storedLines(itemId)).toEqual([
        { stock_material_id: thirds, quantity: '3', unit_id: pack, base_unit_id: sheet, conversion_factor: '100', base_quantity: '300', request_unit_quantity: '1', request_unit_conversion_factor: '300' },
      ]);
    });

    it('names the Remaining-to-Issue and Current Stock for a quantity that comes to more of the Request Unit than a stored quantity may', async () => {
      const requestable = await requestableIn(ream);
      // Half a แผ่น to the รีม: 60000000000000 แผ่น, within what a quantity may be, is 120000000000000 รีม, which is not.
      const halves = await stocked(requestable, '5000', inSheets({ ream: { conversion_factor: '0.5' } }));
      const { id, itemId } = await allowedFor(requestable, '2', [[halves, '2']]);
      const before = await snapshotOf(id, [halves]);

      await expectNotIssuable(await issue(id, [[itemId, halves, '60000000000000', sheet]]), id, [halves], before, [
        {
          field: 'lines[0].quantity',
          message: 'lines[0].quantity takes its Requested Item beyond its Remaining-to-Issue of 2 รีม',
          code: 'ABOVE_REMAINING_TO_ISSUE',
          remaining_to_issue: '2',
          request_unit: { unit_id: ream, name: 'รีม' },
        },
        {
          field: 'lines[0].quantity',
          message: 'lines[0].quantity takes more than the Current Stock of 5000 แผ่น, short by 59999999995000 แผ่น',
          code: 'ABOVE_CURRENT_STOCK',
          current_stock: '5000',
          shortfall: '59999999995000',
          base_unit: { unit_id: sheet, name: 'แผ่น' },
        },
      ]);
    });

    it('refuses a line in another Unit that comes to a fraction of the Request Unit where the Requestable Material counts in whole numbers (R5, ADR 0005)', async () => {
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: true });
      const stockMaterial = await stocked(requestable, '5000');
      const { id, itemId } = await allowedFor(requestable, '2', [[stockMaterial, '2']]);
      const before = await snapshotOf(id, [stockMaterial]);

      await expectNotIssuable(await issue(id, [[itemId, stockMaterial, '3', pack]]), id, [stockMaterial], before, [
        {
          field: 'lines[0].quantity',
          message: 'lines[0].quantity comes to 0.6 รีม in the Request Unit, which is not a whole number, as its Requestable Material counts in whole numbers',
          code: 'REQUEST_UNIT_QUANTITY_NOT_WHOLE',
          request_unit_quantity: '0.6',
          request_unit: { unit_id: ream, name: 'รีม' },
        },
      ]);
      await issued(id, [[itemId, stockMaterial, '5', pack]]);
      expect((await storedLines(itemId))[0]).toMatchObject({ quantity: '5', request_unit_quantity: '1' });
    });

    it('lets a Stock Material that counts the Request Unit in whole numbers hand over part of one in another Unit, the Requestable Material counting in fractions (R5)', async () => {
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const stockMaterial = await stocked(requestable, '5000', inSheets({ ream: { whole_number_only: true } }));
      const { id, itemId } = await allowedFor(requestable, '2', [[stockMaterial, '2']]);

      await issued(id, [[itemId, stockMaterial, '3', pack]]);

      expect((await storedLines(itemId))[0]).toMatchObject({ quantity: '3', unit_id: pack, request_unit_quantity: '0.6' });
    });

    it('names each line at its first problem in the order R6 gives: the Unit, then the quantity in it, then the Request Unit\'s exactness, then its whole number', async () => {
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: true });
      // 300 แผ่น to the รีม, ห่อ whole-number only on the first, Inactive on the second.
      const thirds = await stocked(requestable, '5000', inSheets({ ream: { conversion_factor: '300' }, pack: { whole_number_only: true } }));
      const inactivePack = await stocked(requestable, '5000');
      await unitChanged(inactivePack, pack, { is_active: false });
      const { id, itemId } = await allowedFor(requestable, '2', [
        [thirds, '1'],
        [inactivePack, '1'],
      ]);
      const other = await allowedFor(requestable, '2', [[thirds, '2']]);
      const before = await snapshotOf(id, [thirds, inactivePack]);

      await expectNotIssuable(
        await issue(id, [
          // Inactive, and 0: the Unit first.
          [itemId, inactivePack, '0', pack],
          // Half a ห่อ, whole-number only, is 50 แผ่น, a sixth of a รีม: the quantity in its Unit first.
          [itemId, thirds, '0.5', pack],
        ]),
        id,
        [thirds, inactivePack],
        before,
        [
          { field: 'lines[0].unit_id', message: 'lines[0].unit_id names a Unit that is not active on its Stock Material', code: 'INACTIVE_UNIT' },
          { field: 'lines[1].quantity', message: 'lines[1].quantity must be a whole number in its Unit', code: 'FRACTION_IN_WHOLE_NUMBER_UNIT' },
        ]
      );
      // 1 ห่อ is a third of a รีม, which is neither exact nor whole: exactness first.
      const otherBefore = await snapshotOf(other.id, [thirds]);
      await expectNotIssuable(await issue(other.id, [[other.itemId, thirds, '1', pack]]), other.id, [thirds], otherBefore, [
        {
          field: 'lines[0].quantity',
          message: 'lines[0].quantity does not come out in the Request Unit (รีม) within four decimal places',
          code: 'NOT_EXACT_IN_REQUEST_UNIT',
          request_unit: { unit_id: ream, name: 'รีม' },
        },
      ]);
    });
  });

  describe('The cap and Current Stock over lines in different Units (MRQ-22, MRQ-34, Q8; R8)', () => {
    it('caps a Requested Item at its Allowed Quantity over a line in ห่อ and one in รีม, and accepts them at exactly the Allowed Quantity', async () => {
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const inPacks = await stocked(requestable, '5000');
      const inReams = await stocked(requestable, '5000');
      const { id, itemId } = await allowedFor(requestable, '1', [
        [inPacks, '0.5'],
        [inReams, '0.5'],
      ]);
      const before = await snapshotOf(id, [inPacks, inReams]);
      const over = (n: number) => ({
        field: `lines[${n}].quantity`,
        message: `lines[${n}].quantity takes its Requested Item beyond its Remaining-to-Issue of 1 รีม`,
        code: 'ABOVE_REMAINING_TO_ISSUE',
        remaining_to_issue: '1',
        request_unit: { unit_id: ream, name: 'รีม' },
      });

      // 3 ห่อ is 0.6 รีม; with 0.5 รีม that is 1.1 รีม.
      await expectNotIssuable(
        await issue(id, [
          [itemId, inPacks, '3', pack],
          [itemId, inReams, '0.5'],
        ]),
        id,
        [inPacks, inReams],
        before,
        [over(0), over(1)]
      );
      await issued(id, [
        [itemId, inPacks, '3', pack],
        [itemId, inReams, '0.4'],
      ]);
      expect((await requestOf(id, officer)).requested_items[0]).toMatchObject({ state: 'ISSUE_COMPLETE', issued_quantity: '1', remaining_to_issue: '0' });
    });

    it('caps a Stock Material\'s lines in ห่อ and รีม for two Requested Items at its Current Stock in แผ่น, and accepts them at exactly it', async () => {
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const otherKind = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const stockMaterial = await stocked(requestable, '799');
      expect((await add(otherKind, stockMaterial)).statusCode).toBe(200);
      const { material_request_id: id } = await created([item(requestable, '1'), item(otherKind, '1')]);
      const [first, second] = (await requestOf(id)).requested_items.map(({ id: found }: any) => found as string);
      expect((await allow(id, first, [[stockMaterial, '1']])).statusCode).toBe(200);
      expect((await allow(id, second, [[stockMaterial, '1']])).statusCode).toBe(200);
      const before = await snapshotOf(id, [stockMaterial]);
      const short = (n: number) => ({
        field: `lines[${n}].quantity`,
        message: `lines[${n}].quantity takes more than the Current Stock of 799 แผ่น, short by 1 แผ่น`,
        code: 'ABOVE_CURRENT_STOCK',
        current_stock: '799',
        shortfall: '1',
        base_unit: { unit_id: sheet, name: 'แผ่น' },
      });
      const lines = (): [string, string, string, string?][] => [
        [first, stockMaterial, '3', pack],
        [second, stockMaterial, '1'],
      ];

      // 300 แผ่น and 500 แผ่น: 800 of 799.
      await expectNotIssuable(await issue(id, lines()), id, [stockMaterial], before, [short(0), short(1)]);
      await receipts.received([receipts.line(stockMaterial, sheet, '1')]);
      await issued(id, lines());
      expect((await stockOf(stockMaterial)).material.current_stock).toBe('0');
    });
  });

  describe('The retry token (Q22; fingerprint plan F10, F11, R15)', () => {
    it('answers a repeated save with the first Material Issue, and refuses the same token with only a line\'s Unit changed, or named where it was left out, writing nothing', async () => {
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const stockMaterial = await stocked(requestable, '5000');
      const { id, itemId } = await allowedFor(requestable, '5', [[stockMaterial, '5']]);
      const token = crypto.randomUUID();
      const first = await issued(id, [[itemId, stockMaterial, '3', pack]], { version: 2, token });
      const leftOut = crypto.randomUUID();
      await issued(id, [[itemId, stockMaterial, '1']], { version: 3, token: leftOut });
      const before = await snapshotOf(id, [stockMaterial]);

      expect(await issued(id, [[itemId, stockMaterial, '3', pack]], { version: 2, token })).toEqual(first);
      for (const [label, res] of [
        ['F10 a line\'s Unit', await issue(id, [[itemId, stockMaterial, '3', sheet]], { version: 2, token })],
        ['F11 the Request Unit named where it was left out', await issue(id, [[itemId, stockMaterial, '1', ream]], { version: 3, token: leftOut })],
      ] as const) {
        expect(res.statusCode, label).toBe(409);
        expect(res.json(), label).toMatchObject({ code: 'RETRY_TOKEN_PAYLOAD_MISMATCH', message: 'Retry token reused with different payload is rejected without writes' });
      }
      expect(await snapshotOf(id, [stockMaterial])).toEqual(before);
    });
  });

  describe('The issue form (Q7, Q20, MC-14; R9)', () => {
    it('offers each planned Stock Material, at nothing or Inactive too, then the unplanned current Compatible Stock Materials that hold stock, Inactive ones included, each row with its active Units', async () => {
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const tag = crypto.randomUUID().slice(0, 6);
      const named = (name: string, units: Record<string, unknown> = { base_unit: { unit_id: ream, whole_number_only: false } }) => ({ ...units, name: `${name} ${tag}` });
      const plannedAtNothing = await stocked(requestable, '1', named('A'));
      const plannedInactive = await stocked(requestable, '1', named('B'));
      const withStock = await stocked(requestable, '10', named('C', inSheets()));
      await unitChanged(withStock, pack, { is_active: false });
      const noMovement = await stocked(requestable, null, named('D'));
      const atNothing = await stocked(requestable, '1', named('E'));
      const inactiveWithStock = await stocked(requestable, '2', named('F'));
      const inactiveNoStock = await stocked(requestable, '1', named('G'));
      const ended = await stocked(requestable, '3', named('H'));
      // Planned and holding stock: a planned row alone.
      const plannedWithStock = await stocked(requestable, '5', named('I'));
      // A current Compatible Stock Material of the second Requested Item's Requestable Material alone, holding stock.
      const otherRequestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const elsewhere = await stocked(otherRequestable, '4', named('J'));
      // Another Material Request takes A, B, E and G down to nothing (#307 review S3: an Inactive one at exactly 0, planned
      // and shown, unplanned and left out).
      const other = await allowedFor(requestable, '4', [
        [plannedAtNothing, '1'],
        [plannedInactive, '1'],
        [atNothing, '1'],
        [inactiveNoStock, '1'],
      ]);
      await issued(other.id, [
        [other.itemId, plannedAtNothing, '1'],
        [other.itemId, plannedInactive, '1'],
        [other.itemId, atNothing, '1'],
        [other.itemId, inactiveNoStock, '1'],
      ]);
      const { material_request_id: id } = await created([item(requestable, '5'), item(otherRequestable, '1')]);
      const [itemId, otherItemId] = (await requestOf(id)).requested_items.map(({ id: requestedItemId }: { id: string }) => requestedItemId);
      expect(
        (
          await allow(id, itemId, [
            [plannedAtNothing, '2'],
            [plannedInactive, '2'],
            [plannedWithStock, '1'],
          ])
        ).statusCode
      ).toBe(200);
      expect((await allow(id, otherItemId, [[elsewhere, '1']])).statusCode).toBe(200);
      for (const stockMaterial of [plannedInactive, inactiveWithStock, inactiveNoStock]) {
        expect((await materials.inactivate(stockMaterial, { expected_version: (await materials.materialOf(stockMaterial)).version })).statusCode).toBe(200);
      }
      expect((await end(requestable, ended)).statusCode).toBe(200);
      const inReams = [{ unit_id: ream, name: 'รีม', conversion_factor: '1', whole_number_only: false, is_base: true }];
      const row = (stockMaterial: string, name: string, plannedQuantity: string | null, figures: Record<string, unknown>) => ({
        stock_material_id: stockMaterial,
        name: `${name} ${tag}`,
        is_active: true,
        is_compatible: true,
        planned_quantity: plannedQuantity,
        base_unit: { unit_id: ream, name: 'รีม' },
        request_unit: { conversion_factor: '1', whole_number_only: false, is_active: true },
        units: inReams,
        in_effect_opening_balance: null,
        ...figures,
      });

      const [read, otherRead] = (await issueContextOf(id)).requested_items;

      expect(read.id).toBe(itemId);
      expect(read.planned_stock_materials).toEqual([
        row(plannedAtNothing, 'A', '2', { current_stock: '0' }),
        row(plannedInactive, 'B', '2', { current_stock: '0', is_active: false }),
        row(plannedWithStock, 'I', '1', { current_stock: '5' }),
      ]);
      // J, compatible with the second Requested Item's Requestable Material alone, is no row of the first; the second's
      // one Compatible Stock Material is planned.
      expect(otherRead.unplanned_stock_materials).toEqual([]);
      expect(read.unplanned_stock_materials).toEqual([
        row(withStock, 'C', null, {
          current_stock: '10',
          base_unit: { unit_id: sheet, name: 'แผ่น' },
          request_unit: { conversion_factor: '500', whole_number_only: false, is_active: true },
          // ห่อ is Inactive on it.
          units: [
            { unit_id: sheet, name: 'แผ่น', conversion_factor: '1', whole_number_only: false, is_base: true },
            { unit_id: ream, name: 'รีม', conversion_factor: '500', whole_number_only: false, is_base: false },
          ],
        }),
        row(inactiveWithStock, 'F', null, { current_stock: '2', is_active: false }),
      ]);
    });
  });

  describe('"จ่ายต่างจากแผน" and the Decision (MRQ-23, Q7, Q20, Q21; R11, R12)', () => {
    it('marks an Issue Line whose Stock Material the Decision it keeps did not plan, not a planned one with another quantity, for the office alone, leaves the Decision as it was, and keeps the mark after a revise plans it', async () => {
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const tag = crypto.randomUUID().slice(0, 6);
      const planned = await stocked(requestable, '10', { base_unit: { unit_id: ream, whole_number_only: false }, name: `A ${tag}` });
      const unplanned = await stocked(requestable, '5000', { ...inSheets(), name: `B ${tag}` });
      const { id, itemId } = await allowedFor(requestable, '3', [[planned, '3']]);
      const decision = (await requestOf(id, officer)).requested_items[0].decision;

      const { material_issue_id: issueId, issue_number: issueNumber } = await issued(id, [
        [itemId, planned, '1'],
        [itemId, unplanned, '3', pack],
      ]);

      // On the Material Issue's page and on the Material Request's page, for a holder of material-request:view.
      const marks = (lines: any[]) => lines.map(({ stock_material_id, is_off_plan }) => ({ stock_material_id, is_off_plan }));
      const expected = [
        { stock_material_id: planned, is_off_plan: false },
        { stock_material_id: unplanned, is_off_plan: true },
      ];
      const page = await api.get(officer, `/material-issues/${issueId}`);
      expect(page.statusCode).toBe(200);
      expect(marks(page.json().lines)).toEqual(expected);
      const officerView = await requestOf(id, officer);
      expect(marks(officerView.material_issues[0].lines)).toEqual(expected);
      // The Decision and its plan read as they did (R12).
      expect(officerView.requested_items[0].decision).toEqual(decision);
      // The Requester reads the line with no mark (Q21).
      expect((await requestOf(id, requester)).material_issues).toEqual([
        {
          issue_number: issueNumber,
          issue_date: today(),
          recipient_name: null,
          is_voided: false,
          lines: [
            { requested_item_id: itemId, stock_material_name: `A ${tag}`, quantity: '1', unit: { unit_id: ream, name: 'รีม' }, is_voided: false },
            { requested_item_id: itemId, stock_material_name: `B ${tag}`, quantity: '3', unit: { unit_id: pack, name: 'ห่อ' }, is_voided: false },
          ],
        },
      ]);

      // A revise that plans B leaves the line keeping Decision 1 marked (spec Seam A).
      const revised = await reviseAllow(id, itemId, [
        [planned, '1'],
        [unplanned, '2'],
      ]);
      expect(revised.statusCode, revised.body).toBe(200);
      expect(marks((await api.get(officer, `/material-issues/${issueId}`)).json().lines)).toEqual(expected);
      expect(marks((await requestOf(id, officer)).material_issues[0].lines)).toEqual(expected);
    });
  });
});
