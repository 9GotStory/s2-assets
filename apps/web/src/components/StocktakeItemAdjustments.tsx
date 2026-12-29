import React from 'react';
import { Link } from 'react-router';
import { thaiDate } from './assignmentFacts';
import { adjustedQuantityLine, ADJUSTMENT_DATE_LABEL, adjustmentNumberLine, CITED_COUNT_STATE_TEXTS, STOCK_ADJUSTMENT_LABEL } from './stockAdjustmentFacts';
import type { CitingStockAdjustment } from './stocktakeFacts';
import { STRUCK_ROW, VoidedTag } from './VoidedTag';

/**
 * F014-T6 (#398 R9, #392 Q11, Q20): the Stock Adjustments that cite a count of a Stocktake Item, on its page: each with its
 * date and what it adjusted, struck through once voided, and whether the count it cites was replaced or voided since.
 */
export const StocktakeItemAdjustments: React.FC<{ adjustments: CitingStockAdjustment[] }> = ({ adjustments }) => (
  <section aria-label={STOCK_ADJUSTMENT_LABEL} id="stocktake-item-adjustments">
    <h2 style={{ fontSize: '1.125rem', fontWeight: 600, color: '#111827', margin: '1.5rem 0 0.75rem 0' }}>{STOCK_ADJUSTMENT_LABEL}</h2>
    <ul style={{ listStyle: 'none', margin: 0, padding: 0, borderTop: '1px solid #e5e7eb' }}>
      {adjustments.map((adjustment) => (
        <li
          key={adjustment.stock_adjustment_id}
          data-testid={`stocktake-item-adjustment-${adjustment.adjustment_number}`}
          style={{ padding: '0.75rem 0', borderBottom: '1px solid #e5e7eb', fontSize: '0.875rem', color: '#4b5563', overflowWrap: 'anywhere' }}
        >
          <Link to={`/stock-adjustments/${adjustment.stock_adjustment_id}`} style={{ color: '#2563eb', textDecoration: 'underline', fontWeight: 500 }}>
            {adjustmentNumberLine(adjustment.adjustment_number)}
          </Link>
          {adjustment.is_voided && <VoidedTag testId={`stocktake-item-adjustment-${adjustment.adjustment_number}-voided`} />}
          <div style={adjustment.is_voided ? STRUCK_ROW : undefined}>
            {ADJUSTMENT_DATE_LABEL} <time dateTime={adjustment.adjustment_date}>{thaiDate(adjustment.adjustment_date)}</time> · {adjustedQuantityLine(adjustment)}
          </div>
          {adjustment.count_state !== 'CURRENT' && <div>{CITED_COUNT_STATE_TEXTS[adjustment.count_state]}</div>}
        </li>
      ))}
    </ul>
  </section>
);
