import type { QuantityRefusal } from './base-quantity.ts';
import type { RequestedItemState } from './material-request-state.ts';
import type { InEffectMaterialIssue } from './material-issue-read.service.ts';
import type { InEffectMaterialReturn } from './material-return-read.service.ts';
import type { InEffectHolder } from './opening-balance-holders.ts';
import type { InEffectOpeningBalance } from './opening-balance-read.service.ts';
import type { InEffectStockAdjustment } from './stock-adjustment-read.service.ts';

// #367 (#365): why a material write refuses a field, as a code with the figures the web app's Thai text needs beside
// the English message, which stays as it is. The web app gives every reason here its text
// (apps/web/src/components/refusalText.ts): one added without it fails the typecheck of
// apps/web/tests/e2e/support/refusal-reasons.ts. Types alone, so nothing imports it at run time.

// The Stock Material a problem is about, and the record in effect that holds it.
type HeldStockMaterial = { stock_material: { id: string; name: string } } & InEffectHolder;

// The Request Unit of the Requested Item a problem is about, in which its quantities are given, or of the Requestable
// Material it is about (#384).
export type InRequestUnit = { request_unit: { unit_id: string; name: string } };

// The Count Difference of a Stocktake Item's current count, in the Base Unit (F014-T6, #398).
export type CurrentCountDifference = { count_difference: string; base_unit: { unit_id: string; name: string } };

