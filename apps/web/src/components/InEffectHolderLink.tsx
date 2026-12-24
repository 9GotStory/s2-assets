import React from 'react';
import { Link } from 'react-router';
import { issueNumberLine } from './materialIssueFacts';
import { receiptNumberLine } from './materialReceiptFacts';
import { returnNumberLine } from './materialReturnFacts';
import { openingBalanceNumberLine, type ConfirmProblem } from './openingBalanceFacts';
import { replacementNumberLine } from './replacementFacts';
import { adjustmentNumberLine } from './stockAdjustmentFacts';

// The page and the number of what holds the Stock Material a problem names, or null when it names none. The API sends
// at most one, in the order Opening Balance, Material Receipt, Material Issue (#304 Q13, Q14), then a Material Return
// without a Material Request (F013-T3, #335 R15), then a Replacement (F013-T5, #337 R12), then a Stock Adjustment
// (F013-T8, #340 R13).
const holderOf = (problem: ConfirmProblem): { to: string; label: string } | null => {
  if (problem.in_effect_opening_balance) {
    const { opening_balance_id: id, opening_balance_number: number } = problem.in_effect_opening_balance;
    return { to: `/opening-balances/${id}`, label: openingBalanceNumberLine(number) };
  }
  if (problem.in_effect_material_receipt) {
    const { material_receipt_id: id, receipt_number: number } = problem.in_effect_material_receipt;
    return { to: `/material-receipts/${id}`, label: receiptNumberLine(number) };
  }
  if (problem.in_effect_material_issue) {
    const { material_issue_id: id, issue_number: number } = problem.in_effect_material_issue;
    return { to: `/material-issues/${id}`, label: issueNumberLine(number) };
  }
  if (problem.in_effect_material_return) {
    const { material_return_id: id, return_number: number } = problem.in_effect_material_return;
    return { to: `/material-returns/${id}`, label: returnNumberLine(number) };
  }
  if (problem.in_effect_replacement) {
    const { replacement_id: id, replacement_number: number } = problem.in_effect_replacement;
    return { to: `/replacements/${id}`, label: replacementNumberLine(number) };
  }
  if (problem.in_effect_stock_adjustment) {
    const { stock_adjustment_id: id, adjustment_number: number } = problem.in_effect_stock_adjustment;
    return { to: `/stock-adjustments/${id}`, label: adjustmentNumberLine(number) };
  }
  return null;
};

/**
 * F012-T8 (#312): what holds the Stock Material an Opening Balance refusal names, linked to its page: an Opening
 * Balance, a Material Receipt, a Material Issue or a Material Return without a Material Request (#255 Q28; #304 Q13,
 * Q14; #335 R15). The Opening Balance correction form and
 * the Opening Balance page's confirm show it the same way (start decision SQ3).
 */
export const InEffectHolderLink: React.FC<{ problem: ConfirmProblem }> = ({ problem }) => {
  const holder = holderOf(problem);
  return holder === null ? null : (
    <>
      {' '}
      (<Link to={holder.to}>{holder.label}</Link>)
    </>
  );
};
