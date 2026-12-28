import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { thaiDateTime } from './assignmentFacts';
import { formatScaledProduct, productLess, scaledProduct } from './exactDecimal';
import { LoanSaveForm } from './LoanSaveForm';
import { BASE_UNIT_LABEL, UNIT_LABEL } from './materialFacts';
import { fieldInputStyle, fieldLabelStyle } from './ReferenceContextFields';
import { LineRefusals, refusalProblems } from './RefusalProblems';
import type { RefusalProblem } from './refusalText';
import {
  COUNT_DIFFERENCE_LABEL,
  COUNTED_AT_LABEL,
  countDifferenceLine,
  CURRENT_COUNT_LABEL,
  enteredMoment,
  EXPECTED_QUANTITY_LABEL,
  PHYSICAL_QUANTITY_LABEL,
  physicalQuantityLine,
  STOCKTAKE_COUNT_REFUSAL_NAMES,
  STOCKTAKE_ROUND_LABEL,
  type StocktakeCount,
  type StocktakeItemDetail,
  type StocktakeRoundState,
} from './stocktakeFacts';
import { ROUND_STATE_LABELS } from './verificationFacts';

export interface StocktakeCountFormProps {
  item: StocktakeItemDetail;
  csrfToken: string;
  // The Counted At the last count was given, 'YYYY-MM-DDTHH:mm' in Asia/Bangkok, or null for now.
  carriedCountedAt: string | null;
  // Called with the count as kept and the Counted At it was given.
  onSaved: (count: StocktakeCount, countedAt: string | null) => void;
  // Reads the Item again, after a refusal that says it changed.
  onReload: () => void;
  onCancel: () => void;
  onPermissionRevoked: (statusCode?: number) => void;
}

// What the system knew at a Counted At, or why a count then would be refused.
type ExpectedAnswer = { expected_quantity?: string; problems?: RefusalProblem[] };

const fieldStyle: React.CSSProperties = { marginBottom: '0.75rem' };
const linkButtonStyle: React.CSSProperties = { padding: '0.375rem 0.875rem', backgroundColor: '#f3f4f6', color: '#374151', border: '1px solid #d1d5db', borderRadius: '6px', fontSize: '0.875rem' };
const hintStyle: React.CSSProperties = { margin: '0 0 0.75rem 0', fontSize: '0.875rem', color: '#4b5563' };

const readExpected = async (url: string, signal: AbortSignal): Promise<ExpectedAnswer> => {
  const res = await fetch(url, { credentials: 'include', signal });
  const body = await res.json().catch(() => null);
  if (res.ok || Array.isArray(body?.problems)) {
    return body;
  }
  throw new Error(`HTTP ${res.status}`);
};

/**
 * "บันทึกและไปรายการถัดไป": counts a Stocktake Item Not Counted (F014-T2, #394; #392 Q5 to Q7): one quantity in one active
 * Unit, now or at a Counted At entered, with the quantity in the Base Unit, the Expected Quantity then and the Count
 * Difference as they are typed. The server works them out again and decides everything this form checks.
 */
