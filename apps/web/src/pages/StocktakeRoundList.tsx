import React, { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { keepPreviousData, QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { thaiDate } from '../components/assignmentFacts';
import { readJson, useCsrfToken } from '../components/materialQueries';
import {
  AWAITING_ADJUSTMENT_LABEL,
  COUNTED_LABEL,
  NOT_COUNTED_LABEL,
  OPEN_STOCKTAKE_ROUND_LABEL,
  STOCKTAKE_ITEM_LABEL,
  STOCKTAKE_ROUND_LABEL,
  STOCKTAKE_START_DATE_LABEL,
  WITH_DIFFERENCE_LABEL,
  WITH_MOVEMENT_TO_REVIEW_LABEL,
  type StocktakeRoundList as RoundList,
} from '../components/stocktakeFacts';
import { StocktakeRoundOpenForm } from '../components/StocktakeRoundOpenForm';
import { FISCAL_YEAR_LABEL, ROUND_STATE_LABELS } from '../components/verificationFacts';

const PAGE_SIZE = 25;

const LOAD_ERRORS: Record<number, string> = {
  403: `คุณไม่มีสิทธิ์เข้าถึง${STOCKTAKE_ROUND_LABEL} (403 Forbidden)`,
};

const pageButtonStyle: React.CSSProperties = { padding: '0.375rem 0.875rem', backgroundColor: '#f3f4f6', color: '#374151', border: '1px solid #d1d5db', borderRadius: '6px', fontSize: '0.875rem' };

const StocktakeRoundListContent: React.FC = () => {
  const navigate = useNavigate();
  // The page lives in the URL, so a reload or a link keeps it.
  const [params, setParams] = useSearchParams();
  const offset = Math.max(0, Number(params.get('offset')) || 0);
  const [isOpening, setIsOpening] = useState(false);

  const rounds = useQuery<RoundList, Error & { status?: number }>({
    queryKey: ['stocktake-rounds', offset],
    queryFn: ({ signal }) => readJson(`/stocktake-rounds?${new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset) })}`, signal),
    // A page change keeps the last page on screen until the next arrives (#241).
    // eslint-disable-next-line no-restricted-syntax -- the key holds only this list's page (#241, 7256881456)
    placeholderData: keepPreviousData,
  });

  const isSignedOut = rounds.error?.status === 401;
  useEffect(() => {
    if (isSignedOut) {
      navigate('/login', { replace: true });
    }
  }, [isSignedOut, navigate]);

  // A failed read hides what an earlier one showed: a lost grant fails closed.
  const list = rounds.isError ? undefined : rounds.data;
  const isForbidden = rounds.error?.status === 403;
  const mayOpen = list?.can_open === true;
  const csrfToken = useCsrfToken(mayOpen).data ?? null;
  const goTo = (next: number) => setParams(next > 0 ? new URLSearchParams({ offset: String(next) }) : new URLSearchParams());

  return (
    <main style={{ minHeight: '100vh', backgroundColor: '#f3f4f6', padding: '1rem', fontFamily: 'system-ui, -apple-system, sans-serif', boxSizing: 'border-box' }}>
      <div style={{ maxWidth: '1000px', margin: '0 auto', backgroundColor: '#ffffff', borderRadius: '8px', boxShadow: '0 1px 3px 0 rgba(0, 0, 0, 0.1)', padding: '1.25rem', boxSizing: 'border-box' }}>
        <Link to="/dashboard" id="back-dashboard-link" style={{ color: '#4b5563', textDecoration: 'none', fontSize: '0.875rem', fontWeight: 500 }}>
          ← กลับสู่แดชบอร์ด
        </Link>
        <h1 style={{ fontSize: '1.5rem', fontWeight: 700, color: '#111827', margin: '1rem 0 1.5rem 0' }}>{STOCKTAKE_ROUND_LABEL}</h1>

        {rounds.isError && !isSignedOut && (
          <div role="alert" id="stocktake-round-list-error" style={{ padding: '0.75rem 1rem', marginBottom: '1.5rem', borderRadius: '6px', backgroundColor: '#fee2e2', color: '#991b1b', fontSize: '0.875rem' }}>
            {LOAD_ERRORS[Number(rounds.error.status)] ?? `เกิดข้อผิดพลาดในการโหลด${STOCKTAKE_ROUND_LABEL}`}{' '}
            {!isForbidden && (
              <button type="button" id="stocktake-round-list-retry" onClick={() => rounds.refetch()}>
                ลองใหม่
              </button>
            )}
          </div>
        )}

        {(rounds.isPending || rounds.isPlaceholderData) && (
          <div role="status" aria-busy="true" style={{ padding: '2rem', textAlign: 'center', color: '#6b7280', fontSize: '0.875rem' }}>
            กำลังโหลด{STOCKTAKE_ROUND_LABEL}...
          </div>
        )}

        {mayOpen && csrfToken !== null && !isOpening && (
          // For a holder of stocktake:manage alone (#392 Q15).
          <button
            type="button"
            id="stocktake-open-action"
            onClick={() => setIsOpening(true)}
            style={{ padding: '0.5rem 1.25rem', marginBottom: '1.5rem', backgroundColor: '#2563eb', color: '#ffffff', border: 'none', borderRadius: '6px', fontSize: '0.875rem', fontWeight: 500, cursor: 'pointer' }}
          >
            {OPEN_STOCKTAKE_ROUND_LABEL}
          </button>
        )}
        {mayOpen && csrfToken !== null && isOpening && (
          <StocktakeRoundOpenForm
            currentFiscalYear={list.current_fiscal_year}
            csrfToken={csrfToken}
            onOpened={(roundId) => navigate(`/stocktake-rounds/${roundId}`)}
            onCancel={() => setIsOpening(false)}
            // The list read again tells a lost grant from an ended session, which it answers with the sign-in page.
            onPermissionRevoked={() => void rounds.refetch()}
          />
        )}

        {list && (
          <section aria-label={STOCKTAKE_ROUND_LABEL} id="stocktake-round-list-region">
            {list.items.length === 0 ? (
              <div
                id="stocktake-round-list-empty"
                style={{ padding: '3rem 1rem', textAlign: 'center', backgroundColor: '#f9fafb', borderRadius: '6px', border: '1px dashed #d1d5db', color: '#6b7280', fontSize: '0.9375rem' }}
              >
                ยังไม่มี{STOCKTAKE_ROUND_LABEL}
              </div>
            ) : (
              // Rows that wrap, not a table, so that a phone needs no sideways scroll (#392 Q19).
              <ul id="stocktake-round-list" style={{ listStyle: 'none', margin: 0, padding: 0, borderTop: '1px solid #e5e7eb' }}>
                {list.items.map((round) => (
                  <li key={round.id} data-testid={`stocktake-round-row-${round.id}`} style={{ padding: '0.75rem 0', borderBottom: '1px solid #e5e7eb', fontSize: '0.875rem', color: '#4b5563', overflowWrap: 'anywhere' }}>
                    <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: '0.25rem 1rem', marginBottom: '0.25rem' }}>
                      <Link to={`/stocktake-rounds/${round.id}`} style={{ color: '#2563eb', textDecoration: 'underline', fontSize: '0.9375rem', fontWeight: 500, minWidth: 0 }}>
                        {round.name}
                      </Link>
                      <span data-testid={`stocktake-round-state-${round.id}`} style={{ fontWeight: 600, color: '#111827' }}>
                        {ROUND_STATE_LABELS[round.state]}
                      </span>
                    </div>
                    {FISCAL_YEAR_LABEL} {round.fiscal_year} · {STOCKTAKE_START_DATE_LABEL} <time dateTime={round.start_date}>{thaiDate(round.start_date)}</time> · {STOCKTAKE_ITEM_LABEL}{' '}
                    {round.item_count} · {COUNTED_LABEL} {round.counted_count} · {NOT_COUNTED_LABEL} {round.not_counted_count} · {WITH_DIFFERENCE_LABEL} {round.difference_count} ·{' '}
                    {WITH_MOVEMENT_TO_REVIEW_LABEL} {round.movement_to_review_count} · {AWAITING_ADJUSTMENT_LABEL} {round.awaiting_adjustment_count}
                  </li>
                ))}
              </ul>
            )}
            {list.total_count > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.75rem', marginTop: '1rem', fontSize: '0.875rem', color: '#4b5563' }}>
                <span id="stocktake-round-list-count">
                  รายการที่ {list.offset + 1}–{list.offset + list.items.length} จาก {list.total_count}
                </span>
                <button type="button" id="stocktake-round-list-previous" disabled={offset === 0} onClick={() => goTo(Math.max(0, offset - PAGE_SIZE))} style={pageButtonStyle}>
                  ก่อนหน้า
                </button>
                <button type="button" id="stocktake-round-list-next" disabled={!list.has_more} onClick={() => goTo(offset + PAGE_SIZE)} style={pageButtonStyle}>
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
 * F014-T1 (#393, #392 Q18, Q19): "รอบตรวจนับวัสดุ", every Stocktake Round newest first with its state and how far its
 * count has come (F014-T2, #394), a page at a time, for a holder of material:view; a holder of
 * stocktake:manage is offered "เปิดรอบตรวจนับ" and lands on the Round it opens.
 */
export const StocktakeRoundList: React.FC = () => {
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: true } } }));

  useEffect(() => () => queryClient.clear(), [queryClient]);

  return (
    <QueryClientProvider client={queryClient}>
      <StocktakeRoundListContent />
    </QueryClientProvider>
  );
};
