import React, { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router';
import { keepPreviousData, QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query';
import { thaiDate, thaiDateTime } from '../components/assignmentFacts';
import { BRAND_LABEL, INACTIVE_LABEL, MATERIAL_CATEGORY_LABEL, MODEL_LABEL } from '../components/materialFacts';
import { readJson, useCsrfToken } from '../components/materialQueries';
import { fieldInputStyle } from '../components/ReferenceContextFields';
import { STOCK_ADJUSTMENT_LABEL } from '../components/stockAdjustmentFacts';
import { StocktakeAdjustmentChoice } from '../components/StocktakeAdjustmentChoice';
import { StocktakeCountSheet } from '../components/StocktakeCountSheet';
import { StocktakeLateAdditionMark } from '../components/StocktakeLateAdditionMark';
import { StocktakeRoundActions } from '../components/StocktakeRoundActions';
import {
  ADJUSTMENT_FILTER_LABELS,
  adjustmentStateLine,
  AWAITING_ADJUSTMENT_LABEL,
  COUNT_RESULT_LABELS,
  COUNTED_LABEL,
  countDifferenceLine,
  CURRENT_COUNT_LABEL,
  itemFilterQuery,
  itemIdentityLine,
  MOVEMENT_TO_REVIEW_LABEL,
  NO_MATERIAL_CATEGORY,
  NOT_COUNTED_LABEL,
  PHYSICAL_QUANTITY_LABEL,
  physicalQuantityLine,
  ROUND_FIGURES,
  roundCategoryName,
  SNAPSHOT_QUANTITY_LABEL,
  snapshotQuantityLine,
  STOCKTAKE_ITEM_LABEL,
  STOCKTAKE_ROUND_LABEL,
  STOCKTAKE_ROUND_REFUSAL_NAMES,
  STOCKTAKE_START_DATE_LABEL,
  WHOLE_CATALOG_LABEL,
  WITH_DIFFERENCE_LABEL,
  WITH_MOVEMENT_TO_REVIEW_LABEL,
  type ItemFilter,
  type StocktakeItem,
  type StocktakeItemPage,
  type StocktakeRound,
  type StocktakeRoundEvent,
} from '../components/stocktakeFacts';
import { FISCAL_YEAR_LABEL, LATE_ADDITION_LABEL, ROUND_EVENT_LABELS, ROUND_STATE_LABELS } from '../components/verificationFacts';

const PAGE_SIZE = 25;

const LOAD_ERRORS: Record<number, string> = {
  400: `ไม่พบ${STOCKTAKE_ROUND_LABEL}`,
  403: `คุณไม่มีสิทธิ์เข้าถึง${STOCKTAKE_ROUND_LABEL} (403 Forbidden)`,
  404: `ไม่พบ${STOCKTAKE_ROUND_LABEL}`,
};

const termStyle: React.CSSProperties = { fontWeight: 500, color: '#4b5563' };
const valueStyle: React.CSSProperties = { margin: 0, color: '#111827', minWidth: 0, overflowWrap: 'anywhere' };
const sectionHeadingStyle: React.CSSProperties = { fontSize: '1.125rem', fontWeight: 600, color: '#111827', margin: '1.5rem 0 0.75rem 0' };
const alertStyle: React.CSSProperties = { padding: '0.75rem 1rem', margin: '1rem 0', borderRadius: '6px', backgroundColor: '#fee2e2', color: '#991b1b', fontSize: '0.875rem' };
const noticeStyle: React.CSSProperties = { padding: '0.75rem 1rem', margin: '1rem 0 0 0', borderRadius: '6px', backgroundColor: '#ecfdf5', color: '#065f46', fontSize: '0.875rem', overflowWrap: 'anywhere' };
const pageButtonStyle: React.CSSProperties = { padding: '0.375rem 0.875rem', backgroundColor: '#f3f4f6', color: '#374151', border: '1px solid #d1d5db', borderRadius: '6px', fontSize: '0.875rem' };
const badgeStyle: React.CSSProperties = { padding: '0.125rem 0.5rem', backgroundColor: '#e5e7eb', color: '#374151', borderRadius: '9999px', fontSize: '0.75rem', fontWeight: 600, whiteSpace: 'nowrap' };

// One Stocktake Item as it joined the Round, with the result of its count, linked to its page at `to` (F014-T2, #394 R12).
// `choice` is whether it is chosen to be adjusted, null where it is not offered (F014-T6, #398 R12).
const ItemRow: React.FC<{ item: StocktakeItem; to: string; choice: { isChosen: boolean; onChange: (isChosen: boolean) => void } | null }> = ({ item, to, choice }) => {
  const identity = itemIdentityLine(item);
  const count = item.current_count;
  const adjustment = adjustmentStateLine(item);
  return (
    <li data-testid={`stocktake-item-${item.stock_material_id}`} style={{ padding: '0.75rem 0', borderBottom: '1px solid #e5e7eb', fontSize: '0.875rem', color: '#4b5563', overflowWrap: 'anywhere' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.25rem 0.5rem' }}>
        {choice && (
          <input
            type="checkbox"
            data-testid={`stocktake-adjust-choose-${item.stock_material_id}`}
            aria-label={`เลือก ${item.name} เพื่อ${STOCK_ADJUSTMENT_LABEL}`}
            checked={choice.isChosen}
            onChange={(e) => choice.onChange(e.target.checked)}
          />
        )}
        <Link to={to} style={{ color: '#2563eb', textDecoration: 'underline', fontSize: '0.9375rem', fontWeight: 500, minWidth: 0 }}>
          {item.name}
        </Link>
        {!item.is_active && <span style={badgeStyle}>{INACTIVE_LABEL}</span>}
        <span style={badgeStyle}>{count ? countDifferenceLine(count.count_difference, count.base_unit.name) : NOT_COUNTED_LABEL}</span>
        {adjustment !== null && (
          <span data-testid={`stocktake-adjustment-${item.stock_material_id}`} style={badgeStyle}>
            {adjustment}
          </span>
        )}
        {item.has_movement_to_review && <span style={{ ...badgeStyle, backgroundColor: '#fef3c7', color: '#92400e' }}>{MOVEMENT_TO_REVIEW_LABEL}</span>}
      </div>
      {identity !== '' && <div style={{ whiteSpace: 'pre-line' }}>{identity}</div>}
      <div>
        {MATERIAL_CATEGORY_LABEL}: {roundCategoryName(item.material_category)}
      </div>
      <div>
        {SNAPSHOT_QUANTITY_LABEL}: <span style={{ color: '#111827', fontWeight: 500 }}>{snapshotQuantityLine(item)}</span>
      </div>
      {count && (
        <div>
          {PHYSICAL_QUANTITY_LABEL}: <span style={{ color: '#111827', fontWeight: 500 }}>{physicalQuantityLine(count)}</span>
        </div>
      )}
      {item.late_addition && <StocktakeLateAdditionMark lateAddition={item.late_addition} testId={`stocktake-late-addition-${item.stock_material_id}`} />}
    </li>
  );
};

// An edited field's value as the history shows it.
const changedValueText = (value: string | number | null): string => (value === null ? 'ไม่ระบุ' : String(value));

// One event of the Round's history: who and when, why it was voided or reopened, the figures a close kept (F014-T7, #399 R8),
// and each field an edit changed (F014-T4, #396 R7).
const RoundEventItem: React.FC<{ event: StocktakeRoundEvent }> = ({ event }) => (
  <li style={{ overflowWrap: 'anywhere' }}>
    {ROUND_EVENT_LABELS[event.kind]} โดย {event.recorded_by_username} เมื่อ <time dateTime={event.recorded_at}>{thaiDateTime(event.recorded_at)}</time>
    {event.reason !== null && <div style={{ whiteSpace: 'pre-line' }}>เหตุผล: {event.reason}</div>}
    {event.figures && <div>{[`จำนวนรายการ ${event.figures.item_count}`, ...ROUND_FIGURES.map(({ figure, label }) => `${label} ${event.figures![figure]}`)].join(' · ')}</div>}
    {event.changes.map(({ field, before, after }) => (
      <div key={field} style={{ whiteSpace: 'pre-line' }}>
        {STOCKTAKE_ROUND_REFUSAL_NAMES.fields[field]}: {changedValueText(before)} → {changedValueText(after)}
      </div>
    ))}
  </li>
);

// A filter that only narrows, 'true' in the URL or left out of it.
const OnlyThoseFilter: React.FC<{ id: string; label: string; value: string; onChange: (value: string) => void }> = ({ id, label, value, onChange }) => (
  <label htmlFor={id} style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem', fontSize: '0.875rem', color: '#374151' }}>
    <input id={id} type="checkbox" checked={value !== ''} onChange={(e) => onChange(e.target.checked ? 'true' : '')} />
    {label}
  </label>
);

// The Round's Items by Material Category then name, with the filters, the search, the pages and, in an open Round, the
// Count Sheet of the filters in use.
const RoundItems: React.FC<{ round: StocktakeRound; onPermissionRevoked: () => void }> = ({ round, onPermissionRevoked }) => {
  const { id: roundId, item_material_categories: categories } = round;
  const navigate = useNavigate();
  const location = useLocation();
  // The search, the filter and the page live in the URL, so a reload or a link keeps them.
  const [params, setParams] = useSearchParams();
  const search = params.get('search') ?? '';
  const categoryId = params.get('material_category_id') ?? '';
  const countResult = params.get('count_result') ?? '';
  const lateAddition = params.get('late_addition') ?? '';
  const movementToReview = params.get('movement_to_review') ?? '';
  const adjustment = params.get('adjustment') ?? '';
  const offset = Math.max(0, Number(params.get('offset')) || 0);
  const [draft, setDraft] = useState(search);
  // The box follows the search of the URL, and a link of the form "ปิดรอบ", which gives every Item of its figure, also empties
  // it of what is typed and not sent (F014-T7, #399 R10).
  useEffect(() => setDraft(search), [search]);
  useEffect(() => {
    if (location.state?.emptiesSearch) {
      setDraft('');
    }
  }, [location]);
  // The Items chosen to be adjusted, on whichever page, filter or search they were; a reload forgets them (F014-T6, #398 SQ1).
  const [chosenIds, setChosenIds] = useState<string[]>([]);

  // The search and the filters as the URL and the API take them, with `next` over the ones shown.
  const filtersWith = (next: Partial<Record<ItemFilter, string>> = {}): URLSearchParams => itemFilterQuery((name) => next[name] ?? params.get(name));

  const items = useQuery<StocktakeItemPage, Error & { status?: number }>({
    queryKey: ['stocktake-items', roundId, search, categoryId, countResult, adjustment, lateAddition, movementToReview, offset],
    queryFn: ({ signal }) => {
      const query = filtersWith();
      query.set('limit', String(PAGE_SIZE));
      query.set('offset', String(offset));
      return readJson(`/stocktake-rounds/${roundId}/items?${query}`, signal);
    },
    // A filter or page change keeps the last page on screen until the next arrives (#241).
    // eslint-disable-next-line no-restricted-syntax -- the page is keyed by the Round, so only its filters and page change (#241, 7256881456)
    placeholderData: keepPreviousData,
  });

  const isSignedOut = items.error?.status === 401;
  useEffect(() => {
    if (isSignedOut) {
      navigate('/login', { replace: true });
    }
  }, [isSignedOut, navigate]);

  const show = (next: Partial<Record<ItemFilter, string>>, nextOffset = 0) => {
    const query = filtersWith(next);
    if (nextOffset > 0) {
      query.set('offset', String(nextOffset));
    }
    setParams(query);
  };

  // An Item's page keeps the filters, for the Item that is next there and the way back.
  const itemPath = (itemId: string): string => `/stocktake-rounds/${roundId}/items/${itemId}?${filtersWith()}`;

  // A failed read hides what an earlier one showed: a lost grant fails closed.
  const page = items.isError ? undefined : items.data;

  // An Item leaves the choice once a read shows it is no longer ยังไม่ได้ปรับยอด (#398 R12).
  const adjustable = (page?.items ?? []).filter((item) => item.adjustment_state === 'AWAITING').map((item) => item.id);
  useEffect(() => {
    const ended = (items.data?.items ?? []).filter((item) => item.adjustment_state !== 'AWAITING').map((item) => item.id);
    setChosenIds((chosen) => (chosen.some((id) => ended.includes(id)) ? chosen.filter((id) => !ended.includes(id)) : chosen));
  }, [items.data]);
  const choiceOf = (itemId: string) =>
    round.can_adjust && adjustable.includes(itemId)
      ? {
          isChosen: chosenIds.includes(itemId),
          onChange: (isChosen: boolean) => setChosenIds((chosen) => (isChosen ? [...chosen, itemId] : chosen.filter((id) => id !== itemId))),
        }
      : null;

  // The filters in use, as the Count Sheet says them.
  const chosenCategory = categories.find((category) => (category?.id ?? NO_MATERIAL_CATEGORY) === categoryId);
  const filterLines = [
    search && `ค้นหา “${search}”`,
    chosenCategory !== undefined && `${MATERIAL_CATEGORY_LABEL}: ${roundCategoryName(chosenCategory)}`,
    countResult && `${CURRENT_COUNT_LABEL}: ${COUNT_RESULT_LABELS[countResult as keyof typeof COUNT_RESULT_LABELS]}`,
    adjustment && `${STOCK_ADJUSTMENT_LABEL}: ${ADJUSTMENT_FILTER_LABELS[adjustment as keyof typeof ADJUSTMENT_FILTER_LABELS]}`,
    lateAddition && LATE_ADDITION_LABEL,
    movementToReview && MOVEMENT_TO_REVIEW_LABEL,
  ].filter((line): line is string => Boolean(line));

  return (
    <section aria-label={STOCKTAKE_ITEM_LABEL} id="stocktake-item-region">
      <h2 style={sectionHeadingStyle}>{STOCKTAKE_ITEM_LABEL}</h2>
      <form
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          show({ search: draft });
        }}
        style={{ display: 'flex', gap: '0.5rem', marginBottom: '0.75rem', flexWrap: 'wrap' }}
      >
        <label htmlFor="stocktake-item-search" style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>
          ค้นหา{STOCKTAKE_ITEM_LABEL}
        </label>
        <input
          id="stocktake-item-search"
          type="search"
          value={draft}
          maxLength={200}
          placeholder={`ค้นหาจากชื่อ ${BRAND_LABEL} หรือ${MODEL_LABEL}`}
          onChange={(e) => setDraft(e.target.value)}
          style={{ ...fieldInputStyle, flex: '1 1 12rem', width: 'auto', minWidth: 0 }}
        />
        <button type="submit" id="stocktake-item-search-submit" style={{ padding: '0.5rem 1rem', backgroundColor: '#4b5563', color: '#ffffff', border: 'none', borderRadius: '6px', fontSize: '0.875rem' }}>
          ค้นหา
        </button>
      </form>
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '1rem', flexWrap: 'wrap' }}>
        <label htmlFor="stocktake-item-category-filter" style={{ fontSize: '0.875rem', color: '#374151' }}>
          {MATERIAL_CATEGORY_LABEL}
        </label>
        <select
          id="stocktake-item-category-filter"
          value={categoryId}
          onChange={(e) => show({ material_category_id: e.target.value })}
          style={{ ...fieldInputStyle, width: 'auto', flex: '0 1 16rem', minWidth: 0 }}
        >
          <option value="">ทั้งหมด</option>
          {categories.map((category) => (
            <option key={category?.id ?? NO_MATERIAL_CATEGORY} value={category?.id ?? NO_MATERIAL_CATEGORY}>
              {roundCategoryName(category)}
            </option>
          ))}
        </select>
        <label htmlFor="stocktake-item-result-filter" style={{ fontSize: '0.875rem', color: '#374151' }}>
          {CURRENT_COUNT_LABEL}
        </label>
        <select
          id="stocktake-item-result-filter"
          value={countResult}
          onChange={(e) => show({ count_result: e.target.value })}
          style={{ ...fieldInputStyle, width: 'auto', flex: '0 1 10rem', minWidth: 0 }}
        >
          <option value="">ทั้งหมด</option>
          {Object.entries(COUNT_RESULT_LABELS).map(([result, label]) => (
            <option key={result} value={result}>
              {label}
            </option>
          ))}
        </select>
        <label htmlFor="stocktake-item-adjustment-filter" style={{ fontSize: '0.875rem', color: '#374151' }}>
          {STOCK_ADJUSTMENT_LABEL}
        </label>
        <select
          id="stocktake-item-adjustment-filter"
          value={adjustment}
          onChange={(e) => show({ adjustment: e.target.value })}
          style={{ ...fieldInputStyle, width: 'auto', flex: '0 1 10rem', minWidth: 0 }}
        >
          <option value="">ทั้งหมด</option>
          {Object.entries(ADJUSTMENT_FILTER_LABELS).map(([state, label]) => (
            <option key={state} value={state}>
              {label}
            </option>
          ))}
        </select>
        <OnlyThoseFilter id="stocktake-item-late-filter" label={LATE_ADDITION_LABEL} value={lateAddition} onChange={(value) => show({ late_addition: value })} />
        <OnlyThoseFilter id="stocktake-item-review-filter" label={MOVEMENT_TO_REVIEW_LABEL} value={movementToReview} onChange={(value) => show({ movement_to_review: value })} />
      </div>
      {round.state === 'OPEN' && <StocktakeCountSheet round={round} filters={filtersWith()} filterLines={filterLines} onPermissionRevoked={onPermissionRevoked} />}

      {items.isError && !isSignedOut && (
        <div role="alert" id="stocktake-item-error" style={alertStyle}>
          เกิดข้อผิดพลาดในการโหลด{STOCKTAKE_ITEM_LABEL}{' '}
          <button type="button" id="stocktake-item-retry" onClick={() => items.refetch()}>
            ลองใหม่
          </button>
        </div>
      )}
      {(items.isPending || items.isPlaceholderData) && (
        <div role="status" aria-busy="true" style={{ padding: '1rem', textAlign: 'center', color: '#6b7280', fontSize: '0.875rem' }}>
          กำลังโหลด{STOCKTAKE_ITEM_LABEL}...
        </div>
      )}
      {page && page.items.length === 0 && (
        <p id="stocktake-item-empty" style={{ color: '#6b7280', fontSize: '0.9375rem' }}>
          ไม่พบ{STOCKTAKE_ITEM_LABEL}ที่ค้นหา
        </p>
      )}
      {round.can_adjust && (adjustable.length > 0 || chosenIds.length > 0) && (
        <StocktakeAdjustmentChoice
          chosenCount={chosenIds.length}
          onChoosePage={() => setChosenIds((chosen) => [...new Set([...chosen, ...adjustable])])}
          onClear={() => setChosenIds([])}
          // They travel in the history entry: 200 ids are too long for the address (#398 R17).
          onAdjust={() => navigate('/stock-adjustments/new', { state: { fromCounts: { roundId, itemIds: chosenIds } } })}
        />
      )}
      {page && page.items.length > 0 && (
        // Rows that wrap, not a table, so that a phone needs no sideways scroll (#392 Q19).
        <ul id="stocktake-item-list" style={{ listStyle: 'none', margin: 0, padding: 0, borderTop: '1px solid #e5e7eb' }}>
          {page.items.map((item) => (
            <ItemRow key={item.id} item={item} to={itemPath(item.id)} choice={choiceOf(item.id)} />
          ))}
        </ul>
      )}
      {page && page.total_count > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.75rem', marginTop: '1rem', fontSize: '0.875rem', color: '#4b5563' }}>
          <span id="stocktake-item-count">
            รายการที่ {page.offset + 1}–{page.offset + page.items.length} จาก {page.total_count}
          </span>
          <button type="button" id="stocktake-item-previous" disabled={offset === 0} onClick={() => show({}, offset - PAGE_SIZE)} style={pageButtonStyle}>
            ก่อนหน้า
          </button>
          <button type="button" id="stocktake-item-next" disabled={!page.has_more} onClick={() => show({}, offset + PAGE_SIZE)} style={pageButtonStyle}>
            ถัดไป
          </button>
        </div>
      )}
    </section>
  );
};

