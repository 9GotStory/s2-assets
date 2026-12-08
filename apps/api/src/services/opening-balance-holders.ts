import type { InEffectMaterialIssue } from './material-issue-read.service.ts';
import type { InEffectMaterialReceipt } from './material-receipt-read.service.ts';

// F012-T8 (#312): what holds a Stock Material's Stock Movement in effect, as an Opening Balance confirm or correction
// names it when it refuses the Stock Material: an Opening Balance, else the Material Receipt of the lowest Receipt
// Number, else the Material Issue of the lowest Issue Number (#255 Q28; #304 Q13, Q14). The one place that order and
// its wording live (review S1). A leaf: it imports types alone.

// Exactly one of the three, under the field a refusal's problem carries it in.
export type InEffectHolder =
  | { in_effect_opening_balance: { opening_balance_id: string; opening_balance_number: string } }
  | { in_effect_material_receipt: InEffectMaterialReceipt }
  | { in_effect_material_issue: InEffectMaterialIssue };

/** The first of `openingBalance`, `receipt` and `issue` that holds the Stock Material, in that order; none, undefined. */
export const firstHolder = (
  openingBalance: { opening_balance_id: string; opening_balance_number: string } | undefined,
  receipt: InEffectMaterialReceipt | undefined,
  issue: InEffectMaterialIssue | undefined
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
  return undefined;
};

/** What a refusal's message says holds the Stock Material: "Opening Balance <n>", "Material Receipt <n>" or "Material Issue <n>". */
export const holderLine = (holder: InEffectHolder): string => {
  if ('in_effect_opening_balance' in holder) {
    return `Opening Balance ${holder.in_effect_opening_balance.opening_balance_number}`;
  }
  if ('in_effect_material_receipt' in holder) {
    return `Material Receipt ${holder.in_effect_material_receipt.receipt_number}`;
  }
  return `Material Issue ${holder.in_effect_material_issue.issue_number}`;
};
