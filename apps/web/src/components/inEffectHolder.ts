import { MATERIAL_RECEIPT_LABEL } from './materialFacts';
import { issueNumberLine, MATERIAL_ISSUE_LABEL } from './materialIssueFacts';
import { receiptNumberLine } from './materialReceiptFacts';
import { RETURN_MATERIAL_LABEL, returnNumberLine } from './materialReturnFacts';
import { OPENING_BALANCE_LABEL, openingBalanceNumberLine } from './openingBalanceFacts';
import { REPLACE_LABEL, replacementNumberLine } from './replacementFacts';
import { adjustmentNumberLine, STOCK_ADJUSTMENT_LABEL } from './stockAdjustmentFacts';

// The record in effect that holds the Stock Material a problem names. The API sends at most one, in the order Opening
// Balance, Material Receipt, Material Issue (#304 Q13, Q14), then a Material Return without a Material Request
// (F013-T3, #335 R15), then a Replacement (F013-T5, #337 R12), then a Stock Adjustment (F013-T8, #340 R13).
// A Material Return dated before an Issue Date names that Material Issue the same way (#371 R4).
export interface InEffectHolders {
  in_effect_opening_balance?: { opening_balance_id: string; opening_balance_number: string };
  in_effect_material_receipt?: { material_receipt_id: string; receipt_number: string };
  in_effect_material_issue?: { material_issue_id: string; issue_number: string };
  in_effect_material_return?: { material_return_id: string; return_number: string };
  in_effect_replacement?: { replacement_id: string; replacement_number: string };
  in_effect_stock_adjustment?: { stock_adjustment_id: string; adjustment_number: string };
}

// Exactly one of them: a kind the API adds is none of these, which the check on the reasons' texts refuses (#367).
export type InEffectHolder = { [Field in keyof InEffectHolders]-?: Required<Pick<InEffectHolders, Field>> }[keyof InEffectHolders];

// That record's kind, its page and its number, or null when the problem names none.
export const holderOf = (problem: InEffectHolders): { kind: string; to: string; label: string } | null => {
  if (problem.in_effect_opening_balance) {
    const { opening_balance_id: id, opening_balance_number: number } = problem.in_effect_opening_balance;
    return { kind: OPENING_BALANCE_LABEL, to: `/opening-balances/${id}`, label: openingBalanceNumberLine(number) };
  }
  if (problem.in_effect_material_receipt) {
    const { material_receipt_id: id, receipt_number: number } = problem.in_effect_material_receipt;
    return { kind: MATERIAL_RECEIPT_LABEL, to: `/material-receipts/${id}`, label: receiptNumberLine(number) };
  }
  if (problem.in_effect_material_issue) {
    const { material_issue_id: id, issue_number: number } = problem.in_effect_material_issue;
    return { kind: MATERIAL_ISSUE_LABEL, to: `/material-issues/${id}`, label: issueNumberLine(number) };
  }
  if (problem.in_effect_material_return) {
    const { material_return_id: id, return_number: number } = problem.in_effect_material_return;
    return { kind: RETURN_MATERIAL_LABEL, to: `/material-returns/${id}`, label: returnNumberLine(number) };
  }
  if (problem.in_effect_replacement) {
    const { replacement_id: id, replacement_number: number } = problem.in_effect_replacement;
    return { kind: REPLACE_LABEL, to: `/replacements/${id}`, label: replacementNumberLine(number) };
  }
  if (problem.in_effect_stock_adjustment) {
    const { stock_adjustment_id: id, adjustment_number: number } = problem.in_effect_stock_adjustment;
    return { kind: STOCK_ADJUSTMENT_LABEL, to: `/stock-adjustments/${id}`, label: adjustmentNumberLine(number) };
  }
  return null;
};