const StocktakeRoundDetailContent: React.FC<{ id: string }> = ({ id }) => {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const round = useQuery<StocktakeRound, Error & { status?: number }>({
    queryKey: ['stocktake-round', id],
    queryFn: ({ signal }) => readJson(`/stocktake-rounds/${encodeURIComponent(id)}`, signal),
  });
  // The Item the last Late Addition from this page added.
  const [added, setAdded] = useState<{ id: string; name: string } | null>(null);

  const isSignedOut = round.error?.status === 401;
  useEffect(() => {
    if (isSignedOut) {
      navigate('/login', { replace: true });
    }
  }, [isSignedOut, navigate]);

  // A read refused hides what an earlier one showed: a lost grant fails closed, and a session that ended goes to the
  // sign-in above. One that fails for another reason, as on a weak signal, leaves the page with what is typed in its form,
  // as on a Stocktake Item's page (#394 D2, 8156195558).
  const loadError = LOAD_ERRORS[Number(round.error?.status)];
  const facts = loadError ? undefined : round.data;
  const csrfToken = useCsrfToken(facts !== undefined).data ?? null;

  const readAgain = () => void round.refetch();
  // Reads the Round and its Items again, and answers the Round, or null when it could not be read.
  const refresh = async (): Promise<StocktakeRound | null> => {
    const [latest] = await Promise.all([round.refetch(), queryClient.invalidateQueries({ queryKey: ['stocktake-items', id] })]);
    return latest.isSuccess ? latest.data : null;
  };
  const onChanged = async () => {
    await refresh();
  };

  return (
    <main style={{ minHeight: '100vh', backgroundColor: '#f3f4f6', padding: '1rem', fontFamily: 'system-ui, -apple-system, sans-serif', boxSizing: 'border-box' }}>
      <div style={{ maxWidth: '1000px', margin: '0 auto', backgroundColor: '#ffffff', borderRadius: '8px', boxShadow: '0 1px 3px 0 rgba(0, 0, 0, 0.1)', padding: '1.25rem', boxSizing: 'border-box' }}>
        <Link to="/stocktake-rounds" id="back-stocktake-round-list-link" style={{ color: '#4b5563', textDecoration: 'none', fontSize: '0.875rem', fontWeight: 500 }}>
          ← กลับไปยัง{STOCKTAKE_ROUND_LABEL}
        </Link>

        {round.isError && !isSignedOut && (
          <div role="alert" id="stocktake-round-error" style={alertStyle}>
            {loadError ?? `เกิดข้อผิดพลาดในการโหลด${STOCKTAKE_ROUND_LABEL}`}{' '}
            {!loadError && (
              <button type="button" id="stocktake-round-retry" onClick={() => round.refetch()}>
                ลองใหม่
              </button>
            )}
          </div>
        )}
        {round.isPending && (
          <div role="status" aria-busy="true" style={{ padding: '2rem', textAlign: 'center', color: '#6b7280', fontSize: '0.875rem' }}>
            กำลังโหลด{STOCKTAKE_ROUND_LABEL}...
          </div>
        )}

        {facts && (
          <>
            <p style={{ margin: '1rem 0 0.25rem 0', fontSize: '0.875rem', color: '#6b7280' }}>{STOCKTAKE_ROUND_LABEL}</p>
            <h1 id="stocktake-round-name" style={{ fontSize: '1.5rem', fontWeight: 700, color: '#111827', margin: '0 0 1rem 0', overflowWrap: 'anywhere' }}>
              {facts.name}
            </h1>
            <dl style={{ display: 'grid', gridTemplateColumns: 'fit-content(40%) minmax(0, 1fr)', gap: '0.5rem 1rem', margin: 0, fontSize: '0.9375rem' }}>
              <dt style={termStyle}>{FISCAL_YEAR_LABEL}:</dt>
              <dd id="stocktake-round-fiscal-year" style={valueStyle}>
                {facts.fiscal_year}
              </dd>
              <dt style={termStyle}>{STOCKTAKE_START_DATE_LABEL}:</dt>
              <dd id="stocktake-round-start-date" style={valueStyle}>
                <time dateTime={facts.start_date}>{thaiDate(facts.start_date)}</time>
              </dd>
              <dt style={termStyle}>สถานะ:</dt>
              <dd id="stocktake-round-state" style={{ ...valueStyle, fontWeight: 600 }}>
                {ROUND_STATE_LABELS[facts.state]}
              </dd>
              <dt style={termStyle}>ขอบเขต:</dt>
              <dd id="stocktake-round-scope" style={valueStyle}>
                {facts.chosen_material_categories.length === 0 ? WHOLE_CATALOG_LABEL : `${MATERIAL_CATEGORY_LABEL}: ${facts.chosen_material_categories.map(roundCategoryName).join(', ')}`}
              </dd>
              <dt style={termStyle}>หมายเหตุ:</dt>
              <dd id="stocktake-round-notes" style={{ ...valueStyle, whiteSpace: 'pre-line' }}>
                {facts.notes ?? <span style={{ color: '#6b7280' }}>ไม่ระบุ</span>}
              </dd>
              <dt style={termStyle}>จำนวนรายการ:</dt>
              <dd id="stocktake-round-item-count" style={valueStyle}>
                {facts.item_count}
              </dd>
              <dt style={termStyle}>{COUNTED_LABEL}:</dt>
              <dd id="stocktake-round-counted-count" style={valueStyle}>
                {facts.counted_count}
              </dd>
              <dt style={termStyle}>{NOT_COUNTED_LABEL}:</dt>
              <dd id="stocktake-round-not-counted-count" style={valueStyle}>
                {facts.not_counted_count}
              </dd>
              <dt style={termStyle}>{WITH_DIFFERENCE_LABEL}:</dt>
              <dd id="stocktake-round-difference-count" style={valueStyle}>
                {facts.difference_count}
              </dd>
              <dt style={termStyle}>{WITH_MOVEMENT_TO_REVIEW_LABEL}:</dt>
              <dd id="stocktake-round-movement-to-review-count" style={valueStyle}>
                {facts.movement_to_review_count}
              </dd>
              <dt style={termStyle}>{AWAITING_ADJUSTMENT_LABEL}:</dt>
              <dd id="stocktake-round-awaiting-adjustment-count" style={valueStyle}>
                {facts.awaiting_adjustment_count}
              </dd>
            </dl>

            {csrfToken !== null && (
              <StocktakeRoundActions round={facts} csrfToken={csrfToken} onChanged={onChanged} onAdded={setAdded} onRefresh={refresh} onPermissionRevoked={readAgain} />
            )}
            {added && (
              <div role="status" id="stocktake-late-added" style={noticeStyle}>
                {LATE_ADDITION_LABEL}แล้ว:{' '}
                <Link to={`/stocktake-rounds/${facts.id}/items/${added.id}`} style={{ color: 'inherit', textDecoration: 'underline', fontWeight: 600 }}>
                  {added.name}
                </Link>
              </div>
            )}

            <h2 style={sectionHeadingStyle}>ประวัติของรอบ</h2>
            <ol data-testid="stocktake-round-history" style={{ margin: 0, paddingLeft: '1.25rem', fontSize: '0.875rem', color: '#374151' }}>
              {facts.history.map((event) => (
                <RoundEventItem key={event.id} event={event} />
              ))}
            </ol>

            <RoundItems round={facts} onPermissionRevoked={readAgain} />
          </>
        )}
      </div>
    </main>
  );
};

/**
 * F014-T1 (#393, #392 Q18, Q19): a Stocktake Round's page: its facts, its history and its Stocktake Items by Material
 * Category then name, filtered by Material Category and searched by name, Brand and Model, for a holder of material:view.
 * F014-T2 (#394): and how far its count has come, with the Items filtered by the result of theirs. F014-T4 (#396): and its
 * edit, its void and its Late Additions, which are marked and may be filtered by, and the Count Sheet of the filters in use.
 * F014-T5 (#397): so are the Items whose count has a Movement to Review, and the Round says how many there are. F014-T6
 * (#398): and it says which counts are adjusted, and a holder of material:manage chooses Items ยังไม่ได้ปรับยอด and opens the
 * Stock Adjustment form filled in from their counts. F014-T7 (#399): and it is closed from a summary of its figures, which
 * its history keeps, and reopened with a reason.
 */
export const StocktakeRoundDetail: React.FC = () => {
  const { id = '' } = useParams();
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: true } } }));

  useEffect(() => () => queryClient.clear(), [queryClient]);

  return (
    <QueryClientProvider client={queryClient}>
      <StocktakeRoundDetailContent key={id} id={id} />
    </QueryClientProvider>
  );
};
