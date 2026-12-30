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
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';

const DAY = 86_400_000;

// F013-T7 (#339, #332): the Supply Officer's Issue Correction (แก้ไขรายการที่บันทึกผิด) of a Material Issue: a line's
// quantity, Unit or Stock Material, the Issue Date, ผู้รับวัสดุ or the note, or a line left out, with a reason. A fix that
// changes stock adds a Reversal of the old จ่ายวัสดุ Stock Movement and a new one; the Material Issue as it was stays in
// its history (MRQ-40, MADJ-02, MADJ-06, Q13–Q15, P5–P7, P9; start decision SQ1–SQ7, comment 7899643146).
describe('Issue Correction (Seam A - F013-T7)', () => {
  let api: ApiHarness;
  let requester: Actor;
  let officer: Actor;
  let readonly: Actor;
  let ream: string;
  let sheet: string;
  let pack: string;
  // The application's today runs ten days after the real one, so an Issue Date may move either way.
  const clock = () => new Date(Date.now() + 10 * DAY);
  const today = () => bangkokDate(clock());
  const daysBefore = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) - days * DAY).toISOString().slice(0, 10);
  const issueDay = () => daysBefore(today(), 8);

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const { item, created, requestOf, allow, decide, reviseAllow, cancelItem } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
  const { requestableIn, add, end } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));
  const { givenBack, voidReturn } = materialReturnHelpers(() => ({ api, officer, returnDate: today() }));
  const openingBalances = openingBalanceHelpers(() => ({ api, officer, reader: readonly }));
  const { whileWriting, untilWaitingOnTable } = lockHelpers(() => ({ api }));
  // The day the Material Requests here are made: the real today, ten days before the application's (Q4).
  const requestDay = () => bangkokDate(new Date());
  const receipts = materialReceiptHelpers(() => ({ api, officer, reader: readonly }));
  const { issued, materialIssueOf, correctIssue, correctionContextOf, voidIssue } = materialIssueHelpers(() => ({ api, officer, issueDate: issueDay() }));

  // A Stock Material added as a Compatible Stock Material of `requestable`, counted in รีม, with `stock` received: its id.
  const stocked = async (requestable: string, stock: string) => {
    const stockMaterial = await materials.created({ base_unit: { unit_id: ream, whole_number_only: false } });
    expect((await add(requestable, stockMaterial)).statusCode).toBe(200);
    await receipts.received([receipts.line(stockMaterial, ream, stock)]);
    return stockMaterial;
  };

  // The Stock Material's page and its Stock Movements, oldest first, as a holder of material:view reads them.
  const stockOf = async (stockMaterial: string) => ({
    material: await materials.materialOf(stockMaterial),
    movements: (await api.get(readonly, `/stock-materials/${stockMaterial}/stock-movements?limit=100`)).json().items,
  });

  // A Material Request of one Requested Item of `requestable` asking for `asked`, ให้จ่าย from `stockMaterial`, and a
  // Material Issue of `handed` of it in รีม: their ids, the Requested Item's and the Issue Line's.
  const issuedFor = async (requestable: string, stockMaterial: string, asked: string, handed: string) => {
    const { material_request_id: id } = await created([item(requestable, asked)]);
    const itemId = (await requestOf(id)).requested_items[0].id as string;
    expect((await allow(id, itemId, [[stockMaterial, asked]])).statusCode).toBe(200);
    const { material_issue_id: issueId, issue_number: issueNumber } = await issued(id, [[itemId, stockMaterial, handed]]);
    const lineId = (await materialIssueOf(issueId)).lines[0].id as string;
    return { id, itemId, issueId, issueNumber, lineId };
  };

  // Counted in แผ่น, with รีม at 500 แผ่น and ห่อ at 100 แผ่น, none whole-number only.
  const inSheets = () => ({
    base_unit: { unit_id: sheet, whole_number_only: false },
    alternate_units: [
      { unit_id: ream, conversion_factor: '500', whole_number_only: false },
      { unit_id: pack, conversion_factor: '100', whole_number_only: false },
    ],
  });

  // A Stock Material counted in แผ่น added as a Compatible Stock Material of `requestable`, with `sheets` received: its id.
  const stockedInSheets = async (requestable: string, sheets: string) => {
    const stockMaterial = await materials.created(inSheets());
    expect((await add(requestable, stockMaterial)).statusCode).toBe(200);
    await receipts.received([receipts.line(stockMaterial, sheet, sheets)]);
    return stockMaterial;
  };

  // A Units write of `stockMaterial` that changes its Unit `unitId` by `change`, answered 200.
  const unitChanged = async (stockMaterial: string, unitId: string, change: Record<string, unknown>) => {
    const units = materials.unitsAsRead(await materials.materialOf(stockMaterial));
    const res = await materials.replaceUnits(stockMaterial, { ...units, alternate_units: units.alternate_units.map((unit: any) => (unit.unit_id === unitId ? { ...unit, ...change } : unit)) });
    expect(res.statusCode, res.body).toBe(200);
  };

  // A Material Issue of two lines of one Requested Item asking for 5 รีม, 2 รีม of the planned Stock Material and 1 รีม
  // of another Compatible one, each with 10 รีม received: their ids, the Material Request's and the Requested Item's.
  const twoLines = async () => {
    const requestable = await requestableIn(ream);
    const planned = await stocked(requestable, '10');
    const other = await stocked(requestable, '10');
    const { material_request_id: id } = await created([item(requestable, '5')]);
    const itemId = (await requestOf(id)).requested_items[0].id as string;
    expect((await allow(id, itemId, [[planned, '5']])).statusCode).toBe(200);
    const { material_issue_id: issueId } = await issued(id, [[itemId, planned, '2'], [itemId, other, '1']]);
    const lines = (await materialIssueOf(issueId)).lines.map(({ id: found }: any) => found as string) as string[];
    return { requestable, id, itemId, issueId, planned, other, lines };
  };

  // What a refused correction must leave as it was: the Material Issue's page, its Material Request's page and each
  // Stock Material's stock.
  const snapshotOf = async (issueId: string, requestId: string, stockMaterials: string[]) => ({
    issue: await materialIssueOf(issueId),
    request: await requestOf(requestId, officer),
    stock: await Promise.all(stockMaterials.map(stockOf)),
  });

  // A refusal answered with exactly `body` and its status, leaving what `before` read as it was.
  const expectRefused = async (res: { statusCode: number; json: () => any }, statusCode: number, body: Record<string, unknown> & { code: string }, issueId: string, requestId: string, stockMaterials: string[], before: unknown) => {
    expect(res.statusCode).toBe(statusCode);
    expect(res.json()).toEqual({ statusCode, error: body.code, ...body });
    expect(await snapshotOf(issueId, requestId, stockMaterials)).toEqual(before);
  };

  // NOT_CORRECTABLE with exactly `problems`, every one at once (R5).
  const notCorrectable = (...problems: Record<string, unknown>[]) => ({
    code: 'NOT_CORRECTABLE',
    message: `The Material Issue cannot be corrected: ${problems.map(({ message }) => message).join('; ')}`,
    problems,
  });

  // HELD_BY_LATER_RECORD naming `holders` and, per field, the rule each breaks (R6).
  const heldBy = (holders: { material_return_id: string; return_number: string }[], ...problems: Record<string, unknown>[]) => ({
    code: 'HELD_BY_LATER_RECORD',
    message: `The Material Issue is held by later records: ${holders.map(({ return_number: number }) => `Material Return ${number}`).join(', ')}`,
    held_by: holders,
    problems,
  });

  beforeAll(async () => {
    api = await startApiHarness({ clock });
    requester = await api.actor('requester_issue_correct', 'REQUESTER');
    officer = await api.actor('officer_issue_correct', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_issue_correct', 'READ_ONLY');
    ream = await materials.unitNamed('รีม');
    sheet = await materials.unitNamed('แผ่น');
    pack = await materials.unitNamed('ห่อ');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  describe('A quantity-only fix (R3, R4, R10, R11)', () => {
    it('lowers a line: a Reversal of its Stock Movement and a new one on the Issue Date, Remaining-to-Issue back, CORRECTED and MATERIAL_ISSUE_CORRECTED in the histories', async () => {
      const requestable = await requestableIn(ream);
      const paper = await stocked(requestable, '10');
      const { id, itemId, issueId, issueNumber, lineId } = await issuedFor(requestable, paper, '5', '3');
      const request = await requestOf(id, officer);
      expect(request.requested_items[0]).toMatchObject({ state: 'PARTLY_ISSUED', issued_quantity: '3', remaining_to_issue: '2' });

      const res = await correctIssue(issueId, { lines: [[lineId, paper, ream, '2']], reason: 'นับผิด', version: 1 });

      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({ material_issue_id: issueId, version: 2 });
      const page = await materialIssueOf(issueId);
      expect(page).toMatchObject({ version: 2, is_voided: false });
      expect(page.lines).toEqual([expect.objectContaining({ id: lineId, quantity: '2', request_unit_quantity: '2', base_quantity: '2', is_voided: false })]);
      const stock = await stockOf(paper);
      expect(stock.material.current_stock).toBe('8');
      expect(stock.movements.slice(-2)).toEqual([
        expect.objectContaining({ kind: 'REVERSAL', effective_date: issueDay(), source: { kind: 'MATERIAL_ISSUE', id: null, number: issueNumber }, base_quantity: '3', recorded_by: officer.id }),
        expect.objectContaining({ kind: 'MATERIAL_ISSUE', effective_date: issueDay(), source: { kind: 'MATERIAL_ISSUE', id: null, number: issueNumber }, original_quantity: '2', base_quantity: '-2' }),
      ]);
      const after = await requestOf(id, officer);
      expect(after.requested_items[0]).toMatchObject({ state: 'PARTLY_ISSUED', issued_quantity: '2', remaining_to_issue: '3' });
      // The RECORDED entry's facts stay in the table (R11).
      expect(page.history[0]).toMatchObject({ kind: 'RECORDED' });
      expect(page.history[0]).not.toHaveProperty('facts');
      expect(page.history.at(-1)).toEqual({
        version: 2,
        kind: 'CORRECTED',
        reason: 'นับผิด',
        facts: {
          issue_number: issueNumber,
          changes: [],
          lines: [
            {
              change: 'CHANGED',
              line_id: lineId,
              position: 0,
              changes: [
                { field: 'quantity', before: '3', after: '2' },
                { field: 'conversion_factor', before: '1', after: '1' },
                { field: 'base_quantity', before: '3', after: '2' },
                { field: 'request_unit_quantity', before: '3', after: '2' },
                { field: 'request_unit_conversion_factor', before: '1', after: '1' },
              ],
            },
          ],
        },
        recorded_by: officer.id,
        recorded_by_username: 'officer_issue_correct',
        recorded_at: expect.any(String),
      });
      expect(after.version).toBe(request.version + 1);
      expect(after.history.at(-1)).toEqual({
        version: request.version + 1,
        kind: 'MATERIAL_ISSUE_CORRECTED',
        requested_item_ids: [itemId],
        issue_number: issueNumber,
        return_number: null,
        replacement_number: null,
        note: null,
        recorded_by: officer.id,
        recorded_by_username: 'officer_issue_correct',
        recorded_at: expect.any(String),
      });
    });

    it('keeps the Conversion Snapshot of both factors after a Units write, and "คำนวณใหม่ด้วยอัตราแปลงปัจจุบัน" takes today\'s', async () => {
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const paper = await stockedInSheets(requestable, '5000');
      const { issueId, lineId } = await issuedFor(requestable, paper, '5', '1');
      await unitChanged(paper, ream, { conversion_factor: '400' });

      const kept = await correctIssue(issueId, { lines: [[lineId, paper, ream, '2']], version: 1 });

      expect(kept.statusCode, kept.body).toBe(200);
      expect((await materialIssueOf(issueId)).lines[0]).toMatchObject({ quantity: '2', base_quantity: '1000', request_unit_quantity: '2' });
      expect((await stockOf(paper)).material.current_stock).toBe('4000');

      const recalculated = await correctIssue(issueId, { lines: [[lineId, paper, ream, '2', true]], version: 2 });

      expect(recalculated.statusCode, recalculated.body).toBe(200);
      const page = await materialIssueOf(issueId);
      expect(page.lines[0]).toMatchObject({ quantity: '2', base_quantity: '800', request_unit_quantity: '2' });
      expect((await stockOf(paper)).movements.at(-1)).toMatchObject({ kind: 'MATERIAL_ISSUE', original_quantity: '2', conversion_factor: '400', base_quantity: '-800' });
      expect((await stockOf(paper)).material.current_stock).toBe('4200');
      expect(page.history.at(-1).facts.lines[0].changes).toEqual([
        { field: 'conversion_factor', before: '500', after: '400' },
        { field: 'base_quantity', before: '1000', after: '800' },
        { field: 'request_unit_quantity', before: '2', after: '2' },
        { field: 'request_unit_conversion_factor', before: '500', after: '400' },
      ]);
    });

    it('takes "คำนวณใหม่ด้วยอัตราแปลงปัจจุบัน" as a change when either factor alone differs from the one recorded', async () => {
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const paper = await stockedInSheets(requestable, '5000');
      const { material_request_id: id } = await created([item(requestable, '5')]);
      const itemId = (await requestOf(id)).requested_items[0].id as string;
      expect((await allow(id, itemId, [[paper, '5']])).statusCode).toBe(200);
      const { material_issue_id: issueId } = await issued(id, [[itemId, paper, '5', pack]]);
      const lineId = (await materialIssueOf(issueId)).lines[0].id as string;
      const recalculate = async (version: number) => {
        const res = await correctIssue(issueId, { lines: [[lineId, paper, pack, '5', true]], version });
        expect(res.statusCode, res.body).toBe(200);
        return (await materialIssueOf(issueId)).lines[0];
      };

      // The Request Unit's alone: รีม from 500 to 400 แผ่น.
      await unitChanged(paper, ream, { conversion_factor: '400' });
      expect(await recalculate(1)).toMatchObject({ quantity: '5', base_quantity: '500', request_unit_quantity: '1.25' });
      // The line's own Unit's alone: ห่อ from 100 to 80 แผ่น.
      await unitChanged(paper, pack, { conversion_factor: '80' });
      expect(await recalculate(2)).toMatchObject({ quantity: '5', base_quantity: '400', request_unit_quantity: '1' });
    });

    it('takes today\'s factors for a Unit change, counted in the Request Unit', async () => {
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const paper = await stockedInSheets(requestable, '5000');
      const { issueId, issueNumber, lineId } = await issuedFor(requestable, paper, '5', '1');

      const res = await correctIssue(issueId, { lines: [[lineId, paper, pack, '6']], version: 1 });

      expect(res.statusCode, res.body).toBe(200);
      const page = await materialIssueOf(issueId);
      expect(page.lines[0]).toMatchObject({ quantity: '6', unit: { unit_id: pack, name: 'ห่อ' }, base_quantity: '600', request_unit_quantity: '1.2' });
      const stock = await stockOf(paper);
      expect(stock.material.current_stock).toBe('4400');
      expect(stock.movements.slice(-2)).toEqual([
        expect.objectContaining({ kind: 'REVERSAL', original_quantity: '1', original_unit: { unit_id: ream, name: 'รีม' }, base_quantity: '500' }),
        expect.objectContaining({ kind: 'MATERIAL_ISSUE', source: { kind: 'MATERIAL_ISSUE', id: null, number: issueNumber }, original_quantity: '6', original_unit: { unit_id: pack, name: 'ห่อ' }, conversion_factor: '100', base_quantity: '-600' }),
      ]);
      expect(page.history.at(-1).facts.lines[0].changes).toEqual([
        { field: 'unit', before: { id: ream, name: 'รีม' }, after: { id: pack, name: 'ห่อ' } },
        { field: 'quantity', before: '1', after: '6' },
        { field: 'conversion_factor', before: '500', after: '100' },
        { field: 'base_quantity', before: '500', after: '600' },
        { field: 'request_unit_quantity', before: '1', after: '1.2' },
        { field: 'request_unit_conversion_factor', before: '500', after: '500' },
      ]);
    });
  });

  describe('A Stock Material change (Q13, R9, MC-14)', () => {
    it('moves a line to another Compatible Stock Material: its stock back on the first, taken from the second, and "จ่ายต่างจากแผน"', async () => {
      const requestable = await requestableIn(ream);
      const planned = await stocked(requestable, '10');
      const other = await stocked(requestable, '10');
      const { issueId, lineId } = await issuedFor(requestable, planned, '5', '3');
      const names = { planned: (await materials.materialOf(planned)).name, other: (await materials.materialOf(other)).name };
      expect((await materialIssueOf(issueId)).lines[0].is_off_plan).toBe(false);

      const res = await correctIssue(issueId, { lines: [[lineId, other, ream, '3']], version: 1 });

      expect(res.statusCode, res.body).toBe(200);
      const page = await materialIssueOf(issueId);
      expect(page.lines[0]).toMatchObject({ id: lineId, stock_material_id: other, stock_material_name: names.other, quantity: '3', is_off_plan: true });
      expect([(await stockOf(planned)).material.current_stock, (await stockOf(other)).material.current_stock]).toEqual(['10', '7']);
      expect((await stockOf(planned)).movements.at(-1)).toMatchObject({ kind: 'REVERSAL', base_quantity: '3' });
      expect((await stockOf(other)).movements.at(-1)).toMatchObject({ kind: 'MATERIAL_ISSUE', base_quantity: '-3' });
      expect(page.history.at(-1).facts.lines[0].changes).toEqual([
        { field: 'stock_material', before: { id: planned, name: names.planned }, after: { id: other, name: names.other } },
        { field: 'conversion_factor', before: '1', after: '1' },
        { field: 'base_quantity', before: '3', after: '3' },
        { field: 'request_unit_quantity', before: '3', after: '3' },
        { field: 'request_unit_conversion_factor', before: '1', after: '1' },
      ]);
    });

    it('takes an Inactive Compatible Stock Material that holds stock, for a line it moves and a line it adds', async () => {
      const { requestable, itemId, issueId, planned, other, lines } = await twoLines();
      const [moved, added] = [await stocked(requestable, '10'), await stocked(requestable, '10')];
      for (const stockMaterial of [moved, added]) {
        expect((await materials.inactivate(stockMaterial, { expected_version: (await materials.materialOf(stockMaterial)).version })).statusCode).toBe(200);
      }
      const [line] = (await api.get(officer, `/material-issues/${issueId}/correction-context`)).json().lines;
      expect(line.choices.filter(({ is_active: active }: any) => !active).map(({ stock_material_id: found }: any) => found).sort()).toEqual([moved, added].sort());

      const res = await correctIssue(issueId, { lines: [[lines[0], moved, ream, '2']], addedLines: [[itemId, added, ream, '1']], version: 1 });

      expect(res.statusCode, res.body).toBe(200);
      expect((await materialIssueOf(issueId)).lines.map(({ stock_material_id: found, quantity }: any) => [found, quantity])).toEqual([[moved, '2'], [other, '1'], [added, '1']]);
      const stocks = await Promise.all([planned, moved, added].map(async (stockMaterial) => (await stockOf(stockMaterial)).material.current_stock));
      expect(stocks).toEqual(['10', '8', '9']);
    });

    it('lets two lines of one Requested Item trade their Stock Materials', async () => {
      const requestable = await requestableIn(ream);
      const planned = await stocked(requestable, '10');
      const other = await stocked(requestable, '10');
      const { material_request_id: id } = await created([item(requestable, '5')]);
      const itemId = (await requestOf(id)).requested_items[0].id as string;
      expect((await allow(id, itemId, [[planned, '5']])).statusCode).toBe(200);
      const { material_issue_id: issueId } = await issued(id, [[itemId, planned, '2'], [itemId, other, '1']]);
      const [first, second] = (await materialIssueOf(issueId)).lines.map(({ id: found }: any) => found as string);

      const res = await correctIssue(issueId, {
        lines: [
          [first, other, ream, '2'],
          [second, planned, ream, '1'],
        ],
        version: 1,
      });

      expect(res.statusCode, res.body).toBe(200);
      expect((await materialIssueOf(issueId)).lines.map(({ stock_material_id: material, quantity, is_off_plan, is_voided }: any) => ({ material, quantity, is_off_plan, is_voided }))).toEqual([
        { material: other, quantity: '2', is_off_plan: true, is_voided: false },
        { material: planned, quantity: '1', is_off_plan: false, is_voided: false },
      ]);
      expect([(await stockOf(planned)).material.current_stock, (await stockOf(other)).material.current_stock]).toEqual(['9', '8']);
    });

    it('works out "จ่ายต่างจากแผน" of a corrected line by the Decision it keeps, and of an added line by the current one', async () => {
      const requestable = await requestableIn(ream);
      const first = await stocked(requestable, '10');
      const second = await stocked(requestable, '10');
      const { id, itemId, issueId } = await issuedFor(requestable, first, '5', '2');
      const lineId = (await materialIssueOf(issueId)).lines[0].id as string;
      expect((await reviseAllow(id, itemId, [[second, '5']])).statusCode).toBe(200);

      const res = await correctIssue(issueId, { lines: [[lineId, first, ream, '1']], addedLines: [[itemId, second, ream, '1']], version: 1 });

      expect(res.statusCode, res.body).toBe(200);
      expect((await materialIssueOf(issueId)).lines.map(({ stock_material_id: material, is_off_plan }: any) => ({ material, is_off_plan }))).toEqual([
        { material: first, is_off_plan: false },
        { material: second, is_off_plan: false },
      ]);
    });
  });

  describe('The header (Q13, R4, SQ3)', () => {
    it('moves every line in effect with the Issue Date, each Reversal on the date it reverses and each new Stock Movement on the new one', async () => {
      const first = await requestableIn(ream);
      const second = await requestableIn(ream);
      const paper = await stocked(first, '10');
      const pens = await stocked(second, '10');
      const { material_request_id: id } = await created([item(first, '5'), item(second, '5')]);
      const [firstItem, secondItem] = (await requestOf(id)).requested_items.map(({ id: found }: any) => found as string);
      expect((await allow(id, firstItem, [[paper, '5']])).statusCode).toBe(200);
      expect((await allow(id, secondItem, [[pens, '5']])).statusCode).toBe(200);
      const { material_issue_id: issueId } = await issued(id, [[secondItem, pens, '2'], [firstItem, paper, '3']]);
      const moved = daysBefore(issueDay(), 2);

      const res = await correctIssue(issueId, { header: { issue_date: moved }, version: 1 });

      expect(res.statusCode, res.body).toBe(200);
      const page = await materialIssueOf(issueId);
      expect(page.issue_date).toBe(moved);
      for (const [stockMaterial, handed] of [
        [pens, '2'],
        [paper, '3'],
      ]) {
        const stock = await stockOf(stockMaterial);
        expect(stock.material.current_stock).toBe(String(10 - Number(handed)));
        // The movement list runs in Effective Date order: the new Stock Movement comes before the two of the Issue Date.
        expect(stock.movements.filter(({ kind }: any) => kind !== 'MATERIAL_RECEIPT').map(({ kind, effective_date, base_quantity }: any) => ({ kind, effective_date, base_quantity }))).toEqual([
          { kind: 'MATERIAL_ISSUE', effective_date: moved, base_quantity: `-${handed}` },
          { kind: 'MATERIAL_ISSUE', effective_date: issueDay(), base_quantity: `-${handed}` },
          { kind: 'REVERSAL', effective_date: issueDay(), base_quantity: handed },
        ]);
      }
      expect(page.history.at(-1).facts.changes).toEqual([{ field: 'issue_date', before: issueDay(), after: moved }]);
      expect(page.history.at(-1).facts.lines.map(({ change, position }: any) => ({ change, position }))).toEqual([
        { change: 'CHANGED', position: 0 },
        { change: 'CHANGED', position: 1 },
      ]);
      expect((await requestOf(id, officer)).history.at(-1)).toMatchObject({ kind: 'MATERIAL_ISSUE_CORRECTED', requested_item_ids: [secondItem, firstItem] });
    });

    it('fixes ผู้รับวัสดุ and the note with no Stock Movement, naming every Requested Item of the lines in effect', async () => {
      const first = await requestableIn(ream);
      const second = await requestableIn(ream);
      const paper = await stocked(first, '10');
      const pens = await stocked(second, '10');
      const { material_request_id: id } = await created([item(first, '5'), item(second, '5')]);
      const [firstItem, secondItem] = (await requestOf(id)).requested_items.map(({ id: found }: any) => found as string);
      expect((await allow(id, firstItem, [[paper, '5']])).statusCode).toBe(200);
      expect((await allow(id, secondItem, [[pens, '5']])).statusCode).toBe(200);
      const { material_issue_id: issueId } = await issued(id, [[firstItem, paper, '3'], [secondItem, pens, '2']], { extra: { recipient_name: 'สมชาย', note: 'จ่ายหน้าห้อง' } });
      const [, pensLine] = (await materialIssueOf(issueId)).lines.map(({ id: found }: any) => found as string);
      expect((await voidIssue(issueId, { lineIds: [pensLine], version: 1 })).statusCode).toBe(200);
      const movements = { paper: (await stockOf(paper)).movements.length, pens: (await stockOf(pens)).movements.length };

      const res = await correctIssue(issueId, { header: { recipient_name: 'สมหญิง', note: null }, version: 2 });

      expect(res.statusCode, res.body).toBe(200);
      const page = await materialIssueOf(issueId);
      expect(page).toMatchObject({ recipient_name: 'สมหญิง', note: null });
      expect(page.history.at(-1).facts).toEqual({
        issue_number: page.issue_number,
        changes: [
          { field: 'recipient_name', before: 'สมชาย', after: 'สมหญิง' },
          { field: 'note', before: 'จ่ายหน้าห้อง', after: null },
        ],
        lines: [],
      });
      expect({ paper: (await stockOf(paper)).movements.length, pens: (await stockOf(pens)).movements.length }).toEqual(movements);
      expect((await requestOf(id, officer)).history.at(-1)).toMatchObject({ kind: 'MATERIAL_ISSUE_CORRECTED', requested_item_ids: [firstItem] });
    });
  });

  describe('A line left out (Q13, story 52, SQ3)', () => {
    it('adds a line for another Requested Item at the next position, its Stock Movement on the Issue Date, naming only the Requested Item it adds for', async () => {
      const first = await requestableIn(ream);
      const second = await requestableIn(ream);
      const paper = await stocked(first, '10');
      const pens = await stocked(second, '10');
      const { material_request_id: id } = await created([item(first, '5'), item(second, '5')]);
      const [firstItem, secondItem] = (await requestOf(id)).requested_items.map(({ id: found }: any) => found as string);
      expect((await allow(id, firstItem, [[paper, '5']])).statusCode).toBe(200);
      expect((await allow(id, secondItem, [[pens, '5']])).statusCode).toBe(200);
      const { material_issue_id: issueId, issue_number: issueNumber } = await issued(id, [[firstItem, paper, '2']]);
      expect((await requestOf(id, officer)).requested_items[1]).toMatchObject({ state: 'ALLOWED', issued_quantity: '0', remaining_to_issue: '5' });

      const res = await correctIssue(issueId, { addedLines: [[secondItem, pens, ream, '5']], version: 1 });

      expect(res.statusCode, res.body).toBe(200);
      const page = await materialIssueOf(issueId);
      const added = page.lines[1];
      expect(added).toMatchObject({ position: 1, requested_item_id: secondItem, stock_material_id: pens, quantity: '5', request_unit_quantity: '5', is_off_plan: false, is_voided: false });
      expect((await stockOf(pens)).movements.at(-1)).toMatchObject({ kind: 'MATERIAL_ISSUE', effective_date: issueDay(), source: { kind: 'MATERIAL_ISSUE', id: null, number: issueNumber }, base_quantity: '-5' });
      expect((await stockOf(paper)).material.current_stock).toBe('8');
      const request = await requestOf(id, officer);
      expect(request.requested_items[1]).toMatchObject({ state: 'ISSUE_COMPLETE', issued_quantity: '5', remaining_to_issue: '0' });
      expect(page.history.at(-1).facts.lines).toEqual([
        {
          change: 'ADDED',
          line_id: added.id,
          position: 1,
          line: {
            requested_item_id: secondItem,
            stock_material: { id: pens, name: (await materials.materialOf(pens)).name },
            unit: { id: ream, name: 'รีม' },
            quantity: '5',
            base_unit: { id: ream, name: 'รีม' },
            conversion_factor: '1',
            base_quantity: '5',
            request_unit_quantity: '5',
            request_unit_conversion_factor: '1',
          },
        },
      ]);
      expect(request.history.at(-1)).toMatchObject({ kind: 'MATERIAL_ISSUE_CORRECTED', requested_item_ids: [secondItem] });
    });
  });

  describe('The correction form (R1, R12)', () => {
    // A Stock Material named `name`, counted in รีม, a Compatible Stock Material of `requestable`, with `stock` received
    // unless null.
    const stockedNamed = async (requestable: string, name: string, stock: string | null) => {
      const stockMaterial = await materials.created({ name, base_unit: { unit_id: ream, whole_number_only: false } });
      expect((await add(requestable, stockMaterial)).statusCode).toBe(200);
      if (stock !== null) {
        await receipts.received([receipts.line(stockMaterial, ream, stock)]);
      }
      return stockMaterial;
    };
    // A row of the form's Stock Materials, as the issue form's (#305 R11), counted in รีม alone.
    const row = (stockMaterial: string, name: string, currentStock: string | null, plannedQuantity: string | null = null) => ({
      stock_material_id: stockMaterial,
      name,
      is_active: true,
      is_compatible: true,
      planned_quantity: plannedQuantity,
      current_stock: currentStock,
      base_unit: { unit_id: ream, name: 'รีม' },
      request_unit: { conversion_factor: '1', whole_number_only: false, is_active: true },
      units: [{ unit_id: ream, name: 'รีม', conversion_factor: '1', whole_number_only: false, is_base: true }],
      in_effect_opening_balance: null,
    });

    it('reads the Material Issue as it is, each line with what came back, the Material Returns holding it and its choices, and each Requested Item with an Allowed Quantity', async () => {
      const suffix = crypto.randomUUID().slice(0, 8);
      const paper = await requestableIn(ream, `กระดาษ ${suffix}`);
      const pens = await requestableIn(ream, `ปากกา ${suffix}`, { wholeNumberOnly: false });
      const ink = await requestableIn(ream, `หมึก ${suffix}`);
      const names = { planned: `ก กระดาษ ${suffix}`, other: `ข กระดาษ ${suffix}`, empty: `ค กระดาษ ${suffix}`, pen: `ปากกาน้ำเงิน ${suffix}` };
      // 1 รีม of 400 แผ่น and 1 ห่อ of 100: 12 ห่อ is 1200 แผ่น, which is 3 รีม.
      const planned = await materials.created({
        name: names.planned,
        base_unit: { unit_id: sheet, whole_number_only: false },
        alternate_units: [
          { unit_id: ream, conversion_factor: '400', whole_number_only: false },
          { unit_id: pack, conversion_factor: '100', whole_number_only: true },
        ],
      });
      expect((await add(paper, planned)).statusCode).toBe(200);
      await receipts.received([receipts.line(planned, sheet, '6000')]);
      const other = await stockedNamed(paper, names.other, '10');
      const empty = await stockedNamed(paper, names.empty, null);
      const pen = await stockedNamed(pens, names.pen, '10');
      await stocked(ink, '10');
      const { material_request_id: id } = await created([item(paper, '7'), item(pens, '3'), item(ink, '1')]);
      const request = await requestOf(id);
      const [paperItem, pensItem, inkItem] = request.requested_items.map(({ id: found }: any) => found as string);
      expect((await allow(id, paperItem, [[planned, '4'], [other, '1']], { reason: 'ให้ตามที่มี' })).statusCode).toBe(200);
      expect((await allow(id, pensItem, [[pen, '3']])).statusCode).toBe(200);
      expect((await decide(id, inkItem)).statusCode).toBe(200);
      const { material_issue_id: issueId, issue_number: issueNumber } = await issued(id, [[paperItem, planned, '12', pack], [paperItem, other, '1']], { extra: { recipient_name: 'สมชาย', note: 'จ่ายหน้าห้อง' } });
      const lines = (await materialIssueOf(issueId)).lines.map(({ id: found }: any) => found as string) as string[];
      expect((await voidIssue(issueId, { lineIds: [lines[1]], version: 1 })).statusCode).toBe(200);
      const returnDay = daysBefore(today(), 4);
      const held = ref(await givenBack(id, [[lines[0], true, '8', pack]], { returnDate: returnDay }));
      const paperRows = [
        {
          ...row(planned, names.planned, '5600', '4'),
          base_unit: { unit_id: sheet, name: 'แผ่น' },
          request_unit: { conversion_factor: '400', whole_number_only: false, is_active: true },
          units: [
            { unit_id: sheet, name: 'แผ่น', conversion_factor: '1', whole_number_only: false, is_base: true },
            { unit_id: ream, name: 'รีม', conversion_factor: '400', whole_number_only: false, is_base: false },
            { unit_id: pack, name: 'ห่อ', conversion_factor: '100', whole_number_only: true, is_base: false },
          ],
        },
        row(other, names.other, '10', '1'),
        row(empty, names.empty, null),
      ];

      expect(await correctionContextOf(issueId)).toEqual({
        material_issue_id: issueId,
        issue_number: issueNumber,
        version: 2,
        issue_date: issueDay(),
        recipient_name: 'สมชาย',
        note: 'จ่ายหน้าห้อง',
        material_request_id: id,
        request_number: request.request_number,
        request_date: requestDay(),
        today: today(),
        lines: [
          {
            id: lines[0],
            position: 0,
            requested_item_id: paperItem,
            is_voided: false,
            stock_material: { id: planned, name: names.planned },
            unit: { id: pack, name: 'ห่อ' },
            quantity: '12',
            base_unit: { id: sheet, name: 'แผ่น' },
            conversion_factor: '100',
            base_quantity: '1200',
            request_unit_quantity: '3',
            request_unit_conversion_factor: '400',
            returned: '800',
            held_by: [{ ...held, return_date: returnDay }],
            choices: paperRows,
          },
          {
            id: lines[1],
            position: 1,
            requested_item_id: paperItem,
            is_voided: true,
            stock_material: { id: other, name: names.other },
            unit: { id: ream, name: 'รีม' },
            quantity: '1',
            base_unit: { id: ream, name: 'รีม' },
            conversion_factor: '1',
            base_quantity: '1',
            request_unit_quantity: '1',
            request_unit_conversion_factor: '1',
            returned: '0',
            held_by: [],
            choices: [],
          },
        ],
        requested_items: [
          {
            id: paperItem,
            position: 0,
            requestable_material: { name: `กระดาษ ${suffix}`, whole_number_only: true },
            request_unit: { unit_id: ream, name: 'รีม' },
            requested_quantity: '7',
            allowed_quantity: '5',
            issued_quantity: '3',
            remaining_to_issue: '2',
            state: 'PARTLY_ISSUED',
            stock_materials: paperRows,
          },
          {
            id: pensItem,
            position: 1,
            requestable_material: { name: `ปากกา ${suffix}`, whole_number_only: false },
            request_unit: { unit_id: ream, name: 'รีม' },
            requested_quantity: '3',
            allowed_quantity: '3',
            issued_quantity: '0',
            remaining_to_issue: '3',
            state: 'ALLOWED',
            stock_materials: [row(pen, names.pen, '10', '3')],
          },
        ],
      });
    });

    // R12: the form reads the Material Issue, its lines, their returns and choices in one snapshot. The write that
    // commits while the form waits is a Material Correction of a line's Stock Material name.
    it('reads in one snapshot: a rename that commits while the form is being read shows nowhere on it', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { issueId } = await issuedFor(requestable, stockMaterial, '5', '2');
      const before = await correctionContextOf(issueId);

      // The form waits at its lines, which name their Units, after it has read the Material Issue; the rename touches
      // no Unit.
      const [form] = await whileWriting(
        { sql: 'LOCK TABLE units IN ACCESS EXCLUSIVE MODE', params: [] },
        () => [api.get(officer, `/material-issues/${issueId}/correction-context`)],
        async () => {
          await untilWaitingOnTable('units');
          await api.pool.query('UPDATE stock_materials SET name = $2, version = version + 1 WHERE id = $1', [stockMaterial, `${before.lines[0].stock_material.name} ใหม่`]);
        }
      );

      expect(form.statusCode, form.body).toBe(200);
      expect(form.json()).toEqual(before);
      expect((await correctionContextOf(issueId)).lines[0].choices[0].name).toBe(`${before.lines[0].stock_material.name} ใหม่`);
    });

    it('offers a line its own Stock Material once it is no longer a Compatible Stock Material', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { issueId } = await issuedFor(requestable, stockMaterial, '5', '2');
      expect((await end(requestable, stockMaterial)).statusCode).toBe(200);

      const [line] = (await correctionContextOf(issueId)).lines;

      expect(line.choices).toEqual([expect.objectContaining({ stock_material_id: stockMaterial, is_compatible: false, planned_quantity: '5', current_stock: '8' })]);
    });

    it('answers 404 for no Material Issue, 400 for an id that is not one, and VOIDED for a voided one', async () => {
      const missing = await api.get(officer, `/material-issues/${crypto.randomUUID()}/correction-context`);
      expect(missing.json()).toEqual({ statusCode: 404, code: 'NOT_FOUND', error: 'NOT_FOUND', message: 'Material Issue not found' });
      const notUuid = await api.get(officer, '/material-issues/not-a-uuid/correction-context');
      expect(notUuid.json()).toEqual({ statusCode: 400, code: 'INVALID_ID', error: 'INVALID_ID', message: 'Material Issue ID must be a valid UUID string' });
      const requestable = await requestableIn(ream);
      const { issueId } = await issuedFor(requestable, await stocked(requestable, '10'), '5', '2');
      expect((await voidIssue(issueId, { version: 1 })).statusCode).toBe(200);
      const voided = await api.get(officer, `/material-issues/${issueId}/correction-context`);
      expect(voided.json()).toEqual({
        statusCode: 409,
        code: 'VOIDED',
        error: 'VOIDED',
        message: 'The Material Issue is voided: it cannot be corrected',
        current_values: { version: 2 },
        expected_values: { version: 2 },
      });
    });
  });

  // A Material Return as `held_by` and `voided_material_returns` name it.
  const ref = ({ material_return_id, return_number }: { material_return_id: string; return_number: string }) => ({ material_return_id, return_number });

  describe('Held by a Material Return (HELD_BY_LATER_RECORD, Q14, R6)', () => {
    it('refuses taking a line below what its Material Returns in effect took back, naming them lowest number first, and takes it down to that and lower once they are voided', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id, issueId, lineId } = await issuedFor(requestable, stockMaterial, '5', '3');
      const first = ref(await givenBack(id, [[lineId, true, '1', ream]]));
      const second = ref(await givenBack(id, [[lineId, false, '1', ream]]));
      const before = await snapshotOf(issueId, id, [stockMaterial]);

      await expectRefused(
        await correctIssue(issueId, { lines: [[lineId, stockMaterial, ream, '1']], version: 1 }),
        409,
        heldBy([first, second], {
          field: 'lines[0].quantity',
          message: `lines[0].quantity would take the line below the 2 its Material Returns took back (Material Return ${first.return_number}, Material Return ${second.return_number})`,
          code: 'BELOW_RETURNED_QUANTITY',
          returned_quantity: '2',
          base_unit: { unit_id: ream, name: 'รีม' },
          held_by: [first, second],
        }),
        issueId,
        id,
        [stockMaterial],
        before
      );

      expect((await correctIssue(issueId, { lines: [[lineId, stockMaterial, ream, '2']], version: 1 })).statusCode).toBe(200);
      expect((await voidReturn(second.material_return_id)).statusCode).toBe(200);
      const lowered = await correctIssue(issueId, { lines: [[lineId, stockMaterial, ream, '1']], version: 2 });
      expect(lowered.statusCode, lowered.body).toBe(200);
      expect((await materialIssueOf(issueId)).lines[0]).toMatchObject({ quantity: '1', base_quantity: '1' });
    });

    // #370 R3: the figure is in the Base Unit, whatever Unit the line is in.
    it('gives what came back of a line in the Base Unit of its Stock Material', async () => {
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const paper = await stockedInSheets(requestable, '5000');
      const { id, issueId, lineId } = await issuedFor(requestable, paper, '5', '3');
      const held = ref(await givenBack(id, [[lineId, true, '2', ream]]));

      const res = await correctIssue(issueId, { lines: [[lineId, paper, pack, '5']], version: 1 });

      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject(
        heldBy([held], {
          field: 'lines[0].quantity',
          message: `lines[0].quantity would take the line below the 1000 its Material Returns took back (Material Return ${held.return_number})`,
          code: 'BELOW_RETURNED_QUANTITY',
          returned_quantity: '1000',
          base_unit: { unit_id: sheet, name: 'แผ่น' },
          held_by: [held],
        })
      );
    });

    it('refuses moving a line a Material Return in effect names to another Stock Material', async () => {
      const { requestable, id, issueId, planned, other, lines } = await twoLines();
      const third = await stocked(requestable, '10');
      const held = ref(await givenBack(id, [[lines[1], true, '1', ream]]));
      const before = await snapshotOf(issueId, id, [planned, other, third]);

      await expectRefused(
        await correctIssue(issueId, { lines: [[lines[1], third, ream, '1']], version: 1 }),
        409,
        heldBy([held], {
          field: 'lines[0].stock_material_id',
          message: `lines[0].stock_material_id would move the line from the Stock Material that Material Return ${held.return_number} took back`,
          code: 'STOCK_MATERIAL_HELD_BY_RETURN',
          held_by: [held],
        }),
        issueId,
        id,
        [planned, other, third],
        before
      );
      // The other line, which no Material Return names, moves.
      expect((await correctIssue(issueId, { lines: [[lines[0], third, ream, '2']], version: 1 })).statusCode).toBe(200);
    });

    it('names each held line on its own field and the Material Returns holding them all lowest number first', async () => {
      const { requestable, id, issueId, planned, other, lines } = await twoLines();
      const third = await stocked(requestable, '10');
      const fourth = await stocked(requestable, '10');
      const first = ref(await givenBack(id, [[lines[1], true, '1', ream]]));
      const second = ref(await givenBack(id, [[lines[0], true, '1', ream]]));
      const before = await snapshotOf(issueId, id, [planned, other, third, fourth]);
      const moved = (index: number, { material_return_id, return_number }: typeof first) => ({
        field: `lines[${index}].stock_material_id`,
        message: `lines[${index}].stock_material_id would move the line from the Stock Material that Material Return ${return_number} took back`,
        code: 'STOCK_MATERIAL_HELD_BY_RETURN',
        held_by: [{ material_return_id, return_number }],
      });

      await expectRefused(
        await correctIssue(issueId, { lines: [[lines[0], third, ream, '2'], [lines[1], fourth, ream, '1']], version: 1 }),
        409,
        heldBy([first, second], moved(0, second), moved(1, first)),
        issueId,
        id,
        [planned, other, third, fourth],
        before
      );
    });

    it('refuses an Issue Date after the Material Return Date of the Material Returns in effect naming any line, lowest number first, and takes one on that day', async () => {
      const { id, issueId, planned, other, lines } = await twoLines();
      const returnDay = daysBefore(today(), 4);
      // The first holds both lines, and is named once.
      const first = ref(await givenBack(id, [[lines[0], true, '1', ream], [lines[1], true, '1', ream]], { returnDate: returnDay }));
      const second = ref(await givenBack(id, [[lines[0], true, '1', ream]], { returnDate: returnDay }));
      const before = await snapshotOf(issueId, id, [planned, other]);

      await expectRefused(
        await correctIssue(issueId, { header: { issue_date: daysBefore(today(), 3) }, version: 1 }),
        409,
        heldBy([first, second], {
          field: 'issue_date',
          message: `issue_date would come after the Material Return Date of Material Return ${first.return_number}, Material Return ${second.return_number}`,
          code: 'AFTER_RETURN_DATE',
          return_date: returnDay,
          held_by: [first, second],
        }),
        issueId,
        id,
        [planned, other],
        before
      );

      const res = await correctIssue(issueId, { header: { issue_date: returnDay }, version: 1 });
      expect(res.statusCode, res.body).toBe(200);
      expect((await materialIssueOf(issueId)).issue_date).toBe(returnDay);
    });

    // #370 R4: the Issue Date must not pass the earliest, which neither the lowest nor the highest Return Number has here.
    it('gives the earliest Material Return Date an Issue Date would come after, and leaves out a Material Return dated on or after it', async () => {
      const requestable = await requestableIn(ream);
      const { id, issueId, lineId } = await issuedFor(requestable, await stocked(requestable, '10'), '5', '4');
      const earliest = daysBefore(today(), 6);
      const returnedOn = async (returnDate: string) => ref(await givenBack(id, [[lineId, true, '1', ream]], { returnDate }));
      const first = await returnedOn(daysBefore(today(), 4));
      const second = await returnedOn(earliest);
      const third = await returnedOn(daysBefore(today(), 5));
      await returnedOn(daysBefore(today(), 3));

      const res = await correctIssue(issueId, { header: { issue_date: daysBefore(today(), 3) }, version: 1 });

      const holders = [first, second, third];
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject(
        heldBy(holders, {
          field: 'issue_date',
          message: `issue_date would come after the Material Return Date of ${holders.map(({ return_number: number }) => `Material Return ${number}`).join(', ')}`,
          code: 'AFTER_RETURN_DATE',
          return_date: earliest,
          held_by: holders,
        })
      );
    });
  });

  describe('A line named by voided Material Returns (SQ1)', () => {
    it('refuses moving it to another Stock Material with NOT_CORRECTABLE naming those Material Returns, and still takes its quantity', async () => {
      const { requestable, id, issueId, planned, other, lines } = await twoLines();
      const third = await stocked(requestable, '10');
      const voided = ref(await givenBack(id, [[lines[0], true, '1', ream]]));
      expect((await voidReturn(voided.material_return_id)).statusCode).toBe(200);
      const before = await snapshotOf(issueId, id, [planned, other, third]);

      await expectRefused(
        await correctIssue(issueId, { lines: [[lines[0], third, ream, '2']], version: 1 }),
        409,
        notCorrectable({
          field: 'lines[0].stock_material_id',
          message: `lines[0].stock_material_id cannot change: Material Return ${voided.return_number}, voided, named the line; void the Issue Line and add a line in the Stock Material instead`,
          code: 'STOCK_MATERIAL_NAMED_BY_VOIDED_RETURN',
          only_line_in_effect: false,
          voided_material_returns: [voided],
        }),
        issueId,
        id,
        [planned, other, third],
        before
      );

      const res = await correctIssue(issueId, { lines: [[lines[0], planned, ream, '1']], version: 1 });
      expect(res.statusCode, res.body).toBe(200);
    });

    it('advises voiding the Material Issue and recording it again when the line is the only one in effect, a voided one beside it', async () => {
      const { requestable, id, issueId, planned, other, lines } = await twoLines();
      const third = await stocked(requestable, '10');
      const voided = ref(await givenBack(id, [[lines[0], true, '1', ream]]));
      expect((await voidReturn(voided.material_return_id)).statusCode).toBe(200);
      expect((await voidIssue(issueId, { lineIds: [lines[1]], version: 1 })).statusCode).toBe(200);
      const before = await snapshotOf(issueId, id, [planned, other, third]);

      await expectRefused(
        await correctIssue(issueId, { lines: [[lines[0], third, ream, '2']], version: 2 }),
        409,
        notCorrectable({
          field: 'lines[0].stock_material_id',
          message: `lines[0].stock_material_id cannot change: Material Return ${voided.return_number}, voided, named the line, the only one in effect; void the Material Issue and record it again in the Stock Material instead`,
          code: 'STOCK_MATERIAL_NAMED_BY_VOIDED_RETURN',
          only_line_in_effect: true,
          voided_material_returns: [voided],
        }),
        issueId,
        id,
        [planned, other, third],
        before
      );
    });
  });

  describe('The Allowed Quantity (Q15, SQ6)', () => {
    it('refuses raising a line beyond its Requested Item\'s Allowed Quantity, every Material Issue in effect counted, and takes it up to that', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id, itemId, issueId, lineId } = await issuedFor(requestable, stockMaterial, '5', '2');
      await issued(id, [[itemId, stockMaterial, '2']]);
      const before = await snapshotOf(issueId, id, [stockMaterial]);

      await expectRefused(
        await correctIssue(issueId, { lines: [[lineId, stockMaterial, ream, '4']], version: 1 }),
        409,
        notCorrectable({
          field: 'lines[0].quantity',
          message: "lines[0].quantity takes its Requested Item's Issued Quantity to 6 รีม, beyond its Allowed Quantity of 5 รีม",
          code: 'ABOVE_ALLOWED_QUANTITY',
          allowed_quantity: '5',
          issued_quantity: '6',
          request_unit: { unit_id: ream, name: 'รีม' },
        }),
        issueId,
        id,
        [stockMaterial],
        before
      );

      expect((await correctIssue(issueId, { lines: [[lineId, stockMaterial, ream, '3']], version: 1 })).statusCode).toBe(200);
      expect((await requestOf(id, officer)).requested_items[0]).toMatchObject({ state: 'ISSUE_COMPLETE', issued_quantity: '5', remaining_to_issue: '0' });
    });

    it('counts the lines of a Requested Item together against its Allowed Quantity, naming only the line it changes', async () => {
      const { id, issueId, planned, other, lines } = await twoLines();
      const before = await snapshotOf(issueId, id, [planned, other]);

      await expectRefused(
        await correctIssue(issueId, { lines: [[lines[0], planned, ream, '5']], version: 1 }),
        409,
        notCorrectable({
          field: 'lines[0].quantity',
          message: "lines[0].quantity takes its Requested Item's Issued Quantity to 6 รีม, beyond its Allowed Quantity of 5 รีม",
          code: 'ABOVE_ALLOWED_QUANTITY',
          allowed_quantity: '5',
          issued_quantity: '6',
          request_unit: { unit_id: ream, name: 'รีม' },
        }),
        issueId,
        id,
        [planned, other],
        before
      );
      expect((await correctIssue(issueId, { lines: [[lines[0], planned, ream, '4']], version: 1 })).statusCode).toBe(200);
    });

    it('names the Allowed Quantity for a line that comes to more of the Request Unit than a stored quantity may', async () => {
      const requestable = await requestableIn(ream);
      // Half a แผ่น to the รีม: 60000000000000 แผ่น, within what a quantity may be, is 120000000000000 รีม, which is not.
      const halves = await materials.created({ base_unit: { unit_id: sheet, whole_number_only: false }, alternate_units: [{ unit_id: ream, conversion_factor: '0.5', whole_number_only: false }] });
      expect((await add(requestable, halves)).statusCode).toBe(200);
      await receipts.received([receipts.line(halves, sheet, '10')]);
      const { id, issueId, lineId } = await issuedFor(requestable, halves, '5', '2');
      const before = await snapshotOf(issueId, id, [halves]);

      await expectRefused(
        await correctIssue(issueId, { lines: [[lineId, halves, sheet, '60000000000000']], version: 1 }),
        409,
        notCorrectable({
          field: 'lines[0].quantity',
          message: "lines[0].quantity takes its Requested Item's Issued Quantity to 120000000000000 รีม, beyond its Allowed Quantity of 5 รีม",
          code: 'ABOVE_ALLOWED_QUANTITY',
          allowed_quantity: '5',
          issued_quantity: '120000000000000',
          request_unit: { unit_id: ream, name: 'รีม' },
        }),
        issueId,
        id,
        [halves],
        before
      );
    });

    it('takes a raise and an added line after a Cancelled remainder within the Allowed Quantity, leaving nothing Remaining-to-Issue, and refuses one beyond it', async () => {
      const { requestable, id, itemId, issueId, planned, other, lines } = await twoLines();
      const third = await stocked(requestable, '10');
      expect((await cancelItem(id, itemId, { note: 'ไม่ต้องการแล้ว' })).statusCode).toBe(200);

      const res = await correctIssue(issueId, { lines: [[lines[0], planned, ream, '3']], addedLines: [[itemId, third, ream, '1']], version: 1 });

      expect(res.statusCode, res.body).toBe(200);
      expect((await requestOf(id, officer)).requested_items[0]).toMatchObject({ state: 'ISSUE_COMPLETE', issued_quantity: '5', remaining_to_issue: '0', is_remainder_cancelled: true });
      const before = await snapshotOf(issueId, id, [planned, other, third]);
      await expectRefused(
        await correctIssue(issueId, { lines: [[lines[1], other, ream, '2']], version: 2 }),
        409,
        notCorrectable({
          field: 'lines[0].quantity',
          message: "lines[0].quantity takes its Requested Item's Issued Quantity to 6 รีม, beyond its Allowed Quantity of 5 รีม",
          code: 'ABOVE_ALLOWED_QUANTITY',
          allowed_quantity: '5',
          issued_quantity: '6',
          request_unit: { unit_id: ream, name: 'รีม' },
        }),
        issueId,
        id,
        [planned, other, third],
        before
      );
    });

    it('takes an added line of a Requested Item ยกเลิกแล้ว with nothing handed over, within its Allowed Quantity, and refuses one of a Requested Item ไม่ให้จ่าย', async () => {
      const [paper, pens, ink] = [await requestableIn(ream), await requestableIn(ream), await requestableIn(ream)];
      const [planned, pen, bottle] = [await stocked(paper, '10'), await stocked(pens, '10'), await stocked(ink, '10')];
      const { material_request_id: id } = await created([item(paper, '5'), item(pens, '2'), item(ink, '1')]);
      const [paperItem, pensItem, inkItem] = (await requestOf(id)).requested_items.map(({ id: found }: any) => found as string);
      expect((await allow(id, paperItem, [[planned, '5']])).statusCode).toBe(200);
      expect((await allow(id, pensItem, [[pen, '2']])).statusCode).toBe(200);
      expect((await decide(id, inkItem)).statusCode).toBe(200);
      const { material_issue_id: issueId } = await issued(id, [[paperItem, planned, '1']]);
      expect((await cancelItem(id, pensItem, { note: 'ไม่ต้องการแล้ว' })).statusCode).toBe(200);
      expect((await requestOf(id, officer)).requested_items[1]).toMatchObject({ state: 'CANCELLED', issued_quantity: '0' });

      const before = await snapshotOf(issueId, id, [planned, pen, bottle]);
      await expectRefused(
        await correctIssue(issueId, { addedLines: [[pensItem, pen, ream, '1'], [inkItem, bottle, ream, '1']], version: 1 }),
        409,
        notCorrectable({ field: 'added_lines[1].requested_item_id', message: 'added_lines[1].requested_item_id is DENIED, with no Allowed Quantity', code: 'NO_ALLOWED_QUANTITY', requested_item_state: 'DENIED' }),
        issueId,
        id,
        [planned, pen, bottle],
        before
      );
      const res = await correctIssue(issueId, { addedLines: [[pensItem, pen, ream, '1']], version: 1 });

      expect(res.statusCode, res.body).toBe(200);
      expect((await requestOf(id, officer)).requested_items[1]).toMatchObject({ state: 'ISSUE_COMPLETE', issued_quantity: '1', remaining_to_issue: '0', is_remainder_cancelled: true });
    });
  });

  describe('Stock (P6, R7)', () => {
    it('refuses a fix that would leave a Stock Material below nothing with INSUFFICIENT_STOCK, and takes one that leaves exactly nothing', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '5');
      const name = (await materials.materialOf(stockMaterial)).name as string;
      const { id, issueId, lineId } = await issuedFor(requestable, stockMaterial, '10', '3');
      const before = await snapshotOf(issueId, id, [stockMaterial]);

      await expectRefused(
        await correctIssue(issueId, { lines: [[lineId, stockMaterial, ream, '6']], version: 1 }),
        409,
        {
          code: 'INSUFFICIENT_STOCK',
          message: `The write would leave Current Stock below nothing: ${name} short by 1 รีม`,
          shortfalls: [{ stock_material_id: stockMaterial, name, current_stock: '2', taken: '3', shortfall: '1', base_unit: { unit_id: ream, name: 'รีม' } }],
        },
        issueId,
        id,
        [stockMaterial],
        before
      );

      expect((await correctIssue(issueId, { lines: [[lineId, stockMaterial, ream, '5']], version: 1 })).statusCode).toBe(200);
      expect((await stockOf(stockMaterial)).material.current_stock).toBe('0');
    });

    it('refuses such a fix with the Negative Running Balance acknowledgement too: no Issue Correction is forced (MRQ-25)', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '5');
      const name = (await materials.materialOf(stockMaterial)).name as string;
      const { id, issueId, lineId } = await issuedFor(requestable, stockMaterial, '10', '3');
      const before = await snapshotOf(issueId, id, [stockMaterial]);

      await expectRefused(
        await correctIssue(issueId, { lines: [[lineId, stockMaterial, ream, '6']], version: 1, extra: { acknowledge_negative_running_balance: true } }),
        409,
        {
          code: 'INSUFFICIENT_STOCK',
          message: `The write would leave Current Stock below nothing: ${name} short by 1 รีม`,
          shortfalls: [{ stock_material_id: stockMaterial, name, current_stock: '2', taken: '3', shortfall: '1', base_unit: { unit_id: ream, name: 'รีม' } }],
        },
        issueId,
        id,
        [stockMaterial],
        before
      );
    });
  });

  describe('The Issue Date (R4, Q4, MSL-04)', () => {
    it('keeps it not after today, not before the day the Material Request was made, and after the As-of Date of the Opening Balance in effect of each Stock Material a new Stock Movement takes, each at its edge', async () => {
      const requestable = await requestableIn(ream);
      const received = await stocked(requestable, '10');
      const opened = await materials.created({ base_unit: { unit_id: ream, whole_number_only: false } });
      expect((await add(requestable, opened)).statusCode).toBe(200);
      const openedName = (await materials.materialOf(opened)).name;
      const openingBalance = await openingBalances.confirmed([openingBalances.line(opened, ream, '10')], { as_of_date: requestDay() });
      const { material_request_id: id } = await created([item(requestable, '5')]);
      const itemId = (await requestOf(id)).requested_items[0].id as string;
      expect((await allow(id, itemId, [[received, '5']])).statusCode).toBe(200);
      const { material_issue_id: issueId } = await issued(id, [[itemId, received, '2'], [itemId, opened, '1']]);
      const lines = (await materialIssueOf(issueId)).lines.map(({ id: found }: any) => found as string) as string[];
      expect((await stockOf(opened)).material.current_stock).toBe('9');
      const inEffect = { opening_balance_id: openingBalance.id, opening_balance_number: openingBalance.number, as_of_date: requestDay() };
      const before = await snapshotOf(issueId, id, [received, opened]);

      // A line the request leaves out moves with the Issue Date, which its problem names.
      const notAfterAsOf = { code: 'DATE_NOT_AFTER_OPENING_BALANCE', date_field: 'issue_date', stock_material: { id: opened, name: openedName }, in_effect_opening_balance: inEffect };
      const asOf = {
        field: 'issue_date',
        message: `issue_date names ${openedName}, whose Opening Balance ${openingBalance.number} is as of ${requestDay()}: issue_date must be after it`,
        ...notAfterAsOf,
      };
      for (const [issueDate, problems] of [
        [daysBefore(today(), -1), [{ field: 'issue_date', message: `issue_date must not be after today (${today()}, Asia/Bangkok)`, code: 'AFTER_TODAY', today: today() }]],
        [
          daysBefore(requestDay(), 1),
          [
            {
              field: 'issue_date',
              message: `issue_date must not be before the day the Material Request was made (${requestDay()}, Asia/Bangkok)`,
              code: 'BEFORE_REQUEST_DATE',
              request_date: requestDay(),
            },
            asOf,
          ],
        ],
        [requestDay(), [asOf]],
      ] as const) {
        await expectRefused(await correctIssue(issueId, { header: { issue_date: issueDate }, version: 1 }), 409, notCorrectable(...problems), issueId, id, [received, opened], before);
      }
      const atEdge = await correctIssue(issueId, { header: { issue_date: today() }, version: 1 });
      expect(atEdge.statusCode, atEdge.body).toBe(200);
      // A line the request names, on a day not after its Stock Material's As-of Date, names its Stock Material.
      const onRequestDay = await correctIssue(issueId, { header: { issue_date: requestDay() }, lines: [[lines[1], opened, ream, '1']], version: 2 });
      expect(onRequestDay.json()).toEqual({
        statusCode: 409,
        error: 'NOT_CORRECTABLE',
        ...notCorrectable({
          field: 'lines[0].stock_material_id',
          message: `lines[0].stock_material_id names ${openedName}, whose Opening Balance ${openingBalance.number} is as of ${requestDay()}: issue_date must be after it`,
          ...notAfterAsOf,
        }),
      });
      const afterAsOf = await correctIssue(issueId, { header: { issue_date: daysBefore(requestDay(), -1) }, version: 2 });
      expect(afterAsOf.statusCode, afterAsOf.body).toBe(200);
    });
  });

  describe('The lines (R5, MC-14)', () => {
    it('names every problem at once: the Issue Date, then each line and added line at its first problem', async () => {
      const paper = await requestableIn(ream);
      const pens = await requestableIn(ream);
      const planned = await stocked(paper, '10');
      const other = await stocked(paper, '10');
      const pen = await stocked(pens, '10');
      const stranger = await stocked(await requestableIn(ream), '10');
      const { material_request_id: id } = await created([item(paper, '5'), item(pens, '2')]);
      const [paperItem, pensItem] = (await requestOf(id)).requested_items.map(({ id: found }: any) => found as string);
      expect((await allow(id, paperItem, [[planned, '5']])).statusCode).toBe(200);
      const { material_issue_id: issueId } = await issued(id, [[paperItem, planned, '2'], [paperItem, other, '1']]);
      const lines = (await materialIssueOf(issueId)).lines.map(({ id: found }: any) => found as string) as string[];
      const foreign = await issuedFor(paper, planned, '1', '1');
      const before = await snapshotOf(issueId, id, [planned, other, pen, stranger]);

      await expectRefused(
        await correctIssue(issueId, {
          header: { issue_date: daysBefore(today(), -1) },
          lines: [
            [lines[0], stranger, ream, '2'],
            [lines[1], other, sheet, '1'],
          ],
          addedLines: [
            [foreign.itemId, planned, ream, '1'],
            [pensItem, pen, ream, '1'],
            [paperItem, pen, ream, '1'],
            [paperItem, planned, ream, '0.5'],
          ],
          version: 1,
        }),
        409,
        notCorrectable(
          { field: 'issue_date', message: `issue_date must not be after today (${today()}, Asia/Bangkok)`, code: 'AFTER_TODAY', today: today() },
          { field: 'lines[0].stock_material_id', message: 'lines[0].stock_material_id is not a Compatible Stock Material of the Requestable Material', code: 'NOT_COMPATIBLE_STOCK_MATERIAL' },
          { field: 'lines[1].unit_id', message: 'lines[1].unit_id names a Unit its Stock Material does not have', code: 'UNKNOWN_UNIT' },
          { field: 'added_lines[0].requested_item_id', message: 'added_lines[0].requested_item_id is not a Requested Item of this Material Request', code: 'UNKNOWN_REQUESTED_ITEM' },
          { field: 'added_lines[1].requested_item_id', message: 'added_lines[1].requested_item_id is PENDING, with no Allowed Quantity', code: 'NO_ALLOWED_QUANTITY', requested_item_state: 'PENDING' },
          { field: 'added_lines[2].stock_material_id', message: 'added_lines[2].stock_material_id is not a Compatible Stock Material of the Requestable Material', code: 'NOT_COMPATIBLE_STOCK_MATERIAL' },
          {
            field: 'added_lines[3].quantity',
            message: 'added_lines[3].quantity must be a whole number, as its Requestable Material counts in whole numbers',
            code: 'FRACTION_OF_WHOLE_NUMBER_REQUESTABLE_MATERIAL',
            request_unit: { unit_id: ream, name: 'รีม' },
          }
        ),
        issueId,
        id,
        [planned, other, pen, stranger],
        before
      );
    });

    it('takes a line\'s Requested Item and Stock Material once among the lines in effect, naming the line the request sends', async () => {
      const { id, itemId, issueId, planned, other, lines } = await twoLines();
      const before = await snapshotOf(issueId, id, [planned, other]);

      await expectRefused(
        await correctIssue(issueId, { lines: [[lines[0], other, ream, '2']], version: 1 }),
        409,
        notCorrectable({
          field: 'lines[0].stock_material_id',
          message: 'lines[0].stock_material_id names the Requested Item and Stock Material of the Issue Line at position 1 again',
          code: 'REQUESTED_ITEM_AND_STOCK_MATERIAL_OF_RECORDED_LINE',
          recorded_position: 1,
        }),
        issueId,
        id,
        [planned, other],
        before
      );
      await expectRefused(
        await correctIssue(issueId, { addedLines: [[itemId, planned, ream, '1']], version: 1 }),
        409,
        notCorrectable({
          field: 'added_lines[0].stock_material_id',
          message: 'added_lines[0].stock_material_id names the Requested Item and Stock Material of the Issue Line at position 0 again',
          code: 'REQUESTED_ITEM_AND_STOCK_MATERIAL_OF_RECORDED_LINE',
          recorded_position: 0,
        }),
        issueId,
        id,
        [planned, other],
        before
      );
    });

    // #370 R6: the page numbers a recorded line by its position, whatever its place in the request, and an added one apart.
    it('names the line a repeat repeats by its position when the request sends it as recorded, and by its place among the added ones otherwise', async () => {
      const { requestable, itemId, issueId, planned, lines } = await twoLines();
      const [third, fourth] = [await stocked(requestable, '10'), await stocked(requestable, '10')];

      const res = await correctIssue(issueId, {
        // Within the Allowed Quantity of 5 รีม together.
        lines: [[lines[1], third, ream, '1'], [lines[0], planned, ream, '1']],
        addedLines: [[itemId, fourth, ream, '1'], [itemId, third, ream, '1'], [itemId, fourth, ream, '1']],
        version: 1,
      });

      const repeats = (index: number, earlier: string, figures: Record<string, unknown>) => ({
        field: `added_lines[${index}].stock_material_id`,
        message: `added_lines[${index}].stock_material_id names the Requested Item and Stock Material of ${earlier} again`,
        ...figures,
      });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject(
        notCorrectable(
          repeats(1, 'lines[0]', { code: 'REQUESTED_ITEM_AND_STOCK_MATERIAL_OF_RECORDED_LINE', recorded_position: 1 }),
          repeats(2, 'added_lines[0]', { code: 'REQUESTED_ITEM_AND_STOCK_MATERIAL_OF_ADDED_LINE', added_line: 0 })
        )
      );
    });

    it('keeps a quantity-only fix on a Unit no longer active, and refuses "คำนวณใหม่ด้วยอัตราแปลงปัจจุบัน" on it with NOT_CORRECTABLE before "changes nothing"', async () => {
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const paper = await stockedInSheets(requestable, '5000');
      const { material_request_id: id } = await created([item(requestable, '5')]);
      const itemId = (await requestOf(id)).requested_items[0].id as string;
      expect((await allow(id, itemId, [[paper, '5']])).statusCode).toBe(200);
      const { material_issue_id: issueId } = await issued(id, [[itemId, paper, '10', pack]]);
      const lineId = (await materialIssueOf(issueId)).lines[0].id as string;
      const recalculated = await correctIssue(issueId, { lines: [[lineId, paper, pack, '10', true]], version: 1 });
      expect(recalculated.json()).toEqual({ statusCode: 400, code: 'VALIDATION_FAILED', error: 'VALIDATION_FAILED', message: 'This Issue Correction changes nothing', problems: [{ field: null, code: 'CHANGES_NOTHING', message: 'This Issue Correction changes nothing' }] });
      await unitChanged(paper, pack, { is_active: false });
      const before = await snapshotOf(issueId, id, [paper]);

      await expectRefused(
        await correctIssue(issueId, { lines: [[lineId, paper, pack, '10', true]], version: 1 }),
        409,
        notCorrectable({ field: 'lines[0].unit_id', message: 'lines[0].unit_id names a Unit that is not active on its Stock Material', code: 'INACTIVE_UNIT' }),
        issueId,
        id,
        [paper],
        before
      );
      const kept = await correctIssue(issueId, { lines: [[lineId, paper, pack, '5']], version: 1 });
      expect(kept.statusCode, kept.body).toBe(200);
      expect((await materialIssueOf(issueId)).lines[0]).toMatchObject({ quantity: '5', base_quantity: '500', request_unit_quantity: '1' });
    });

    it('refuses a quantity that is not a decimal, one that does not come out in the Request Unit within four decimal places, and a Unit change on its own Stock Material once that no longer counts the Request Unit as an active Unit', async () => {
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const paper = await stockedInSheets(requestable, '5000');
      const { material_request_id: id } = await created([item(requestable, '5')]);
      const itemId = (await requestOf(id)).requested_items[0].id as string;
      expect((await allow(id, itemId, [[paper, '5']])).statusCode).toBe(200);
      const { material_issue_id: issueId } = await issued(id, [[itemId, paper, '1']]);
      const lineId = (await materialIssueOf(issueId)).lines[0].id as string;
      const refused = async (line: [string, string, string, string], problem: Record<string, unknown>) => {
        const before = await snapshotOf(issueId, id, [paper]);
        await expectRefused(await correctIssue(issueId, { lines: [line], version: 1 }), 409, notCorrectable(problem), issueId, id, [paper], before);
      };

      const requestUnit = { unit_id: ream, name: 'รีม' };
      await refused([lineId, paper, ream, 'abc'], { field: 'lines[0].quantity', message: 'lines[0].quantity must be a decimal number', code: 'NOT_A_DECIMAL' });
      await refused([lineId, paper, sheet, '0.0001'], {
        field: 'lines[0].quantity',
        message: 'lines[0].quantity does not come out in the Request Unit (รีม) within four decimal places',
        code: 'NOT_EXACT_IN_REQUEST_UNIT',
        request_unit: requestUnit,
      });
      // Its compatibility ended, รีม may go Inactive on it: the line keeps its Stock Material, but takes no other Unit.
      expect((await end(requestable, paper)).statusCode).toBe(200);
      await unitChanged(paper, ream, { is_active: false });
      const { name } = await materials.materialOf(paper);
      await refused([lineId, paper, sheet, '500'], {
        field: 'lines[0].stock_material_id',
        message: `lines[0].stock_material_id names ${name}, which does not count the Request Unit as an active Unit`,
        code: 'REQUEST_UNIT_NOT_ACTIVE',
        request_unit: requestUnit,
      });
    });
  });

  describe('Refusals (R1, R2, R8, SQ5)', () => {
    it('refuses a stale version with the current one before VOIDED, writing nothing', async () => {
      const { id, issueId, planned, other } = await twoLines();
      const before = await snapshotOf(issueId, id, [planned, other]);

      await expectRefused(
        await correctIssue(issueId, { lines: [], header: { note: 'ตรวจแล้ว' }, version: 2 }),
        409,
        { code: 'STALE_BEFORE_CONFLICT', message: 'The Material Issue changed since it was read', current_values: { version: 1 }, expected_values: { version: 2 } },
        issueId,
        id,
        [planned, other],
        before
      );
      expect((await voidIssue(issueId, { version: 1 })).statusCode).toBe(200);
      const stale = await correctIssue(issueId, { header: { note: 'ตรวจแล้ว' }, version: 1 });
      expect(stale.json()).toMatchObject({ code: 'STALE_BEFORE_CONFLICT', message: 'The Material Issue changed since it was read', current_values: { version: 2 }, expected_values: { version: 1 } });
    });

    it('refuses a correction of a voided Material Issue, then one naming a voided line before a line of another Material Issue, with VOIDED', async () => {
      const { id, issueId, planned, other, lines } = await twoLines();
      const another = await twoLines();
      expect((await voidIssue(issueId, { lineIds: [lines[1]], version: 1 })).statusCode).toBe(200);
      let before = await snapshotOf(issueId, id, [planned, other]);

      await expectRefused(
        await correctIssue(issueId, { lines: [[another.lines[0], planned, ream, '1'], [lines[1], other, ream, '2']], version: 2 }),
        409,
        { code: 'VOIDED', message: 'lines[1].line_id is a voided Issue Line: it cannot be corrected', current_values: { version: 2 }, expected_values: { version: 2 } },
        issueId,
        id,
        [planned, other],
        before
      );
      expect((await voidIssue(issueId, { version: 2 })).statusCode).toBe(200);
      before = await snapshotOf(issueId, id, [planned, other]);
      await expectRefused(
        await correctIssue(issueId, { header: { note: 'ตรวจแล้ว' }, version: 3 }),
        409,
        { code: 'VOIDED', message: 'The Material Issue is voided: it cannot be corrected', current_values: { version: 3 }, expected_values: { version: 3 } },
        issueId,
        id,
        [planned, other],
        before
      );
    });

    it('names what is NOT_CORRECTABLE before what a Material Return holds, and that before the stock it is short of', async () => {
      const { requestable, id, issueId, planned, other, lines } = await twoLines();
      const scarce = await stocked(requestable, '1');
      const held = ref(await givenBack(id, [[lines[0], true, '1', ream]]));
      const before = await snapshotOf(issueId, id, [planned, other, scarce]);
      const refusedWith = async (header: Record<string, string>, body: { code: string; message: unknown }) =>
        expectRefused(await correctIssue(issueId, { header, lines: [[lines[0], scarce, ream, '2']], version: 1 }), 409, body, issueId, id, [planned, other, scarce], before);

      await refusedWith(
        { issue_date: daysBefore(today(), -1) },
        notCorrectable({ field: 'issue_date', message: `issue_date must not be after today (${today()}, Asia/Bangkok)`, code: 'AFTER_TODAY', today: today() })
      );
      await refusedWith(
        {},
        heldBy([held], {
          field: 'lines[0].stock_material_id',
          message: `lines[0].stock_material_id would move the line from the Stock Material that Material Return ${held.return_number} took back`,
          code: 'STOCK_MATERIAL_HELD_BY_RETURN',
          held_by: [held],
        })
      );
      const short = await correctIssue(issueId, { lines: [[lines[1], scarce, ream, '2']], version: 1 });
      expect(short.json()).toMatchObject({
        code: 'INSUFFICIENT_STOCK',
        message: expect.stringMatching(/^The write would leave Current Stock below nothing: .* short by 1 รีม$/),
        shortfalls: [{ stock_material_id: scarce, shortfall: '1' }],
      });
    });

    it('answers 404 for no Material Issue and 400 for an id that is not one', async () => {
      const body = { expected_version: 1, reason: 'บันทึกผิด', issue_date: issueDay() };
      const missing = await api.post(officer, `/material-issues/${crypto.randomUUID()}/correct`, body, { 'x-retry-token': crypto.randomUUID() });
      expect(missing.json()).toEqual({ statusCode: 404, code: 'NOT_FOUND', error: 'NOT_FOUND', message: 'Material Issue not found' });
      const notUuid = await api.post(officer, '/material-issues/not-a-uuid/correct', body, { 'x-retry-token': crypto.randomUUID() });
      expect(notUuid.json()).toEqual({ statusCode: 400, code: 'INVALID_ID', error: 'INVALID_ID', message: 'Material Issue ID must be a valid UUID string' });
    });

    it('answers 400 for a request of the wrong shape, writing nothing', async () => {
      const { id, itemId, issueId, planned, other, lines } = await twoLines();
      const another = await twoLines();
      const before = await snapshotOf(issueId, id, [planned, other]);
      // #370 R2: with its one problem where the form can cause it, and none where it cannot.
      const validation = (message: unknown, problem?: Record<string, unknown>) => ({ code: 'VALIDATION_FAILED', message, ...(problem !== undefined && { problems: [{ ...problem, message }] }) });
      const page = await materialIssueOf(issueId);
      const send = (body: Record<string, unknown>, headers: Record<string, string> = { 'x-retry-token': crypto.randomUUID() }) =>
        api.post(officer, `/material-issues/${issueId}/correct`, { expected_version: 1, reason: 'บันทึกผิด', issue_date: page.issue_date, ...body }, headers);
      // Distinct added lines beside the two the Material Issue has.
      const addedPositions = (length: number) => Array.from({ length }, () => ({ requested_item_id: crypto.randomUUID(), stock_material_id: planned, unit_id: ream, quantity: '1' }));

      for (const [reason, message, problem] of [
        [' \n ', 'reason must not be blank', { code: 'REQUIRED' }],
        ['', 'reason must not be blank', { code: 'REQUIRED' }],
        ['ก'.repeat(2001), 'reason must be at most 2000 characters', { code: 'TOO_LONG', max_length: 2000 }],
        ['นับ\u0007ผิด', 'reason must not contain control characters', { code: 'CONTROL_CHARACTERS' }],
      ] as const) {
        const body = validation(message, { field: 'reason', ...problem });
        await expectRefused(await correctIssue(issueId, { reason, header: { note: 'ตรวจแล้ว' }, version: 1 }), 400, body, issueId, id, [planned, other], before);
      }
      for (const [label, body, message, problem] of [
        ['no reason', { reason: undefined }, expect.stringMatching(/^Invalid request payload: reason: /)],
        ['no version', { expected_version: undefined }, expect.stringMatching(/^Invalid request payload: expected_version: /)],
        ['no Issue Date', { issue_date: undefined }, expect.stringMatching(/^Invalid request payload: issue_date: /)],
        ['an Issue Date that is no date', { issue_date: '2026-02-30' }, 'issue_date must be a date (YYYY-MM-DD)', { field: 'issue_date', code: 'NOT_A_DATE' }],
        ['a long ผู้รับวัสดุ', { recipient_name: 'ก'.repeat(201) }, 'recipient_name must be at most 200 characters', { field: 'recipient_name', code: 'TOO_LONG', max_length: 200 }],
        ['a long note', { note: 'ก'.repeat(2001) }, 'note must be at most 2000 characters', { field: 'note', code: 'TOO_LONG', max_length: 2000 }],
        ['a field it does not take', { voided_line_ids: [] }, expect.stringMatching(/^Invalid request payload: .*voided_line_ids/)],
        ['recalculate not a boolean', { lines: [{ line_id: lines[0], stock_material_id: planned, unit_id: ream, quantity: '1', recalculate: 'yes' }] }, expect.stringMatching(/^Invalid request payload: lines\.0\.recalculate: /)],
        ['more than 200 lines', { lines: Array.from({ length: 201 }, () => ({ line_id: crypto.randomUUID(), stock_material_id: planned, unit_id: ream, quantity: '1' })) }, expect.stringMatching(/^Invalid request payload: lines: /)],
        ['a line_id that is no UUID', { lines: [{ line_id: 'not-a-uuid', stock_material_id: planned, unit_id: ream, quantity: '1' }] }, 'lines[0].line_id must be a valid UUID'],
        ['a stock_material_id that is no UUID', { lines: [{ line_id: lines[0], stock_material_id: 'x', unit_id: ream, quantity: '1' }] }, 'lines[0].stock_material_id must be a valid UUID'],
        ['a unit_id that is no UUID', { lines: [{ line_id: lines[0], stock_material_id: planned, unit_id: 'x', quantity: '1' }] }, 'lines[0].unit_id must be a valid UUID'],
        [
          'a requested_item_id that is no UUID',
          { added_lines: [itemId, 'x'].map((requestedItemId) => ({ requested_item_id: requestedItemId, stock_material_id: planned, unit_id: ream, quantity: '1' })) },
          'added_lines[1].requested_item_id must be a valid UUID',
        ],
        [
          'a line named twice',
          { lines: [lines[1], lines[0], lines[0].toUpperCase()].map((lineId) => ({ line_id: lineId, stock_material_id: planned, unit_id: ream, quantity: '1' })) },
          'lines[2].line_id repeats lines[1]',
        ],
        [
          'a line of another Material Issue',
          { lines: [lines[0], another.lines[0]].map((lineId) => ({ line_id: lineId, stock_material_id: planned, unit_id: ream, quantity: '1' })) },
          'lines[1].line_id is not an Issue Line of this Material Issue',
        ],
        [
          'a Stock Material that is none',
          { lines: [planned, crypto.randomUUID()].map((stockMaterialId, index) => ({ line_id: lines[index], stock_material_id: stockMaterialId, unit_id: ream, quantity: '1' })) },
          'lines[1].stock_material_id must name a Stock Material',
        ],
        [
          'an added Stock Material that is none',
          { added_lines: [planned, crypto.randomUUID()].map((stockMaterialId) => ({ requested_item_id: itemId, stock_material_id: stockMaterialId, unit_id: ream, quantity: '1' })) },
          'added_lines[1].stock_material_id must name a Stock Material',
        ],
        [
          'more than 200 positions',
          { added_lines: addedPositions(199) },
          'added_lines must leave the Material Issue at most 200 Issue Lines, voided ones included',
          { field: 'added_lines', code: 'TOO_MANY_LINES', max_lines: 200 },
        ],
        [
          'more than 200 added lines',
          { added_lines: addedPositions(201) },
          expect.stringMatching(/^Invalid request payload: added_lines: /),
          { field: 'added_lines', code: 'TOO_MANY_LINES', max_lines: 200 },
        ],
        ['nothing changed', {}, 'This Issue Correction changes nothing', { field: null, code: 'CHANGES_NOTHING' }],
      ] as [string, Record<string, unknown>, unknown, Record<string, unknown>?][]) {
        const res = await send(body);
        expect(res.statusCode, label).toBe(400);
        expect(res.json(), label).toEqual({ statusCode: 400, error: 'VALIDATION_FAILED', ...validation(message, problem) });
      }
      // 200 positions pass the cap and are read as lines.
      const atCap = await send({ added_lines: addedPositions(198) });
      expect(atCap.statusCode).toBe(409);
      expect(atCap.json()).toMatchObject({ code: 'NOT_CORRECTABLE', message: expect.stringContaining('added_lines[197].requested_item_id is not a Requested Item of this Material Request') });
      const untokened = await send({ note: 'ตรวจแล้ว' }, {});
      await expectRefused(untokened, 400, validation(expect.stringContaining('retry token')), issueId, id, [planned, other], before);
    });
  });

  describe('The retry token (fingerprint plan)', () => {
    it('answers a repeated correction with the first answer and corrects once', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { issueId, lineId } = await issuedFor(requestable, stockMaterial, '5', '4');
      const token = crypto.randomUUID();

      const first = await correctIssue(issueId, { lines: [[lineId, stockMaterial, ream, '3']], version: 1, token });
      const again = await correctIssue(issueId, { lines: [[lineId, stockMaterial, ream, '3']], version: 1, token });

      expect(first.statusCode).toBe(200);
      expect(again.json()).toEqual(first.json());
      expect((await stockOf(stockMaterial)).movements.filter(({ kind }: any) => kind === 'REVERSAL')).toHaveLength(1);
      expect((await materialIssueOf(issueId)).history).toHaveLength(2);
    });

    it('refuses the same token with any field of the request changed, writing nothing', async () => {
      const { requestable, id, itemId, issueId, planned, other, lines } = await twoLines();
      const third = await stocked(requestable, '10');
      const another = await twoLines();
      const token = crypto.randomUUID();
      const header = { issue_date: issueDay(), recipient_name: null, note: null };
      const line = [lines[0], planned, ream, '1', false] as [string, string, string, string, boolean];
      const added = [itemId, third, ream, '1'] as [string, string, string, string];
      const options = { lines: [line], addedLines: [added], reason: 'บันทึกผิด', header, version: 1, token };
      expect((await correctIssue(issueId, options)).statusCode).toBe(200);
      const before = await snapshotOf(issueId, id, [planned, other, third]);
      const anotherBefore = await snapshotOf(another.issueId, another.id, [another.planned, another.other]);
      const withLine = (index: number, value: unknown) => ({ ...options, lines: [line.map((field, at) => (at === index ? value : field)) as typeof line] });
      const withAdded = (index: number, value: unknown) => ({ ...options, addedLines: [added.map((field, at) => (at === index ? value : field)) as typeof added] });

      for (const [label, target, changed] of [
        ['the Material Issue', another.issueId, options],
        ['the version', issueId, { ...options, version: 2 }],
        ['the reason', issueId, { ...options, reason: 'บันทึกซ้ำ' }],
        ['the Issue Date', issueId, { ...options, header: { ...header, issue_date: daysBefore(issueDay(), 1) } }],
        ['ผู้รับวัสดุ', issueId, { ...options, header: { ...header, recipient_name: 'สมหญิง' } }],
        ['the note', issueId, { ...options, header: { ...header, note: 'ตรวจแล้ว' } }],
        ["a line's line_id", issueId, withLine(0, lines[1])],
        ["a line's Stock Material", issueId, withLine(1, other)],
        ["a line's Unit", issueId, withLine(2, crypto.randomUUID())],
        ["a line's quantity", issueId, withLine(3, '2')],
        ["a line's recalculate", issueId, withLine(4, true)],
        ["an added line's Requested Item", issueId, withAdded(0, crypto.randomUUID())],
        ["an added line's Stock Material", issueId, withAdded(1, other)],
        ["an added line's Unit", issueId, withAdded(2, crypto.randomUUID())],
        ["an added line's quantity", issueId, withAdded(3, '2')],
      ] as const) {
        const res = await correctIssue(target, changed as typeof options);
        expect(res.json(), label).toEqual({ statusCode: 409, code: 'RETRY_TOKEN_PAYLOAD_MISMATCH', error: 'RETRY_TOKEN_PAYLOAD_MISMATCH', message: 'Retry token reused with different payload is rejected without writes' });
      }
      expect(await snapshotOf(issueId, id, [planned, other, third])).toEqual(before);
      expect(await snapshotOf(another.issueId, another.id, [another.planned, another.other])).toEqual(anotherBefore);
    });

    it('takes a quantity written another way as the same request', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { issueId, lineId } = await issuedFor(requestable, stockMaterial, '5', '4');
      const token = crypto.randomUUID();

      const first = await correctIssue(issueId, { lines: [[lineId, stockMaterial, ream, '3']], version: 1, token });
      const again = await correctIssue(issueId, { lines: [[lineId, stockMaterial, ream, '3.000']], version: 1, token });

      expect(again.json()).toEqual(first.json());
    });
  });

  describe('Permissions (R15, Q17)', () => {
    it('corrects and reads the form only for the holder of material-issue:record with the CSRF token, refusing the six other roles and anyone without a session, and fails closed when the lookup fails, writing nothing', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id, issueId, lineId } = await issuedFor(requestable, stockMaterial, '5', '2');
      const before = await snapshotOf(issueId, id, [stockMaterial]);
      const others = await Promise.all(
        (['ADMINISTRATOR', 'READ_ONLY', 'ASSET_CUSTODIAN', 'VERIFICATION_STAFF', 'SYSTEM_MAINTAINER', 'REQUESTER'] as const).map((role) => api.actor(`issue_correct_${role.toLowerCase()}`, role))
      );
      const options = { lines: [[lineId, stockMaterial, ream, '1']] as [string, string, string, string][], version: 1 };
      const forbidden = (res: { statusCode: number; json: () => any }) => {
        expect(res.statusCode).toBe(403);
        expect(res.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
      };

      for (const other of [...others, requester]) {
        forbidden(await correctIssue(issueId, { ...options, actor: other }));
        forbidden(await api.get(other, `/material-issues/${issueId}/correction-context`));
      }
      const body = { expected_version: 1, reason: 'บันทึกผิด', issue_date: issueDay(), lines: [{ line_id: lineId, stock_material_id: stockMaterial, unit_id: ream, quantity: '1' }] };
      const anonymous = await api.app.inject({ method: 'POST', url: `/material-issues/${issueId}/correct`, headers: { 'content-type': 'application/json', 'x-retry-token': crypto.randomUUID() }, payload: body });
      expect([401, 403]).toContain(anonymous.statusCode);
      const anonymousRead = await api.app.inject({ method: 'GET', url: `/material-issues/${issueId}/correction-context` });
      expect([401, 403]).toContain(anonymousRead.statusCode);
      const withoutCsrf = await api.app.inject({
        method: 'POST',
        url: `/material-issues/${issueId}/correct`,
        headers: { 'content-type': 'application/json', 'x-retry-token': crypto.randomUUID(), cookie: officer.cookie },
        payload: body,
      });
      expect(withoutCsrf.statusCode).toBe(403);
      forbidden(await withCapabilityAnswer(api.app, 'material-issue:record', async () => false, () => correctIssue(issueId, options)));
      forbidden(await withCapabilityAnswer(api.app, 'material-issue:record', async () => false, () => api.get(officer, `/material-issues/${issueId}/correction-context`)));
      // The POST sent as it is: correctIssue reads the page first, whose own lookup would fail.
      for (const call of [() => api.post(officer, `/material-issues/${issueId}/correct`, body, { 'x-retry-token': crypto.randomUUID() }), () => api.get(officer, `/material-issues/${issueId}/correction-context`)]) {
        const failed = await withCapabilityAnswer(api.app, 'material-issue:record', async () => { throw new Error('lookup failed'); }, call);
        expect(failed.statusCode).toBe(500);
        expect(failed.json().error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected internal server error occurred.' });
      }
      expect(await snapshotOf(issueId, id, [stockMaterial])).toEqual(before);
      expect((await correctIssue(issueId, options)).statusCode).toBe(200);
    });

    it('offers "แก้ไขรายการที่บันทึกผิด" on the page only to a holder of material-issue:record while the Material Issue is not voided, failing closed', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { issueId } = await issuedFor(requestable, stockMaterial, '5', '2');
      const admin = await api.actor('admin_issue_correct_page', 'ADMINISTRATOR');

      expect(await materialIssueOf(issueId)).toMatchObject({ can_correct: true });
      expect(await materialIssueOf(issueId, admin)).toMatchObject({ can_correct: false });
      expect(await withCapabilityAnswer(api.app, 'material-issue:record', async () => false, () => materialIssueOf(issueId))).toMatchObject({ can_correct: false });
      expect((await voidIssue(issueId, { version: 1 })).statusCode).toBe(200);
      expect(await materialIssueOf(issueId)).toMatchObject({ can_correct: false });
    });
  });

  describe('Reads after a correction, derived and nothing stored (R11, Q15)', () => {
    // What the Material Request page, its Requested Items and both lists' state filters say of the Material Request `id`.
    const FILTERS = ['pending', 'decided', 'partly_issued', 'issue_complete', 'denied', 'cancelled'];
    const statesOf = async (id: string) => {
      const page = await requestOf(id, officer);
      const filtered: Record<string, string[]> = {};
      for (const [url, actor] of [
        ['/material-requests', officer],
        ['/my-material-requests', requester],
      ] as [string, Actor][]) {
        for (const filter of FILTERS) {
          const rows = (await api.get(actor, `${url}?state=${filter}&limit=100`)).json().items.filter((found: any) => found.id === id);
          if (rows.length > 0) {
            (filtered[url] ??= []).push(filter);
          }
        }
      }
      return {
        state: page.state,
        own_state: (await requestOf(id, requester)).state,
        items: page.requested_items.map(({ state, issued_quantity, remaining_to_issue }: any) => ({ state, issued_quantity, remaining_to_issue })),
        filtered,
      };
    };
    const filteredAs = (filter: string) => ({ '/material-requests': [filter], '/my-material-requests': [filter] });

    it('moves the Requested Items and the Material Request between จ่ายบางส่วน and จ่ายเสร็จแล้ว on the page and in both lists\' filters, and not back after a Cancelled remainder', async () => {
      const paper = await requestableIn(ream);
      const pens = await requestableIn(ream);
      const sheets = await stocked(paper, '10');
      const pen = await stocked(pens, '10');
      const { material_request_id: id } = await created([item(paper, '5'), item(pens, '2')]);
      const [paperItem, pensItem] = (await requestOf(id)).requested_items.map(({ id: found }: any) => found as string);
      expect((await allow(id, paperItem, [[sheets, '5']])).statusCode).toBe(200);
      expect((await allow(id, pensItem, [[pen, '2']])).statusCode).toBe(200);
      const { material_issue_id: issueId } = await issued(id, [[paperItem, sheets, '5']]);
      const lineId = (await materialIssueOf(issueId)).lines[0].id as string;
      expect(await statesOf(id)).toEqual({
        state: 'PARTLY_ISSUED',
        own_state: 'PARTLY_ISSUED',
        items: [
          { state: 'ISSUE_COMPLETE', issued_quantity: '5', remaining_to_issue: '0' },
          { state: 'ALLOWED', issued_quantity: '0', remaining_to_issue: '2' },
        ],
        filtered: filteredAs('partly_issued'),
      });

      expect((await correctIssue(issueId, { addedLines: [[pensItem, pen, ream, '2']], version: 1 })).statusCode).toBe(200);
      expect(await statesOf(id)).toEqual({
        state: 'ISSUE_COMPLETE',
        own_state: 'ISSUE_COMPLETE',
        items: [
          { state: 'ISSUE_COMPLETE', issued_quantity: '5', remaining_to_issue: '0' },
          { state: 'ISSUE_COMPLETE', issued_quantity: '2', remaining_to_issue: '0' },
        ],
        filtered: filteredAs('issue_complete'),
      });
      const listed = (await api.get(officer, '/material-issues?limit=100')).json().items.find(({ id: found }: any) => found === issueId);
      expect(listed).toMatchObject({ is_voided: false, line_count: 2 });

      expect((await correctIssue(issueId, { lines: [[lineId, sheets, ream, '3']], version: 2 })).statusCode).toBe(200);
      expect(await statesOf(id)).toEqual({
        state: 'PARTLY_ISSUED',
        own_state: 'PARTLY_ISSUED',
        items: [
          { state: 'PARTLY_ISSUED', issued_quantity: '3', remaining_to_issue: '2' },
          { state: 'ISSUE_COMPLETE', issued_quantity: '2', remaining_to_issue: '0' },
        ],
        filtered: filteredAs('partly_issued'),
      });

      expect((await cancelItem(id, paperItem, { note: 'ไม่ต้องการแล้ว' })).statusCode).toBe(200);
      expect((await correctIssue(issueId, { lines: [[lineId, sheets, ream, '2']], version: 3 })).statusCode).toBe(200);
      expect(await statesOf(id)).toEqual({
        state: 'ISSUE_COMPLETE',
        own_state: 'ISSUE_COMPLETE',
        items: [
          { state: 'ISSUE_COMPLETE', issued_quantity: '2', remaining_to_issue: '0' },
          { state: 'ISSUE_COMPLETE', issued_quantity: '2', remaining_to_issue: '0' },
        ],
        filtered: filteredAs('issue_complete'),
      });
    });

    it('counts Awaiting Issue by what each Stock Material hands over as corrected', async () => {
      const requestable = await requestableIn(ream);
      const planned = await stocked(requestable, '10');
      const other = await stocked(requestable, '10');
      const { material_request_id: id } = await created([item(requestable, '10')]);
      const itemId = (await requestOf(id)).requested_items[0].id as string;
      expect((await allow(id, itemId, [[planned, '5'], [other, '5']])).statusCode).toBe(200);
      const { material_request_id: pendingId } = await created([item(requestable, '1')]);
      const pendingItem = (await requestOf(pendingId)).requested_items[0].id as string;
      const awaiting = async () => {
        const res = await api.get(officer, `/material-requests/${pendingId}/requested-items/${pendingItem}/decision-context`);
        expect(res.statusCode, res.body).toBe(200);
        const of = (stockMaterial: string) => res.json().compatible_stock_materials.find(({ stock_material_id: found }: any) => found === stockMaterial).awaiting_issue;
        return { planned: of(planned), other: of(other) };
      };
      const { material_issue_id: issueId } = await issued(id, [[itemId, planned, '5']]);
      const lineId = (await materialIssueOf(issueId)).lines[0].id as string;
      expect(await awaiting()).toEqual({ planned: '0', other: '5' });

      expect((await correctIssue(issueId, { lines: [[lineId, planned, ream, '3']], version: 1 })).statusCode).toBe(200);
      expect(await awaiting()).toEqual({ planned: '2', other: '5' });

      expect((await correctIssue(issueId, { lines: [[lineId, other, ream, '3']], version: 2 })).statusCode).toBe(200);
      expect(await awaiting()).toEqual({ planned: '5', other: '2' });
    });

    it('shows the Requester the Material Issue as corrected and the entry naming it, without the reason', async () => {
      const requestable = await requestableIn(ream);
      const planned = await stocked(requestable, '10');
      const other = await stocked(requestable, '10');
      const { id, itemId, issueId, issueNumber, lineId } = await issuedFor(requestable, planned, '5', '3');
      expect((await correctIssue(issueId, { lines: [[lineId, other, ream, '2']], reason: 'จ่ายผิดยี่ห้อ', header: { recipient_name: 'สมหญิง' }, version: 1 })).statusCode).toBe(200);

      const own = await requestOf(id, requester);

      expect(own.material_issues).toEqual([
        {
          issue_number: issueNumber,
          issue_date: issueDay(),
          recipient_name: 'สมหญิง',
          is_voided: false,
          lines: [{ requested_item_id: itemId, stock_material_name: (await materials.materialOf(other)).name, quantity: '2', unit: { unit_id: ream, name: 'รีม' }, is_voided: false }],
        },
      ]);
      expect(own.history.at(-1)).toMatchObject({ kind: 'MATERIAL_ISSUE_CORRECTED', requested_item_ids: [itemId], issue_number: issueNumber, note: null });
      expect(JSON.stringify(own)).not.toContain('จ่ายผิดยี่ห้อ');
    });
  });
});
