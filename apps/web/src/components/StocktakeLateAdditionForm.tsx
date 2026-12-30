import React, { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { LoanSaveForm } from './LoanSaveForm';
import { BASE_UNIT_LABEL, INACTIVE_LABEL, STOCK_MATERIAL_LABEL, type StockMaterialList } from './materialFacts';
import { readJson } from './materialQueries';
import { ReasonField } from './OutstandingItemFields';
import { fieldInputStyle, fieldLabelStyle } from './ReferenceContextFields';
import { refusalProblems } from './RefusalProblems';
import { roundStateRefusal } from './StocktakeCountRefusal';
import { itemIdentityLine, LATE_ADDITION_REASON_LABEL, LATE_ADDITION_REFUSAL_NAMES, NOT_COUNTED_LABEL, type StocktakeRound } from './stocktakeFacts';
import { LATE_ADDITION_LABEL } from './verificationFacts';

type StockMaterialChoice = StockMaterialList['items'][number];

export interface StocktakeLateAdditionFormProps {
  round: StocktakeRound;
  csrfToken: string;
  // Called with the Item that joined.
  onAdded: (item: { id: string; name: string }) => Promise<void>;
  // Reads the Round again, after a refusal that says it is not open.
  onReload: () => void;
  onCancel: () => void;
  onPermissionRevoked: (statusCode?: number) => void;
}

const smallButtonStyle: React.CSSProperties = { padding: '0.25rem 0.75rem', backgroundColor: '#ffffff', color: '#1d4ed8', border: '1px solid #1d4ed8', borderRadius: '6px', fontSize: '0.875rem', whiteSpace: 'nowrap' };

const ChoiceFacts: React.FC<{ material: StockMaterialChoice }> = ({ material }) => {
  const identity = itemIdentityLine({ brand_name: material.brand?.name ?? null, model: material.model, specification: material.specification });
  return (
    <span style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
      <span style={{ fontWeight: 500, color: '#111827' }}>{material.name}</span>
      {!material.is_active && ` (${INACTIVE_LABEL})`}
      <span style={{ display: 'block', color: '#4b5563', whiteSpace: 'pre-line' }}>
        {identity !== '' && `${identity} · `}
        {BASE_UNIT_LABEL} {material.base_unit.name}
      </span>
    </span>
  );
};

/**
 * "เพิ่มเข้ารอบภายหลัง": adds any Stock Material the open Round does not hold, Inactive or not, with a reason, as it is now
 * (F014-T4, #396 R12; #392 Q3). The server decides every rule.
 */
export const StocktakeLateAdditionForm: React.FC<StocktakeLateAdditionFormProps> = ({ round, csrfToken, onAdded, onReload, onCancel, onPermissionRevoked }) => {
  const [searchInput, setSearchInput] = useState('');
  // Null before the first search.
  const [search, setSearch] = useState<string | null>(null);
  const [chosen, setChosen] = useState<StockMaterialChoice | null>(null);
  const [reason, setReason] = useState('');

  const choices = useQuery<StockMaterialList, Error & { status?: number }>({
    queryKey: ['stocktake-late-addition-choices', search],
    queryFn: ({ signal }) => {
      const query = new URLSearchParams({ limit: '25', status: 'all' });
      if (search) {
        query.set('search', search);
      }
      return readJson(`/stock-materials?${query}`, signal);
    },
    enabled: search !== null,
  });
  const refusedStatus = choices.error?.status;
  useEffect(() => {
    if (refusedStatus === 401 || refusedStatus === 403) {
      onPermissionRevoked(refusedStatus);
    }
  }, [refusedStatus]);

  const requestError = (): string | null => {
    if (chosen === null) {
      return `กรุณาเลือก${STOCK_MATERIAL_LABEL}ที่จะเพิ่ม`;
    }
    return reason.trim() === '' ? `กรุณาระบุ${LATE_ADDITION_REASON_LABEL}` : null;
  };
  const refused = (body: any): React.ReactNode =>
    body?.code === 'STOCK_MATERIAL_ALREADY_IN_ROUND' ? (
      <>
        เพิ่มไม่ได้ เพราะรอบนี้มี{STOCK_MATERIAL_LABEL}นี้อยู่แล้ว: <Link to={`/stocktake-rounds/${round.id}/items/${body.stocktake_item.id}`}>{body.stocktake_item.name}</Link>
      </>
    ) : (
      (roundStateRefusal(body, { action: 'เพิ่ม', idPrefix: 'stocktake-late', onReload }) ?? refusalProblems(body, LATE_ADDITION_REFUSAL_NAMES, 'เพิ่ม', 'stocktake-late-problems'))
    );

  return (
    <LoanSaveForm
      idPrefix="stocktake-late"
      heading={LATE_ADDITION_LABEL}
      saveUrl={`/stocktake-rounds/${round.id}/late-additions`}
      csrfToken={csrfToken}
      requestError={requestError}
      requestBody={() => ({ stock_material_id: chosen!.id, reason })}
      refusedList={refused}
      forbiddenMessage={`คุณไม่มีสิทธิ์เพิ่ม${STOCK_MATERIAL_LABEL}เข้ารอบ`}
      refusedMessage={`ไม่สามารถเพิ่ม${STOCK_MATERIAL_LABEL}เข้ารอบได้`}
      onSaved={(body) => onAdded({ id: body.stocktake_item_id, name: chosen!.name })}
      onCancel={onCancel}
      onPermissionRevoked={onPermissionRevoked}
    >
      {(isLocked) => (
        <fieldset disabled={isLocked} style={{ border: 'none', padding: 0, margin: '0 0 1rem 0', minWidth: 0 }}>
          <p id="stocktake-late-guidance" style={{ margin: '0 0 0.75rem 0', fontSize: '0.875rem', color: '#92400e' }}>
            {STOCK_MATERIAL_LABEL}จะเข้ารอบตามข้อมูลและยอดในระบบขณะนี้ เป็น “{NOT_COUNTED_LABEL}” และนำออกจากรอบไม่ได้ ระบบเก็บผู้เพิ่ม เวลา และเหตุผล
          </p>
          {chosen ? (
            <div id="stocktake-late-chosen" style={{ display: 'flex', gap: '0.5rem', alignItems: 'flex-start', marginBottom: '0.75rem', fontSize: '0.875rem' }}>
              <ChoiceFacts material={chosen} />
              <button type="button" id="stocktake-late-change" onClick={() => setChosen(null)} style={smallButtonStyle}>
                เลือกใหม่
              </button>
            </div>
          ) : (
            <div style={{ marginBottom: '0.75rem' }}>
              <label htmlFor="stocktake-late-search" style={fieldLabelStyle}>
                {STOCK_MATERIAL_LABEL}ที่จะเพิ่ม
              </label>
              <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                <input
                  id="stocktake-late-search"
                  type="search"
                  value={searchInput}
                  maxLength={500}
                  placeholder={`ค้นหาจากชื่อ${STOCK_MATERIAL_LABEL} รวมรายการที่${INACTIVE_LABEL}`}
                  onChange={(e) => setSearchInput(e.target.value)}
                  onKeyDown={(e) => {
                    // It searches, and does not save the form it is in.
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      setSearch(searchInput.trim());
                    }
                  }}
                  style={{ ...fieldInputStyle, flex: '1 1 12rem', width: 'auto', minWidth: 0 }}
                />
                <button
                  type="button"
                  id="stocktake-late-search-submit"
                  onClick={() => setSearch(searchInput.trim())}
                  style={{ padding: '0.5rem 1rem', backgroundColor: '#4b5563', color: '#ffffff', border: 'none', borderRadius: '6px', fontSize: '0.875rem' }}
                >
                  ค้นหา
                </button>
              </div>
              {choices.isFetching && (
                <div role="status" aria-busy="true" style={{ marginTop: '0.5rem', color: '#6b7280', fontSize: '0.875rem' }}>
                  กำลังค้นหา{STOCK_MATERIAL_LABEL}...
                </div>
              )}
              {choices.isError && (
                <div role="alert" id="stocktake-late-search-error" style={{ marginTop: '0.5rem', color: '#991b1b', fontSize: '0.875rem' }}>
                  ไม่สามารถค้นหา{STOCK_MATERIAL_LABEL}ได้{' '}
                  <button type="button" id="stocktake-late-search-retry" onClick={() => choices.refetch()}>
                    ลองใหม่
                  </button>
                </div>
              )}
              {choices.isSuccess && (
                <>
                  <ul id="stocktake-late-choices" style={{ listStyle: 'none', padding: 0, margin: '0.5rem 0 0 0' }}>
                    {choices.data.items.length === 0 && <li style={{ fontSize: '0.875rem', color: '#6b7280' }}>ไม่พบ{STOCK_MATERIAL_LABEL}</li>}
                    {choices.data.items.map((material) => (
                      <li key={material.id} style={{ display: 'flex', gap: '0.5rem', alignItems: 'flex-start', padding: '0.375rem 0', borderBottom: '1px solid #e5e7eb', fontSize: '0.875rem' }}>
                        <ChoiceFacts material={material} />
                        <button type="button" data-testid={`stocktake-late-choose-${material.id}`} aria-label={`เลือก ${material.name}`} onClick={() => setChosen(material)} style={smallButtonStyle}>
                          เลือก
                        </button>
                      </li>
                    ))}
                  </ul>
                  {choices.data.has_more && (
                    <p id="stocktake-late-more" style={{ fontSize: '0.875rem', color: '#6b7280', margin: '0.5rem 0 0 0' }}>
                      ยังมี{STOCK_MATERIAL_LABEL}อื่นอีก ค้นหาให้แคบลงเพื่อเลือก
                    </p>
                  )}
                </>
              )}
            </div>
          )}
          <ReasonField idPrefix="stocktake-late" label={LATE_ADDITION_REASON_LABEL} value={reason} onChange={setReason} />
        </fieldset>
      )}
    </LoanSaveForm>
  );
};
