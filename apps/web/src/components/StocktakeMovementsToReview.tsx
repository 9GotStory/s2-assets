import React from 'react';
import { thaiDate, thaiDateTime } from './assignmentFacts';
import { EFFECTIVE_DATE_LABEL, RECORDED_AT_LABEL, STOCK_MOVEMENT_KIND_LABELS } from './stockMovementFacts';
import { StockMovementSourceLink } from './StockMovementSourceLink';
import { MOVEMENT_TIMING_LABELS, MOVEMENT_TO_REVIEW_LABEL, type MovementsToReview } from './stocktakeFacts';

/**
 * รายการเคลื่อนไหวที่ต้องตรวจสอบ of a Stocktake Item's current count, with their sum, and nothing with none (F014-T5, #397 R9).
 * Each quantity is in the Stock Movements' own Base Unit, which a Stock Material with a Stock Movement keeps: the Item may have
 * joined its Round with another. Rows that wrap, not a table, so that a phone needs no sideways scroll (#392 Q19).
 */
export const StocktakeMovementsToReview: React.FC<{ movements: MovementsToReview }> = ({ movements }) =>
  movements.items.length > 0 && (
    <section
      id="stocktake-movements-to-review"
      aria-labelledby="stocktake-movements-to-review-heading"
      style={{ margin: '1.5rem 0', padding: '0.75rem 1rem', borderRadius: '6px', backgroundColor: '#fffbeb', border: '1px solid #fcd34d', fontSize: '0.875rem', color: '#374151', overflowWrap: 'anywhere' }}
    >
      <h2 id="stocktake-movements-to-review-heading" style={{ fontSize: '1.125rem', fontWeight: 600, color: '#92400e', margin: '0 0 0.5rem 0' }}>
        {MOVEMENT_TO_REVIEW_LABEL}
      </h2>
      <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
        {movements.items.map((movement) => (
          <li key={movement.id} data-testid={`stocktake-movement-to-review-${movement.id}`} style={{ padding: '0.5rem 0', borderBottom: '1px solid #fde68a' }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.25rem 0.75rem' }}>
              <span style={{ fontWeight: 600, color: '#111827' }}>{STOCK_MOVEMENT_KIND_LABELS[movement.kind]}</span>
              <span style={{ color: '#92400e' }}>{MOVEMENT_TIMING_LABELS[movement.timing]}</span>
            </div>
            <div>
              <StockMovementSourceLink source={movement.source} />
            </div>
            <div>
              {EFFECTIVE_DATE_LABEL}: <time dateTime={movement.effective_date}>{thaiDate(movement.effective_date)}</time>
            </div>
            <div>
              {RECORDED_AT_LABEL}: <time dateTime={movement.recorded_at}>{thaiDateTime(movement.recorded_at)}</time>
            </div>
            <div>
              จำนวน: {movement.base_quantity} {movement.base_unit.name}
            </div>
          </li>
        ))}
      </ul>
      <p id="stocktake-movements-to-review-sum" style={{ margin: '0.5rem 0 0 0', fontWeight: 600, color: '#111827' }}>
        รวม: {movements.base_quantity} {movements.items[0].base_unit.name}
      </p>
    </section>
  );
