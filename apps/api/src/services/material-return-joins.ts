// F013-T1 (#333): SQL another module joins to read the Material Return a row names: a Stock Movement's source on the
// รายการเคลื่อนไหว table or a Material Request's history line (#332 P9; CODING_STANDARDS, "A feature's code gets its own
// files"). A leaf of the Material Return module: it imports nothing.

/**
 * LEFT JOINs, as `alias`, the Material Return of the Return Line whose id is the SQL expression `lineIdExpression`, for
 * `alias.id` and `alias.return_number`; all of them NULL when the expression names no line: a Stock Movement's source on
 * the รายการเคลื่อนไหว table (#333 R11).
 */
export const joinMaterialReturnOfLine = (alias: string, lineIdExpression: string): string =>
  `LEFT JOIN (SELECT mrl.id AS line_id, mr.id, mr.return_number
              FROM material_return_lines mrl
              JOIN material_returns mr ON mr.id = mrl.material_return_id) ${alias} ON ${alias}.line_id = ${lineIdExpression}`;

/**
 * LEFT JOINs, as `alias`, the Material Return whose id is the SQL expression `idExpression`, for `alias.id` and
 * `alias.return_number`; both NULL when the expression is NULL: a Material Request's history line (#333 R9).
 */
export const joinMaterialReturn = (alias: string, idExpression: string): string =>
  `LEFT JOIN (SELECT mr.id, mr.return_number FROM material_returns mr) ${alias} ON ${alias}.id = ${idExpression}`;

/**
 * F013-T5 (#337 R10): JOINs, as `alias`, the Return Line whose id is the SQL expression `lineIdExpression`, for
 * `alias.position`, `alias.material_issue_line_id` and `alias.stock_material_id`: what a Replacement Line replaces.
 */
export const joinReturnLine = (alias: string, lineIdExpression: string): string =>
  `JOIN (SELECT jrl.id, jrl.position, jrl.material_issue_line_id, jrl.stock_material_id FROM material_return_lines jrl) ${alias} ON ${alias}.id = ${lineIdExpression}`;
