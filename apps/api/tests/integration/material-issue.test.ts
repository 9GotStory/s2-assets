import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { withCapabilityAnswer } from './support/capability-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialIssueHelpers, type IssueLine } from './support/material-issue-helpers.ts';
import { materialReceiptHelpers } from './support/material-receipt-helpers.ts';
import { materialRequestHelpers } from './support/material-request-helpers.ts';
import { openingBalanceHelpers } from './support/opening-balance-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';

const DAY = 86_400_000;

// F012-T1 (#305, #304): the Supply Officer records a Material Issue (การจ่ายวัสดุ) of a Material Request: Issue Lines,
// each a Requested Item with Remaining-to-Issue, a current Compatible Stock Material and a quantity in the Request Unit,
// each adding a จ่ายวัสดุ Stock Movement that takes stock out; Issued Quantity, Remaining-to-Issue and the states
// จ่ายบางส่วน and จ่ายเสร็จแล้ว follow (MRQ-08–MRQ-10, MRQ-17, MRQ-18, MRQ-35, MRQ-36, Q2–Q9, Q12, Q15, Q16, P1–P11; start
// decisions SQ1, SQ2, comment 7403309398). The order tests are in material-issue-order.test.ts.
describe('Material Issue (Seam A - F012-T1)', () => {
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
  const requestDay = () => bangkokDate(new Date());
  const dayBefore = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) - DAY).toISOString().slice(0, 10);
  const dayAfter = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + DAY).toISOString().slice(0, 10);

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const { item, created, requestOf, allow, decide, cancelItem } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
  const requestables = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));
  const { requestableIn, add, end } = requestables;
  const receipts = materialReceiptHelpers(() => ({ api, officer, reader: readonly }));
  const openingBalances = openingBalanceHelpers(() => ({ api, officer, reader: readonly }));
  const { issue, issued, issueContextOf, materialIssueOf } = materialIssueHelpers(() => ({ api, officer, issueDate: today() }));

  type Answer = { statusCode: number; json: () => any };

  // A Stock Material added as a Compatible Stock Material of `requestable`, counted in รีม unless `units` says
  // otherwise, with `stock` of its Base Unit received when given: its id.
  const stocked = async (requestable: string, stock: string | null, { units = {}, extra = {} }: { units?: Record<string, unknown>; extra?: Record<string, unknown> } = {}) => {
    const stockMaterial = await materials.created({ base_unit: { unit_id: ream, whole_number_only: false }, ...units, ...extra });
    expect((await add(requestable, stockMaterial)).statusCode).toBe(200);
    if (stock !== null) {
      const base = ((units.base_unit as { unit_id: string } | undefined) ?? { unit_id: ream }).unit_id;
      await receipts.received([receipts.line(stockMaterial, base, stock)]);
    }
    return stockMaterial;
  };

  // `count` Requestable Materials asked for in รีม, each offered through the Stock Material `stockMaterial`: a Material
  // Request names a Requestable Material once.
  const offering = async (stockMaterial: string, count: number, options: { wholeNumberOnly?: boolean } = {}) => {
    const kinds: string[] = [];
    for (let n = 0; n < count; n++) {
      const requestable = await requestableIn(ream, undefined, options);
      expect((await add(requestable, stockMaterial)).statusCode).toBe(200);
      kinds.push(requestable);
    }
    return kinds;
  };

  // The units of a Stock Material counted in แผ่น with รีม as an Alternate Unit at `factor` แผ่น.
  const inSheets = ({ factor = '500', wholeNumberOnly = true, baseWholeNumberOnly = true }: { factor?: string; wholeNumberOnly?: boolean; baseWholeNumberOnly?: boolean } = {}) => ({
    base_unit: { unit_id: sheet, whole_number_only: baseWholeNumberOnly },
    alternate_units: [{ unit_id: ream, conversion_factor: factor, whole_number_only: wholeNumberOnly }],
  });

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

  // A Material Issue refused with exactly `problems` (P6, the shape of NOT_DECIDABLE), leaving the Material Request
  // `id` and the stock of `stockMaterials` as they were read before.
  const expectNotIssuable = async (res: Answer, id: string, stockMaterials: string[], before: unknown, problems: Record<string, unknown>[]) => {
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'NOT_ISSUABLE', message: `The Material Issue cannot be saved: ${problems.map(({ message }) => message).join('; ')}` });
    expect(res.json().problems).toEqual(problems);
    expect(await snapshotOf(id, stockMaterials)).toEqual(before);
  };

  // What a refused Material Issue must leave as it was: the Material Request's page and each Stock Material's stock.
  const snapshotOf = async (id: string, stockMaterials: string[]) => ({
    request: await requestOf(id, officer),
    stock: await Promise.all(stockMaterials.map(stockOf)),
  });

  beforeAll(async () => {
    api = await startApiHarness({ clock });
    requester = await api.actor('requester_issue', 'REQUESTER');
    officer = await api.actor('officer_issue', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_issue', 'READ_ONLY');
    admin = await api.actor('admin_issue', 'ADMINISTRATOR');
    ream = await materials.unitNamed('รีม');
    sheet = await materials.unitNamed('แผ่น');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  describe('Recording a Material Issue (MRQ-08, MRQ-17, MRQ-36, Q2, Q3, P1, P2, P3)', () => {
    it('issues part of a ให้จ่าย Requested Item from its planned Stock Material: its id and Issue Number, จ่ายบางส่วน with จ่ายแล้ว and ค้างจ่าย, one history line, and one จ่ายวัสดุ Stock Movement taking the stock out', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10', { extra: { minimum_stock: '9' } });
      const { id, itemId } = await allowedFor(requestable, '5', [[stockMaterial, '5']]);
      const decision = (await requestOf(id, officer)).requested_items[0].decision;
      const before = await stockOf(stockMaterial);
      expect(before.material).toMatchObject({ current_stock: '10', low_stock: false });

      const res = await issue(id, [[itemId, stockMaterial, '2']], { version: 2 });

      expect(res.statusCode).toBe(201);
      expect(res.json()).toEqual({ material_issue_id: expect.stringMatching(/^[0-9a-f-]{36}$/), issue_number: expect.stringMatching(/^\d+$/) });
      const { material_issue_id: issueId, issue_number: issueNumber } = res.json();
      const page = await requestOf(id, officer);
      expect(page).toMatchObject({ version: 3, state: 'PARTLY_ISSUED', can_issue: true });
      expect(page.requested_items[0]).toMatchObject({ state: 'PARTLY_ISSUED', issued_quantity: '2', remaining_to_issue: '3', decision, can_revise: true, can_cancel: false });
      expect(page.history.at(-1)).toEqual({
        version: 3,
        kind: 'MATERIAL_ISSUED',
        requested_item_ids: [itemId],
        issue_number: issueNumber,
        // F013-T1 (#333 R9): a Material Return's Return Number, null for every other kind.
        return_number: null,
        // F013-T5 (#337 R6): a Replacement's Replacement Number, null for every other kind.
        replacement_number: null,
        note: null,
        recorded_by: officer.id,
        recorded_by_username: 'officer_issue',
        recorded_at: expect.any(String),
      });
      expect(page.history.slice(0, -1).every(({ issue_number }: any) => issue_number === null)).toBe(true);
      // Current Stock falls by the Base Quantity, and the Low Stock badge follows it (MSL-03, MSL-12).
      const after = await stockOf(stockMaterial);
      expect(after.material).toMatchObject({ current_stock: '8', low_stock: true });
      expect(after.movements).toHaveLength(2);
      expect(after.movements.at(-1)).toEqual({
        id: expect.any(String),
        kind: 'MATERIAL_ISSUE',
        effective_date: today(),
        source: { kind: 'MATERIAL_ISSUE', id: null, number: issueNumber },
        original_quantity: '2',
        original_unit: { unit_id: ream, name: 'รีม' },
        base_unit: { unit_id: ream, name: 'รีม' },
        conversion_factor: '1',
        base_quantity: '-2',
        balance: '8',
        negative_running_balance: false,
        recorded_by: officer.id,
        recorded_by_username: 'officer_issue',
        recorded_at: expect.any(String),
      });
      // The Issue Line keeps the Decision current when it was issued and counts in the Request Unit (MRQ-36, ADR 0005).
      const lines = await api.pool.query(
        `SELECT l.material_issue_id, l.position, l.requested_item_id, l.stock_material_id, d.number AS decision_number, trim_scale(l.quantity)::text AS quantity, l.unit_id,
                trim_scale(l.request_unit_quantity)::text AS request_unit_quantity, trim_scale(l.request_unit_conversion_factor)::text AS request_unit_conversion_factor
         FROM material_issue_lines l JOIN requested_item_decisions d ON d.id = l.decision_id WHERE l.requested_item_id = $1`,
        [itemId]
      );
      expect(lines.rows).toEqual([
        { material_issue_id: issueId, position: 0, requested_item_id: itemId, stock_material_id: stockMaterial, decision_number: 1, quantity: '2', unit_id: ream, request_unit_quantity: '2', request_unit_conversion_factor: '1' },
      ]);
    });

    it('issues one Requested Item from its two planned Stock Materials, one counting the Request Unit as 500 แผ่น, each with its own Stock Movement and Conversion Snapshot', async () => {
      const requestable = await requestableIn(ream);
      const inReams = await stocked(requestable, '10');
      const inSheetsMaterial = await stocked(requestable, '5000', { units: inSheets() });
      const { id, itemId } = await allowedFor(requestable, '5', [
        [inReams, '2'],
        [inSheetsMaterial, '3'],
      ]);

      await issued(id, [
        [itemId, inReams, '2'],
        [itemId, inSheetsMaterial, '1'],
      ]);

      expect((await requestOf(id, officer)).requested_items[0]).toMatchObject({ state: 'PARTLY_ISSUED', issued_quantity: '3', remaining_to_issue: '2' });
      expect((await stockOf(inReams)).movements.at(-1)).toMatchObject({ kind: 'MATERIAL_ISSUE', original_quantity: '2', base_quantity: '-2', conversion_factor: '1', balance: '8' });
      const sheets = await stockOf(inSheetsMaterial);
      expect(sheets.material.current_stock).toBe('4500');
      expect(sheets.movements.at(-1)).toMatchObject({
        kind: 'MATERIAL_ISSUE',
        original_quantity: '1',
        original_unit: { unit_id: ream, name: 'รีม' },
        base_unit: { unit_id: sheet, name: 'แผ่น' },
        conversion_factor: '500',
        base_quantity: '-500',
        balance: '4500',
      });
    });

    it('issues over several Requested Items at once, its history naming them in the order they first appear in its lines (P10; #305 R7)', async () => {
      const paper = await requestableIn(ream);
      const ink = await requestableIn(ream);
      const paperStock = await stocked(paper, '10');
      const otherPaperStock = await stocked(paper, '10');
      const inkStock = await stocked(ink, '10');
      const { material_request_id: id } = await created([item(paper, '4'), item(ink, '2')]);
      const [paperItem, inkItem] = (await requestOf(id)).requested_items.map(({ id: itemId }: any) => itemId);
      expect((await allow(id, paperItem, [[paperStock, '4']])).statusCode).toBe(200);
      expect((await allow(id, inkItem, [[inkStock, '2']])).statusCode).toBe(200);

      const { issue_number: issueNumber } = await issued(id, [
        [inkItem, inkStock, '2'],
        [paperItem, paperStock, '1'],
        [paperItem, otherPaperStock, '1'],
      ]);

      const page = await requestOf(id, officer);
      expect(page.state).toBe('PARTLY_ISSUED');
      expect(page.requested_items.map(({ state, issued_quantity, remaining_to_issue }: any) => ({ state, issued_quantity, remaining_to_issue }))).toEqual([
        { state: 'PARTLY_ISSUED', issued_quantity: '2', remaining_to_issue: '2' },
        { state: 'ISSUE_COMPLETE', issued_quantity: '2', remaining_to_issue: '0' },
      ]);
      expect(page.history.at(-1)).toMatchObject({ kind: 'MATERIAL_ISSUED', requested_item_ids: [inkItem, paperItem], issue_number: issueNumber });
    });

    it('accepts a second Material Issue of the same Requested Item until nothing remains, numbering each from its own sequence, and then is จ่ายเสร็จแล้ว (MRQ-18, Q15, Q16)', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id, itemId } = await allowedFor(requestable, '5', [[stockMaterial, '5']]);

      const first = await issued(id, [[itemId, stockMaterial, '2']]);
      const second = await issued(id, [[itemId, stockMaterial, '3']]);

      expect(Number(second.issue_number)).toBe(Number(first.issue_number) + 1);
      const page = await requestOf(id, officer);
      expect(page).toMatchObject({ version: 4, state: 'ISSUE_COMPLETE', can_issue: false });
      expect(page.requested_items[0]).toMatchObject({ state: 'ISSUE_COMPLETE', issued_quantity: '5', remaining_to_issue: '0', can_revise: true, can_cancel: false });
      expect(page.history.slice(-2).map(({ kind, issue_number }: any) => [kind, issue_number])).toEqual([
        ['MATERIAL_ISSUED', first.issue_number],
        ['MATERIAL_ISSUED', second.issue_number],
      ]);
      expect((await stockOf(stockMaterial)).material.current_stock).toBe('5');
    });

    it('accepts a current Compatible Stock Material the Decision did not plan, an Inactive one with stock, and a Requestable Material that has gone Inactive (Q7, Q12)', async () => {
      const requestable = await requestableIn(ream);
      const planned = await stocked(requestable, '10');
      const unplanned = await stocked(requestable, '10');
      const inactive = await stocked(requestable, '10');
      const { id, itemId } = await allowedFor(requestable, '5', [[planned, '5']]);
      expect((await materials.inactivate(inactive, { expected_version: (await materials.materialOf(inactive)).version })).statusCode).toBe(200);
      expect((await requestables.inactivate(requestable)).statusCode).toBe(200);

      await issued(id, [
        [itemId, unplanned, '1'],
        [itemId, inactive, '2'],
      ]);

      expect((await requestOf(id, officer)).requested_items[0]).toMatchObject({ state: 'PARTLY_ISSUED', issued_quantity: '3', remaining_to_issue: '2' });
      expect((await stockOf(unplanned)).material.current_stock).toBe('9');
      expect((await stockOf(inactive)).material.current_stock).toBe('8');
    });

    it('lets a Supply Officer issue for their own Material Request (Q5)', async () => {
      const both = await api.actor('both_issue', 'REQUESTER');
      await api.pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'SUPPLY_OFFICER')", [both.id]);
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { material_request_id: id } = await created([item(requestable, '2')], {}, both);
      const itemId = (await requestOf(id, both)).requested_items[0].id;
      expect((await allow(id, itemId, [[stockMaterial, '2']], { actor: both })).statusCode).toBe(200);

      await issued(id, [[itemId, stockMaterial, '2']], { actor: both });

      const page = await requestOf(id, both);
      expect(page).toMatchObject({ state: 'ISSUE_COMPLETE', can_issue: false });
      expect(page.history.at(-1)).toMatchObject({ kind: 'MATERIAL_ISSUED', recorded_by: both.id });
    });

    it('keeps ผู้รับวัสดุ and the note trimmed, and stores an empty one as absent (Q6, P11)', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id, itemId } = await allowedFor(requestable, '5', [[stockMaterial, '5']]);

      const named = await issued(id, [[itemId, stockMaterial, '1']], { extra: { recipient_name: '  นางสาวสมใจ รับแทน  ', note: ' ใช้ในห้องประชุม ' } });
      const blank = await issued(id, [[itemId, stockMaterial, '1']], { extra: { recipient_name: '   ', note: '' } });
      const absent = await issued(id, [[itemId, stockMaterial, '1']], { extra: { recipient_name: null } });

      const stored = await api.pool.query('SELECT id, issue_date::text, recipient_name, note, recorded_by FROM material_issues WHERE material_request_id = $1 ORDER BY issue_number', [id]);
      expect(stored.rows).toEqual([
        { id: named.material_issue_id, issue_date: today(), recipient_name: 'นางสาวสมใจ รับแทน', note: 'ใช้ในห้องประชุม', recorded_by: officer.id },
        { id: blank.material_issue_id, issue_date: today(), recipient_name: null, note: null, recorded_by: officer.id },
        { id: absent.material_issue_id, issue_date: today(), recipient_name: null, note: null, recorded_by: officer.id },
      ]);
    });
  });

  describe('Rules when it is saved (NOT_ISSUABLE, MRQ-09, MRQ-22, MRQ-25, MRQ-34, MC-14, Q4, Q7–Q9, Q12, P6; #305 SQ1, SQ2)', () => {
    it('refuses a Material Issue with no line', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id } = await allowedFor(requestable, '5', [[stockMaterial, '5']]);
      const before = await snapshotOf(id, [stockMaterial]);

      await expectNotIssuable(await issue(id, []), id, [stockMaterial], before, [{ field: 'lines', message: 'lines must hold at least one line', code: 'NO_LINE' }]);
    });

    it('refuses a Requested Item of another Material Request, and one with no Remaining-to-Issue: Pending, ไม่ให้จ่าย, Cancelled and จ่ายเสร็จแล้ว', async () => {
      const kinds = await Promise.all([0, 1, 2, 3].map(() => requestableIn(ream)));
      const stock = await Promise.all(kinds.map((requestable) => stocked(requestable, '10')));
      const { material_request_id: id } = await created(kinds.map((requestable) => item(requestable, '2')));
      const [pending, denied, cancelled, complete] = (await requestOf(id)).requested_items.map(({ id: itemId }: any) => itemId);
      expect((await decide(id, denied)).statusCode).toBe(200);
      expect((await cancelItem(id, cancelled)).statusCode).toBe(200);
      expect((await allow(id, complete, [[stock[3], '2']])).statusCode).toBe(200);
      await issued(id, [[complete, stock[3], '2']]);
      const other = await allowedFor(kinds[0], '2', [[stock[0], '2']]);
      const before = await snapshotOf(id, stock);

      await expectNotIssuable(
        await issue(id, [
          [other.itemId, stock[0], '1'],
          [pending, stock[0], '1'],
          [denied, stock[1], '1'],
          [cancelled, stock[2], '1'],
          [complete, stock[3], '1'],
        ]),
        id,
        stock,
        before,
        [
          { field: 'lines[0].requested_item_id', message: 'lines[0].requested_item_id is not a Requested Item of this Material Request', code: 'UNKNOWN_REQUESTED_ITEM' },
          ...['PENDING', 'DENIED', 'CANCELLED', 'ISSUE_COMPLETE'].map((state, index) => ({
            field: `lines[${index + 1}].requested_item_id`,
            message: `lines[${index + 1}].requested_item_id is ${state}, with no Remaining-to-Issue`,
            code: 'NO_REMAINING_TO_ISSUE',
            requested_item_state: state,
          })),
        ]
      );
    });

    it('refuses a Stock Material never compatible, a planned one whose Compatible Stock Material was ended, one with no Stock Movement, and the pair named twice', async () => {
      const requestable = await requestableIn(ream);
      const planned = await stocked(requestable, '10');
      const ended = await stocked(requestable, '10');
      const empty = await stocked(requestable, null);
      const elsewhere = await stocked(await requestableIn(ream), '10');
      const { id, itemId } = await allowedFor(requestable, '5', [
        [planned, '3'],
        [ended, '2'],
      ]);
      expect((await end(requestable, ended)).statusCode).toBe(200);
      const emptyName = (await materials.materialOf(empty)).name;
      const before = await snapshotOf(id, [planned, ended, empty, elsewhere]);

      await expectNotIssuable(
        await issue(id, [
          [itemId, elsewhere, '1'],
          [itemId, planned, '1'],
          [itemId, ended, '1'],
          [itemId, empty, '1'],
          [itemId.toUpperCase(), planned.toUpperCase(), '1'],
        ]),
        id,
        [planned, ended, empty, elsewhere],
        before,
        [
          { field: 'lines[0].stock_material_id', message: 'lines[0].stock_material_id is not a Compatible Stock Material of the Requestable Material', code: 'NOT_COMPATIBLE_STOCK_MATERIAL' },
          { field: 'lines[2].stock_material_id', message: 'lines[2].stock_material_id is not a Compatible Stock Material of the Requestable Material', code: 'NOT_COMPATIBLE_STOCK_MATERIAL' },
          { field: 'lines[3].stock_material_id', message: `lines[3].stock_material_id names ${emptyName}, which has no Stock Movement`, code: 'NO_STOCK_MOVEMENT' },
          {
            field: 'lines[4].stock_material_id',
            message: 'lines[4].stock_material_id names the Requested Item and Stock Material of lines[1] again',
            code: 'REPEATED_REQUESTED_ITEM_AND_STOCK_MATERIAL',
            repeated_line: 1,
          },
        ]
      );
    });

    it('refuses a Stock Material that no longer counts the Request Unit as an active Unit', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '5000', { units: inSheets() });
      const name = (await materials.materialOf(stockMaterial)).name;
      const { id, itemId } = await allowedFor(requestable, '5', [[stockMaterial, '5']]);
      // The Units write refuses this while the Stock Material is a current Compatible Stock Material, so the test makes
      // it as the decide's tests do (F011-T2).
      const page = await materials.materialOf(stockMaterial);
      const refused = await materials.replaceUnits(stockMaterial, materials.inOrder(materials.unitsAsRead(page), [ream, false]));
      expect(refused.statusCode).toBe(400);
      await api.pool.query('UPDATE stock_material_units SET is_active = false WHERE stock_material_id = $1 AND unit_id = $2', [stockMaterial, ream]);
      const before = await snapshotOf(id, [stockMaterial]);

      await expectNotIssuable(await issue(id, [[itemId, stockMaterial, '1']]), id, [stockMaterial], before, [
        {
          field: 'lines[0].stock_material_id',
          message: `lines[0].stock_material_id names ${name}, which does not count the Request Unit as an active Unit`,
          code: 'REQUEST_UNIT_NOT_ACTIVE',
          request_unit: { unit_id: ream, name: 'รีม' },
        },
      ]);
    });

    it('refuses a quantity that is not a decimal, not above 0, or has more than four decimal places, never rounding it', async () => {
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const stock: string[] = [];
      for (let n = 0; n < 5; n++) {
        stock.push(await stocked(requestable, '10'));
      }
      const { id, itemId } = await allowedFor(requestable, '5', [[stock[0], '5']]);
      const before = await snapshotOf(id, stock);

      await expectNotIssuable(
        await issue(id, [
          [itemId, stock[0], 'หนึ่ง'],
          [itemId, stock[1], '0'],
          [itemId, stock[2], '-1'],
          [itemId, stock[3], '0.00001'],
          [itemId, stock[4], '1.0000'],
        ]),
        id,
        stock,
        before,
        [
          { field: 'lines[0].quantity', message: 'lines[0].quantity must be a decimal number', code: 'NOT_A_DECIMAL' },
          { field: 'lines[1].quantity', message: 'lines[1].quantity must be greater than 0', code: 'NOT_GREATER_THAN_ZERO' },
          { field: 'lines[2].quantity', message: 'lines[2].quantity must be greater than 0', code: 'NOT_GREATER_THAN_ZERO' },
          { field: 'lines[3].quantity', message: 'lines[3].quantity must have at most four decimal places', code: 'TOO_MANY_DECIMAL_PLACES' },
        ]
      );
    });

    it('refuses a fraction where the Requestable Material counts in whole numbers, and where the Stock Material counts the Request Unit in whole numbers (MC-07)', async () => {
      const wholeRequestable = await requestableIn(ream);
      const wholeStock = await stocked(wholeRequestable, '5000', { units: inSheets({ wholeNumberOnly: false }) });
      const whole = await allowedFor(wholeRequestable, '5', [[wholeStock, '5']]);
      const before = await snapshotOf(whole.id, [wholeStock]);
      await expectNotIssuable(await issue(whole.id, [[whole.itemId, wholeStock, '1.5']]), whole.id, [wholeStock], before, [
        {
          field: 'lines[0].quantity',
          message: 'lines[0].quantity must be a whole number, as its Requestable Material counts in whole numbers',
          code: 'FRACTION_OF_WHOLE_NUMBER_REQUESTABLE_MATERIAL',
          request_unit: { unit_id: ream, name: 'รีม' },
        },
      ]);

      const fractionRequestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const wholeUnitStock = await stocked(fractionRequestable, '5000', { units: inSheets({ wholeNumberOnly: true }) });
      const fraction = await allowedFor(fractionRequestable, '5', [[wholeUnitStock, '5']]);
      const beforeFraction = await snapshotOf(fraction.id, [wholeUnitStock]);
      await expectNotIssuable(await issue(fraction.id, [[fraction.itemId, wholeUnitStock, '1.5']]), fraction.id, [wholeUnitStock], beforeFraction, [
        { field: 'lines[0].quantity', message: 'lines[0].quantity must be a whole number in its Unit', code: 'FRACTION_IN_WHOLE_NUMBER_UNIT' },
      ]);
      // The same fraction where neither counts in whole numbers.
      const free = await stocked(fractionRequestable, '5000', { units: inSheets({ wholeNumberOnly: false }) });
      await issued(fraction.id, [[fraction.itemId, free, '1.5']]);
      expect((await stockOf(free)).material.current_stock).toBe('4250');
    });

    it('refuses a quantity whose Base Quantity is not exact, and one whose Base Quantity is not whole where the Base Unit counts in whole numbers (MC-09; #305 SQ2)', async () => {
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const halfSheets = await stocked(requestable, '10', { units: inSheets({ factor: '0.5', wholeNumberOnly: false, baseWholeNumberOnly: false }) });
      const wholeSheets = await stocked(requestable, '5000', { units: inSheets({ wholeNumberOnly: false, baseWholeNumberOnly: true }) });
      const { id, itemId } = await allowedFor(requestable, '5', [[halfSheets, '5']]);
      const before = await snapshotOf(id, [halfSheets, wholeSheets]);

      await expectNotIssuable(
        await issue(id, [
          [itemId, halfSheets, '0.0001'],
          [itemId, wholeSheets, '0.0001'],
        ]),
        id,
        [halfSheets, wholeSheets],
        before,
        [
          { field: 'lines[0].quantity', message: 'lines[0].quantity gives a Base Quantity with more than four decimal places', code: 'BASE_QUANTITY_TOO_MANY_DECIMAL_PLACES' },
          { field: 'lines[1].quantity', message: 'lines[1].quantity gives a Base Quantity that is not whole, as its Base Unit counts in whole numbers', code: 'BASE_QUANTITY_NOT_WHOLE' },
        ]
      );
    });

    it('caps the Issued Quantity at the Allowed Quantity, in one Material Issue and across two, carrying the Remaining-to-Issue on each line of the Requested Item (MRQ-09, Q8)', async () => {
      const requestable = await requestableIn(ream);
      const first = await stocked(requestable, '10');
      const second = await stocked(requestable, '10');
      const { id, itemId } = await allowedFor(requestable, '5', [
        [first, '3'],
        [second, '2'],
      ]);
      const over = (position: number, remaining: string) => ({
        field: `lines[${position}].quantity`,
        message: `lines[${position}].quantity takes its Requested Item beyond its Remaining-to-Issue of ${remaining} รีม`,
        code: 'ABOVE_REMAINING_TO_ISSUE',
        remaining_to_issue: remaining,
        request_unit: { unit_id: ream, name: 'รีม' },
      });
      let before = await snapshotOf(id, [first, second]);
      await expectNotIssuable(await issue(id, [[itemId, first, '6']]), id, [first, second], before, [over(0, '5')]);
      await expectNotIssuable(
        await issue(id, [
          [itemId, first, '3'],
          [itemId, second, '3'],
        ]),
        id,
        [first, second],
        before,
        [over(0, '5'), over(1, '5')]
      );

      await issued(id, [[itemId, first, '3']]);
      before = await snapshotOf(id, [first, second]);
      await expectNotIssuable(await issue(id, [[itemId, second, '3']]), id, [first, second], before, [over(0, '2')]);
      // Exactly the Remaining-to-Issue is accepted.
      await issued(id, [[itemId, second, '2']]);
      expect((await requestOf(id, officer)).requested_items[0]).toMatchObject({ state: 'ISSUE_COMPLETE', issued_quantity: '5', remaining_to_issue: '0' });
    });

    it('caps the Base Quantities of a Stock Material\'s lines together, across Requested Items, at its Current Stock, carrying it and the shortfall in the Base Unit on each short line; exactly equal is accepted (MSL-12, Q8)', async () => {
      const paper = await requestableIn(ream);
      const ink = await requestableIn(ream);
      const shared = await stocked(paper, '5');
      expect((await add(ink, shared)).statusCode).toBe(200);
      const sheets = await stocked(paper, '600', { units: inSheets() });
      const plenty = await stocked(ink, '10');
      const { material_request_id: id } = await created([item(paper, '5'), item(ink, '5')]);
      const [paperItem, inkItem] = (await requestOf(id)).requested_items.map(({ id: itemId }: any) => itemId);
      expect((await allow(id, paperItem, [[shared, '3'], [sheets, '2']])).statusCode).toBe(200);
      expect((await allow(id, inkItem, [[shared, '3'], [plenty, '2']])).statusCode).toBe(200);
      const short = (position: number, currentStock: string, shortfall: string, unit: [string, string]) => ({
        field: `lines[${position}].quantity`,
        message: `lines[${position}].quantity takes more than the Current Stock of ${currentStock} ${unit[1]}, short by ${shortfall} ${unit[1]}`,
        code: 'ABOVE_CURRENT_STOCK',
        current_stock: currentStock,
        shortfall,
        base_unit: { unit_id: unit[0], name: unit[1] },
      });
      const before = await snapshotOf(id, [shared, sheets, plenty]);

      // One line above it, in แผ่น, and two lines of one Stock Material together above it; the line of ink that passes
      // is not written either.
      await expectNotIssuable(
        await issue(id, [
          [paperItem, sheets, '2'],
          [paperItem, shared, '3'],
          [inkItem, plenty, '2'],
          [inkItem, shared, '3'],
        ]),
        id,
        [shared, sheets, plenty],
        before,
        [short(0, '600', '400', [sheet, 'แผ่น']), short(1, '5', '1', [ream, 'รีม']), short(3, '5', '1', [ream, 'รีม'])]
      );

      await issued(id, [
        [paperItem, shared, '3'],
        [inkItem, shared, '2'],
      ]);
      expect((await stockOf(shared)).material.current_stock).toBe('0');
    });

    it('is refused above Current Stock with the Negative Running Balance acknowledgement too: no Material Issue is forced (MRQ-25)', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '3');
      const { id, itemId } = await allowedFor(requestable, '5', [[stockMaterial, '5']]);
      const before = await snapshotOf(id, [stockMaterial]);

      await expectNotIssuable(await issue(id, [[itemId, stockMaterial, '4']], { extra: { acknowledge_negative_running_balance: true } }), id, [stockMaterial], before, [
        {
          field: 'lines[0].quantity',
          message: 'lines[0].quantity takes more than the Current Stock of 3 รีม, short by 1 รีม',
          code: 'ABOVE_CURRENT_STOCK',
          current_stock: '3',
          shortfall: '1',
          base_unit: { unit_id: ream, name: 'รีม' },
        },
      ]);
    });

    // The Decision's own reads, whose plan then warns, are in material-request-decision-catalog-change.test.ts.
    it('keeps the Issue Line as it was once its Compatible Stock Material is ended (MRQ-30)', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id, itemId } = await allowedFor(requestable, '5', [[stockMaterial, '5']]);
      const { material_issue_id: issueId } = await issued(id, [[itemId, stockMaterial, '2']]);
      const recorded = async () => ({ issue: await materialIssueOf(issueId), onRequest: (await requestOf(id, officer)).material_issues, stock: await stockOf(stockMaterial) });
      const before = await recorded();
      const line = expect.objectContaining({ stock_material_id: stockMaterial, quantity: '2' });
      expect(before.issue.lines).toEqual([line]);
      expect(before.onRequest).toEqual([expect.objectContaining({ lines: [line] })]);

      expect((await end(requestable, stockMaterial)).statusCode).toBe(200);

      expect(await recorded()).toEqual(before);
    });

    it('keeps the Issue Date not after today, not before the day the Material Request was made, and after the As-of Date of the Opening Balance in effect, each at its edge (Q4, MSL-04)', async () => {
      const requestable = await requestableIn(ream);
      const received = await stocked(requestable, '10');
      const opened = await stocked(requestable, null);
      const openedName = (await materials.materialOf(opened)).name;
      const openingBalance = await openingBalances.confirmed([openingBalances.line(opened, ream, '10')], { as_of_date: requestDay() });
      const { id, itemId } = await allowedFor(requestable, '5', [[received, '5']]);
      let before = await snapshotOf(id, [received, opened]);

      await expectNotIssuable(await issue(id, [[itemId, received, '1']], { issueDate: dayAfter(today()) }), id, [received, opened], before, [
        { field: 'issue_date', message: `issue_date must not be after today (${today()}, Asia/Bangkok)`, code: 'AFTER_TODAY', today: today() },
      ]);
      await expectNotIssuable(await issue(id, [[itemId, received, '1']], { issueDate: dayBefore(requestDay()) }), id, [received, opened], before, [
        {
          field: 'issue_date',
          message: `issue_date must not be before the day the Material Request was made (${requestDay()}, Asia/Bangkok)`,
          code: 'BEFORE_REQUEST_DATE',
          request_date: requestDay(),
        },
      ]);
      await expectNotIssuable(await issue(id, [[itemId, opened, '1']], { issueDate: requestDay() }), id, [received, opened], before, [
        {
          field: 'lines[0].stock_material_id',
          message: `lines[0].stock_material_id names ${openedName}, whose Opening Balance ${openingBalance.number} is as of ${requestDay()}: issue_date must be after it`,
          code: 'DATE_NOT_AFTER_OPENING_BALANCE',
          date_field: 'issue_date',
          stock_material: { id: opened, name: openedName },
          in_effect_opening_balance: { opening_balance_id: openingBalance.id, opening_balance_number: openingBalance.number, as_of_date: requestDay() },
        },
      ]);

      await issued(id, [[itemId, received, '1']], { issueDate: today() });
      await issued(id, [[itemId, received, '1']], { issueDate: requestDay() });
      await issued(id, [[itemId, opened, '1']], { issueDate: dayAfter(requestDay()) });
      before = await snapshotOf(id, [received, opened]);
      expect(before.stock[1].movements.at(-1)).toMatchObject({ kind: 'MATERIAL_ISSUE', effective_date: dayAfter(requestDay()), base_quantity: '-1', balance: '9' });
    });

    it('names every problem at once: the Issue Date, each line at its first problem, and the totals of the lines that passed', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const empty = await stocked(requestable, null);
      const emptyName = (await materials.materialOf(empty)).name;
      const { id, itemId } = await allowedFor(requestable, '5', [[stockMaterial, '5']]);
      const before = await snapshotOf(id, [stockMaterial, empty]);

      await expectNotIssuable(
        await issue(
          id,
          [
            [itemId, empty, '0'],
            [itemId, stockMaterial, '6'],
          ],
          { issueDate: dayAfter(today()) }
        ),
        id,
        [stockMaterial, empty],
        before,
        [
          { field: 'issue_date', message: `issue_date must not be after today (${today()}, Asia/Bangkok)`, code: 'AFTER_TODAY', today: today() },
          { field: 'lines[0].stock_material_id', message: `lines[0].stock_material_id names ${emptyName}, which has no Stock Movement`, code: 'NO_STOCK_MOVEMENT' },
          {
            field: 'lines[1].quantity',
            message: 'lines[1].quantity takes its Requested Item beyond its Remaining-to-Issue of 5 รีม',
            code: 'ABOVE_REMAINING_TO_ISSUE',
            remaining_to_issue: '5',
            request_unit: { unit_id: ream, name: 'รีม' },
          },
        ]
      );
    });

    it('refuses a request of the wrong shape with 400 before reading the Material Request: a Unit that is not a string (#307 R1), an id that is not a UUID, more than 200 lines, ผู้รับวัสดุ or the note too long or with a control character, an Issue Date that is not a date', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id, itemId } = await allowedFor(requestable, '5', [[stockMaterial, '5']]);
      const before = await snapshotOf(id, [stockMaterial]);
      const line = { requested_item_id: itemId, stock_material_id: stockMaterial, quantity: '1' };
      const invalid = async (res: Answer, message: string | RegExp) => {
        expect(res.statusCode).toBe(400);
        expect(res.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: typeof message === 'string' ? message : expect.stringMatching(message) });
        expect(await snapshotOf(id, [stockMaterial])).toEqual(before);
      };
      // One the issue form can cause carries its one problem, with `reason`, why in a code and its figures (#369).
      const invalidField = async (res: Answer, field: string, message: string, reason: Record<string, unknown>) => {
        await invalid(res, `${field} ${message}`);
        expect(res.json().problems).toEqual([{ field, message: `${field} ${message}`, ...reason }]);
      };
      const post = (body: Record<string, unknown>) =>
        api.post(officer, `/material-requests/${id}/material-issues`, { expected_version: 2, issue_date: today(), lines: [line], ...body }, { 'x-retry-token': crypto.randomUUID() });

      await invalid(await post({ lines: [{ ...line, unit_id: 1 }] }), /^Invalid request payload: lines\.0\.unit_id/);
      await invalid(await post({ lines: [{ ...line, quantity: 1 }] }), /^Invalid request payload: lines\.0\.quantity/);
      await invalid(await post({ lines: Array.from({ length: 201 }, () => ({ ...line, requested_item_id: crypto.randomUUID() })) }), /^Invalid request payload: lines/);
      await invalid(await post({ expected_version: undefined }), /^Invalid request payload: expected_version/);
      await invalid(await post({ lines: [{ ...line, requested_item_id: 'กระดาษ' }] }), 'lines[0].requested_item_id must be a valid UUID');
      await invalid(await post({ lines: [line, { ...line, stock_material_id: '1' }] }), 'lines[1].stock_material_id must be a valid UUID');
      await invalid(await post({ lines: [line, { ...line, unit_id: 'รีม' }] }), 'lines[1].unit_id must be a valid UUID');
      await invalidField(await post({ issue_date: '2026-02-30' }), 'issue_date', 'must be a date (YYYY-MM-DD)', { code: 'NOT_A_DATE' });
      await invalidField(await post({ issue_date: `${today()}T00:00:00Z` }), 'issue_date', 'must be a date (YYYY-MM-DD)', { code: 'NOT_A_DATE' });
      await invalidField(await post({ recipient_name: 'ก'.repeat(201) }), 'recipient_name', 'must be at most 200 characters', { code: 'TOO_LONG', max_length: 200 });
      await invalidField(await post({ recipient_name: 'สมใจ\nรับแทน' }), 'recipient_name', 'must not contain control characters', { code: 'CONTROL_CHARACTERS' });
      await invalidField(await post({ note: 'ก'.repeat(2001) }), 'note', 'must be at most 2000 characters', { code: 'TOO_LONG', max_length: 2000 });
      await invalidField(await post({ note: 'ใช้\u0007ใน' }), 'note', 'must not contain control characters', { code: 'CONTROL_CHARACTERS' });
      // Two hundred lines pass the shape, and the rules read under the lock name each.
      const twoHundred = await post({ lines: Array.from({ length: 200 }, () => ({ ...line, requested_item_id: crypto.randomUUID() })) });
      expect(twoHundred.statusCode).toBe(409);
      expect(twoHundred.json()).toMatchObject({ code: 'NOT_ISSUABLE', message: expect.stringMatching(/^The Material Issue cannot be saved: lines\[0\]/) });
      expect(twoHundred.json().problems).toHaveLength(200);
      // No Material Request, or not a UUID.
      const missing = await api.post(officer, `/material-requests/${crypto.randomUUID()}/material-issues`, { expected_version: 1, issue_date: today(), lines: [line] }, { 'x-retry-token': crypto.randomUUID() });
      expect(missing.statusCode).toBe(404);
      expect(missing.json()).toMatchObject({ code: 'NOT_FOUND', message: 'Material Request not found' });
      const notUuid = await api.post(officer, '/material-requests/abc/material-issues', { expected_version: 1, issue_date: today(), lines: [line] }, { 'x-retry-token': crypto.randomUUID() });
      expect(notUuid.statusCode).toBe(400);
      expect(notUuid.json()).toMatchObject({ code: 'INVALID_ID', message: 'Material Request ID must be a valid UUID string' });
    });
  });

  describe('Issued Quantity, Remaining-to-Issue and the states (MRQ-18, MRQ-35, Q15, Q16, Q23, P4, P8)', () => {
    // The states of the Material Requests `ids` that `path` lists with `query`, by id.
    const statesIn = async (path: string, query: string, ids: string[], actor: Actor) => {
      const res = await api.get(actor, `${path}?limit=100&${query}`);
      expect(res.statusCode).toBe(200);
      return Object.fromEntries(res.json().items.filter(({ id }: any) => ids.includes(id)).map(({ id, state }: any) => [id, state]));
    };

    it('derives each Material Request\'s state from its Requested Items, first match wins, and both lists filter by partly_issued and issue_complete', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '100');
      const kinds = [requestable, ...(await offering(stockMaterial, 1))];
      const allowAll = async (id: string, quantities: (string | null)[]) => {
        const itemIds = (await requestOf(id)).requested_items.map(({ id: itemId }: any) => itemId);
        for (const [index, quantity] of quantities.entries()) {
          if (quantity !== null) {
            expect((await allow(id, itemIds[index], [[stockMaterial, quantity]])).statusCode).toBe(200);
          }
        }
        return itemIds as string[];
      };
      const requestWith = async (count: number) => (await created(kinds.slice(0, count).map((kind) => item(kind, '2')))).material_request_id;

      // จ่ายบางส่วน: something issued and Remaining-to-Issue left.
      const partly = await requestWith(1);
      const [partlyItem] = await allowAll(partly, ['2']);
      await issued(partly, [[partlyItem, stockMaterial, '1']]);
      // จ่ายเสร็จแล้ว: everything issued.
      const complete = await requestWith(1);
      const [completeItem] = await allowAll(complete, ['2']);
      await issued(complete, [[completeItem, stockMaterial, '2']]);
      // จ่ายเสร็จแล้ว beside ไม่ให้จ่าย, and beside Cancelled.
      const withDenied = await requestWith(2);
      const [deniedDone, denied] = await allowAll(withDenied, ['2', null]);
      expect((await decide(withDenied, denied)).statusCode).toBe(200);
      await issued(withDenied, [[deniedDone, stockMaterial, '2']]);
      const withCancelled = await requestWith(2);
      const [cancelledDone, cancelled] = await allowAll(withCancelled, ['2', null]);
      expect((await cancelItem(withCancelled, cancelled)).statusCode).toBe(200);
      await issued(withCancelled, [[cancelledDone, stockMaterial, '2']]);
      // จ่ายบางส่วน once a Material Issue exists, though the Requested Item left is ให้จ่าย with nothing issued.
      const withAllowed = await requestWith(2);
      const [allowedDone] = await allowAll(withAllowed, ['2', '2']);
      await issued(withAllowed, [[allowedDone, stockMaterial, '2']]);
      // Pending while any is Pending, whatever was issued.
      const withPending = await requestWith(2);
      const [pendingDone] = await allowAll(withPending, ['2', null]);
      await issued(withPending, [[pendingDone, stockMaterial, '1']]);
      // พิจารณาแล้ว while nothing is issued.
      const decided = await requestWith(1);
      await allowAll(decided, ['2']);
      const ids = [partly, complete, withDenied, withCancelled, withAllowed, withPending, decided];
      const expected = {
        [partly]: 'PARTLY_ISSUED',
        [complete]: 'ISSUE_COMPLETE',
        [withDenied]: 'ISSUE_COMPLETE',
        [withCancelled]: 'ISSUE_COMPLETE',
        [withAllowed]: 'PARTLY_ISSUED',
        [withPending]: 'PENDING',
        [decided]: 'DECIDED',
      };

      for (const id of ids) {
        expect((await requestOf(id)).state).toBe(expected[id]);
      }
      expect((await requestOf(withAllowed)).requested_items.map(({ state }: any) => state)).toEqual(['ISSUE_COMPLETE', 'ALLOWED']);
      expect((await requestOf(withPending)).requested_items.map(({ state }: any) => state)).toEqual(['PARTLY_ISSUED', 'PENDING']);
      for (const [path, actor] of [
        ['/material-requests', officer],
        ['/my-material-requests', requester],
      ] as const) {
        expect(await statesIn(path, '', ids, actor)).toEqual(expected);
        expect(await statesIn(path, 'state=partly_issued', ids, actor)).toEqual({ [partly]: 'PARTLY_ISSUED', [withAllowed]: 'PARTLY_ISSUED' });
        expect(await statesIn(path, 'state=issue_complete', ids, actor)).toEqual({ [complete]: 'ISSUE_COMPLETE', [withDenied]: 'ISSUE_COMPLETE', [withCancelled]: 'ISSUE_COMPLETE' });
        expect(await statesIn(path, 'state=decided', ids, actor)).toEqual({ [decided]: 'DECIDED' });
      }
    });

    it('gives จ่ายแล้ว "0" before anything is issued, and ค้างจ่าย only to a Requested Item that is ให้จ่าย or has something issued', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const others = await offering(stockMaterial, 3);
      const { material_request_id: id } = await created([item(requestable, '4'), ...others.map((kind) => item(kind, '2'))]);
      const [allowed, denied, cancelled] = (await requestOf(id)).requested_items.map(({ id: itemId }: any) => itemId);
      expect((await allow(id, allowed, [[stockMaterial, '4']])).statusCode).toBe(200);
      expect((await decide(id, denied)).statusCode).toBe(200);
      expect((await cancelItem(id, cancelled)).statusCode).toBe(200);

      const page = await requestOf(id);

      expect(page.requested_items.map(({ state, issued_quantity, remaining_to_issue }: any) => ({ state, issued_quantity, remaining_to_issue }))).toEqual([
        { state: 'ALLOWED', issued_quantity: '0', remaining_to_issue: '4' },
        { state: 'DENIED', issued_quantity: '0', remaining_to_issue: null },
        { state: 'CANCELLED', issued_quantity: '0', remaining_to_issue: null },
        { state: 'PENDING', issued_quantity: '0', remaining_to_issue: null },
      ]);
    });
  });

  // What #305 R14 left as it was until later tickets (Q34) is built: a revise of a Requested Item that is จ่ายบางส่วน
  // (F012-T4, material-request-decision-revision-after-issue.test.ts), its Cancel (F012-T5,
  // material-request-cancel-remainder.test.ts), and its Awaiting Issue and the counts (F012-T6,
  // material-issue-awaiting-issue.test.ts).

  describe('Reads (Q19, Q21, P7, P8; #305 R9, R11)', () => {
    it('gives the issue form each Requested Item with Remaining-to-Issue in the order asked, with each Stock Material its current Decision plans, even one ended, Inactive, with no stock or no longer counting the Request Unit', async () => {
      const paper = await requestableIn(ream);
      const ink = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const tag = crypto.randomUUID().slice(0, 6);
      const active = await stocked(paper, '10', { extra: { name: `A ${tag}` } });
      const opened = await stocked(paper, null, { units: inSheets(), extra: { name: `B ${tag}` } });
      const openingBalance = await openingBalances.confirmed([openingBalances.line(opened, sheet, '5000')]);
      const ended = await stocked(paper, '10', { extra: { name: `C ${tag}` } });
      const inactive = await stocked(paper, '10', { extra: { name: `D ${tag}` } });
      const empty = await stocked(paper, null, { extra: { name: `E ${tag}` } });
      const inkStock = await stocked(ink, '10', { extra: { name: `F ${tag}` } });
      const lost = await stocked(paper, '5000', { units: inSheets(), extra: { name: `G ${tag}` } });
      const [pendingKind, deniedKind] = await offering(active, 2);
      const { material_request_id: id, request_number: requestNumber } = await created([item(paper, '10'), item(ink, '4'), item(pendingKind, '1'), item(deniedKind, '1')]);
      const [paperItem, inkItem, pendingItem, deniedItem] = (await requestOf(id)).requested_items.map(({ id: itemId }: any) => itemId);
      expect(
        (
          await allow(id, paperItem, [
            [active, '2'],
            [opened, '2'],
            [ended, '2'],
            [inactive, '2'],
            [empty, '1'],
            [lost, '1'],
          ])
        ).statusCode
      ).toBe(200);
      expect((await allow(id, inkItem, [[inkStock, '4']])).statusCode).toBe(200);
      expect((await decide(id, deniedItem)).statusCode).toBe(200);
      await issued(id, [[inkItem, inkStock, '1.5']]);
      expect((await end(paper, ended)).statusCode).toBe(200);
      expect((await materials.inactivate(inactive, { expected_version: (await materials.materialOf(inactive)).version })).statusCode).toBe(200);
      // G loses รีม through a change no API makes (F011-T3, #272 SQ4), so it no longer counts the Request Unit.
      await api.pool.query('DELETE FROM stock_material_units WHERE stock_material_id = $1 AND unit_id = $2', [lost, ream]);
      const unitOf = async (stockMaterial: string) => {
        const unit = (await materials.materialOf(stockMaterial)).units.find(({ unit_id }: any) => unit_id === ream);
        return { conversion_factor: unit.conversion_factor, whole_number_only: unit.whole_number_only, is_active: unit.is_active };
      };
      // F012-T3 (#307 R9): each row's active Units, the Base Unit first.
      const inReams = [{ unit_id: ream, name: 'รีม', conversion_factor: '1', whole_number_only: false, is_base: true }];
      const sheetBase = { unit_id: sheet, name: 'แผ่น', conversion_factor: '1', whole_number_only: true, is_base: true };
      const planned = async (stockMaterial: string, plannedQuantity: string, figures: Record<string, unknown>) => ({
        stock_material_id: stockMaterial,
        name: (await materials.materialOf(stockMaterial)).name,
        planned_quantity: plannedQuantity,
        request_unit: await unitOf(stockMaterial),
        base_unit: { unit_id: ream, name: 'รีม' },
        units: inReams,
        is_active: true,
        is_compatible: true,
        in_effect_opening_balance: null,
        ...figures,
      });

      const context = await issueContextOf(id);

      expect(context).toEqual({
        material_request_id: id,
        request_number: requestNumber,
        version: 5,
        request_date: requestDay(),
        today: today(),
        requested_items: [
          {
            id: paperItem,
            position: 0,
            requestable_material: { name: (await requestables.requestableOf(paper)).name, whole_number_only: true },
            request_unit: { unit_id: ream, name: 'รีม' },
            requested_quantity: '10',
            allowed_quantity: '10',
            issued_quantity: '0',
            remaining_to_issue: '10',
            planned_stock_materials: [
              await planned(active, '2', { current_stock: '10' }),
              await planned(opened, '2', {
                current_stock: '5000',
                base_unit: { unit_id: sheet, name: 'แผ่น' },
                request_unit: { conversion_factor: '500', whole_number_only: true, is_active: true },
                units: [sheetBase, { unit_id: ream, name: 'รีม', conversion_factor: '500', whole_number_only: true, is_base: false }],
                in_effect_opening_balance: { opening_balance_id: openingBalance.id, opening_balance_number: openingBalance.number, as_of_date: '2026-09-30' },
              }),
              await planned(ended, '2', { current_stock: '10', is_compatible: false }),
              await planned(inactive, '2', { current_stock: '10', is_active: false }),
              await planned(empty, '1', { current_stock: null }),
              { ...(await planned(active, '1', {})), stock_material_id: lost, name: `G ${tag}`, current_stock: '5000', base_unit: { unit_id: sheet, name: 'แผ่น' }, request_unit: null, units: [sheetBase] },
            ],
            // Every current Compatible Stock Material of กระดาษ is planned.
            unplanned_stock_materials: [],
          },
          {
            id: inkItem,
            position: 1,
            requestable_material: { name: (await requestables.requestableOf(ink)).name, whole_number_only: false },
            request_unit: { unit_id: ream, name: 'รีม' },
            requested_quantity: '4',
            allowed_quantity: '4',
            issued_quantity: '1.5',
            remaining_to_issue: '2.5',
            planned_stock_materials: [await planned(inkStock, '4', { current_stock: '8.5' })],
            unplanned_stock_materials: [],
          },
        ],
      });
      expect([pendingItem, deniedItem].some((itemId) => context.requested_items.some(({ id: listed }: any) => listed === itemId))).toBe(false);
    });

    it('answers the issue form only to the holder of material-issue:record, refusing the six other roles and anyone without a session, and fails closed when the lookup fails', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id } = await allowedFor(requestable, '2', [[stockMaterial, '2']]);
      const read = (actor: Actor) => api.get(actor, `/material-requests/${id}/issue-context`);
      const others = await Promise.all(
        (['ADMINISTRATOR', 'READ_ONLY', 'ASSET_CUSTODIAN', 'VERIFICATION_STAFF', 'SYSTEM_MAINTAINER', 'REQUESTER'] as const).map((role) => api.actor(`issue_context_${role.toLowerCase()}`, role))
      );

      for (const other of others) {
        const res = await read(other);
        expect(res.statusCode).toBe(403);
        expect(res.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
      }
      const anonymous = await api.app.inject({ method: 'GET', url: `/material-requests/${id}/issue-context` });
      expect([401, 403]).toContain(anonymous.statusCode);
      const denied = await withCapabilityAnswer(api.app, 'material-issue:record', async () => false, () => read(officer));
      expect(denied.statusCode).toBe(403);
      expect(denied.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
      const failed = await withCapabilityAnswer(api.app, 'material-issue:record', async () => { throw new Error('lookup failed'); }, () => read(officer));
      expect(failed.statusCode).toBe(500);
      expect(failed.json().error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected internal server error occurred.' });
      expect((await read(officer)).statusCode).toBe(200);
      const missing = await api.get(officer, `/material-requests/${crypto.randomUUID()}/issue-context`);
      expect(missing.statusCode).toBe(404);
      expect(missing.json()).toMatchObject({ code: 'NOT_FOUND', message: 'Material Request not found' });
      const notUuid = await api.get(officer, '/material-requests/abc/issue-context');
      expect(notUuid.statusCode).toBe(400);
      expect(notUuid.json()).toMatchObject({ code: 'INVALID_ID', message: 'Material Request ID must be a valid UUID string' });
    });

    it('gives the Requester the state, จ่ายแล้ว and ค้างจ่าย and no stock figure, and offers "จ่ายวัสดุ" only to the holder of material-issue:record (Q21, P8)', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id, itemId } = await allowedFor(requestable, '5', [[stockMaterial, '5']]);
      const { issue_number: issueNumber } = await issued(id, [[itemId, stockMaterial, '2']]);

      const own = await requestOf(id, requester);
      expect(own).toMatchObject({ state: 'PARTLY_ISSUED', can_issue: false });
      expect(own.requested_items[0]).toMatchObject({ state: 'PARTLY_ISSUED', issued_quantity: '2', remaining_to_issue: '3' });
      expect(own.history.at(-1)).toMatchObject({ kind: 'MATERIAL_ISSUED', issue_number: issueNumber });
      // F012-T2 (#306 R3) gives the Requester the name of each Stock Material handed over, and nothing else of it; the
      // Material Issues are checked key by key in material-issue-read.test.ts.
      expect(own.material_issues[0].lines[0]).toEqual({ requested_item_id: itemId, stock_material_name: expect.any(String), quantity: '2', unit: { unit_id: ream, name: 'รีม' }, is_voided: false });
      expect(JSON.stringify(own)).not.toMatch(/current_stock|shortfall|base_quantity|planned_allocations|stock_material_id/);
      expect((await requestOf(id, admin)).can_issue).toBe(false);
      expect((await requestOf(id, officer)).can_issue).toBe(true);
      const denied = await withCapabilityAnswer(api.app, 'material-issue:record', async () => false, () => requestOf(id, officer));
      expect(denied.can_issue).toBe(false);
    });
  });

  describe('Authorization and failure (Q5, P9)', () => {
    it('records a Material Issue only for the holder of material-issue:record with the CSRF token, refusing the six other roles and anyone without a session, and fails closed when the lookup fails, writing nothing', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id, itemId } = await allowedFor(requestable, '2', [[stockMaterial, '2']]);
      const before = await snapshotOf(id, [stockMaterial]);
      const others = await Promise.all(
        (['ADMINISTRATOR', 'READ_ONLY', 'ASSET_CUSTODIAN', 'VERIFICATION_STAFF', 'SYSTEM_MAINTAINER', 'REQUESTER'] as const).map((role) => api.actor(`issue_write_${role.toLowerCase()}`, role))
      );
      const body = { expected_version: 2, issue_date: today(), lines: [{ requested_item_id: itemId, stock_material_id: stockMaterial, quantity: '1' }] };

      for (const other of others) {
        const res = await issue(id, [[itemId, stockMaterial, '1']], { version: 2, actor: other });
        expect(res.statusCode).toBe(403);
        expect(res.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
      }
      const anonymous = await api.app.inject({ method: 'POST', url: `/material-requests/${id}/material-issues`, headers: { 'content-type': 'application/json', 'x-retry-token': crypto.randomUUID() }, payload: body });
      expect([401, 403]).toContain(anonymous.statusCode);
      const withoutCsrf = await api.app.inject({
        method: 'POST',
        url: `/material-requests/${id}/material-issues`,
        headers: { 'content-type': 'application/json', 'x-retry-token': crypto.randomUUID(), cookie: officer.cookie },
        payload: body,
      });
      expect(withoutCsrf.statusCode).toBe(403);
      const denied = await withCapabilityAnswer(api.app, 'material-issue:record', async () => false, () => issue(id, [[itemId, stockMaterial, '1']], { version: 2 }));
      expect(denied.statusCode).toBe(403);
      expect(denied.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
      const failed = await withCapabilityAnswer(api.app, 'material-issue:record', async () => { throw new Error('lookup failed'); }, () => issue(id, [[itemId, stockMaterial, '1']], { version: 2 }));
      expect(failed.statusCode).toBe(500);
      expect(failed.json().error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected internal server error occurred.' });
      expect(await snapshotOf(id, [stockMaterial])).toEqual(before);
      expect((await issue(id, [[itemId, stockMaterial, '1']], { version: 2 })).statusCode).toBe(201);
    });
  });

  describe('Stale version and the retry token (Q22, P5, P6)', () => {
    it('refuses a Material Issue at a version the Material Request no longer has, with its current state, writing nothing', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id, itemId } = await allowedFor(requestable, '5', [[stockMaterial, '5']]);
      const before = await snapshotOf(id, [stockMaterial]);

      const res = await issue(id, [[itemId, stockMaterial, '1']], { version: 1 });

      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({
        code: 'STALE_BEFORE_CONFLICT',
        message: 'The Material Request changed since it was read',
        current_values: { version: 2, state: 'DECIDED' },
        expected_values: { version: 1 },
      });
      expect(await snapshotOf(id, [stockMaterial])).toEqual(before);
    });

    it('answers a repeated save with the first Material Issue, the quantity as stored and a blank ผู้รับวัสดุ as absent alike, and lets a refused one\'s token carry the corrected request', async () => {
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const stockMaterial = await stocked(requestable, '10');
      const { id, itemId } = await allowedFor(requestable, '5', [[stockMaterial, '5']]);
      const token = crypto.randomUUID();

      const first = await issue(id, [[itemId, stockMaterial, '1.5']], { version: 2, token, extra: { recipient_name: '  ' } });
      const again = await issue(id, [[itemId, stockMaterial, '1.50']], { version: 2, token, extra: { recipient_name: null } });

      expect(first.statusCode).toBe(201);
      expect(again.statusCode).toBe(201);
      expect(again.json()).toEqual(first.json());
      expect((await requestOf(id, officer)).requested_items[0]).toMatchObject({ issued_quantity: '1.5', remaining_to_issue: '3.5' });
      expect((await stockOf(stockMaterial)).movements).toHaveLength(2);

      const retried = crypto.randomUUID();
      const refused = await issue(id, [[itemId, stockMaterial, '9']], { version: 3, token: retried });
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({ code: 'NOT_ISSUABLE', message: expect.stringMatching(/^The Material Issue cannot be saved: /) });
      expect((await issue(id, [[itemId, stockMaterial, '1']], { version: 3, token: retried })).statusCode).toBe(201);
    });

    it('refuses the same token with another payload, one field at a time, writing nothing (#305 fingerprint plan F1–F9)', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const otherStock = await stocked(requestable, '10');
      const [otherKind] = await offering(stockMaterial, 1);
      const { material_request_id: id } = await created([item(requestable, '5'), item(otherKind, '5')]);
      const [itemId, otherItem] = (await requestOf(id)).requested_items.map(({ id: found }: any) => found);
      expect((await allow(id, itemId, [[stockMaterial, '5']])).statusCode).toBe(200);
      expect((await allow(id, otherItem, [[stockMaterial, '5']])).statusCode).toBe(200);
      const other = await allowedFor(requestable, '5', [[stockMaterial, '5']]);
      const token = crypto.randomUUID();
      const lines: IssueLine[] = [[itemId, stockMaterial, '1']];
      const options = { version: 3, issueDate: today(), extra: { recipient_name: 'สมใจ', note: 'ห้องประชุม' }, token };
      const recorded = await issue(id, lines, options);
      expect(recorded.statusCode).toBe(201);
      const before = await snapshotOf(id, [stockMaterial, otherStock]);
      const otherBefore = await snapshotOf(other.id, []);

      for (const [label, res] of [
        ['F1 the Material Request', await issue(other.id, lines, options)],
        ['F2 the version', await issue(id, lines, { ...options, version: 4 })],
        ['F3 the Issue Date', await issue(id, lines, { ...options, issueDate: requestDay() })],
        ['F4 ผู้รับวัสดุ', await issue(id, lines, { ...options, extra: { ...options.extra, recipient_name: 'สมศรี' } })],
        ['F5 the note', await issue(id, lines, { ...options, extra: { ...options.extra, note: null } })],
        ['F6 a line\'s Requested Item', await issue(id, [[otherItem, stockMaterial, '1']], options)],
        ['F7 a line\'s Stock Material', await issue(id, [[itemId, otherStock, '1']], options)],
        ['F8 a line\'s quantity', await issue(id, [[itemId, stockMaterial, '2']], options)],
        ['F9 one more line', await issue(id, [...lines, [otherItem, stockMaterial, '1']], options)],
      ] as const) {
        expect(res.statusCode, label).toBe(409);
        expect(res.json(), label).toMatchObject({ code: 'RETRY_TOKEN_PAYLOAD_MISMATCH', message: 'Retry token reused with different payload is rejected without writes' });
      }
      expect(await snapshotOf(id, [stockMaterial, otherStock])).toEqual(before);
      expect(await snapshotOf(other.id, [])).toEqual(otherBefore);
    });
  });
});
