import type pg from 'pg';
import { bangkokDate } from './assignment.service.ts';
import { joinUnitEntry } from './catalog-list-entries.ts';
import { issuedQuantity } from './material-issue-issued-quantity.ts';
import { currentDecision, decisionAllowedQuantity, remainingToIssue, requestedItemState, type RequestedItemState } from './material-request-state.ts';
import { joinStockMaterial } from './stock-material-joins.ts';

// F012-T1 (#305): the read the Material Issue module asks the Material Request module through for what a Material Issue
// hands out against (#304 P4, P5; CODING_STANDARDS, "A feature's code gets its own files"): each Requested Item's state,
// Issued Quantity and Remaining-to-Issue from the one SQL source, and its current Decision with its plan.

// A Planned Allocation of the current Decision: its Stock Material and its quantity in the Request Unit (#270 P2).
export interface PlannedEntryForIssue {
  stock_material_id: string;
  quantity: string;
}

// A Requested Item as a Material Issue reads it. Quantities are decimal strings without trailing zeros, in the Request
// Unit.
export interface RequestedItemForIssue {
  id: string;
  position: number;
  requestable_material_id: string;
  requested_quantity: string;
  request_unit: { unit_id: string; name: string };
  state: RequestedItemState;
  // The current Decision, null while it is Pending (MRQ-36).
  decision_id: string | null;
  allowed_quantity: string | null;
  issued_quantity: string;
  remaining_to_issue: string | null;
  // The current Decision's plan, empty for ไม่ให้จ่าย and while Pending.
  planned_allocations: PlannedEntryForIssue[];
}

/**
 * The Requested Items of the Material Request `requestId`, in the order asked, as a Material Issue reads them. It takes no
 * lock: the write reads it in a statement after its Material Request lock, which every write of a Requested Item's
 * state takes (#304 P5); the form reads it in its snapshot.
 */
export async function requestedItemsForIssue(client: pg.PoolClient, requestId: string): Promise<RequestedItemForIssue[]> {
  const items = await client.query(
    `SELECT i.id, i.position, i.requestable_material_id, trim_scale(i.requested_quantity)::text AS requested_quantity, ru.id AS request_unit_id, ru.name AS request_unit_name,
            ${requestedItemState('i')} AS state, ${currentDecision('i')} AS decision_id,
            trim_scale(${decisionAllowedQuantity(currentDecision('i'))})::text AS allowed_quantity,
            trim_scale(${issuedQuantity('i')})::text AS issued_quantity, trim_scale(${remainingToIssue('i')})::text AS remaining_to_issue
     FROM requested_items i
     ${joinUnitEntry('ru', 'i.request_unit_id')}
     WHERE i.material_request_id = $1
     ORDER BY i.position ASC`,
    [requestId]
  );
  const plans = await client.query(
    `SELECT pa.decision_id, pa.stock_material_id, trim_scale(pa.quantity)::text AS quantity
     FROM planned_allocations pa
     ${joinStockMaterial('s', 'pa.stock_material_id')}
     WHERE pa.decision_id = ANY($1::uuid[])
     ORDER BY lower(s.name) ASC, s.id ASC`,
    [items.rows.map(({ decision_id }: any) => decision_id).filter((id: string | null) => id !== null)]
  );
  return items.rows.map((row: any) => ({
    id: row.id,
    position: row.position,
    requestable_material_id: row.requestable_material_id,
    requested_quantity: row.requested_quantity,
    request_unit: { unit_id: row.request_unit_id, name: row.request_unit_name },
    state: row.state,
    decision_id: row.decision_id,
    allowed_quantity: row.allowed_quantity,
    issued_quantity: row.issued_quantity,
    remaining_to_issue: row.remaining_to_issue,
    planned_allocations: plans.rows
      .filter(({ decision_id }: any) => decision_id === row.decision_id)
      .map(({ stock_material_id, quantity }: any) => ({ stock_material_id, quantity })),
  }));
}

// The Material Request as a Material Issue reads it: its Request Number, its version, and the Thai calendar day it was
// made, before which no Material Issue is dated (#304 Q4).
export interface MaterialRequestForIssue {
  request_number: string;
  version: number;
  request_date: string;
}

/** The Material Request `requestId` as a Material Issue reads it, or null when there is none. */
export async function materialRequestForIssue(client: pg.PoolClient, requestId: string): Promise<MaterialRequestForIssue | null> {
  const res = await client.query('SELECT m.request_number::text, m.version, m.recorded_at FROM material_requests m WHERE m.id = $1', [requestId]);
  const row = res.rows[0];
  return row ? { request_number: row.request_number, version: row.version, request_date: bangkokDate(row.recorded_at) } : null;
}
