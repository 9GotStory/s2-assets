import React, { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { thaiDate } from '../components/assignmentFacts';
import { LoanSaveForm } from '../components/LoanSaveForm';
import { BASE_UNIT_LABEL, STOCK_MATERIAL_LABEL } from '../components/materialFacts';
import { RECIPIENT_NAME_LABEL } from '../components/materialIssueFacts';
import { readJson, useCsrfToken } from '../components/materialQueries';
import { VOID_LINE_LABEL, VOIDED_LINE_LABEL } from '../components/materialReceiptFacts';
import { MATERIAL_REQUEST_LABEL, REQUESTED_ITEM_LABEL, REQUESTER_LABEL, requestNumberLine } from '../components/materialRequestFacts';
import { RETURN_MATERIAL_LABEL, UNUSABLE_LABEL, returnNumberLine } from '../components/materialReturnFacts';
import { fieldInputStyle, fieldLabelStyle } from '../components/ReferenceContextFields';
import {
  REPLACE_LABEL,
  REPLACEMENT_DATE_LABEL,
  REPLACEMENT_HISTORY_KIND_LABELS,
  REPLACEMENT_REASON_LABEL,
  REPLACEMENT_REASON_MAX_LENGTH,
  replacementNumberLine,
  type ReplacementLine,
  type ReplacementPage,
} from '../components/replacementFacts';
import { REQUEST_UNIT_LABEL } from '../components/requestableMaterialFacts';
import { STRUCK_ROW, VoidedTag, voidedFactsLine } from '../components/VoidedTag';

const THAI_DATE_TIME = new Intl.DateTimeFormat('th-TH', { dateStyle: 'long', timeStyle: 'short', timeZone: 'Asia/Bangkok' });

const LOAD_ERRORS: Record<number, string> = {
  403: `คุณไม่มีสิทธิ์เข้าถึงข้อมูล${REPLACE_LABEL} (403 Forbidden)`,
  404: `ไม่พบ${REPLACE_LABEL}ที่ระบุ (404 Not Found)`,
  400: `ไม่พบ${REPLACE_LABEL}ที่ระบุ`,
};

const termStyle: React.CSSProperties = { fontWeight: 500, color: '#4b5563' };
const headStyle: React.CSSProperties = { textAlign: 'left', padding: '0.5rem 0.75rem', fontSize: '0.8125rem', color: '#4b5563', borderBottom: '1px solid #e5e7eb' };
const cellStyle: React.CSSProperties = { padding: '0.5rem 0.75rem', fontSize: '0.875rem', color: '#111827', verticalAlign: 'top' };
const linkStyle: React.CSSProperties = { color: '#2563eb', textDecoration: 'underline' };
const actionStyle: React.CSSProperties = { padding: '0.5rem 1rem', borderRadius: '6px', border: 'none', fontSize: '0.875rem', fontWeight: 600, cursor: 'pointer', textDecoration: 'none' };

// A Replacement Line as the void names it: its position, Stock Material and quantity.
const lineWords = (line: ReplacementLine): string => `${line.position + 1}. ${line.stock_material_name} ${line.quantity} ${line.unit.name}`;

const ReplacementDetailContent: React.FC<{ id: string }> = ({ id }) => {
  const navigate = useNavigate();
  // Whether the void (ยกเลิกรายการ) is open, whether it voids the whole Replacement or the lines chosen, and the reason
  // typed in it (R8, as #336 R12).
  const [voiding, setVoiding] = useState(false);
  const [whole, setWhole] = useState(true);
  const [chosen, setChosen] = useState<string[]>([]);
  const [reason, setReason] = useState('');
  const replacement = useQuery<ReplacementPage, Error & { status?: number }>({
    queryKey: ['replacement', id],
    queryFn: ({ signal }) => readJson(`/replacements/${encodeURIComponent(id)}`, signal),
  });

  const isSignedOut = replacement.error?.status === 401;
  useEffect(() => {
    if (isSignedOut) {
      navigate('/login', { replace: true });
    }
  }, [isSignedOut, navigate]);

  // A failed read hides what an earlier one showed: a lost grant fails closed.
  const detail = replacement.isError ? undefined : replacement.data;
  const isForbidden = replacement.error?.status === 403 || replacement.error?.status === 404 || replacement.error?.status === 400;
  // Offered while it is not voided, to whoever may record a Replacement (R10).
  const mayVoid = detail?.can_void === true;
  // The void waits for the token: a request sent without it is refused as if the grant were gone (#135).
  const session = useCsrfToken(mayVoid);
  const csrfToken = session.data ?? null;
  // The void closes once the Replacement is voided or the grant goes.
  const voidOpen = mayVoid && voiding;
  const inEffect = (detail?.lines ?? []).filter(({ is_voided: voided }) => !voided);
  // The lines chosen that are still offered: one voided elsewhere leaves the list after a reload, and is not sent.
  const chosenInEffect = chosen.filter((lineId) => inEffect.some(({ id: offered }) => offered === lineId));

  return (
    <main style={{ minHeight: '100vh', backgroundColor: '#f3f4f6', padding: '1rem', fontFamily: 'system-ui, -apple-system, sans-serif', boxSizing: 'border-box' }}>
      <div style={{ maxWidth: '1000px', margin: '0 auto', backgroundColor: '#ffffff', borderRadius: '8px', boxShadow: '0 1px 3px 0 rgba(0, 0, 0, 0.1)', padding: '1.25rem', boxSizing: 'border-box' }}>
        {detail ? (
          <Link to={`/material-returns/${detail.material_return_id}`} id="back-material-return-link" style={{ color: '#4b5563', textDecoration: 'none', fontSize: '0.875rem', fontWeight: 500 }}>
            ← กลับสู่{RETURN_MATERIAL_LABEL} {returnNumberLine(detail.return_number)}
          </Link>
        ) : (
          <Link to="/material-returns" id="back-material-return-list-link" style={{ color: '#4b5563', textDecoration: 'none', fontSize: '0.875rem', fontWeight: 500 }}>
            ← กลับสู่{RETURN_MATERIAL_LABEL}
          </Link>
        )}

        {replacement.isError && (
          <div role="alert" id="replacement-page-error" style={{ padding: '0.75rem 1rem', margin: '1rem 0', borderRadius: '6px', backgroundColor: '#fee2e2', color: '#991b1b', fontSize: '0.875rem' }}>
            {LOAD_ERRORS[Number(replacement.error.status)] ?? `เกิดข้อผิดพลาดในการโหลดข้อมูล${REPLACE_LABEL}`}{' '}
            {!isForbidden && (
              <button type="button" id="replacement-page-retry" onClick={() => replacement.refetch()}>
                ลองใหม่
              </button>
            )}
          </div>
        )}

        {replacement.isPending && (
          <div role="status" aria-busy="true" style={{ padding: '2rem', textAlign: 'center', color: '#6b7280', fontSize: '0.875rem' }}>
            กำลังโหลดข้อมูล{REPLACE_LABEL}...
          </div>
        )}

        {detail && (
          <>
            <h1 style={{ fontSize: '1.5rem', fontWeight: 700, color: '#111827', margin: '1rem 0 1.5rem 0' }}>
              {REPLACE_LABEL} {replacementNumberLine(detail.replacement_number)}
              {detail.is_voided && <VoidedTag testId="replacement-voided" />}
            </h1>

            {mayVoid && !voiding && (
              <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', marginBottom: '1.5rem' }}>
                <button
                  type="button"
                  id="replacement-void-action"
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

            {/* R8: the void of the whole Replacement or of the lines chosen, with a reason. */}
            {voidOpen && csrfToken !== null && (
              <LoanSaveForm
                idPrefix="replacement-void"
                heading={VOID_LINE_LABEL}
                saveUrl={`/replacements/${encodeURIComponent(id)}/void`}
                csrfToken={csrfToken}
                requestError={() => {
                  if (!whole && chosenInEffect.length === 0) {
                    return 'กรุณาเลือกรายการที่จะยกเลิก';
                  }
                  return reason.trim() === '' ? 'กรุณากรอกเหตุผลที่ยกเลิก' : null;
                }}
                requestBody={() => ({ expected_version: detail.version, reason, ...(whole ? {} : { line_ids: chosenInEffect }) })}
                // A void gives back what it handed out, so no stock rule refuses it; STALE and VOIDED show their message.
                refusedList={() => null}
                forbiddenMessage={`คุณไม่มีสิทธิ์${REPLACE_LABEL}`}
                refusedMessage={`ไม่สามารถ${VOID_LINE_LABEL}ได้`}
                staleMessage={`มีผู้แก้ไข${REPLACE_LABEL}นี้ไปแล้ว กรุณาโหลดใหม่`}
                submitLabel={VOID_LINE_LABEL}
                onRefresh={async () => (await replacement.refetch()).isSuccess}
                onSaved={async () => {
                  setVoiding(false);
                  await replacement.refetch();
                }}
                onCancel={() => setVoiding(false)}
                onPermissionRevoked={() => void replacement.refetch()}
              >
                {(isLocked) => (
                  <fieldset disabled={isLocked} style={{ border: 'none', padding: 0, margin: '0 0 1rem 0', minWidth: 0 }}>
                    <p data-testid="replacement-void-notice" style={{ fontSize: '0.875rem', color: '#4b5563', margin: '0 0 0.75rem 0' }}>
                      ระบบจะบันทึกกลับรายการของรายการที่ยกเลิก โดยไม่ลบรายการเดิม รายการที่ยกเลิกจะแสดงเป็น{VOIDED_LINE_LABEL}
                    </p>
                    <div role="radiogroup" aria-label="รายการที่จะยกเลิก" style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem', marginBottom: '0.75rem', fontSize: '0.875rem' }}>
                      <label>
                        <input type="radio" id="replacement-void-whole" name="replacement-void-scope" checked={whole} onChange={() => setWhole(true)} /> ยกเลิกทุกรายการ
                      </label>
                      <label>
                        <input type="radio" id="replacement-void-some" name="replacement-void-scope" checked={!whole} onChange={() => setWhole(false)} /> เลือกบางรายการ
                      </label>
                    </div>
                    {!whole && (
                      <ul id="replacement-void-lines" style={{ listStyle: 'none', padding: 0, margin: '0 0 0.75rem 0', fontSize: '0.875rem' }}>
                        {inEffect.map((line) => (
                          <li key={line.id}>
                            <label>
                              <input
                                type="checkbox"
                                data-testid={`replacement-void-line-${line.position}`}
                                checked={chosen.includes(line.id)}
                                onChange={(e) => setChosen((now) => (e.target.checked ? [...now, line.id] : now.filter((lineId) => lineId !== line.id)))}
                              />{' '}
                              {lineWords(line)}
                            </label>
                          </li>
                        ))}
                      </ul>
                    )}
                    <label htmlFor="replacement-void-reason" style={fieldLabelStyle}>
                      เหตุผลที่ยกเลิก
                    </label>
                    <textarea
                      id="replacement-void-reason"
                      value={reason}
                      maxLength={REPLACEMENT_REASON_MAX_LENGTH}
                      rows={3}
                      onChange={(e) => setReason(e.target.value)}
                      style={fieldInputStyle}
                    />
                  </fieldset>
                )}
              </LoanSaveForm>
            )}

            <dl id="replacement-facts" style={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '0.5rem 1rem', margin: 0, fontSize: '0.875rem' }}>
              <dt style={termStyle}>{REPLACEMENT_DATE_LABEL}</dt>
              <dd id="replacement-date-fact" style={{ margin: 0 }}>
                {thaiDate(detail.replacement_date)}
              </dd>
              <dt style={termStyle}>{RETURN_MATERIAL_LABEL}</dt>
              <dd style={{ margin: 0 }}>
                <Link id="replacement-return-link" to={`/material-returns/${detail.material_return_id}`} style={linkStyle}>
                  {returnNumberLine(detail.return_number)}
                </Link>
              </dd>
              <dt style={termStyle}>{MATERIAL_REQUEST_LABEL}</dt>
              <dd style={{ margin: 0 }}>
                <Link id="replacement-request-link" to={`/material-requests/${detail.material_request_id}?from=all`} style={linkStyle}>
                  {requestNumberLine(detail.request_number)}
                </Link>
              </dd>
              <dt style={termStyle}>{REQUESTER_LABEL}</dt>
              <dd id="replacement-requester" style={{ margin: 0 }}>
                {detail.requested_by_username}
              </dd>
              <dt style={termStyle}>{RECIPIENT_NAME_LABEL}</dt>
              <dd id="replacement-recipient-fact" style={{ margin: 0 }}>
                {detail.recipient_name ?? '-'}
              </dd>
              <dt style={termStyle}>{REPLACEMENT_REASON_LABEL}</dt>
              <dd id="replacement-reason-fact" style={{ margin: 0, whiteSpace: 'pre-line' }}>
                {detail.reason}
              </dd>
              <dt style={termStyle}>หมายเหตุ</dt>
              <dd id="replacement-note-fact" style={{ margin: 0, whiteSpace: 'pre-line' }}>
                {detail.note ?? '-'}
              </dd>
              <dt style={termStyle}>บันทึก</dt>
              <dd id="replacement-recorded" style={{ margin: 0 }}>
                บันทึกเมื่อ <time dateTime={detail.recorded_at}>{THAI_DATE_TIME.format(new Date(detail.recorded_at))}</time> โดย {detail.recorded_by_username}
              </dd>
            </dl>

            <div style={{ overflowX: 'auto', marginTop: '1.5rem' }}>
              <table id="replacement-lines" style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead>
                  <tr>
                    <th style={headStyle}>รายการที่รับคืน ({UNUSABLE_LABEL})</th>
                    <th style={headStyle}>{REQUESTED_ITEM_LABEL}</th>
                    <th style={headStyle}>{STOCK_MATERIAL_LABEL}</th>
                    <th style={headStyle}>จำนวนที่{REPLACE_LABEL}</th>
                    <th style={headStyle}>จำนวน ({REQUEST_UNIT_LABEL})</th>
                    <th style={headStyle}>จำนวน ({BASE_UNIT_LABEL})</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.lines.map((line) => (
                    <React.Fragment key={line.id}>
                      {/* A voided line stays shown, struck through, as ยกเลิกแล้ว. */}
                      <tr data-testid={`replacement-line-${line.position}`} style={{ borderBottom: '1px solid #e5e7eb', ...(line.is_voided ? STRUCK_ROW : {}) }}>
                        <td style={cellStyle}>
                          {line.return_line.position + 1}. {line.return_line.stock_material_name}
                        </td>
                        <td style={cellStyle}>{line.requestable_material_name}</td>
                        <td style={cellStyle}>
                          {line.stock_material_name}
                          {line.is_voided && <VoidedTag testId={`replacement-line-${line.position}-voided`} />}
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
                        <tr data-testid={`replacement-line-${line.position}-void-facts`}>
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

            <section aria-labelledby="replacement-history-heading" style={{ marginTop: '1.5rem' }}>
              <h2 id="replacement-history-heading" style={{ fontSize: '1.125rem', fontWeight: 600, color: '#111827', margin: '0 0 0.75rem 0' }}>
                ประวัติ
              </h2>
              <ol id="replacement-history" style={{ margin: 0, paddingLeft: '1.25rem', fontSize: '0.875rem', color: '#374151' }}>
                {detail.history.map((entry) => (
                  <li key={entry.version} data-testid={`replacement-history-${entry.version}`} style={{ marginBottom: '0.5rem' }}>
                    {REPLACEMENT_HISTORY_KIND_LABELS[entry.kind]} โดย {entry.recorded_by_username} เมื่อ {THAI_DATE_TIME.format(new Date(entry.recorded_at))}
                    {/* A void's reason: only a VOIDED entry has one. */}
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
 * F013-T5 (#337 R10, R13): a Replacement's page, "จ่ายทดแทน เลขที่จ่ายทดแทน N", for a holder of material-request:view:
 * its วันที่จ่ายทดแทน, its Material Return and Material Request with links, the Requester, ผู้รับวัสดุ, the reason, the
 * note, who recorded it and when, each Replacement Line with the Return Line it replaces, and its history; its void,
 * "ยกเลิกรายการ", of the whole Replacement or of some lines, for a holder of material-issue:record.
 */
export const ReplacementDetail: React.FC = () => {
  const { id = '' } = useParams<{ id: string }>();
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: true } } }));

  useEffect(() => () => queryClient.clear(), [queryClient]);

  return (
    <QueryClientProvider client={queryClient}>
      <ReplacementDetailContent id={id} />
    </QueryClientProvider>
  );
};
