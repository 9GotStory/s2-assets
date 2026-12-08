import React from 'react';
import { Link } from 'react-router';
import { issueNumberLine } from './materialIssueFacts';
import { receiptNumberLine } from './materialReceiptFacts';
import { openingBalanceNumberLine, type ConfirmProblem } from './openingBalanceFacts';

// The page and the number of what holds the Stock Material a problem names, or null when it names none. The API sends
// at most one, in the order Opening Balance, Material Receipt, Material Issue (#304 Q13, Q14).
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
  return null;
};

/**
 * F012-T8 (#312): what holds the Stock Material an Opening Balance refusal names, linked to its page: an Opening
 * Balance, a Material Receipt or a Material Issue (#255 Q28; #304 Q13, Q14). The Opening Balance correction form and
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
