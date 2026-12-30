import React, { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router';
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query';
import { thaiDateTime } from '../components/assignmentFacts';
import { INACTIVE_LABEL, MATERIAL_CATEGORY_LABEL, STOCK_MATERIAL_LABEL } from '../components/materialFacts';
import { readJson, useCsrfToken } from '../components/materialQueries';
import { StocktakeCountForm } from '../components/StocktakeCountForm';
import { StocktakeCountRevisionList } from '../components/StocktakeCountRevisionList';
import { StocktakeCountVoidForm } from '../components/StocktakeCountVoidForm';
import { StocktakeItemAdjustments } from '../components/StocktakeItemAdjustments';
import { StocktakeLateAdditionMark } from '../components/StocktakeLateAdditionMark';
import { StocktakeMovementsToReview } from '../components/StocktakeMovementsToReview';
import { STOCK_ADJUSTMENT_LABEL } from '../components/stockAdjustmentFacts';
import {
  adjustmentStateLine,
  COUNT_CORRECTION_LABEL,
  COUNT_DIFFERENCE_LABEL,
  COUNT_REVISIONS_LABEL,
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
  RECOUNT_LABEL,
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
const actionStyle: React.CSSProperties = { padding: '0.5rem 1rem', backgroundColor: '#ffffff', color: '#1d4ed8', border: '1px solid #1d4ed8', borderRadius: '6px', fontSize: '0.875rem', fontWeight: 500, cursor: 'pointer' };
const noticeStyle: React.CSSProperties = { padding: '0.75rem 1rem', margin: '1rem 0 0 0', borderRadius: '6px', backgroundColor: '#ecfdf5', color: '#065f46', fontSize: '0.875rem', overflowWrap: 'anywhere' };

// `adjustment` is whether the count is adjusted, null when it has nothing to adjust (F014-T6, #398 R8).
const CountFacts: React.FC<{ count: StocktakeCount; adjustment: string | null }> = ({ count, adjustment }) => (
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
    {adjustment !== null && (
      <>
        <dt style={termStyle}>{STOCK_ADJUSTMENT_LABEL}:</dt>
        <dd id="stocktake-adjustment-state" style={{ ...valueStyle, fontWeight: 600 }}>
          {adjustment}
        </dd>
      </>
    )}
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
  // The filters by what a count has do not narrow what is next: an Item Not Counted has no result (#394 R10), no Movement to
  // Review (F014-T5, #397 R8) and nothing to adjust (F014-T6, #398 R6).
  const nextFilters = new URLSearchParams(filters);
  nextFilters.delete('count_result');
  nextFilters.delete('adjustment');
  nextFilters.delete('movement_to_review');
  // The first count this page saved, with the Counted At it was given, while it is the current one and no form is opened on it.
  const [saved, setSaved] = useState<{ justCounted: JustCounted; countedAt: string | null } | null>(null);
  // The form open, and the count it is for.
  const [openForm, setOpenForm] = useState<{ kind: 'RECOUNT' | 'VOID'; countId: string } | null>(null);

  const itemUrl = `/stocktake-rounds/${encodeURIComponent(roundId)}/items/${encodeURIComponent(itemId)}`;
  const itemKey = ['stocktake-item', roundId, itemId];
  const item = useQuery<ItemDetail, ReadError>({ queryKey: itemKey, queryFn: ({ signal }) => readJson(itemUrl, signal) });
  const next = useQuery<{ next_item: { id: string; name: string } | null }, ReadError>({
    // By count, so that one counted again after its count was voided looks for what is next again.
    queryKey: ['stocktake-next-item', roundId, itemId, nextFilters.toString(), saved?.justCounted.count.id],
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

  // Once, when the next Item is known: its page takes this one's place. The page of an Item counted earlier stays.
  useEffect(() => {
    if (saved && nextItem) {
      navigate(pathOf(nextItem.id, saved.countedAt), { state: { justCounted: saved.justCounted } });
    }
  }, [nextItem]);

  const current = facts?.current_count;
  const isOpen = facts?.round.state === 'OPEN';
  const mayRecord = isOpen && facts.can_record;
  const mayCorrect = isOpen && facts.can_correct;
  const csrfToken = useCsrfToken(mayRecord || mayCorrect).data ?? null;
  const currentId = current?.id;
  const mayTake = { RECOUNT: mayRecord, VOID: mayCorrect };
  const shownForm = openForm !== null && openForm.countId === currentId && mayTake[openForm.kind] ? openForm.kind : null;

  // A form closes for good once a read shows another current count, or none, a Round that is not open or a grant gone
  // (#395 R11): the count it was for may be the current one again later.
  useEffect(() => {
    if (shownForm === null) {
      setOpenForm(null);
    }
  }, [shownForm]);
  // So does what the page says of the count it saved, and the way to the next Item.
  useEffect(() => {
    setSaved((kept) => (kept?.justCounted.count.id === currentId ? kept : null));
  }, [currentId]);
  const open = (kind: 'RECOUNT' | 'VOID', countId: string) => {
    setSaved(null);
    setOpenForm({ kind, countId });
  };

  // The page shows what a save made the current count from here on, and reads its history, its Movements to Review and
  // whether it is adjusted, by which Stock Adjustments, again: those shown were the count's before it (F014-T5, #397 R10;
  // F014-T6, #398).
  const showCurrent = (count: StocktakeCount | null) => {
    const unread = { movements_to_review: { items: [], base_quantity: '0' }, adjustment_state: null, stock_adjustment: null, stock_adjustments: [] };
    queryClient.setQueryData<ItemDetail>(itemKey, (page) => page && { ...page, current_count: count, ...unread });
    void item.refetch();
  };
  const formEvents = {
    onReload: () => void item.refetch(),
    onCancel: () => setOpenForm(null),
    // The page read again tells a lost grant from an ended session, which it answers with the sign-in page.
    onPermissionRevoked: () => void item.refetch(),
  };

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
            {facts.late_addition && (
              <div style={{ marginBottom: '1rem' }}>
                <StocktakeLateAdditionMark lateAddition={facts.late_addition} testId="stocktake-late-addition" />
              </div>
            )}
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
              <CountFacts count={facts.current_count} adjustment={adjustmentStateLine(facts)} />
            ) : (
              <p id="stocktake-not-counted" style={{ margin: '0 0 1rem 0', fontSize: '0.9375rem', color: '#4b5563' }}>
                {NOT_COUNTED_LABEL}
              </p>
            )}
            <StocktakeMovementsToReview movements={facts.movements_to_review} />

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

            {mayRecord && current === null && csrfToken !== null && (
              <StocktakeCountForm
                {...formEvents}
                item={facts}
                recountedId={null}
                csrfToken={csrfToken}
                // One typed into the URL that is no time is left out.
                carriedCountedAt={carriedCountedAt && enteredMoment(carriedCountedAt) ? carriedCountedAt : null}
                onSaved={(count, countedAt) => {
                  showCurrent(count);
                  setSaved({ justCounted: { id: itemId, name: facts.name, count }, countedAt });
                }}
                onCancel={() => navigate(roundPath)}
              />
            )}
            {current && csrfToken !== null && (
              <div style={{ margin: '1rem 0' }}>
                {shownForm === null && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.75rem' }}>
                    {mayRecord && (
                      <button type="button" id="stocktake-recount-action" onClick={() => open('RECOUNT', current.id)} style={actionStyle}>
                        {RECOUNT_LABEL}
                      </button>
                    )}
                    {mayCorrect && (
                      <button
                        type="button"
                        id="stocktake-void-action"
                        onClick={() => open('VOID', current.id)}
                        style={{ ...actionStyle, color: '#991b1b', borderColor: '#991b1b' }}
                      >
                        {COUNT_CORRECTION_LABEL}
                      </button>
                    )}
                  </div>
                )}
                {shownForm === 'RECOUNT' && (
                  <StocktakeCountForm {...formEvents} item={facts} recountedId={current.id} csrfToken={csrfToken} carriedCountedAt={null} onSaved={showCurrent} />
                )}
                {shownForm === 'VOID' && <StocktakeCountVoidForm {...formEvents} item={facts} count={current} csrfToken={csrfToken} onVoided={showCurrent} />}
              </div>
            )}

            {facts.stock_adjustments.length > 0 && <StocktakeItemAdjustments adjustments={facts.stock_adjustments} />}
            {facts.count_revisions.length > 0 && (
              <>
                <h2 style={{ fontSize: '1.125rem', fontWeight: 600, color: '#111827', margin: '1.5rem 0 0.75rem 0' }}>{COUNT_REVISIONS_LABEL}</h2>
                <StocktakeCountRevisionList revisions={facts.count_revisions} />
              </>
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
 * F014-T3 (#395): and counts one again, a holder of stocktake:correct voids its current count, and the page stays; every
 * count of it is listed. F014-T4 (#396): a Late Addition says who added it, when and why. F014-T5 (#397): and the
 * Movements to Review of the current count are listed under it. F014-T6 (#398): and it says whether that count is adjusted,
 * and lists the Stock Adjustments that cite a count of the Item.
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
