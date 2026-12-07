import React, { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { thaiDate } from '../components/assignmentFacts';
import { convertedScaled, DECIMAL_SCALE, formatScaled, scaled } from '../components/exactDecimal';
import { LoanSaveForm } from '../components/LoanSaveForm';
import { OffPlanTag } from '../components/OffPlanTag';
import { CURRENT_STOCK_LABEL, INACTIVE_LABEL, NO_STOCK_MOVEMENT_LABEL, STOCK_MATERIAL_LABEL } from '../components/materialFacts';
import {
  CONFIRM_ISSUE_LABEL,
  ISSUE_DATE_LABEL,
  ISSUE_MATERIAL_LABEL,
  ISSUE_NOTE_MAX_LENGTH,
  ISSUED_QUANTITY_LABEL,
  RECIPIENT_NAME_LABEL,
  RECIPIENT_NAME_MAX_LENGTH,
  REMAINING_TO_ISSUE_LABEL,
  type IssueContext,
  type IssueContextRequestedItem,
  type IssueContextStockMaterial,
  type IssueContextUnit,
  type IssueProblem,
} from '../components/materialIssueFacts';
import { useCsrfToken } from '../components/materialQueries';
import {
  ALLOWED_QUANTITY_LABEL,
  MATERIAL_REQUEST_LABEL,
  MATERIAL_REQUEST_STALE_MESSAGE,
  PLANNED_ALLOCATION_LABEL,
  REQUESTED_ITEM_LABEL,
  REQUESTED_QUANTITY_LABEL,
  requestedItemAt,
  requestNumberLine,
} from '../components/materialRequestFacts';
import { fieldInputStyle, fieldLabelStyle } from '../components/ReferenceContextFields';
import { ENDED_COMPATIBLE_STOCK_MATERIAL_LABEL } from '../components/requestableMaterialFacts';

const LOAD_ERRORS: Record<number, string> = {
  403: `คุณไม่มีสิทธิ์${ISSUE_MATERIAL_LABEL} (403 Forbidden)`,
  404: `ไม่พบ${MATERIAL_REQUEST_LABEL}ที่ระบุ (404 Not Found)`,
  400: `ไม่พบ${MATERIAL_REQUEST_LABEL}ที่ระบุ`,
};

const sectionStyle: React.CSSProperties = { border: '1px solid #e5e7eb', borderRadius: '6px', padding: '0.75rem 1rem', marginBottom: '1rem' };
const factStyle: React.CSSProperties = { fontSize: '0.8125rem', color: '#4b5563', margin: '0.25rem 0 0 0' };
const headStyle: React.CSSProperties = { textAlign: 'left', padding: '0.375rem 0.5rem', fontSize: '0.8125rem', color: '#4b5563', borderBottom: '1px solid #e5e7eb' };
const cellStyle: React.CSSProperties = { padding: '0.375rem 0.5rem', fontSize: '0.875rem', color: '#111827', verticalAlign: 'top' };
const problemStyle: React.CSSProperties = { fontSize: '0.8125rem', color: '#991b1b', margin: '0.25rem 0 0 0' };
const alertStyle: React.CSSProperties = { padding: '0.75rem 1rem', borderRadius: '6px', backgroundColor: '#fee2e2', color: '#991b1b', fontSize: '0.875rem', marginBottom: '1rem' };
const primaryStyle: React.CSSProperties = { padding: '0.5rem 1.25rem', backgroundColor: '#2563eb', color: '#ffffff', border: 'none', borderRadius: '6px', fontSize: '0.875rem', fontWeight: 500, cursor: 'pointer' };
const secondaryStyle: React.CSSProperties = { padding: '0.5rem 1rem', backgroundColor: '#f3f4f6', color: '#374151', border: '1px solid #d1d5db', borderRadius: '6px', fontSize: '0.875rem', textDecoration: 'none' };

// A row's place in the form: its Requested Item and Stock Material.
const rowKey = (item: IssueContextRequestedItem, stockMaterial: IssueContextStockMaterial): string => `${item.id}/${stockMaterial.stock_material_id}`;

// F012-T3 (#307 R13): the rows of a Requested Item, the planned Stock Materials first and the unplanned after, each row
// numbered in that order.
const rowsOf = (item: IssueContextRequestedItem): IssueContextStockMaterial[] => [...item.planned_stock_materials, ...item.unplanned_stock_materials];

// The Units a row offers: the Request Unit first, then the row's other active Units in the read's order (#307 R13).
const unitChoices = (item: IssueContextRequestedItem, stockMaterial: IssueContextStockMaterial): { unit_id: string; name: string }[] => [
  item.request_unit,
  ...stockMaterial.units.filter(({ unit_id }) => unit_id !== item.request_unit.unit_id),
];

// A row's quantity counted in the Request Unit (#307 R13, ADR 0005): a count of ten-thousandths; 'inexact' when it does
// not come out within four places; null while it is not a decimal of at most four places, or its Unit's factors are not
// known.
const inRequestUnit = (item: IssueContextRequestedItem, stockMaterial: IssueContextStockMaterial, unitId: string, quantity: string): bigint | 'inexact' | null => {
  if (unitId === item.request_unit.unit_id) {
    return scaled(quantity);
  }
  const unit: IssueContextUnit | undefined = stockMaterial.units.find(({ unit_id }) => unit_id === unitId);
  const requestFactor = stockMaterial.request_unit?.conversion_factor ?? null;
  return unit === undefined || requestFactor === null ? null : convertedScaled(quantity, unit.conversion_factor, requestFactor);
};

// One line the summary shows and the write sends: the quantity in the Unit handed over, and what it counts in the
// Request Unit.
interface IssueLine {
  key: string;
  item: IssueContextRequestedItem;
  stockMaterial: IssueContextStockMaterial;
  quantity: string;
  unit: { unit_id: string; name: string };
  inRequestUnit: bigint | 'inexact' | null;
}

// What a row in another Unit, or one that cannot be counted as it is, says under its field (#307 R13): what it counts in
// the Request Unit, that it does not come out, or that a whole-number Request Unit takes no fraction; null otherwise.
const conversionNote = (line: IssueLine): string | null => {
  const requestUnit = line.item.request_unit;
  if (line.inRequestUnit === 'inexact') {
    return `ไม่ลงตัวเป็น${requestUnit.name}ในทศนิยม 4 ตำแหน่ง`;
  }
  if (line.inRequestUnit === null) {
    return null;
  }
  const notWhole = line.item.requestable_material.whole_number_only && line.inRequestUnit % DECIMAL_SCALE !== 0n ? `ต้องเป็นจำนวนเต็ม${requestUnit.name}` : null;
  const converted = line.unit.unit_id === requestUnit.unit_id ? null : `= ${formatScaled(line.inRequestUnit)} ${requestUnit.name}`;
  return [converted, notWhole].filter((part) => part !== null).join(' — ') || null;
};


// คงเหลือ in the Base Unit, or "ยังไม่มีรายการเคลื่อนไหว" while there is no Stock Movement (#270 Q20).
const stockLine = (stockMaterial: IssueContextStockMaterial): string =>
  stockMaterial.current_stock === null ? NO_STOCK_MOVEMENT_LABEL : `${CURRENT_STOCK_LABEL} ${stockMaterial.current_stock} ${stockMaterial.base_unit.name}`;

// A Stock Material as its row and the summary name it: "(เลิกแล้ว)" once it is no longer a current Compatible Stock
// Material, "(หยุดใช้)" while Inactive (#305 R15).
const stockMaterialName = (stockMaterial: IssueContextStockMaterial): string =>
  `${stockMaterial.name}${stockMaterial.is_compatible ? '' : ` (${ENDED_COMPATIBLE_STOCK_MATERIAL_LABEL})`}${stockMaterial.is_active ? '' : ` (${INACTIVE_LABEL})`}`;

// What a problem says on its line: Current Stock and the shortfall in the Base Unit, or Remaining-to-Issue in the
// Request Unit, when the refusal gives them (#304 P6); the server's message otherwise. A shortfall always comes with
// Current Stock and the Base Unit.
const problemLine = (problem: IssueProblem, item: IssueContextRequestedItem): string => {
  if (problem.shortfall !== undefined) {
    return `มากกว่า${CURRENT_STOCK_LABEL} ${problem.current_stock} ${problem.base_unit!.name} (ขาดอีก ${problem.shortfall} ${problem.base_unit!.name})`;
  }
  if (problem.remaining_to_issue !== undefined) {
    return `เกิน${REMAINING_TO_ISSUE_LABEL} ${problem.remaining_to_issue} ${item.request_unit.name}`;
  }
  return problem.message;
};

const LineProblems: React.FC<{ problems: string[] | undefined; testId: string }> = ({ problems, testId }) =>
  problems === undefined ? null : (
    <div data-testid={testId}>
      {problems.map((problem) => (
        <p key={problem} role="alert" style={problemStyle}>
          {problem}
        </p>
      ))}
    </div>
  );

const MaterialIssueCreateContent: React.FC<{ id: string }> = ({ id }) => {
  const navigate = useNavigate();
  // The form leads back to the Material Request page it was opened from, keeping where that page leads back to.
  const [params] = useSearchParams();
  const requestPage = `/material-requests/${encodeURIComponent(id)}${params.get('from') === 'all' ? '?from=all' : ''}`;
  // #304 Q3: entry, then a summary of every line before "ยืนยันการจ่าย"; nothing is saved before it.
  const [step, setStep] = useState<'entry' | 'summary'>('entry');
  const [quantities, setQuantities] = useState<Record<string, string>>({});
  // The Unit chosen on each row, by row; the Request Unit until another is chosen (#307 R13).
  const [units, setUnits] = useState<Record<string, string>>({});
  // null until changed: the Issue Date starts as today (#304 Q4).
  const [issueDate, setIssueDate] = useState<string | null>(null);
  const [recipient, setRecipient] = useState('');
  const [note, setNote] = useState('');
  const [entryError, setEntryError] = useState<string | null>(null);
  // The problems a refusal names on each line, by row, and the others; a refusal names a line by its place in the
  // request sent.
  const [lineProblems, setLineProblems] = useState<Record<string, string[]>>({});
  const [otherProblems, setOtherProblems] = useState<string[]>([]);
  const sentRef = useRef<IssueLine[]>([]);

  const read = useQuery<IssueContext, Error & { status?: number }>({
    queryKey: ['material-issue-context', id],
    queryFn: async ({ signal }) => {
      const res = await fetch(`/material-requests/${encodeURIComponent(id)}/issue-context`, { credentials: 'include', signal });
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`) as Error & { status?: number };
        err.status = res.status;
        throw err;
      }
      return res.json();
    },
  });

  const isSignedOut = read.error?.status === 401;
  useEffect(() => {
    if (isSignedOut) {
      navigate('/login', { replace: true });
    }
  }, [isSignedOut, navigate]);

  // A failed read hides what an earlier one showed: a lost grant fails closed.
  const context = read.isError ? undefined : read.data;
  // The write waits for the token: a request sent without it is refused as if the grant were gone (#135).
  const session = useCsrfToken(read.isSuccess);
  const csrfToken = session.data ?? null;

  const date = issueDate ?? context?.today;
  // The Unit a row hands over in: the one chosen while the read still offers it, the Request Unit otherwise, as its
  // choice shows (#307 R13; CODING_STANDARDS, "A form sends only what it shows").
  const unitOf = (item: IssueContextRequestedItem, stockMaterial: IssueContextStockMaterial): { unit_id: string; name: string } => {
    const choices = unitChoices(item, stockMaterial);
    return choices.find(({ unit_id }) => unit_id === units[rowKey(item, stockMaterial)]) ?? choices[0];
  };
  const lineOf = (item: IssueContextRequestedItem, stockMaterial: IssueContextStockMaterial, quantity: string): IssueLine => {
    const unit = unitOf(item, stockMaterial);
    return { key: rowKey(item, stockMaterial), item, stockMaterial, quantity, unit, inRequestUnit: inRequestUnit(item, stockMaterial, unit.unit_id, quantity) };
  };
  // Every row with a quantity, in the form's order. A row no longer compatible has no field, and what was typed on it
  // before a new read is not sent: it cannot be entered (#305 R15).
  const lines: IssueLine[] = (context?.requested_items ?? []).flatMap((item) =>
    rowsOf(item)
      .filter((stockMaterial) => stockMaterial.is_compatible && (quantities[rowKey(item, stockMaterial)] ?? '').trim() !== '')
      .map((stockMaterial) => lineOf(item, stockMaterial, quantities[rowKey(item, stockMaterial)].trim()))
  );

  // This Material Issue's total for a Requested Item in its Request Unit, every row counted in it exactly (#304 Web, #307
  // R13): 'inexact' while a row does not come out, null while a quantity is not a decimal of at most four places.
  const totalOf = (item: IssueContextRequestedItem): bigint | 'inexact' | null => {
    const amounts = lines.filter((line) => line.item.id === item.id).map((line) => line.inRequestUnit);
    if (amounts.some((amount) => amount === null)) {
      return null;
    }
    return amounts.some((amount) => amount === 'inexact') ? 'inexact' : amounts.reduce<bigint>((total, amount) => total + (amount as bigint), 0n);
  };

  const toSummary = (e: React.FormEvent) => {
    e.preventDefault();
    if (lines.length === 0) {
      setEntryError(`กรุณากรอกจำนวนที่จ่ายอย่างน้อยหนึ่งรายการ`);
      return;
    }
    if (date === '') {
      setEntryError(`กรุณากรอก${ISSUE_DATE_LABEL}`);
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
      expected_version: context!.version,
      // The server trims ผู้รับวัสดุ and the note and keeps a blank one as absent (P11).
      issue_date: date,
      recipient_name: recipient,
      note,
      lines: lines.map((line) => ({ requested_item_id: line.item.id, stock_material_id: line.stockMaterial.stock_material_id, quantity: line.quantity, unit_id: line.unit.unit_id })),
    };
  };

  // NOT_ISSUABLE names every problem at once, each by its field (#304 P6): one of a line shows on that line, here and
  // back on the entry, the others above the summary. Any other refusal shows its message, as the save form does.
  const refusedList = (body: any): React.ReactNode => {
    if (body?.code !== 'NOT_ISSUABLE') {
      return null;
    }
    const named: IssueProblem[] = body.problems;
    const byLine: Record<string, string[]> = {};
    const others: string[] = [];
    for (const problem of named) {
      const at = /^lines\[(\d+)\]/.exec(problem.field);
      const line = at === null ? undefined : sentRef.current[Number(at[1])];
      if (line === undefined) {
        others.push(problem.message);
      } else {
        byLine[line.key] = [...(byLine[line.key] ?? []), problemLine(problem, line.item)];
      }
    }
    setLineProblems(byLine);
    setOtherProblems(others);
    return (
      <>
        <p style={{ margin: 0 }}>ยังบันทึกการ{ISSUE_MATERIAL_LABEL}ไม่ได้ กรุณากด "แก้ไข" แล้วแก้ตามที่ระบุ</p>
        {others.length > 0 && (
          <ul data-testid="material-issue-problems" style={{ margin: '0.5rem 0 0 0', paddingLeft: '1.25rem' }}>
            {others.map((message) => (
              <li key={message}>{message}</li>
            ))}
          </ul>
        )}
      </>
    );
  };

  return (
    <main style={{ minHeight: '100vh', backgroundColor: '#f3f4f6', padding: '1rem', fontFamily: 'system-ui, -apple-system, sans-serif', boxSizing: 'border-box' }}>
      <div style={{ maxWidth: '1000px', margin: '0 auto', backgroundColor: '#ffffff', borderRadius: '8px', boxShadow: '0 1px 3px 0 rgba(0, 0, 0, 0.1)', padding: '1.25rem', boxSizing: 'border-box' }}>
        <Link to={requestPage} id="back-material-request-link" style={{ color: '#4b5563', textDecoration: 'none', fontSize: '0.875rem', fontWeight: 500 }}>
          ← กลับสู่{MATERIAL_REQUEST_LABEL}
        </Link>

        {read.isError && (
          <div role="alert" id="material-issue-error" style={{ ...alertStyle, margin: '1rem 0' }}>
            {LOAD_ERRORS[Number(read.error.status)] ?? `เกิดข้อผิดพลาดในการโหลดข้อมูล${MATERIAL_REQUEST_LABEL}`}
          </div>
        )}
        {read.isPending && (
          <div role="status" aria-busy="true" style={{ padding: '2rem', textAlign: 'center', color: '#6b7280', fontSize: '0.875rem' }}>
            กำลังโหลดข้อมูล{MATERIAL_REQUEST_LABEL}...
          </div>
        )}

        {context && (
          <>
            <h1 style={{ fontSize: '1.5rem', fontWeight: 700, color: '#111827', margin: '1rem 0 1.5rem 0' }}>
              {ISSUE_MATERIAL_LABEL} {requestNumberLine(context.request_number)}
            </h1>

            {context.requested_items.length === 0 && (
              <p id="material-issue-none" style={{ color: '#4b5563', fontSize: '0.875rem' }}>
                ไม่มี{REQUESTED_ITEM_LABEL}ที่{REMAINING_TO_ISSUE_LABEL}
              </p>
            )}

            {context.requested_items.length > 0 && step === 'entry' && (
              <form id="material-issue-entry" noValidate onSubmit={toSummary}>
                {entryError !== null && (
                  <div role="alert" id="material-issue-entry-error" style={alertStyle}>
                    {entryError}
                  </div>
                )}
                {otherProblems.length > 0 && (
                  <ul role="alert" data-testid="material-issue-entry-problems" style={{ ...alertStyle, paddingLeft: '2rem' }}>
                    {otherProblems.map((message) => (
                      <li key={message}>{message}</li>
                    ))}
                  </ul>
                )}
                {context.requested_items.map((item) => {
                  const total = totalOf(item);
                  return (
                    <section key={item.id} data-testid={`issue-item-${item.position}`} aria-label={`${requestedItemAt(item.position)} ${item.requestable_material.name}`} style={sectionStyle}>
                      <h2 style={{ fontSize: '1rem', fontWeight: 600, color: '#111827', margin: 0 }}>
                        {requestedItemAt(item.position)}: {item.requestable_material.name}
                      </h2>
                      <p data-testid={`issue-item-facts-${item.position}`} style={factStyle}>
                        {REQUESTED_QUANTITY_LABEL} {item.requested_quantity} · {ALLOWED_QUANTITY_LABEL} {item.allowed_quantity} · {ISSUED_QUANTITY_LABEL} {item.issued_quantity} ·{' '}
                        {REMAINING_TO_ISSUE_LABEL} {item.remaining_to_issue} {item.request_unit.name}
                      </p>
                      <table style={{ width: '100%', borderCollapse: 'collapse', marginTop: '0.5rem' }}>
                        <thead>
                          <tr>
                            <th style={headStyle}>{STOCK_MATERIAL_LABEL}</th>
                            <th style={headStyle}>{PLANNED_ALLOCATION_LABEL}</th>
                            <th style={headStyle}>{CURRENT_STOCK_LABEL}</th>
                            <th style={headStyle}>จำนวนที่จ่าย</th>
                          </tr>
                        </thead>
                        <tbody>
                          {rowsOf(item).map((stockMaterial, index) => {
                            const key = rowKey(item, stockMaterial);
                            const name = stockMaterialName(stockMaterial);
                            const typed = (quantities[key] ?? '').trim();
                            const note = typed === '' ? null : conversionNote(lineOf(item, stockMaterial, typed));
                            return (
                              <tr key={key} data-testid={`issue-row-${item.position}-${index}`} style={{ borderBottom: '1px solid #f3f4f6' }}>
                                <td style={cellStyle}>{name}</td>
                                <td style={cellStyle}>{stockMaterial.planned_quantity === null ? '-' : `${stockMaterial.planned_quantity} ${item.request_unit.name}`}</td>
                                <td style={cellStyle}>{stockLine(stockMaterial)}</td>
                                <td style={cellStyle}>
                                  {/* A Stock Material no longer compatible is shown and cannot be handed over (#305 R15). */}
                                  {stockMaterial.is_compatible && (
                                    <>
                                      {/* Left uncontrolled, it starts from what was typed before the summary. */}
                                      <input
                                        id={`issue-quantity-${item.position}-${index}`}
                                        type="text"
                                        inputMode="decimal"
                                        aria-label={`จำนวนที่จ่าย ${stockMaterial.name} สำหรับ ${item.requestable_material.name}`}
                                        defaultValue={quantities[key]}
                                        onChange={(e) => setQuantities((current) => ({ ...current, [key]: e.target.value }))}
                                        style={{ ...fieldInputStyle, width: '8rem' }}
                                      />{' '}
                                      {/* F012-T3 (#307 R13): the Unit handed over, the Request Unit first and chosen. */}
                                      <select
                                        id={`issue-unit-${item.position}-${index}`}
                                        aria-label={`หน่วยที่จ่าย ${stockMaterial.name} สำหรับ ${item.requestable_material.name}`}
                                        value={unitOf(item, stockMaterial).unit_id}
                                        onChange={(e) => setUnits((current) => ({ ...current, [key]: e.target.value }))}
                                        style={{ ...fieldInputStyle, width: 'auto' }}
                                      >
                                        {unitChoices(item, stockMaterial).map((unit) => (
                                          <option key={unit.unit_id} value={unit.unit_id}>
                                            {unit.name}
                                          </option>
                                        ))}
                                      </select>
                                      {note !== null && (
                                        <p data-testid={`issue-row-conversion-${item.position}-${index}`} style={factStyle}>
                                          {note}
                                        </p>
                                      )}
                                    </>
                                  )}
                                  <LineProblems problems={lineProblems[key]} testId={`issue-row-problems-${item.position}-${index}`} />
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                      {/* The running total against ค้างจ่าย, in exact decimals (#304 Q19); the server decides again. */}
                      <p data-testid={`issue-item-total-${item.position}`} style={factStyle}>
                        {total === null
                          ? 'จำนวนที่กรอกไม่ใช่ตัวเลขทศนิยมไม่เกิน 4 ตำแหน่ง'
                          : total === 'inexact'
                          ? `มีแถวที่ไม่ลงตัวเป็น${item.request_unit.name}ในทศนิยม 4 ตำแหน่ง`
                          : `รวมที่จ่ายครั้งนี้ ${formatScaled(total)} จาก${REMAINING_TO_ISSUE_LABEL} ${item.remaining_to_issue} ${item.request_unit.name}${total > scaled(item.remaining_to_issue)! ? ` — เกิน${REMAINING_TO_ISSUE_LABEL}` : ''}`}
                      </p>
                    </section>
                  );
                })}

                <div style={{ display: 'grid', gap: '0.75rem', marginBottom: '1rem', maxWidth: '32rem' }}>
                  <div>
                    <label htmlFor="material-issue-date" style={fieldLabelStyle}>
                      {ISSUE_DATE_LABEL}
                    </label>
                    <input
                      id="material-issue-date"
                      type="date"
                      value={date}
                      min={context.request_date}
                      max={context.today}
                      onChange={(e) => setIssueDate(e.target.value)}
                      style={fieldInputStyle}
                    />
                  </div>
                  <div>
                    <label htmlFor="material-issue-recipient" style={fieldLabelStyle}>
                      {RECIPIENT_NAME_LABEL} (ไม่บังคับ)
                    </label>
                    <input
                      id="material-issue-recipient"
                      type="text"
                      value={recipient}
                      maxLength={RECIPIENT_NAME_MAX_LENGTH}
                      onChange={(e) => setRecipient(e.target.value)}
                      style={fieldInputStyle}
                    />
                  </div>
                  <div>
                    <label htmlFor="material-issue-note" style={fieldLabelStyle}>
                      หมายเหตุ (ไม่บังคับ)
                    </label>
                    <textarea id="material-issue-note" value={note} maxLength={ISSUE_NOTE_MAX_LENGTH} rows={3} onChange={(e) => setNote(e.target.value)} style={fieldInputStyle} />
                  </div>
                </div>

                <div style={{ display: 'flex', gap: '0.75rem', alignItems: 'center' }}>
                  <button type="submit" id="material-issue-review" style={primaryStyle}>
                    ตรวจสอบก่อนยืนยัน
                  </button>
                  <Link to={requestPage} id="material-issue-leave" style={secondaryStyle}>
                    ยกเลิก
                  </Link>
                </div>
              </form>
            )}

            {/* The summary waits for the token: a save sent without it is refused as if the grant were gone (#135). */}
            {step === 'summary' && csrfToken !== null && (
              <LoanSaveForm
                idPrefix="material-issue"
                heading={`สรุปการ${ISSUE_MATERIAL_LABEL}`}
                saveUrl={`/material-requests/${encodeURIComponent(id)}/material-issues`}
                csrfToken={csrfToken}
                requestError={() => null}
                requestBody={requestBody}
                refusedList={refusedList}
                forbiddenMessage={`คุณไม่มีสิทธิ์${ISSUE_MATERIAL_LABEL}`}
                refusedMessage={`ไม่สามารถบันทึกการ${ISSUE_MATERIAL_LABEL}นี้ได้`}
                staleMessage={MATERIAL_REQUEST_STALE_MESSAGE}
                submitLabel={CONFIRM_ISSUE_LABEL}
                dismissLabel="แก้ไข"
                // A new read goes back to the entry, so the lines are checked again against what it shows; a failed one
                // shows neither.
                onRefresh={async () => {
                  const ok = (await read.refetch()).isSuccess;
                  setStep('entry');
                  return ok;
                }}
                onSaved={async () => {
                  navigate(requestPage);
                }}
                onCancel={() => setStep('entry')}
                onPermissionRevoked={() => void read.refetch()}
              >
                {() => (
                  <>
                    <dl style={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '0.375rem 1rem', margin: '0 0 1rem 0', fontSize: '0.875rem' }}>
                      <dt style={{ fontWeight: 500, color: '#4b5563' }}>{ISSUE_DATE_LABEL}</dt>
                      <dd id="material-issue-summary-date" style={{ margin: 0 }}>
                        {thaiDate(date!)}
                      </dd>
                      <dt style={{ fontWeight: 500, color: '#4b5563' }}>{RECIPIENT_NAME_LABEL}</dt>
                      <dd id="material-issue-summary-recipient" style={{ margin: 0 }}>
                        {recipient.trim() || '-'}
                      </dd>
                      <dt style={{ fontWeight: 500, color: '#4b5563' }}>หมายเหตุ</dt>
                      <dd id="material-issue-summary-note" style={{ margin: 0, whiteSpace: 'pre-line' }}>
                        {note.trim() || '-'}
                      </dd>
                    </dl>
                    <table id="material-issue-summary" style={{ width: '100%', borderCollapse: 'collapse', marginBottom: '1rem' }}>
                      <thead>
                        <tr>
                          <th style={headStyle}>{REQUESTED_ITEM_LABEL}</th>
                          <th style={headStyle}>{STOCK_MATERIAL_LABEL}</th>
                          <th style={headStyle}>จำนวนที่จ่าย</th>
                        </tr>
                      </thead>
                      <tbody>
                        {lines.map((line, index) => (
                          <tr key={line.key} data-testid={`issue-summary-line-${index}`} style={{ borderBottom: '1px solid #f3f4f6' }}>
                            <td style={cellStyle}>{line.item.requestable_material.name}</td>
                            <td style={cellStyle}>
                              {stockMaterialName(line.stockMaterial)}
                              {line.stockMaterial.planned_quantity === null && <OffPlanTag testId={`issue-summary-off-plan-${index}`} />}
                            </td>
                            <td style={cellStyle}>
                              {line.quantity} {line.unit.name}
                              {line.unit.unit_id !== line.item.request_unit.unit_id && typeof line.inRequestUnit === 'bigint' && ` (= ${formatScaled(line.inRequestUnit)} ${line.item.request_unit.name})`}
                              <LineProblems problems={lineProblems[line.key]} testId={`issue-summary-problems-${index}`} />
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </>
                )}
              </LoanSaveForm>
            )}
          </>
        )}
      </div>
    </main>
  );
};

/**
 * F012-T3 (#307 R13): each row also chooses the Unit handed over, the Request Unit first, and shows what a row in another
 * Unit counts in the Request Unit or that it does not come out; the unplanned current Compatible Stock Materials that
 * hold stock follow the planned ones, and the summary marks them "จ่ายต่างจากแผน".
 * F012-T1 (#305): the issue form of a Material Request (การจ่ายวัสดุ), for a holder of material-issue:record. It lists
 * every Requested Item with Remaining-to-Issue with its quantities in the Request Unit, and under each a row per
 * Stock Material its current Decision plans, with the planned quantity, คงเหลือ and a quantity field; one no longer
 * compatible shows "(เลิกแล้ว)" with no field. A running total per Requested Item is shown against ค้างจ่าย. วันที่จ่าย
 * starts as today; ผู้รับวัสดุ and หมายเหตุ are optional. A summary of every line comes before "ยืนยันการจ่าย", and a
 * saved Material Issue returns to the Material Request page (#304 Q3, Q4, Q6, Q19, Q20; Q34: planned Stock Materials and
 * the Request Unit only until T3).
 */
export const MaterialIssueCreate: React.FC = () => {
  const { id = '' } = useParams();
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } }));

  useEffect(() => () => queryClient.clear(), [queryClient]);

  return (
    <QueryClientProvider client={queryClient}>
      <MaterialIssueCreateContent id={id} />
    </QueryClientProvider>
  );
};
