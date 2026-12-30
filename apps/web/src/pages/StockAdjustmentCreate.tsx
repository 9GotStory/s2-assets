import React, { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { bangkokToday, thaiDate } from '../components/assignmentFacts';
import { LoanSaveForm } from '../components/LoanSaveForm';
import { CURRENT_STOCK_LABEL, INACTIVE_LABEL, STOCK_MATERIAL_LABEL, type StockMaterialDetail, type StockMaterialList } from '../components/materialFacts';
import { readJson, useCsrfToken } from '../components/materialQueries';
import { RETURN_MATERIAL_LABEL } from '../components/materialReturnFacts';
import { fieldInputStyle, fieldLabelStyle } from '../components/ReferenceContextFields';
import { LineRefusals } from '../components/RefusalProblems';
import type { RefusalNames, RefusalProblem } from '../components/refusalText';
import {
  ADD_STOCK_ADJUSTMENT_LABEL,
  ADJUSTMENT_DATE_LABEL,
  ADJUSTMENT_DIRECTION_LABELS,
  ADJUSTMENT_REASON_LABEL,
  ADJUSTMENT_REASON_MAX_LENGTH,
  CONFIRM_ADJUSTMENT_LABEL,
  DECREASE_LABEL,
  EVIDENCE_NOTE_LABEL,
  EVIDENCE_NOTE_MAX_LENGTH,
  INCREASE_LABEL,
  STOCK_ADJUSTMENT_LABEL,
  type AdjustmentDirection,
  type StockAdjustmentList,
} from '../components/stockAdjustmentFacts';
import { AWAITING_ADJUSTMENT_LABEL, countDifferenceLine, CURRENT_COUNT_LABEL, WITH_MOVEMENT_TO_REVIEW_LABEL, type CountsToAdjust } from '../components/stocktakeFacts';
import { stockShortfallRefusal } from '../components/StockShortfallRefusal';

const CHOICES_PAGE_SIZE = 25;

const LOAD_ERRORS: Record<number, string> = {
  403: `คุณไม่มีสิทธิ์${STOCK_ADJUSTMENT_LABEL} (403 Forbidden)`,
};

// The lines fit a phone's width, as the form opens from a Stocktake Round's page (F014-T6, #398; #392 Q19); long names of
// Units scroll in the table's own box, not the page.
const headStyle: React.CSSProperties = { textAlign: 'left', padding: '0.375rem 0.25rem', fontSize: '0.8125rem', color: '#4b5563', borderBottom: '1px solid #e5e7eb' };
const cellStyle: React.CSSProperties = { padding: '0.375rem 0.25rem', fontSize: '0.875rem', color: '#111827', verticalAlign: 'top' };
const alertStyle: React.CSSProperties = { padding: '0.75rem 1rem', borderRadius: '6px', backgroundColor: '#fee2e2', color: '#991b1b', fontSize: '0.875rem', marginBottom: '1rem' };
const primaryStyle: React.CSSProperties = { padding: '0.5rem 1.25rem', backgroundColor: '#2563eb', color: '#ffffff', border: 'none', borderRadius: '6px', fontSize: '0.875rem', fontWeight: 500, cursor: 'pointer' };
const secondaryStyle: React.CSSProperties = { padding: '0.5rem 1rem', backgroundColor: '#f3f4f6', color: '#374151', border: '1px solid #d1d5db', borderRadius: '6px', fontSize: '0.875rem', textDecoration: 'none' };
const smallButtonStyle: React.CSSProperties = { padding: '0.25rem 0.75rem', backgroundColor: '#2563eb', color: '#ffffff', border: 'none', borderRadius: '6px', fontSize: '0.875rem' };

// One Adjustment Line as the entry holds it: a Stock Material, เพิ่ม or ลด once chosen, a quantity and one of its active
// Units.
interface Line {
  key: string;
  stock_material: { id: string; name: string; is_active: boolean };
  // คงเหลือ when the line was added, in its Base Unit; the server decides on today's.
  stock: string;
  // Its active Units, the Base Unit first.
  units: { unit_id: string; name: string }[];
  direction: AdjustmentDirection | '';
  quantity: string;
  unit_id: string;
  // The count it cites, with its Count Difference in words and whether it has a Movement to Review (#414), for a line filled
  // in from one (F014-T6, #398 R14).
  cited_count?: { id: string; difference: string; has_movement_to_review: boolean };
}

// What "ปรับยอดวัสดุ" on a Stocktake Round's page chose, as the form's history entry keeps it (#398 R17).
interface FromCounts {
  roundId: string;
  itemIds: string[];
}

// One line an Item: ลด for ขาด and เพิ่ม for เกิน, by the Count Difference in the Base Unit (#398 R14).
const linesFrom = ({ items }: CountsToAdjust): Line[] =>
  items.map((item) => {
    const [base] = item.units;
    const isShort = item.count_difference.startsWith('-');
    return {
      key: crypto.randomUUID(),
      stock_material: item.stock_material,
      stock: stockOf(item, base.name),
      units: item.units,
      direction: isShort ? 'DECREASE' : 'INCREASE',
      quantity: isShort ? item.count_difference.slice(1) : item.count_difference,
      unit_id: base.unit_id,
      cited_count: { id: item.count_revision_id, difference: countDifferenceLine(item.count_difference, base.name), has_movement_to_review: item.has_movement_to_review },
    };
  });

const lineBorder = '1px solid #f3f4f6';

// The row of a line, and under it, as wide as the table for a phone's sake, that the count it cites has a Movement to
// Review, which stops nothing (#414).
const LineRows: React.FC<{ line: Line; testId: string; reviewTestId: string; columns: number; children: React.ReactNode }> = ({ line, testId, reviewTestId, columns, children }) => {
  const isToReview = line.cited_count?.has_movement_to_review === true;
  return (
    <>
      <tr data-testid={testId} style={{ borderBottom: isToReview ? 'none' : lineBorder }}>
        {children}
      </tr>
      {isToReview && (
        <tr style={{ borderBottom: lineBorder }}>
          <td colSpan={columns} data-testid={reviewTestId} style={{ ...cellStyle, paddingTop: 0, fontSize: '0.8125rem', color: '#92400e' }}>
            {WITH_MOVEMENT_TO_REVIEW_LABEL} กรุณาตรวจสอบก่อนยืนยัน
          </td>
        </tr>
      )}
    </>
  );
};

// A Stock Material as its line, its choice and the summary name it: "(หยุดใช้)" while Inactive, which a Stock Adjustment
// accepts (#332 Q12).
const nameOf = (material: { name: string; is_active: boolean }): string => `${material.name}${material.is_active ? '' : ` (${INACTIVE_LABEL})`}`;

// คงเหลือ of a Stock Material in its Base Unit; one with no Stock Movement has none.
const stockOf = (material: { current_stock: string | null }, baseName: string): string => `${CURRENT_STOCK_LABEL} ${material.current_stock ?? '0'} ${baseName}`;

// #371: what the form calls the fields a refusal names; one of a line shows on that line, so it names no line.
const REFUSAL_NAMES: RefusalNames = {
  fields: {
    adjustment_date: ADJUSTMENT_DATE_LABEL,
    reason: ADJUSTMENT_REASON_LABEL,
    evidence_note: EVIDENCE_NOTE_LABEL,
    quantity: 'จำนวน',
    count_revision_id: CURRENT_COUNT_LABEL,
  },
  line: () => '',
  record: STOCK_ADJUSTMENT_LABEL,
};

const StockAdjustmentCreateContent: React.FC = () => {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  // "ปรับยอดวัสดุ" on a Stock Material's page opens the form with that Stock Material as its first line.
  const firstStockMaterial = params.get('stock_material_id');
  // "ปรับยอดวัสดุ" on a Stocktake Round's page opens it with the Items chosen there; a reload keeps them (#398 R16, R17).
  const fromCounts = (useLocation().state as { fromCounts?: FromCounts } | null)?.fromCounts;
  const [step, setStep] = useState<'entry' | 'summary'>('entry');
  const [adjustmentDate, setAdjustmentDate] = useState(bangkokToday);
  const [reason, setReason] = useState('');
  const [evidenceNote, setEvidenceNote] = useState('');
  const [lines, setLines] = useState<Line[]>([]);
  const [searchInput, setSearchInput] = useState('');
  // Null lists what a Stock Adjustment most often names; a search looks through every Stock Material (as #335 SQ2).
  const [search, setSearch] = useState<string | null>(null);
  const [entryError, setEntryError] = useState<string | null>(null);
  const [addError, setAddError] = useState<string | null>(null);
  // A refusal's problems: a line's by its key, the others above the entry.
  const [lineProblems, setLineProblems] = useState<Record<string, RefusalProblem[]>>({});
  const [otherProblems, setOtherProblems] = useState<RefusalProblem[]>([]);
  const sentRef = useRef<Line[]>([]);

  // Whether the reader may record one: the list's can_record, failing closed.
  const grant = useQuery<StockAdjustmentList, Error & { status?: number }>({
    queryKey: ['stock-adjustment-grant'],
    queryFn: ({ signal }) => readJson('/stock-adjustments?limit=1', signal),
  });
  // A failed read again keeps its last data: the grant holds only while the last read succeeded (fails closed).
  const mayRecord = grant.isSuccess && grant.data.can_record;
  // The counts of the chosen Items as they are now; once read, the lines are the person's to change (#398 R13, R16).
  const counts = useQuery<CountsToAdjust, Error & { status?: number }>({
    queryKey: ['counts-to-adjust', fromCounts],
    queryFn: ({ signal }) => readJson(`/stocktake-rounds/${encodeURIComponent(fromCounts!.roundId)}/counts-to-adjust?item_ids=${fromCounts!.itemIds.map(encodeURIComponent).join(',')}`, signal),
    enabled: mayRecord && fromCounts !== undefined,
    staleTime: Infinity,
  });
  const [isFilledIn, setIsFilledIn] = useState(fromCounts === undefined);
  useEffect(() => {
    if (counts.data === undefined) {
      return;
    }
    // With none left to adjust the form opens empty (#398 R15).
    if (counts.data.items.length > 0) {
      setLines(linesFrom(counts.data));
      setAdjustmentDate(counts.data.items.map((item) => item.counted_on).sort().at(-1)!);
      setReason(`ผลตรวจนับ ${counts.data.stocktake_round.name}`);
    }
    setIsFilledIn(true);
  }, [counts.data]);

  const isSignedOut = grant.error?.status === 401 || counts.error?.status === 401;
  useEffect(() => {
    if (isSignedOut) {
      navigate('/login', { replace: true });
    }
  }, [isSignedOut, navigate]);
  const session = useCsrfToken(mayRecord);
  const csrfToken = session.data ?? null;

  const choices = useQuery<StockMaterialList, Error & { status?: number }>({
    queryKey: ['stock-adjustment-stock-material-choices', search],
    queryFn: ({ signal }) => {
      const query = new URLSearchParams({ limit: String(CHOICES_PAGE_SIZE) });
      if (search === null || search.trim() === '') {
        // Every Active Stock Material and each Inactive one with stock left (as #335 SQ2).
        query.set('status', 'active_or_in_stock');
      } else {
        query.set('status', 'all');
        query.set('search', search.trim());
      }
      return readJson(`/stock-materials?${query}`, signal);
    },
    enabled: mayRecord,
  });

  // A Stock Material added as a new line, in its Base Unit, which is always active (#175), with เพิ่ม or ลด yet to be
  // chosen. A Stock Adjustment names each Stock Material once, so one already on a line is not added again.
  const addLine = async (materialId: string) => {
    setAddError(null);
    try {
      const material: StockMaterialDetail = await readJson(`/stock-materials/${encodeURIComponent(materialId)}`, new AbortController().signal);
      const active = material.units.filter((unit) => unit.is_active);
      const base = active.find((unit) => unit.is_base)!;
      const units = [base, ...active.filter((unit) => !unit.is_base)].map(({ unit_id, name }) => ({ unit_id, name }));
      setLines((current) =>
        current.some((line) => line.stock_material.id === material.id)
          ? current
          : [
              ...current,
              {
                key: crypto.randomUUID(),
                stock_material: { id: material.id, name: material.name, is_active: material.is_active },
                stock: stockOf(material, base.name),
                units,
                direction: '',
                quantity: '',
                unit_id: base.unit_id,
              },
            ]
      );
    } catch {
      setAddError(`ไม่สามารถโหลดหน่วยนับของ${STOCK_MATERIAL_LABEL}ได้ กรุณาลองใหม่`);
    }
  };

  // Once, when the form opens: a second run adds nothing, as a Stock Material goes on one line only.
  useEffect(() => {
    if (firstStockMaterial !== null) {
      void addLine(firstStockMaterial);
    }
  }, []);

  const changeLine = (key: string, change: Partial<Line>) => setLines((current) => current.map((line) => (line.key === key ? { ...line, ...change } : line)));

  const toSummary = (e: React.FormEvent) => {
    e.preventDefault();
    if (adjustmentDate === '') {
      setEntryError(`กรุณากรอก${ADJUSTMENT_DATE_LABEL}`);
      return;
    }
    if (reason.trim() === '') {
      setEntryError(`กรุณากรอก${ADJUSTMENT_REASON_LABEL}`);
      return;
    }
    if (lines.length === 0) {
      setEntryError(`กรุณาเพิ่ม${STOCK_MATERIAL_LABEL}ที่จะปรับยอดอย่างน้อยหนึ่งรายการ`);
      return;
    }
    if (lines.some((line) => line.direction === '')) {
      setEntryError(`กรุณาเลือก${INCREASE_LABEL}หรือ${DECREASE_LABEL}ทุกรายการ`);
      return;
    }
    if (lines.some((line) => line.quantity.trim() === '')) {
      setEntryError('กรุณากรอกจำนวนทุกรายการ');
      return;
    }
    setEntryError(null);
    setStep('summary');
  };

  // Called once per send: it also clears the problems and remembers which line went where.
  const requestBody = (): Record<string, unknown> => {
    setLineProblems({});
    setOtherProblems([]);
    sentRef.current = lines;
    return {
      // The server trims the reason and the evidence note, and keeps a blank evidence note as absent (P8).
      adjustment_date: adjustmentDate,
      reason,
      evidence_note: evidenceNote,
      lines: lines.map((line) => ({
        stock_material_id: line.stock_material.id,
        direction: line.direction,
        quantity: line.quantity,
        unit_id: line.unit_id,
        count_revision_id: line.cited_count?.id ?? null,
      })),
    };
  };

  // A refusal names each problem by its field, NOT_ADJUSTABLE every one at once and one before any lock its own alone
  // (#371 R2): one of a line shows on that line, here and back on the entry, the others above the summary;
  // INSUFFICIENT_STOCK lists คงเหลือ and the shortfall.
  const refusedList = (body: any): React.ReactNode => {
    if (!Array.isArray(body?.problems)) {
      return stockShortfallRefusal(body, 'stock-adjustment-shortfalls');
    }
    const byLine: Record<string, RefusalProblem[]> = {};
    const others: RefusalProblem[] = [];
    for (const problem of body.problems as RefusalProblem[]) {
      const at = /^lines\[(\d+)\]/.exec(problem.field ?? '');
      const line = at === null ? undefined : sentRef.current[Number(at[1])];
      if (line === undefined) {
        others.push(problem);
      } else {
        // A line has one problem at most: the first it meets (#340 R2).
        byLine[line.key] = [problem];
      }
    }
    setLineProblems(byLine);
    setOtherProblems(others);
    return (
      <>
        <p style={{ margin: 0 }}>ยังบันทึกการ{STOCK_ADJUSTMENT_LABEL}ไม่ได้ กรุณากด "แก้ไข" แล้วแก้ตามที่ระบุ</p>
        <LineRefusals problems={others} names={REFUSAL_NAMES} testId="stock-adjustment-problems" />
      </>
    );
  };

  // A Stock Material already on a line is not offered again.
  const notOnALine = (material: { id: string }): boolean => !lines.some((line) => line.stock_material.id === material.id);

  return (
    <main style={{ minHeight: '100vh', backgroundColor: '#f3f4f6', padding: '1rem', fontFamily: 'system-ui, -apple-system, sans-serif', boxSizing: 'border-box' }}>
      <div style={{ maxWidth: '1000px', margin: '0 auto', backgroundColor: '#ffffff', borderRadius: '8px', boxShadow: '0 1px 3px 0 rgba(0, 0, 0, 0.1)', padding: '1.25rem', boxSizing: 'border-box' }}>
        <Link to="/stock-adjustments" id="back-stock-adjustment-list-link" style={{ color: '#4b5563', textDecoration: 'none', fontSize: '0.875rem', fontWeight: 500 }}>
          ← กลับสู่{STOCK_ADJUSTMENT_LABEL}
        </Link>
        <h1 style={{ fontSize: '1.5rem', fontWeight: 700, color: '#111827', margin: '1rem 0 1.5rem 0' }}>{ADD_STOCK_ADJUSTMENT_LABEL}</h1>

        {grant.isPending && (
          <div role="status" aria-busy="true" style={{ padding: '2rem', textAlign: 'center', color: '#6b7280', fontSize: '0.875rem' }}>
            กำลังโหลด...
          </div>
        )}
        {grant.isError && (
          <div role="alert" id="stock-adjustment-error" style={alertStyle}>
            {LOAD_ERRORS[Number(grant.error.status)] ?? `เกิดข้อผิดพลาดในการโหลดข้อมูล${STOCK_ADJUSTMENT_LABEL}`}
          </div>
        )}
        {grant.isSuccess && !mayRecord && (
          <div role="alert" id="stock-adjustment-forbidden" style={alertStyle}>
            คุณไม่มีสิทธิ์{STOCK_ADJUSTMENT_LABEL}
          </div>
        )}

        {counts.isLoading && (
          <div role="status" aria-busy="true" style={{ padding: '2rem', textAlign: 'center', color: '#6b7280', fontSize: '0.875rem' }}>
            กำลังโหลด{CURRENT_COUNT_LABEL}...
          </div>
        )}
        {counts.isError && (
          <div role="alert" id="stock-adjustment-counts-error" style={alertStyle}>
            เกิดข้อผิดพลาดในการโหลด{CURRENT_COUNT_LABEL}{' '}
            <button type="button" id="stock-adjustment-counts-retry" onClick={() => counts.refetch()}>
              ลองใหม่
            </button>
          </div>
        )}

        {mayRecord && isFilledIn && step === 'entry' && (
          <form id="stock-adjustment-entry" noValidate onSubmit={toSummary}>
            {counts.data && (
              <p id="stock-adjustment-from-round" style={{ margin: '0 0 1rem 0', fontSize: '0.875rem', color: '#4b5563', overflowWrap: 'anywhere' }}>
                จาก{CURRENT_COUNT_LABEL}{' '}
                <Link to={`/stocktake-rounds/${counts.data.stocktake_round.id}`} style={{ color: '#2563eb', textDecoration: 'underline' }}>
                  {counts.data.stocktake_round.name}
                </Link>
              </p>
            )}
            {counts.data && counts.data.left_out.length > 0 && (
              <div role="status" id="stock-adjustment-left-out" style={{ padding: '0.75rem 1rem', marginBottom: '1rem', borderRadius: '6px', backgroundColor: '#fef3c7', color: '#92400e', fontSize: '0.875rem', overflowWrap: 'anywhere' }}>
                รายการที่เลือกซึ่งไม่มี{CURRENT_COUNT_LABEL}ที่{AWAITING_ADJUSTMENT_LABEL}แล้ว จึงไม่ได้กรอกให้: {counts.data.left_out.map(({ name }) => name).join(', ')}
              </div>
            )}
            {/* #332 story 76 (MADJ-04): what a Stock Adjustment is not for, before anything is typed. */}
            <div id="stock-adjustment-guidance" style={{ padding: '0.75rem 1rem', marginBottom: '1rem', borderRadius: '6px', backgroundColor: '#eff6ff', color: '#1e3a8a', fontSize: '0.875rem' }}>
              <p style={{ margin: 0 }}>ถ้ารู้ว่ารายการใดบันทึกผิด ให้แก้รายการนั้น</p>
              <p style={{ margin: '0.25rem 0 0 0' }}>ถ้าเป็นของที่ผู้ใช้นำมาคืน ให้{RETURN_MATERIAL_LABEL}</p>
            </div>
            {entryError !== null && (
              <div role="alert" id="stock-adjustment-entry-error" style={alertStyle}>
                {entryError}
              </div>
            )}
            <LineRefusals problems={otherProblems} names={REFUSAL_NAMES} testId="stock-adjustment-entry-problems" />

            <div style={{ display: 'grid', gap: '0.75rem', marginBottom: '1rem', maxWidth: '32rem' }}>
              <div>
                <label htmlFor="stock-adjustment-date" style={fieldLabelStyle}>
                  {ADJUSTMENT_DATE_LABEL}
                </label>
                <input id="stock-adjustment-date" type="date" value={adjustmentDate} max={bangkokToday()} onChange={(e) => setAdjustmentDate(e.target.value)} style={fieldInputStyle} />
              </div>
              <div>
                <label htmlFor="stock-adjustment-reason" style={fieldLabelStyle}>
                  {ADJUSTMENT_REASON_LABEL}
                </label>
                <textarea id="stock-adjustment-reason" value={reason} maxLength={ADJUSTMENT_REASON_MAX_LENGTH} rows={3} onChange={(e) => setReason(e.target.value)} style={fieldInputStyle} />
              </div>
              <div>
                <label htmlFor="stock-adjustment-evidence-note" style={fieldLabelStyle}>
                  {EVIDENCE_NOTE_LABEL} (ไม่บังคับ)
                </label>
                <textarea
                  id="stock-adjustment-evidence-note"
                  value={evidenceNote}
                  maxLength={EVIDENCE_NOTE_MAX_LENGTH}
                  rows={2}
                  onChange={(e) => setEvidenceNote(e.target.value)}
                  style={fieldInputStyle}
                />
              </div>
            </div>

            {lines.length > 0 && (
              <div id="stock-adjustment-lines-box" style={{ overflowX: 'auto', marginBottom: '1rem' }}>
                <table id="stock-adjustment-lines-entry" style={{ width: '100%', borderCollapse: 'collapse' }}>
                  <thead>
                    <tr>
                      <th style={headStyle}>{STOCK_MATERIAL_LABEL}</th>
                      <th style={headStyle}>{`${INCREASE_LABEL}/${DECREASE_LABEL}`}</th>
                      <th style={headStyle}>จำนวน</th>
                      <th style={headStyle} aria-label="ลบรายการ" />
                    </tr>
                  </thead>
                  <tbody>
                    {lines.map((line, index) => (
                      <LineRows key={line.key} line={line} testId={`adjustment-line-${index}`} reviewTestId={`adjustment-line-review-${index}`} columns={4}>
                        <td style={cellStyle}>
                          {nameOf(line.stock_material)}
                          <div data-testid={`adjustment-line-stock-${index}`} style={{ fontSize: '0.8125rem', color: '#4b5563' }}>
                            {line.stock}
                          </div>
                          {line.cited_count && (
                            <div data-testid={`adjustment-line-count-${index}`} style={{ fontSize: '0.8125rem', color: '#4b5563' }}>
                              จาก{CURRENT_COUNT_LABEL}: {line.cited_count.difference}
                            </div>
                          )}
                        </td>
                        <td style={cellStyle}>
                          <select
                            id={`adjustment-line-direction-${index}`}
                            aria-label={`${INCREASE_LABEL}หรือ${DECREASE_LABEL} ${line.stock_material.name}`}
                            value={line.direction}
                            onChange={(e) => changeLine(line.key, { direction: e.target.value as AdjustmentDirection | '' })}
                            style={{ ...fieldInputStyle, width: 'auto' }}
                          >
                            <option value="">เลือก</option>
                            <option value="INCREASE">{ADJUSTMENT_DIRECTION_LABELS.INCREASE}</option>
                            <option value="DECREASE">{ADJUSTMENT_DIRECTION_LABELS.DECREASE}</option>
                          </select>
                        </td>
                        <td style={cellStyle}>
                          <input
                            id={`adjustment-line-quantity-${index}`}
                            type="text"
                            inputMode="decimal"
                            aria-label={`จำนวน ${line.stock_material.name}`}
                            value={line.quantity}
                            onChange={(e) => changeLine(line.key, { quantity: e.target.value })}
                            style={{ ...fieldInputStyle, width: '6rem' }}
                          />{' '}
                          <select
                            id={`adjustment-line-unit-${index}`}
                            aria-label={`หน่วยนับ ${line.stock_material.name}`}
                            value={line.unit_id}
                            onChange={(e) => changeLine(line.key, { unit_id: e.target.value })}
                            style={{ ...fieldInputStyle, width: 'auto' }}
                          >
                            {line.units.map((unit) => (
                              <option key={unit.unit_id} value={unit.unit_id}>
                                {unit.name}
                              </option>
                            ))}
                          </select>
                          <LineRefusals problems={lineProblems[line.key]} names={REFUSAL_NAMES} testId={`adjustment-line-problems-${index}`} />
                        </td>
                        <td style={cellStyle}>
                          <button
                            type="button"
                            id={`adjustment-line-remove-${index}`}
                            aria-label={`ลบ ${line.stock_material.name}`}
                            onClick={() => setLines((current) => current.filter(({ key }) => key !== line.key))}
                            style={{ ...secondaryStyle, padding: '0.5rem' }}
                          >
                            ลบ
                          </button>
                        </td>
                      </LineRows>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {/* At most 200 lines (P8): the server refuses more with 400. */}
            <div style={{ marginBottom: '1rem', padding: '0.75rem', backgroundColor: '#f9fafb', borderRadius: '6px' }}>
              <label htmlFor="stock-adjustment-stock-material-search" style={fieldLabelStyle}>
                เพิ่ม{STOCK_MATERIAL_LABEL}
              </label>
              <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
                <input
                  id="stock-adjustment-stock-material-search"
                  type="search"
                  value={searchInput}
                  maxLength={500}
                  placeholder={`ค้นหาจากชื่อ${STOCK_MATERIAL_LABEL} รวมรายการที่${INACTIVE_LABEL}`}
                  onChange={(e) => setSearchInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      setSearch(searchInput);
                    }
                  }}
                  style={{ ...fieldInputStyle, flex: '1 1 14rem', width: 'auto' }}
                />
                <button
                  type="button"
                  id="stock-adjustment-stock-material-search-submit"
                  onClick={() => setSearch(searchInput)}
                  style={{ padding: '0.5rem 1rem', backgroundColor: '#4b5563', color: '#ffffff', border: 'none', borderRadius: '6px', fontSize: '0.875rem' }}
                >
                  ค้นหา
                </button>
              </div>
              {addError && (
                <div role="alert" data-testid="stock-adjustment-add-error" style={{ marginTop: '0.5rem', color: '#991b1b', fontSize: '0.875rem' }}>
                  {addError}
                </div>
              )}
              {choices.isError && (
                <div role="alert" id="stock-adjustment-search-error" style={{ marginTop: '0.5rem', color: '#991b1b', fontSize: '0.875rem' }}>
                  ไม่สามารถค้นหา{STOCK_MATERIAL_LABEL}ได้
                </div>
              )}
              {choices.data && (
                <>
                  <ul id="stock-adjustment-stock-material-choices" style={{ listStyle: 'none', padding: 0, margin: '0.5rem 0 0 0' }}>
                    {choices.data.items.length === 0 && <li style={{ fontSize: '0.875rem', color: '#6b7280' }}>ไม่พบ{STOCK_MATERIAL_LABEL}</li>}
                    {choices.data.items.filter(notOnALine).map((material) => (
                      <li key={material.id} style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', padding: '0.25rem 0', fontSize: '0.875rem' }}>
                        <span style={{ flex: 1 }}>
                          {nameOf(material)} <span style={{ color: '#4b5563' }}>({stockOf(material, material.base_unit.name)})</span>
                        </span>
                        <button type="button" data-testid={`stock-adjustment-choose-${material.id}`} onClick={() => void addLine(material.id)} style={smallButtonStyle}>
                          เพิ่ม
                        </button>
                      </li>
                    ))}
                  </ul>
                  {/* The read brings 25 at most: the others are found by a search (#340 decision 7955817930, RQ2). */}
                  {choices.data.has_more && (
                    <p id="stock-adjustment-stock-material-more" style={{ fontSize: '0.875rem', color: '#6b7280', margin: '0.5rem 0 0 0' }}>
                      ยังมี{STOCK_MATERIAL_LABEL}อื่นอีก ค้นหาเพื่อเลือก
                    </p>
                  )}
                </>
              )}
            </div>

            <div style={{ display: 'flex', gap: '0.75rem', alignItems: 'center' }}>
              <button type="submit" id="stock-adjustment-review" style={primaryStyle}>
                ตรวจสอบก่อนยืนยัน
              </button>
              <Link to="/stock-adjustments" id="stock-adjustment-leave" style={secondaryStyle}>
                ยกเลิก
              </Link>
            </div>
          </form>
        )}

        {/* The summary waits for the token: a save sent without it is refused as if the grant were gone (#135). */}
        {mayRecord && step === 'summary' && csrfToken !== null && (
          <LoanSaveForm
            idPrefix="stock-adjustment"
            heading={`สรุปการ${STOCK_ADJUSTMENT_LABEL}`}
            saveUrl="/stock-adjustments"
            csrfToken={csrfToken}
            requestError={() => null}
            requestBody={requestBody}
            refusedList={refusedList}
            forbiddenMessage={`คุณไม่มีสิทธิ์${STOCK_ADJUSTMENT_LABEL}`}
            refusedMessage={`ไม่สามารถบันทึกการ${STOCK_ADJUSTMENT_LABEL}นี้ได้`}
            submitLabel={CONFIRM_ADJUSTMENT_LABEL}
            dismissLabel="แก้ไข"
            // Saved, it lands on the new Stock Adjustment's page, with a notice that it was saved.
            onSaved={async (body) => {
              navigate(`/stock-adjustments/${body.stock_adjustment_id}`, { state: { saved: true } });
            }}
            onCancel={() => setStep('entry')}
            onPermissionRevoked={() => void grant.refetch()}
          >
            {() => (
              <>
                <dl style={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '0.375rem 1rem', margin: '0 0 1rem 0', fontSize: '0.875rem' }}>
                  <dt style={{ fontWeight: 500, color: '#4b5563' }}>{ADJUSTMENT_DATE_LABEL}</dt>
                  <dd id="stock-adjustment-summary-date" style={{ margin: 0 }}>
                    {thaiDate(adjustmentDate)}
                  </dd>
                  <dt style={{ fontWeight: 500, color: '#4b5563' }}>{ADJUSTMENT_REASON_LABEL}</dt>
                  <dd id="stock-adjustment-summary-reason" style={{ margin: 0, whiteSpace: 'pre-line' }}>
                    {reason.trim()}
                  </dd>
                  <dt style={{ fontWeight: 500, color: '#4b5563' }}>{EVIDENCE_NOTE_LABEL}</dt>
                  <dd id="stock-adjustment-summary-evidence-note" style={{ margin: 0, whiteSpace: 'pre-line' }}>
                    {evidenceNote.trim() || '-'}
                  </dd>
                </dl>
                <table id="stock-adjustment-summary" style={{ width: '100%', borderCollapse: 'collapse', marginBottom: '1rem' }}>
                  <thead>
                    <tr>
                      <th style={headStyle}>{STOCK_MATERIAL_LABEL}</th>
                      <th style={headStyle}>{`${INCREASE_LABEL}/${DECREASE_LABEL}`}</th>
                      <th style={headStyle}>จำนวน</th>
                    </tr>
                  </thead>
                  <tbody>
                    {lines.map((line, index) => (
                      <LineRows key={line.key} line={line} testId={`adjustment-summary-line-${index}`} reviewTestId={`adjustment-summary-review-${index}`} columns={3}>
                        <td style={cellStyle}>
                          {nameOf(line.stock_material)}
                          {line.cited_count && (
                            <div data-testid={`adjustment-summary-count-${index}`} style={{ fontSize: '0.8125rem', color: '#4b5563' }}>
                              จาก{CURRENT_COUNT_LABEL}: {line.cited_count.difference}
                            </div>
                          )}
                        </td>
                        {/* The entry stops a line with neither, so each has one here. */}
                        <td style={cellStyle}>{ADJUSTMENT_DIRECTION_LABELS[line.direction as AdjustmentDirection]}</td>
                        <td style={cellStyle}>
                          {line.quantity} {line.units.find(({ unit_id }) => unit_id === line.unit_id)?.name}
                          <LineRefusals problems={lineProblems[line.key]} names={REFUSAL_NAMES} testId={`adjustment-summary-problems-${index}`} />
                        </td>
                      </LineRows>
                    ))}
                  </tbody>
                </table>
              </>
            )}
          </LoanSaveForm>
        )}
      </div>
    </main>
  );
};

/**
 * F013-T8 (#340 R14): "เพิ่มรายการปรับยอดวัสดุ", a Stock Adjustment: its วันที่ปรับยอด, reason and evidence note, and each
 * Stock Material that is more or less than the records say, เพิ่ม or ลด, in one of its active Units; a summary, then
 * "ยืนยันการปรับยอด", then the new Stock Adjustment's page. For a holder of material:manage, as the list's can_record
 * says; it fails closed (#332 Q8, Q17, P7; story 76). F014-T6 (#398): opened from a Stocktake Round, it is filled in from
 * the counts chosen there, each cited by its line, and stays the person's to change.
 */
export const StockAdjustmentCreate: React.FC = () => {
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } }));

  useEffect(() => () => queryClient.clear(), [queryClient]);

  return (
    <QueryClientProvider client={queryClient}>
      <StockAdjustmentCreateContent />
    </QueryClientProvider>
  );
};
