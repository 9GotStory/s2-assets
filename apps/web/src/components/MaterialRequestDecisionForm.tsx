import React, { useRef, useState } from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { formatScaled, formatScaledProduct, productAbove, scaled, scaledProduct } from './exactDecimal';
import { LoanSaveForm } from './LoanSaveForm';
import { ISSUED_QUANTITY_LABEL } from './materialIssueFacts';
import { BASE_UNIT_LABEL, CONVERSION_FACTOR_LABEL, CURRENT_STOCK_LABEL, INACTIVE_LABEL, LOW_STOCK_LABEL, conversionLine, currentStockLine } from './materialFacts';
import { fieldInputStyle, fieldLabelStyle } from './ReferenceContextFields';
import { ENDED_COMPATIBLE_STOCK_MATERIAL_LABEL, NO_COMPATIBLE_STOCK_MATERIAL_LABEL, REQUESTABLE_MATERIAL_LABEL } from './requestableMaterialFacts';
import {
  ABOVE_CURRENT_STOCK_WARNING,
  ALLOWED_LABEL,
  ALLOWED_QUANTITY_LABEL,
  AWAITING_ISSUE_LABEL,
  DECIDE_LABEL,
  DECISION_LABEL,
  DECISION_REASON_LABEL,
  DECISION_REASON_MAX_LENGTH,
  DENIED_LABEL,
  ENDED_COMPATIBLE_STOCK_MATERIALS_NOTE,
  INCLUDE_INACTIVE_LABEL,
  MATERIAL_REQUEST_STALE_MESSAGE,
  NO_STOCK_MOVEMENT_WARNING,
  PARTIALLY_ALLOWED_LABEL,
  PLANNED_ALLOCATION_LABEL,
  REQUESTED_ITEM_LABEL,
  REQUESTED_QUANTITY_LABEL,
  REVISE_DECISION_LABEL,
  SAVE_DECISION_LABEL,
  type DecisionContext,
  type DecisionContextStockMaterial,
  type MaterialRequestDetail,
  type RequestedItem,
} from './materialRequestFacts';
import { refusalText, type RefusalNames, type RefusalProblem } from './refusalText';

