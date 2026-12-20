// F013-T5 (#337, #332 P4): the one SQL source of what was handed out in place of a Return Line, which the Replacement
// module reads for a Return Line's Replaceable and the Material Request module joins for a Requested Item's Replaced
// Quantity (CODING_STANDARDS, "A derived condition has one SQL source" and "A feature's code gets its own files"). A leaf
// of the Replacement module: it imports nothing.

// SQL holding when the Replacement Line joined as `line`, of the Replacement joined as `replacement`, is in effect: it
// and its Replacement not voided (P3). The Opening Balance holder reads and the Material Return void's held rule use it.
export const replacementLineInEffect = (line: string, replacement: string): string => `NOT ${line}.is_voided AND NOT ${replacement}.is_voided`;

/**
 * SQL giving, in the Request Unit, what was handed out in place of the Return Lines the SQL subquery `returnLineIds`
 * selects: the Request Unit quantities of the Replacement Lines in effect naming them, 0 when none (ADR 0007). A Return
 * Line's Replaceable is its own Request Unit quantity less this; a Requested Item's Replaced Quantity (ทดแทนแล้ว) is this
 * over the Return Lines of its Issue Lines.
 */
export const replacedQuantity = (returnLineIds: string): string =>
  `(SELECT COALESCE(sum(rpl.request_unit_quantity), 0) FROM replacement_lines rpl JOIN replacements rpr ON rpr.id = rpl.replacement_id
    WHERE rpl.material_return_line_id IN ${returnLineIds} AND ${replacementLineInEffect('rpl', 'rpr')})`;

// SQL giving the Replaceable of the Return Line joined as `line`: its Request Unit quantity less what was handed out in
// its place (R2). NULL for a line of a Material Return without a Material Request, which has no Request Unit quantity.
export const replaceable = (line: string): string => `(${line}.request_unit_quantity - ${replacedQuantity(`(${line}.id)`)})`;
