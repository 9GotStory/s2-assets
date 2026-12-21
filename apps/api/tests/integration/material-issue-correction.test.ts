import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialIssueHelpers } from './support/material-issue-helpers.ts';
import { materialReceiptHelpers } from './support/material-receipt-helpers.ts';
import { materialRequestHelpers } from './support/material-request-helpers.ts';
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
  const { item, created, requestOf, allow, reviseAllow } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
  const { requestableIn, add } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));
  const receipts = materialReceiptHelpers(() => ({ api, officer, reader: readonly }));
  const { issued, materialIssueOf, correctIssue, voidIssue } = materialIssueHelpers(() => ({ api, officer, issueDate: issueDay() }));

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
});
