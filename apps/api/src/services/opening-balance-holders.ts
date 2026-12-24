import type { InEffectMaterialIssue } from './material-issue-read.service.ts';
import type { InEffectMaterialReceipt } from './material-receipt-read.service.ts';
import type { InEffectMaterialReturn } from './material-return-read.service.ts';
import type { NamedReplacement } from './replacement-read.service.ts';
import type { InEffectStockAdjustment } from './stock-adjustment-read.service.ts';

// F012-T8 (#312): what holds a Stock Material's Stock Movement in effect, as an Opening Balance confirm or correction
// names it when it refuses the Stock Material: an Opening Balance, else the Material Receipt of the lowest Receipt
// Number, else the Material Issue of the lowest Issue Number (#255 Q28; #304 Q13, Q14). The one place that order and
// its wording live (review S1). A leaf: it imports types alone. F013-T3 (#335 R8, SQ1): else the Material Return without
// a Material Request of the lowest Return Number that names the Stock Material in a Return Line in effect, Usable or not
// (#332 Q29). F013-T5 (#337 R12): else the Replacement of the lowest Replacement Number with a Replacement Line in effect
// naming it. F013-T8 (#340 R13): else the Stock Adjustment of the lowest Adjustment Number with an Adjustment Line in
// effect naming it, เพิ่ม or ลด (#332 Q11, Q29). F013-T10 (#341): a correction names no Material Issue here, since one no
// longer refuses its new or changed line; a confirm still does.

// Exactly one of the six, under the field a refusal's problem carries it in.
export type InEffectHolder =
  | { in_effect_opening_balance: { opening_balance_id: string; opening_balance_number: string } }
  | { in_effect_material_receipt: InEffectMaterialReceipt }
  | { in_effect_material_issue: InEffectMaterialIssue }
  | { in_effect_material_return: InEffectMaterialReturn }
  | { in_effect_replacement: NamedReplacement }
  | { in_effect_stock_adjustment: InEffectStockAdjustment };

/**
 * The first of `openingBalance`, `receipt`, `issue`, `materialReturn`, `replacement` and `stockAdjustment` that holds the
 * Stock Material, in that order; none, undefined.
 */
export const firstHolder = (
  openingBalance: { opening_balance_id: string; opening_balance_number: string } | undefined,
  receipt: InEffectMaterialReceipt | undefined,
  issue: InEffectMaterialIssue | undefined,
  materialReturn: InEffectMaterialReturn | undefined,
  replacement: NamedReplacement | undefined,
  stockAdjustment: InEffectStockAdjustment | undefined
): InEffectHolder | undefined => {
  if (openingBalance !== undefined) {
    return { in_effect_opening_balance: { opening_balance_id: openingBalance.opening_balance_id, opening_balance_number: openingBalance.opening_balance_number } };
  }
  if (receipt !== undefined) {
    return { in_effect_material_receipt: { material_receipt_id: receipt.material_receipt_id, receipt_number: receipt.receipt_number } };
  }
  if (issue !== undefined) {
    return { in_effect_material_issue: { material_issue_id: issue.material_issue_id, issue_number: issue.issue_number } };
  }
  if (materialReturn !== undefined) {
    return { in_effect_material_return: { material_return_id: materialReturn.material_return_id, return_number: materialReturn.return_number } };
  }
  if (replacement !== undefined) {
    return { in_effect_replacement: { replacement_id: replacement.replacement_id, replacement_number: replacement.replacement_number } };
  }
  if (stockAdjustment !== undefined) {
    return { in_effect_stock_adjustment: { stock_adjustment_id: stockAdjustment.stock_adjustment_id, adjustment_number: stockAdjustment.adjustment_number } };
  }
  return undefined;
};

/**
 * What a refusal's message says holds the Stock Material: "Opening Balance <n>", "Material Receipt <n>", "Material
 * Issue <n>", "Replacement <n>" or "Stock Adjustment <n>".
 */
const holderLine = (holder: Exclude<InEffectHolder, { in_effect_material_return: InEffectMaterialReturn }>): string => {
  if ('in_effect_opening_balance' in holder) {
    return `Opening Balance ${holder.in_effect_opening_balance.opening_balance_number}`;
  }
  if ('in_effect_material_receipt' in holder) {
    return `Material Receipt ${holder.in_effect_material_receipt.receipt_number}`;
  }
  if ('in_effect_replacement' in holder) {
    return `Replacement ${holder.in_effect_replacement.replacement_number}`;
  }
  if ('in_effect_stock_adjustment' in holder) {
    return `Stock Adjustment ${holder.in_effect_stock_adjustment.adjustment_number}`;
  }
  return `Material Issue ${holder.in_effect_material_issue.issue_number}`;
};

/**
 * What a refusal's message says of the Stock Material its holder holds, after its name: "a Stock Material with a Stock
 * Movement in effect, from <holder line>", or, for a Material Return, "a Stock Material named by Material Return <n> in
 * effect", which claims no Stock Movement: an Unusable line moves none (#335 SQ1).
 */
export const heldBy = (holder: InEffectHolder): string =>
  'in_effect_material_return' in holder
    ? `a Stock Material named by Material Return ${holder.in_effect_material_return.return_number} in effect`
    : `a Stock Material with a Stock Movement in effect, from ${holderLine(holder)}`;
