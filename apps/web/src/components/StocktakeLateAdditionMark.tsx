import React from 'react';
import { thaiDateTime } from './assignmentFacts';
import type { LateAddition } from './stocktakeFacts';
import { LATE_ADDITION_LABEL } from './verificationFacts';

/** "เพิ่มเข้ารอบภายหลัง" on a Stocktake Item, in the list and on its page: who added it, when and why (F014-T4, #396 R6). */
export const StocktakeLateAdditionMark: React.FC<{ lateAddition: LateAddition; testId: string }> = ({ lateAddition, testId }) => (
  <div data-testid={testId} style={{ color: '#6b21a8', marginTop: '0.25rem', fontSize: '0.875rem', overflowWrap: 'anywhere' }}>
    <span style={{ fontWeight: 600 }}>{LATE_ADDITION_LABEL}</span> โดย {lateAddition.recorded_by_username} เมื่อ <time dateTime={lateAddition.recorded_at}>{thaiDateTime(lateAddition.recorded_at)}</time>
    <div style={{ whiteSpace: 'pre-line' }}>เหตุผล: {lateAddition.reason}</div>
  </div>
);
