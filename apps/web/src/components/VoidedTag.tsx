import React from 'react';
import { VOIDED_LINE_LABEL } from './materialReceiptFacts';
import type { VoidedFacts } from './materialReturnFacts';

const THAI_DATE_TIME = new Intl.DateTimeFormat('th-TH', { dateStyle: 'long', timeStyle: 'short', timeZone: 'Asia/Bangkok' });

// F013-T4 (#336 R12): a voided Return Line's row, struck through, on a Material Return's page and a Material Request's.
export const STRUCK_ROW: React.CSSProperties = { textDecoration: 'line-through', color: '#6b7280' };

// F013-T4 (#336 R12, story 28): the reason, who voided a Return Line and when, as both pages show them.
export const voidedFactsLine = ({ reason, voided_by_username: voidedBy, voided_at: voidedAt }: VoidedFacts): string =>
  `${VOIDED_LINE_LABEL}: ${reason} โดย ${voidedBy} เมื่อ ${THAI_DATE_TIME.format(new Date(voidedAt))}`;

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
