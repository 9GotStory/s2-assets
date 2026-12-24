import type { QuantityRefusal } from './base-quantity.ts';
import type { InEffectHolder } from './opening-balance-holders.ts';
import type { InEffectOpeningBalance } from './opening-balance-read.service.ts';

// #367 (#365): why a material write refuses a field, as a code with the figures the web app's Thai text needs beside
// the English message, which stays as it is. The web app gives every reason here its text
// (apps/web/src/components/refusalText.ts): one added without it fails the typecheck of
// apps/web/tests/e2e/support/refusal-reasons.ts. Types alone, so nothing imports it at run time.

// The Stock Material a problem is about, and the record in effect that holds it.
type HeldStockMaterial = { stock_material: { id: string; name: string } } & InEffectHolder;

export type RefusalReason =
  | {
      code:
        | QuantityRefusal
        | 'INACTIVE_UNIT'
        | 'CONTROL_CHARACTERS'
        | 'REQUIRED'
        | 'NOT_A_DATE'
        | 'NO_LINE'
        // A Unit Price, which may be 0.
        | 'LESS_THAN_ZERO'
        // A correction that voids every line of its record.
        | 'EVERY_LINE_VOIDED'
        | 'CHANGES_NOTHING';
    }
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
  | { code: 'DATE_NOT_AFTER_OPENING_BALANCE'; date_field: 'received_date'; stock_material: { id: string; name: string }; in_effect_opening_balance: InEffectOpeningBalance }
  // Another record in effect holds the Stock Material.
  | ({ code: 'STOCK_MATERIAL_HELD' } & HeldStockMaterial)
  // The As-of Date is on or after `record_date`, the date of a record in effect of the Stock Material.
  | ({ code: 'AS_OF_DATE_NOT_BEFORE_RECORD'; record_date: string } & HeldStockMaterial);

// One reason a write is refused, named by its field: a header field, `lines`, or `lines[<i>].<field>`.
export type RefusalProblem = { field: string; message: string } & RefusalReason;

// What a ValidationError refuses, beside its message; no field when it refuses the request as a whole.
export type ValidationProblem = { field: string | null } & RefusalReason;
