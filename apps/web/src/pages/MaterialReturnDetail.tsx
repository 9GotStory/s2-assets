import React, { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { thaiDate } from '../components/assignmentFacts';
import { BASE_UNIT_LABEL, STOCK_MATERIAL_LABEL } from '../components/materialFacts';
import { ISSUE_NUMBER_LABEL, issueNumberLine } from '../components/materialIssueFacts';
import { readJson } from '../components/materialQueries';
import { MATERIAL_REQUEST_LABEL, REQUESTER_LABEL, requestNumberLine } from '../components/materialRequestFacts';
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

const MaterialReturnDetailContent: React.FC<{ id: string }> = ({ id }) => {
  const navigate = useNavigate();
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
            </h1>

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
                    <tr key={line.id} data-testid={`material-return-line-${line.position}`} style={{ borderBottom: '1px solid #e5e7eb' }}>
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
                      <td style={cellStyle}>{line.stock_material_name}</td>
                      <td style={cellStyle}>{line.is_usable ? USABLE_LABEL : UNUSABLE_LABEL}</td>
                      <td style={cellStyle}>
                        {line.quantity} {line.unit.name}
                      </td>
                      <td style={cellStyle}>{line.request_unit === null ? '-' : `${line.request_unit_quantity} ${line.request_unit.name}`}</td>
                      <td style={cellStyle}>
                        {line.base_quantity} {line.base_unit.name}
                      </td>
                    </tr>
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
 * each Return Line with its Material Issue linked, and its history. Nothing to change on it until T4 brings its void
 * and T5 its Replacement (#332 Q19).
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
