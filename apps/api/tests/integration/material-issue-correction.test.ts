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
  // The application's today runs ten days after the real one, so an Issue Date may move either way.
  const clock = () => new Date(Date.now() + 10 * DAY);
  const today = () => bangkokDate(clock());
  const daysBefore = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) - days * DAY).toISOString().slice(0, 10);
  const issueDay = () => daysBefore(today(), 8);

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const { item, created, requestOf, allow } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
  const { requestableIn, add } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));
  const receipts = materialReceiptHelpers(() => ({ api, officer, reader: readonly }));
  const { issued, materialIssueOf, correctIssue } = materialIssueHelpers(() => ({ api, officer, issueDate: issueDay() }));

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

  beforeAll(async () => {
    api = await startApiHarness({ clock });
    requester = await api.actor('requester_issue_correct', 'REQUESTER');
    officer = await api.actor('officer_issue_correct', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_issue_correct', 'READ_ONLY');
    ream = await materials.unitNamed('รีม');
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
  });
});
