import React, { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { keepPreviousData, QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { ACQUISITION_SEARCH_HINT, ACQUISITION_SEARCH_MAX_LENGTH, acquisitionLine, UNKNOWN_ACQUISITION_MESSAGE, type AcquisitionFacts, type AcquisitionList } from './acquisitionFacts';
import { readJson } from './materialQueries';
import { fieldInputStyle, fieldLabelStyle } from './ReferenceContextFields';

const PAGE_SIZE = 10;

export interface AcquisitionChoiceProps {
  idPrefix: string;
  legend: string;
  // The chosen Acquisition's id, or '' for none.
  value: string;
  onChange: (acquisitionId: string) => void;
  disabled?: boolean;
}

const buttonStyle: React.CSSProperties = { padding: '0.5rem 1rem', borderRadius: '6px', border: '1px solid #d1d5db', backgroundColor: '#ffffff', fontSize: '0.875rem' };
const messageStyle: React.CSSProperties = { color: '#6b7280', fontSize: '0.875rem', margin: '0.5rem 0 0 0' };
const errorStyle: React.CSSProperties = { ...messageStyle, color: '#991b1b' };

const AcquisitionChoiceContent: React.FC<AcquisitionChoiceProps> = ({ idPrefix, legend, value, onChange, disabled = false }) => {
  const [searchText, setSearchText] = useState('');
  // The search last asked for and its page, or null before the first: the field is optional, so it lists nothing until asked.
  const [search, setSearch] = useState<{ text: string; offset: number } | null>(null);
  const searchInput = useRef<HTMLInputElement>(null);

  const chosen = useQuery<AcquisitionFacts, Error & { status?: number }>({
    queryKey: ['acquisition', value],
    queryFn: ({ signal }) => readJson(`/acquisitions/${encodeURIComponent(value)}?limit=1`, signal),
    enabled: value !== '',
  });
  const choices = useQuery<AcquisitionList>({
    queryKey: ['acquisition-choices', search],
    queryFn: ({ signal }) => {
      const { text, offset } = search!;
      const query = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset) });
      if (text !== '') {
        query.set('search', text);
      }
      return readJson(`/acquisitions?${query}`, signal);
    },
    enabled: search !== null,
    // A page change keeps the last page, and the button pressed, on screen until the next arrives, as "รายการการได้มา" does.
    // eslint-disable-next-line no-restricted-syntax -- the key holds only this search and its page (#241, 7256881456)
    placeholderData: keepPreviousData,
  });

  // A search starts at its first page; the same one there reads again, as after a failed read.
  const runSearch = () => {
    const text = searchText.trim();
    if (text === search?.text && search.offset === 0) {
      void choices.refetch();
    } else {
      setSearch({ text, offset: 0 });
    }
  };
  const turnPage = (offset: number) => setSearch({ text: search!.text, offset });

  // The link of the form's address may name none there is, or no id at all.
  const isUnknown = chosen.error?.status === 404 || chosen.error?.status === 400;
  // A failed read hides what an earlier one showed: a lost grant fails closed.
  const chosenFacts = chosen.isError ? undefined : chosen.data;
  const list = choices.isError ? undefined : choices.data;

  return (
    <fieldset disabled={disabled} id={`${idPrefix}-choice`} style={{ border: 'none', padding: 0, margin: '0 0 1.5rem 0', minWidth: 0 }}>
      <legend style={{ ...fieldLabelStyle, padding: 0 }}>{legend}</legend>

      {value !== '' && (
        <div
          id={`${idPrefix}-chosen`}
          style={{ display: 'flex', gap: '0.75rem', alignItems: 'baseline', flexWrap: 'wrap', padding: '0.625rem 0.75rem', marginBottom: '0.75rem', backgroundColor: '#ecfdf5', border: '1px solid #a7f3d0', borderRadius: '6px', fontSize: '0.875rem' }}
        >
          {chosen.isPending && <span role="status">กำลังโหลดการได้มาที่เลือก...</span>}
          {chosenFacts && (
            <>
              <span id={`${idPrefix}-chosen-line`} style={{ overflowWrap: 'anywhere' }}>
                เลือกแล้ว: <strong>{acquisitionLine(chosenFacts)}</strong>
              </span>
              <Link to={`/acquisitions/${chosenFacts.id}`} target="_blank" style={{ color: '#2563eb', textDecoration: 'underline' }}>
                ดูข้อมูลการได้มา
              </Link>
            </>
          )}
          {chosen.isError && (
            <span role="alert" id={`${idPrefix}-chosen-error`} style={{ color: '#991b1b' }}>
              {isUnknown ? UNKNOWN_ACQUISITION_MESSAGE : 'โหลดข้อมูลการได้มาที่เลือกไว้ไม่ได้'}
            </span>
          )}
          <button
            type="button"
            id={`${idPrefix}-clear`}
            onClick={() => {
              onChange('');
              // This button goes with the choice, so the keyboard goes on from the search.
              searchInput.current?.focus();
            }}
            style={{ ...buttonStyle, padding: '0.25rem 0.625rem' }}
          >
            เอาออก
          </button>
        </div>
      )}

      <label htmlFor={`${idPrefix}-search`} style={{ position: 'absolute', left: '-9999px' }}>
        ค้นหาการได้มา
      </label>
      <div style={{ display: 'flex', gap: '0.5rem' }}>
        <input
          ref={searchInput}
          id={`${idPrefix}-search`}
          type="search"
          value={searchText}
          maxLength={ACQUISITION_SEARCH_MAX_LENGTH}
          placeholder={`${ACQUISITION_SEARCH_HINT} (เว้นว่างได้)`}
          onChange={(e) => setSearchText(e.target.value)}
          // Enter searches; only the form's own button saves.
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              runSearch();
            }
          }}
          style={{ ...fieldInputStyle, flex: 1, minWidth: 0 }}
        />
        <button type="button" id={`${idPrefix}-search-submit`} onClick={runSearch} style={buttonStyle}>
          ค้นหา
        </button>
      </div>

      {choices.isError && (
        <p role="alert" id={`${idPrefix}-choices-error`} style={errorStyle}>
          เกิดข้อผิดพลาดในการค้นหาการได้มา
        </p>
      )}
      {(choices.isLoading || choices.isPlaceholderData) && (
        <p role="status" style={messageStyle}>
          กำลังค้นหาการได้มา...
        </p>
      )}
      {list?.items.length === 0 && (
        <p id={`${idPrefix}-choices-empty`} style={messageStyle}>
          ไม่พบการได้มาที่ค้นหา
        </p>
      )}
      {list && (
        <ul id={`${idPrefix}-choices`} style={{ listStyle: 'none', padding: 0, margin: '0.5rem 0 0 0' }}>
          {list.items.map((choice) => (
            <li key={choice.id} data-testid={`${idPrefix}-choice-${choice.id}`} style={{ padding: '0.375rem 0', fontSize: '0.875rem' }}>
              <label style={{ display: 'flex', gap: '0.5rem', alignItems: 'baseline', overflowWrap: 'anywhere' }}>
                <input type="radio" name={`${idPrefix}-choice`} value={choice.id} checked={value === choice.id} onChange={() => onChange(choice.id)} />
                {acquisitionLine(choice)}
              </label>
            </li>
          ))}
        </ul>
      )}
      {list && list.total_count > PAGE_SIZE && (
        <div style={{ ...messageStyle, display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
          <span id={`${idPrefix}-choices-count`}>{`รายการที่ ${list.offset + 1}–${list.offset + list.items.length} จาก ${list.total_count}`}</span>
          <button type="button" id={`${idPrefix}-choices-previous`} disabled={list.offset === 0} onClick={() => turnPage(list.offset - PAGE_SIZE)} style={buttonStyle}>
            ก่อนหน้า
          </button>
          <button type="button" id={`${idPrefix}-choices-next`} disabled={!list.has_more} onClick={() => turnPage(list.offset + PAGE_SIZE)} style={buttonStyle}>
            ถัดไป
          </button>
        </div>
      )}
    </fieldset>
  );
};

/**
 * #420: the Acquisition a register form links its Assets to, found by a search and chosen from it, or none (ACQ-06). The
 * page an Acquisition's "ลงทะเบียน" opens starts with that one chosen.
 */
export const AcquisitionChoice: React.FC<AcquisitionChoiceProps> = (props) => {
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: true } } }));

  useEffect(() => () => queryClient.clear(), [queryClient]);

  return (
    <QueryClientProvider client={queryClient}>
      <AcquisitionChoiceContent {...props} />
    </QueryClientProvider>
  );
};
