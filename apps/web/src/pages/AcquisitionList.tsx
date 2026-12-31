import React, { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { keepPreviousData, QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { ACQUISITION_SEARCH_HINT, ACQUISITION_SEARCH_MAX_LENGTH, acquisitionTotal, type AcquisitionList as AcquisitionPage } from '../components/acquisitionFacts';
import { thaiDate } from '../components/assignmentFacts';
import { readJson } from '../components/materialQueries';
import { fieldInputStyle } from '../components/ReferenceContextFields';

const PAGE_SIZE = 25;

const cellStyle: React.CSSProperties = { padding: '0.75rem 1rem', color: '#111827', verticalAlign: 'top' };
const headStyle: React.CSSProperties = { padding: '0.75rem 1rem', fontWeight: 600, color: '#374151', whiteSpace: 'nowrap' };
const pageButtonStyle: React.CSSProperties = { padding: '0.375rem 0.875rem', backgroundColor: '#f3f4f6', color: '#374151', border: '1px solid #d1d5db', borderRadius: '6px', fontSize: '0.875rem' };

const AcquisitionListContent: React.FC = () => {
  const navigate = useNavigate();
  // The search, the filter and the page live in the URL, so a reload or a link keeps them.
  const [params, setParams] = useSearchParams();
  const search = params.get('search') ?? '';
  const withoutAsset = params.get('without_asset') === 'true';
  const offset = Math.max(0, Number(params.get('offset')) || 0);
  const [searchInput, setSearchInput] = useState(search);

  const acquisitions = useQuery<AcquisitionPage, Error & { status?: number }>({
    queryKey: ['acquisitions', search, withoutAsset, offset],
    queryFn: ({ signal }) => {
      const query = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset), without_asset: String(withoutAsset) });
      if (search.trim() !== '') {
        query.set('search', search.trim());
      }
      return readJson(`/acquisitions?${query}`, signal);
    },
    // A filter or page change keeps the last page on screen until the next arrives, as "รายการรับวัสดุ" does (#241).
    // eslint-disable-next-line no-restricted-syntax -- the key holds only this list's filters and page (#241, 7256881456)
    placeholderData: keepPreviousData,
  });

  const isSignedOut = acquisitions.error?.status === 401;
  useEffect(() => {
    if (isSignedOut) {
      navigate('/login', { replace: true });
    }
  }, [isSignedOut, navigate]);

  // A failed read hides what an earlier one showed: a lost grant fails closed.
  const list = acquisitions.isError ? undefined : acquisitions.data;
  const isForbidden = acquisitions.error?.status === 403;
  // An Asset registered since takes its Acquisition out of "ยังไม่มีครุภัณฑ์", so the address of its last page may hold none.
  const isPastEnd = list !== undefined && list.items.length === 0 && list.total_count > 0;

  const goTo = (next: { search?: string; withoutAsset?: boolean; offset?: number }) => {
    const query = new URLSearchParams();
    const nextSearch = (next.search ?? search).trim();
    if (nextSearch !== '') {
      query.set('search', nextSearch);
    }
    if (next.withoutAsset ?? withoutAsset) {
      query.set('without_asset', 'true');
    }
    if (next.offset) {
      query.set('offset', String(next.offset));
    }
    setParams(query);
  };

  return (
    <main style={{ minHeight: '100vh', backgroundColor: '#f3f4f6', padding: '1rem', fontFamily: 'system-ui, -apple-system, sans-serif', boxSizing: 'border-box' }}>
      <div style={{ maxWidth: '1100px', margin: '0 auto', backgroundColor: '#ffffff', borderRadius: '8px', boxShadow: '0 1px 3px 0 rgba(0, 0, 0, 0.1)', padding: '1.25rem', boxSizing: 'border-box' }}>
        <Link to="/dashboard" id="back-dashboard-link" style={{ color: '#4b5563', textDecoration: 'none', fontSize: '0.875rem', fontWeight: 500 }}>
          ← กลับสู่แดชบอร์ด
        </Link>
        <h1 style={{ fontSize: '1.5rem', fontWeight: 700, color: '#111827', margin: '1rem 0 1.5rem 0' }}>รายการการได้มา</h1>

        {acquisitions.isError && !isSignedOut && (
          <div role="alert" id="acquisition-list-error" style={{ padding: '0.75rem 1rem', marginBottom: '1.5rem', borderRadius: '6px', backgroundColor: '#fee2e2', color: '#991b1b', fontSize: '0.875rem' }}>
            {isForbidden ? 'คุณไม่มีสิทธิ์ดูข้อมูลการได้มา (403 Forbidden)' : 'เกิดข้อผิดพลาดในการโหลดรายการการได้มา'}{' '}
            {!isForbidden && (
              <button type="button" id="acquisition-list-retry" onClick={() => acquisitions.refetch()}>
                ลองใหม่
              </button>
            )}
          </div>
        )}

        {(acquisitions.isPending || acquisitions.isPlaceholderData) && (
          <div role="status" aria-busy="true" style={{ padding: '2rem', textAlign: 'center', color: '#6b7280', fontSize: '0.875rem' }}>
            กำลังโหลดรายการการได้มา...
          </div>
        )}

        {list && (
          <>
            <form
              role="search"
              onSubmit={(e) => {
                e.preventDefault();
                goTo({ search: searchInput, offset: 0 });
              }}
              style={{ display: 'flex', gap: '0.5rem', marginBottom: '1rem', flexWrap: 'wrap', alignItems: 'center' }}
            >
              <label htmlFor="acquisition-search" style={{ position: 'absolute', left: '-9999px' }}>
                ค้นหาการได้มา
              </label>
              <input
                id="acquisition-search"
                type="search"
                value={searchInput}
                maxLength={ACQUISITION_SEARCH_MAX_LENGTH}
                placeholder={ACQUISITION_SEARCH_HINT}
                onChange={(e) => setSearchInput(e.target.value)}
                style={{ ...fieldInputStyle, flex: '1 1 16rem', width: 'auto' }}
              />
              <button type="submit" id="acquisition-search-submit" style={{ padding: '0.5rem 1rem', backgroundColor: '#4b5563', color: '#ffffff', border: 'none', borderRadius: '6px', fontSize: '0.875rem' }}>
                ค้นหา
              </button>
              <label style={{ display: 'flex', gap: '0.375rem', alignItems: 'center', fontSize: '0.875rem', color: '#374151' }}>
                <input id="acquisition-without-asset" type="checkbox" checked={withoutAsset} onChange={(e) => goTo({ withoutAsset: e.target.checked, offset: 0 })} />
                ยังไม่มีครุภัณฑ์
              </label>
            </form>

            <section aria-label="รายการการได้มา" id="acquisition-list-region">
              {list.items.length === 0 ? (
                <div
                  id="acquisition-list-empty"
                  style={{ padding: '3rem 1rem', textAlign: 'center', backgroundColor: '#f9fafb', borderRadius: '6px', border: '1px dashed #d1d5db', color: '#6b7280', fontSize: '0.9375rem' }}
                >
                  {isPastEnd ? 'หน้านี้ไม่มีรายการแล้ว' : search.trim() === '' && !withoutAsset ? 'ยังไม่มีการได้มาที่บันทึกไว้' : 'ไม่พบการได้มาที่ค้นหา'}
                </div>
              ) : (
                <div style={{ overflowX: 'auto' }}>
                  <table id="acquisition-list-table" style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left', fontSize: '0.875rem' }}>
                    <thead>
                      <tr style={{ backgroundColor: '#f9fafb', borderBottom: '2px solid #e5e7eb' }}>
                        <th style={headStyle}>วันที่ได้มา</th>
                        <th style={headStyle}>ประเภท</th>
                        <th style={headStyle}>เอกสาร / สัญญาอ้างอิง</th>
                        <th style={{ ...headStyle, textAlign: 'right' }}>มูลค่ารวมทั้งชุด</th>
                        <th style={headStyle}>หมายเหตุ</th>
                        <th style={{ ...headStyle, textAlign: 'right' }}>จำนวนครุภัณฑ์ที่เชื่อม</th>
                      </tr>
                    </thead>
                    <tbody>
                      {list.items.map((acquisition) => (
                        <tr key={acquisition.id} data-testid={`acquisition-row-${acquisition.id}`} style={{ borderBottom: '1px solid #e5e7eb' }}>
                          <td style={{ ...cellStyle, fontWeight: 500, whiteSpace: 'nowrap' }}>
                            <Link to={`/acquisitions/${acquisition.id}`} style={{ color: '#2563eb', textDecoration: 'underline' }}>
                              {acquisition.acquisition_date === null ? 'ไม่ระบุวันที่' : thaiDate(acquisition.acquisition_date)}
                            </Link>
                          </td>
                          <td style={cellStyle}>{acquisition.acquisition_type ?? '-'}</td>
                          <td style={{ ...cellStyle, overflowWrap: 'anywhere' }}>{acquisition.source_reference ?? '-'}</td>
                          <td style={{ ...cellStyle, textAlign: 'right', whiteSpace: 'nowrap' }}>{acquisitionTotal(acquisition) ?? '-'}</td>
                          <td style={{ ...cellStyle, minWidth: '12rem', whiteSpace: 'pre-line', overflowWrap: 'anywhere' }}>{acquisition.notes ?? '-'}</td>
                          <td style={{ ...cellStyle, textAlign: 'right' }}>{acquisition.asset_count}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {list.total_count > 0 && (
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', marginTop: '1rem', fontSize: '0.875rem', color: '#4b5563' }}>
                  <span id="acquisition-list-count">
                    {isPastEnd ? `ทั้งหมด ${list.total_count} รายการ` : `รายการที่ ${list.offset + 1}–${list.offset + list.items.length} จาก ${list.total_count}`}
                  </span>
                  <button type="button" id="acquisition-list-previous" disabled={offset === 0} onClick={() => goTo({ offset: Math.max(0, offset - PAGE_SIZE) })} style={pageButtonStyle}>
                    ก่อนหน้า
                  </button>
                  <button type="button" id="acquisition-list-next" disabled={!list.has_more} onClick={() => goTo({ offset: offset + PAGE_SIZE })} style={pageButtonStyle}>
                    ถัดไป
                  </button>
                </div>
              )}
            </section>
          </>
        )}
      </div>
    </main>
  );
};

/**
 * #420: "รายการการได้มา", the Acquisitions last recorded first with their facts and how many Assets are linked, found by
 * text and by having none, so that a saved one can be opened and used to register an Asset (ACQ-03).
 */
export const AcquisitionList: React.FC = () => {
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: true } } }));

  useEffect(() => () => queryClient.clear(), [queryClient]);

  return (
    <QueryClientProvider client={queryClient}>
      <AcquisitionListContent />
    </QueryClientProvider>
  );
};
