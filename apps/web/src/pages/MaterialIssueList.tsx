import React, { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { keepPreviousData, QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { thaiDate } from '../components/assignmentFacts';
import { readJson } from '../components/materialQueries';
import { ISSUE_DATE_LABEL, ISSUE_NUMBER_LABEL, MATERIAL_ISSUE_LABEL, RECIPIENT_NAME_LABEL, type MaterialIssueList as IssueList } from '../components/materialIssueFacts';
import { REQUEST_NUMBER_LABEL, REQUESTER_LABEL } from '../components/materialRequestFacts';
import { VoidedTag } from '../components/VoidedTag';

const PAGE_SIZE = 25;

const LOAD_ERRORS: Record<number, string> = {
  403: `คุณไม่มีสิทธิ์เข้าถึง${MATERIAL_ISSUE_LABEL} (403 Forbidden)`,
};

const cellStyle: React.CSSProperties = { padding: '0.75rem 1rem', color: '#111827', verticalAlign: 'top' };
const headStyle: React.CSSProperties = { padding: '0.75rem 1rem', fontWeight: 600, color: '#374151', whiteSpace: 'nowrap' };
const linkStyle: React.CSSProperties = { color: '#2563eb', textDecoration: 'underline' };
const pageButtonStyle: React.CSSProperties = { padding: '0.375rem 0.875rem', backgroundColor: '#f3f4f6', color: '#374151', border: '1px solid #d1d5db', borderRadius: '6px', fontSize: '0.875rem' };

const MaterialIssueListContent: React.FC = () => {
  const navigate = useNavigate();
  // The page lives in the URL, so a reload or a link keeps it.
  const [params, setParams] = useSearchParams();
  const offset = Math.max(0, Number(params.get('offset')) || 0);

  const issues = useQuery<IssueList, Error & { status?: number }>({
    queryKey: ['material-issues', offset],
    queryFn: ({ signal }) => readJson(`/material-issues?${new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset) })}`, signal),
    // A page change keeps the last page on screen until the next arrives (#241).
    // eslint-disable-next-line no-restricted-syntax -- the key holds only this list's page (#241, 7256881456)
    placeholderData: keepPreviousData,
  });

  const isSignedOut = issues.error?.status === 401;
  useEffect(() => {
    if (isSignedOut) {
      navigate('/login', { replace: true });
    }
  }, [isSignedOut, navigate]);

  // A failed read hides what an earlier one showed: a lost grant fails closed.
  const list = issues.isError ? undefined : issues.data;
  const isForbidden = issues.error?.status === 403;
  const goTo = (next: number) => setParams(next > 0 ? new URLSearchParams({ offset: String(next) }) : new URLSearchParams());

  return (
    <main style={{ minHeight: '100vh', backgroundColor: '#f3f4f6', padding: '1rem', fontFamily: 'system-ui, -apple-system, sans-serif', boxSizing: 'border-box' }}>
      <div style={{ maxWidth: '1000px', margin: '0 auto', backgroundColor: '#ffffff', borderRadius: '8px', boxShadow: '0 1px 3px 0 rgba(0, 0, 0, 0.1)', padding: '1.25rem', boxSizing: 'border-box' }}>
        <Link to="/dashboard" id="back-dashboard-link" style={{ color: '#4b5563', textDecoration: 'none', fontSize: '0.875rem', fontWeight: 500 }}>
          ← กลับสู่แดชบอร์ด
        </Link>
        <h1 style={{ fontSize: '1.5rem', fontWeight: 700, color: '#111827', margin: '1rem 0 1.5rem 0' }}>{MATERIAL_ISSUE_LABEL}</h1>

        {issues.isError && (
          <div role="alert" id="material-issue-list-error" style={{ padding: '0.75rem 1rem', marginBottom: '1.5rem', borderRadius: '6px', backgroundColor: '#fee2e2', color: '#991b1b', fontSize: '0.875rem' }}>
            {LOAD_ERRORS[Number(issues.error.status)] ?? `เกิดข้อผิดพลาดในการโหลด${MATERIAL_ISSUE_LABEL}`}{' '}
            {!isForbidden && (
              <button type="button" id="material-issue-list-retry" onClick={() => issues.refetch()}>
                ลองใหม่
              </button>
            )}
          </div>
        )}

        {(issues.isPending || issues.isPlaceholderData) && (
          <div role="status" aria-busy="true" style={{ padding: '2rem', textAlign: 'center', color: '#6b7280', fontSize: '0.875rem' }}>
            กำลังโหลด{MATERIAL_ISSUE_LABEL}...
          </div>
        )}

        {list && (
          <section aria-label={MATERIAL_ISSUE_LABEL} id="material-issue-list-region">
            {list.items.length === 0 ? (
              <div
                id="material-issue-list-empty"
                style={{ padding: '3rem 1rem', textAlign: 'center', backgroundColor: '#f9fafb', borderRadius: '6px', border: '1px dashed #d1d5db', color: '#6b7280', fontSize: '0.9375rem' }}
              >
                ยังไม่มี{MATERIAL_ISSUE_LABEL}
              </div>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <table id="material-issue-list-table" style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left', fontSize: '0.875rem' }}>
                  <thead>
                    <tr style={{ backgroundColor: '#f9fafb', borderBottom: '2px solid #e5e7eb' }}>
                      <th style={headStyle}>{ISSUE_NUMBER_LABEL}</th>
                      <th style={headStyle}>{ISSUE_DATE_LABEL}</th>
                      <th style={headStyle}>{REQUEST_NUMBER_LABEL}</th>
                      <th style={headStyle}>{REQUESTER_LABEL}</th>
                      <th style={headStyle}>{RECIPIENT_NAME_LABEL}</th>
                      <th style={headStyle}>จำนวนรายการ</th>
                      <th style={headStyle}>บันทึกโดย</th>
                    </tr>
                  </thead>
                  <tbody>
                    {list.items.map((issue) => (
                      <tr key={issue.id} data-testid={`material-issue-row-${issue.id}`} style={{ borderBottom: '1px solid #e5e7eb' }}>
                        <td style={{ ...cellStyle, fontWeight: 500 }}>
                          <Link to={`/material-issues/${issue.id}`} style={linkStyle}>
                            {issue.issue_number}
                          </Link>
                          {/* F013-T6 (#338 R11): voided as a whole. */}
                          {issue.is_voided && <VoidedTag testId={`material-issue-row-voided-${issue.id}`} />}
                        </td>
                        <td style={cellStyle}>{thaiDate(issue.issue_date)}</td>
                        <td style={cellStyle}>
                          {/* The Material Request page leads back to "คำขอเบิก" (#208 start decision 2). */}
                          <Link to={`/material-requests/${issue.material_request_id}?from=all`} style={linkStyle}>
                            {issue.request_number}
                          </Link>
                        </td>
                        <td style={cellStyle}>{issue.requested_by_username}</td>
                        <td style={cellStyle}>{issue.recipient_name ?? '-'}</td>
                        <td style={cellStyle}>{issue.line_count}</td>
                        <td style={cellStyle}>{issue.recorded_by_username}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {list.total_count > 0 && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', marginTop: '1rem', fontSize: '0.875rem', color: '#4b5563' }}>
                <span id="material-issue-list-count">
                  รายการที่ {list.offset + 1}–{list.offset + list.items.length} จาก {list.total_count}
                </span>
                <button type="button" id="material-issue-list-previous" disabled={offset === 0} onClick={() => goTo(Math.max(0, offset - PAGE_SIZE))} style={pageButtonStyle}>
                  ก่อนหน้า
                </button>
                <button type="button" id="material-issue-list-next" disabled={!list.has_more} onClick={() => goTo(offset + PAGE_SIZE)} style={pageButtonStyle}>
                  ถัดไป
                </button>
              </div>
            )}
          </section>
        )}
      </div>
    </main>
  );
};

/**
 * F012-T2 (#306 R8): "การจ่ายวัสดุ", every Material Issue newest first with its Issue Number, Issue Date, Material Request,
 * Requester, ผู้รับวัสดุ, number of lines and who recorded it, a page at a time, for a holder of material-request:view;
 * nothing to record here (#304 Q19, Q24).
 */
export const MaterialIssueList: React.FC = () => {
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: true } } }));

  useEffect(() => () => queryClient.clear(), [queryClient]);

  return (
    <QueryClientProvider client={queryClient}>
      <MaterialIssueListContent />
    </QueryClientProvider>
  );
};
