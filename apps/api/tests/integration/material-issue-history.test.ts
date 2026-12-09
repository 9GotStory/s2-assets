import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialIssueHelpers } from './support/material-issue-helpers.ts';
import { materialReceiptHelpers } from './support/material-receipt-helpers.ts';
import { materialRequestHelpers } from './support/material-request-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';

const DAY = 86_400_000;

// F013-T1 (#333 R2, #332 P1): from 0038 a Material Issue has a version and a history as a Material Receipt has, one entry
// per version from the first; its record writes the RECORDED entry at version 1 with the facts the migration gives an
// earlier one (material-return-migration.test.ts), names as they are when it is recorded, and each Issue Line keeps its
// Stock Movement in effect.
describe('Material Issue history from 0038 (Seam A - F013-T1)', () => {
  let api: ApiHarness;
  let requester: Actor;
  let officer: Actor;
  let readonly: Actor;
  let ream: string;
  let sheet: string;
  const clock = () => new Date(Date.now() + 10 * DAY);
  const today = () => bangkokDate(clock());

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const { item, created, requestOf, allow } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
  const { requestableIn, add } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));
  const receipts = materialReceiptHelpers(() => ({ api, officer, reader: readonly }));
  const { issued } = materialIssueHelpers(() => ({ api, officer, issueDate: today() }));

  beforeAll(async () => {
    api = await startApiHarness({ clock });
    requester = await api.actor('t1_history_requester', 'REQUESTER');
    officer = await api.actor('t1_history_officer', 'SUPPLY_OFFICER');
    readonly = await api.actor('t1_history_reader', 'READ_ONLY');
    ream = await materials.unitNamed('รีม (ประวัติ)');
    sheet = await materials.unitNamed('แผ่น (ประวัติ)');
  }, 180_000);

  afterAll(async () => {
    await api?.close();
  });

  it('records a Material Issue at version 1 with its RECORDED entry and each Issue Line with its Stock Movement (R2)', async () => {
    const requestable = await requestableIn(ream, 'กระดาษ (ประวัติ)', { wholeNumberOnly: false });
    const stockMaterial = await materials.created({
      name: 'กระดาษถ่ายเอกสาร (ประวัติ)',
      base_unit: { unit_id: sheet, whole_number_only: false },
      alternate_units: [{ unit_id: ream, conversion_factor: '500', whole_number_only: false }],
    });
    expect((await add(requestable, stockMaterial)).statusCode).toBe(200);
    await receipts.received([receipts.line(stockMaterial, sheet, '5000')]);
    const { material_request_id: id } = await created([item(requestable, '3')]);
    const itemId = (await requestOf(id)).requested_items[0].id as string;
    expect((await allow(id, itemId, [[stockMaterial, '3']])).statusCode).toBe(200);

    const { material_issue_id: issueId, issue_number: issueNumber } = await issued(id, [[itemId, stockMaterial, '250', sheet]], { extra: { recipient_name: 'สมศรี', note: 'จ่ายหน้าห้อง' } });

    const stored = await api.pool.query(
      `SELECT mi.version, mi.is_voided, l.id AS line_id, l.is_voided AS line_voided, l.stock_movement_id, sm.id AS movement_id
       FROM material_issues mi JOIN material_issue_lines l ON l.material_issue_id = mi.id JOIN stock_movements sm ON sm.material_issue_line_id = l.id
       WHERE mi.id = $1`,
      [issueId]
    );
    expect(stored.rows).toHaveLength(1);
    const [row] = stored.rows;
    expect(row).toMatchObject({ version: 1, is_voided: false, line_voided: false, stock_movement_id: row.movement_id });
    const history = await api.pool.query('SELECT version, kind, facts, reason, recorded_by FROM material_issue_history WHERE material_issue_id = $1', [issueId]);
    expect(history.rows).toEqual([
      {
        version: 1,
        kind: 'RECORDED',
        facts: {
          issue_number: issueNumber,
          issue_date: today(),
          recipient_name: 'สมศรี',
          note: 'จ่ายหน้าห้อง',
          lines: [
            {
              line_id: row.line_id,
              position: 0,
              requested_item_id: itemId,
              stock_material: { id: stockMaterial, name: 'กระดาษถ่ายเอกสาร (ประวัติ)' },
              quantity: '250',
              unit: { id: sheet, name: 'แผ่น (ประวัติ)' },
              base_unit: { id: sheet, name: 'แผ่น (ประวัติ)' },
              conversion_factor: '1',
              base_quantity: '250',
              request_unit_quantity: '0.5',
              request_unit_conversion_factor: '500',
            },
          ],
        },
        reason: null,
        recorded_by: officer.id,
      },
    ]);
  });
});
