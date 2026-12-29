import React, { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { thaiDate } from '../components/assignmentFacts';
import { LoanSaveForm } from '../components/LoanSaveForm';
import { BASE_UNIT_LABEL, INACTIVE_LABEL, STOCK_MATERIAL_LABEL } from '../components/materialFacts';
import { readJson, useCsrfToken } from '../components/materialQueries';
import { VOID_LINE_LABEL, VOIDED_LINE_LABEL } from '../components/materialReceiptFacts';
import { fieldInputStyle, fieldLabelStyle } from '../components/ReferenceContextFields';
import {
  ADJUSTMENT_DATE_LABEL,
  ADJUSTMENT_DIRECTION_LABELS,
  ADJUSTMENT_REASON_LABEL,
  ADJUSTMENT_REASON_MAX_LENGTH,
  CITED_COUNT_STATE_TEXTS,
  DECREASE_LABEL,
  EVIDENCE_NOTE_LABEL,
  INCREASE_LABEL,
  STOCK_ADJUSTMENT_HISTORY_KIND_LABELS,
  STOCK_ADJUSTMENT_LABEL,
  adjustmentNumberLine,
  type StockAdjustmentLine,
  type StockAdjustmentPage,
} from '../components/stockAdjustmentFacts';
import { CURRENT_COUNT_LABEL } from '../components/stocktakeFacts';
import { stockShortfallRefusal } from '../components/StockShortfallRefusal';
import { STRUCK_ROW, VoidedTag, voidedFactsLine } from '../components/VoidedTag';

const THAI_DATE_TIME = new Intl.DateTimeFormat('th-TH', { dateStyle: 'long', timeStyle: 'short', timeZone: 'Asia/Bangkok' });

const LOAD_ERRORS: Record<number, string> = {
  403: `คุณไม่มีสิทธิ์เข้าถึงข้อมูล${STOCK_ADJUSTMENT_LABEL} (403 Forbidden)`,
  404: `ไม่พบ${STOCK_ADJUSTMENT_LABEL}ที่ระบุ (404 Not Found)`,
  400: `ไม่พบ${STOCK_ADJUSTMENT_LABEL}ที่ระบุ`,
};

const termStyle: React.CSSProperties = { fontWeight: 500, color: '#4b5563' };
const headStyle: React.CSSProperties = { textAlign: 'left', padding: '0.5rem 0.75rem', fontSize: '0.8125rem', color: '#4b5563', borderBottom: '1px solid #e5e7eb' };
const cellStyle: React.CSSProperties = { padding: '0.5rem 0.75rem', fontSize: '0.875rem', color: '#111827', verticalAlign: 'top' };
const actionStyle: React.CSSProperties = { padding: '0.5rem 1rem', borderRadius: '6px', border: 'none', fontSize: '0.875rem', fontWeight: 600, cursor: 'pointer', textDecoration: 'none' };

// An Adjustment Line as the void names it: its position, Stock Material, เพิ่ม or ลด and quantity.
const lineWords = (line: StockAdjustmentLine): string =>
  `${line.position + 1}. ${line.stock_material_name} ${ADJUSTMENT_DIRECTION_LABELS[line.direction]} ${line.quantity} ${line.unit.name}`;

const StockAdjustmentDetailContent: React.FC<{ id: string }> = ({ id }) => {
  const navigate = useNavigate();
  const location = useLocation();
  // Opened by "ยืนยันการปรับยอด", it says it was saved. The page drops the state from its history entry, so a reload
  // does not say it again (as #337 SQ5).
  const [saved] = useState(() => (location.state as { saved?: boolean } | null)?.saved === true);
  useEffect(() => {
    // Once, when the page opens with the state: what it read is already in `saved`. Opened without it, the page leaves
    // the history alone: a "back" taken before this ran would have this page's path written over the page before.
    if (saved) {
      navigate(location.pathname, { replace: true, state: null });
    }
  }, []);
  // Whether the void (ยกเลิกรายการ) is open, whether it voids the whole Stock Adjustment or the lines chosen, and the
  // reason typed in it (R9, as #336 R12).
  const [voiding, setVoiding] = useState(false);
  const [whole, setWhole] = useState(true);
  const [chosen, setChosen] = useState<string[]>([]);
  const [reason, setReason] = useState('');
  const adjustment = useQuery<StockAdjustmentPage, Error & { status?: number }>({
    queryKey: ['stock-adjustment', id],
    queryFn: ({ signal }) => readJson(`/stock-adjustments/${encodeURIComponent(id)}`, signal),
  });

  const isSignedOut = adjustment.error?.status === 401;
  useEffect(() => {
    if (isSignedOut) {
      navigate('/login', { replace: true });
    }
  }, [isSignedOut, navigate]);

  // A failed read hides what an earlier one showed: a lost grant fails closed.
  const detail = adjustment.isError ? undefined : adjustment.data;
  const isForbidden = adjustment.error?.status === 403 || adjustment.error?.status === 404 || adjustment.error?.status === 400;
  // Offered while it is not voided, to whoever may record a Stock Adjustment (R11).
  const mayVoid = detail?.can_void === true;
  // The void waits for the token: a request sent without it is refused as if the grant were gone (#135).
  const session = useCsrfToken(mayVoid);
  const csrfToken = session.data ?? null;
  // The void closes once the Stock Adjustment is voided or the grant goes.
  const voidOpen = mayVoid && voiding;
  const inEffect = (detail?.lines ?? []).filter(({ is_voided: voided }) => !voided);
  // The lines chosen that are still offered: one voided elsewhere leaves the list after a reload, and is not sent.
  const chosenInEffect = chosen.filter((lineId) => inEffect.some(({ id: offered }) => offered === lineId));

  return (
    <main style={{ minHeight: '100vh', backgroundColor: '#f3f4f6', padding: '1rem', fontFamily: 'system-ui, -apple-system, sans-serif', boxSizing: 'border-box' }}>
      <div style={{ maxWidth: '1000px', margin: '0 auto', backgroundColor: '#ffffff', borderRadius: '8px', boxShadow: '0 1px 3px 0 rgba(0, 0, 0, 0.1)', padding: '1.25rem', boxSizing: 'border-box' }}>
        <Link to="/stock-adjustments" id="back-stock-adjustment-list-link" style={{ color: '#4b5563', textDecoration: 'none', fontSize: '0.875rem', fontWeight: 500 }}>
          ← กลับสู่{STOCK_ADJUSTMENT_LABEL}
        </Link>

        {adjustment.isError && (
          <div role="alert" id="stock-adjustment-page-error" style={{ padding: '0.75rem 1rem', margin: '1rem 0', borderRadius: '6px', backgroundColor: '#fee2e2', color: '#991b1b', fontSize: '0.875rem' }}>
            {LOAD_ERRORS[Number(adjustment.error.status)] ?? `เกิดข้อผิดพลาดในการโหลดข้อมูล${STOCK_ADJUSTMENT_LABEL}`}{' '}
            {!isForbidden && (
              <button type="button" id="stock-adjustment-page-retry" onClick={() => adjustment.refetch()}>
                ลองใหม่
              </button>
            )}
          </div>
        )}

        {adjustment.isPending && (
          <div role="status" aria-busy="true" style={{ padding: '2rem', textAlign: 'center', color: '#6b7280', fontSize: '0.875rem' }}>
            กำลังโหลดข้อมูล{STOCK_ADJUSTMENT_LABEL}...
          </div>
        )}

        {detail && (
          <>
            <h1 style={{ fontSize: '1.5rem', fontWeight: 700, color: '#111827', margin: '1rem 0 1.5rem 0' }}>
              {STOCK_ADJUSTMENT_LABEL} {adjustmentNumberLine(detail.adjustment_number)}
              {detail.is_voided && <VoidedTag testId="stock-adjustment-voided" />}
            </h1>

            {saved && (
              <div role="status" id="stock-adjustment-saved" style={{ padding: '0.75rem 1rem', marginBottom: '1rem', borderRadius: '6px', backgroundColor: '#dcfce7', color: '#166534', fontSize: '0.875rem' }}>
                บันทึกการ{STOCK_ADJUSTMENT_LABEL}แล้ว
              </div>
            )}

            {mayVoid && !voiding && (
              <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', marginBottom: '1.5rem' }}>
                <button
                  type="button"
                  id="stock-adjustment-void-action"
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

            {/* R9: the void of the whole Stock Adjustment or of the lines chosen, with a reason. */}
            {voidOpen && csrfToken !== null && (
              <LoanSaveForm
                idPrefix="stock-adjustment-void"
                heading={VOID_LINE_LABEL}
                saveUrl={`/stock-adjustments/${encodeURIComponent(id)}/void`}
                csrfToken={csrfToken}
                requestError={() => {
                  if (!whole && chosenInEffect.length === 0) {
                    return 'กรุณาเลือกรายการที่จะยกเลิก';
                  }
                  return reason.trim() === '' ? 'กรุณากรอกเหตุผลที่ยกเลิก' : null;
                }}
                requestBody={() => ({ expected_version: detail.version, reason, ...(whole ? {} : { line_ids: chosenInEffect }) })}
                // The void of a เพิ่ม takes stock back: INSUFFICIENT_STOCK lists คงเหลือ and the shortfall. STALE and VOIDED
                // show their message.
                refusedList={(body) => stockShortfallRefusal(body, 'stock-adjustment-void-shortfalls')}
                forbiddenMessage={`คุณไม่มีสิทธิ์${STOCK_ADJUSTMENT_LABEL}`}
                refusedMessage={`ไม่สามารถ${VOID_LINE_LABEL}ได้`}
                staleMessage={`มีผู้แก้ไข${STOCK_ADJUSTMENT_LABEL}นี้ไปแล้ว กรุณาโหลดใหม่`}
                submitLabel={VOID_LINE_LABEL}
                onRefresh={async () => (await adjustment.refetch()).isSuccess}
                onSaved={async () => {
                  setVoiding(false);
                  await adjustment.refetch();
                }}
                onCancel={() => setVoiding(false)}
                onPermissionRevoked={() => void adjustment.refetch()}
              >
                {(isLocked) => (
                  <fieldset disabled={isLocked} style={{ border: 'none', padding: 0, margin: '0 0 1rem 0', minWidth: 0 }}>
                    <p data-testid="stock-adjustment-void-notice" style={{ fontSize: '0.875rem', color: '#4b5563', margin: '0 0 0.75rem 0' }}>
                      ระบบจะบันทึกกลับรายการของรายการที่ยกเลิก โดยไม่ลบรายการเดิม รายการที่ยกเลิกจะแสดงเป็น{VOIDED_LINE_LABEL}
                    </p>
                    <div role="radiogroup" aria-label="รายการที่จะยกเลิก" style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem', marginBottom: '0.75rem', fontSize: '0.875rem' }}>
                      <label>
                        <input type="radio" id="stock-adjustment-void-whole" name="stock-adjustment-void-scope" checked={whole} onChange={() => setWhole(true)} /> ยกเลิกทุกรายการ
                      </label>
                      <label>
                        <input type="radio" id="stock-adjustment-void-some" name="stock-adjustment-void-scope" checked={!whole} onChange={() => setWhole(false)} /> เลือกบางรายการ
                      </label>
                    </div>
                    {!whole && (
                      <ul id="stock-adjustment-void-lines" style={{ listStyle: 'none', padding: 0, margin: '0 0 0.75rem 0', fontSize: '0.875rem' }}>
                        {inEffect.map((line) => (
                          <li key={line.id}>
                            <label>
                              <input
                                type="checkbox"
                                data-testid={`stock-adjustment-void-line-${line.position}`}
                                checked={chosen.includes(line.id)}
                                onChange={(e) => setChosen((now) => (e.target.checked ? [...now, line.id] : now.filter((lineId) => lineId !== line.id)))}
                              />{' '}
                              {lineWords(line)}
                            </label>
                          </li>
                        ))}
                      </ul>
                    )}
                    <label htmlFor="stock-adjustment-void-reason" style={fieldLabelStyle}>
                      เหตุผลที่ยกเลิก
                    </label>
                    <textarea
                      id="stock-adjustment-void-reason"
                      value={reason}
                      maxLength={ADJUSTMENT_REASON_MAX_LENGTH}
                      rows={3}
                      onChange={(e) => setReason(e.target.value)}
                      style={fieldInputStyle}
                    />
                  </fieldset>
                )}
              </LoanSaveForm>
            )}

            <dl id="stock-adjustment-facts" style={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '0.5rem 1rem', margin: 0, fontSize: '0.875rem' }}>
              <dt style={termStyle}>{ADJUSTMENT_DATE_LABEL}</dt>
              <dd id="stock-adjustment-date-fact" style={{ margin: 0 }}>
                {thaiDate(detail.adjustment_date)}
              </dd>
              <dt style={termStyle}>{ADJUSTMENT_REASON_LABEL}</dt>
              <dd id="stock-adjustment-reason-fact" style={{ margin: 0, whiteSpace: 'pre-line' }}>
                {detail.reason}
              </dd>
              <dt style={termStyle}>{EVIDENCE_NOTE_LABEL}</dt>
              <dd id="stock-adjustment-evidence-note-fact" style={{ margin: 0, whiteSpace: 'pre-line' }}>
                {detail.evidence_note ?? '-'}
              </dd>
              <dt style={termStyle}>บันทึก</dt>
              <dd id="stock-adjustment-recorded" style={{ margin: 0 }}>
                บันทึกเมื่อ <time dateTime={detail.recorded_at}>{THAI_DATE_TIME.format(new Date(detail.recorded_at))}</time> โดย {detail.recorded_by_username}
              </dd>
            </dl>

            <div style={{ overflowX: 'auto', marginTop: '1.5rem' }}>
              <table id="stock-adjustment-lines" style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead>
                  <tr>
                    <th style={headStyle}>{STOCK_MATERIAL_LABEL}</th>
                    <th style={headStyle}>{`${INCREASE_LABEL}/${DECREASE_LABEL}`}</th>
                    <th style={headStyle}>จำนวน</th>
                    <th style={headStyle}>จำนวน ({BASE_UNIT_LABEL})</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.lines.map((line) => (
                    <React.Fragment key={line.id}>
                      {/* A voided line stays shown, struck through, as ยกเลิกแล้ว. */}
                      <tr data-testid={`stock-adjustment-line-${line.position}`} style={{ borderBottom: '1px solid #e5e7eb', ...(line.is_voided ? STRUCK_ROW : {}) }}>
                        <td style={cellStyle}>
                          {line.stock_material_name}
                          {!line.stock_material_is_active && ` (${INACTIVE_LABEL})`}
                          {line.is_voided && <VoidedTag testId={`stock-adjustment-line-${line.position}-voided`} />}
                          {/* F014-T6 (#398 R10): the count it was recorded from, not struck through as the line is once voided. */}
                          {line.cited_count && (
                            <span data-testid={`stock-adjustment-line-${line.position}-count`} style={{ display: 'inline-block', width: '100%', fontSize: '0.8125rem', color: '#4b5563', overflowWrap: 'anywhere' }}>
                              จาก{CURRENT_COUNT_LABEL}{' '}
                              <Link to={`/stocktake-rounds/${line.cited_count.stocktake_round.id}/items/${line.cited_count.stocktake_item_id}`} style={{ color: '#2563eb', textDecoration: 'underline' }}>
                                {line.cited_count.stocktake_round.name}
                              </Link>
                              {line.cited_count.state !== 'CURRENT' && <span style={{ display: 'block' }}>{CITED_COUNT_STATE_TEXTS[line.cited_count.state]}</span>}
                            </span>
                          )}
                        </td>
                        <td style={cellStyle}>{ADJUSTMENT_DIRECTION_LABELS[line.direction]}</td>
                        <td style={cellStyle}>
                          {line.quantity} {line.unit.name}
                        </td>
                        <td style={cellStyle}>
                          {line.base_quantity} {line.base_unit.name}
                        </td>
                      </tr>
                      {/* The reason, who voided it and when, from its VOIDED entry. */}
                      {line.voided !== null && (
                        <tr data-testid={`stock-adjustment-line-${line.position}-void-facts`}>
                          <td colSpan={4} style={{ ...cellStyle, fontSize: '0.8125rem', color: '#4b5563', paddingTop: 0 }}>
                            {voidedFactsLine(line.voided)}
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  ))}
                </tbody>
              </table>
            </div>

            <section aria-labelledby="stock-adjustment-history-heading" style={{ marginTop: '1.5rem' }}>
              <h2 id="stock-adjustment-history-heading" style={{ fontSize: '1.125rem', fontWeight: 600, color: '#111827', margin: '0 0 0.75rem 0' }}>
                ประวัติ
              </h2>
              <ol id="stock-adjustment-history" style={{ margin: 0, paddingLeft: '1.25rem', fontSize: '0.875rem', color: '#374151' }}>
                {detail.history.map((entry) => (
                  <li key={entry.version} data-testid={`stock-adjustment-history-${entry.version}`} style={{ marginBottom: '0.5rem' }}>
                    {STOCK_ADJUSTMENT_HISTORY_KIND_LABELS[entry.kind]} โดย {entry.recorded_by_username} เมื่อ {THAI_DATE_TIME.format(new Date(entry.recorded_at))}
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
 * F013-T8 (#340 R14): a Stock Adjustment's page, "ปรับยอดวัสดุ เลขที่ปรับยอด N", for a holder of material:view: its
 * วันที่ปรับยอด, reason, evidence note, who recorded it and when, each Adjustment Line, and its history; its void,
 * "ยกเลิกรายการ", of the whole Stock Adjustment or of some lines, for a holder of material:manage. F014-T6 (#398): a line
 * recorded from a count names its Stocktake Round, linked to the Stocktake Item.
 */
export const StockAdjustmentDetail: React.FC = () => {
  const { id = '' } = useParams<{ id: string }>();
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: true } } }));

  useEffect(() => () => queryClient.clear(), [queryClient]);

  return (
    <QueryClientProvider client={queryClient}>
      <StockAdjustmentDetailContent id={id} />
    </QueryClientProvider>
  );
};
