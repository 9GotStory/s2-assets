import React from 'react';
import { OFF_PLAN_LABEL } from './materialIssueFacts';

const offPlanStyle: React.CSSProperties = {
  display: 'inline-block',
  fontSize: '0.75rem',
  color: '#92400e',
  backgroundColor: '#fef3c7',
  borderRadius: '9999px',
  padding: '0.0625rem 0.5rem',
  whiteSpace: 'nowrap',
};

/**
 * F012-T3 (#307 R13, R14): the tag "จ่ายต่างจากแผน" after a Stock Material's name, on a line whose Stock Material the
 * Decision it keeps did not plan: on the issue form's summary, a Material Issue's page and a Material Request's Material
 * Issues, for the office alone (#304 Q20, Q21).
 */
export const OffPlanTag: React.FC<{ testId: string }> = ({ testId }) => (
  <>
    {' '}
    <span data-testid={testId} style={offPlanStyle}>
      {OFF_PLAN_LABEL}
    </span>
  </>
);
