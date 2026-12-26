import type { JourneyStack } from './journey-stack.ts';
import { daysAgo, retry } from './refusal-journey.ts';
import { MaterialIssueService } from '../../../../api/src/services/material-issue.service.ts';
import { MaterialRequestDecisionService } from '../../../../api/src/services/material-request-decision.service.ts';
import { MaterialRequestService } from '../../../../api/src/services/material-request.service.ts';
import { OpeningBalanceService } from '../../../../api/src/services/opening-balance.service.ts';
import { RequestableMaterialService } from '../../../../api/src/services/requestable-material.service.ts';
import { StockMaterialService } from '../../../../api/src/services/stock-material.service.ts';

// What a journey on material handed out needs before it: Stock Materials with stock, a Requestable Material with its
// Compatible Stock Materials, a Material Request and its Decisions (#369, #370). `reamId` is the Unit รีม, `packId` ห่อ.
export const materialRecords = ({ pool, officerUserId, requesterUserId, reamId, packId }: { pool: JourneyStack['pool']; officerUserId: string; requesterUserId: string; reamId: string; packId: string }) => ({
  // A Stock Material named `name` counted in รีม, and in ห่อ of half a รีม: its id.
  inReams: async (name: string) =>
    (
      await new StockMaterialService({ db: pool }).create(
        officerUserId,
        { name, base_unit: { unit_id: reamId, whole_number_only: false }, alternate_units: [{ unit_id: packId, conversion_factor: '0.5', whole_number_only: false }] },
        retry()
      )
    ).stock_material_id,

  // The Opening Balance of `asOfDate` holding `quantity` of `material` in `unit`, confirmed: its id and number.
  holding: async (material: string, quantity: string, asOfDate = daysAgo(10), unit = reamId) => {
    const balances = new OpeningBalanceService({ db: pool });
    const { opening_balance_id: id } = await balances.create(
      officerUserId,
      { as_of_date: asOfDate, source: 'สมุดคุมวัสดุ', lines: [{ stock_material_id: material, unit_id: unit, quantity }] },
      retry()
    );
    const { opening_balance_number: number } = await balances.confirm(officerUserId, id, { expected_version: 1 }, retry());
    return { id, number };
  },

  // A Requestable Material named `name`, counted in รีม, with `materials` as its Compatible Stock Materials: its id, and
  // what ends the last of them.
  requestable: async (name: string, wholeNumberOnly: boolean, materials: string[]) => {
    const requestables = new RequestableMaterialService({ db: pool });
    const { requestable_material_id: id } = await requestables.create(officerUserId, { name, request_unit_id: reamId, whole_number_only: wholeNumberOnly }, retry());
    for (const [index, material] of materials.entries()) {
      await requestables.addCompatibleStockMaterial(officerUserId, id, { stock_material_id: material, expected_version: index + 1 }, retry());
    }
    const endLast = () => requestables.endCompatibleStockMaterial(officerUserId, id, materials.at(-1)!, { expected_version: materials.length + 1 }, retry());
    return { id, endLast };
  },

  // The Requester's Material Request of 10 รีม of each of `requestables`: its id and its Requested Items' ids.
  requestOf: async (...requestables: string[]) => {
    const { material_request_id: id } = await new MaterialRequestService({ db: pool }).create(
      requesterUserId,
      { requested_items: requestables.map((requestable_material_id) => ({ requestable_material_id, requested_quantity: '10' })) },
      retry()
    );
    const itemIds = (await pool.query('SELECT id FROM requested_items WHERE material_request_id = $1 ORDER BY position', [id])).rows.map((row) => row.id as string);
    return { id, itemIds };
  },

  // ให้จ่าย on the Requested Item `itemId` at `version`: `plan` gives each Stock Material's quantity in รีม.
  allow: (requestId: string, itemId: string, version: number, plan: Record<string, string>, reason: string) =>
    new MaterialRequestDecisionService({ db: pool }).decide(
      officerUserId,
      requestId,
      itemId,
      { expected_version: version, outcome: 'ALLOWED', planned_allocations: Object.entries(plan).map(([stock_material_id, quantity]) => ({ stock_material_id, quantity })), reason },
      { mayCancelAs: null, mayDecide: true, mayViewPlan: true, mayIssue: true },
      retry()
    ),
});

// A Material Issue of `date` handing out `quantities` in รีม, by Stock Material, on a Material Request made 7 days ago and
// allowed `allowed` of the first of them: its id and number, its lines' ids and its Material Request's (#370, #371).
export const materialsHandedOut =
  ({ pool, officerUserId, records }: { pool: JourneyStack['pool']; officerUserId: string; records: ReturnType<typeof materialRecords> }) =>
  async (requestableId: string, allowed: string, quantities: [string, string][], date: string) => {
    const { id: requestId, itemIds } = await records.requestOf(requestableId);
    await pool.query(`UPDATE material_requests SET recorded_at = recorded_at - interval '7 days' WHERE id = $1`, [requestId]);
    await records.allow(requestId, itemIds[0], 1, { [quantities[0][0]]: allowed }, 'ให้ตามที่มี');
    const { material_issue_id: issueId, issue_number: issueNumber } = await new MaterialIssueService({ db: pool }).record(
      officerUserId,
      requestId,
      { expected_version: 2, issue_date: date, lines: quantities.map(([material, quantity]) => ({ requested_item_id: itemIds[0], stock_material_id: material, quantity })) },
      retry()
    );
    const lineIds = (await pool.query('SELECT id FROM material_issue_lines WHERE material_issue_id = $1 ORDER BY position', [issueId])).rows.map((row) => row.id as string);
    return { requestId, issueId, issueNumber, lineIds };
  };
