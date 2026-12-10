// F012-T2 (#306): SQL another module joins to read the Material Request or the Requested Item a row names, such as a
// Material Issue on the "จ่ายวัสดุ" list and page (#304 P7; CODING_STANDARDS, "A feature's code gets its own files"). A
// leaf of the Material Request module: it imports nothing.

/**
 * JOINs, as `alias`, the Material Request whose id is the SQL expression `idExpression`, for `alias.request_number`, its
 * Requester `alias.requested_by` and the Requester's `alias.requested_by_username`.
 */
export const joinMaterialRequest = (alias: string, idExpression: string): string =>
  `JOIN (SELECT m.id, m.request_number, m.requested_by, u.username AS requested_by_username
         FROM material_requests m
         JOIN users u ON u.id = m.requested_by) ${alias} ON ${alias}.id = ${idExpression}`;

/**
 * F013-T3 (#335 R10): LEFT JOINs, as `alias`, the Material Request whose id is the SQL expression `idExpression`, as
 * `joinMaterialRequest` does; every column NULL when the expression is NULL, as for a Material Return without one.
 */
export const leftJoinMaterialRequest = (alias: string, idExpression: string): string => `LEFT ${joinMaterialRequest(alias, idExpression)}`;

/**
 * JOINs, as `alias`, the Requested Item whose id is the SQL expression `idExpression`, for its
 * `alias.requestable_material_id` and `alias.request_unit_id`.
 */
export const joinRequestedItem = (alias: string, idExpression: string): string =>
  `JOIN (SELECT i.id, i.requestable_material_id, i.request_unit_id FROM requested_items i) ${alias} ON ${alias}.id = ${idExpression}`;

/**
 * F013-T3 (#335 R10): LEFT JOINs, as `alias`, the Requested Item whose id is the SQL expression `idExpression`, as
 * `joinRequestedItem` does; every column NULL when the expression is NULL, as for a Return Line with no Issue Line.
 */
export const leftJoinRequestedItem = (alias: string, idExpression: string): string => `LEFT ${joinRequestedItem(alias, idExpression)}`;