export type RefusalReason =
  | {
      code:
        | QuantityRefusal
        | 'INACTIVE_UNIT'
        | 'CONTROL_CHARACTERS'
        | 'REQUIRED'
        | 'NOT_A_DATE'
        | 'NO_LINE'
        // A correction that voids every line of its record.
        | 'EVERY_LINE_VOIDED'
        | 'CHANGES_NOTHING'
        // #369: a Stock Material that is no current Compatible Stock Material of the Requestable Material.
        | 'NOT_COMPATIBLE_STOCK_MATERIAL'
        | 'NO_STOCK_MOVEMENT'
        // An Issue Line names a Requested Item its Material Request does not have.
        | 'UNKNOWN_REQUESTED_ITEM'
        // #370: nothing is replaced from a Material Return without a Material Request, or a voided one.
        | 'MATERIAL_RETURN_WITHOUT_REQUEST'
        | 'MATERIAL_RETURN_VOIDED'
        // A Replacement Line names a Return Line the Material Return does not have, a Usable one or a voided one.
        | 'UNKNOWN_RETURN_LINE'
        | 'USABLE_RETURN_LINE'
        | 'VOIDED_RETURN_LINE'
        // What a Replacement hands out is neither what came back nor a current Compatible Stock Material.
        | 'NEITHER_RETURNED_NOR_COMPATIBLE_STOCK_MATERIAL'
        // #371: a line names no Stock Material there is, or no Issue Line in effect of the Material Request.
        | 'UNKNOWN_STOCK_MATERIAL'
        | 'UNKNOWN_ISSUE_LINE'
        // #382: a Conversion Factor or a Minimum Stock with a fraction while the Base Unit is whole-number-only.
        | 'FRACTION_WITH_WHOLE_NUMBER_BASE_UNIT'
        // #384: Requested Items, Cancelled ones included, use the Requestable Material, so its Request Unit stays.
        | 'REQUEST_UNIT_USED_BY_REQUESTED_ITEMS';
    }
  // #384: these current Compatible Stock Materials do not have the new Request Unit among their active Units.
  | ({ code: 'REQUEST_UNIT_NOT_OF_COMPATIBLE_STOCK_MATERIALS'; stock_materials: { id: string; name: string }[] } & InRequestUnit)
  // The Stock Material is Inactive, so it cannot become a Compatible Stock Material.
  | { code: 'INACTIVE_STOCK_MATERIAL'; stock_material: { id: string; name: string } }
  // #383: the Minimum Stock kept has a fraction, so the Base Unit cannot become whole-number-only.
  | { code: 'MINIMUM_STOCK_WITH_FRACTION'; minimum_stock: string }
  // #421: Current Stock has a fraction, in the Base Unit, so that Unit cannot become whole-number-only.
  | { code: 'CURRENT_STOCK_WITH_FRACTION'; current_stock: string; base_unit: { unit_id: string; name: string } }
  // The Alternate Unit is the Request Unit of these Requestable Materials, of which the Stock Material is a current
  // Compatible Stock Material, so it stays active.
  | { code: 'REQUEST_UNIT_OF_REQUESTABLE_MATERIALS'; requestable_materials: { id: string; name: string }[] }
  | { code: 'TOO_LONG'; max_length: number }
  | { code: 'TOO_MANY_LINES'; max_lines: number }
  // Today in Asia/Bangkok.
  | { code: 'AFTER_TODAY'; today: string }
  // The Stock Material is the one of an earlier line of the request, at index `repeated_line` of its lines.
  | { code: 'REPEATED_STOCK_MATERIAL'; repeated_line: number }
  // A line of a correction names the Stock Material of the recorded line at `recorded_position`, voided or not.
  | { code: 'STOCK_MATERIAL_OF_RECORDED_LINE'; recorded_position: number }
  // #368: the same two for a record that holds a Stock Material once in each Unit: the pair of an earlier line of the
  // request, and that of the recorded line at `recorded_position`, voided before the correction or by it.
  | { code: 'REPEATED_STOCK_MATERIAL_AND_UNIT'; repeated_line: number }
  | { code: 'STOCK_MATERIAL_AND_UNIT_OF_VOIDED_LINE'; recorded_position: number }
  // An entry of a list, such as a Source Party, that is Inactive.
  | { code: 'INACTIVE_LIST_ENTRY'; list_entry: { id: string; name: string } }
  // The record's date, in its field `date_field`, is on or before the As-of Date of the Stock Material's Opening Balance
  // in effect.
  | {
      code: 'DATE_NOT_AFTER_OPENING_BALANCE';
      date_field: 'received_date' | 'issue_date' | 'replacement_date' | 'return_date' | 'adjustment_date';
      stock_material: { id: string; name: string };
      in_effect_opening_balance: InEffectOpeningBalance;
    }
  // #369: the Request Unit is no active Unit of the Stock Material.
  | ({ code: 'REQUEST_UNIT_NOT_ACTIVE' } & InRequestUnit)
  // A fraction of the Request Unit, given in that Unit, while the Requestable Material counts in whole numbers.
  | ({ code: 'FRACTION_OF_WHOLE_NUMBER_REQUESTABLE_MATERIAL' } & InRequestUnit)
  // A quantity in another Unit that comes to more than four decimal places of the Request Unit, or to
  // `request_unit_quantity` of it, a fraction, while the Requestable Material counts in whole numbers (ADR 0005).
  | ({ code: 'NOT_EXACT_IN_REQUEST_UNIT' } & InRequestUnit)
  | ({ code: 'REQUEST_UNIT_QUANTITY_NOT_WHOLE'; request_unit_quantity: string } & InRequestUnit)
  // The Issue Date is before the day the Material Request was made, in Asia/Bangkok.
  | { code: 'BEFORE_REQUEST_DATE'; request_date: string }
  // The Requested Item, in the state `requested_item_state`, has nothing left to issue.
  | { code: 'NO_REMAINING_TO_ISSUE'; requested_item_state: RequestedItemState }
  // The Requested Item and Stock Material are those of an earlier line of the request, at index `repeated_line`.
  | { code: 'REPEATED_REQUESTED_ITEM_AND_STOCK_MATERIAL'; repeated_line: number }
  // The lines of a Requested Item go beyond its Remaining-to-Issue together, and those of a Stock Material beyond its
  // Current Stock by `shortfall`, in its Base Unit.
  | ({ code: 'ABOVE_REMAINING_TO_ISSUE'; remaining_to_issue: string } & InRequestUnit)
  | { code: 'ABOVE_CURRENT_STOCK'; current_stock: string; shortfall: string; base_unit: { unit_id: string; name: string } }
  // A Decision's Allowed Quantity, what its Planned Allocations add up to, against the Requested Quantity: above it, or
  // below it with no reason.
  | ({ code: 'ABOVE_REQUESTED_QUANTITY' | 'REQUIRED_BELOW_REQUESTED_QUANTITY'; allowed_quantity: string; requested_quantity: string } & InRequestUnit)
  // A Decision Revision's Allowed Quantity, 0 for ไม่ให้จ่าย, below the Issued Quantity (F012-T4, #308 R2).
  | ({ code: 'BELOW_ISSUED_QUANTITY'; allowed_quantity: string; issued_quantity: string } & InRequestUnit)
  // #370: what an Issue Correction adds. A line of the Requested Item and Stock Material of a recorded line, in the
  // request or not, or of the added line at index `added_line`.
  | { code: 'REQUESTED_ITEM_AND_STOCK_MATERIAL_OF_RECORDED_LINE'; recorded_position: number }
  | { code: 'REQUESTED_ITEM_AND_STOCK_MATERIAL_OF_ADDED_LINE'; added_line: number }
  // An added line for a Requested Item that is not decided, or ไม่ให้จ่าย.
  | { code: 'NO_ALLOWED_QUANTITY'; requested_item_state: RequestedItemState }
  // The Requested Item's Issued Quantity as corrected goes beyond its Allowed Quantity.
  | ({ code: 'ABOVE_ALLOWED_QUANTITY'; allowed_quantity: string; issued_quantity: string } & InRequestUnit)
  // The Material Returns in effect that hold a line to its Stock Material, or to the quantity they took back, in its Base
  // Unit; and those dated before the Issue Date, the earliest on `return_date`.
  | { code: 'STOCK_MATERIAL_HELD_BY_RETURN'; held_by: InEffectMaterialReturn[] }
  | { code: 'BELOW_RETURNED_QUANTITY'; returned_quantity: string; base_unit: { unit_id: string; name: string }; held_by: InEffectMaterialReturn[] }
  | { code: 'AFTER_RETURN_DATE'; return_date: string; held_by: InEffectMaterialReturn[] }
  // Voided Material Returns alone keep the line on its Stock Material (#339 SQ1); what to do instead differs when it is
  // the only line in effect (#339 D2).
  | { code: 'STOCK_MATERIAL_NAMED_BY_VOIDED_RETURN'; only_line_in_effect: boolean; voided_material_returns: InEffectMaterialReturn[] }
  // What a Replacement adds. Its date is before the Material Return Date, and the lines of a Return Line go beyond its
  // Replaceable together.
  | { code: 'BEFORE_RETURN_DATE'; return_date: string }
  | ({ code: 'ABOVE_REPLACEABLE'; material_return_line_id: string; replaceable: string } & InRequestUnit)
  // #371: what a Material Return takes back. Its date is before the Issue Date of a Material Issue it names, and the lines
  // of an Issue Line, Usable and Unusable, go beyond its returnable together, in the Base Unit.
  | { code: 'BEFORE_ISSUE_DATE'; issue_date: string; in_effect_material_issue: InEffectMaterialIssue }
  | { code: 'ABOVE_RETURNABLE'; material_issue_line_id: string; returnable: string; base_unit: { unit_id: string; name: string } }
  // A line that repeats the line at index `repeated_line`, by its Stock Material's name, as these forms number no lines:
  // the Issue Line of a Material Return, Usable or not; without a Material Request, its Stock Material, Usable or not; and
  // the Stock Material of a Stock Adjustment.
  | { code: 'REPEATED_ISSUE_LINE'; repeated_line: number; stock_material: { id: string; name: string }; issue_number: string; is_usable: boolean }
  | { code: 'REPEATED_RETURNED_STOCK_MATERIAL'; repeated_line: number; stock_material: { id: string; name: string }; is_usable: boolean }
  | { code: 'REPEATED_ADJUSTED_STOCK_MATERIAL'; repeated_line: number; stock_material: { id: string; name: string } }
  // F014-T2 (#394, #392 Q5): a Counted At before its Stocktake Item joined its Round, or after now by the database clock,
  // each with the moment it may not pass.
  | { code: 'BEFORE_ITEM_JOINED'; joined_at: string }
  | { code: 'AFTER_NOW'; now: string }
  // F014-T6 (#398 R2): the count an Adjustment Line cites is none there is, is ตรง, is of another Stock Material, is
  // voided or was replaced by a Recount, each with the count that is current now, null while Not Counted, or is cited by a
  // line in effect already.
  | { code: 'UNKNOWN_COUNT' | 'COUNT_WITHOUT_DIFFERENCE' }
  | { code: 'COUNT_OF_ANOTHER_STOCK_MATERIAL'; stock_material: { id: string; name: string } }
  | { code: 'COUNT_VOIDED'; current_count: CurrentCountDifference | null }
  | { code: 'COUNT_NOT_CURRENT'; current_count: CurrentCountDifference }
  | { code: 'COUNT_ALREADY_CITED'; in_effect_stock_adjustment: InEffectStockAdjustment }
  // Another record in effect holds the Stock Material.
  | ({ code: 'STOCK_MATERIAL_HELD' } & HeldStockMaterial)
  // The As-of Date is on or after `record_date`, the date of a record in effect of the Stock Material.
  | ({ code: 'AS_OF_DATE_NOT_BEFORE_RECORD'; record_date: string } & HeldStockMaterial);

// One reason a write is refused, named by its field: a header field, `lines`, or `lines[<i>].<field>`; a Decision's lines
// are its `planned_allocations` (#369), and the lines an Issue Correction adds its `added_lines` (#370). A Stock Material
// has its `base_unit` and its `alternate_units` (#382), and a Material Request its `requested_items` (#384).
export type RefusalProblem = { field: string; message: string } & RefusalReason;

// What a ValidationError refuses, beside its message; no field when it refuses the request as a whole.
export type ValidationProblem = { field: string | null } & RefusalReason;
