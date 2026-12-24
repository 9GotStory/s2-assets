// F013-T1 (#333, #332 P4): the one SQL source of what came back of an Issue Line, which the Material Issue module joins
// for an Issue Line's returnable and the Material Request module for a Requested Item's Returned Quantity
// (CODING_STANDARDS, "A derived condition has one SQL source" and "A feature's code gets its own files"). A leaf of the
// Material Return module: it imports nothing.

// SQL holding when the Return Line joined as `line`, of the Material Return joined as `materialReturn`, is in effect: it
// and its Material Return not voided (P3). The Opening Balance holder reads use it too (#335 R9).
export const inEffect = (line: string, materialReturn: string): string => `NOT ${line}.is_voided AND NOT ${materialReturn}.is_voided`;

/**
 * SQL giving the Base Quantity that came back of the Issue Line whose id is the SQL expression `issueLineId`: the Base
 * Quantities of the Return Lines in effect naming it, Usable and Unusable together (MRT-02, Q4), 0 when none. Its
 * returnable is its own Base Quantity less this.
 */
export const returnedBaseQuantity = (issueLineId: string): string =>
  `(SELECT COALESCE(sum(rbl.base_quantity), 0) FROM material_return_lines rbl JOIN material_returns rbr ON rbr.id = rbl.material_return_id
    WHERE rbl.material_issue_line_id = ${issueLineId} AND ${inEffect('rbl', 'rbr')})`;

/**
 * SQL giving the Returned Quantity (คืนแล้ว) of the Issue Lines the SQL subquery `issueLineIds` selects, in their
 * Request Unit: the Request Unit quantities of the Return Lines in effect naming them, each counted by its Issue Line's
 * factor (#333 SQ1, ADR 0005), 0 when none (MRQ-38, Q5).
 */
export const returnedQuantity = (issueLineIds: string): string =>
  `(SELECT COALESCE(sum(rql.request_unit_quantity), 0) FROM material_return_lines rql JOIN material_returns rqr ON rqr.id = rql.material_return_id
    WHERE rql.material_issue_line_id IN ${issueLineIds} AND ${inEffect('rql', 'rqr')})`;

/**
 * F013-T5 (#337 R11): an SQL subquery selecting the ids of the Return Lines naming the Issue Lines the SQL subquery
 * `issueLineIds` selects, for the Replacement module's Replaced Quantity (`replacedQuantity` in replacement-replaced.ts).
 */
export const returnLineIdsOfIssueLines = (issueLineIds: string): string =>
  `(SELECT rli.id FROM material_return_lines rli WHERE rli.material_issue_line_id IN ${issueLineIds})`;
