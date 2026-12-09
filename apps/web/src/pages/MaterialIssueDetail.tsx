import React, { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { thaiDate } from '../components/assignmentFacts';
import { BASE_UNIT_LABEL, STOCK_MATERIAL_LABEL } from '../components/materialFacts';
import { readJson } from '../components/materialQueries';
import { OffPlanTag } from '../components/OffPlanTag';
import { ISSUE_DATE_LABEL, MATERIAL_ISSUE_LABEL, RECIPIENT_NAME_LABEL, issueNumberLine, type MaterialIssueDetail as IssueDetail } from '../components/materialIssueFacts';
import { MATERIAL_REQUEST_LABEL, REQUESTED_ITEM_LABEL, REQUESTER_LABEL, requestNumberLine } from '../components/materialRequestFacts';
import { RETURN_MATERIAL_LABEL } from '../components/materialReturnFacts';
import { REQUEST_UNIT_LABEL } from '../components/requestableMaterialFacts';

const THAI_DATE_TIME = new Intl.DateTimeFormat('th-TH', { dateStyle: 'long', timeStyle: 'short', timeZone: 'Asia/Bangkok' });

const LOAD_ERRORS: Record<number, string> = {
  403: `คุณไม่มีสิทธิ์เข้าถึงข้อมูล${MATERIAL_ISSUE_LABEL} (403 Forbidden)`,
  404: `ไม่พบ${MATERIAL_ISSUE_LABEL}ที่ระบุ (404 Not Found)`,
  400: `ไม่พบ${MATERIAL_ISSUE_LABEL}ที่ระบุ`,
};

const termStyle: React.CSSProperties = { fontWeight: 500, color: '#4b5563' };
const headStyle: React.CSSProperties = { textAlign: 'left', padding: '0.5rem 0.75rem', fontSize: '0.8125rem', color: '#4b5563', borderBottom: '1px solid #e5e7eb' };
const cellStyle: React.CSSProperties = { padding: '0.5rem 0.75rem', fontSize: '0.875rem', color: '#111827', verticalAlign: 'top' };

const MaterialIssueDetailContent: React.FC<{ id: string }> = ({ id }) => {
  const navigate = useNavigate();
  // F013-T2 (#334 R5): with whether the reader is offered "รับคืนวัสดุ".
  const issue = useQuery<IssueDetail & { can_return: boolean }, Error & { status?: number }>({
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
            </h1>

            <dl id="material-issue-facts" style={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '0.5rem 1rem', margin: 0, fontSize: '0.875rem' }}>
              <dt style={termStyle}>{ISSUE_DATE_LABEL}</dt>
              <dd id="material-issue-date" style={{ margin: 0 }}>
                {thaiDate(detail.issue_date)}
              </dd>
              <dt style={termStyle}>{MATERIAL_REQUEST_LABEL}</dt>
              <dd style={{ margin: 0 }}>
                {/* The Material Request page leads back to "คำขอเบิก" (#208 start decision 2). */}
                <Link id="material-issue-request-link" to={`/material-requests/${detail.material_request_id}?from=all`} style={{ color: '#2563eb', textDecoration: 'underline' }}>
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
                    <tr key={line.id} data-testid={`material-issue-line-${line.position}`} style={{ borderBottom: '1px solid #e5e7eb' }}>
                      <td style={cellStyle}>{line.requestable_material_name}</td>
                      <td style={cellStyle}>
                        {line.stock_material_name}
                        {/* F012-T3 (#307 R14): "จ่ายต่างจากแผน" on a line outside the plan of the Decision it keeps. */}
                        {line.is_off_plan && <OffPlanTag testId={`material-issue-line-off-plan-${line.position}`} />}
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
                  ))}
                </tbody>
              </table>
            </div>

            {/* F013-T2 (#334 R10): the return form of its Material Request, for a holder of material-issue:record; it
                leads back to that Material Request page, which leads back to "คำขอเบิก". */}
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
          </>
        )}
      </div>
    </main>
  );
};

/**
 * F012-T2 (#306 R9): a Material Issue's page, "การจ่ายวัสดุ เลขที่จ่าย N", for a holder of material-request:view: its Issue
 * Date, its Material Request with a link, the Requester, ผู้รับวัสดุ, the note, who recorded it and when, and each Issue
 * Line. A Material Issue is written once, so the page offers nothing to change or void (#304 Q10, Q19, Q24). F013-T2
 * (#334 R10): "รับคืนวัสดุ" for a holder of material-issue:record.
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
