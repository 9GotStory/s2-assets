import React, { useRef, useState } from 'react';
import { DuplicateCandidateWarning } from './DuplicateCandidateWarning';
import { ConflictWarning } from './LoanConflicts';
import type { DuplicateCandidatesFound, NewNegativeRunningBalance } from './materialFacts';
import { NegativeRunningBalanceWarning } from './NegativeRunningBalanceWarning';
import type { WarnedLoanConflict } from './loanFacts';
import type { WarnedRepairConflict } from './repairFacts';
import type { RetirementConflict } from './retirementFacts';

export interface LoanSaveFormProps {
  // Names this form's elements: `${idPrefix}-form`, `${idPrefix}-submit`, and so on.
  idPrefix: string;
  heading: string;
  saveUrl: string;
  // POST unless the write edits its target in place (F006-T6: PATCH of a Verification Round) or replaces a whole
  // set (F008-T3: PUT of a Stock Material's Units).
  method?: 'POST' | 'PATCH' | 'PUT';
  // The session's CSRF token: a page renders the form only once it is in hand, since a save sent without it is refused
  // as if the grant were gone (#135).
  csrfToken: string;
  // Why this request cannot be sent, or null when it can. The server decides again.
  requestError: () => string | null;
  requestBody: () => Record<string, unknown>;
  // What the form itself shows for a refusal, such as the items it names, or null to show the API's message.
  refusedList: (body: any) => React.ReactNode;
  forbiddenMessage: string;
  refusedMessage: string;
  // Called with the saved write's answer, such as the id a create returns (F008-T1).
  onSaved: (body: any) => Promise<void>;
  // Reads the latest facts and returns whether it could. A form on a Loan that exists passes this,
  // and a save refused as stale then offers it.
  onRefresh?: () => Promise<boolean>;
  // What a save refused as stale says; a Loan's wording unless the form names its own target.
  staleMessage?: string;
  submitLabel?: string;
  // What the button that closes the form says; "ปิด" where the write is itself a Cancel (F009-T5, #207 start decision 3).
  dismissLabel?: string;
  onCancel: () => void;
  onPermissionRevoked?: (statusCode?: number) => void;
  children: (isLocked: boolean) => React.ReactNode;
}

// A failed save, and what the form offers next: the same request again when its outcome is unknown,
// or a read of the latest facts when the save was refused as stale.
interface SaveFailure {
  message: string;
  next?: 'retry' | 'reload';
}

type SaveRequest = Record<string, unknown> & { retry_token: string };

// The Loan Conflicts, Repair Conflicts and Retirement Conflicts a save would create, and the request they were found for.
interface PendingConflicts {
  request: SaveRequest;
  conflicts: WarnedLoanConflict[];
  repairConflicts: WarnedRepairConflict[];
  retirementConflicts: RetirementConflict[];
}

// What a confirmation names: the other side of each conflict the warning listed (#74 Q20, #98 Q17), or the fact of
// each Retirement Conflict (F007-T6, #154 Q21).
const confirmedConflictsOf = ({ conflicts, repairConflicts, retirementConflicts }: PendingConflicts) => [
  ...conflicts.map(({ conflicting }) => ({ conflicting_loan_item_id: conflicting.loan_item_id })),
  ...repairConflicts.map(({ conflicting }) =>
    conflicting.kind === 'LOAN_ITEM' ? { conflicting_loan_item_id: conflicting.loan_item_id } : { conflicting_repair_record_id: conflicting.repair_record_id }
  ),
  ...retirementConflicts.map(({ kind, fact_id: factId }) => ({ conflicting_fact_kind: kind, conflicting_fact_id: factId })),
];

// F008-T5 (#181): the Duplicate Candidates a Stock Material write was refused with, and the request they were found for.
interface PendingDuplicateCandidates {
  request: SaveRequest;
  found: DuplicateCandidatesFound;
}

// F013-T9 (#342): the Stock Materials a stock write would give a Negative Running Balance, and the request they were
// found for.
interface PendingNegativeRunningBalances {
  request: SaveRequest;
  balances: NewNegativeRunningBalance[];
}

const recoveryButtonStyle: React.CSSProperties = {
  marginLeft: '1rem',
  padding: '0.375rem 0.75rem',
  backgroundColor: '#991b1b',
  color: '#ffffff',
  border: 'none',
  borderRadius: '4px',
  fontWeight: 600,
  fontSize: '0.8125rem',
  whiteSpace: 'nowrap',
};

