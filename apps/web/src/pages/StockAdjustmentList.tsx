import React, { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { keepPreviousData, QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { thaiDate } from '../components/assignmentFacts';
import { readJson } from '../components/materialQueries';
import {
  ADD_STOCK_ADJUSTMENT_LABEL,
  ADJUSTMENT_DATE_LABEL,
  ADJUSTMENT_NUMBER_LABEL,
  ADJUSTMENT_REASON_LABEL,
  STOCK_ADJUSTMENT_LABEL,
  type StockAdjustmentList as AdjustmentList,
} from '../components/stockAdjustmentFacts';
import { VoidedTag } from '../components/VoidedTag';

const PAGE_SIZE = 25;

const LOAD_ERRORS: Record<number, string> = {
  403: `คุณไม่มีสิทธิ์เข้าถึง${STOCK_ADJUSTMENT_LABEL} (403 Forbidden)`,
};

const cellStyle: React.CSSProperties = { padding: '0.75rem 1rem', color: '#111827', verticalAlign: 'top' };
const headStyle: React.CSSProperties = { padding: '0.75rem 1rem', fontWeight: 600, color: '#374151', whiteSpace: 'nowrap' };
const linkStyle: React.CSSProperties = { color: '#2563eb', textDecoration: 'underline' };
const pageButtonStyle: React.CSSProperties = { padding: '0.375rem 0.875rem', backgroundColor: '#f3f4f6', color: '#374151', border: '1px solid #d1d5db', borderRadius: '6px', fontSize: '0.875rem' };

const StockAdjustmentListContent: React.FC = () => {
  const navigate = useNavigate();
  // The page lives in the URL, so a reload or a link keeps it.
  const [params, setParams] = useSearchParams();
  const offset = Math.max(0, Number(params.get('offset')) || 0);

  const adjustments = useQuery<AdjustmentList, Error & { status?: number }>({
    queryKey: ['stock-adjustments', offset],
    queryFn: ({ signal }) => readJson(`/stock-adjustments?${new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset) })}`, signal),
    // A page change keeps the last page on screen until the next arrives (#241).
    // eslint-disable-next-line no-restricted-syntax -- the key holds only this list's page (#241, 7256881456)
    placeholderData: keepPreviousData,
  });

  const isSignedOut = adjustments.error?.status === 401;
  useEffect(() => {
    if (isSignedOut) {
      navigate('/login', { replace: true });
    }
  }, [isSignedOut, navigate]);

  // A failed read hides what an earlier one showed: a lost grant fails closed.
  const list = adjustments.isError ? undefined : adjustments.data;
  const isForbidden = adjustments.error?.status === 403;
  const goTo = (next: number) => setParams(next > 0 ? new URLSearchParams({ offset: String(next) }) : new URLSearchParams());

  return (
    <main style={{ minHeight: '100vh', backgroundColor: '#f3f4f6', padding: '1rem', fontFamily: 'system-ui, -apple-system, sans-serif', boxSizing: 'border-box' }}>
      <div style={{ maxWidth: '1000px', margin: '0 auto', backgroundColor: '#ffffff', borderRadius: '8px', boxShadow: '0 1px 3px 0 rgba(0, 0, 0, 0.1)', padding: '1.25rem', boxSizing: 'border-box' }}>
        <Link to="/dashboard" id="back-dashboard-link" style={{ color: '#4b5563', textDecoration: 'none', fontSize: '0.875rem', fontWeight: 500 }}>
          ← กลับสู่แดชบอร์ด
        </Link>
        <h1 style={{ fontSize: '1.5rem', fontWeight: 700, color: '#111827', margin: '1rem 0 1.5rem 0' }}>{STOCK_ADJUSTMENT_LABEL}</h1>

        {adjustments.isError && (
          <div role="alert" id="stock-adjustment-list-error" style={{ padding: '0.75rem 1rem', marginBottom: '1.5rem', borderRadius: '6px', backgroundColor: '#fee2e2', color: '#991b1b', fontSize: '0.875rem' }}>
            {LOAD_ERRORS[Number(adjustments.error.status)] ?? `เกิดข้อผิดพลาดในการโหลด${STOCK_ADJUSTMENT_LABEL}`}{' '}
            {!isForbidden && (
              <button type="button" id="stock-adjustment-list-retry" onClick={() => adjustments.refetch()}>
                ลองใหม่
              </button>
            )}
          </div>
        )}

        {(adjustments.isPending || adjustments.isPlaceholderData) && (
          <div role="status" aria-busy="true" style={{ padding: '2rem', textAlign: 'center', color: '#6b7280', fontSize: '0.875rem' }}>
            กำลังโหลด{STOCK_ADJUSTMENT_LABEL}...
          </div>
        )}

        {list?.can_record && (
          // For a holder of material:manage alone (#340 R14).
          <Link
            to="/stock-adjustments/new"
            id="stock-adjustment-add-action"
            style={{ display: 'inline-block', padding: '0.5rem 1.25rem', marginBottom: '1.5rem', backgroundColor: '#2563eb', color: '#ffffff', borderRadius: '6px', fontSize: '0.875rem', fontWeight: 500, textDecoration: 'none' }}
          >
            {ADD_STOCK_ADJUSTMENT_LABEL}
          </Link>
        )}

        {list && (
          <section aria-label={STOCK_ADJUSTMENT_LABEL} id="stock-adjustment-list-region">
            {list.items.length === 0 ? (
              <div
                id="stock-adjustment-list-empty"
                style={{ padding: '3rem 1rem', textAlign: 'center', backgroundColor: '#f9fafb', borderRadius: '6px', border: '1px dashed #d1d5db', color: '#6b7280', fontSize: '0.9375rem' }}
              >
                ยังไม่มีการ{STOCK_ADJUSTMENT_LABEL}
              </div>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <table id="stock-adjustment-list-table" style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left', fontSize: '0.875rem' }}>
                  <thead>
                    <tr style={{ backgroundColor: '#f9fafb', borderBottom: '2px solid #e5e7eb' }}>
                      <th style={headStyle}>{ADJUSTMENT_NUMBER_LABEL}</th>
                      <th style={headStyle}>{ADJUSTMENT_DATE_LABEL}</th>
                      <th style={headStyle}>{ADJUSTMENT_REASON_LABEL}</th>
                      <th style={headStyle}>จำนวนรายการ</th>
                      <th style={headStyle}>บันทึกโดย</th>
                    </tr>
                  </thead>
                  <tbody>
                    {list.items.map((adjustment) => (
                      <tr key={adjustment.id} data-testid={`stock-adjustment-row-${adjustment.id}`} style={{ borderBottom: '1px solid #e5e7eb' }}>
                        <td style={{ ...cellStyle, fontWeight: 500 }}>
                          <Link to={`/stock-adjustments/${adjustment.id}`} style={linkStyle}>
                            {adjustment.adjustment_number}
                          </Link>
                          {/* A Stock Adjustment voided as a whole. */}
                          {adjustment.is_voided && <VoidedTag testId={`stock-adjustment-row-voided-${adjustment.id}`} />}
                        </td>
                        <td style={cellStyle}>{thaiDate(adjustment.adjustment_date)}</td>
                        <td style={{ ...cellStyle, whiteSpace: 'pre-line' }}>{adjustment.reason}</td>
                        <td style={cellStyle}>{adjustment.line_count}</td>
                        <td style={cellStyle}>{adjustment.recorded_by_username}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {list.total_count > 0 && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', marginTop: '1rem', fontSize: '0.875rem', color: '#4b5563' }}>
                <span id="stock-adjustment-list-count">
                  รายการที่ {list.offset + 1}–{list.offset + list.items.length} จาก {list.total_count}
                </span>
                <button type="button" id="stock-adjustment-list-previous" disabled={offset === 0} onClick={() => goTo(Math.max(0, offset - PAGE_SIZE))} style={pageButtonStyle}>
                  ก่อนหน้า
                </button>
                <button type="button" id="stock-adjustment-list-next" disabled={!list.has_more} onClick={() => goTo(offset + PAGE_SIZE)} style={pageButtonStyle}>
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
 * F013-T8 (#340 R14): "ปรับยอดวัสดุ", every Stock Adjustment newest first with its Adjustment Number, วันที่ปรับยอด,
 * reason, number of lines and who recorded it, a page at a time, for a holder of material:view (#332 Q17, Q19); a
 * holder of material:manage is offered "เพิ่มรายการปรับยอดวัสดุ".
 */
export const StockAdjustmentList: React.FC = () => {
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: true } } }));

  useEffect(() => () => queryClient.clear(), [queryClient]);

  return (
    <QueryClientProvider client={queryClient}>
      <StockAdjustmentListContent />
    </QueryClientProvider>
  );
};
