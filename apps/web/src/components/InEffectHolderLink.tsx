import React from 'react';
import { Link } from 'react-router';
import { holderOf, type InEffectHolders } from './inEffectHolder';

/**
 * F012-T8 (#312): what holds the Stock Material a refusal names, linked to its page (#255 Q28; #304 Q13, Q14; #335 R15),
 * shown the same way wherever a refusal names one (start decision SQ3), and the Material Issue a Material Return's date
 * is before (#371 R4).
 */
export const InEffectHolderLink: React.FC<{ problem: InEffectHolders }> = ({ problem }) => {
  const holder = holderOf(problem);
  return holder === null ? null : (
    <>
      {' '}
      (<Link to={holder.to}>{holder.label}</Link>)
    </>
  );
};
