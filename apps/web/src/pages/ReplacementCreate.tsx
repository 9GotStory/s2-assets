import React, { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { thaiDate } from '../components/assignmentFacts';
import { scaled } from '../components/exactDecimal';
import { InEffectHolderLink } from '../components/InEffectHolderLink';
import { LoanSaveForm } from '../components/LoanSaveForm';
import { CURRENT_STOCK_LABEL, INACTIVE_LABEL, STOCK_MATERIAL_LABEL } from '../components/materialFacts';
import { RECIPIENT_NAME_LABEL } from '../components/materialIssueFacts';
import { readJson, useCsrfToken } from '../components/materialQueries';
import { MATERIAL_REQUEST_LABEL, MATERIAL_REQUEST_STALE_MESSAGE, REQUESTED_ITEM_LABEL, requestNumberLine } from '../components/materialRequestFacts';
import { RETURN_MATERIAL_LABEL, UNUSABLE_LABEL, returnNumberLine } from '../components/materialReturnFacts';
import type { ConfirmProblem } from '../components/openingBalanceFacts';
import { fieldInputStyle, fieldLabelStyle } from '../components/ReferenceContextFields';
import {
  CONFIRM_REPLACEMENT_LABEL,
  RECIPIENT_NAME_MAX_LENGTH,
  REPLACE_LABEL,
  REPLACEABLE_LABEL,
  REPLACEMENT_DATE_LABEL,
  REPLACEMENT_NOTE_MAX_LENGTH,
  REPLACEMENT_REASON_LABEL,
  REPLACEMENT_REASON_MAX_LENGTH,
  type ReplacementContext,
  type ReplacementContextLine,
  type ReplacementContextStockMaterial,
  type ReplacementProblem,
} from '../components/replacementFacts';
import { stockShortfallRefusal } from '../components/StockShortfallRefusal';

const LOAD_ERRORS: Record<number, string> = {
  403: `คุณไม่มีสิทธิ์${REPLACE_LABEL} (403 Forbidden)`,
  404: `ไม่พบ${RETURN_MATERIAL_LABEL}ที่ระบุ (404 Not Found)`,
  400: `ไม่พบ${RETURN_MATERIAL_LABEL}ที่ระบุ`,
};

const sectionStyle: React.CSSProperties = { border: '1px solid #e5e7eb', borderRadius: '6px', padding: '0.75rem 1rem', marginBottom: '1rem' };
const factStyle: React.CSSProperties = { fontSize: '0.8125rem', color: '#4b5563', margin: '0.25rem 0 0 0' };
const headStyle: React.CSSProperties = { textAlign: 'left', padding: '0.375rem 0.5rem', fontSize: '0.8125rem', color: '#4b5563', borderBottom: '1px solid #e5e7eb' };
const cellStyle: React.CSSProperties = { padding: '0.375rem 0.5rem', fontSize: '0.875rem', color: '#111827', verticalAlign: 'top' };
const problemStyle: React.CSSProperties = { fontSize: '0.8125rem', color: '#991b1b', margin: '0.25rem 0 0 0' };
const alertStyle: React.CSSProperties = { padding: '0.75rem 1rem', borderRadius: '6px', backgroundColor: '#fee2e2', color: '#991b1b', fontSize: '0.875rem', marginBottom: '1rem' };
const primaryStyle: React.CSSProperties = { padding: '0.5rem 1.25rem', backgroundColor: '#2563eb', color: '#ffffff', border: 'none', borderRadius: '6px', fontSize: '0.875rem', fontWeight: 500, cursor: 'pointer' };
const secondaryStyle: React.CSSProperties = { padding: '0.5rem 1rem', backgroundColor: '#f3f4f6', color: '#374151', border: '1px solid #d1d5db', borderRadius: '6px', fontSize: '0.875rem', textDecoration: 'none' };

// A Stock Material as its choice and the summary name it: "(หยุดใช้)" while Inactive.
const stockMaterialName = (stockMaterial: { name: string; is_active: boolean }): string => `${stockMaterial.name}${stockMaterial.is_active ? '' : ` (${INACTIVE_LABEL})`}`;

// One line the summary shows and the write sends: a Return Line, the Stock Material handed out in its place, the
// quantity and the Unit.
interface ReplacementLineEntry {
  returnLine: ReplacementContextLine;
  stockMaterial: ReplacementContextStockMaterial;
  quantity: string;
  unit: { unit_id: string; name: string };
}

// A problem as its line shows it: past the Replaceable, what may still be replaced in the Request Unit, as the refusal
// gives it (R3); the Opening Balance it names linked (SQ3); the server's message otherwise.
const ProblemLine: React.FC<{ problem: ReplacementProblem }> = ({ problem }) => (
  <p role="alert" style={problemStyle}>
    {problem.replaceable === undefined ? problem.message : `เกินจำนวนที่${REPLACEABLE_LABEL} ${problem.replaceable} ${problem.request_unit!.name}`}
    <InEffectHolderLink problem={problem as ConfirmProblem} />
  </p>
);

const LineProblems: React.FC<{ problems: ReplacementProblem[] | undefined; testId: string }> = ({ problems, testId }) =>
  problems === undefined ? null : (
    <div data-testid={testId}>
      {problems.map((problem) => (
        <ProblemLine key={problem.message} problem={problem} />
      ))}
    </div>
  );

const ReplacementCreateContent: React.FC<{ id: string }> = ({ id }) => {
  const navigate = useNavigate();
  const returnPage = `/material-returns/${encodeURIComponent(id)}`;
  // Entry, then a summary of every line before "ยืนยันการจ่ายทดแทน"; nothing is saved before it (R13).
  const [step, setStep] = useState<'entry' | 'summary'>('entry');
  const [quantities, setQuantities] = useState<Record<string, string>>({});
  // The Stock Material and the Unit chosen on each row, by Return Line: the one that came back and the Unit it came back
  // in until others are chosen.
  const [stockMaterials, setStockMaterials] = useState<Record<string, string>>({});
  const [units, setUnits] = useState<Record<string, string>>({});
  // null until changed: วันที่จ่ายทดแทน starts as today.
  const [replacementDate, setReplacementDate] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [recipient, setRecipient] = useState('');
  const [note, setNote] = useState('');
  const [entryError, setEntryError] = useState<string | null>(null);
  // The problems a refusal names on each line, by Return Line, and the others; a refusal names a line by its place in
  // the request sent.
  const [lineProblems, setLineProblems] = useState<Record<string, ReplacementProblem[]>>({});
  const [otherProblems, setOtherProblems] = useState<ReplacementProblem[]>([]);
  const sentRef = useRef<ReplacementLineEntry[]>([]);

  const read = useQuery<ReplacementContext, Error & { status?: number }>({
    queryKey: ['replacement-context', id],
    queryFn: ({ signal }) => readJson(`/material-returns/${encodeURIComponent(id)}/replacement-context`, signal),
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

  const date = replacementDate ?? context?.today;
  // A row per Unusable Return Line with something still to replace (R13).
  const offered = (context?.lines ?? []).filter((line) => (scaled(line.replaceable) ?? 0n) > 0n);
  // The Stock Material a row hands out: the one chosen while the read still offers it, the one that came back otherwise
  // (the read lists it first), as its choice shows (CODING_STANDARDS, "A form sends only what it shows").
  const stockMaterialOf = (line: ReplacementContextLine): ReplacementContextStockMaterial =>
    line.stock_materials.find(({ id: offeredId }) => offeredId === stockMaterials[line.id]) ?? line.stock_materials[0];
  // The Unit of a row: the one chosen while its Stock Material offers it as active, the Unit it came back in while it is,
  // the Base Unit otherwise.
  const unitOf = (line: ReplacementContextLine): { unit_id: string; name: string } => {
    const offeredUnits = stockMaterialOf(line).units;
    const chosen = offeredUnits.find(({ unit_id }) => unit_id === (units[line.id] ?? line.unit.unit_id));
    const { unit_id, name } = chosen ?? offeredUnits[0];
    return { unit_id, name };
  };
  // Every row with a quantity, in the form's order: a blank row is no line.
  const lines: ReplacementLineEntry[] = offered
    .filter((line) => (quantities[line.id] ?? '').trim() !== '')
    .map((line) => ({ returnLine: line, stockMaterial: stockMaterialOf(line), quantity: quantities[line.id].trim(), unit: unitOf(line) }));

  const toSummary = (e: React.FormEvent) => {
    e.preventDefault();
    if (lines.length === 0) {
      setEntryError(`กรุณากรอกจำนวนที่${REPLACE_LABEL}อย่างน้อยหนึ่งรายการ`);
      return;
    }
    if (date === '') {
      setEntryError(`กรุณากรอก${REPLACEMENT_DATE_LABEL}`);
      return;
    }
    if (reason.trim() === '') {
      setEntryError(`กรุณากรอก${REPLACEMENT_REASON_LABEL}`);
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
      // The server trims ผู้รับวัสดุ, the reason and the note and keeps a blank one as absent (P8).
      replacement_date: date,
      recipient_name: recipient,
      reason,
      note,
      lines: lines.map((line) => ({ material_return_line_id: line.returnLine.id, stock_material_id: line.stockMaterial.id, quantity: line.quantity, unit_id: line.unit.unit_id })),
    };
  };

  // NOT_REPLACEABLE names every problem at once, each by its field (SQ2): one of a line shows on that line, here and back
  // on the entry, the others above the summary; INSUFFICIENT_STOCK lists คงเหลือ and the shortfall (R4).
  const refusedList = (body: any): React.ReactNode => {
    if (body?.code !== 'NOT_REPLACEABLE') {
      return stockShortfallRefusal(body, 'replacement-shortfalls');
    }
    const byLine: Record<string, ReplacementProblem[]> = {};
    const others: ReplacementProblem[] = [];
    for (const problem of body.problems as ReplacementProblem[]) {
      const at = /^lines\[(\d+)\]/.exec(problem.field);
      const line = at === null ? undefined : sentRef.current[Number(at[1])];
      if (line === undefined) {
        others.push(problem);
      } else {
        byLine[line.returnLine.id] = [...(byLine[line.returnLine.id] ?? []), problem];
      }
    }
    setLineProblems(byLine);
    setOtherProblems(others);
    return (
      <>
        <p style={{ margin: 0 }}>ยังบันทึกการ{REPLACE_LABEL}ไม่ได้ กรุณากด "แก้ไข" แล้วแก้ตามที่ระบุ</p>
        {others.length > 0 && (
          <div data-testid="replacement-problems" style={{ marginTop: '0.5rem' }}>
            {others.map((problem) => (
              <ProblemLine key={problem.message} problem={problem} />
            ))}
          </div>
        )}
      </>
    );
  };

  return (
    <main style={{ minHeight: '100vh', backgroundColor: '#f3f4f6', padding: '1rem', fontFamily: 'system-ui, -apple-system, sans-serif', boxSizing: 'border-box' }}>
      <div style={{ maxWidth: '1000px', margin: '0 auto', backgroundColor: '#ffffff', borderRadius: '8px', boxShadow: '0 1px 3px 0 rgba(0, 0, 0, 0.1)', padding: '1.25rem', boxSizing: 'border-box' }}>
        <Link to={returnPage} id="back-material-return-link" style={{ color: '#4b5563', textDecoration: 'none', fontSize: '0.875rem', fontWeight: 500 }}>
          ← กลับสู่{RETURN_MATERIAL_LABEL}
        </Link>

        {read.isError && (
          <div role="alert" id="replacement-error" style={{ ...alertStyle, margin: '1rem 0' }}>
            {LOAD_ERRORS[Number(read.error.status)] ?? `เกิดข้อผิดพลาดในการโหลดข้อมูล${RETURN_MATERIAL_LABEL}`}{' '}
            {LOAD_ERRORS[Number(read.error.status)] === undefined && (
              <button type="button" id="replacement-retry" onClick={() => read.refetch()}>
                ลองใหม่
              </button>
            )}
          </div>
        )}
        {read.isPending && (
          <div role="status" aria-busy="true" style={{ padding: '2rem', textAlign: 'center', color: '#6b7280', fontSize: '0.875rem' }}>
            กำลังโหลดข้อมูล{RETURN_MATERIAL_LABEL}...
          </div>
        )}

        {context && (
          <>
            <h1 style={{ fontSize: '1.5rem', fontWeight: 700, color: '#111827', margin: '1rem 0 0.5rem 0' }}>
              {REPLACE_LABEL} {returnNumberLine(context.return_number)}
            </h1>
            <p id="replacement-return-facts" style={{ ...factStyle, margin: '0 0 1.5rem 0', fontSize: '0.875rem' }}>
              {RETURN_MATERIAL_LABEL} {thaiDate(context.return_date)}
              {context.material_request_id !== null && (
                <>
                  {' · '}
                  {MATERIAL_REQUEST_LABEL}{' '}
                  <Link to={`/material-requests/${context.material_request_id}?from=all`} style={{ color: '#2563eb', textDecoration: 'underline' }}>
                    {requestNumberLine(context.request_number!)}
                  </Link>
                </>
              )}
            </p>

            {offered.length === 0 && (
              <p id="replacement-none" style={{ color: '#4b5563', fontSize: '0.875rem' }}>
                ไม่มีรายการ{UNUSABLE_LABEL}ที่{REPLACEABLE_LABEL}
              </p>
            )}

            {offered.length > 0 && step === 'entry' && (
              <form id="replacement-entry" noValidate onSubmit={toSummary}>
                {entryError !== null && (
                  <div role="alert" id="replacement-entry-error" style={alertStyle}>
                    {entryError}
                  </div>
                )}
                {otherProblems.length > 0 && (
                  <div role="alert" data-testid="replacement-entry-problems" style={alertStyle}>
                    {otherProblems.map((problem) => (
                      <ProblemLine key={problem.message} problem={problem} />
                    ))}
                  </div>
                )}
                {offered.map((line, index) => {
                  const stockMaterial = stockMaterialOf(line);
                  return (
                    <section
                      key={line.id}
                      data-testid={`replacement-return-line-${index}`}
                      aria-label={`${line.position + 1}. ${line.returned_stock_material.name}`}
                      style={sectionStyle}
                    >
                      <h2 style={{ fontSize: '1rem', fontWeight: 600, color: '#111827', margin: 0 }}>
                        {line.position + 1}. {stockMaterialName(line.returned_stock_material)} {UNUSABLE_LABEL} {line.quantity} {line.unit.name}
                      </h2>
                      <p data-testid={`replacement-return-line-facts-${index}`} style={factStyle}>
                        {REQUESTED_ITEM_LABEL} {line.requestable_material_name} · คืนมา {line.request_unit_quantity} {line.request_unit.name} · {REPLACEABLE_LABEL}{' '}
                        {line.replaceable} {line.request_unit.name}
                      </p>
                      <table style={{ width: '100%', borderCollapse: 'collapse', marginTop: '0.5rem' }}>
                        <thead>
                          <tr>
                            <th style={headStyle}>{STOCK_MATERIAL_LABEL}</th>
                            <th style={headStyle}>จำนวนที่{REPLACE_LABEL}</th>
                          </tr>
                        </thead>
                        <tbody>
                          <tr style={{ borderBottom: '1px solid #f3f4f6' }}>
                            <td style={cellStyle}>
                              <select
                                id={`replacement-stock-material-${index}`}
                                aria-label={`${STOCK_MATERIAL_LABEL}ที่${REPLACE_LABEL} ${line.position + 1}`}
                                value={stockMaterial.id}
                                onChange={(e) => setStockMaterials((current) => ({ ...current, [line.id]: e.target.value }))}
                                style={{ ...fieldInputStyle, width: 'auto' }}
                              >
                                {line.stock_materials.map((offeredMaterial) => (
                                  <option key={offeredMaterial.id} value={offeredMaterial.id}>
                                    {stockMaterialName(offeredMaterial)}
                                  </option>
                                ))}
                              </select>
                              <p data-testid={`replacement-current-stock-${index}`} style={factStyle}>
                                {CURRENT_STOCK_LABEL} {stockMaterial.current_stock ?? '0'} {stockMaterial.base_unit.name}
                              </p>
                            </td>
                            <td style={cellStyle}>
                              {/* Left uncontrolled, it starts from what was typed before the summary. */}
                              <input
                                id={`replacement-quantity-${index}`}
                                type="text"
                                inputMode="decimal"
                                aria-label={`จำนวนที่${REPLACE_LABEL} ${line.position + 1}`}
                                defaultValue={quantities[line.id]}
                                onChange={(e) => setQuantities((current) => ({ ...current, [line.id]: e.target.value }))}
                                style={{ ...fieldInputStyle, width: '8rem' }}
                              />{' '}
                              <select
                                id={`replacement-unit-${index}`}
                                aria-label={`หน่วยที่${REPLACE_LABEL} ${line.position + 1}`}
                                value={unitOf(line).unit_id}
                                onChange={(e) => setUnits((current) => ({ ...current, [line.id]: e.target.value }))}
                                style={{ ...fieldInputStyle, width: 'auto' }}
                              >
                                {stockMaterial.units.map((unit) => (
                                  <option key={unit.unit_id} value={unit.unit_id}>
                                    {unit.name}
                                  </option>
                                ))}
                              </select>
                              <LineProblems problems={lineProblems[line.id]} testId={`replacement-row-problems-${index}`} />
                            </td>
                          </tr>
                        </tbody>
                      </table>
                    </section>
                  );
                })}

                <div style={{ display: 'grid', gap: '0.75rem', marginBottom: '1rem', maxWidth: '32rem' }}>
                  <div>
                    <label htmlFor="replacement-reason" style={fieldLabelStyle}>
                      {REPLACEMENT_REASON_LABEL}
                    </label>
                    <textarea id="replacement-reason" value={reason} maxLength={REPLACEMENT_REASON_MAX_LENGTH} rows={2} onChange={(e) => setReason(e.target.value)} style={fieldInputStyle} />
                  </div>
                  <div>
                    <label htmlFor="replacement-date" style={fieldLabelStyle}>
                      {REPLACEMENT_DATE_LABEL}
                    </label>
                    <input
                      id="replacement-date"
                      type="date"
                      value={date}
                      min={context.return_date}
                      max={context.today}
                      onChange={(e) => setReplacementDate(e.target.value)}
                      style={fieldInputStyle}
                    />
                  </div>
                  <div>
                    <label htmlFor="replacement-recipient" style={fieldLabelStyle}>
                      {RECIPIENT_NAME_LABEL} (ไม่บังคับ)
                    </label>
                    <input
                      id="replacement-recipient"
                      type="text"
                      value={recipient}
                      maxLength={RECIPIENT_NAME_MAX_LENGTH}
                      onChange={(e) => setRecipient(e.target.value)}
                      style={fieldInputStyle}
                    />
                  </div>
                  <div>
                    <label htmlFor="replacement-note" style={fieldLabelStyle}>
                      หมายเหตุ (ไม่บังคับ)
                    </label>
                    <textarea id="replacement-note" value={note} maxLength={REPLACEMENT_NOTE_MAX_LENGTH} rows={3} onChange={(e) => setNote(e.target.value)} style={fieldInputStyle} />
                  </div>
                </div>

                <div style={{ display: 'flex', gap: '0.75rem', alignItems: 'center' }}>
                  <button type="submit" id="replacement-review" style={primaryStyle}>
                    ตรวจสอบก่อนยืนยัน
                  </button>
                  <Link to={returnPage} id="replacement-leave" style={secondaryStyle}>
                    ยกเลิก
                  </Link>
                </div>
              </form>
            )}

            {/* The summary waits for the token: a save sent without it is refused as if the grant were gone (#135). */}
            {step === 'summary' && csrfToken !== null && (
              <LoanSaveForm
                idPrefix="replacement"
                heading={`สรุปการ${REPLACE_LABEL}`}
                saveUrl={`/material-returns/${encodeURIComponent(id)}/replacements`}
                csrfToken={csrfToken}
                requestError={() => null}
                requestBody={requestBody}
                refusedList={refusedList}
                forbiddenMessage={`คุณไม่มีสิทธิ์${REPLACE_LABEL}`}
                refusedMessage={`ไม่สามารถบันทึกการ${REPLACE_LABEL}นี้ได้`}
                staleMessage={MATERIAL_REQUEST_STALE_MESSAGE}
                submitLabel={CONFIRM_REPLACEMENT_LABEL}
                dismissLabel="แก้ไข"
                // A new read goes back to the entry, so the lines are checked again against what it shows, the
                // Replaceable and Current Stock reloaded; a failed one shows neither.
                onRefresh={async () => {
                  const ok = (await read.refetch()).isSuccess;
                  setStep('entry');
                  return ok;
                }}
                // Saved, it lands on the new Replacement's page.
                onSaved={async (body) => {
                  navigate(`/replacements/${body.replacement_id}`);
                }}
                // Back to the entry with a new read, so each line shows what may still be replaced now.
                onCancel={() => {
                  void read.refetch();
                  setStep('entry');
                }}
                onPermissionRevoked={() => void read.refetch()}
              >
                {() => (
                  <>
                    <dl style={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '0.375rem 1rem', margin: '0 0 1rem 0', fontSize: '0.875rem' }}>
                      <dt style={{ fontWeight: 500, color: '#4b5563' }}>{REPLACEMENT_REASON_LABEL}</dt>
                      <dd id="replacement-summary-reason" style={{ margin: 0, whiteSpace: 'pre-line' }}>
                        {reason.trim()}
                      </dd>
                      <dt style={{ fontWeight: 500, color: '#4b5563' }}>{REPLACEMENT_DATE_LABEL}</dt>
                      <dd id="replacement-summary-date" style={{ margin: 0 }}>
                        {thaiDate(date!)}
                      </dd>
                      <dt style={{ fontWeight: 500, color: '#4b5563' }}>{RECIPIENT_NAME_LABEL}</dt>
                      <dd id="replacement-summary-recipient" style={{ margin: 0 }}>
                        {recipient.trim() || '-'}
                      </dd>
                      <dt style={{ fontWeight: 500, color: '#4b5563' }}>หมายเหตุ</dt>
                      <dd id="replacement-summary-note" style={{ margin: 0, whiteSpace: 'pre-line' }}>
                        {note.trim() || '-'}
                      </dd>
                    </dl>
                    <table id="replacement-summary" style={{ width: '100%', borderCollapse: 'collapse', marginBottom: '1rem' }}>
                      <thead>
                        <tr>
                          <th style={headStyle}>รายการที่รับคืน</th>
                          <th style={headStyle}>{STOCK_MATERIAL_LABEL}</th>
                          <th style={headStyle}>จำนวนที่{REPLACE_LABEL}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {lines.map((line, index) => (
                          <tr key={line.returnLine.id} data-testid={`replacement-summary-line-${index}`} style={{ borderBottom: '1px solid #f3f4f6' }}>
                            <td style={cellStyle}>
                              {line.returnLine.position + 1}. {line.returnLine.returned_stock_material.name}
                            </td>
                            <td style={cellStyle}>{stockMaterialName(line.stockMaterial)}</td>
                            <td style={cellStyle}>
                              {line.quantity} {line.unit.name}
                              <LineProblems problems={lineProblems[line.returnLine.id]} testId={`replacement-summary-problems-${index}`} />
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
 * F013-T5 (#337 R13): the Replacement form of a Material Return (จ่ายทดแทน), for a holder of material-issue:record. It
 * lists each Unusable Return Line in effect with something still to replace, with its Requested Item, what came back and
 * ทดแทนได้อีก in the Request Unit, and under each a Stock Material (the one that came back first, then the current
 * Compatible ones) with its คงเหลือ, a quantity and a Unit; a blank row is no line. The reason is required;
 * วันที่จ่ายทดแทน starts as today; ผู้รับวัสดุ and หมายเหตุ are optional. A summary of every line comes before
 * "ยืนยันการจ่ายทดแทน", a refusal shows on its lines with ทดแทนได้อีก reloaded, INSUFFICIENT_STOCK with คงเหลือ and the
 * shortfall, and a saved Replacement opens its own page.
 */
export const ReplacementCreate: React.FC = () => {
  const { id = '' } = useParams();
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } }));

  useEffect(() => () => queryClient.clear(), [queryClient]);

  return (
    <QueryClientProvider client={queryClient}>
      <ReplacementCreateContent id={id} />
    </QueryClientProvider>
  );
};