interface DecideFormProps {
  materialRequest: MaterialRequestDetail;
  requestedItem: RequestedItem;
  // F011-T4 (#274 R12): "แก้ผลการพิจารณา" of a decided Requested Item, which starts from its current Decision, always
  // needs a reason and saves to the revise route; "พิจารณา" of a Pending one otherwise.
  revise?: boolean;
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
const stockStyle: React.CSSProperties = { fontSize: '0.8125rem', color: '#4b5563', margin: '0 0 0.25rem 0' };
// A figure beside the one before it on a row.
const besideStyle: React.CSSProperties = { marginLeft: '0.75rem' };
const lowStockStyle: React.CSSProperties = { marginLeft: '0.5rem', padding: '0.125rem 0.5rem', backgroundColor: '#fee2e2', color: '#991b1b', borderRadius: '9999px', fontSize: '0.75rem', fontWeight: 600, whiteSpace: 'nowrap' };
const warningStyle: React.CSSProperties = { fontSize: '0.8125rem', color: '#92400e', margin: '0.25rem 0 0 0' };

// #369: what the form calls the fields a refusal names; one of a row shows on that row, so it names no line. A row's
// quantity is "จำนวนที่จะจ่าย", apart from the "จำนวน (หน่วยนับหลัก)" beside it (review decision RQ1).
const REFUSAL_NAMES: RefusalNames = {
  fields: { quantity: 'จำนวนที่จะจ่าย', reason: DECISION_REASON_LABEL },
  line: () => '',
  record: DECISION_LABEL,
};

/**
 * F011-T3 (#273 start decision SQ1): the warning on a row whose quantity `typed` is `baseQuantity` in the Base Unit: none
 * until a quantity is typed; one when its Stock Material has no Stock Movement; one when it is above the Current Stock.
 * Neither stops the save (Q7, MRQ-22).
 */
const warningOf = (choice: DecisionContextStockMaterial, typed: string, baseQuantity: bigint | null): string | null => {
  if (typed === '') {
    return null;
  }
  if (!choice.has_stock_movement) {
    return NO_STOCK_MOVEMENT_WARNING;
  }
  // With a Stock Movement there is a Current Stock (current-stock.ts).
  return baseQuantity !== null && productAbove(baseQuantity, choice.current_stock!) ? ABOVE_CURRENT_STOCK_WARNING : null;
};

/**
 * "พิจารณา" on a Pending Requested Item (F011-T1, #271): the Supply Officer's Decision at the version the page read.
 * F011-T2 (#272): it reads the decision-context first and offers ให้จ่าย with the Planned Allocations over the current
 * Compatible Stock Materials, or ไม่ให้จ่าย with its reason, which the Requester sees (#270 MRQ-06, MRQ-31–MRQ-33, Q1,
 * Q4, Q8, Q20, P14).
 */
export const RequestedItemDecideForm: React.FC<DecideFormProps> = (props) => {
  const { materialRequest, requestedItem, onPermissionRevoked } = props;
  const action = props.revise ? REVISE_DECISION_LABEL : DECIDE_LABEL;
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
          {action} {requestedItem.requestable_material_name}
        </h3>
        {context.isError ? (
          <div role="alert" data-testid="requested-item-decide-load-error" style={noteStyle}>
            ไม่สามารถโหลดข้อมูลสำหรับ{action}ได้{' '}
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
const DecideForm: React.FC<DecideFormProps & { context: DecisionContext }> = ({
  materialRequest,
  requestedItem,
  revise = false,
  context,
  csrfToken,
  onRefresh,
  onSaved,
  onCancel,
  onPermissionRevoked,
}) => {
  const action = revise ? REVISE_DECISION_LABEL : DECIDE_LABEL;
  const choices = context.compatible_stock_materials;
  const unit = context.requested_item.request_unit;
  // F011-T4 (#274 R12): a revise opens with the current Decision's outcome, quantities and reason; a Pending Requested
  // Item has none, so a decide opens empty. A planned Stock Material that is no longer a current Compatible Stock
  // Material has no row, so it is not sent; F011-T6 (#276 SQ2) lists it above the outcome as "เลิกแล้ว".
  const current = context.decision;
  const ended = (current?.planned_allocations ?? []).filter((entry) => !entry.is_compatible);
  const [outcome, setOutcome] = useState<'ALLOWED' | 'DENIED'>(choices.length > 0 && (current === null || current.planned_allocations.length > 0) ? 'ALLOWED' : 'DENIED');
  const [quantities, setQuantities] = useState<Record<string, string>>(() =>
    Object.fromEntries((current?.planned_allocations ?? []).map(({ stock_material_id, quantity }) => [stock_material_id, quantity]))
  );
  // Ticked when the current plan holds an Inactive one, so that its row shows.
  const [includeInactive, setIncludeInactive] = useState(() => choices.some((choice) => !choice.is_active && quantities[choice.stock_material_id] !== undefined));
  const [reason, setReason] = useState(current?.reason ?? '');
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
  // ให้จ่ายบางส่วน: a plan whose sum is below what was asked; shown with the plan, which only ให้จ่าย shows.
  const partial = planned.length > 0 && sum !== null && sum < requested;
  // A revise always needs a reason (Q13, #274 SQ2).
  const reasonRequired = revise || outcome === 'DENIED' || partial;

  const requestError = (): string | null => {
    if (outcome === 'ALLOWED' && planned.length === 0) {
      return `กรุณากรอก${PLANNED_ALLOCATION_LABEL}อย่างน้อยหนึ่งรายการ`;
    }
    if (reasonRequired && reason.trim() === '') {
      return `กรุณากรอก${DECISION_REASON_LABEL}เมื่อ${revise ? REVISE_DECISION_LABEL : outcome === 'DENIED' ? DENIED_LABEL : PARTIALLY_ALLOWED_LABEL}`;
    }
    return null;
  };

  // Called once per send: it also clears the rows' problems and remembers which row went where, since a refusal names a
  // row by its place in the request sent.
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

  // A refusal names each problem's field, NOT_DECIDABLE every one at once and one before any lock its own alone (#270 P2,
  // #369): one of a row shows on that row, the others above the form (P5), each in Thai.
  const refusedList = (body: { problems?: RefusalProblem[] } | null): React.ReactNode => {
    if (!Array.isArray(body?.problems)) {
      return null;
    }
    const byRow: Record<string, string> = {};
    const others: string[] = [];
    for (const problem of body.problems) {
      const row = /^planned_allocations\[(\d+)\]/.exec(problem.field ?? '');
      const text = refusalText(problem, REFUSAL_NAMES);
      if (row === null) {
        others.push(text);
      } else {
        byRow[sentRef.current[Number(row[1])]] = text;
      }
    }
    setProblems(byRow);
    return (
      <>
        <p style={{ margin: 0 }}>ยังบันทึก{DECISION_LABEL}ไม่ได้ กรุณาแก้ไขตามที่ระบุ</p>
        {others.length > 0 && (
          <ul data-testid="requested-item-decide-problems" style={{ margin: '0.5rem 0 0 0', paddingLeft: '1.25rem' }}>
            {others.map((text) => (
              <li key={text}>{text}</li>
            ))}
          </ul>
        )}
      </>
    );
  };

  return (
    <LoanSaveForm
      idPrefix="requested-item-decide"
      heading={`${action} ${requestedItem.requestable_material_name}`}
      saveUrl={`/material-requests/${encodeURIComponent(materialRequest.id)}/requested-items/${encodeURIComponent(requestedItem.id)}/${revise ? 'decision-revision' : 'decision'}`}
      csrfToken={csrfToken}
      requestError={requestError}
      requestBody={requestBody}
      refusedList={refusedList}
      forbiddenMessage={`คุณไม่มีสิทธิ์${action}${REQUESTED_ITEM_LABEL}นี้`}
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
          {/* F012-T4 (#308 R6): จ่ายแล้ว on a Requested Item that is จ่ายบางส่วน or จ่ายเสร็จแล้ว, the floor below which the
              server refuses a revise with its problem (#304 MRQ-34, Q9); read from the page at the version saved against. */}
          {(requestedItem.state === 'PARTLY_ISSUED' || requestedItem.state === 'ISSUE_COMPLETE') && (
            <p data-testid="requested-item-decide-issued" style={noteStyle}>
              {ISSUED_QUANTITY_LABEL} {requestedItem.issued_quantity} {unit.name}
            </p>
          )}
          {/* F011-T6 (#276 SQ2): the current Decision's rows whose Compatible Stock Material was ended, read-only and
              never sent, whichever outcome is chosen (Q18, MRQ-26, P10). */}
          {ended.length > 0 && (
            <div data-testid="requested-item-decide-ended" style={noteStyle}>
              <p style={{ margin: 0 }}>{ENDED_COMPATIBLE_STOCK_MATERIALS_NOTE}</p>
              <ul style={{ margin: '0.25rem 0 0 0', paddingLeft: '1.25rem' }}>
                {ended.map((entry) => (
                  <li key={entry.stock_material_id}>
                    {entry.name} {entry.quantity} {unit.name} ({ENDED_COMPATIBLE_STOCK_MATERIAL_LABEL})
                  </li>
                ))}
              </ul>
            </div>
          )}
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
                // F011-T3 (#273): the Request Unit's Conversion Factor on this Stock Material, unknown when it no longer
                // counts that Unit, a state only the database reaches (#272 SQ4, #273 SQ3); and what is typed in the
                // Base Unit, worked out exactly (Q20, P14).
                const factor = choice.request_unit?.conversion_factor ?? null;
                const typed = (quantities[choice.stock_material_id] ?? '').trim();
                const baseQuantity = factor === null ? null : scaledProduct(typed, factor);
                const warning = warningOf(choice, typed, baseQuantity);
                return (
                  <div key={choice.stock_material_id} data-testid="requested-item-decide-row" style={{ marginBottom: '0.75rem' }}>
                    <label htmlFor={inputId} style={fieldLabelStyle}>
                      {choice.name}
                      {!choice.is_active && ` (${INACTIVE_LABEL})`}
                    </label>
                    {/* คงเหลือ as the Stock Material page shows it, never 0 with no Stock Movement (MRQ-14, Q6), รอจ่าย beside
                        it and never taken off it (#275, Q15), and อัตราแปลง unless the Base Unit is the Request Unit (#273
                        SQ2). */}
                    <p style={stockStyle}>
                      <span data-testid="requested-item-decide-current-stock">
                        {CURRENT_STOCK_LABEL} {currentStockLine(choice, choice.base_unit.name)}
                      </span>
                      {choice.low_stock && (
                        <span data-testid="requested-item-decide-low-stock" style={lowStockStyle}>
                          {LOW_STOCK_LABEL}
                        </span>
                      )}
                      <span data-testid="requested-item-decide-awaiting-issue" style={besideStyle}>
                        {AWAITING_ISSUE_LABEL} {choice.awaiting_issue} {choice.base_unit.name}
                      </span>
                      {factor !== null && choice.base_unit.unit_id !== unit.unit_id && (
                        <span data-testid="requested-item-decide-conversion" style={besideStyle}>
                          {CONVERSION_FACTOR_LABEL} {conversionLine(unit.name, factor, choice.base_unit.name)}
                        </span>
                      )}
                    </p>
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
                    {typed !== '' && (
                      <span data-testid="requested-item-decide-base-quantity" style={{ ...stockStyle, ...besideStyle }}>
                        จำนวน ({BASE_UNIT_LABEL}) {baseQuantity === null ? '-' : formatScaledProduct(baseQuantity)} {choice.base_unit.name}
                      </span>
                    )}
                    {warning !== null && (
                      <p data-testid="requested-item-decide-warning" role="status" style={warningStyle}>
                        {warning}
                      </p>
                    )}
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
