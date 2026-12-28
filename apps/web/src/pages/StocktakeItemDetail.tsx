import React, { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router';
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query';
import { thaiDateTime } from '../components/assignmentFacts';
import { INACTIVE_LABEL, MATERIAL_CATEGORY_LABEL, STOCK_MATERIAL_LABEL } from '../components/materialFacts';
import { readJson, useCsrfToken } from '../components/materialQueries';
import { StocktakeCountForm } from '../components/StocktakeCountForm';
import {
  COUNT_DIFFERENCE_LABEL,
  COUNTED_AT_LABEL,
  countDifferenceLine,
  CURRENT_COUNT_LABEL,
  enteredMoment,
  EXPECTED_QUANTITY_LABEL,
  itemFilterQuery,
  itemIdentityLine,
  NOT_COUNTED_LABEL,
  PHYSICAL_QUANTITY_LABEL,
  physicalQuantityLine,
  roundCategoryName,
  SNAPSHOT_QUANTITY_LABEL,
  snapshotQuantityLine,
  STOCKTAKE_ITEM_LABEL,
  STOCKTAKE_ROUND_LABEL,
  type StocktakeCount,
  type StocktakeItemDetail as ItemDetail,
} from '../components/stocktakeFacts';
import { ROUND_STATE_LABELS } from '../components/verificationFacts';

type ReadError = Error & { status?: number };

// The Item just counted, as the page of the next one is told of it.
interface JustCounted {
  id: string;
  name: string;
  count: StocktakeCount;
}

const LOAD_ERRORS: Record<number, string> = {
  400: `ไม่พบ${STOCKTAKE_ITEM_LABEL}`,
  403: `คุณไม่มีสิทธิ์เข้าถึง${STOCKTAKE_ITEM_LABEL} (403 Forbidden)`,
  404: `ไม่พบ${STOCKTAKE_ITEM_LABEL}`,
};

const linkStyle: React.CSSProperties = { color: '#2563eb', textDecoration: 'underline' };
const factsStyle: React.CSSProperties = { display: 'grid', gridTemplateColumns: 'fit-content(45%) minmax(0, 1fr)', gap: '0.5rem 1rem', margin: 0, fontSize: '0.9375rem' };
const termStyle: React.CSSProperties = { fontWeight: 500, color: '#4b5563' };
const valueStyle: React.CSSProperties = { margin: 0, color: '#111827', minWidth: 0, overflowWrap: 'anywhere' };
const alertStyle: React.CSSProperties = { padding: '0.75rem 1rem', margin: '1rem 0', borderRadius: '6px', backgroundColor: '#fee2e2', color: '#991b1b', fontSize: '0.875rem' };
const noticeStyle: React.CSSProperties = { padding: '0.75rem 1rem', margin: '1rem 0 0 0', borderRadius: '6px', backgroundColor: '#ecfdf5', color: '#065f46', fontSize: '0.875rem', overflowWrap: 'anywhere' };

const CountFacts: React.FC<{ count: StocktakeCount }> = ({ count }) => (
  <dl id="stocktake-current-count" style={factsStyle}>
    <dt style={termStyle}>{PHYSICAL_QUANTITY_LABEL}:</dt>
    <dd id="stocktake-physical-quantity" style={{ ...valueStyle, fontWeight: 600 }}>
      {physicalQuantityLine(count)}
    </dd>
    <dt style={termStyle}>{EXPECTED_QUANTITY_LABEL}:</dt>
    <dd id="stocktake-expected-quantity" style={valueStyle}>
      {count.expected_quantity} {count.base_unit.name}
    </dd>
    <dt style={termStyle}>{COUNT_DIFFERENCE_LABEL}:</dt>
    <dd id="stocktake-count-result" style={{ ...valueStyle, fontWeight: 600 }}>
      {countDifferenceLine(count.count_difference, count.base_unit.name)}
    </dd>
    <dt style={termStyle}>{COUNTED_AT_LABEL}:</dt>
    <dd id="stocktake-counted-at" style={valueStyle}>
      <time dateTime={count.counted_at}>{thaiDateTime(count.counted_at)}</time>
    </dd>
    <dt style={termStyle}>หมายเหตุ:</dt>
    <dd id="stocktake-note" style={{ ...valueStyle, whiteSpace: 'pre-line' }}>
      {count.note ?? <span style={{ color: '#6b7280' }}>ไม่ระบุ</span>}
    </dd>
    <dt style={termStyle}>บันทึกโดย:</dt>
    <dd id="stocktake-recorded-by" style={valueStyle}>
      {count.recorded_by_username} เมื่อ <time dateTime={count.recorded_at}>{thaiDateTime(count.recorded_at)}</time>
    </dd>
  </dl>
);

const StocktakeItemDetailContent: React.FC<{ roundId: string; itemId: string }> = ({ roundId, itemId }) => {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const justCounted = (useLocation().state as { justCounted?: JustCounted } | null)?.justCounted;
  // The Round page's filters and the Counted At carried on from the last count live in the URL, so a reload keeps them
  // (#394 R11, D1).
  const [params] = useSearchParams();
  const carriedCountedAt = params.get('counted_at');
  const filters = itemFilterQuery((name) => params.get(name));
  // The result filter does not narrow what is next: an Item Not Counted has no result (#394 R10).
  const nextFilters = new URLSearchParams(filters);
  nextFilters.delete('count_result');
  // The count this page saved, with the Counted At it was given, once it has.
  const [saved, setSaved] = useState<{ justCounted: JustCounted; countedAt: string | null } | null>(null);

  const itemUrl = `/stocktake-rounds/${encodeURIComponent(roundId)}/items/${encodeURIComponent(itemId)}`;
  const itemKey = ['stocktake-item', roundId, itemId];
  const item = useQuery<ItemDetail, ReadError>({ queryKey: itemKey, queryFn: ({ signal }) => readJson(itemUrl, signal) });
  const next = useQuery<{ next_item: { id: string; name: string } | null }, ReadError>({
    queryKey: ['stocktake-next-item', roundId, itemId, nextFilters.toString()],
    queryFn: ({ signal }) => readJson(`${itemUrl}/next-not-counted?${nextFilters}`, signal),
    enabled: saved !== null,
    refetchOnWindowFocus: false,
  });

  const isSignedOut = item.error?.status === 401 || next.error?.status === 401;
  useEffect(() => {
    if (isSignedOut) {
      navigate('/login', { replace: true });
    }
  }, [isSignedOut, navigate]);

  // A read refused hides what an earlier one showed: a lost grant fails closed, and a session that ended goes to the
  // sign-in above. One that fails for another reason, as on a weak signal, leaves the page with what is typed in its form
  // (#394 D2, 8156195558).
  const loadError = LOAD_ERRORS[Number(item.error?.status)];
  const facts = loadError ? undefined : item.data;
  const nextItem = next.data?.next_item;
  const roundPath = `/stocktake-rounds/${roundId}?${filters}`;
  const pathOf = (id: string, countedAt: string | null) => {
    const query = new URLSearchParams(filters);
    if (countedAt !== null) {
      query.set('counted_at', countedAt);
    }
    return `/stocktake-rounds/${roundId}/items/${id}?${query}`;
  };

  // Once, when the next Item is known: its page takes this one's place. The page of an Item counted earlier stays, though
  // what was next to it is still in the cache.
  useEffect(() => {
    if (saved && nextItem) {
      navigate(pathOf(nextItem.id, saved.countedAt), { state: { justCounted: saved.justCounted } });
    }
  }, [nextItem]);

  const mayCount = facts?.can_record === true && facts.round.state === 'OPEN' && facts.current_count === null;
  const csrfToken = useCsrfToken(mayCount).data ?? null;

  return (
    <main style={{ minHeight: '100vh', backgroundColor: '#f3f4f6', padding: '1rem', fontFamily: 'system-ui, -apple-system, sans-serif', boxSizing: 'border-box' }}>
      <div style={{ maxWidth: '1000px', margin: '0 auto', backgroundColor: '#ffffff', borderRadius: '8px', boxShadow: '0 1px 3px 0 rgba(0, 0, 0, 0.1)', padding: '1.25rem', boxSizing: 'border-box' }}>
        <Link to={roundPath} id="back-stocktake-round-link" style={{ color: '#4b5563', textDecoration: 'none', fontSize: '0.875rem', fontWeight: 500 }}>
          ← กลับไปยัง{STOCKTAKE_ITEM_LABEL}
        </Link>

        {justCounted && (
          <div role="status" id="stocktake-just-counted" style={noticeStyle}>
            บันทึกแล้ว:{' '}
            <Link to={pathOf(justCounted.id, null)} style={{ ...linkStyle, color: 'inherit', fontWeight: 600 }}>
              {justCounted.name}
            </Link>{' '}
            {physicalQuantityLine(justCounted.count)} · {countDifferenceLine(justCounted.count.count_difference, justCounted.count.base_unit.name)}
          </div>
        )}

        {item.isError && !isSignedOut && (
          <div role="alert" id="stocktake-item-page-error" style={alertStyle}>
            {loadError ?? `เกิดข้อผิดพลาดในการโหลด${STOCKTAKE_ITEM_LABEL}`}{' '}
            {!loadError && (
              <button type="button" id="stocktake-item-page-retry" onClick={() => item.refetch()}>
                ลองใหม่
              </button>
            )}
          </div>
        )}
        {item.isPending && (
          <div role="status" aria-busy="true" style={{ padding: '2rem', textAlign: 'center', color: '#6b7280', fontSize: '0.875rem' }}>
            กำลังโหลด{STOCKTAKE_ITEM_LABEL}...
          </div>
        )}

        {facts && (
          <>
            <p style={{ margin: '1rem 0 0.25rem 0', fontSize: '0.875rem', color: '#6b7280', overflowWrap: 'anywhere' }}>
              {STOCKTAKE_ROUND_LABEL} {facts.round.name} (<span id="stocktake-item-round-state">{ROUND_STATE_LABELS[facts.round.state]}</span>)
            </p>
            <h1 id="stocktake-item-name" style={{ fontSize: '1.5rem', fontWeight: 700, color: '#111827', margin: '0 0 0.25rem 0', overflowWrap: 'anywhere' }}>
              {facts.name}
            </h1>
            <p id="stocktake-item-identity" style={{ margin: '0 0 1rem 0', fontSize: '0.9375rem', color: '#4b5563', whiteSpace: 'pre-line', overflowWrap: 'anywhere' }}>
              {itemIdentityLine(facts)}
            </p>
            <dl style={factsStyle}>
              <dt style={termStyle}>{MATERIAL_CATEGORY_LABEL}:</dt>
              <dd id="stocktake-item-category" style={valueStyle}>
                {roundCategoryName(facts.material_category)}
              </dd>
              <dt style={termStyle}>{SNAPSHOT_QUANTITY_LABEL}:</dt>
              <dd id="stocktake-item-snapshot" style={valueStyle}>
                {snapshotQuantityLine(facts)}
              </dd>
              <dt style={termStyle}>{STOCK_MATERIAL_LABEL}:</dt>
              <dd style={valueStyle}>
                <Link to={`/stock-materials/${facts.stock_material_id}`} id="stocktake-item-stock-material-link" style={linkStyle}>
                  ดูข้อมูลวัสดุ
                </Link>
                {!facts.is_active && <span id="stocktake-item-inactive"> ({INACTIVE_LABEL})</span>}
              </dd>
            </dl>

            <h2 style={{ fontSize: '1.125rem', fontWeight: 600, color: '#111827', margin: '1.5rem 0 0.75rem 0' }}>{CURRENT_COUNT_LABEL}</h2>
            {facts.current_count ? (
              <CountFacts count={facts.current_count} />
            ) : (
              <p id="stocktake-not-counted" style={{ margin: '0 0 1rem 0', fontSize: '0.9375rem', color: '#4b5563' }}>
                {NOT_COUNTED_LABEL}
              </p>
            )}

            {next.isFetching && (
              <div role="status" aria-busy="true" style={{ padding: '1rem 0', color: '#6b7280', fontSize: '0.875rem' }}>
                กำลังหารายการถัดไป...
              </div>
            )}
            {next.isError && !isSignedOut && (
              <div role="alert" id="stocktake-next-error" style={alertStyle}>
                บันทึกแล้ว แต่ไม่สามารถหารายการถัดไปได้{' '}
                <button type="button" id="stocktake-next-retry" onClick={() => next.refetch()}>
                  ลองใหม่
                </button>
              </div>
            )}
            {nextItem === null && (
              <div role="status" id="stocktake-none-left" style={noticeStyle}>
                บันทึกแล้ว ไม่มีรายการที่{NOT_COUNTED_LABEL}เหลือแล้ว{nextFilters.size > 0 && 'ในตัวกรองนี้'}
              </div>
            )}

            {mayCount && csrfToken !== null && (
              <StocktakeCountForm
                item={facts}
                csrfToken={csrfToken}
                // One typed into the URL that is no time is left out.
                carriedCountedAt={carriedCountedAt && enteredMoment(carriedCountedAt) ? carriedCountedAt : null}
                onSaved={(count, countedAt) => {
                  // The page shows the count from here on, whatever becomes of the next Item.
                  queryClient.setQueryData<ItemDetail>(itemKey, (page) => page && { ...page, current_count: count });
                  setSaved({ justCounted: { id: itemId, name: facts.name, count }, countedAt });
                }}
                onReload={() => void item.refetch()}
                onCancel={() => navigate(roundPath)}
                // The page read again tells a lost grant from an ended session, which it answers with the sign-in page.
                onPermissionRevoked={() => void item.refetch()}
              />
            )}
          </>
        )}
      </div>
    </main>
  );
};

/**
 * F014-T2 (#394, #392 Q18, Q19): a Stocktake Item's page: what it joined its Round with and its current count, for a holder
 * of material:view; a holder of stocktake:record counts one Not Counted in an open Round here, and goes on to the next.
 */
export const StocktakeItemDetail: React.FC = () => {
  const { id = '', itemId = '' } = useParams();
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: true } } }));

  useEffect(() => () => queryClient.clear(), [queryClient]);

  return (
    <QueryClientProvider client={queryClient}>
      <StocktakeItemDetailContent key={itemId} roundId={id} itemId={itemId} />
    </QueryClientProvider>
  );
};
