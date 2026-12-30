import React, { useEffect, useRef, useState } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { thaiDate } from './assignmentFacts';
import { BASE_UNIT_LABEL, BRAND_LABEL, MODEL_LABEL, SPECIFICATION_LABEL, STOCK_MATERIAL_LABEL } from './materialFacts';
import { readJson } from './materialQueries';
import { COUNT_SHEET_LABEL, COUNTED_AT_LABEL, PHYSICAL_QUANTITY_LABEL, STOCKTAKE_START_DATE_LABEL, type CountSheetItem, type StocktakeRound } from './stocktakeFacts';
import { FISCAL_YEAR_LABEL } from './verificationFacts';

export interface StocktakeCountSheetProps {
  round: StocktakeRound;
  // The filters in use, as the API takes them, and as the paper says them; none for every Item.
  filters: URLSearchParams;
  filterLines: string[];
  // Reads the Round again, which tells a lost grant from an ended session.
  onPermissionRevoked: () => void;
}

interface Sheet {
  items: CountSheetItem[];
  filterLines: string[];
}

const PRINT_COUNT_SHEET = `พิมพ์${COUNT_SHEET_LABEL}`;

const COLUMNS = [STOCK_MATERIAL_LABEL, BRAND_LABEL, MODEL_LABEL, SPECIFICATION_LABEL, BASE_UNIT_LABEL, PHYSICAL_QUANTITY_LABEL, COUNTED_AT_LABEL];

// On paper, this alone: the page shows quantities the system knows, which whoever counts must not see (#392 Q19, #396 SQ1).
// It hangs from <body>, beside the page, so that one rule leaves out everything else.
const PRINT_STYLE = `.stocktake-print { display: none; }
@media print {
  @page { margin: 10mm; }
  body > :not(.stocktake-print) { display: none !important; }
  .stocktake-print { display: block; font-family: system-ui, -apple-system, sans-serif; font-size: 10pt; color: #000000; }
  .stocktake-print table { width: 100%; border-collapse: collapse; table-layout: fixed; }
  .stocktake-print th, .stocktake-print td { border: 1px solid #000000; padding: 1.5mm; text-align: left; vertical-align: top; overflow-wrap: anywhere; }
  .stocktake-print tr { break-inside: avoid; }
}`;

/**
 * "พิมพ์ใบตรวจนับ": reads every Item of the filter in use, without a quantity the system knows, and prints them with room for
 * the quantity and the time (F014-T4, #396 R8, R9). Printed without it, the paper says to use it.
 */
export const StocktakeCountSheet: React.FC<StocktakeCountSheetProps> = ({ round, filters, filterLines, onPermissionRevoked }) => {
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Ends a read whose page is gone, so that it opens no print window over another.
  const readRef = useRef<AbortController | null>(null);

  useEffect(() => {
    // The sheet is that of one press: the next print asks for its own.
    const forget = () => setSheet(null);
    window.addEventListener('afterprint', forget);
    return () => {
      window.removeEventListener('afterprint', forget);
      readRef.current?.abort();
    };
  }, []);

  // What was said of one filter is not said of the next.
  const filtersText = filters.toString();
  useEffect(() => setError(null), [filtersText]);

  const print = async () => {
    const read = new AbortController();
    readRef.current = read;
    setIsLoading(true);
    setError(null);
    let items: CountSheetItem[];
    try {
      ({ items } = await readJson(`/stocktake-rounds/${round.id}/count-sheet?${filtersText}`, read.signal));
    } catch (err) {
      setIsLoading(false);
      setError(`ไม่สามารถโหลด${COUNT_SHEET_LABEL}ได้ กรุณาลองใหม่`);
      const { status } = err as { status?: number };
      if (status === 401 || status === 403) {
        onPermissionRevoked();
      }
      return;
    }
    setIsLoading(false);
    if (items.length === 0) {
      setError('ไม่มีรายการในตัวกรองนี้ให้พิมพ์');
      return;
    }
    // On the paper before the window opens.
    flushSync(() => setSheet({ items, filterLines }));
    window.print();
  };

  return (
    <div style={{ marginBottom: '1rem' }}>
      <button
        type="button"
        id="stocktake-count-sheet-print"
        disabled={isLoading}
        onClick={() => void print()}
        style={{ padding: '0.5rem 1rem', backgroundColor: '#ffffff', color: '#1d4ed8', border: '1px solid #1d4ed8', borderRadius: '6px', fontSize: '0.875rem', fontWeight: 500 }}
      >
        {isLoading ? `กำลังโหลด${COUNT_SHEET_LABEL}...` : PRINT_COUNT_SHEET}
      </button>
      {error && (
        <p role="alert" id="stocktake-count-sheet-error" style={{ margin: '0.5rem 0 0 0', fontSize: '0.875rem', color: '#991b1b' }}>
          {error}
        </p>
      )}
      {createPortal(
        <div className="stocktake-print" id="stocktake-count-sheet">
          <style>{PRINT_STYLE}</style>
          {sheet === null ? (
            <p id="stocktake-count-sheet-guidance">กรุณากดปุ่ม “{PRINT_COUNT_SHEET}” ในหน้ารอบ เพื่อพิมพ์รายการสำหรับนับ</p>
          ) : (
            <>
              <h1 style={{ fontSize: '14pt', margin: '0 0 2mm 0' }}>{COUNT_SHEET_LABEL}</h1>
              <p id="stocktake-count-sheet-round" style={{ margin: '0 0 1mm 0', overflowWrap: 'anywhere' }}>
                {round.name} · {FISCAL_YEAR_LABEL} {round.fiscal_year} · {STOCKTAKE_START_DATE_LABEL} {thaiDate(round.start_date)}
              </p>
              <p id="stocktake-count-sheet-filters" style={{ margin: '0 0 3mm 0', overflowWrap: 'anywhere' }}>
                {sheet.filterLines.length === 0 ? 'ทุกรายการในรอบ' : `ตัวกรอง ${sheet.filterLines.join(' · ')}`} · จำนวน {sheet.items.length} รายการ
              </p>
              <table>
                <thead>
                  <tr>
                    {COLUMNS.map((column) => (
                      <th key={column} scope="col">
                        {column}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {sheet.items.map((item) => (
                    <tr key={item.id} data-testid={`stocktake-count-sheet-row-${item.id}`}>
                      <td>{item.name}</td>
                      <td>{item.brand_name}</td>
                      <td>{item.model}</td>
                      <td style={{ whiteSpace: 'pre-line' }}>{item.specification}</td>
                      <td>{item.base_unit.name}</td>
                      <td />
                      <td />
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </div>,
        document.body
      )}
    </div>
  );
};
