import type { QuantityRefusal } from './base-quantity.ts';
import type { InEffectHolder } from './opening-balance-holders.ts';

// #367 (#365): why a material write refuses a field, as a code with the figures the web app's Thai text needs beside
// the English message, which stays as it is. The web app gives every reason here its text
// (apps/web/src/components/refusalText.ts): one added without it fails the typecheck of
// apps/web/tests/e2e/support/refusal-reasons.ts. Types alone, so nothing imports it at run time.

export type RefusalReason =
  | {
      code:
        | QuantityRefusal
        | 'INACTIVE_UNIT'
        | 'CONTROL_CHARACTERS'
        | 'REQUIRED'
        | 'NOT_A_DATE'
        | 'NO_LINE'
        // Two lines of one request name the same Stock Material.
        | 'REPEATED_STOCK_MATERIAL'
        // A correction that voids every line of its record.
        | 'EVERY_LINE_VOIDED'
        | 'CHANGES_NOTHING';
    }
  | { code: 'TOO_LONG'; max_length: number }
  | { code: 'TOO_MANY_LINES'; max_lines: number }
  // Today in Asia/Bangkok.
  | { code: 'AFTER_TODAY'; today: string }
  // A line of a correction names the Stock Material of the recorded line at `recorded_position`, voided or not.
  | { code: 'STOCK_MATERIAL_OF_RECORDED_LINE'; recorded_position: number }
  // Another record in effect holds the Stock Material.
  | ({ code: 'STOCK_MATERIAL_HELD'; stock_material: { id: string; name: string } } & InEffectHolder)
  // The As-of Date is on or after `record_date`, the date of a record in effect of the Stock Material.
  | ({ code: 'AS_OF_DATE_NOT_BEFORE_RECORD'; stock_material: { id: string; name: string }; record_date: string } & InEffectHolder);

// One reason a write is refused, named by its field: a header field, `lines`, or `lines[<i>].<field>`.
export type RefusalProblem = { field: string; message: string } & RefusalReason;

// What a ValidationError refuses, beside its message; no field when it refuses the request as a whole.
export type ValidationProblem = { field: string | null } & RefusalReason;
