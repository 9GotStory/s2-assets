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

/**
 * F013-T1 (#333 SQ4, #332 P3): SQL holding when the Issue Line joined as `line`, of the Material Issue joined as
 * `issue`, is in effect: it and its Material Issue not voided. T6 voids them; until then every Issue Line is in effect.
 */
export const issueLineInEffect = (line: string, issue: string): string => `NOT ${line}.is_voided AND NOT ${issue}.is_voided`;

/**
 * F013-T1 (#333 R9): an SQL subquery selecting the ids of the Issue Lines of the Requested Item joined as `item`, for the
 * Material Return module's Returned Quantity (`returnedQuantity` in material-return-returned.ts).
 */
export const issueLineIdsOfRequestedItem = (item: string): string => `(SELECT rqi.id FROM material_issue_lines rqi WHERE rqi.requested_item_id = ${item}.id)`;

/**
 * F013-T1 (#333 R9): LEFT JOINs, as `alias`, the Issue Line whose id is the SQL expression `lineIdExpression`, for
 * `alias.requested_item_id`, `alias.material_issue_id` and `alias.issue_number`: what a Return Line names.
 */
export const joinIssueLine = (alias: string, lineIdExpression: string): string =>
  `LEFT JOIN (SELECT jil.id, jil.requested_item_id, jmi.id AS material_issue_id, jmi.issue_number
              FROM material_issue_lines jil
              JOIN material_issues jmi ON jmi.id = jil.material_issue_id) ${alias} ON ${alias}.id = ${lineIdExpression}`;

/** F013-T1 (#333 R9): SQL holding when the Material Request joined as `request` has an Issue Line in effect. */
export const hasIssueLineInEffect = (request: string): string =>
  `EXISTS (SELECT 1 FROM material_issue_lines hil JOIN material_issues him ON him.id = hil.material_issue_id
           WHERE him.material_request_id = ${request}.id AND ${issueLineInEffect('hil', 'him')})`;
