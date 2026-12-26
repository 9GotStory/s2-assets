import React, { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { bangkokToday, thaiDate } from '../components/assignmentFacts';
import { LoanSaveForm } from '../components/LoanSaveForm';
import { INACTIVE_LABEL, STOCK_MATERIAL_LABEL, type StockMaterialDetail, type StockMaterialList } from '../components/materialFacts';
import { readJson, useCsrfToken } from '../components/materialQueries';
import {
  CONFIRM_RETURN_LABEL,
  RETURN_DATE_LABEL,
  RETURN_MATERIAL_LABEL,
  RETURN_NOTE_MAX_LENGTH,
  RETURN_SOURCE_LABEL,
  RETURN_SOURCE_MAX_LENGTH,
  RETURN_WITHOUT_REQUEST_LABEL,
  RETURNED_BY_NAME_LABEL,
  RETURNED_BY_NAME_MAX_LENGTH,
  UNUSABLE_LABEL,
  USABLE_LABEL,
  type MaterialReturnList,
} from '../components/materialReturnFacts';
import { fieldInputStyle, fieldLabelStyle } from '../components/ReferenceContextFields';
import { LineRefusals, RefusalItems } from '../components/RefusalProblems';
import type { RefusalNames, RefusalProblem } from '../components/refusalText';

const CHOICES_PAGE_SIZE = 25;

const LOAD_ERRORS: Record<number, string> = {
  403: `คุณไม่มีสิทธิ์${RETURN_WITHOUT_REQUEST_LABEL} (403 Forbidden)`,
};

const headStyle: React.CSSProperties = { textAlign: 'left', padding: '0.375rem 0.5rem', fontSize: '0.8125rem', color: '#4b5563', borderBottom: '1px solid #e5e7eb' };
const cellStyle: React.CSSProperties = { padding: '0.375rem 0.5rem', fontSize: '0.875rem', color: '#111827', verticalAlign: 'top' };
const alertStyle: React.CSSProperties = { padding: '0.75rem 1rem', borderRadius: '6px', backgroundColor: '#fee2e2', color: '#991b1b', fontSize: '0.875rem', marginBottom: '1rem' };
const primaryStyle: React.CSSProperties = { padding: '0.5rem 1.25rem', backgroundColor: '#2563eb', color: '#ffffff', border: 'none', borderRadius: '6px', fontSize: '0.875rem', fontWeight: 500, cursor: 'pointer' };
const secondaryStyle: React.CSSProperties = { padding: '0.5rem 1rem', backgroundColor: '#f3f4f6', color: '#374151', border: '1px solid #d1d5db', borderRadius: '6px', fontSize: '0.875rem', textDecoration: 'none' };
const smallButtonStyle: React.CSSProperties = { padding: '0.25rem 0.75rem', backgroundColor: '#2563eb', color: '#ffffff', border: 'none', borderRadius: '6px', fontSize: '0.875rem' };

// One line as the entry holds it: a Stock Material, Usable or not, a quantity and one of its active Units.
interface Line {
  key: string;
  stock_material: { id: string; name: string; is_active: boolean };
  // Its active Units, the Base Unit first (#335 R14).
  units: { unit_id: string; name: string }[];
  is_usable: boolean;
  quantity: string;
  unit_id: string;
}

// A Stock Material as its line and the summary name it: "(หยุดใช้)" while Inactive, which a Material Return accepts (Q12).
const nameOf = (material: { name: string; is_active: boolean }): string => `${material.name}${material.is_active ? '' : ` (${INACTIVE_LABEL})`}`;

// #371: what the form calls the fields a refusal names; one of a line shows on that line, so it names no line.
const REFUSAL_NAMES: RefusalNames = {
  fields: {
    source_note: RETURN_SOURCE_LABEL,
    return_date: RETURN_DATE_LABEL,
    returned_by_name: RETURNED_BY_NAME_LABEL,
    note: 'หมายเหตุ',
    quantity: 'จำนวนที่รับคืน',
  },
  line: () => '',
  record: RETURN_MATERIAL_LABEL,
};

const MaterialReturnWithoutRequestContent: React.FC = () => {
  const navigate = useNavigate();
  const [step, setStep] = useState<'entry' | 'summary'>('entry');
  const [sourceNote, setSourceNote] = useState('');
  const [returnDate, setReturnDate] = useState(bangkokToday);
  const [returnedBy, setReturnedBy] = useState('');
  const [note, setNote] = useState('');
  const [lines, setLines] = useState<Line[]>([]);
  const [searchInput, setSearchInput] = useState('');
  // Null lists what a Material Return most often names; a search looks through every Stock Material (#335 SQ2).
  const [search, setSearch] = useState<string | null>(null);
  const [entryError, setEntryError] = useState<string | null>(null);
  const [addError, setAddError] = useState<string | null>(null);
  // A refusal's problems: a line's by its key, the others above the entry (#333 SQ2).
  const [lineProblems, setLineProblems] = useState<Record<string, RefusalProblem[]>>({});
  const [otherProblems, setOtherProblems] = useState<RefusalProblem[]>([]);
  const sentRef = useRef<Line[]>([]);

  // Whether the reader may record one: the list's can_record, failing closed (#335 R14).
  const grant = useQuery<MaterialReturnList, Error & { status?: number }>({
    queryKey: ['material-return-without-request-grant'],
    queryFn: ({ signal }) => readJson('/material-returns?limit=1', signal),
  });
  const isSignedOut = grant.error?.status === 401;
  useEffect(() => {
    if (isSignedOut) {
      navigate('/login', { replace: true });
    }
  }, [isSignedOut, navigate]);
  // A failed read again keeps its last data: the grant holds only while the last read succeeded (fails closed).
  const mayRecord = grant.isSuccess && grant.data.can_record;
  const session = useCsrfToken(mayRecord);
  const csrfToken = session.data ?? null;

  const choices = useQuery<StockMaterialList, Error & { status?: number }>({
    queryKey: ['material-return-stock-material-choices', search],
    queryFn: ({ signal }) => {
      const query = new URLSearchParams({ limit: String(CHOICES_PAGE_SIZE) });
      if (search === null || search.trim() === '') {
        // Every Active Stock Material and each Inactive one with stock left (#335 SQ2).
        query.set('status', 'active_or_in_stock');
      } else {
        query.set('status', 'all');
        query.set('search', search.trim());
      }
      return readJson(`/stock-materials?${query}`, signal);
    },
    enabled: mayRecord,
  });

  // A Stock Material added as a new line, ใช้ต่อได้, in its Base Unit, which is always active (#175).
  const addLine = async (materialId: string) => {
    setAddError(null);
    try {
      const material: StockMaterialDetail = await readJson(`/stock-materials/${encodeURIComponent(materialId)}`, new AbortController().signal);
      const active = material.units.filter((unit) => unit.is_active);
      const units = [...active.filter((unit) => unit.is_base), ...active.filter((unit) => !unit.is_base)].map(({ unit_id, name }) => ({ unit_id, name }));
      setLines((current) => [
        ...current,
        {
          key: crypto.randomUUID(),
          stock_material: { id: material.id, name: material.name, is_active: material.is_active },
          units,
          is_usable: true,
          quantity: '',
          unit_id: units[0].unit_id,
        },
      ]);
    } catch {
      setAddError('ไม่สามารถโหลดหน่วยนับของวัสดุได้ กรุณาลองใหม่');
    }
  };

  const changeLine = (key: string, change: Partial<Line>) => setLines((current) => current.map((line) => (line.key === key ? { ...line, ...change } : line)));

  const toSummary = (e: React.FormEvent) => {
    e.preventDefault();
    if (sourceNote.trim() === '') {
      setEntryError(`กรุณากรอก${RETURN_SOURCE_LABEL}`);
      return;
    }
    if (lines.length === 0) {
      setEntryError(`กรุณาเพิ่ม${STOCK_MATERIAL_LABEL}ที่รับคืนอย่างน้อยหนึ่งรายการ`);
      return;
    }
    if (lines.some((line) => line.quantity.trim() === '')) {
      setEntryError('กรุณากรอกจำนวนที่รับคืนทุกรายการ');
      return;
    }
    if (returnDate === '') {
      setEntryError(`กรุณากรอก${RETURN_DATE_LABEL}`);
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
      // The server trims ที่มา, ผู้นำมาคืน and the note, and keeps a blank optional one as absent (P8).
      source_note: sourceNote,
      return_date: returnDate,
      returned_by_name: returnedBy,
      note,
      lines: lines.map((line) => ({ stock_material_id: line.stock_material.id, is_usable: line.is_usable, quantity: line.quantity, unit_id: line.unit_id })),
    };
  };

  // A refusal names each problem by its field, NOT_RETURNABLE every one at once and one before any lock its own alone
  // (#371 R2): one of a line shows on that line, here and back on the entry, the others above the summary. Any other
  // refusal shows its message, as the save form does.
  const refusedList = (body: any): React.ReactNode => {
    if (!Array.isArray(body?.problems)) {
      return null;
    }
    const byLine: Record<string, RefusalProblem[]> = {};
    const others: RefusalProblem[] = [];
    for (const problem of body.problems as RefusalProblem[]) {
      const at = /^lines\[(\d+)\]/.exec(problem.field ?? '');
      const line = at === null ? undefined : sentRef.current[Number(at[1])];
      if (line === undefined) {
        others.push(problem);
      } else {
        // A line has one problem at most: the first it meets (#335 R2).
        byLine[line.key] = [problem];
      }
    }
    setLineProblems(byLine);
    setOtherProblems(others);
    return (
      <>
        <p style={{ margin: 0 }}>ยังบันทึกการ{RETURN_MATERIAL_LABEL}ไม่ได้ กรุณากด "แก้ไข" แล้วแก้ตามที่ระบุ</p>
        {others.length > 0 && (
          <ul data-testid="material-return-problems" style={{ margin: '0.5rem 0 0 0', paddingLeft: '1.25rem' }}>
            <RefusalItems problems={others} names={REFUSAL_NAMES} />
          </ul>
        )}
      </>
    );
  };

  return (
    <main style={{ minHeight: '100vh', backgroundColor: '#f3f4f6', padding: '1rem', fontFamily: 'system-ui, -apple-system, sans-serif', boxSizing: 'border-box' }}>
      <div style={{ maxWidth: '1000px', margin: '0 auto', backgroundColor: '#ffffff', borderRadius: '8px', boxShadow: '0 1px 3px 0 rgba(0, 0, 0, 0.1)', padding: '1.25rem', boxSizing: 'border-box' }}>
        <Link to="/material-returns" id="back-material-return-list-link" style={{ color: '#4b5563', textDecoration: 'none', fontSize: '0.875rem', fontWeight: 500 }}>
          ← กลับสู่{RETURN_MATERIAL_LABEL}
        </Link>
        <h1 style={{ fontSize: '1.5rem', fontWeight: 700, color: '#111827', margin: '1rem 0 1.5rem 0' }}>{RETURN_WITHOUT_REQUEST_LABEL}</h1>

        {grant.isPending && (
          <div role="status" aria-busy="true" style={{ padding: '2rem', textAlign: 'center', color: '#6b7280', fontSize: '0.875rem' }}>
            กำลังโหลด...
          </div>
        )}
        {grant.isError && (
          <div role="alert" id="material-return-error" style={alertStyle}>
            {LOAD_ERRORS[Number(grant.error.status)] ?? `เกิดข้อผิดพลาดในการโหลดข้อมูล${RETURN_MATERIAL_LABEL}`}
          </div>
        )}
        {grant.isSuccess && !mayRecord && (
          <div role="alert" id="material-return-forbidden" style={alertStyle}>
            คุณไม่มีสิทธิ์{RETURN_WITHOUT_REQUEST_LABEL}
          </div>
        )}

        {mayRecord && step === 'entry' && (
          <form id="material-return-entry" noValidate onSubmit={toSummary}>
            {entryError !== null && (
              <div role="alert" id="material-return-entry-error" style={alertStyle}>
                {entryError}
              </div>
            )}
            {otherProblems.length > 0 && (
              <ul role="alert" data-testid="material-return-entry-problems" style={{ ...alertStyle, paddingLeft: '2rem' }}>
                <RefusalItems problems={otherProblems} names={REFUSAL_NAMES} />
              </ul>
            )}

            <div style={{ display: 'grid', gap: '0.75rem', marginBottom: '1rem', maxWidth: '32rem' }}>
              <div>
                <label htmlFor="material-return-source" style={fieldLabelStyle}>
                  {RETURN_SOURCE_LABEL}
                </label>
                <input
                  id="material-return-source"
                  type="text"
                  value={sourceNote}
                  maxLength={RETURN_SOURCE_MAX_LENGTH}
                  onChange={(e) => setSourceNote(e.target.value)}
                  style={fieldInputStyle}
                />
              </div>
              <div>
                <label htmlFor="material-return-date" style={fieldLabelStyle}>
                  {RETURN_DATE_LABEL}
                </label>
                <input id="material-return-date" type="date" value={returnDate} max={bangkokToday()} onChange={(e) => setReturnDate(e.target.value)} style={fieldInputStyle} />
              </div>
              <div>
                <label htmlFor="material-return-returned-by" style={fieldLabelStyle}>
                  {RETURNED_BY_NAME_LABEL} (ไม่บังคับ)
                </label>
                <input
                  id="material-return-returned-by"
                  type="text"
                  value={returnedBy}
                  maxLength={RETURNED_BY_NAME_MAX_LENGTH}
                  onChange={(e) => setReturnedBy(e.target.value)}
                  style={fieldInputStyle}
                />
              </div>
              <div>
                <label htmlFor="material-return-note" style={fieldLabelStyle}>
                  หมายเหตุ (ไม่บังคับ)
                </label>
                <textarea id="material-return-note" value={note} maxLength={RETURN_NOTE_MAX_LENGTH} rows={3} onChange={(e) => setNote(e.target.value)} style={fieldInputStyle} />
              </div>
            </div>

            {lines.length > 0 && (
              <table id="material-return-lines-entry" style={{ width: '100%', borderCollapse: 'collapse', marginBottom: '1rem' }}>
                <thead>
                  <tr>
                    <th style={headStyle}>{STOCK_MATERIAL_LABEL}</th>
                    <th style={headStyle}>{`${USABLE_LABEL}/${UNUSABLE_LABEL}`}</th>
                    <th style={headStyle}>จำนวนที่รับคืน</th>
                    <th style={headStyle} aria-label="ลบรายการ" />
                  </tr>
                </thead>
                <tbody>
                  {lines.map((line, index) => (
                    <tr key={line.key} data-testid={`return-line-${index}`} style={{ borderBottom: '1px solid #f3f4f6' }}>
                      <td style={cellStyle}>{nameOf(line.stock_material)}</td>
                      <td style={cellStyle}>
                        <select
                          id={`return-line-usable-${index}`}
                          aria-label={`${USABLE_LABEL}หรือไม่ ${line.stock_material.name}`}
                          value={line.is_usable ? 'usable' : 'unusable'}
                          onChange={(e) => changeLine(line.key, { is_usable: e.target.value === 'usable' })}
                          style={{ ...fieldInputStyle, width: 'auto' }}
                        >
                          <option value="usable">{USABLE_LABEL}</option>
                          <option value="unusable">{UNUSABLE_LABEL}</option>
                        </select>
                      </td>
                      <td style={cellStyle}>
                        <input
                          id={`return-line-quantity-${index}`}
                          type="text"
                          inputMode="decimal"
                          aria-label={`จำนวนที่รับคืน ${line.stock_material.name}`}
                          value={line.quantity}
                          onChange={(e) => changeLine(line.key, { quantity: e.target.value })}
                          style={{ ...fieldInputStyle, width: '8rem' }}
                        />{' '}
                        <select
                          id={`return-line-unit-${index}`}
                          aria-label={`หน่วยที่รับคืน ${line.stock_material.name}`}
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
                        <LineRefusals problems={lineProblems[line.key]} names={REFUSAL_NAMES} testId={`return-line-problems-${index}`} />
                      </td>
                      <td style={cellStyle}>
                        <button
                          type="button"
                          id={`return-line-remove-${index}`}
                          aria-label={`ลบ ${line.stock_material.name}`}
                          onClick={() => setLines((current) => current.filter(({ key }) => key !== line.key))}
                          style={secondaryStyle}
                        >
                          ลบ
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            {/* At most 200 lines (P8): the server refuses more with 400. */}
            <div style={{ marginBottom: '1rem', padding: '0.75rem', backgroundColor: '#f9fafb', borderRadius: '6px' }}>
                <label htmlFor="material-return-stock-material-search" style={fieldLabelStyle}>
                  เพิ่ม{STOCK_MATERIAL_LABEL}
                </label>
                <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
                  <input
                    id="material-return-stock-material-search"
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
                    id="material-return-stock-material-search-submit"
                    onClick={() => setSearch(searchInput)}
                    style={{ padding: '0.5rem 1rem', backgroundColor: '#4b5563', color: '#ffffff', border: 'none', borderRadius: '6px', fontSize: '0.875rem' }}
                  >
                    ค้นหา
                  </button>
                </div>
                {addError && (
                  <div role="alert" data-testid="material-return-add-error" style={{ marginTop: '0.5rem', color: '#991b1b', fontSize: '0.875rem' }}>
                    {addError}
                  </div>
                )}
                {choices.isError && (
                  <div role="alert" id="material-return-search-error" style={{ marginTop: '0.5rem', color: '#991b1b', fontSize: '0.875rem' }}>
                    ไม่สามารถค้นหา{STOCK_MATERIAL_LABEL}ได้
                  </div>
                )}
                {choices.data && (
                  <ul id="material-return-stock-material-choices" style={{ listStyle: 'none', padding: 0, margin: '0.5rem 0 0 0' }}>
                    {choices.data.items.length === 0 && <li style={{ fontSize: '0.875rem', color: '#6b7280' }}>ไม่พบ{STOCK_MATERIAL_LABEL}</li>}
                    {choices.data.items.map((material) => (
                      <li key={material.id} style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', padding: '0.25rem 0', fontSize: '0.875rem' }}>
                        <span style={{ flex: 1 }}>{nameOf(material)}</span>
                        <button type="button" data-testid={`material-return-choose-${material.id}`} onClick={() => void addLine(material.id)} style={smallButtonStyle}>
                          เพิ่ม
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

            <div style={{ display: 'flex', gap: '0.75rem', alignItems: 'center' }}>
              <button type="submit" id="material-return-review" style={primaryStyle}>
                ตรวจสอบก่อนยืนยัน
              </button>
              <Link to="/material-returns" id="material-return-leave" style={secondaryStyle}>
                ยกเลิก
              </Link>
            </div>
          </form>
        )}

        {/* The summary waits for the token: a save sent without it is refused as if the grant were gone (#135). */}
        {mayRecord && step === 'summary' && csrfToken !== null && (
          <LoanSaveForm
            idPrefix="material-return"
            heading={`สรุปการ${RETURN_WITHOUT_REQUEST_LABEL}`}
            saveUrl="/material-returns"
            csrfToken={csrfToken}
            requestError={() => null}
            requestBody={requestBody}
            refusedList={refusedList}
            forbiddenMessage={`คุณไม่มีสิทธิ์${RETURN_WITHOUT_REQUEST_LABEL}`}
            refusedMessage={`ไม่สามารถบันทึกการ${RETURN_MATERIAL_LABEL}นี้ได้`}
            submitLabel={CONFIRM_RETURN_LABEL}
            dismissLabel="แก้ไข"
            // Saved, it lands on the new Material Return's page (#335 R14), with a notice that it was saved (#337 decision
            // 7694250851 on SQ5).
            onSaved={async (body) => {
              navigate(`/material-returns/${body.material_return_id}`, { state: { saved: true } });
            }}
            onCancel={() => setStep('entry')}
            onPermissionRevoked={() => void grant.refetch()}
          >
            {() => (
              <>
                <dl style={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '0.375rem 1rem', margin: '0 0 1rem 0', fontSize: '0.875rem' }}>
                  <dt style={{ fontWeight: 500, color: '#4b5563' }}>{RETURN_SOURCE_LABEL}</dt>
                  <dd id="material-return-summary-source" style={{ margin: 0 }}>
                    {sourceNote.trim()}
                  </dd>
                  <dt style={{ fontWeight: 500, color: '#4b5563' }}>{RETURN_DATE_LABEL}</dt>
                  <dd id="material-return-summary-date" style={{ margin: 0 }}>
                    {thaiDate(returnDate)}
                  </dd>
                  <dt style={{ fontWeight: 500, color: '#4b5563' }}>{RETURNED_BY_NAME_LABEL}</dt>
                  <dd id="material-return-summary-returned-by" style={{ margin: 0 }}>
                    {returnedBy.trim() || '-'}
                  </dd>
                  <dt style={{ fontWeight: 500, color: '#4b5563' }}>หมายเหตุ</dt>
                  <dd id="material-return-summary-note" style={{ margin: 0, whiteSpace: 'pre-line' }}>
                    {note.trim() || '-'}
                  </dd>
                </dl>
                <table id="material-return-summary" style={{ width: '100%', borderCollapse: 'collapse', marginBottom: '1rem' }}>
                  <thead>
                    <tr>
                      <th style={headStyle}>{STOCK_MATERIAL_LABEL}</th>
                      <th style={headStyle}>{`${USABLE_LABEL}/${UNUSABLE_LABEL}`}</th>
                      <th style={headStyle}>จำนวนที่รับคืน</th>
                    </tr>
                  </thead>
                  <tbody>
                    {lines.map((line, index) => (
                      <tr key={line.key} data-testid={`return-summary-line-${index}`} style={{ borderBottom: '1px solid #f3f4f6' }}>
                        <td style={cellStyle}>{nameOf(line.stock_material)}</td>
                        <td style={cellStyle}>{line.is_usable ? USABLE_LABEL : UNUSABLE_LABEL}</td>
                        <td style={cellStyle}>
                          {line.quantity} {line.units.find(({ unit_id }) => unit_id === line.unit_id)?.name}
                          <LineRefusals problems={lineProblems[line.key]} names={REFUSAL_NAMES} testId={`return-summary-problems-${index}`} />
                        </td>
                      </tr>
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
 * F013-T3 (#335 R14): "รับคืนวัสดุที่ไม่มีคำขอ", a Material Return of material handed out before the system kept
 * Material Issues: its ที่มา, Material Return Date, ผู้นำมาคืน and note, and each Stock Material that came back, Usable or
 * not, in one of its active Units; a summary, then "ยืนยันการรับคืน", then the new Material Return's page. For a holder
 * of material-issue:record, as the list's can_record says; it fails closed (#332 Q3, Q17, P7).
 */
export const MaterialReturnWithoutRequest: React.FC = () => {
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } }));

  useEffect(() => () => queryClient.clear(), [queryClient]);

  return (
    <QueryClientProvider client={queryClient}>
      <MaterialReturnWithoutRequestContent />
    </QueryClientProvider>
  );
};
