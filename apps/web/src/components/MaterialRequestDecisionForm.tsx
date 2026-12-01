import React, { useRef, useState } from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { formatScaled, scaled } from './exactDecimal';
import { LoanSaveForm } from './LoanSaveForm';
import { CONVERSION_FACTOR_LABEL, INACTIVE_LABEL, conversionLine } from './materialFacts';
import { fieldInputStyle, fieldLabelStyle } from './ReferenceContextFields';
import { NO_COMPATIBLE_STOCK_MATERIAL_LABEL, REQUESTABLE_MATERIAL_LABEL } from './requestableMaterialFacts';
import {
  ALLOWED_LABEL,
  ALLOWED_QUANTITY_LABEL,
  DECIDE_LABEL,
  DECISION_LABEL,
  DECISION_REASON_LABEL,
  DECISION_REASON_MAX_LENGTH,
  DENIED_LABEL,
  INCLUDE_INACTIVE_LABEL,
  MATERIAL_REQUEST_STALE_MESSAGE,
  PARTIALLY_ALLOWED_LABEL,
  PLANNED_ALLOCATION_LABEL,
  REQUESTED_ITEM_LABEL,
  REQUESTED_QUANTITY_LABEL,
  SAVE_DECISION_LABEL,
  type DecisionContext,
  type DecisionProblem,
  type MaterialRequestDetail,
  type RequestedItem,
} from './materialRequestFacts';

interface DecideFormProps {
  materialRequest: MaterialRequestDetail;
  requestedItem: RequestedItem;
  // The session's CSRF token: the page offers the form only once it is in hand (#135).
  csrfToken: string;
  // Reads the Material Request again and returns whether it could.
  onRefresh: () => Promise<boolean>;
  onSaved: () => Promise<void>;
  onCancel: () => void;
  onPermissionRevoked: (statusCode?: number) => void;
}

const radioStyle: React.CSSProperties = { display: 'inline-flex', alignItems: 'center', gap: '0.375rem', fontSize: '0.875rem', color: '#111827', marginRight: '1rem' };
const noteStyle: React.CSSProperties = { fontSize: '0.875rem', color: '#4b5563', margin: '0 0 1rem 0' };
const problemStyle: React.CSSProperties = { fontSize: '0.8125rem', color: '#991b1b', margin: '0.25rem 0 0 0' };

/**
 * "พิจารณา" on a Pending Requested Item (F011-T1, #271): the Supply Officer's Decision at the version the page read.
 * F011-T2 (#272): it reads the decision-context first and offers ให้จ่าย with the Planned Allocations over the current
 * Compatible Stock Materials, or ไม่ให้จ่าย with its reason, which the Requester sees (#270 MRQ-06, MRQ-31–MRQ-33, Q1,
 * Q4, Q8, Q20, P14).
 */
export const RequestedItemDecideForm: React.FC<DecideFormProps> = (props) => {
  const { materialRequest, requestedItem, onPermissionRevoked } = props;
  const context = useQuery<DecisionContext, Error & { status?: number }>({
    queryKey: ['decision-context', materialRequest.id, requestedItem.id, materialRequest.version],
    queryFn: async ({ signal }) => {
      const res = await fetch(`/material-requests/${encodeURIComponent(materialRequest.id)}/requested-items/${encodeURIComponent(requestedItem.id)}/decision-context`, {
        credentials: 'include',
        signal,
      });
      if (!res.ok) {
        // A lost session or grant: the page reads itself again and stops offering "พิจารณา".
        if (res.status === 401 || res.status === 403) {
          onPermissionRevoked(res.status);
        }
        const err = new Error(`HTTP ${res.status}`) as Error & { status?: number };
        err.status = res.status;
        throw err;
      }
      return res.json();
    },
    retry: false,
  });

  if (context.data === undefined) {
    return (
      <div style={{ border: '1px solid #e5e7eb', borderRadius: '6px', padding: '1rem', marginBottom: '1rem' }}>
        <h3 style={{ marginTop: 0, marginBottom: '0.75rem', fontSize: '1rem', fontWeight: 600, color: '#111827' }}>
          {DECIDE_LABEL} {requestedItem.requestable_material_name}
        </h3>
        {context.isError ? (
          <div role="alert" data-testid="requested-item-decide-load-error" style={noteStyle}>
            ไม่สามารถโหลดข้อมูลสำหรับ{DECIDE_LABEL}ได้{' '}
            <button type="button" onClick={() => void context.refetch()}>
              ลองใหม่
            </button>{' '}
            <button type="button" onClick={props.onCancel}>
              ปิด
            </button>
          </div>
        ) : (
          <div role="status" aria-busy="true" style={noteStyle}>
            กำลังโหลด...
          </div>
        )}
      </div>
    );
  }
  return <DecideForm {...props} context={context.data} />;
};

