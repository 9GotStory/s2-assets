import React from 'react';
import { conflictActionStyle, conflictBoxStyle } from './AssignmentConflictWarning';
import { thaiDate } from './assignmentFacts';
import { NEGATIVE_RUNNING_BALANCE_LABEL, type NewNegativeRunningBalance } from './materialFacts';

// The mark of a Negative Running Balance beside a balance, on a movement row and on a row of the Stock Material list:
// amber, as the warning that asks about it, where ต่ำกว่าขั้นต่ำ is red.
export const negativeBalanceBadgeStyle: React.CSSProperties = {
  marginLeft: '0.5rem',
  padding: '0.125rem 0.5rem',
  backgroundColor: '#fef3c7',
  color: '#92400e',
  borderRadius: '9999px',
  fontSize: '0.75rem',
  fontWeight: 600,
  whiteSpace: 'nowrap',
};

export interface NegativeRunningBalanceWarningProps {
  balances: NewNegativeRunningBalance[];
  onConfirm: () => void;
  onBack: () => void;
}

/**
 * F013-T9 (#342): the Negative Running Balance warning (คงเหลือติดลบย้อนหลัง) a stock write was refused with
 * (NEGATIVE_RUNNING_BALANCE): each Stock Material with the first date the write would make below nothing (#332 Q10,
 * Q18, P6; start decision 7975462297, SQ5). Nothing is saved until the Supply Officer confirms again: the system shows
 * it and never refuses for it (ADR 0006). It sits under the form's save button (R6).
 */
export const NegativeRunningBalanceWarning: React.FC<NegativeRunningBalanceWarningProps> = ({ balances, onConfirm, onBack }) => (
  <div role="alert" data-testid="negative-running-balance-warning" style={{ ...conflictBoxStyle, marginTop: '1rem', marginBottom: 0 }}>
    <div style={{ fontWeight: 600 }}>การบันทึกนี้จะทำให้{NEGATIVE_RUNNING_BALANCE_LABEL}</div>
    <ul data-testid="negative-running-balance-list" style={{ margin: '0.5rem 0', paddingLeft: '1.25rem' }}>
      {balances.map(({ stock_material_id: id, name, first_date: date }) => (
        <li key={id} data-testid={`negative-running-balance-${id}`}>
          {name} ตั้งแต่วันที่ {thaiDate(date)}
        </li>
      ))}
    </ul>
    <div style={{ marginBottom: '0.5rem' }}>ตรวจวันที่และจำนวนให้ตรงกับที่เกิดขึ้นจริง ถ้าถูกต้องแล้วให้ยืนยันอีกครั้ง</div>
    <div style={{ display: 'flex', gap: '0.5rem' }}>
      <button type="button" id="negative-running-balance-confirm" onClick={onConfirm} style={{ ...conflictActionStyle, backgroundColor: '#b45309', color: '#ffffff', border: 'none' }}>
        ยืนยันอีกครั้ง
      </button>
      <button type="button" id="negative-running-balance-back" onClick={onBack} style={{ ...conflictActionStyle, backgroundColor: '#ffffff', color: '#92400e', border: '1px solid #f59e0b' }}>
        กลับไปแก้ไข
      </button>
    </div>
  </div>
);
