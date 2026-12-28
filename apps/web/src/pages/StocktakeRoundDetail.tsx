import React, { useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { keepPreviousData, QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { thaiDate } from '../components/assignmentFacts';
import { BRAND_LABEL, INACTIVE_LABEL, MATERIAL_CATEGORY_LABEL, MODEL_LABEL, SPECIFICATION_LABEL } from '../components/materialFacts';
import { readJson } from '../components/materialQueries';
import { fieldInputStyle } from '../components/ReferenceContextFields';
import {
  NO_MATERIAL_CATEGORY,
  NOT_COUNTED_LABEL,
  roundCategoryName,
  SNAPSHOT_QUANTITY_LABEL,
  snapshotQuantityLine,
  STOCKTAKE_ITEM_LABEL,
  STOCKTAKE_ROUND_LABEL,
  STOCKTAKE_START_DATE_LABEL,
  WHOLE_CATALOG_LABEL,
  type RoundMaterialCategory,
  type StocktakeItem,
  type StocktakeItemPage,
  type StocktakeRound,
} from '../components/stocktakeFacts';
import { FISCAL_YEAR_LABEL, ROUND_EVENT_LABELS, ROUND_STATE_LABELS } from '../components/verificationFacts';

const PAGE_SIZE = 25;

const LOAD_ERRORS: Record<number, string> = {
  400: `ไม่พบ${STOCKTAKE_ROUND_LABEL}`,
  403: `คุณไม่มีสิทธิ์เข้าถึง${STOCKTAKE_ROUND_LABEL} (403 Forbidden)`,
  404: `ไม่พบ${STOCKTAKE_ROUND_LABEL}`,
};

const THAI_DATE_TIME = new Intl.DateTimeFormat('th-TH', { dateStyle: 'long', timeStyle: 'short', timeZone: 'Asia/Bangkok' });

const termStyle: React.CSSProperties = { fontWeight: 500, color: '#4b5563' };
const valueStyle: React.CSSProperties = { margin: 0, color: '#111827', minWidth: 0, overflowWrap: 'anywhere' };
const sectionHeadingStyle: React.CSSProperties = { fontSize: '1.125rem', fontWeight: 600, color: '#111827', margin: '1.5rem 0 0.75rem 0' };
const alertStyle: React.CSSProperties = { padding: '0.75rem 1rem', margin: '1rem 0', borderRadius: '6px', backgroundColor: '#fee2e2', color: '#991b1b', fontSize: '0.875rem' };
const pageButtonStyle: React.CSSProperties = { padding: '0.375rem 0.875rem', backgroundColor: '#f3f4f6', color: '#374151', border: '1px solid #d1d5db', borderRadius: '6px', fontSize: '0.875rem' };
const badgeStyle: React.CSSProperties = { padding: '0.125rem 0.5rem', backgroundColor: '#e5e7eb', color: '#374151', borderRadius: '9999px', fontSize: '0.75rem', fontWeight: 600, whiteSpace: 'nowrap' };

// One Stocktake Item as it joined the Round. No Round has a count yet, so each is ยังไม่ได้นับ; F014-T2 (#394) reads it.
const ItemRow: React.FC<{ item: StocktakeItem }> = ({ item }) => {
  const identity = [
    item.brand_name && `${BRAND_LABEL} ${item.brand_name}`,
    item.model && `${MODEL_LABEL} ${item.model}`,
    item.specification && `${SPECIFICATION_LABEL} ${item.specification}`,
  ].filter(Boolean);
  return (
    <li data-testid={`stocktake-item-${item.stock_material_id}`} style={{ padding: '0.75rem 0', borderBottom: '1px solid #e5e7eb', fontSize: '0.875rem', color: '#4b5563', overflowWrap: 'anywhere' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.25rem 0.5rem' }}>
        <Link to={`/stock-materials/${item.stock_material_id}`} style={{ color: '#2563eb', textDecoration: 'underline', fontSize: '0.9375rem', fontWeight: 500, minWidth: 0 }}>
          {item.name}
        </Link>
        {!item.is_active && <span style={badgeStyle}>{INACTIVE_LABEL}</span>}
        <span style={badgeStyle}>{NOT_COUNTED_LABEL}</span>
      </div>
      {identity.length > 0 && <div style={{ whiteSpace: 'pre-line' }}>{identity.join(' · ')}</div>}
      <div>
        {MATERIAL_CATEGORY_LABEL}: {roundCategoryName(item.material_category)}
      </div>
      <div>
        {SNAPSHOT_QUANTITY_LABEL}: <span style={{ color: '#111827', fontWeight: 500 }}>{snapshotQuantityLine(item)}</span>
      </div>
    </li>
  );
};

// The Round's Items by Material Category then name, with the filter, the search and the pages.
const RoundItems: React.FC<{ roundId: string; categories: RoundMaterialCategory[] }> = ({ roundId, categories }) => {
  const navigate = useNavigate();
  // The search, the filter and the page live in the URL, so a reload or a link keeps them.
  const [params, setParams] = useSearchParams();
  const search = params.get('search') ?? '';
  const categoryId = params.get('material_category_id') ?? '';
  const offset = Math.max(0, Number(params.get('offset')) || 0);
  const [draft, setDraft] = useState(search);

  const items = useQuery<StocktakeItemPage, Error & { status?: number }>({
    queryKey: ['stocktake-items', roundId, search, categoryId, offset],
    queryFn: ({ signal }) => {
      const query = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset) });
      if (search.trim() !== '') {
        query.set('search', search.trim());
      }
      if (categoryId !== '') {
        query.set('material_category_id', categoryId);
      }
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

  const show = (next: { search?: string; categoryId?: string; offset?: number }) => {
    const query = new URLSearchParams();
    const nextSearch = (next.search ?? search).trim();
    if (nextSearch !== '') {
      query.set('search', nextSearch);
    }
    const nextCategory = next.categoryId ?? categoryId;
    if (nextCategory !== '') {
      query.set('material_category_id', nextCategory);
    }
    if (next.offset) {
      query.set('offset', String(next.offset));
    }
    setParams(query);
  };

  // A failed read hides what an earlier one showed: a lost grant fails closed.
  const page = items.isError ? undefined : items.data;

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
          onChange={(e) => show({ categoryId: e.target.value })}
          style={{ ...fieldInputStyle, width: 'auto', flex: '0 1 16rem', minWidth: 0 }}
        >
          <option value="">ทั้งหมด</option>
          {categories.map((category) => (
            <option key={category?.id ?? NO_MATERIAL_CATEGORY} value={category?.id ?? NO_MATERIAL_CATEGORY}>
              {roundCategoryName(category)}
            </option>
          ))}
        </select>
      </div>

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
      {page && page.items.length > 0 && (
        // Rows that wrap, not a table, so that a phone needs no sideways scroll (#392 Q19).
        <ul id="stocktake-item-list" style={{ listStyle: 'none', margin: 0, padding: 0, borderTop: '1px solid #e5e7eb' }}>
          {page.items.map((item) => (
            <ItemRow key={item.id} item={item} />
          ))}
        </ul>
      )}
      {page && page.total_count > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.75rem', marginTop: '1rem', fontSize: '0.875rem', color: '#4b5563' }}>
          <span id="stocktake-item-count">
            รายการที่ {page.offset + 1}–{page.offset + page.items.length} จาก {page.total_count}
          </span>
          <button type="button" id="stocktake-item-previous" disabled={offset === 0} onClick={() => show({ offset: Math.max(0, offset - PAGE_SIZE) })} style={pageButtonStyle}>
            ก่อนหน้า
          </button>
          <button type="button" id="stocktake-item-next" disabled={!page.has_more} onClick={() => show({ offset: offset + PAGE_SIZE })} style={pageButtonStyle}>
            ถัดไป
          </button>
        </div>
      )}
    </section>
  );
};

const StocktakeRoundDetailContent: React.FC<{ id: string }> = ({ id }) => {
  const navigate = useNavigate();
  const round = useQuery<StocktakeRound, Error & { status?: number }>({
    queryKey: ['stocktake-round', id],
    queryFn: ({ signal }) => readJson(`/stocktake-rounds/${encodeURIComponent(id)}`, signal),
  });

  const isSignedOut = round.error?.status === 401;
  useEffect(() => {
    if (isSignedOut) {
      navigate('/login', { replace: true });
    }
  }, [isSignedOut, navigate]);

  // A failed read hides what an earlier one showed: a lost grant fails closed.
  const facts = round.isError ? undefined : round.data;
  const loadError = LOAD_ERRORS[Number(round.error?.status)];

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
            </dl>

            <h2 style={sectionHeadingStyle}>ประวัติของรอบ</h2>
            <ol data-testid="stocktake-round-history" style={{ margin: 0, paddingLeft: '1.25rem', fontSize: '0.875rem', color: '#374151' }}>
              {facts.history.map((event) => (
                <li key={event.id} style={{ overflowWrap: 'anywhere' }}>
                  {ROUND_EVENT_LABELS[event.kind]} โดย {event.recorded_by_username} เมื่อ <time dateTime={event.recorded_at}>{THAI_DATE_TIME.format(new Date(event.recorded_at))}</time>
                </li>
              ))}
            </ol>

            <RoundItems roundId={facts.id} categories={facts.item_material_categories} />
          </>
        )}
      </div>
    </main>
  );
};

/**
 * F014-T1 (#393, #392 Q18, Q19): a Stocktake Round's page: its facts, its history and its Stocktake Items by Material
 * Category then name, filtered by Material Category and searched by name, Brand and Model, for a holder of material:view.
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