// The decide form once its decision-context is read.
const DecideForm: React.FC<DecideFormProps & { context: DecisionContext }> = ({ materialRequest, requestedItem, context, csrfToken, onRefresh, onSaved, onCancel, onPermissionRevoked }) => {
  const choices = context.compatible_stock_materials;
  const unit = context.requested_item.request_unit;
  const [outcome, setOutcome] = useState<'ALLOWED' | 'DENIED'>(choices.length > 0 ? 'ALLOWED' : 'DENIED');
  const [quantities, setQuantities] = useState<Record<string, string>>({});
  const [includeInactive, setIncludeInactive] = useState(false);
  const [reason, setReason] = useState('');
  // The problem a refusal names on a row, by Stock Material: a refusal names a row by its place in the request sent, and
  // the server names at most one problem a row (#270 P5).
  const [problems, setProblems] = useState<Record<string, string>>({});
  const sentRef = useRef<string[]>([]);

  // A row hidden as Inactive is not sent (R13).
  const shown = choices.filter((choice) => choice.is_active || includeInactive);
  const planned = shown.filter((choice) => (quantities[choice.stock_material_id] ?? '').trim() !== '');
  const amounts = planned.map((choice) => scaled(quantities[choice.stock_material_id]));
  const sum = amounts.some((amount) => amount === null) ? null : amounts.reduce<bigint>((total, amount) => total + amount!, 0n);
  const requested = scaled(context.requested_item.requested_quantity)!;
  // ให้จ่ายบางส่วน: the sum below what was asked; shown with the plan, which only ให้จ่าย shows.
  const partial = sum !== null && sum < requested;
  const reasonRequired = outcome === 'DENIED' || partial;

  const requestError = (): string | null => {
    if (outcome === 'ALLOWED' && planned.length === 0) {
      return `กรุณากรอก${ALLOWED_QUANTITY_LABEL}อย่างน้อยหนึ่งรายการ`;
    }
    if (reasonRequired && reason.trim() === '') {
      return `กรุณากรอก${DECISION_REASON_LABEL}เมื่อ${outcome === 'DENIED' ? DENIED_LABEL : PARTIALLY_ALLOWED_LABEL}`;
    }
    return null;
  };

  const requestBody = (): Record<string, unknown> => {
    setProblems({});
    if (outcome === 'DENIED') {
      return { expected_version: materialRequest.version, outcome, reason };
    }
    sentRef.current = planned.map(({ stock_material_id }) => stock_material_id);
    return {
      expected_version: materialRequest.version,
      outcome,
      planned_allocations: planned.map(({ stock_material_id }) => ({ stock_material_id, quantity: quantities[stock_material_id].trim() })),
      reason,
    };
  };

  // NOT_DECIDABLE names each problem's field: one of a row shows on that row, the others above the form (#270 P5).
  const refusedList = (body: any): React.ReactNode => {
    if (body?.code !== 'NOT_DECIDABLE') {
      return null;
    }
    const byRow: Record<string, string> = {};
    const others: string[] = [];
    for (const problem of body.problems as DecisionProblem[]) {
      const row = /^planned_allocations\[(\d+)\]/.exec(problem.field);
      const id = row === null ? undefined : sentRef.current[Number(row[1])];
      if (id === undefined) {
        others.push(problem.message);
      } else {
        byRow[id] = problem.message;
      }
    }
    setProblems(byRow);
    return (
      <>
        <p style={{ margin: 0 }}>ยังบันทึก{DECISION_LABEL}ไม่ได้ กรุณาแก้ไขตามที่ระบุ</p>
        {others.length > 0 && (
          <ul data-testid="requested-item-decide-problems" style={{ margin: '0.5rem 0 0 0', paddingLeft: '1.25rem' }}>
            {others.map((message) => (
              <li key={message}>{message}</li>
            ))}
          </ul>
        )}
      </>
    );
  };

  return (
    <LoanSaveForm
      idPrefix="requested-item-decide"
      heading={`${DECIDE_LABEL} ${requestedItem.requestable_material_name}`}
      saveUrl={`/material-requests/${encodeURIComponent(materialRequest.id)}/requested-items/${encodeURIComponent(requestedItem.id)}/decision`}
      csrfToken={csrfToken}
      requestError={requestError}
      requestBody={requestBody}
      refusedList={refusedList}
      forbiddenMessage={`คุณไม่มีสิทธิ์${DECIDE_LABEL}${REQUESTED_ITEM_LABEL}นี้`}
      refusedMessage={`ไม่สามารถบันทึก${DECISION_LABEL}นี้ได้`}
      staleMessage={MATERIAL_REQUEST_STALE_MESSAGE}
      submitLabel={SAVE_DECISION_LABEL}
      dismissLabel="ปิด"
      onRefresh={onRefresh}
      onSaved={onSaved}
      onCancel={onCancel}
      onPermissionRevoked={onPermissionRevoked}
    >
      {(isLocked) => (
        <>
          <p data-testid="requested-item-decide-notice" style={noteStyle}>
            {REQUESTED_QUANTITY_LABEL} {context.requested_item.requested_quantity} {unit.name}
          </p>
          <fieldset style={{ border: 'none', padding: 0, margin: '0 0 1rem 0' }}>
            <legend style={fieldLabelStyle}>{DECISION_LABEL}</legend>
            {choices.length > 0 && (
              <label style={radioStyle}>
                <input
                  type="radio"
                  id="requested-item-decide-allowed"
                  name="requested-item-decide-outcome"
                  value="ALLOWED"
                  checked={outcome === 'ALLOWED'}
                  disabled={isLocked}
                  onChange={() => setOutcome('ALLOWED')}
                />
                {ALLOWED_LABEL}
              </label>
            )}
            <label style={radioStyle}>
              <input
                type="radio"
                id="requested-item-decide-denied"
                name="requested-item-decide-outcome"
                value="DENIED"
                checked={outcome === 'DENIED'}
                disabled={isLocked}
                onChange={() => setOutcome('DENIED')}
              />
              {DENIED_LABEL}
            </label>
          </fieldset>
          {/* With no current Compatible Stock Material, only ไม่ให้จ่าย saves; its page is where one is added (R5, R13). */}
          {choices.length === 0 && (
            <p data-testid="requested-item-decide-no-compatible" style={noteStyle}>
              {NO_COMPATIBLE_STOCK_MATERIAL_LABEL}{' '}
              <Link to={`/requestable-materials/${encodeURIComponent(context.requestable_material.id)}`}>
                {REQUESTABLE_MATERIAL_LABEL} {context.requestable_material.name}
              </Link>
            </p>
          )}
          {outcome === 'ALLOWED' && (
            <fieldset id="requested-item-decide-plan" style={{ border: 'none', padding: 0, margin: '0 0 1rem 0' }}>
              <legend style={fieldLabelStyle}>{PLANNED_ALLOCATION_LABEL}</legend>
              {choices.some((choice) => !choice.is_active) && (
                <label style={{ ...radioStyle, marginBottom: '0.5rem' }}>
                  <input type="checkbox" id="requested-item-decide-include-inactive" checked={includeInactive} disabled={isLocked} onChange={(e) => setIncludeInactive(e.target.checked)} />
                  {INCLUDE_INACTIVE_LABEL}
                </label>
              )}
              {shown.map((choice) => {
                const inputId = `requested-item-decide-quantity-${choice.stock_material_id}`;
                const factor = choice.request_unit?.conversion_factor ?? null;
                return (
                  <div key={choice.stock_material_id} data-testid="requested-item-decide-row" style={{ marginBottom: '0.75rem' }}>
                    <label htmlFor={inputId} style={fieldLabelStyle}>
                      {choice.name}
                      {!choice.is_active && ` (${INACTIVE_LABEL})`}
                    </label>
                    {factor !== null && choice.base_unit.unit_id !== unit.unit_id && (
                      <p style={{ ...noteStyle, margin: '0 0 0.25rem 0' }}>
                        {CONVERSION_FACTOR_LABEL} {conversionLine(unit.name, factor, choice.base_unit.name)}
                      </p>
                    )}
                    <input
                      id={inputId}
                      type="text"
                      inputMode="decimal"
                      value={quantities[choice.stock_material_id] ?? ''}
                      disabled={isLocked}
                      onChange={(e) => setQuantities((current) => ({ ...current, [choice.stock_material_id]: e.target.value }))}
                      style={{ ...fieldInputStyle, maxWidth: '10rem', display: 'inline-block', marginRight: '0.5rem' }}
                    />
                    {unit.name}
                    {problems[choice.stock_material_id] !== undefined && (
                      <p role="alert" style={problemStyle}>
                        {problems[choice.stock_material_id]}
                      </p>
                    )}
                  </div>
                );
              })}
              <p data-testid="requested-item-decide-sum" style={noteStyle}>
                {ALLOWED_QUANTITY_LABEL} {sum === null ? '-' : formatScaled(sum)} {unit.name}
                {partial && ` (${PARTIALLY_ALLOWED_LABEL})`}
              </p>
            </fieldset>
          )}
          <label htmlFor="requested-item-decide-reason" style={fieldLabelStyle}>
            {DECISION_REASON_LABEL}
            {reasonRequired && ' (จำเป็น)'}
          </label>
          <textarea
            id="requested-item-decide-reason"
            value={reason}
            aria-required={reasonRequired}
            maxLength={DECISION_REASON_MAX_LENGTH}
            rows={3}
            disabled={isLocked}
            onChange={(e) => setReason(e.target.value)}
            style={{ ...fieldInputStyle, marginBottom: '1rem' }}
          />
        </>
      )}
    </LoanSaveForm>
  );
};
