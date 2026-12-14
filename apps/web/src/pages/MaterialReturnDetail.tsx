import React, { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { thaiDate } from '../components/assignmentFacts';
import { LoanSaveForm } from '../components/LoanSaveForm';
import { BASE_UNIT_LABEL, STOCK_MATERIAL_LABEL } from '../components/materialFacts';
import { ISSUE_NUMBER_LABEL, issueNumberLine } from '../components/materialIssueFacts';
import { readJson, useCsrfToken } from '../components/materialQueries';
import { VOID_LINE_LABEL, VOIDED_LINE_LABEL } from '../components/materialReceiptFacts';
import { fieldInputStyle, fieldLabelStyle } from '../components/ReferenceContextFields';
import { stockShortfallRefusal } from '../components/StockShortfallRefusal';
import { STRUCK_ROW, VoidedTag, voidedFactsLine } from '../components/VoidedTag';
import { MATERIAL_REQUEST_LABEL, REQUESTER_LABEL, requestNumberLine } from '../components/materialRequestFacts';
import { REPLACE_LABEL, replacementNumberLine, type NamedReplacement } from '../components/replacementFacts';
import { REQUEST_UNIT_LABEL } from '../components/requestableMaterialFacts';
import {
  MATERIAL_RETURN_HISTORY_KIND_LABELS,
  NO_MATERIAL_REQUEST_LABEL,
  RETURN_DATE_LABEL,
  RETURN_SOURCE_LABEL,
  RETURN_MATERIAL_LABEL,
  RETURNED_BY_NAME_LABEL,
  UNUSABLE_LABEL,
  USABLE_LABEL,
  returnNumberLine,
  type MaterialReturnPage,
  type MaterialReturnPageLine,
} from '../components/materialReturnFacts';

const THAI_DATE_TIME = new Intl.DateTimeFormat('th-TH', { dateStyle: 'long', timeStyle: 'short', timeZone: 'Asia/Bangkok' });

const LOAD_ERRORS: Record<number, string> = {
  403: `คุณไม่มีสิทธิ์เข้าถึงข้อมูล${RETURN_MATERIAL_LABEL} (403 Forbidden)`,
  404: `ไม่พบ${RETURN_MATERIAL_LABEL}ที่ระบุ (404 Not Found)`,
  400: `ไม่พบ${RETURN_MATERIAL_LABEL}ที่ระบุ`,
};

const termStyle: React.CSSProperties = { fontWeight: 500, color: '#4b5563' };
const headStyle: React.CSSProperties = { textAlign: 'left', padding: '0.5rem 0.75rem', fontSize: '0.8125rem', color: '#4b5563', borderBottom: '1px solid #e5e7eb' };
const cellStyle: React.CSSProperties = { padding: '0.5rem 0.75rem', fontSize: '0.875rem', color: '#111827', verticalAlign: 'top' };
const linkStyle: React.CSSProperties = { color: '#2563eb', textDecoration: 'underline' };
const actionStyle: React.CSSProperties = { padding: '0.5rem 1rem', borderRadius: '6px', border: 'none', fontSize: '0.875rem', fontWeight: 600, cursor: 'pointer', textDecoration: 'none' };

// F013-T4 (#336 R12): a Return Line as the void names it: its position, Stock Material, Usable or not, and quantity.
const lineWords = (line: MaterialReturnPageLine): string =>
  `${line.position + 1}. ${line.stock_material_name} ${line.is_usable ? USABLE_LABEL : UNUSABLE_LABEL} ${line.quantity} ${line.unit.name}`;

// F013-T5 (#337 R9): a void refused as held by later records names each Replacement in effect with a link to its page.
const heldRefusal = (body: any): React.ReactNode =>
  body?.code === 'HELD_BY_LATER_RECORD' ? (
    <>
      <p style={{ margin: '0 0 0.5rem 0' }}>ยกเลิกไม่ได้ เพราะมีการ{REPLACE_LABEL}จากรายการที่จะยกเลิก ต้องยกเลิกการ{REPLACE_LABEL}ต่อไปนี้ก่อน</p>
      <ul data-testid="material-return-void-held-by" style={{ margin: 0, paddingLeft: '1.25rem' }}>
        {(body.held_by as NamedReplacement[]).map(({ replacement_id: replacementId, replacement_number: number }) => (
          <li key={replacementId}>
            <Link to={`/replacements/${replacementId}`} style={linkStyle}>
              {REPLACE_LABEL} {replacementNumberLine(number)}
            </Link>
          </li>
        ))}
      </ul>
    </>
  ) : null;

const MaterialReturnDetailContent: React.FC<{ id: string }> = ({ id }) => {
  const navigate = useNavigate();
  const location = useLocation();
  // F013-T5 (#337 SQ5): opened by "ยืนยันการรับคืน", it says it was saved. The page drops the state from its history
  // entry, so a reload does not say it again.
  const [saved] = useState(() => (location.state as { saved?: boolean } | null)?.saved === true);
  useEffect(() => {
    // Once, when the page opens with the state: what it read is already in `saved`. Opened without it, the page leaves
    // the history alone: a "back" taken before this ran would have this page's path written over the page before.
    if (saved) {
      navigate(location.pathname, { replace: true, state: null });
    }
  }, []);
  // F013-T4 (#336 R12): whether the void (ยกเลิกรายการ) is open, whether it voids the whole Material Return or the lines
  // chosen, and the reason typed in it.
  const [voiding, setVoiding] = useState(false);
  const [whole, setWhole] = useState(true);
  const [chosen, setChosen] = useState<string[]>([]);
  const [reason, setReason] = useState('');
  const materialReturn = useQuery<MaterialReturnPage, Error & { status?: number }>({
    queryKey: ['material-return', id],
    queryFn: ({ signal }) => readJson(`/material-returns/${encodeURIComponent(id)}`, signal),
  });

  const isSignedOut = materialReturn.error?.status === 401;
  useEffect(() => {
    if (isSignedOut) {
      navigate('/login', { replace: true });
    }
  }, [isSignedOut, navigate]);

  // A failed read hides what an earlier one showed: a lost grant fails closed.
  const detail = materialReturn.isError ? undefined : materialReturn.data;
  const isForbidden = materialReturn.error?.status === 403 || materialReturn.error?.status === 404 || materialReturn.error?.status === 400;
  // F013-T4 (#336 R11, R12): offered while it is not voided, to whoever may record Material Returns, as a Material
  // Receipt's void is.
  const mayVoid = detail?.can_void === true;
  // The void waits for the token: a request sent without it is refused as if the grant were gone (#135).
  const session = useCsrfToken(mayVoid);
  const csrfToken = session.data ?? null;
  // The void closes once the Material Return is voided or the grant goes.
  const voidOpen = mayVoid && voiding;
  const inEffect = (detail?.lines ?? []).filter(({ is_voided: voided }) => !voided);
  // The lines chosen that are still offered: one voided elsewhere leaves the list after a reload, and is not sent (#336
  // review: a form sends only what it shows).
  const chosenInEffect = chosen.filter((lineId) => inEffect.some(({ id: offered }) => offered === lineId));

  return (
    <main style={{ minHeight: '100vh', backgroundColor: '#f3f4f6', padding: '1rem', fontFamily: 'system-ui, -apple-system, sans-serif', boxSizing: 'border-box' }}>
      <div style={{ maxWidth: '1000px', margin: '0 auto', backgroundColor: '#ffffff', borderRadius: '8px', boxShadow: '0 1px 3px 0 rgba(0, 0, 0, 0.1)', padding: '1.25rem', boxSizing: 'border-box' }}>
        <Link to="/material-returns" id="back-material-return-list-link" style={{ color: '#4b5563', textDecoration: 'none', fontSize: '0.875rem', fontWeight: 500 }}>
          ← กลับสู่{RETURN_MATERIAL_LABEL}
        </Link>

        {materialReturn.isError && (
          <div role="alert" id="material-return-page-error" style={{ padding: '0.75rem 1rem', margin: '1rem 0', borderRadius: '6px', backgroundColor: '#fee2e2', color: '#991b1b', fontSize: '0.875rem' }}>
            {LOAD_ERRORS[Number(materialReturn.error.status)] ?? `เกิดข้อผิดพลาดในการโหลดข้อมูล${RETURN_MATERIAL_LABEL}`}{' '}
            {!isForbidden && (
              <button type="button" id="material-return-page-retry" onClick={() => materialReturn.refetch()}>
                ลองใหม่
              </button>
            )}
          </div>
        )}

        {materialReturn.isPending && (
          <div role="status" aria-busy="true" style={{ padding: '2rem', textAlign: 'center', color: '#6b7280', fontSize: '0.875rem' }}>
            กำลังโหลดข้อมูล{RETURN_MATERIAL_LABEL}...
          </div>
        )}

        {detail && (
          <>
            <h1 style={{ fontSize: '1.5rem', fontWeight: 700, color: '#111827', margin: '1rem 0 1.5rem 0' }}>
              {RETURN_MATERIAL_LABEL} {returnNumberLine(detail.return_number)}
              {/* F013-T4 (#336 R12): voided as a whole. */}
              {detail.is_voided && <VoidedTag testId="material-return-voided" />}
            </h1>

            {/* F013-T5 (#337 SQ5): saved by the return form, with "จ่ายทดแทน" while an Unusable line still has something to
                replace. */}
            {saved && (
              <div
                role="status"
                id="material-return-saved"
                style={{ display: 'flex', gap: '0.75rem', alignItems: 'center', flexWrap: 'wrap', padding: '0.75rem 1rem', marginBottom: '1rem', borderRadius: '6px', backgroundColor: '#dcfce7', color: '#166534', fontSize: '0.875rem' }}
              >
                <span>บันทึกการ{RETURN_MATERIAL_LABEL}แล้ว</span>
                {detail.can_replace && (
                  <Link id="material-return-saved-replace" to={`/material-returns/${encodeURIComponent(id)}/replacements/new`} style={{ ...actionStyle, backgroundColor: '#2563eb', color: '#ffffff' }}>
                    {REPLACE_LABEL}
                  </Link>
                )}
              </div>
            )}

            {/* can_replace is offered only to whoever is offered the void (#337 R11). */}
            {mayVoid && !voiding && (
              <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', marginBottom: '1.5rem' }}>
                {/* F013-T5 (#337 R11, R13): offered for a Material Return of a Material Request in effect with an Unusable line
                    still to replace. */}
                {detail.can_replace && (
                  <Link id="material-return-replace-action" to={`/material-returns/${encodeURIComponent(id)}/replacements/new`} style={{ ...actionStyle, backgroundColor: '#2563eb', color: '#ffffff' }}>
                    {REPLACE_LABEL}
                  </Link>
                )}
                <button
                  type="button"
                  id="material-return-void-action"
                  onClick={() => {
                    setWhole(true);
                    setChosen([]);
                    setReason('');
                    setVoiding(true);
                  }}
                  style={{ ...actionStyle, backgroundColor: '#fee2e2', color: '#991b1b' }}
                >
                  {VOID_LINE_LABEL}
                </button>
              </div>
            )}

            {/* F013-T4 (#336 R12): the void of the whole Material Return or of the lines chosen, with a reason (stories 27–30). */}
            {voidOpen && csrfToken !== null && (
              <LoanSaveForm
                idPrefix="material-return-void"
                heading={VOID_LINE_LABEL}
                saveUrl={`/material-returns/${encodeURIComponent(id)}/void`}
                csrfToken={csrfToken}
                requestError={() => {
                  if (!whole && chosenInEffect.length === 0) {
                    return 'กรุณาเลือกรายการที่จะยกเลิก';
                  }
                  return reason.trim() === '' ? 'กรุณากรอกเหตุผลที่ยกเลิก' : null;
                }}
                requestBody={() => ({ expected_version: detail.version, reason, ...(whole ? {} : { line_ids: chosenInEffect }) })}
                refusedList={(body) => heldRefusal(body) ?? stockShortfallRefusal(body, 'material-return-void-shortfalls')}
                forbiddenMessage={`คุณไม่มีสิทธิ์บันทึก${RETURN_MATERIAL_LABEL}`}
                refusedMessage={`ไม่สามารถ${VOID_LINE_LABEL}ได้`}
                staleMessage={`มีผู้แก้ไข${RETURN_MATERIAL_LABEL}นี้ไปแล้ว กรุณาโหลดใหม่`}
                submitLabel={VOID_LINE_LABEL}
                onRefresh={async () => (await materialReturn.refetch()).isSuccess}
                onSaved={async () => {
                  setVoiding(false);
                  await materialReturn.refetch();
                }}
                onCancel={() => setVoiding(false)}
                onPermissionRevoked={() => void materialReturn.refetch()}
              >
                {(isLocked) => (
                  <fieldset disabled={isLocked} style={{ border: 'none', padding: 0, margin: '0 0 1rem 0', minWidth: 0 }}>
                    <p data-testid="material-return-void-notice" style={{ fontSize: '0.875rem', color: '#4b5563', margin: '0 0 0.75rem 0' }}>
                      ระบบจะบันทึกกลับรายการของรายการ{USABLE_LABEL}ที่ยกเลิก โดยไม่ลบรายการเดิม รายการที่ยกเลิกจะแสดงเป็น{VOIDED_LINE_LABEL}
                    </p>
                    <div role="radiogroup" aria-label="รายการที่จะยกเลิก" style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem', marginBottom: '0.75rem', fontSize: '0.875rem' }}>
                      <label>
                        <input type="radio" id="material-return-void-whole" name="material-return-void-scope" checked={whole} onChange={() => setWhole(true)} /> ยกเลิกทุกรายการ
                      </label>
                      <label>
                        <input type="radio" id="material-return-void-some" name="material-return-void-scope" checked={!whole} onChange={() => setWhole(false)} /> เลือกบางรายการ
                      </label>
                    </div>
                    {!whole && (
                      <ul id="material-return-void-lines" style={{ listStyle: 'none', padding: 0, margin: '0 0 0.75rem 0', fontSize: '0.875rem' }}>
                        {inEffect.map((line) => (
                          <li key={line.id}>
                            <label>
                              <input
                                type="checkbox"
                                data-testid={`material-return-void-line-${line.position}`}
                                checked={chosen.includes(line.id)}
                                onChange={(e) => setChosen((now) => (e.target.checked ? [...now, line.id] : now.filter((lineId) => lineId !== line.id)))}
                              />{' '}
                              {lineWords(line)}
                            </label>
                          </li>
                        ))}
                      </ul>
                    )}
                    <label htmlFor="material-return-void-reason" style={fieldLabelStyle}>
                      เหตุผลที่ยกเลิก
                    </label>
                    <textarea id="material-return-void-reason" value={reason} maxLength={2000} rows={3} onChange={(e) => setReason(e.target.value)} style={fieldInputStyle} />
                  </fieldset>
                )}
              </LoanSaveForm>
            )}

            <dl id="material-return-facts" style={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '0.5rem 1rem', margin: 0, fontSize: '0.875rem' }}>
              <dt style={termStyle}>{RETURN_DATE_LABEL}</dt>
              <dd id="material-return-date-fact" style={{ margin: 0 }}>
                {thaiDate(detail.return_date)}
              </dd>
              <dt style={termStyle}>{MATERIAL_REQUEST_LABEL}</dt>
              {detail.material_request_id === null ? (
                // F013-T3 (#335 R13): one without a Material Request shows its ที่มา in place of its Requester.
                <>
                  <dd id="material-return-no-request" style={{ margin: 0 }}>
                    {NO_MATERIAL_REQUEST_LABEL}
                  </dd>
                  <dt style={termStyle}>{RETURN_SOURCE_LABEL}</dt>
                  <dd id="material-return-source-fact" style={{ margin: 0 }}>
                    {detail.source_note}
                  </dd>
                </>
              ) : (
                <>
                  <dd style={{ margin: 0 }}>
                    {/* The Material Request page leads back to "คำขอเบิก" (#208 start decision 2). */}
                    <Link id="material-return-request-link" to={`/material-requests/${detail.material_request_id}?from=all`} style={linkStyle}>
                      {requestNumberLine(detail.request_number!)}
                    </Link>
                  </dd>
                  <dt style={termStyle}>{REQUESTER_LABEL}</dt>
                  <dd id="material-return-requester" style={{ margin: 0 }}>
                    {detail.requested_by_username}
                  </dd>
                </>
              )}
              <dt style={termStyle}>{RETURNED_BY_NAME_LABEL}</dt>
              <dd id="material-return-returned-by-fact" style={{ margin: 0 }}>
                {detail.returned_by_name ?? '-'}
              </dd>
              <dt style={termStyle}>หมายเหตุ</dt>
              <dd id="material-return-note-fact" style={{ margin: 0, whiteSpace: 'pre-line' }}>
                {detail.note ?? '-'}
              </dd>
              <dt style={termStyle}>บันทึก</dt>
              <dd id="material-return-recorded" style={{ margin: 0 }}>
                บันทึกเมื่อ <time dateTime={detail.recorded_at}>{THAI_DATE_TIME.format(new Date(detail.recorded_at))}</time> โดย {detail.recorded_by_username}
              </dd>
            </dl>

            <div style={{ overflowX: 'auto', marginTop: '1.5rem' }}>
              <table id="material-return-lines" style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead>
                  <tr>
                    <th style={headStyle}>{ISSUE_NUMBER_LABEL}</th>
                    <th style={headStyle}>{STOCK_MATERIAL_LABEL}</th>
                    <th style={headStyle}>{`${USABLE_LABEL}/${UNUSABLE_LABEL}`}</th>
                    <th style={headStyle}>จำนวนที่รับคืน</th>
                    <th style={headStyle}>จำนวน ({REQUEST_UNIT_LABEL})</th>
                    <th style={headStyle}>จำนวน ({BASE_UNIT_LABEL})</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.lines.map((line) => (
                    <React.Fragment key={line.id}>
                    {/* F013-T4 (#336 R12): a voided line stays shown, struck through, as ยกเลิกแล้ว. */}
                    <tr
                      data-testid={`material-return-line-${line.position}`}
                      style={{ borderBottom: '1px solid #e5e7eb', ...(line.is_voided ? STRUCK_ROW : {}) }}
                    >
                      <td style={cellStyle}>
                        {/* F013-T3 (#335 R13): a line without a Material Request names no Material Issue. */}
                        {line.material_issue_id === null ? (
                          '-'
                        ) : (
                          <Link to={`/material-issues/${line.material_issue_id}`} style={linkStyle}>
                            {issueNumberLine(line.issue_number!)}
                          </Link>
                        )}
                      </td>
                      <td style={cellStyle}>
                        {line.stock_material_name}
                        {line.is_voided && <VoidedTag testId={`material-return-line-${line.position}-voided`} />}
                      </td>
                      <td style={cellStyle}>{line.is_usable ? USABLE_LABEL : UNUSABLE_LABEL}</td>
                      <td style={cellStyle}>
                        {line.quantity} {line.unit.name}
                      </td>
                      <td style={cellStyle}>{line.request_unit === null ? '-' : `${line.request_unit_quantity} ${line.request_unit.name}`}</td>
                      <td style={cellStyle}>
                        {line.base_quantity} {line.base_unit.name}
                      </td>
                    </tr>
                    {/* The reason, who voided it and when, from its VOIDED entry (story 28). */}
                    {line.voided !== null && (
                      <tr data-testid={`material-return-line-${line.position}-void-facts`}>
                        <td colSpan={6} style={{ ...cellStyle, fontSize: '0.8125rem', color: '#4b5563', paddingTop: 0 }}>
                          {voidedFactsLine(line.voided)}
                        </td>
                      </tr>
                    )}
                    </React.Fragment>
                  ))}
                </tbody>
              </table>
            </div>

            <section aria-labelledby="material-return-history-heading" style={{ marginTop: '1.5rem' }}>
              <h2 id="material-return-history-heading" style={{ fontSize: '1.125rem', fontWeight: 600, color: '#111827', margin: '0 0 0.75rem 0' }}>
                ประวัติ
              </h2>
              <ol id="material-return-history" style={{ margin: 0, paddingLeft: '1.25rem', fontSize: '0.875rem', color: '#374151' }}>
                {detail.history.map((entry) => (
                  <li key={entry.version} data-testid={`material-return-history-${entry.version}`} style={{ marginBottom: '0.5rem' }}>
                    {MATERIAL_RETURN_HISTORY_KIND_LABELS[entry.kind]} โดย {entry.recorded_by_username} เมื่อ {THAI_DATE_TIME.format(new Date(entry.recorded_at))}
                    {/* F013-T4 (#336 R8): a void's reason. */}
                    {entry.reason !== null && <div style={{ whiteSpace: 'pre-line' }}>เหตุผล: {entry.reason}</div>}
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
 * F013-T2 (#334 R8): a Material Return's page, "รับคืนวัสดุ เลขที่รับคืน N", for a holder of material-request:view: its
 * Material Return Date, its Material Request with a link, the Requester, ผู้นำมาคืน, the note, who recorded it and when,
 * each Return Line with its Material Issue linked, and its history. F013-T4 (#336): its void, "ยกเลิกรายการ", of the whole
 * Material Return or of some lines, for a holder of material-issue:record; T5 brings its Replacement (#332 Q19).
 */
export const MaterialReturnDetail: React.FC = () => {
  const { id = '' } = useParams<{ id: string }>();
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: true } } }));

  useEffect(() => () => queryClient.clear(), [queryClient]);

  return (
    <QueryClientProvider client={queryClient}>
      <MaterialReturnDetailContent id={id} />
    </QueryClientProvider>
  );
};
