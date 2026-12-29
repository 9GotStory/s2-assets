import React from 'react';
import { ADJUSTMENT_MAX_LINES, STOCK_ADJUSTMENT_LABEL } from './stockAdjustmentFacts';

const buttonStyle: React.CSSProperties = { padding: '0.375rem 0.875rem', backgroundColor: '#f3f4f6', color: '#374151', border: '1px solid #d1d5db', borderRadius: '6px', fontSize: '0.875rem' };

/**
 * F014-T6 (#398 SQ1, R12): how many Stocktake Items a Round's page has chosen to adjust, on whichever of its pages they are,
 * with "เลือกทั้งหน้านี้", "ล้างที่เลือก" and "ปรับยอดวัสดุ", which takes at most 200 at a time (#392 P7).
 */
export const StocktakeAdjustmentChoice: React.FC<{ chosenCount: number; onChoosePage: () => void; onClear: () => void; onAdjust: () => void }> = ({
  chosenCount,
  onChoosePage,
  onClear,
  onAdjust,
}) => {
  const isTooMany = chosenCount > ADJUSTMENT_MAX_LINES;
  const mayAdjust = chosenCount > 0 && !isTooMany;
  return (
    <div id="stocktake-adjust-choice" style={{ padding: '0.75rem', marginBottom: '1rem', backgroundColor: '#f9fafb', border: '1px solid #e5e7eb', borderRadius: '6px', fontSize: '0.875rem', color: '#374151' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem 0.75rem' }}>
        <span role="status" id="stocktake-adjust-chosen-count" style={{ fontWeight: 600 }}>
          เลือกไว้ {chosenCount} รายการ
        </span>
        <button type="button" id="stocktake-adjust-choose-page" onClick={onChoosePage} style={buttonStyle}>
          เลือกทั้งหน้านี้
        </button>
        <button type="button" id="stocktake-adjust-clear" disabled={chosenCount === 0} onClick={onClear} style={buttonStyle}>
          ล้างที่เลือก
        </button>
        <button
          type="button"
          id="stocktake-adjust-action"
          disabled={!mayAdjust}
          onClick={onAdjust}
          style={{ ...buttonStyle, fontWeight: 500, ...(mayAdjust ? { backgroundColor: '#2563eb', borderColor: '#2563eb', color: '#ffffff' } : { color: '#6b7280' }) }}
        >
          {STOCK_ADJUSTMENT_LABEL}
        </button>
      </div>
      {isTooMany && (
        <p role="alert" id="stocktake-adjust-too-many" style={{ margin: '0.5rem 0 0 0', color: '#991b1b' }}>
          เลือกได้ไม่เกิน {ADJUSTMENT_MAX_LINES} รายการต่อครั้ง
        </p>
      )}
    </div>
  );
};
