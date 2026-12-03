// F011-T5 (#275): the one SQL source of a Stock Material's Awaiting Issue (รอจ่าย, #270 P3; CODING_STANDARDS, "A
// derived condition has one SQL source"). A leaf beside material-request-state.ts, the only module it imports: the
// decide form reads it, and nothing checks it (MRQ-21, MSL-08, MC-19, Q7, Q15). Feature 012 subtracts what was issued
// (Q23).
import { currentDecision, requestedItemState } from './material-request-state.ts';

/**
 * SQL giving the Awaiting Issue of the Stock Material whose id is `stockMaterial`, in its Base Unit whose id is
 * `baseUnit`, leaving out the Requested Item whose id is `exceptItem` (#270 P3, Q15): the sum of the Base Quantities of
 * the Planned Allocations of the current Decision of every other Requested Item that is ให้จ่าย, 0 when there is none.
 * Only a Planned Allocation recorded in that Base Unit counts: one kept from before a Base Unit change is in a unit the
 * sum cannot add (#275 start decision SQ2).
 */
export const awaitingIssue = (stockMaterial: string, baseUnit: string, exceptItem: string): string =>
  `(SELECT COALESCE(sum(pa.base_quantity), 0)
    FROM planned_allocations pa
    JOIN requested_item_decisions d ON d.id = pa.decision_id
    JOIN requested_items i ON i.id = d.requested_item_id
    WHERE pa.stock_material_id = ${stockMaterial} AND pa.base_unit_id = ${baseUnit} AND i.id <> ${exceptItem}
      AND d.id = ${currentDecision('i')} AND ${requestedItemState('i')} = 'ALLOWED')`;
