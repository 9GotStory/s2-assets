import React from 'react';
import { VOIDED_LINE_LABEL } from './materialReceiptFacts';

// F013-T4 (#336 R12): the ยกเลิกแล้ว badge of a voided Material Return or Return Line, as a voided Receipt Line shows it:
// an inline-block, so a row's line-through does not strike it.
export const VoidedTag: React.FC<{ testId: string }> = ({ testId }) => (
  <span
    data-testid={testId}
    style={{ marginLeft: '0.5rem', padding: '0.125rem 0.5rem', backgroundColor: '#f3f4f6', color: '#4b5563', borderRadius: '9999px', fontSize: '0.75rem', fontWeight: 600, display: 'inline-block', textDecoration: 'none' }}
  >
    {VOIDED_LINE_LABEL}
  </span>
);
