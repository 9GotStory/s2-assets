// F009-T4 (#206): the one SQL source of the states of a Requested Item and a Material Request (#202 Q13, P10;
// CODING_STANDARDS, "A derived condition has one SQL source"). The lists, the page, the Pending count and every write
// read it. F011-T2 (#272): it also gives a Requested Item's Allowed Quantity and whether it is ให้จ่ายบางส่วน (#270 P3).
// F012-T1 (#305): Issued Quantity, Remaining-to-Issue and the two states of a hand-over (#304 P4, Q15, Q16). A leaf of
// the Material Request module: it imports only the Material Issue module's leaf of the sums.
import { hasMaterialIssue, issuedQuantity } from './material-issue-issued-quantity.ts';

// The states a Requested Item takes: Pending (รอพิจารณา) until a Decision or a Cancel; ให้จ่าย or ไม่ให้จ่าย by its
// current Decision (F011-T1, F011-T2, #270 Q12); Cancelled (ยกเลิกแล้ว). F012-T1 (#304 Q15, Q23): จ่ายบางส่วน (Partly
// Issued) and จ่ายเสร็จแล้ว (Issue Complete) once something is issued.
export const REQUESTED_ITEM_STATES = ['PENDING', 'ALLOWED', 'DENIED', 'PARTLY_ISSUED', 'ISSUE_COMPLETE', 'CANCELLED'] as const;
export type RequestedItemState = (typeof REQUESTED_ITEM_STATES)[number];

// The states a Material Request takes, from its Requested Items: Pending (รอพิจารณา), พิจารณาแล้ว once none is Pending
// and any is ให้จ่าย, ไม่ให้จ่าย, Cancelled (ยกเลิกแล้ว) (#270 Q12). F012-T1 (#304 Q16): จ่ายบางส่วน and จ่ายเสร็จแล้ว.
export const MATERIAL_REQUEST_STATES = ['PENDING', 'DECIDED', 'PARTLY_ISSUED', 'ISSUE_COMPLETE', 'DENIED', 'CANCELLED'] as const;
export type MaterialRequestState = (typeof MATERIAL_REQUEST_STATES)[number];

// F012-T1 (#304 Q16, P4): the states in which a Requested Item has Remaining-to-Issue, which a Material Issue hands out
// against: ให้จ่าย with nothing issued yet, and จ่ายบางส่วน.
export const ISSUABLE_STATES: readonly RequestedItemState[] = ['ALLOWED', 'PARTLY_ISSUED'];

// The states in which a Requested Item can be Cancelled (#270 Q14, P11): Pending and ให้จ่าย. A Requested Item that is
// ไม่ให้จ่าย has nothing to withdraw. F012-T5 (#304 Q17; #309 R2): จ่ายบางส่วน too, whose Cancel withdraws its
// remainder; one that is จ่ายเสร็จแล้ว has none left.
export const CANCELLABLE_STATES: readonly RequestedItemState[] = ['PENDING', 'ALLOWED', 'PARTLY_ISSUED'];

// The states in which a Requested Item's Decision can be revised (F011-T4, #270 Q13): ให้จ่าย and ไม่ให้จ่าย. A Pending one
// has none, and a Cancelled one is never decided again (Q14). F012-T4 (#304 Q9, Q15; #308 R1): จ่ายบางส่วน and
// จ่ายเสร็จแล้ว too, never below the Issued Quantity. F012-T5 (#309 R2): not one whose remainder was Cancelled (Q17),
// which `isRevisable` adds.
export const REVISABLE_STATES: readonly RequestedItemState[] = ['ALLOWED', 'DENIED', 'PARTLY_ISSUED', 'ISSUE_COMPLETE'];

/** Whether a Requested Item in `state`, its remainder Cancelled when `remainderIsCancelled`, may be revised (#309 R2). */
export const isRevisable = (state: RequestedItemState, remainderIsCancelled: boolean): boolean => REVISABLE_STATES.includes(state) && !remainderIsCancelled;

/**
 * SQL giving the id of the current Decision of the Requested Item joined as `item`: its highest number (#270 P1). The
 * states, the Allowed Quantity and the page's Decision all name it through this one source.
 */
export const currentDecision = (item: string): string =>
  `(SELECT cd.id FROM requested_item_decisions cd WHERE cd.requested_item_id = ${item}.id ORDER BY cd.number DESC LIMIT 1)`;

