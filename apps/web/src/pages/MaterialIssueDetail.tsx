import React, { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { thaiDate } from '../components/assignmentFacts';
import { LoanSaveForm } from '../components/LoanSaveForm';
import { BASE_UNIT_LABEL, CONVERSION_FACTOR_LABEL, STOCK_MATERIAL_LABEL, UNIT_LABEL } from '../components/materialFacts';
import { readJson, useCsrfToken } from '../components/materialQueries';
import { OffPlanTag } from '../components/OffPlanTag';
import {
  ISSUE_CORRECTION_LABEL,
  ISSUE_DATE_LABEL,
  MATERIAL_ISSUE_HISTORY_KIND_LABELS,
  MATERIAL_ISSUE_LABEL,
  RECIPIENT_NAME_LABEL,
  issueNumberLine,
  type IssueCorrectionChange,
  type IssueCorrectionFacts,
  type MaterialIssueLine,
  type MaterialIssuePage,
  type NamedMaterialReturn,
} from '../components/materialIssueFacts';
import { VOID_LINE_LABEL, VOIDED_LINE_LABEL } from '../components/materialReceiptFacts';
import { MATERIAL_REQUEST_LABEL, REQUESTED_ITEM_LABEL, REQUESTER_LABEL, requestNumberLine } from '../components/materialRequestFacts';
import { RETURN_MATERIAL_LABEL, returnNumberLine } from '../components/materialReturnFacts';
import { fieldInputStyle, fieldLabelStyle } from '../components/ReferenceContextFields';
import { REQUEST_UNIT_LABEL } from '../components/requestableMaterialFacts';
import { STRUCK_ROW, VoidedTag, voidedFactsLine } from '../components/VoidedTag';

const THAI_DATE_TIME = new Intl.DateTimeFormat('th-TH', { dateStyle: 'long', timeStyle: 'short', timeZone: 'Asia/Bangkok' });

const LOAD_ERRORS: Record<number, string> = {
  403: `คุณไม่มีสิทธิ์เข้าถึงข้อมูล${MATERIAL_ISSUE_LABEL} (403 Forbidden)`,
  404: `ไม่พบ${MATERIAL_ISSUE_LABEL}ที่ระบุ (404 Not Found)`,
  400: `ไม่พบ${MATERIAL_ISSUE_LABEL}ที่ระบุ`,
};

const termStyle: React.CSSProperties = { fontWeight: 500, color: '#4b5563' };
const headStyle: React.CSSProperties = { textAlign: 'left', padding: '0.5rem 0.75rem', fontSize: '0.8125rem', color: '#4b5563', borderBottom: '1px solid #e5e7eb' };
const cellStyle: React.CSSProperties = { padding: '0.5rem 0.75rem', fontSize: '0.875rem', color: '#111827', verticalAlign: 'top' };
const linkStyle: React.CSSProperties = { color: '#2563eb', textDecoration: 'underline' };
const actionStyle: React.CSSProperties = { padding: '0.375rem 0.75rem', borderRadius: '6px', fontSize: '0.8125rem', fontWeight: 500, cursor: 'pointer', textDecoration: 'none' };

// F013-T6 (#338 R11): an Issue Line as the void names it: its position, Requested Item, Stock Material and quantity.
const lineWords = (line: MaterialIssueLine): string =>
  `${line.position + 1}. ${line.requestable_material_name} ${line.stock_material_name} ${line.quantity} ${line.unit.name}`;

// F013-T6 (#338 R4, R11): a void refused as held by later records names each Material Return in effect with a link to its
// page.
const heldRefusal = (body: any): React.ReactNode =>
  body?.code === 'HELD_BY_LATER_RECORD' ? (
    <>
      <p style={{ margin: '0 0 0.5rem 0' }}>ยกเลิกไม่ได้ เพราะมีการ{RETURN_MATERIAL_LABEL}จากรายการที่จะยกเลิก ต้องยกเลิกการ{RETURN_MATERIAL_LABEL}ต่อไปนี้ก่อน</p>
      <ul data-testid="material-issue-void-held-by" style={{ margin: 0, paddingLeft: '1.25rem' }}>
        {(body.held_by as NamedMaterialReturn[]).map(({ material_return_id: returnId, return_number: number }) => (
          <li key={returnId}>
            <Link to={`/material-returns/${returnId}`} style={linkStyle}>
              {RETURN_MATERIAL_LABEL} {returnNumberLine(number)}
            </Link>
          </li>
        ))}
      </ul>
    </>
  ) : null;

// F013-T7 (#339 R10, SQ4): the name of each field an Issue Correction records a change of.
const CORRECTION_FIELD_LABELS: Record<string, string> = {
  issue_date: ISSUE_DATE_LABEL,
  recipient_name: RECIPIENT_NAME_LABEL,
  note: 'หมายเหตุ',
  stock_material: STOCK_MATERIAL_LABEL,
  unit: UNIT_LABEL,
  quantity: 'จำนวนที่จ่าย',
  base_unit: BASE_UNIT_LABEL,
  conversion_factor: CONVERSION_FACTOR_LABEL,
  base_quantity: `จำนวน (${BASE_UNIT_LABEL})`,
  request_unit_quantity: `จำนวน (${REQUEST_UNIT_LABEL})`,
  request_unit_conversion_factor: `${CONVERSION_FACTOR_LABEL}${REQUEST_UNIT_LABEL}`,
};

// One changed value as "<field> <before> → <after>", a name as it was when the correction was saved, "-" for none.
const changeLine = ({ field, before, after }: IssueCorrectionChange): string => {
  const shown = (value: IssueCorrectionChange['before']): string => (value === null ? '-' : typeof value === 'object' ? value.name : field === 'issue_date' ? thaiDate(value) : value);
  return `${CORRECTION_FIELD_LABELS[field]} ${shown(before)} → ${shown(after)}`;
};

// What a CORRECTED history entry changed (#339 SQ4): each header field, then each line changed or added, by its number.
const correctionLines = (facts: IssueCorrectionFacts): string[] => [
  ...facts.changes.map(changeLine),
  ...facts.lines.map((entry) =>
    entry.change === 'CHANGED'
      ? `รายการที่ ${entry.position + 1}: ${entry.changes.map(changeLine).join(', ')}`
      : `เพิ่มรายการที่ ${entry.position + 1}: ${entry.line.stock_material.name} ${entry.line.quantity} ${entry.line.unit.name}`
  ),
];

const MaterialIssueDetailContent: React.FC<{ id: string }> = ({ id }) => {
  const navigate = useNavigate();
  const location = useLocation();
  // F013-T7 (#339 R14): opened by "ยืนยันการแก้ไข", it says the correction was saved. The page drops the state from its
  // history entry, so a reload does not say it again.
  const [corrected] = useState(() => (location.state as { corrected?: boolean } | null)?.corrected === true);
  useEffect(() => {
    // Once, when the page opens with the state; opened without it, the page leaves the history alone.
    if (corrected) {
      navigate(location.pathname, { replace: true, state: null });
    }
  }, []);
  // F013-T6 (#338 R11): whether the void (ยกเลิกรายการ) is open, whether it voids the whole Material Issue or the lines
  // chosen, and the reason typed in it.
  const [voiding, setVoiding] = useState(false);
  const [whole, setWhole] = useState(true);
  const [chosen, setChosen] = useState<string[]>([]);
  const [reason, setReason] = useState('');
  // F013-T2 (#334 R5): with whether the reader is offered "รับคืนวัสดุ".
  const issue = useQuery<MaterialIssuePage, Error & { status?: number }>({
    queryKey: ['material-issue', id],
    queryFn: ({ signal }) => readJson(`/material-issues/${encodeURIComponent(id)}`, signal),
  });

  const isSignedOut = issue.error?.status === 401;
  useEffect(() => {
    if (isSignedOut) {
      navigate('/login', { replace: true });
    }
  }, [isSignedOut, navigate]);

  // A failed read hides what an earlier one showed: a lost grant fails closed.
  const detail = issue.isError ? undefined : issue.data;
  const isForbidden = issue.error?.status === 403 || issue.error?.status === 404 || issue.error?.status === 400;
  // F013-T6 (#338 R11, SQ6): offered while it is not voided, to whoever may record Material Issues.
  const mayVoid = detail?.can_void === true;
  // The void waits for the token: a request sent without it is refused as if the grant were gone (#135).
  const session = useCsrfToken(mayVoid);
  const csrfToken = session.data ?? null;
  // The void closes once the Material Issue is voided or the grant goes.
  const voidOpen = mayVoid && voiding;
  const inEffect = (detail?.lines ?? []).filter(({ is_voided: voided }) => !voided);
  // The lines chosen that are still offered: one voided elsewhere leaves the list after a reload, and is not sent (#336
  // review: a form sends only what it shows).
  const chosenInEffect = chosen.filter((lineId) => inEffect.some(({ id: offered }) => offered === lineId));

  return (
    <main style={{ minHeight: '100vh', backgroundColor: '#f3f4f6', padding: '1rem', fontFamily: 'system-ui, -apple-system, sans-serif', boxSizing: 'border-box' }}>
      <div style={{ maxWidth: '1000px', margin: '0 auto', backgroundColor: '#ffffff', borderRadius: '8px', boxShadow: '0 1px 3px 0 rgba(0, 0, 0, 0.1)', padding: '1.25rem', boxSizing: 'border-box' }}>
        <Link to="/material-issues" id="back-material-issue-list-link" style={{ color: '#4b5563', textDecoration: 'none', fontSize: '0.875rem', fontWeight: 500 }}>
          ← กลับสู่{MATERIAL_ISSUE_LABEL}
        </Link>

        {issue.isError && (
          <div role="alert" id="material-issue-page-error" style={{ padding: '0.75rem 1rem', margin: '1rem 0', borderRadius: '6px', backgroundColor: '#fee2e2', color: '#991b1b', fontSize: '0.875rem' }}>
            {LOAD_ERRORS[Number(issue.error.status)] ?? `เกิดข้อผิดพลาดในการโหลดข้อมูล${MATERIAL_ISSUE_LABEL}`}{' '}
            {!isForbidden && (
              <button type="button" id="material-issue-page-retry" onClick={() => issue.refetch()}>
                ลองใหม่
              </button>
            )}
          </div>
        )}

        {issue.isPending && (
          <div role="status" aria-busy="true" style={{ padding: '2rem', textAlign: 'center', color: '#6b7280', fontSize: '0.875rem' }}>
            กำลังโหลดข้อมูล{MATERIAL_ISSUE_LABEL}...
          </div>
        )}

        {detail && (
          <>
            <h1 style={{ fontSize: '1.5rem', fontWeight: 700, color: '#111827', margin: '1rem 0 1.5rem 0' }}>
              {MATERIAL_ISSUE_LABEL} {issueNumberLine(detail.issue_number)}
              {/* F013-T6 (#338 R11): voided as a whole. */}
              {detail.is_voided && <VoidedTag testId="material-issue-voided" />}
            </h1>

            {corrected && (
              <div role="status" id="material-issue-corrected" style={{ padding: '0.75rem 1rem', marginBottom: '1rem', borderRadius: '6px', backgroundColor: '#dcfce7', color: '#166534', fontSize: '0.875rem' }}>
                บันทึกการ{ISSUE_CORRECTION_LABEL}แล้ว
              </div>
            )}

            {/* F013-T7 (#339 R14): offered while it is not voided, to whoever may record Material Issues. */}
            {detail.can_correct && !voiding && (
              <Link
                to={`/material-issues/${encodeURIComponent(id)}/correct`}
                id="material-issue-correct-action"
                style={{ ...actionStyle, display: 'inline-block', marginBottom: '1.5rem', marginRight: '0.5rem', backgroundColor: '#ffffff', color: '#1e40af', border: '1px solid #93c5fd' }}
              >
                {ISSUE_CORRECTION_LABEL}
              </Link>
            )}

            {/* F013-T6 (#338 R11): offered while it is not voided, to whoever may record Material Issues. */}
            {mayVoid && !voiding && (
              <button
                type="button"
                id="material-issue-void-action"
                onClick={() => {
                  setWhole(true);
                  setChosen([]);
                  setReason('');
                  setVoiding(true);
                }}
                style={{ ...actionStyle, border: 'none', marginBottom: '1.5rem', backgroundColor: '#fee2e2', color: '#991b1b' }}
              >
                {VOID_LINE_LABEL}
              </button>
            )}

            {/* F013-T6 (#338 R11): the void of the whole Material Issue or of the lines chosen, with a reason. */}
            {voidOpen && csrfToken !== null && (
              <LoanSaveForm
                idPrefix="material-issue-void"
                heading={VOID_LINE_LABEL}
                saveUrl={`/material-issues/${encodeURIComponent(id)}/void`}
                csrfToken={csrfToken}
                requestError={() => {
                  if (!whole && chosenInEffect.length === 0) {
                    return 'กรุณาเลือกรายการที่จะยกเลิก';
                  }
                  return reason.trim() === '' ? 'กรุณากรอกเหตุผลที่ยกเลิก' : null;
                }}
                requestBody={() => ({ expected_version: detail.version, reason, ...(whole ? {} : { line_ids: chosenInEffect }) })}
                refusedList={heldRefusal}
                forbiddenMessage={`คุณไม่มีสิทธิ์บันทึก${MATERIAL_ISSUE_LABEL}`}
                refusedMessage={`ไม่สามารถ${VOID_LINE_LABEL}ได้`}
                staleMessage={`มีผู้แก้ไข${MATERIAL_ISSUE_LABEL}นี้ไปแล้ว กรุณาโหลดใหม่`}
                submitLabel={VOID_LINE_LABEL}
                onRefresh={async () => (await issue.refetch()).isSuccess}
                onSaved={async () => {
                  setVoiding(false);
                  await issue.refetch();
                }}
                onCancel={() => setVoiding(false)}
                onPermissionRevoked={() => void issue.refetch()}
              >
                {(isLocked) => (
                  <fieldset disabled={isLocked} style={{ border: 'none', padding: 0, margin: '0 0 1rem 0', minWidth: 0 }}>
                    <p data-testid="material-issue-void-notice" style={{ fontSize: '0.875rem', color: '#4b5563', margin: '0 0 0.75rem 0' }}>
                      ระบบจะบันทึกกลับรายการของรายการที่ยกเลิก โดยไม่ลบรายการเดิม รายการที่ยกเลิกจะแสดงเป็น{VOIDED_LINE_LABEL}
                    </p>
                    <div role="radiogroup" aria-label="รายการที่จะยกเลิก" style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem', marginBottom: '0.75rem', fontSize: '0.875rem' }}>
                      <label>
                        <input type="radio" id="material-issue-void-whole" name="material-issue-void-scope" checked={whole} onChange={() => setWhole(true)} /> ยกเลิกทุกรายการ
                      </label>
                      <label>
                        <input type="radio" id="material-issue-void-some" name="material-issue-void-scope" checked={!whole} onChange={() => setWhole(false)} /> เลือกบางรายการ
                      </label>
                    </div>
                    {!whole && (
                      <ul id="material-issue-void-lines" style={{ listStyle: 'none', padding: 0, margin: '0 0 0.75rem 0', fontSize: '0.875rem' }}>
                        {inEffect.map((line) => (
                          <li key={line.id}>
                            <label>
                              <input
                                type="checkbox"
                                data-testid={`material-issue-void-line-${line.position}`}
                                checked={chosen.includes(line.id)}
                                onChange={(e) => setChosen((now) => (e.target.checked ? [...now, line.id] : now.filter((lineId) => lineId !== line.id)))}
                              />{' '}
                              {lineWords(line)}
                            </label>
                          </li>
                        ))}
                      </ul>
                    )}
                    <label htmlFor="material-issue-void-reason" style={fieldLabelStyle}>
                      เหตุผลที่ยกเลิก
                    </label>
                    <textarea id="material-issue-void-reason" value={reason} maxLength={2000} rows={3} onChange={(e) => setReason(e.target.value)} style={fieldInputStyle} />
                  </fieldset>
                )}
              </LoanSaveForm>
            )}

            <dl id="material-issue-facts" style={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '0.5rem 1rem', margin: 0, fontSize: '0.875rem' }}>
              <dt style={termStyle}>{ISSUE_DATE_LABEL}</dt>
              <dd id="material-issue-date" style={{ margin: 0 }}>
                {thaiDate(detail.issue_date)}
              </dd>
              <dt style={termStyle}>{MATERIAL_REQUEST_LABEL}</dt>
              <dd style={{ margin: 0 }}>
                {/* The Material Request page leads back to "คำขอเบิก" (#208 start decision 2). */}
                <Link id="material-issue-request-link" to={`/material-requests/${detail.material_request_id}?from=all`} style={linkStyle}>
                  {requestNumberLine(detail.request_number)}
                </Link>
              </dd>
              <dt style={termStyle}>{REQUESTER_LABEL}</dt>
              <dd id="material-issue-requester" style={{ margin: 0 }}>
                {detail.requested_by_username}
              </dd>
              <dt style={termStyle}>{RECIPIENT_NAME_LABEL}</dt>
              <dd id="material-issue-recipient" style={{ margin: 0 }}>
                {detail.recipient_name ?? '-'}
              </dd>
              <dt style={termStyle}>หมายเหตุ</dt>
              <dd id="material-issue-note" style={{ margin: 0, whiteSpace: 'pre-line' }}>
                {detail.note ?? '-'}
              </dd>
              <dt style={termStyle}>บันทึก</dt>
              <dd id="material-issue-recorded" style={{ margin: 0 }}>
                บันทึกเมื่อ <time dateTime={detail.recorded_at}>{THAI_DATE_TIME.format(new Date(detail.recorded_at))}</time> โดย {detail.recorded_by_username}
              </dd>
            </dl>

            <div style={{ overflowX: 'auto', marginTop: '1.5rem' }}>
              <table id="material-issue-lines" style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead>
                  <tr>
                    <th style={headStyle}>{REQUESTED_ITEM_LABEL}</th>
                    <th style={headStyle}>{STOCK_MATERIAL_LABEL}</th>
                    <th style={headStyle}>จำนวนที่จ่าย</th>
                    <th style={headStyle}>จำนวน ({REQUEST_UNIT_LABEL})</th>
                    <th style={headStyle}>จำนวน ({BASE_UNIT_LABEL})</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.lines.map((line) => (
                    <React.Fragment key={line.id}>
                      {/* F013-T6 (#338 R11): a voided line stays shown, struck through, as ยกเลิกแล้ว. */}
                      <tr data-testid={`material-issue-line-${line.position}`} style={{ borderBottom: '1px solid #e5e7eb', ...(line.is_voided ? STRUCK_ROW : {}) }}>
                        <td style={cellStyle}>{line.requestable_material_name}</td>
                        <td style={cellStyle}>
                          {line.stock_material_name}
                          {/* F012-T3 (#307 R14): "จ่ายต่างจากแผน" on a line outside the plan of the Decision it keeps. */}
                          {line.is_off_plan && <OffPlanTag testId={`material-issue-line-off-plan-${line.position}`} />}
                          {line.is_voided && <VoidedTag testId={`material-issue-line-${line.position}-voided`} />}
                        </td>
                        <td style={cellStyle}>
                          {line.quantity} {line.unit.name}
                        </td>
                        <td style={cellStyle}>
                          {line.request_unit_quantity} {line.request_unit.name}
                        </td>
                        <td style={cellStyle}>
                          {line.base_quantity} {line.base_unit.name}
                        </td>
                      </tr>
                      {/* The reason, who voided it and when, from its VOIDED entry. */}
                      {line.voided !== null && (
                        <tr data-testid={`material-issue-line-${line.position}-void-facts`}>
                          <td colSpan={5} style={{ ...cellStyle, fontSize: '0.8125rem', color: '#4b5563', paddingTop: 0 }}>
                            {voidedFactsLine(line.voided)}
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  ))}
                </tbody>
              </table>
            </div>

            {/* F013-T2 (#334 R10): the return form of its Material Request, for a holder of material-issue:record; it
                leads back to that Material Request page, which leads back to "คำขอเบิก". F013-T6 (#338 SQ6): not offered
                once the Material Issue is voided. */}
            {detail.can_return && (
              <Link
                to={`/material-requests/${encodeURIComponent(detail.material_request_id)}/return?from=all`}
                id="material-issue-return-action"
                style={{
                  display: 'inline-block',
                  marginTop: '1rem',
                  padding: '0.375rem 0.75rem',
                  backgroundColor: '#ffffff',
                  color: '#1e40af',
                  border: '1px solid #93c5fd',
                  textDecoration: 'none',
                  borderRadius: '6px',
                  fontSize: '0.8125rem',
                  fontWeight: 500,
                }}
              >
                {RETURN_MATERIAL_LABEL}
              </Link>
            )}

            <section aria-labelledby="material-issue-history-heading" style={{ marginTop: '1.5rem' }}>
              <h2 id="material-issue-history-heading" style={{ fontSize: '1.125rem', fontWeight: 600, color: '#111827', margin: '0 0 0.75rem 0' }}>
                ประวัติ
              </h2>
              <ol id="material-issue-history" style={{ margin: 0, paddingLeft: '1.25rem', fontSize: '0.875rem', color: '#374151' }}>
                {detail.history.map((entry) => (
                  <li key={entry.version} data-testid={`material-issue-history-${entry.version}`} style={{ marginBottom: '0.5rem' }}>
                    {MATERIAL_ISSUE_HISTORY_KIND_LABELS[entry.kind]} โดย {entry.recorded_by_username} เมื่อ {THAI_DATE_TIME.format(new Date(entry.recorded_at))}
                    {/* F013-T6 (#338 R5): a void's reason; F013-T7 (#339 R10): a correction's. */}
                    {entry.reason !== null && <div style={{ whiteSpace: 'pre-line' }}>เหตุผล: {entry.reason}</div>}
                    {/* F013-T7 (#339 SQ4): each value an Issue Correction changed, as it was and as it became. */}
                    {entry.kind === 'CORRECTED' && (
                      <ul data-testid={`material-issue-history-${entry.version}-changes`} style={{ margin: '0.25rem 0 0 0', paddingLeft: '1.25rem', color: '#4b5563' }}>
                        {correctionLines(entry.facts).map((change, index) => (
                          <li key={index}>{change}</li>
                        ))}
                      </ul>
                    )}
                  </li>
                ))}
              </ol>
            </section>
          </>
        )}
      </div>
    </main>
  );
};

/**
 * F012-T2 (#306 R9): a Material Issue's page, "การจ่ายวัสดุ เลขที่จ่าย N", for a holder of material-request:view: its Issue
 * Date, its Material Request with a link, the Requester, ผู้รับวัสดุ, the note, who recorded it and when, and each Issue
 * Line. F013-T2 (#334 R10): "รับคืนวัสดุ" for a holder of material-issue:record. F013-T6 (#338 R11): its void,
 * "ยกเลิกรายการ", of the whole Material Issue or of some lines, for the same holder, each voided line struck through as
 * ยกเลิกแล้ว, and its history. F013-T7 (#339 R14): "แก้ไขรายการที่บันทึกผิด" for the same holder, and each value a
 * correction changed in its history.
 */
export const MaterialIssueDetail: React.FC = () => {
  const { id = '' } = useParams<{ id: string }>();
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: true } } }));

  useEffect(() => () => queryClient.clear(), [queryClient]);

  return (
    <QueryClientProvider client={queryClient}>
      <MaterialIssueDetailContent id={id} />
    </QueryClientProvider>
  );
};
