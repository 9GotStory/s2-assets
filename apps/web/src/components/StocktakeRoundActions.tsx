import React, { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { LoanSaveForm } from './LoanSaveForm';
import { ReasonField } from './OutstandingItemFields';
import { fieldInputStyle, fieldLabelStyle } from './ReferenceContextFields';
import { refusalProblems } from './RefusalProblems';
import { anotherRoundOpenRefusal, ReloadButton, roundStateRefusal } from './StocktakeCountRefusal';
import {
  COUNTED_LABEL,
  NOT_COUNTED_LABEL,
  ROUND_FIGURES,
  ROUND_REOPEN_REASON_LABEL,
  ROUND_VOID_REASON_LABEL,
  roundFactsError,
  STOCKTAKE_ITEM_LABEL,
  STOCKTAKE_ROUND_LABEL,
  STOCKTAKE_ROUND_REFUSAL_NAMES,
  STOCKTAKE_START_DATE_LABEL,
  type StocktakeRound,
} from './stocktakeFacts';
import { StocktakeLateAdditionForm } from './StocktakeLateAdditionForm';
import { FISCAL_YEAR_LABEL, LATE_ADDITION_LABEL, ROUND_EVENT_LABELS, ROUND_STATE_LABELS } from './verificationFacts';

type RoundAction = 'EDIT' | 'ADD' | 'CLOSE' | 'VOID' | 'REOPEN';

export interface StocktakeRoundActionsProps {
  round: StocktakeRound;
  csrfToken: string;
  // Reads the Round and its Items again after a write.
  onChanged: () => Promise<void>;
  // Tells the page which Item a Late Addition added, or null once another action is opened.
  onAdded: (item: { id: string; name: string } | null) => void;
  // Reads the Round again, and answers it as it is now, or null when it could not.
  onRefresh: () => Promise<StocktakeRound | null>;
  // The page read again tells a lost grant from an ended session.
  onPermissionRevoked: () => void;
}

type FormProps = Omit<StocktakeRoundActionsProps, 'onAdded'> & { onClose: () => void };

const STALE_MESSAGE = `มีการแก้ไข${STOCKTAKE_ROUND_LABEL}นี้หลังจากเปิดฟอร์ม กรุณาโหลดข้อมูลล่าสุดแล้วตรวจสอบอีกครั้ง`;

const actionButtonStyle = (danger: boolean): React.CSSProperties => ({
  padding: '0.5rem 1rem',
  backgroundColor: '#ffffff',
  color: danger ? '#991b1b' : '#1d4ed8',
  border: `1px solid ${danger ? '#991b1b' : '#1d4ed8'}`,
  borderRadius: '6px',
  fontSize: '0.875rem',
  fontWeight: 500,
  cursor: 'pointer',
});

// The Round as a form was opened on it, until a stale refusal's "โหลดข้อมูลล่าสุด" reads it again: a save names the version
// the person saw, whatever the page has read since.
const useSeenRound = (round: StocktakeRound, onRefresh: () => Promise<StocktakeRound | null>) => {
  const [seen, setSeen] = useState(round);
  const refresh = async (): Promise<boolean> => {
    const latest = await onRefresh();
    if (latest) {
      setSeen(latest);
    }
    return latest !== null;
  };
  return { seen, refresh };
};

// What is typed in a field, or none once it is back to what the form showed: such a field follows what a reload brings, and
// does not put back what another person changed.
const draftOf = (value: string, shown: string): string | undefined => (value === shown ? undefined : value);

// "แก้ไขข้อมูลรอบ": the name, the fiscal-year label and the notes (#392 Q2). Only a field that would be stored otherwise is
// sent.
const EditRoundForm: React.FC<FormProps> = ({ round, csrfToken, onChanged, onRefresh, onPermissionRevoked, onClose }) => {
  const { seen, refresh } = useSeenRound(round, onRefresh);
  const [drafts, setDrafts] = useState<{ name?: string; fiscalYear?: string; notes?: string }>({});
  const name = drafts.name ?? seen.name;
  const fiscalYear = drafts.fiscalYear ?? String(seen.fiscal_year);
  const notes = drafts.notes ?? seen.notes ?? '';

  const changes = (): Record<string, unknown> => ({
    ...(name.trim() === seen.name ? {} : { name }),
    ...(Number(fiscalYear) === seen.fiscal_year ? {} : { fiscal_year: Number(fiscalYear) }),
    ...((notes.trim() || null) === seen.notes ? {} : { notes }),
  });

  return (
    <LoanSaveForm
      idPrefix="stocktake-edit"
      heading={ROUND_EVENT_LABELS.EDITED}
      saveUrl={`/stocktake-rounds/${round.id}`}
      method="PATCH"
      csrfToken={csrfToken}
      requestError={() => roundFactsError({ name, fiscalYear }) ?? (Object.keys(changes()).length === 0 ? 'ไม่มีข้อมูลที่เปลี่ยนแปลง' : null)}
      requestBody={() => ({ expected_version: seen.version, ...changes() })}
      refusedList={(body) =>
        roundStateRefusal(body, { action: 'แก้ไข', idPrefix: 'stocktake-edit', onReload: () => void refresh() }) ?? refusalProblems(body, STOCKTAKE_ROUND_REFUSAL_NAMES, 'แก้ไข', 'stocktake-edit-problems')
      }
      forbiddenMessage="คุณไม่มีสิทธิ์แก้ไขข้อมูลรอบ"
      refusedMessage="ไม่สามารถแก้ไขข้อมูลรอบได้"
      onSaved={onChanged}
      onRefresh={refresh}
      staleMessage={STALE_MESSAGE}
      onCancel={onClose}
      onPermissionRevoked={onPermissionRevoked}
    >
      {(isLocked) => (
        <fieldset disabled={isLocked} style={{ border: 'none', padding: 0, margin: '0 0 1rem 0', minWidth: 0 }}>
          <div style={{ marginBottom: '0.75rem' }}>
            <label htmlFor="stocktake-edit-name" style={fieldLabelStyle}>
              {STOCKTAKE_ROUND_REFUSAL_NAMES.fields.name}
            </label>
            <input id="stocktake-edit-name" type="text" value={name} maxLength={200} onChange={(e) => setDrafts({ ...drafts, name: draftOf(e.target.value, seen.name) })} style={fieldInputStyle} />
          </div>
          <div style={{ marginBottom: '0.75rem' }}>
            <label htmlFor="stocktake-edit-fiscal_year" style={fieldLabelStyle}>
              {FISCAL_YEAR_LABEL} (พ.ศ.)
            </label>
            <input
              id="stocktake-edit-fiscal_year"
              type="text"
              inputMode="numeric"
              value={fiscalYear}
              maxLength={4}
              onChange={(e) => setDrafts({ ...drafts, fiscalYear: draftOf(e.target.value, String(seen.fiscal_year)) })}
              style={{ ...fieldInputStyle, maxWidth: '10rem' }}
            />
          </div>
          <div style={{ marginBottom: '0.75rem' }}>
            <label htmlFor="stocktake-edit-notes" style={fieldLabelStyle}>
              หมายเหตุ (ไม่บังคับ)
            </label>
            <textarea id="stocktake-edit-notes" value={notes} maxLength={2000} rows={3} onChange={(e) => setDrafts({ ...drafts, notes: draftOf(e.target.value, seen.notes ?? '') })} style={fieldInputStyle} />
          </div>
          <p style={{ margin: 0, fontSize: '0.875rem', color: '#4b5563' }}>
            {STOCKTAKE_START_DATE_LABEL}และขอบเขตของรอบแก้ไขไม่ได้
          </p>
        </fieldset>
      )}
    </LoanSaveForm>
  );
};

// "ปิดรอบ": the Round's figures as the page last read them, each with the way to its Items, which the person confirms. It asks
// no reason and never that every Item be counted (F014-T7, #399; #392 Q8). The version sent is that of the figures shown.
const CloseRoundForm: React.FC<FormProps> = ({ round, csrfToken, onChanged, onRefresh, onPermissionRevoked, onClose }) => {
  const refresh = async (): Promise<boolean> => (await onRefresh()) !== null;
  return (
    <LoanSaveForm
      idPrefix="stocktake-round-close"
      heading={ROUND_EVENT_LABELS.CLOSED}
      saveUrl={`/stocktake-rounds/${round.id}/close`}
      csrfToken={csrfToken}
      requestError={() => null}
      requestBody={() => ({ expected_version: round.version })}
      refusedList={(body) => roundStateRefusal(body, { action: ROUND_EVENT_LABELS.CLOSED, idPrefix: 'stocktake-round-close', onReload: () => void refresh() })}
      forbiddenMessage={`คุณไม่มีสิทธิ์${ROUND_EVENT_LABELS.CLOSED}`}
      refusedMessage={`ไม่สามารถ${ROUND_EVENT_LABELS.CLOSED}ได้`}
      onSaved={onChanged}
      onRefresh={refresh}
      staleMessage={STALE_MESSAGE}
      submitLabel={`ยืนยัน${ROUND_EVENT_LABELS.CLOSED}`}
      onCancel={onClose}
      onPermissionRevoked={onPermissionRevoked}
    >
      {() => (
        <div style={{ marginBottom: '1rem', fontSize: '0.875rem', color: '#374151' }}>
          <ul data-testid="stocktake-round-close-summary" style={{ margin: '0 0 0.75rem 1.25rem', padding: 0 }}>
            {ROUND_FIGURES.map(({ figure, label, filter }) => (
              <li key={figure}>
                {label} {round[figure]} รายการ{' '}
                {round[figure] > 0 && (
                  <Link
                    to={{ search: new URLSearchParams(filter).toString() }}
                    state={{ emptiesSearch: true }}
                    aria-label={`ดูรายการ${label}`}
                    // The Items are below the form, past what a phone shows.
                    onClick={() => document.getElementById('stocktake-item-region')?.scrollIntoView()}
                  >
                    ดูรายการ
                  </Link>
                )}
              </li>
            ))}
          </ul>
          <p id="stocktake-round-close-guidance" style={{ margin: 0, color: '#92400e' }}>
            รายการที่{NOT_COUNTED_LABEL}จะยังเป็น “{NOT_COUNTED_LABEL}” ไม่กลายเป็น 0 เมื่อปิดรอบแล้วจะนับ แก้ไขผลการนับ เพิ่มวัสดุ หรือแก้ไขข้อมูลรอบไม่ได้จนกว่าจะ
            {ROUND_EVENT_LABELS.REOPENED} แต่ยังปรับยอดวัสดุจากผลการนับได้
          </p>
        </div>
      )}
    </LoanSaveForm>
  );
};

// The two writes that ask a reason: "ยกเลิกรอบ" for a Round opened by mistake, while none of its Items is counted (#392 Q2),
// and "เปิดรอบอีกครั้ง" for a Closed Round (F014-T7, #399; #392 Q12). `refusal` words what refuses that one alone.
interface ReasonedForm {
  idPrefix: string;
  path: string;
  action: string;
  guidance: string;
  reasonLabel: string;
  dismissLabel?: string;
  refusal: (body: any, reload: React.ReactNode) => React.ReactNode;
}
const REASONED_FORMS: Record<'VOID' | 'REOPEN', ReasonedForm> = {
  VOID: {
    idPrefix: 'stocktake-round-void',
    path: 'void',
    action: ROUND_EVENT_LABELS.VOIDED,
    guidance: `รอบนี้จะยังแสดงเป็น “${ROUND_STATE_LABELS.VOIDED}” รับผลการนับหรือการแก้ไขใดไม่ได้อีก และเปิดรอบใหม่ได้`,
    reasonLabel: ROUND_VOID_REASON_LABEL,
    dismissLabel: 'ปิด',
    refusal: (body, reload) =>
      body?.code === 'STOCKTAKE_ROUND_HAS_COUNTS' ? (
        <>
          {ROUND_EVENT_LABELS.VOIDED}ไม่ได้ เพราะมี{STOCKTAKE_ITEM_LABEL}ที่{COUNTED_LABEL} {body.counted_count} รายการ {reload}
        </>
      ) : null,
  },
  REOPEN: {
    idPrefix: 'stocktake-round-reopen',
    path: 'reopen',
    action: ROUND_EVENT_LABELS.REOPENED,
    guidance: `รอบนี้จะกลับเป็น “${ROUND_STATE_LABELS.OPEN}” โดยรายการและผลการนับยังเหมือนเดิม แล้วจึงนับหรือแก้ไขได้ตามปกติ และปิดรอบอีกครั้งได้`,
    reasonLabel: ROUND_REOPEN_REASON_LABEL,
    refusal: (body) => anotherRoundOpenRefusal(body, ROUND_EVENT_LABELS.REOPENED),
  },
};

const ReasonedRoundForm: React.FC<FormProps & { form: ReasonedForm }> = ({ form, round, csrfToken, onChanged, onRefresh, onPermissionRevoked, onClose }) => {
  const { seen, refresh } = useSeenRound(round, onRefresh);
  const [reason, setReason] = useState('');
  const { idPrefix, action, reasonLabel } = form;
  const onReload = () => void refresh();
  return (
    <LoanSaveForm
      idPrefix={idPrefix}
      heading={action}
      saveUrl={`/stocktake-rounds/${round.id}/${form.path}`}
      csrfToken={csrfToken}
      requestError={() => (reason.trim() === '' ? `กรุณาระบุ${reasonLabel}` : null)}
      requestBody={() => ({ expected_version: seen.version, reason })}
      refusedList={(body) =>
        form.refusal(body, <ReloadButton idPrefix={idPrefix} onReload={onReload} />) ??
        roundStateRefusal(body, { action, idPrefix, onReload }) ??
        refusalProblems(body, { fields: { reason: reasonLabel }, line: () => '', record: STOCKTAKE_ROUND_LABEL }, action, `${idPrefix}-problems`)
      }
      forbiddenMessage={`คุณไม่มีสิทธิ์${action}`}
      refusedMessage={`ไม่สามารถ${action}ได้`}
      onSaved={onChanged}
      onRefresh={refresh}
      staleMessage={STALE_MESSAGE}
      submitLabel={action}
      dismissLabel={form.dismissLabel}
      onCancel={onClose}
      onPermissionRevoked={onPermissionRevoked}
    >
      {(isLocked) => (
        <fieldset disabled={isLocked} style={{ border: 'none', padding: 0, margin: '0 0 1rem 0', minWidth: 0 }}>
          <p id={`${idPrefix}-guidance`} style={{ margin: '0 0 0.75rem 0', fontSize: '0.875rem', color: '#92400e' }}>
            {form.guidance}
          </p>
          <ReasonField idPrefix={idPrefix} label={reasonLabel} value={reason} onChange={setReason} />
        </fieldset>
      )}
    </LoanSaveForm>
  );
};

/**
 * The actions on the page of a Round, one form at a time. In an open one (F014-T4, #396 R10, R11): "แก้ไขข้อมูลรอบ",
 * "เพิ่มเข้ารอบภายหลัง" and "ปิดรอบ" (F014-T7, #399 R9) for stocktake:manage, and "ยกเลิกรอบ" while no Item is counted for
 * stocktake:correct; in a Closed one "เปิดรอบอีกครั้ง" for stocktake:correct. The server decides every rule again; the page
 * only leaves out what it would refuse.
 */
export const StocktakeRoundActions: React.FC<StocktakeRoundActionsProps> = ({ onAdded, ...props }) => {
  const { round } = props;
  const [action, setAction] = useState<RoundAction | null>(null);
  const isOpen = round.state === 'OPEN';
  const offered: { action: RoundAction; label: string }[] = [
    ...(isOpen && round.can_manage
      ? [
          { action: 'EDIT' as const, label: ROUND_EVENT_LABELS.EDITED },
          { action: 'ADD' as const, label: LATE_ADDITION_LABEL },
          { action: 'CLOSE' as const, label: ROUND_EVENT_LABELS.CLOSED },
        ]
      : []),
    ...(isOpen && round.can_correct && round.counted_count === 0 ? [{ action: 'VOID' as const, label: ROUND_EVENT_LABELS.VOIDED }] : []),
    ...(round.state === 'CLOSED' && round.can_correct ? [{ action: 'REOPEN' as const, label: ROUND_EVENT_LABELS.REOPENED }] : []),
  ];
  const shown = offered.some((offer) => offer.action === action) ? action : null;

  // A form closes for good once a read shows a Round that no longer takes its action, or the grant gone. A voided Round takes
  // none.
  useEffect(() => {
    if (shown === null) {
      setAction(null);
    }
  }, [shown]);

  if (offered.length === 0) {
    return null;
  }

  const onClose = () => setAction(null);
  const onChanged = async () => {
    onClose();
    await props.onChanged();
  };
  const formProps = { ...props, onChanged, onClose };

  return (
    <section aria-label={`การดำเนินการกับ${STOCKTAKE_ROUND_LABEL}`} id="stocktake-round-actions" style={{ marginTop: '1.25rem' }}>
      {shown === null && (
        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
          {offered.map((offer) => (
            <button
              key={offer.action}
              type="button"
              id={`stocktake-round-${offer.action.toLowerCase()}-action`}
              onClick={() => {
                onAdded(null);
                setAction(offer.action);
                if (offer.action === 'CLOSE') {
                  // A count changes the figures and not the page, so the summary reads them again (#399 R10).
                  void props.onRefresh();
                }
              }}
              style={actionButtonStyle(offer.action === 'VOID')}
            >
              {offer.label}
            </button>
          ))}
        </div>
      )}
      {shown === 'EDIT' && <EditRoundForm {...formProps} />}
      {shown === 'ADD' && (
        <StocktakeLateAdditionForm
          round={round}
          csrfToken={props.csrfToken}
          onAdded={(item) => {
            onAdded(item);
            return onChanged();
          }}
          onReload={() => void props.onRefresh()}
          onCancel={onClose}
          onPermissionRevoked={props.onPermissionRevoked}
        />
      )}
      {shown === 'CLOSE' && <CloseRoundForm {...formProps} />}
      {(shown === 'VOID' || shown === 'REOPEN') && <ReasonedRoundForm {...formProps} form={REASONED_FORMS[shown]} />}
    </section>
  );
};
