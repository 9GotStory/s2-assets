// F012-T1 (#305): the SQL the Material Request module joins to read what Material Issues handed out for its Requested
// Items (#304 P4; CODING_STANDARDS, "A derived condition has one SQL source" and "A feature's code gets its own
// files"). A leaf of the Material Issue module: it imports nothing.

/**
 * SQL giving the Issued Quantity (จ่ายแล้ว) of the Requested Item joined as `item`, in its Request Unit: the sum of the
 * Request Unit quantities of its Issue Lines, each counted by the Conversion Factors as they stood when it was issued
 * (ADR 0005), 0 when it has none.
 */
export const issuedQuantity = (item: string): string =>
  `(SELECT COALESCE(sum(iql.request_unit_quantity), 0) FROM material_issue_lines iql WHERE iql.requested_item_id = ${item}.id)`;

/**
 * F012-T6 (#310 R2): SQL giving what was issued of the Stock Material `stockMaterial` for the Requested Item joined as
 * `item`, in its Request Unit: the Request Unit quantities of its Issue Lines of that Stock Material, of every Material
 * Issue, whatever Unit they were handed over in or Decision was then (#304 Q18), 0 when it has none.
 */
export const issuedQuantityOf = (item: string, stockMaterial: string): string =>
  `(SELECT COALESCE(sum(isl.request_unit_quantity), 0) FROM material_issue_lines isl WHERE isl.requested_item_id = ${item}.id AND isl.stock_material_id = ${stockMaterial})`;

/** SQL holding when the Material Request joined as `request` has a Material Issue (Q16). */
export const hasMaterialIssue = (request: string): string => `EXISTS (SELECT 1 FROM material_issues hmi WHERE hmi.material_request_id = ${request}.id)`;
