import React, { useState } from 'react';
import { VOIDED_LABEL } from './loanFacts';
import { LoanSaveForm } from './LoanSaveForm';
import { ReasonField } from './OutstandingItemFields';
import { refusalProblems } from './RefusalProblems';
import {
  COUNT_CORRECTION_LABEL,
  COUNT_CORRECTION_REASON_LABEL,
  COUNT_CORRECTION_REFUSAL_NAMES,
  CURRENT_COUNT_LABEL,
  NOT_COUNTED_LABEL,
  physicalQuantityLine,
  type StocktakeCount,
  type StocktakeItemDetail,
} from './stocktakeFacts';
import { changedItemRefusal } from './StocktakeCountRefusal';

export interface StocktakeCountVoidFormProps {
  item: StocktakeItemDetail;
  // The current count the user saw, which the void names.
  count: StocktakeCount;
  csrfToken: string;
  // Called with the count current after the void, or null for none.
  onVoided: (current: StocktakeCount | null) => void;
  // Reads the Item again, after a refusal that says it changed.
  onReload: () => void;
  onCancel: () => void;
  onPermissionRevoked: (statusCode?: number) => void;
}

/**
 * "แก้ไขรายการที่บันทึกผิด": a Count Correction voids the Item's current count, such as one entered for the wrong Stock
 * Material, with a reason (F014-T3, #395; #392 Q11). The server decides every rule.
 */
export const StocktakeCountVoidForm: React.FC<StocktakeCountVoidFormProps> = ({ item, count, csrfToken, onVoided, onReload, onCancel, onPermissionRevoked }) => {
  const [reason, setReason] = useState('');
  return (
    <LoanSaveForm
      idPrefix="stocktake-void"
      heading={COUNT_CORRECTION_LABEL}
      saveUrl={`/stocktake-rounds/${item.round.id}/items/${item.id}/count-corrections`}
      csrfToken={csrfToken}
      requestError={() => (reason.trim() === '' ? `กรุณาระบุ${COUNT_CORRECTION_REASON_LABEL}` : null)}
      requestBody={() => ({ count_revision_id: count.id, reason })}
      refusedList={(body) =>
        changedItemRefusal(body, { action: 'ยกเลิก', sawNone: false, idPrefix: 'stocktake-void', onReload }) ?? refusalProblems(body, COUNT_CORRECTION_REFUSAL_NAMES, 'ยกเลิก', 'stocktake-void-problems')
      }
      forbiddenMessage={`คุณไม่มีสิทธิ์ยกเลิก${CURRENT_COUNT_LABEL}`}
      refusedMessage={`ไม่สามารถยกเลิก${CURRENT_COUNT_LABEL}ได้`}
      onSaved={async (body) => onVoided(body.current_count)}
      onCancel={onCancel}
      onPermissionRevoked={onPermissionRevoked}
    >
      {(isLocked) => (
        <fieldset disabled={isLocked} style={{ border: 'none', padding: 0, margin: '0 0 1rem 0', minWidth: 0 }}>
          <p id="stocktake-void-guidance" style={{ margin: '0 0 0.75rem 0', fontSize: '0.875rem', color: '#92400e', overflowWrap: 'anywhere' }}>
            {CURRENT_COUNT_LABEL} {physicalQuantityLine(count)} นี้จะยังแสดงแบบขีดฆ่าเป็น “{VOIDED_LABEL}” {CURRENT_COUNT_LABEL}ก่อนหน้าที่ไม่ได้ยกเลิกจะกลับมาใช้ หรือรายการจะกลับเป็น “{NOT_COUNTED_LABEL}”
          </p>
          <ReasonField idPrefix="stocktake-void" label={COUNT_CORRECTION_REASON_LABEL} value={reason} onChange={setReason} />
        </fieldset>
      )}
    </LoanSaveForm>
  );
};
