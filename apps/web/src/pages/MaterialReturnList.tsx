import React, { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { keepPreviousData, QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { thaiDate } from '../components/assignmentFacts';
import { readJson } from '../components/materialQueries';
import { VoidedTag } from '../components/VoidedTag';
import { REQUEST_NUMBER_LABEL, REQUESTER_LABEL } from '../components/materialRequestFacts';
import {
  NO_MATERIAL_REQUEST_LABEL,
  RETURN_DATE_LABEL,
  RETURN_MATERIAL_LABEL,
  RETURN_NUMBER_LABEL,
  RETURN_SOURCE_LABEL,
  RETURN_WITHOUT_REQUEST_LABEL,
  RETURNED_BY_NAME_LABEL,
  type MaterialReturnList as ReturnList,
} from '../components/materialReturnFacts';

const PAGE_SIZE = 25;

const LOAD_ERRORS: Record<number, string> = {
  403: `คุณไม่มีสิทธิ์เข้าถึง${RETURN_MATERIAL_LABEL} (403 Forbidden)`,
};

const cellStyle: React.CSSProperties = { padding: '0.75rem 1rem', color: '#111827', verticalAlign: 'top' };
const headStyle: React.CSSProperties = { padding: '0.75rem 1rem', fontWeight: 600, color: '#374151', whiteSpace: 'nowrap' };
const linkStyle: React.CSSProperties = { color: '#2563eb', textDecoration: 'underline' };
const pageButtonStyle: React.CSSProperties = { padding: '0.375rem 0.875rem', backgroundColor: '#f3f4f6', color: '#374151', border: '1px solid #d1d5db', borderRadius: '6px', fontSize: '0.875rem' };

const MaterialReturnListContent: React.FC = () => {
  const navigate = useNavigate();
  // The page lives in the URL, so a reload or a link keeps it.
  const [params, setParams] = useSearchParams();
  const offset = Math.max(0, Number(params.get('offset')) || 0);

  const returns = useQuery<ReturnList, Error & { status?: number }>({
    queryKey: ['material-returns', offset],
    queryFn: ({ signal }) => readJson(`/material-returns?${new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset) })}`, signal),
    // A page change keeps the last page on screen until the next arrives (#241).
    // eslint-disable-next-line no-restricted-syntax -- the key holds only this list's page (#241, 7256881456)
    placeholderData: keepPreviousData,
  });

  const isSignedOut = returns.error?.status === 401;
  useEffect(() => {
    if (isSignedOut) {
      navigate('/login', { replace: true });
    }
  }, [isSignedOut, navigate]);

  // A failed read hides what an earlier one showed: a lost grant fails closed.
  const list = returns.isError ? undefined : returns.data;
  const isForbidden = returns.error?.status === 403;
  const goTo = (next: number) => setParams(next > 0 ? new URLSearchParams({ offset: String(next) }) : new URLSearchParams());

  return (
    <main style={{ minHeight: '100vh', backgroundColor: '#f3f4f6', padding: '1rem', fontFamily: 'system-ui, -apple-system, sans-serif', boxSizing: 'border-box' }}>
      <div style={{ maxWidth: '1000px', margin: '0 auto', backgroundColor: '#ffffff', borderRadius: '8px', boxShadow: '0 1px 3px 0 rgba(0, 0, 0, 0.1)', padding: '1.25rem', boxSizing: 'border-box' }}>
        <Link to="/dashboard" id="back-dashboard-link" style={{ color: '#4b5563', textDecoration: 'none', fontSize: '0.875rem', fontWeight: 500 }}>
          ← กลับสู่แดชบอร์ด
        </Link>
        <h1 style={{ fontSize: '1.5rem', fontWeight: 700, color: '#111827', margin: '1rem 0 1.5rem 0' }}>{RETURN_MATERIAL_LABEL}</h1>

        {returns.isError && (
          <div role="alert" id="material-return-list-error" style={{ padding: '0.75rem 1rem', marginBottom: '1.5rem', borderRadius: '6px', backgroundColor: '#fee2e2', color: '#991b1b', fontSize: '0.875rem' }}>
            {LOAD_ERRORS[Number(returns.error.status)] ?? `เกิดข้อผิดพลาดในการโหลด${RETURN_MATERIAL_LABEL}`}{' '}
            {!isForbidden && (
              <button type="button" id="material-return-list-retry" onClick={() => returns.refetch()}>
                ลองใหม่
              </button>
            )}
          </div>
        )}

        {(returns.isPending || returns.isPlaceholderData) && (
          <div role="status" aria-busy="true" style={{ padding: '2rem', textAlign: 'center', color: '#6b7280', fontSize: '0.875rem' }}>
            กำลังโหลด{RETURN_MATERIAL_LABEL}...
          </div>
        )}

        {list?.can_record && (
          // F013-T3 (#335 R12): for a holder of material-issue:record alone.
          <Link
            to="/material-returns/new"
            id="material-return-without-request-action"
            style={{ display: 'inline-block', padding: '0.5rem 1.25rem', marginBottom: '1.5rem', backgroundColor: '#2563eb', color: '#ffffff', borderRadius: '6px', fontSize: '0.875rem', fontWeight: 500, textDecoration: 'none' }}
          >
            {RETURN_WITHOUT_REQUEST_LABEL}
          </Link>
        )}

        {list && (
          <section aria-label={RETURN_MATERIAL_LABEL} id="material-return-list-region">
            {list.items.length === 0 ? (
              <div
                id="material-return-list-empty"
                style={{ padding: '3rem 1rem', textAlign: 'center', backgroundColor: '#f9fafb', borderRadius: '6px', border: '1px dashed #d1d5db', color: '#6b7280', fontSize: '0.9375rem' }}
              >
                ยังไม่มีการ{RETURN_MATERIAL_LABEL}
              </div>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <table id="material-return-list-table" style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left', fontSize: '0.875rem' }}>
                  <thead>
                    <tr style={{ backgroundColor: '#f9fafb', borderBottom: '2px solid #e5e7eb' }}>
                      <th style={headStyle}>{RETURN_NUMBER_LABEL}</th>
                      <th style={headStyle}>{RETURN_DATE_LABEL}</th>
                      <th style={headStyle}>{REQUEST_NUMBER_LABEL}</th>
                      <th style={headStyle}>{REQUESTER_LABEL}</th>
                      <th style={headStyle}>{RETURNED_BY_NAME_LABEL}</th>
                      <th style={headStyle}>จำนวนรายการ</th>
                      <th style={headStyle}>บันทึกโดย</th>
                    </tr>
                  </thead>
                  <tbody>
                    {list.items.map((materialReturn) => (
                      <tr key={materialReturn.id} data-testid={`material-return-row-${materialReturn.id}`} style={{ borderBottom: '1px solid #e5e7eb' }}>
                        <td style={{ ...cellStyle, fontWeight: 500 }}>
                          <Link to={`/material-returns/${materialReturn.id}`} style={linkStyle}>
                            {materialReturn.return_number}
                          </Link>
                          {/* F013-T4 (#336 R12): a Material Return voided as a whole. */}
                          {materialReturn.is_voided && <VoidedTag testId={`material-return-row-voided-${materialReturn.id}`} />}
                        </td>
                        <td style={cellStyle}>{thaiDate(materialReturn.return_date)}</td>
                        <td style={cellStyle}>
                          {materialReturn.material_request_id === null ? (
                            // F013-T3 (#335 R12): one without a Material Request, with its ที่มา under it.
                            <>
                              {NO_MATERIAL_REQUEST_LABEL}
                              <div style={{ fontSize: '0.8125rem', color: '#4b5563' }}>
                                {RETURN_SOURCE_LABEL}: {materialReturn.source_note}
                              </div>
                            </>
                          ) : (
                            // The Material Request page leads back to "คำขอเบิก" (#208 start decision 2).
                            <Link to={`/material-requests/${materialReturn.material_request_id}?from=all`} style={linkStyle}>
                              {materialReturn.request_number}
                            </Link>
                          )}
                        </td>
                        <td style={cellStyle}>{materialReturn.requested_by_username ?? '-'}</td>
                        <td style={cellStyle}>{materialReturn.returned_by_name ?? '-'}</td>
                        <td style={cellStyle}>{materialReturn.line_count}</td>
                        <td style={cellStyle}>{materialReturn.recorded_by_username}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {list.total_count > 0 && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', marginTop: '1rem', fontSize: '0.875rem', color: '#4b5563' }}>
                <span id="material-return-list-count">
                  รายการที่ {list.offset + 1}–{list.offset + list.items.length} จาก {list.total_count}
                </span>
                <button type="button" id="material-return-list-previous" disabled={offset === 0} onClick={() => goTo(Math.max(0, offset - PAGE_SIZE))} style={pageButtonStyle}>
                  ก่อนหน้า
                </button>
                <button type="button" id="material-return-list-next" disabled={!list.has_more} onClick={() => goTo(offset + PAGE_SIZE)} style={pageButtonStyle}>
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
 * F013-T2 (#334 R7): "รับคืนวัสดุ", every Material Return newest first with its Return Number, Material Return Date,
 * Material Request, Requester, ผู้นำมาคืน, number of lines and who recorded it, a page at a time, for a holder of
 * material-request:view (#332 Q19). F013-T3 (#335 R12): one without a Material Request shows ไม่มีคำขอ with its ที่มา,
 * and a holder of material-issue:record is offered "รับคืนวัสดุที่ไม่มีคำขอ".
 */
export const MaterialReturnList: React.FC = () => {
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: true } } }));

  useEffect(() => () => queryClient.clear(), [queryClient]);

  return (
    <QueryClientProvider client={queryClient}>
      <MaterialReturnListContent />
    </QueryClientProvider>
  );
};