/**
 * The form around one Loan write: its heading, save and cancel, and what happens to a save. A retry
 * after an unknown outcome resends the same request under the same token, so one action records one
 * fact. A stale save is refused until the latest facts are read. A save that would create Loan Conflicts,
 * Repair Conflicts or Retirement Conflicts waits for confirmation, with the fields locked so that what is confirmed is the
 * request warned about, under the same retry token (#74 Q20, #98 Q17); so does a Stock Material write with Duplicate
 * Candidates, until "เป็นคนละรายการ" (F008-T5, #181), and a stock write that would make an earlier date below nothing,
 * until "ยืนยันอีกครั้ง" (F013-T9, #342).
 */
export const LoanSaveForm: React.FC<LoanSaveFormProps> = ({
  idPrefix,
  heading,
  saveUrl,
  method = 'POST',
  csrfToken,
  requestError,
  requestBody,
  refusedList,
  forbiddenMessage,
  refusedMessage,
  onSaved,
  onRefresh,
  staleMessage = 'มีการบันทึกรายการอื่นของการยืมนี้หลังจากเปิดฟอร์ม กรุณาโหลดข้อมูลล่าสุดแล้วตรวจสอบอีกครั้ง',
  submitLabel = 'บันทึก',
  dismissLabel = 'ยกเลิก',
  onCancel,
  onPermissionRevoked,
  children,
}) => {
  const [failure, setFailure] = useState<SaveFailure | null>(null);
  const [refused, setRefused] = useState<React.ReactNode>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [conflictWarning, setConflictWarning] = useState<PendingConflicts | null>(null);
  const [duplicateWarning, setDuplicateWarning] = useState<PendingDuplicateCandidates | null>(null);
  const [negativeBalanceWarning, setNegativeBalanceWarning] = useState<PendingNegativeRunningBalances | null>(null);
  // The request whose outcome is unknown.
  const uncertainRef = useRef<SaveRequest | null>(null);

  const isLocked = isSubmitting || failure?.next === 'retry' || conflictWarning !== null || duplicateWarning !== null || negativeBalanceWarning !== null;

  const send = async (request: SaveRequest) => {
    setIsSubmitting(true);
    setFailure(null);
    setRefused(null);
    setConflictWarning(null);
    setDuplicateWarning(null);
    setNegativeBalanceWarning(null);
    uncertainRef.current = request;

    let res: Response;
    try {
      res = await fetch(saveUrl, {
        method,
        headers: {
          'Content-Type': 'application/json',
          'x-retry-token': request.retry_token,
          'x-csrf-token': csrfToken,
        },
        credentials: 'include',
        body: JSON.stringify(request),
      });
    } catch {
      setIsSubmitting(false);
      setFailure({ message: 'เกิดข้อผิดพลาดในการเชื่อมต่อเครือข่าย กดส่งซ้ำเพื่อดำเนินการต่อได้อย่างปลอดภัย', next: 'retry' });
      return;
    }

    if (res.ok) {
      uncertainRef.current = null;
      await onSaved(await res.json().catch(() => null));
      return;
    }

    setIsSubmitting(false);
    if (res.status === 401 || res.status === 403) {
      uncertainRef.current = null;
      setFailure({ message: res.status === 401 ? 'เซสชันหมดอายุ กรุณาเข้าสู่ระบบใหม่' : forbiddenMessage });
      onPermissionRevoked?.(res.status);
      return;
    }
    if (res.status === 400 || res.status === 404 || res.status === 409) {
      uncertainRef.current = null;
      const body = await res.json().catch(() => null);
      if (body?.code === 'LOAN_CONFLICTS_FOUND' || body?.code === 'REPAIR_CONFLICTS_FOUND' || body?.code === 'RETIREMENT_CONFLICTS_FOUND') {
        setConflictWarning({
          request,
          conflicts: body.conflicts ?? [],
          repairConflicts: body.repair_conflicts ?? [],
          retirementConflicts: body.retirement_conflicts ?? [],
        });
        return;
      }
      if (body?.code === 'DUPLICATE_CANDIDATES_FOUND') {
        setDuplicateWarning({ request, found: { candidates: body.candidates, total_count: body.total_count } });
        return;
      }
      if (body?.code === 'NEGATIVE_RUNNING_BALANCE') {
        setNegativeBalanceWarning({ request, balances: body.negative_running_balances });
        return;
      }
      if (body?.code === 'STALE_BEFORE_CONFLICT' && onRefresh) {
        setFailure({ message: staleMessage, next: 'reload' });
        return;
      }
      const list = refusedList(body);
      if (list) {
        setRefused(list);
        return;
      }
      setFailure({ message: body?.message || refusedMessage });
      return;
    }
    // A server failure leaves the outcome unknown, so the same request stays ready to resend.
    setFailure({ message: 'เกิดข้อผิดพลาดในการบันทึก กดส่งซ้ำเพื่อดำเนินการต่อได้อย่างปลอดภัย', next: 'retry' });
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const problem = requestError();
    if (problem) {
      setFailure({ message: problem });
      return;
    }
    void send({ ...requestBody(), retry_token: crypto.randomUUID() });
  };

  const handleReload = async () => {
    if (await onRefresh?.()) {
      setFailure(null);
      return;
    }
    setFailure({ message: 'ไม่สามารถดึงข้อมูลล่าสุดได้ กรุณาลองใหม่อีกครั้ง', next: 'reload' });
  };

  return (
    <form
      id={`${idPrefix}-form`}
      noValidate
      onSubmit={handleSubmit}
      style={{ border: '1px solid #e5e7eb', borderRadius: '6px', padding: '1rem', marginBottom: '1rem' }}
    >
      <h3 style={{ marginTop: 0, marginBottom: '0.75rem', fontSize: '1rem', fontWeight: 600, color: '#111827' }}>{heading}</h3>

      {failure && (
        <div
          role="alert"
          data-testid={`${idPrefix}-form-error`}
          style={{ padding: '0.75rem 1rem', backgroundColor: '#fee2e2', color: '#991b1b', borderRadius: '6px', marginBottom: '1rem', fontSize: '0.875rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}
        >
          <span>{failure.message}</span>
          {failure.next === 'retry' && (
            <button
              type="button"
              id={`${idPrefix}-retry`}
              disabled={isSubmitting}
              onClick={() => {
                if (uncertainRef.current) {
                  void send(uncertainRef.current);
                }
              }}
              style={recoveryButtonStyle}
            >
              ส่งซ้ำ
            </button>
          )}
          {failure.next === 'reload' && (
            <button type="button" id={`${idPrefix}-reload`} disabled={isSubmitting} onClick={() => void handleReload()} style={recoveryButtonStyle}>
              โหลดข้อมูลล่าสุด
            </button>
          )}
        </div>
      )}

      {refused && (
        <div role="alert" data-testid={`${idPrefix}-refused`} style={{ padding: '0.75rem 1rem', backgroundColor: '#fee2e2', color: '#991b1b', borderRadius: '6px', marginBottom: '1rem', fontSize: '0.875rem' }}>
          {refused}
        </div>
      )}

      {conflictWarning && (
        <ConflictWarning
          conflicts={conflictWarning.conflicts}
          repairConflicts={conflictWarning.repairConflicts}
          retirementConflicts={conflictWarning.retirementConflicts}
          // The refused warning stored nothing, so the same token carries the confirmed request.
          onConfirm={() => void send({ ...conflictWarning.request, confirmed_conflicts: confirmedConflictsOf(conflictWarning) })}
          onBack={() => setConflictWarning(null)}
        />
      )}

      {duplicateWarning && (
        <DuplicateCandidateWarning
          found={duplicateWarning.found}
          // The refused warning stored nothing, so the same token carries the confirmed request (#175 P4).
          onConfirm={() => void send({ ...duplicateWarning.request, explicit_continuation: true })}
          onBack={() => setDuplicateWarning(null)}
        />
      )}

      {children(isLocked)}

      <div style={{ display: 'flex', gap: '0.75rem' }}>
        <button
          type="submit"
          id={`${idPrefix}-submit`}
          disabled={isLocked}
          style={{ padding: '0.5rem 1.25rem', backgroundColor: '#2563eb', color: '#ffffff', border: 'none', borderRadius: '6px', fontSize: '0.875rem', fontWeight: 500, cursor: isLocked ? 'not-allowed' : 'pointer' }}
        >
          {isSubmitting ? 'กำลังบันทึก...' : submitLabel}
        </button>
        <button
          type="button"
          id={`${idPrefix}-cancel`}
          onClick={onCancel}
          disabled={isLocked}
          style={{ padding: '0.5rem 1rem', backgroundColor: '#f3f4f6', color: '#374151', border: '1px solid #d1d5db', borderRadius: '6px', fontSize: '0.875rem', cursor: isLocked ? 'not-allowed' : 'pointer' }}
        >
          {dismissLabel}
        </button>
      </div>

      {/* Under the save button that was answered with it (#342 R6): on a summary, a void form and a correction form alike. */}
      {negativeBalanceWarning && (
        <NegativeRunningBalanceWarning
          balances={negativeBalanceWarning.balances}
          // The refused warning stored nothing, so the same token carries the confirmed request (#342 R5).
          onConfirm={() => void send({ ...negativeBalanceWarning.request, acknowledge_negative_running_balance: true })}
          onBack={() => setNegativeBalanceWarning(null)}
        />
      )}
    </form>
  );
};
