// F013-T5 (#337): SQL another module joins to read the Replacement a row names: a Stock Movement's source on the
// รายการเคลื่อนไหว table or a Material Request's history line (#332 P9; CODING_STANDARDS, "A feature's code gets its
// own files"). A leaf of the Replacement module: it imports nothing.

/**
 * LEFT JOINs, as `alias`, the Replacement of the Replacement Line whose id is the SQL expression `lineIdExpression`, for
 * `alias.id` and `alias.replacement_number`; all of them NULL when the expression names no line: a Stock Movement's
 * source on the รายการเคลื่อนไหว table (R10).
 */
export const joinReplacementOfLine = (alias: string, lineIdExpression: string): string =>
  `LEFT JOIN (SELECT rjl.id AS line_id, rj.id, rj.replacement_number
              FROM replacement_lines rjl
              JOIN replacements rj ON rj.id = rjl.replacement_id) ${alias} ON ${alias}.line_id = ${lineIdExpression}`;

/**
 * LEFT JOINs, as `alias`, the Replacement whose id is the SQL expression `idExpression`, for `alias.id` and
 * `alias.replacement_number`; both NULL when the expression is NULL: a Material Request's history line (R6, R8).
 */
export const joinReplacement = (alias: string, idExpression: string): string =>
  `LEFT JOIN (SELECT rj.id, rj.replacement_number FROM replacements rj) ${alias} ON ${alias}.id = ${idExpression}`;
