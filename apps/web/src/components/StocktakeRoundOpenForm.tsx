import React, { useState } from 'react';
import { Link } from 'react-router';
import { CheckboxChoices } from './CheckboxChoices';
import { LoanSaveForm } from './LoanSaveForm';
import { fieldInputStyle, fieldLabelStyle } from './ReferenceContextFields';
import { refusalProblems } from './RefusalProblems';
import { thaiDate } from './assignmentFacts';
import { INACTIVE_LABEL, MATERIAL_CATEGORY_LABEL, NO_MATERIAL_CATEGORY_LABEL } from './materialFacts';
import { useMaterialCategoryList } from './materialQueries';
import {
  NO_MATERIAL_CATEGORY,
  OPEN_STOCKTAKE_ROUND_LABEL,
  STOCKTAKE_ROUND_LABEL,
  STOCKTAKE_ROUND_REFUSAL_NAMES,
  WHOLE_CATALOG_LABEL,
  type OpenStocktakeRound,
} from './stocktakeFacts';
import { FISCAL_YEAR_LABEL, roundLabel } from './verificationFacts';

export interface StocktakeRoundOpenFormProps {
  // What the label starts as; the person may enter another (#392 Q2).
  currentFiscalYear: number;
  csrfToken: string;
  onOpened: (roundId: string) => void;
  onCancel: () => void;
  onPermissionRevoked: (statusCode?: number) => void;
}

const fieldStyle: React.CSSProperties = { marginBottom: '0.75rem' };

// Why the API opened no Round, with the open one linked, or null for a refusal it words by field.
const refusedOpening = (body: any): React.ReactNode => {
  if (body?.code === 'ANOTHER_STOCKTAKE_ROUND_OPEN') {
    const openRound = body.open_round as OpenStocktakeRound;
    return (
      <>
        {OPEN_STOCKTAKE_ROUND_LABEL}ไม่ได้ เพราะมีรอบที่เปิดอยู่แล้ว: <Link to={`/stocktake-rounds/${openRound.id}`}>{roundLabel(openRound)}</Link> เริ่ม{' '}
        <time dateTime={openRound.start_date}>{thaiDate(openRound.start_date)}</time>
      </>
    );
  }
  return body?.code === 'EMPTY_STOCKTAKE_SCOPE' ? (
    <>
      {OPEN_STOCKTAKE_ROUND_LABEL}ไม่ได้ เพราะไม่มีวัสดุให้ตรวจนับใน{MATERIAL_CATEGORY_LABEL}ที่เลือก
    </>
  ) : null;
};

/**
 * "เปิดรอบตรวจนับ": opens a Stocktake Round over the whole catalog or over chosen Material Categories, ไม่มีหมวด among
 * them (F014-T1, #392 Q2, Q3). The server decides again everything this form checks, and takes the start date from its
 * own clock.
 */
