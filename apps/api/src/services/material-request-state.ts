// F009-T4 (#206): the one SQL source of the states of a Requested Item and a Material Request (#202 Q13, P10;
// CODING_STANDARDS, "A derived condition has one SQL source"). The lists, the page, the Pending count and every write
// read it. F011-T2 (#272): it also gives a Requested Item's Allowed Quantity and whether it is ให้จ่ายบางส่วน (#270 P3).
// A leaf of the Material Request module: it imports nothing.

// The states a Requested Item takes: Pending (รอพิจารณา) until a Decision or a Cancel; ให้จ่าย or ไม่ให้จ่าย by its
// current Decision (F011-T1, F011-T2, #270 Q12); Cancelled (ยกเลิกแล้ว). Feature 012 adds its own.
export const REQUESTED_ITEM_STATES = ['PENDING', 'ALLOWED', 'DENIED', 'CANCELLED'] as const;
export type RequestedItemState = (typeof REQUESTED_ITEM_STATES)[number];

// The states a Material Request takes, from its Requested Items: Pending (รอพิจารณา), พิจารณาแล้ว once none is Pending
// and any is ให้จ่าย, ไม่ให้จ่าย, Cancelled (ยกเลิกแล้ว) (#270 Q12).
export const MATERIAL_REQUEST_STATES = ['PENDING', 'DECIDED', 'DENIED', 'CANCELLED'] as const;
export type MaterialRequestState = (typeof MATERIAL_REQUEST_STATES)[number];

// The states in which a Requested Item can be Cancelled (#270 Q14, P11): Pending and ให้จ่าย; Feature 012 narrows it
// once something is issued. A Requested Item that is ไม่ให้จ่าย has nothing to withdraw.
export const CANCELLABLE_STATES: readonly RequestedItemState[] = ['PENDING', 'ALLOWED'];

// The states in which a Requested Item's Decision can be revised (F011-T4, #270 Q13): ให้จ่าย and ไม่ให้จ่าย. A Pending one
// has none, and a Cancelled one is never decided again (Q14).
export const REVISABLE_STATES: readonly RequestedItemState[] = ['ALLOWED', 'DENIED'];

/**
 * SQL giving the id of the current Decision of the Requested Item joined as `item`: its highest number (#270 P1). The
 * states, the Allowed Quantity and the page's Decision all name it through this one source.
 */
export const currentDecision = (item: string): string =>
  `(SELECT cd.id FROM requested_item_decisions cd WHERE cd.requested_item_id = ${item}.id ORDER BY cd.number DESC LIMIT 1)`;

/**
 * SQL giving the state of the Requested Item joined as `item` (#270 P3): Cancelled when it has a Cancel; otherwise
 * Pending when it has no Decision; otherwise ให้จ่าย when its current Decision has a Planned Allocation, else ไม่ให้จ่าย.
 */
export const requestedItemState = (item: string): string =>
  `(CASE WHEN ${item}.cancelled_at IS NOT NULL THEN 'CANCELLED'
         WHEN NOT EXISTS (SELECT 1 FROM requested_item_decisions rd WHERE rd.requested_item_id = ${item}.id) THEN 'PENDING'
         WHEN EXISTS (SELECT 1 FROM planned_allocations pa WHERE pa.decision_id = ${currentDecision(item)}) THEN 'ALLOWED'
         ELSE 'DENIED' END)`;

/**
 * SQL giving the state of the Material Request joined as `request`, from its Requested Items, in this order (#270
 * Q12): Pending while any is Pending; otherwise Cancelled when every one is; otherwise พิจารณาแล้ว when any is ให้จ่าย;
 * otherwise ไม่ให้จ่าย.
 */
export const materialRequestState = (request: string): string =>
  `(SELECT CASE WHEN bool_or(si.state = 'PENDING') THEN 'PENDING' WHEN bool_and(si.state = 'CANCELLED') THEN 'CANCELLED'
                WHEN bool_or(si.state = 'ALLOWED') THEN 'DECIDED' ELSE 'DENIED' END
    FROM (SELECT ${requestedItemState('i')} AS state FROM requested_items i WHERE i.material_request_id = ${request}.id) si)`;

/**
 * SQL giving the Allowed Quantity of the Decision whose id is `decision`, in its Requested Item's Request Unit: the sum of
 * its Planned Allocations, null when it has none (#270 P1, P3). F011-T4 (#274): an earlier Decision's too.
 */
export const decisionAllowedQuantity = (decision: string): string => `(SELECT sum(pa.quantity) FROM planned_allocations pa WHERE pa.decision_id = ${decision})`;

/** SQL giving the Allowed Quantity of the Requested Item joined as `item`: its current Decision's (#270 P1, P3). */
export const allowedQuantity = (item: string): string => decisionAllowedQuantity(currentDecision(item));

/**
 * SQL that holds when the Decision whose id is `decision`, of the Requested Item joined as `item`, is ให้จ่ายบางส่วน: its
 * Allowed Quantity below what the Requested Item asked (#270 P3).
 */
export const decisionPartiallyAllowed = (decision: string, item: string): string => `COALESCE(${decisionAllowedQuantity(decision)} < ${item}.requested_quantity, false)`;

/** SQL that holds when the Requested Item joined as `item` is ให้จ่ายบางส่วน: by its current Decision (#270 P3). */
export const partiallyAllowed = (item: string): string => decisionPartiallyAllowed(currentDecision(item), item);
