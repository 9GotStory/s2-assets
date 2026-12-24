import React, { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { thaiDate } from '../components/assignmentFacts';
import { convertedScaled, formatScaled, scaled, type ConvertedScaled } from '../components/exactDecimal';
import { LoanSaveForm } from '../components/LoanSaveForm';
import { INACTIVE_LABEL, STOCK_MATERIAL_LABEL } from '../components/materialFacts';
import { ISSUE_DATE_LABEL, issueNumberLine } from '../components/materialIssueFacts';
import { useCsrfToken } from '../components/materialQueries';
import { MATERIAL_REQUEST_LABEL, MATERIAL_REQUEST_STALE_MESSAGE, REQUESTED_ITEM_LABEL, requestNumberLine } from '../components/materialRequestFacts';
import {
  CONFIRM_RETURN_LABEL,
  RETURN_DATE_LABEL,
  RETURN_MATERIAL_LABEL,
  RETURN_NOTE_MAX_LENGTH,
  RETURNED_BY_NAME_LABEL,
  RETURNED_BY_NAME_MAX_LENGTH,
  UNUSABLE_LABEL,
  USABLE_LABEL,
  type ReturnContext,
  type ReturnContextIssueLine,
  type ReturnProblem,
} from '../components/materialReturnFacts';
import { fieldInputStyle, fieldLabelStyle } from '../components/ReferenceContextFields';

const LOAD_ERRORS: Record<number, string> = {
  403: `คุณไม่มีสิทธิ์${RETURN_MATERIAL_LABEL} (403 Forbidden)`,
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

// The two rows of an Issue Line: what came back Usable and what came back Unusable (#332 Q4).
const KINDS = [
  { isUsable: true, key: 'usable', label: USABLE_LABEL },
  { isUsable: false, key: 'unusable', label: UNUSABLE_LABEL },
] as const;
type Kind = (typeof KINDS)[number];

const rowKey = (issueLine: ReturnContextIssueLine, kind: Kind): string => `${issueLine.id}/${kind.key}`;

// A Stock Material as its row and the summary name it: "(หยุดใช้)" while Inactive, which a Material Return accepts (Q12).
const stockMaterialName = (issueLine: ReturnContextIssueLine): string => `${issueLine.stock_material.name}${issueLine.stock_material.is_active ? '' : ` (${INACTIVE_LABEL})`}`;

// One line the summary shows and the write sends.
interface ReturnLine {
  key: string;
  issueLine: ReturnContextIssueLine;
  kind: Kind;
  quantity: string;
  unit: { unit_id: string; name: string };
  // What it counts in the Base Unit, exactly: 'inexact' past four places, null while the quantity is not a decimal.
  inBaseUnit: ConvertedScaled;
}

// What a problem says on its line: the returnable in the Base Unit when the refusal gives it (#333 SQ2); the server's
// message otherwise.
const problemLine = (problem: ReturnProblem): string =>
  problem.returnable === undefined ? problem.message : `เกินจำนวนที่คืนได้ ${problem.returnable} ${problem.base_unit!.name}`;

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

const MaterialReturnCreateContent: React.FC<{ id: string }> = ({ id }) => {
  const navigate = useNavigate();
  // The form leads back to the Material Request page it was opened from, keeping where that page leads back to.
  const [params] = useSearchParams();
  const requestPage = `/material-requests/${encodeURIComponent(id)}${params.get('from') === 'all' ? '?from=all' : ''}`;
  // #332 story 9: entry, then a summary of every line before "ยืนยันการรับคืน"; nothing is saved before it.
  const [step, setStep] = useState<'entry' | 'summary'>('entry');
  const [quantities, setQuantities] = useState<Record<string, string>>({});
  // The Unit chosen on each row; the Unit the Issue Line handed over in until another is chosen.
  const [units, setUnits] = useState<Record<string, string>>({});
  // null until changed: the Material Return Date starts as today (Q6).
  const [returnDate, setReturnDate] = useState<string | null>(null);
  const [returnedBy, setReturnedBy] = useState('');
  const [note, setNote] = useState('');
  const [entryError, setEntryError] = useState<string | null>(null);
  // The problems a refusal names on each line, by row, and the others; a refusal names a line by its place in the
  // request sent.
  const [lineProblems, setLineProblems] = useState<Record<string, string[]>>({});
  const [otherProblems, setOtherProblems] = useState<string[]>([]);
  const sentRef = useRef<ReturnLine[]>([]);

  const read = useQuery<ReturnContext, Error & { status?: number }>({
    queryKey: ['material-return-context', id],
    queryFn: async ({ signal }) => {
      const res = await fetch(`/material-requests/${encodeURIComponent(id)}/return-context`, { credentials: 'include', signal });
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

  const date = returnDate ?? context?.today;
  // The Unit a row came back in: the one chosen while the read still offers it as active, the Unit handed over while it
  // is, the Base Unit otherwise, as its choice shows (CODING_STANDARDS, "A form sends only what it shows").
  const unitOf = (issueLine: ReturnContextIssueLine, kind: Kind): { unit_id: string; name: string } => {
    const chosen = issueLine.units.find(({ unit_id }) => unit_id === (units[rowKey(issueLine, kind)] ?? issueLine.unit.unit_id));
    return chosen ?? issueLine.units[0];
  };
  const lineOf = (issueLine: ReturnContextIssueLine, kind: Kind, quantity: string): ReturnLine => {
    const unit = unitOf(issueLine, kind);
    const factor = issueLine.units.find(({ unit_id }) => unit_id === unit.unit_id)!.conversion_factor;
    return { key: rowKey(issueLine, kind), issueLine, kind, quantity, unit: { unit_id: unit.unit_id, name: unit.name }, inBaseUnit: convertedScaled(quantity, factor, '1') };
  };
  // Every row with a quantity, in the form's order: a blank row is no line (#333 R12).
  const lines: ReturnLine[] = (context?.issue_lines ?? []).flatMap((issueLine) =>
    KINDS.filter((kind) => (quantities[rowKey(issueLine, kind)] ?? '').trim() !== '').map((kind) => lineOf(issueLine, kind, quantities[rowKey(issueLine, kind)].trim()))
  );

  // This Material Return's total for an Issue Line in the Base Unit, Usable and Unusable together (MRT-02): 'inexact'
  // while a row does not come out, null while a quantity is not a decimal of at most four places.
  const totalOf = (issueLine: ReturnContextIssueLine): ConvertedScaled => {
    const amounts = lines.filter((line) => line.issueLine.id === issueLine.id).map((line) => line.inBaseUnit);
    if (amounts.some((amount) => amount === null)) {
      return null;
    }
    return amounts.some((amount) => amount === 'inexact') ? 'inexact' : amounts.reduce<bigint>((total, amount) => total + (amount as bigint), 0n);
  };

  const toSummary = (e: React.FormEvent) => {
    e.preventDefault();
    if (lines.length === 0) {
      setEntryError('กรุณากรอกจำนวนที่รับคืนอย่างน้อยหนึ่งรายการ');
      return;
    }
    if (date === '') {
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
      expected_version: context!.version,
      // The server trims ผู้นำมาคืน and the note and keeps a blank one as absent (P8).
      return_date: date,
      returned_by_name: returnedBy,
      note,
      lines: lines.map((line) => ({ material_issue_line_id: line.issueLine.id, is_usable: line.kind.isUsable, quantity: line.quantity, unit_id: line.unit.unit_id })),
    };
  };

  // NOT_RETURNABLE names every problem at once, each by its field (#333 SQ2): one of a line shows on that line, here and
  // back on the entry, the others above the summary. Any other refusal shows its message, as the save form does.
  const refusedList = (body: any): React.ReactNode => {
    if (body?.code !== 'NOT_RETURNABLE') {
      return null;
    }
    const named: ReturnProblem[] = body.problems;
    const byLine: Record<string, string[]> = {};
    const others: string[] = [];
    for (const problem of named) {
      const at = /^lines\[(\d+)\]/.exec(problem.field);
      const line = at === null ? undefined : sentRef.current[Number(at[1])];
      if (line === undefined) {
        others.push(problem.message);
      } else {
        byLine[line.key] = [...(byLine[line.key] ?? []), problemLine(problem)];
      }
    }
    setLineProblems(byLine);
    setOtherProblems(others);
    return (
      <>
        <p style={{ margin: 0 }}>ยังบันทึกการ{RETURN_MATERIAL_LABEL}ไม่ได้ กรุณากด "แก้ไข" แล้วแก้ตามที่ระบุ</p>
        {others.length > 0 && (
          <ul data-testid="material-return-problems" style={{ margin: '0.5rem 0 0 0', paddingLeft: '1.25rem' }}>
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
          <div role="alert" id="material-return-error" style={{ ...alertStyle, margin: '1rem 0' }}>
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
              {RETURN_MATERIAL_LABEL} {requestNumberLine(context.request_number)}
            </h1>

            {context.issue_lines.length === 0 && (
              <p id="material-return-none" style={{ color: '#4b5563', fontSize: '0.875rem' }}>
                ยังไม่มีวัสดุที่จ่ายไปให้รับคืน
              </p>
            )}

            {context.issue_lines.length > 0 && step === 'entry' && (
              <form id="material-return-entry" noValidate onSubmit={toSummary}>
                {entryError !== null && (
                  <div role="alert" id="material-return-entry-error" style={alertStyle}>
                    {entryError}
                  </div>
                )}
                {otherProblems.length > 0 && (
                  <ul role="alert" data-testid="material-return-entry-problems" style={{ ...alertStyle, paddingLeft: '2rem' }}>
                    {otherProblems.map((message) => (
                      <li key={message}>{message}</li>
                    ))}
                  </ul>
                )}
                {context.issue_lines.map((issueLine, index) => {
                  const total = totalOf(issueLine);
                  const name = stockMaterialName(issueLine);
                  return (
                    <section key={issueLine.id} data-testid={`return-issue-line-${index}`} aria-label={`${issueNumberLine(issueLine.issue_number)} ${name}`} style={sectionStyle}>
                      <h2 style={{ fontSize: '1rem', fontWeight: 600, color: '#111827', margin: 0 }}>
                        {issueNumberLine(issueLine.issue_number)}: {name}
                      </h2>
                      <p data-testid={`return-issue-line-facts-${index}`} style={factStyle}>
                        {REQUESTED_ITEM_LABEL} {issueLine.requestable_material_name} · {ISSUE_DATE_LABEL} {thaiDate(issueLine.issue_date)} · จ่ายไป {issueLine.quantity}{' '}
                        {issueLine.unit.name} ({issueLine.base_quantity} {issueLine.base_unit.name}) · คืนได้อีก {issueLine.returnable} {issueLine.base_unit.name}
                      </p>
                      <table style={{ width: '100%', borderCollapse: 'collapse', marginTop: '0.5rem' }}>
                        <thead>
                          <tr>
                            <th style={headStyle}>{`${USABLE_LABEL}/${UNUSABLE_LABEL}`}</th>
                            <th style={headStyle}>จำนวนที่รับคืน</th>
                          </tr>
                        </thead>
                        <tbody>
                          {KINDS.map((kind) => {
                            const key = rowKey(issueLine, kind);
                            return (
                              <tr key={key} data-testid={`return-row-${index}-${kind.key}`} style={{ borderBottom: '1px solid #f3f4f6' }}>
                                <td style={cellStyle}>{kind.label}</td>
                                <td style={cellStyle}>
                                  {/* Left uncontrolled, it starts from what was typed before the summary. */}
                                  <input
                                    id={`return-quantity-${index}-${kind.key}`}
                                    type="text"
                                    inputMode="decimal"
                                    aria-label={`จำนวนที่รับคืน${kind.label} ${issueLine.stock_material.name} ${issueNumberLine(issueLine.issue_number)}`}
                                    defaultValue={quantities[key]}
                                    onChange={(e) => setQuantities((current) => ({ ...current, [key]: e.target.value }))}
                                    style={{ ...fieldInputStyle, width: '8rem' }}
                                  />{' '}
                                  <select
                                    id={`return-unit-${index}-${kind.key}`}
                                    aria-label={`หน่วยที่รับคืน${kind.label} ${issueLine.stock_material.name} ${issueNumberLine(issueLine.issue_number)}`}
                                    value={unitOf(issueLine, kind).unit_id}
                                    onChange={(e) => setUnits((current) => ({ ...current, [key]: e.target.value }))}
                                    style={{ ...fieldInputStyle, width: 'auto' }}
                                  >
                                    {issueLine.units.map((unit) => (
                                      <option key={unit.unit_id} value={unit.unit_id}>
                                        {unit.name}
                                      </option>
                                    ))}
                                  </select>
                                  <LineProblems problems={lineProblems[key]} testId={`return-row-problems-${index}-${kind.key}`} />
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                      {/* The running total against what may still come back, in exact decimals; the server decides again. */}
                      <p data-testid={`return-issue-line-total-${index}`} style={factStyle}>
                        {total === null
                          ? 'จำนวนที่กรอกไม่ใช่ตัวเลขทศนิยมไม่เกิน 4 ตำแหน่ง'
                          : total === 'inexact'
                          ? `มีแถวที่ไม่ลงตัวเป็น${issueLine.base_unit.name}ในทศนิยม 4 ตำแหน่ง`
                          : `รวมรับคืนครั้งนี้ ${formatScaled(total)} จากที่คืนได้ ${issueLine.returnable} ${issueLine.base_unit.name}${total > scaled(issueLine.returnable)! ? ' — เกินจำนวนที่คืนได้' : ''}`}
                      </p>
                    </section>
                  );
                })}

                <div style={{ display: 'grid', gap: '0.75rem', marginBottom: '1rem', maxWidth: '32rem' }}>
                  <div>
                    <label htmlFor="material-return-date" style={fieldLabelStyle}>
                      {RETURN_DATE_LABEL}
                    </label>
                    <input id="material-return-date" type="date" value={date} max={context.today} onChange={(e) => setReturnDate(e.target.value)} style={fieldInputStyle} />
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

                <div style={{ display: 'flex', gap: '0.75rem', alignItems: 'center' }}>
                  <button type="submit" id="material-return-review" style={primaryStyle}>
                    ตรวจสอบก่อนยืนยัน
                  </button>
                  <Link to={requestPage} id="material-return-leave" style={secondaryStyle}>
                    ยกเลิก
                  </Link>
                </div>
              </form>
            )}

            {/* The summary waits for the token: a save sent without it is refused as if the grant were gone (#135). */}
            {step === 'summary' && csrfToken !== null && (
              <LoanSaveForm
                idPrefix="material-return"
                heading={`สรุปการ${RETURN_MATERIAL_LABEL}`}
                saveUrl={`/material-requests/${encodeURIComponent(id)}/material-returns`}
                csrfToken={csrfToken}
                requestError={() => null}
                requestBody={requestBody}
                refusedList={refusedList}
                forbiddenMessage={`คุณไม่มีสิทธิ์${RETURN_MATERIAL_LABEL}`}
                refusedMessage={`ไม่สามารถบันทึกการ${RETURN_MATERIAL_LABEL}นี้ได้`}
                staleMessage={MATERIAL_REQUEST_STALE_MESSAGE}
                submitLabel={CONFIRM_RETURN_LABEL}
                dismissLabel="แก้ไข"
                // A new read goes back to the entry, so the lines are checked again against what it shows, the
                // returnable reloaded; a failed one shows neither.
                onRefresh={async () => {
                  const ok = (await read.refetch()).isSuccess;
                  setStep('entry');
                  return ok;
                }}
                // F013-T2 (#334 R9): saved, it lands on the new Material Return's page; F013-T5 (#337 SQ5) with a notice
                // that it was saved.
                onSaved={async (body) => {
                  navigate(`/material-returns/${body.material_return_id}`, { state: { saved: true } });
                }}
                // Back to the entry with a new read, so each line shows what may still come back now (#333 R12).
                onCancel={() => {
                  void read.refetch();
                  setStep('entry');
                }}
                onPermissionRevoked={() => void read.refetch()}
              >
                {() => (
                  <>
                    <dl style={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '0.375rem 1rem', margin: '0 0 1rem 0', fontSize: '0.875rem' }}>
                      <dt style={{ fontWeight: 500, color: '#4b5563' }}>{RETURN_DATE_LABEL}</dt>
                      <dd id="material-return-summary-date" style={{ margin: 0 }}>
                        {thaiDate(date!)}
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
                          <th style={headStyle}>การจ่าย</th>
                          <th style={headStyle}>{STOCK_MATERIAL_LABEL}</th>
                          <th style={headStyle}>{`${USABLE_LABEL}/${UNUSABLE_LABEL}`}</th>
                          <th style={headStyle}>จำนวนที่รับคืน</th>
                        </tr>
                      </thead>
                      <tbody>
                        {lines.map((line, index) => (
                          <tr key={line.key} data-testid={`return-summary-line-${index}`} style={{ borderBottom: '1px solid #f3f4f6' }}>
                            <td style={cellStyle}>{issueNumberLine(line.issueLine.issue_number)}</td>
                            <td style={cellStyle}>{stockMaterialName(line.issueLine)}</td>
                            <td style={cellStyle}>{line.kind.label}</td>
                            <td style={cellStyle}>
                              {line.quantity} {line.unit.name}
                              <LineProblems problems={lineProblems[line.key]} testId={`return-summary-problems-${index}`} />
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
 * F013-T1 (#333 R12): the return form of a Material Request (รับคืนวัสดุ), for a holder of material-issue:record. It
 * lists every Issue Line in effect by Issue Number, with the Material Issue, what it handed over and what may still come
 * back in the Base Unit, and under each a row for ใช้ต่อได้ and one for ใช้ต่อไม่ได้, each a quantity and a Unit of its
 * Stock Material, the Unit handed over first chosen; a blank row is no line. A running total per Issue Line is shown
 * against what may still come back. วันที่รับคืน starts as today; ผู้นำมาคืน and หมายเหตุ are optional. A summary of
 * every line comes before "ยืนยันการรับคืน", a refusal shows on its lines with the returnable reloaded, and a saved
 * Material Return opens its own page (F013-T2, #334 R9; #332 stories 2–17, Q6, Q19, Q21).
 */
export const MaterialReturnCreate: React.FC = () => {
  const { id = '' } = useParams();
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } }));

  useEffect(() => () => queryClient.clear(), [queryClient]);

  return (
    <QueryClientProvider client={queryClient}>
      <MaterialReturnCreateContent id={id} />
    </QueryClientProvider>
  );
};
