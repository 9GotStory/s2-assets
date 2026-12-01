// F009-T4 (#206): the one SQL source of the states of a Requested Item and a Material Request (#202 Q13, P10;
// CODING_STANDARDS, "A derived condition has one SQL source"). The lists, the page, the Pending count and every write
// read it. A leaf of the Material Request module: it imports nothing.

// The states a Requested Item and a Material Request take: Pending (รอพิจารณา) until a Decision or a Cancel, ไม่ให้จ่าย
// (F011-T1, #270 Q12) once decided, Cancelled (ยกเลิกแล้ว). F011-T2 adds ให้จ่าย and พิจารณาแล้ว, Feature 012 its own.
export const MATERIAL_REQUEST_STATES = ['PENDING', 'DENIED', 'CANCELLED'] as const;
export type MaterialRequestState = (typeof MATERIAL_REQUEST_STATES)[number];

// The states in which a Requested Item can be Cancelled (#270 Q14, P11): Pending; F011-T2 adds ให้จ่าย, and Feature
// 012 narrows it once something is issued. A Requested Item that is ไม่ให้จ่าย has nothing to withdraw.
export const CANCELLABLE_STATES: readonly MaterialRequestState[] = ['PENDING'];

/**
 * SQL giving the state of the Requested Item joined as `item` (#270 P3): Cancelled when it has a Cancel; otherwise
 * Pending when it has no Decision; otherwise ไม่ให้จ่าย. F011-T2 tells ให้จ่าย from its current Decision's plan.
 */
export const requestedItemState = (item: string): string =>
  `(CASE WHEN ${item}.cancelled_at IS NOT NULL THEN 'CANCELLED'
         WHEN NOT EXISTS (SELECT 1 FROM requested_item_decisions rd WHERE rd.requested_item_id = ${item}.id) THEN 'PENDING'
         ELSE 'DENIED' END)`;

/**
 * SQL giving the state of the Material Request joined as `request`, from its Requested Items, in this order (#270
 * Q12): Pending while any is Pending; otherwise Cancelled when every one is; otherwise ไม่ให้จ่าย.
 */
export const materialRequestState = (request: string): string =>
  `(SELECT CASE WHEN bool_or(si.state = 'PENDING') THEN 'PENDING' WHEN bool_and(si.state = 'CANCELLED') THEN 'CANCELLED' ELSE 'DENIED' END
    FROM (SELECT ${requestedItemState('i')} AS state FROM requested_items i WHERE i.material_request_id = ${request}.id) si)`;
