import React from 'react';
import { thaiDateTime } from './assignmentFacts';
import { VoidedMark } from './LoanBadges';
import { voidedStyle } from './loanFacts';
import { COUNTED_AT_LABEL, countDifferenceLine, EXPECTED_QUANTITY_LABEL, physicalQuantityLine, type ListedStocktakeCount } from './stocktakeFacts';

const lineStyle: React.CSSProperties = { whiteSpace: 'pre-line', overflowWrap: 'anywhere' };

/**
 * ประวัติการนับ: every Count Revision of a Stocktake Item, newest first (F014-T3, #395 R12). A voided one stays, struck
 * through, with the reason, who and when of its Count Correction beside it.
 */
export const StocktakeCountRevisionList: React.FC<{ revisions: ListedStocktakeCount[] }> = ({ revisions }) => (
  <ol id="stocktake-count-revisions" style={{ listStyle: 'none', margin: 0, padding: 0, fontSize: '0.875rem', color: '#374151' }}>
    {revisions.map((count) => {
      const testId = `stocktake-count-revision-${count.revision_number}`;
      return (
        <li key={count.id} data-testid={testId} style={{ borderLeft: '3px solid #e5e7eb', padding: '0.25rem 0 0.25rem 0.75rem', marginBottom: '0.75rem' }}>
          <div style={{ fontWeight: 600 }}>
            ครั้งที่ {count.revision_number}
            {count.correction && <VoidedMark testId={`${testId}-voided`} />}
          </div>
          <div data-testid={`${testId}-facts`} style={count.correction ? { ...lineStyle, ...voidedStyle } : lineStyle}>
            <div>
              {physicalQuantityLine(count)} · {countDifferenceLine(count.count_difference, count.base_unit.name)}
            </div>
            <div>
              {EXPECTED_QUANTITY_LABEL}: {count.expected_quantity} {count.base_unit.name}
            </div>
            <div>
              {COUNTED_AT_LABEL}: <time dateTime={count.counted_at}>{thaiDateTime(count.counted_at)}</time>
            </div>
            {count.note !== null && <div>หมายเหตุ: {count.note}</div>}
            <div>
              บันทึกโดย {count.recorded_by_username} เมื่อ <time dateTime={count.recorded_at}>{thaiDateTime(count.recorded_at)}</time>
            </div>
          </div>
          {count.correction && (
            <div data-testid={`${testId}-correction`} style={{ ...lineStyle, marginTop: '0.25rem', color: '#991b1b' }}>
              ยกเลิกโดย {count.correction.recorded_by_username} เมื่อ <time dateTime={count.correction.recorded_at}>{thaiDateTime(count.correction.recorded_at)}</time> เหตุผล: {count.correction.reason}
            </div>
          )}
        </li>
      );
    })}
  </ol>
);