export const StocktakeCountForm: React.FC<StocktakeCountFormProps> = ({ item, csrfToken, carriedCountedAt, onSaved, onReload, onCancel, onPermissionRevoked }) => {
  const baseUnit = item.units.find(({ is_base }) => is_base)!;
  const [quantity, setQuantity] = useState('');
  const [unitId, setUnitId] = useState(baseUnit.unit_id);
  // Null for now; '' while a time to enter is asked for and none is.
  const [countedAt, setCountedAt] = useState(carriedCountedAt);
  const [note, setNote] = useState('');

  const itemUrl = `/stocktake-rounds/${item.round.id}/items/${item.id}`;
  const expected = useQuery<ExpectedAnswer>({
    queryKey: ['stocktake-expected-quantity', item.id, countedAt],
    queryFn: ({ signal }) => readExpected(`${itemUrl}/expected-quantity${countedAt === null ? '' : `?${new URLSearchParams({ counted_at: countedAt })}`}`, signal),
    enabled: countedAt !== '',
  });

  const chosenMoment = countedAt === null ? null : enteredMoment(countedAt);
  // None when the latest read no longer has the Unit chosen: another is to be chosen, never put in its place.
  const unit = item.units.find(({ unit_id }) => unit_id === unitId);
  const product = unit ? scaledProduct(quantity, unit.conversion_factor!) : null;
  // A failed read hides what an earlier one showed.
  const answer = expected.isError ? undefined : expected.data;
  const expectedQuantity = answer?.expected_quantity;

  const requestError = (): string | null => {
    if (quantity.trim() === '') {
      return `กรุณากรอก${PHYSICAL_QUANTITY_LABEL} ถ้าไม่มีของเลยให้กรอก 0`;
    }
    if (!unit) {
      return `กรุณาเลือก${UNIT_LABEL}`;
    }
    return countedAt === '' ? `กรุณาระบุ${COUNTED_AT_LABEL}` : null;
  };

  const refusedList = (body: any): React.ReactNode => {
    const reload = (
      <button type="button" id="stocktake-count-reload" onClick={onReload}>
        โหลดข้อมูลล่าสุด
      </button>
    );
    if (body?.code === 'STOCKTAKE_COUNT_CHANGED') {
      const count = body.current_count as StocktakeCount;
      return (
        <>
          บันทึกไม่ได้ เพราะรายการนี้มี{CURRENT_COUNT_LABEL}แล้ว: {physicalQuantityLine(count)} บันทึกโดย {count.recorded_by_username} เมื่อ {thaiDateTime(count.recorded_at)} {reload}
        </>
      );
    }
    if (body?.code === 'STOCKTAKE_ROUND_NOT_OPEN') {
      return (
        <>
          บันทึกไม่ได้ เพราะ{STOCKTAKE_ROUND_LABEL}นี้{ROUND_STATE_LABELS[body.state as StocktakeRoundState]} {reload}
        </>
      );
    }
    return refusalProblems(body, STOCKTAKE_COUNT_REFUSAL_NAMES, 'บันทึก', 'stocktake-count-problems');
  };

  return (
    <LoanSaveForm
      idPrefix="stocktake-count"
      heading={`บันทึก${CURRENT_COUNT_LABEL}`}
      saveUrl={`${itemUrl}/counts`}
      csrfToken={csrfToken}
      requestError={requestError}
      requestBody={() => ({ quantity: quantity.trim(), unit_id: unitId, counted_at: countedAt, note })}
      refusedList={refusedList}
      forbiddenMessage={`คุณไม่มีสิทธิ์บันทึก${CURRENT_COUNT_LABEL}`}
      refusedMessage={`ไม่สามารถบันทึก${CURRENT_COUNT_LABEL}ได้`}
      submitLabel="บันทึกและไปรายการถัดไป"
      onSaved={async (body) => onSaved(body, countedAt)}
      onCancel={onCancel}
      onPermissionRevoked={onPermissionRevoked}
    >
      {(isLocked) => (
        <fieldset disabled={isLocked} style={{ border: 'none', padding: 0, margin: '0 0 1rem 0', minWidth: 0 }}>
          <p id="stocktake-count-guidance" style={hintStyle}>
            นับเฉพาะของที่ยังจ่ายได้ ของที่ชำรุดหรือหมดอายุไม่ต้องนับรวม ให้เขียนไว้ในหมายเหตุ
          </p>
          <div style={{ ...fieldStyle, display: 'flex', flexWrap: 'wrap', gap: '0.75rem' }}>
            <div style={{ flex: '1 1 9rem', minWidth: 0 }}>
              <label htmlFor="stocktake-count-quantity" style={fieldLabelStyle}>
                {PHYSICAL_QUANTITY_LABEL}
              </label>
              <input
                id="stocktake-count-quantity"
                type="text"
                inputMode="decimal"
                autoComplete="off"
                value={quantity}
                maxLength={30}
                onChange={(e) => setQuantity(e.target.value)}
                style={fieldInputStyle}
              />
            </div>
            <div style={{ flex: '1 1 9rem', minWidth: 0 }}>
              <label htmlFor="stocktake-count-unit" style={fieldLabelStyle}>
                {UNIT_LABEL}
              </label>
              <select id="stocktake-count-unit" value={unitId} onChange={(e) => setUnitId(e.target.value)} style={fieldInputStyle}>
                {!unit && <option value="">เลือก{UNIT_LABEL}</option>}
                {item.units.map(({ unit_id: id, name, is_base: isBase, conversion_factor: factor }) => (
                  <option key={id} value={id}>
                    {isBase ? name : `${name} (${factor} ${baseUnit.name})`}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div style={fieldStyle}>
            {countedAt === null ? (
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.25rem 0.75rem', fontSize: '0.9375rem', color: '#111827' }}>
                <span id="stocktake-count-now">{COUNTED_AT_LABEL}: เวลาที่กดบันทึก</span>
                <button type="button" id="stocktake-count-change-time" onClick={() => setCountedAt('')} style={linkButtonStyle}>
                  เปลี่ยนเวลา
                </button>
              </div>
            ) : (
              <>
                <label htmlFor="stocktake-count-counted-at" style={fieldLabelStyle}>
                  {COUNTED_AT_LABEL}
                </label>
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem 0.75rem' }}>
                  <input
                    id="stocktake-count-counted-at"
                    type="datetime-local"
                    value={countedAt}
                    onChange={(e) => setCountedAt(e.target.value)}
                    style={{ ...fieldInputStyle, flex: '1 1 12rem', width: 'auto', minWidth: 0 }}
                  />
                  <button type="button" id="stocktake-count-use-now" onClick={() => setCountedAt(null)} style={linkButtonStyle}>
                    ใช้เวลาที่กดบันทึก
                  </button>
                </div>
                {chosenMoment !== null && (
                  <p id="stocktake-count-chosen-time" style={{ margin: '0.375rem 0 0 0', fontSize: '0.875rem', color: '#111827', fontWeight: 500 }}>
                    {countedAt === carriedCountedAt && 'ใช้เวลาเดียวกับรายการก่อนหน้า: '}
                    {thaiDateTime(chosenMoment)}
                  </p>
                )}
              </>
            )}
            <LineRefusals problems={answer?.problems} names={STOCKTAKE_COUNT_REFUSAL_NAMES} testId="stocktake-count-time-problems" />
          </div>

          <div role="status" style={{ marginBottom: '0.75rem', padding: '0.75rem', backgroundColor: '#f9fafb', borderRadius: '6px', fontSize: '0.9375rem', color: '#111827', overflowWrap: 'anywhere' }}>
            <div>
              {PHYSICAL_QUANTITY_LABEL} ({BASE_UNIT_LABEL}):{' '}
              <span id="stocktake-count-base-quantity" style={{ fontWeight: 600 }}>
                {product === null ? '–' : `${formatScaledProduct(product)} ${baseUnit.name}`}
              </span>
            </div>
            <div>
              {EXPECTED_QUANTITY_LABEL}:{' '}
              <span id="stocktake-count-expected" style={{ fontWeight: 600 }}>
                {expectedQuantity === undefined ? (expected.isFetching ? 'กำลังโหลด...' : '–') : `${expectedQuantity} ${baseUnit.name}`}
              </span>
            </div>
            <div>
              {COUNT_DIFFERENCE_LABEL}:{' '}
              <span id="stocktake-count-difference" style={{ fontWeight: 600 }}>
                {expectedQuantity === undefined || product === null ? '–' : countDifferenceLine(productLess(product, expectedQuantity), baseUnit.name)}
              </span>
            </div>
          </div>
          {expected.isError && (
            <p role="alert" id="stocktake-count-expected-error" style={{ margin: '0 0 0.75rem 0', fontSize: '0.875rem', color: '#991b1b' }}>
              ไม่สามารถโหลด{EXPECTED_QUANTITY_LABEL}ได้{' '}
              <button type="button" id="stocktake-count-expected-retry" onClick={() => expected.refetch()}>
                ลองใหม่
              </button>
            </p>
          )}

          <div style={fieldStyle}>
            <label htmlFor="stocktake-count-note" style={fieldLabelStyle}>
              หมายเหตุ เช่น หมดอายุ 2 กล่อง (ไม่บังคับ)
            </label>
            <textarea id="stocktake-count-note" value={note} maxLength={2000} rows={2} onChange={(e) => setNote(e.target.value)} style={fieldInputStyle} />
          </div>
        </fieldset>
      )}
    </LoanSaveForm>
  );
};