/**
 * SQL holding when the Requested Item joined as `item` had its remainder Cancelled (ยกเลิกส่วนที่เหลือ, #304 Q15, Q17;
 * #309 R1): it has a Cancel and Issue Lines in effect. Every Issue Line counts above 0 in the Request Unit (0037's
 * CHECK), so having Issue Lines in effect is an Issued Quantity above 0. F013-T6 (#338 R8, #332 Q15): once every one is
 * voided it has none, and reads ยกเลิกแล้ว (#309 S6: derived).
 */
export const remainderCancelled = (item: string): string => `(${item}.cancelled_at IS NOT NULL AND ${issuedQuantity(item)} > 0)`;

/**
 * SQL giving the Remaining-to-Issue (ค้างจ่าย) of the Requested Item joined as `item`, in its Request Unit (#304 P4,
 * MRQ-35): the Allowed Quantity of its current Decision less its Issued Quantity; 0 once its remainder was Cancelled
 * (Q17); null while it is Pending, ไม่ให้จ่าย or Cancelled with nothing issued.
 */
export const remainingToIssue = (item: string): string =>
  `(CASE WHEN ${item}.cancelled_at IS NULL THEN ${decisionAllowedQuantity(currentDecision(item))} - ${issuedQuantity(item)}
         WHEN ${remainderCancelled(item)} THEN 0 END)`;

/**
 * SQL giving the state of the Requested Item joined as `item` (#270 P3, #304 P4), first match wins: Cancelled when it
 * has a Cancel and nothing issued; Pending when it has no Decision; once something is issued, จ่ายบางส่วน while
 * Remaining-to-Issue is left, else จ่ายเสร็จแล้ว, its remainder Cancelled or issued in full (#309 R1); otherwise ให้จ่าย
 * when its current Decision has a Planned Allocation, else ไม่ให้จ่าย.
 */
export const requestedItemState = (item: string): string =>
  `(CASE WHEN ${item}.cancelled_at IS NOT NULL AND ${issuedQuantity(item)} = 0 THEN 'CANCELLED'
         WHEN NOT EXISTS (SELECT 1 FROM requested_item_decisions rd WHERE rd.requested_item_id = ${item}.id) THEN 'PENDING'
         WHEN ${issuedQuantity(item)} > 0 THEN (CASE WHEN ${remainingToIssue(item)} > 0 THEN 'PARTLY_ISSUED' ELSE 'ISSUE_COMPLETE' END)
         WHEN EXISTS (SELECT 1 FROM planned_allocations pa WHERE pa.decision_id = ${currentDecision(item)}) THEN 'ALLOWED'
         ELSE 'DENIED' END)`;

/**
 * SQL giving the state of the Material Request joined as `request`, from its Requested Items, first match wins (#270
 * Q12, #304 Q16): Pending while any is Pending; Cancelled when every one is; while any has Remaining-to-Issue (ให้จ่าย
 * or จ่ายบางส่วน), พิจารณาแล้ว with no Material Issue yet, else จ่ายบางส่วน; จ่ายเสร็จแล้ว when any is; otherwise ไม่ให้จ่าย.
 */
export const materialRequestState = (request: string): string =>
  `(SELECT CASE WHEN bool_or(si.state = 'PENDING') THEN 'PENDING' WHEN bool_and(si.state = 'CANCELLED') THEN 'CANCELLED'
                WHEN bool_or(si.state IN (${ISSUABLE_STATES.map((state) => `'${state}'`).join(', ')})) THEN (CASE WHEN ${hasMaterialIssue(request)} THEN 'PARTLY_ISSUED' ELSE 'DECIDED' END)
                WHEN bool_or(si.state = 'ISSUE_COMPLETE') THEN 'ISSUE_COMPLETE' ELSE 'DENIED' END
    FROM (SELECT ${requestedItemState('i')} AS state FROM requested_items i WHERE i.material_request_id = ${request}.id) si)`;

/**
 * SQL giving the Allowed Quantity of the Decision whose id is `decision`, in its Requested Item's Request Unit: the sum of
 * its Planned Allocations, null when it has none (#270 P1, P3). F011-T4 (#274): an earlier Decision's too.
 */
export const decisionAllowedQuantity = (decision: string): string => `(SELECT sum(pa.quantity) FROM planned_allocations pa WHERE pa.decision_id = ${decision})`;

/**
 * SQL that holds when the Decision whose id is `decision`, of the Requested Item joined as `item`, is ให้จ่ายบางส่วน: its
 * Allowed Quantity below what the Requested Item asked (#270 P3).
 */
export const decisionPartiallyAllowed = (decision: string, item: string): string => `COALESCE(${decisionAllowedQuantity(decision)} < ${item}.requested_quantity, false)`;
