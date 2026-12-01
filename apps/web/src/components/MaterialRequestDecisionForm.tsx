import React, { useState } from 'react';
import { LoanSaveForm } from './LoanSaveForm';
import { fieldInputStyle, fieldLabelStyle } from './ReferenceContextFields';
import {
  DECIDE_LABEL,
  DECISION_LABEL,
  DECISION_REASON_LABEL,
  DECISION_REASON_MAX_LENGTH,
  DENIED_LABEL,
  MATERIAL_REQUEST_STALE_MESSAGE,
  REQUESTED_ITEM_LABEL,
  REQUESTED_QUANTITY_LABEL,
  SAVE_DECISION_LABEL,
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

/**
 * "พิจารณา" on a Pending Requested Item (F011-T1, #271): the Supply Officer's Decision at the version the page read,
 * ไม่ให้จ่าย with its reason, which the Requester sees (#270 MRQ-06, Q1, Q8, Q20, P14). The reason is required: the form
 * says so before sending, and the server decides again. F011-T2 adds ให้จ่าย with its Planned Allocations.
 */
export const RequestedItemDecideForm: React.FC<DecideFormProps> = ({ materialRequest, requestedItem, csrfToken, onRefresh, onSaved, onCancel, onPermissionRevoked }) => {
  const [reason, setReason] = useState('');
  return (
    <LoanSaveForm
      idPrefix="requested-item-decide"
      heading={`${DECIDE_LABEL} ${requestedItem.requestable_material_name}`}
      saveUrl={`/material-requests/${encodeURIComponent(materialRequest.id)}/requested-items/${encodeURIComponent(requestedItem.id)}/decision`}
      csrfToken={csrfToken}
      requestError={() => (reason.trim() === '' ? `กรุณากรอก${DECISION_REASON_LABEL}เมื่อ${DENIED_LABEL}` : null)}
      requestBody={() => ({ expected_version: materialRequest.version, outcome: 'DENIED', reason })}
      refusedList={() => null}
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
          <p data-testid="requested-item-decide-notice" style={{ fontSize: '0.875rem', color: '#4b5563', margin: '0 0 1rem 0' }}>
            {REQUESTED_QUANTITY_LABEL} {requestedItem.requested_quantity} {requestedItem.request_unit.name}
          </p>
          <fieldset style={{ border: 'none', padding: 0, margin: '0 0 1rem 0' }}>
            <legend style={fieldLabelStyle}>{DECISION_LABEL}</legend>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem', fontSize: '0.875rem', color: '#111827' }}>
              <input type="radio" id="requested-item-decide-denied" name="requested-item-decide-outcome" value="DENIED" defaultChecked disabled={isLocked} />
              {DENIED_LABEL}
            </label>
          </fieldset>
          <label htmlFor="requested-item-decide-reason" style={fieldLabelStyle}>
            {DECISION_REASON_LABEL} (จำเป็น)
          </label>
          <textarea
            id="requested-item-decide-reason"
            value={reason}
            aria-required="true"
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
