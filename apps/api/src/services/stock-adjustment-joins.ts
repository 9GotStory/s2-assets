// F013-T8 (#340): SQL another module joins to read the Stock Adjustment a row names: a Stock Movement's source on the
// รายการเคลื่อนไหว table (CODING_STANDARDS, "A feature's code gets its own files"). A leaf of the Stock Adjustment
// module: it imports nothing.

/**
 * LEFT JOINs, as `alias`, the Stock Adjustment of the Adjustment Line whose id is the SQL expression `lineIdExpression`,
 * for `alias.id` and `alias.adjustment_number`; both NULL when the expression names no line (R12).
 */
export const joinStockAdjustmentOfLine = (alias: string, lineIdExpression: string): string =>
  `LEFT JOIN (SELECT sajl.id AS line_id, saj.id, saj.adjustment_number
              FROM stock_adjustment_lines sajl
              JOIN stock_adjustments saj ON saj.id = sajl.stock_adjustment_id) ${alias} ON ${alias}.line_id = ${lineIdExpression}`;

/** An Adjustment Line `line` of the Stock Adjustment `adjustment` is in effect when neither is voided (#332 P3). */
export const adjustmentLineInEffect = (line: string, adjustment: string): string => `NOT ${line}.is_voided AND NOT ${adjustment}.is_voided`;

/**
 * F014-T6 (#398): a LATERAL subquery for `LEFT JOIN LATERAL … ON true` or `EXISTS`, giving the Adjustment Line in effect
 * that cites the Count Revision whose id is the SQL expression `countIdExpression`, one at most
 * (stock_adjustment_lines_count_cited_once): `line_id`, its signed `base_quantity` and `base_unit_id`, and its Stock
 * Adjustment's `stock_adjustment_id` and `adjustment_number`.
 */
export const adjustmentLineInEffectCiting = (countIdExpression: string): string =>
  `(SELECT cal.id AS line_id, cal.base_quantity, cal.base_unit_id, ca.id AS stock_adjustment_id, ca.adjustment_number
    FROM stock_adjustment_lines cal
    JOIN stock_adjustments ca ON ca.id = cal.stock_adjustment_id
    WHERE cal.count_revision_id = ${countIdExpression} AND ${adjustmentLineInEffect('cal', 'ca')})`;

/** F014-T6 (#398): SQL holding when the Adjustment Line `lineIdExpression`, voided or not, cites the count `countIdExpression`. */
export const adjustmentLineCites = (lineIdExpression: string, countIdExpression: string): string =>
  `EXISTS (SELECT 1 FROM stock_adjustment_lines cl WHERE cl.id = ${lineIdExpression} AND cl.count_revision_id = ${countIdExpression})`;
