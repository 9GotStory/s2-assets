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
