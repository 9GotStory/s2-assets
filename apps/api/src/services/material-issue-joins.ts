// F012-T1 (#305): SQL another module joins to read the Material Issue a row names, such as a Stock Movement's source on
// the รายการเคลื่อนไหว table or a Material Request's history line (#304 P10; CODING_STANDARDS, "A feature's code gets
// its own files"). A leaf of the Material Issue module: it imports nothing.

/**
 * LEFT JOINs, as `alias`, the Material Issue of the Issue Line whose id is the SQL expression `lineIdExpression`, for
 * `alias.id` and `alias.issue_number`; all of them NULL when the expression names no line.
 */
export const joinMaterialIssueOfLine = (alias: string, lineIdExpression: string): string =>
  `LEFT JOIN (SELECT mil.id AS line_id, mi.id, mi.issue_number
              FROM material_issue_lines mil
              JOIN material_issues mi ON mi.id = mil.material_issue_id) ${alias} ON ${alias}.line_id = ${lineIdExpression}`;

/**
 * LEFT JOINs, as `alias`, the Material Issue whose id is the SQL expression `idExpression`, for `alias.id` and
 * `alias.issue_number`; both NULL when the expression is NULL.
 */
export const joinMaterialIssue = (alias: string, idExpression: string): string =>
  `LEFT JOIN (SELECT mi.id, mi.issue_number FROM material_issues mi) ${alias} ON ${alias}.id = ${idExpression}`;
