import React from 'react';
import { Link } from 'react-router';
import { issueNumberLine } from './materialIssueFacts';
import { receiptNumberLine } from './materialReceiptFacts';
import { openingBalanceNumberLine, type ConfirmProblem } from './openingBalanceFacts';

/**
 * F012-T8 (#312): what holds the Stock Material an Opening Balance refusal names, linked to its page: an Opening
 * Balance, a Material Receipt or a Material Issue, whichever the problem carries (#255 Q28; #304 Q13, Q14). The
 * Opening Balance correction form and the Opening Balance page's confirm show it the same way (start decision SQ3).
 */
export const InEffectHolderLink: React.FC<{ problem: ConfirmProblem }> = ({ problem }) => (
  <>
    {problem.in_effect_opening_balance && (
      <>
        {' '}
        (<Link to={`/opening-balances/${problem.in_effect_opening_balance.opening_balance_id}`}>{openingBalanceNumberLine(problem.in_effect_opening_balance.opening_balance_number)}</Link>)
      </>
    )}
    {problem.in_effect_material_receipt && (
      <>
        {' '}
        (<Link to={`/material-receipts/${problem.in_effect_material_receipt.material_receipt_id}`}>{receiptNumberLine(problem.in_effect_material_receipt.receipt_number)}</Link>)
      </>
    )}
    {problem.in_effect_material_issue && (
      <>
        {' '}
        (<Link to={`/material-issues/${problem.in_effect_material_issue.material_issue_id}`}>{issueNumberLine(problem.in_effect_material_issue.issue_number)}</Link>)
      </>
    )}
  </>
);
