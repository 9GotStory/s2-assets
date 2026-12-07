// F011-T5 (#275): the one SQL source of a Stock Material's Awaiting Issue (รอจ่าย, #270 P3; CODING_STANDARDS, "A
// derived condition has one SQL source"). A leaf beside material-request-state.ts: the decide form reads it, and nothing
// checks it (MRQ-21, MSL-08, MC-19, Q7, Q15). F012-T6 (#310): it subtracts what was issued (#304 Q18, P4), read through
// the Material Issue module's leaf of the sums, the only other module it imports.
import { issuedQuantityOf } from './material-issue-issued-quantity.ts';
import { ISSUABLE_STATES, currentDecision, remainingToIssue, requestedItemState } from './material-request-state.ts';

/**
 * SQL giving the Awaiting Issue of the Stock Material whose id is `stockMaterial`, in its Base Unit whose id is
 * `baseUnit`, leaving out the Requested Item whose id is `exceptItem` (#270 P3, Q15): over the Planned Allocations of
 * the current Decision of every other Requested Item with Remaining-to-Issue (ISSUABLE_STATES, as the counts and the
 * Material Issue read it: ให้จ่าย or จ่ายบางส่วน; #310 review S1), the sum of the
 * lesser of (the planned quantity less what was issued of the Stock Material for that Requested Item, never below 0)
 * and its Remaining-to-Issue, both in its Request Unit, turned into the Base Unit by the Planned Allocation's Conversion
 * Snapshot (#304 Q18; #310 R1); 0 when there is none. It is exact, never rounded. Only a Planned Allocation recorded in
 * that Base Unit counts: one kept from before a Base Unit change is in a unit the sum cannot add (#275 start decision
 * SQ2).
 */
export const awaitingIssue = (stockMaterial: string, baseUnit: string, exceptItem: string): string =>
  `(SELECT COALESCE(sum(LEAST(GREATEST(pa.quantity - ${issuedQuantityOf('i', 'pa.stock_material_id')}, 0), ${remainingToIssue('i')}) * pa.conversion_factor), 0)
    FROM planned_allocations pa
    JOIN requested_item_decisions d ON d.id = pa.decision_id
    JOIN requested_items i ON i.id = d.requested_item_id
    WHERE pa.stock_material_id = ${stockMaterial} AND pa.base_unit_id = ${baseUnit} AND i.id <> ${exceptItem}
      AND d.id = ${currentDecision('i')} AND ${requestedItemState('i')} IN (${ISSUABLE_STATES.map((state) => `'${state}'`).join(', ')}))`;