export const StocktakeRoundOpenForm: React.FC<StocktakeRoundOpenFormProps> = ({ currentFiscalYear, csrfToken, onOpened, onCancel, onPermissionRevoked }) => {
  const [name, setName] = useState('');
  const [fiscalYear, setFiscalYear] = useState(String(currentFiscalYear));
  const [notes, setNotes] = useState('');
  const [categoryIds, setCategoryIds] = useState<string[]>([]);
  // An Inactive Material Category still groups the Stock Materials that have it (#175 Q21).
  const categories = useMaterialCategoryList();

  const requestError = (): string | null => {
    if (name.trim() === '') {
      return 'กรุณากรอกชื่อรอบ';
    }
    return /^[1-9]\d{3}$/.test(fiscalYear.trim()) ? null : `กรุณากรอก${FISCAL_YEAR_LABEL}เป็นปี พ.ศ. 4 หลัก`;
  };

  return (
    <LoanSaveForm
      idPrefix="stocktake-open"
      heading={OPEN_STOCKTAKE_ROUND_LABEL}
      saveUrl="/stocktake-rounds"
      csrfToken={csrfToken}
      requestError={requestError}
      requestBody={() => ({ name: name.trim(), fiscal_year: Number(fiscalYear.trim()), notes: notes.trim() || null, material_category_ids: categoryIds })}
      refusedList={(body) => refusedOpening(body) ?? refusalProblems(body, STOCKTAKE_ROUND_REFUSAL_NAMES, OPEN_STOCKTAKE_ROUND_LABEL, 'stocktake-open-problems')}
      forbiddenMessage={`คุณไม่มีสิทธิ์${OPEN_STOCKTAKE_ROUND_LABEL}`}
      refusedMessage={`ไม่สามารถ${OPEN_STOCKTAKE_ROUND_LABEL}ได้`}
      submitLabel={OPEN_STOCKTAKE_ROUND_LABEL}
      onSaved={async (body) => onOpened(body.stocktake_round_id)}
      onCancel={onCancel}
      onPermissionRevoked={onPermissionRevoked}
    >
      {(isLocked) => (
        <fieldset disabled={isLocked} style={{ border: 'none', padding: 0, margin: '0 0 1rem 0', minWidth: 0 }}>
          <div style={fieldStyle}>
            <label htmlFor="stocktake-open-name" style={fieldLabelStyle}>
              {STOCKTAKE_ROUND_REFUSAL_NAMES.fields.name}
            </label>
            <input id="stocktake-open-name" type="text" value={name} maxLength={200} onChange={(e) => setName(e.target.value)} style={fieldInputStyle} />
          </div>
          <div style={fieldStyle}>
            <label htmlFor="stocktake-open-fiscal_year" style={fieldLabelStyle}>
              {FISCAL_YEAR_LABEL} (พ.ศ.)
            </label>
            <input
              id="stocktake-open-fiscal_year"
              type="text"
              inputMode="numeric"
              value={fiscalYear}
              maxLength={4}
              onChange={(e) => setFiscalYear(e.target.value)}
              style={{ ...fieldInputStyle, maxWidth: '10rem' }}
            />
          </div>
          <div style={fieldStyle}>
            <label htmlFor="stocktake-open-notes" style={fieldLabelStyle}>
              หมายเหตุ เช่น รายชื่อคณะกรรมการ (ไม่บังคับ)
            </label>
            <textarea id="stocktake-open-notes" value={notes} maxLength={2000} rows={3} onChange={(e) => setNotes(e.target.value)} style={fieldInputStyle} />
          </div>
          <p id="stocktake-open-scope-note" style={{ margin: '0 0 0.5rem 0', fontSize: '0.875rem', color: '#4b5563' }}>
            ไม่เลือก{MATERIAL_CATEGORY_LABEL}ใดเลย หมายถึง{WHOLE_CATALOG_LABEL} {STOCKTAKE_ROUND_LABEL}ไม่รวมวัสดุที่{INACTIVE_LABEL}แล้วและไม่มีของคงเหลือ
          </p>
          {categories.isError && (
            <p role="alert" style={{ margin: '0 0 0.5rem 0', fontSize: '0.875rem', color: '#991b1b' }}>
              ไม่สามารถโหลด{MATERIAL_CATEGORY_LABEL}ได้{' '}
              <button type="button" id="stocktake-open-categories-retry" onClick={() => categories.refetch()}>
                ลองใหม่
              </button>
            </p>
          )}
          {categories.isSuccess && (
            <CheckboxChoices
              idPrefix="stocktake-open-category"
              legend={MATERIAL_CATEGORY_LABEL}
              choices={[
                ...categories.data.items.map((category) => ({ id: category.id, label: category.is_active ? category.name : `${category.name} (${INACTIVE_LABEL})` })),
                { id: NO_MATERIAL_CATEGORY, label: NO_MATERIAL_CATEGORY_LABEL },
              ]}
              chosen={categoryIds}
              onChange={setCategoryIds}
            />
          )}
        </fieldset>
      )}
    </LoanSaveForm>
  );
};
