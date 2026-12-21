import React, { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { thaiDate } from '../components/assignmentFacts';
import { convertedScaled, formatScaled, scaled, type ConvertedScaled } from '../components/exactDecimal';
import { LoanSaveForm } from '../components/LoanSaveForm';
import { CURRENT_STOCK_LABEL, INACTIVE_LABEL, NO_STOCK_MOVEMENT_LABEL, STOCK_MATERIAL_LABEL, UNIT_LABEL } from '../components/materialFacts';
import {
  CONFIRM_ISSUE_CORRECTION_LABEL,
  ISSUE_CORRECTION_LABEL,
  ISSUE_DATE_LABEL,
  ISSUE_NOTE_MAX_LENGTH,
  ISSUED_QUANTITY_LABEL,
  MATERIAL_ISSUE_LABEL,
  RECIPIENT_NAME_LABEL,
  RECIPIENT_NAME_MAX_LENGTH,
  REMAINING_TO_ISSUE_LABEL,
  issueNumberLine,
  type IssueContextStockMaterial,
  type IssueCorrectionContext,
  type IssueCorrectionContextItem,
  type IssueCorrectionContextLine,
  type IssueProblem,
  type NamedMaterialReturn,
} from '../components/materialIssueFacts';
import { useCsrfToken } from '../components/materialQueries';
import { RECALCULATE_LABEL } from '../components/materialReceiptFacts';
import { ALLOWED_QUANTITY_LABEL, REQUESTED_ITEM_LABEL, requestedItemAt } from '../components/materialRequestFacts';
import { RETURN_MATERIAL_LABEL, returnNumberLine } from '../components/materialReturnFacts';
import { fieldInputStyle, fieldLabelStyle } from '../components/ReferenceContextFields';
import { ENDED_COMPATIBLE_STOCK_MATERIAL_LABEL } from '../components/requestableMaterialFacts';
import { stockShortfallRefusal } from '../components/StockShortfallRefusal';
import { STRUCK_ROW, VoidedTag } from '../components/VoidedTag';

const LOAD_ERRORS: Record<number, string> = {
  403: `คุณไม่มีสิทธิ์${ISSUE_CORRECTION_LABEL} (403 Forbidden)`,
  404: `ไม่พบ${MATERIAL_ISSUE_LABEL}ที่ระบุ (404 Not Found)`,
  400: `ไม่พบ${MATERIAL_ISSUE_LABEL}ที่ระบุ`,
  409: `${MATERIAL_ISSUE_LABEL}นี้ถูกยกเลิกแล้ว จึง${ISSUE_CORRECTION_LABEL}ไม่ได้`,
};

const sectionStyle: React.CSSProperties = { border: '1px solid #e5e7eb', borderRadius: '6px', padding: '0.75rem 1rem', marginBottom: '1rem' };
const factStyle: React.CSSProperties = { fontSize: '0.8125rem', color: '#4b5563', margin: '0.25rem 0 0 0' };
const headStyle: React.CSSProperties = { textAlign: 'left', padding: '0.375rem 0.5rem', fontSize: '0.8125rem', color: '#4b5563', borderBottom: '1px solid #e5e7eb' };
const cellStyle: React.CSSProperties = { padding: '0.375rem 0.5rem', fontSize: '0.875rem', color: '#111827', verticalAlign: 'top' };
const problemStyle: React.CSSProperties = { fontSize: '0.8125rem', color: '#991b1b', margin: '0.25rem 0 0 0' };
const alertStyle: React.CSSProperties = { padding: '0.75rem 1rem', borderRadius: '6px', backgroundColor: '#fee2e2', color: '#991b1b', fontSize: '0.875rem', marginBottom: '1rem' };
const primaryStyle: React.CSSProperties = { padding: '0.5rem 1.25rem', backgroundColor: '#2563eb', color: '#ffffff', border: 'none', borderRadius: '6px', fontSize: '0.875rem', fontWeight: 500, cursor: 'pointer' };
const secondaryStyle: React.CSSProperties = { padding: '0.5rem 1rem', backgroundColor: '#f3f4f6', color: '#374151', border: '1px solid #d1d5db', borderRadius: '6px', fontSize: '0.875rem', textDecoration: 'none', cursor: 'pointer' };
const linkStyle: React.CSSProperties = { color: '#2563eb', textDecoration: 'underline' };

type Unit = { unit_id: string; name: string };

// A Stock Material as a choice names it: "(เลิกแล้ว)" once it is no longer a current Compatible Stock Material,
// "(หยุดใช้)" while Inactive, and its คงเหลือ (#305 R15).
const choiceName = (stockMaterial: IssueContextStockMaterial): string =>
  `${stockMaterial.name}${stockMaterial.is_compatible ? '' : ` (${ENDED_COMPATIBLE_STOCK_MATERIAL_LABEL})`}${stockMaterial.is_active ? '' : ` (${INACTIVE_LABEL})`} — ${
    stockMaterial.current_stock === null ? NO_STOCK_MOVEMENT_LABEL : `${CURRENT_STOCK_LABEL} ${stockMaterial.current_stock} ${stockMaterial.base_unit.name}`
  }`;

// The Units a Stock Material offers for a Requested Item: the Request Unit first while it is an active Unit, then its
// other active Units (#307 R13).
const unitChoices = (requestUnit: Unit, stockMaterial: IssueContextStockMaterial | undefined): Unit[] => {
  const units = (stockMaterial?.units ?? []).map(({ unit_id, name }) => ({ unit_id, name }));
  const request = units.find(({ unit_id }) => unit_id === requestUnit.unit_id);
  return request === undefined ? units : [request, ...units.filter(({ unit_id }) => unit_id !== requestUnit.unit_id)];
};

// What a line holds in the form, as typed.
interface LineEntry {
  stockMaterialId: string;
  unitId: string;
  quantity: string;
  recalculate: boolean;
}

// A line the form adds, for a Requested Item with an Allowed Quantity (#339 SQ6).
interface AddedEntry extends Omit<LineEntry, 'recalculate'> {
  key: number;
  requestedItemId: string;
}

// The form as it starts: each line in effect as recorded, the header as it is.
const entriesOf = (context: IssueCorrectionContext): Record<string, LineEntry> =>
  Object.fromEntries(
    context.lines
      .filter(({ is_voided: voided }) => !voided)
      .map((line) => [line.id, { stockMaterialId: line.stock_material.id, unitId: line.unit.id, quantity: line.quantity, recalculate: false }])
  );

// The same quantity, however it is written.
const sameQuantity = (a: string, b: string): boolean => {
  const left = scaled(a.trim());
  return left !== null && left === scaled(b);
};

// What a line or an added line names of the problems a refusal gives: the server's message unless the refusal gives
// the figures that put it right (#304 P6).
const problemText = (problem: IssueProblem, requestUnit: Unit | undefined): string => {
  if (problem.allowed_quantity !== undefined && requestUnit !== undefined) {
    return `ทำให้${ISSUED_QUANTITY_LABEL} ${problem.issued_quantity} ${requestUnit.name} เกิน${ALLOWED_QUANTITY_LABEL} ${problem.allowed_quantity} ${requestUnit.name}`;
  }
  if (problem.voided_material_returns !== undefined) {
    return `เปลี่ยน${STOCK_MATERIAL_LABEL}ไม่ได้ เพราะ${RETURN_MATERIAL_LABEL}ที่ยกเลิกแล้วอ้างถึงรายการนี้ ให้ยกเลิกรายการนี้แล้วเพิ่มรายการใหม่แทน`;
  }
  if (problem.held_by !== undefined) {
    if (problem.field === 'issue_date') {
      return `${ISSUE_DATE_LABEL}ต้องไม่หลังวันที่รับคืนของการ${RETURN_MATERIAL_LABEL}ต่อไปนี้`;
    }
    return problem.field.endsWith('.stock_material_id')
      ? `เปลี่ยน${STOCK_MATERIAL_LABEL}ไม่ได้ เพราะมีการ${RETURN_MATERIAL_LABEL}จากรายการนี้ ต้องยกเลิกการ${RETURN_MATERIAL_LABEL}ต่อไปนี้ก่อน`
      : `จำนวนน้อยกว่าที่รับคืนไปแล้ว ต้องยกเลิกการ${RETURN_MATERIAL_LABEL}ต่อไปนี้ก่อน`;
  }
  if (problem.in_effect_opening_balance !== undefined) {
    return `${ISSUE_DATE_LABEL}ต้องหลังวันที่ของยอดยกมา ${thaiDate(problem.in_effect_opening_balance.as_of_date)}`;
  }
  return problem.message;
};

// A problem with the Material Returns it names, each with a link to its page.
const ProblemItem: React.FC<{ problem: IssueProblem; requestUnit?: Unit }> = ({ problem, requestUnit }) => {
  const returns: NamedMaterialReturn[] = problem.held_by ?? problem.voided_material_returns ?? [];
  return (
    <p role="alert" style={problemStyle}>
      {problemText(problem, requestUnit)}
      {returns.map(({ material_return_id: returnId, return_number: number }) => (
        <React.Fragment key={returnId}>
          {' '}
          <Link to={`/material-returns/${returnId}`} style={linkStyle}>
            {RETURN_MATERIAL_LABEL} {returnNumberLine(number)}
          </Link>
        </React.Fragment>
      ))}
    </p>
  );
};

const Problems: React.FC<{ problems: IssueProblem[] | undefined; requestUnit?: Unit; testId: string }> = ({ problems, requestUnit, testId }) =>
  problems === undefined ? null : (
    <div data-testid={testId}>
      {problems.map((problem) => (
        <ProblemItem key={`${problem.field} ${problem.message}`} problem={problem} requestUnit={requestUnit} />
      ))}
    </div>
  );

// What a quantity counts in the Request Unit, said under its field while it is in another Unit: by the factors recorded
// on a line that keeps them, by today's otherwise.
const ConversionNote: React.FC<{ converted: ConvertedScaled; unitId: string; requestUnit: Unit; testId: string }> = ({ converted, unitId, requestUnit, testId }) =>
  unitId === requestUnit.unit_id || converted === null ? null : (
    <p data-testid={testId} style={factStyle}>
      {converted === 'inexact' ? `ไม่ลงตัวเป็น${requestUnit.name}ในทศนิยม 4 ตำแหน่ง` : `= ${formatScaled(converted)} ${requestUnit.name}`}
    </p>
  );

const MaterialIssueCorrectContent: React.FC<{ id: string }> = ({ id }) => {
  const navigate = useNavigate();
  const issuePage = `/material-issues/${encodeURIComponent(id)}`;
  // #339 R14: entry, then a summary of what changes before "ยืนยันการแก้ไข"; nothing is saved before it.
  const [step, setStep] = useState<'entry' | 'summary'>('entry');
  // null until the read comes: then each line in effect as recorded, and the header as it is.
  const [entries, setEntries] = useState<Record<string, LineEntry> | null>(null);
  const [added, setAdded] = useState<AddedEntry[]>([]);
  const nextKey = useRef(0);
  const [issueDate, setIssueDate] = useState('');
  const [recipient, setRecipient] = useState('');
  const [note, setNote] = useState('');
  const [reason, setReason] = useState('');
  const [entryError, setEntryError] = useState<string | null>(null);
  // The problems a refusal names on each line by its id, on each added line by its key, and the others; a refusal
  // names a line by its place in the request sent.
  const [lineProblems, setLineProblems] = useState<Record<string, IssueProblem[]>>({});
  const [addedProblems, setAddedProblems] = useState<Record<number, IssueProblem[]>>({});
  const [otherProblems, setOtherProblems] = useState<IssueProblem[]>([]);
  const sentRef = useRef<{ lines: string[]; added: number[] }>({ lines: [], added: [] });

  const read = useQuery<IssueCorrectionContext, Error & { status?: number }>({
    queryKey: ['material-issue-correction-context', id],
    queryFn: async ({ signal }) => {
      const res = await fetch(`/material-issues/${encodeURIComponent(id)}/correction-context`, { credentials: 'include', signal });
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
  // Each read starts the form again from what it shows: a form sends only what it shows (CODING_STANDARDS).
  useEffect(() => {
    if (context !== undefined) {
      setEntries(entriesOf(context));
      setAdded([]);
      setIssueDate(context.issue_date);
      setRecipient(context.recipient_name ?? '');
      setNote(context.note ?? '');
    }
  }, [context]);
  // The write waits for the token: a request sent without it is refused as if the grant were gone (#135).
  const session = useCsrfToken(read.isSuccess);
  const csrfToken = session.data ?? null;

  const inEffect = (context?.lines ?? []).filter(({ is_voided: voided }) => !voided);
  const itemOf = (itemId: string): IssueCorrectionContextItem | undefined => context?.requested_items.find(({ id: found }) => found === itemId);
  const requestUnitOf = (line: IssueCorrectionContextLine): Unit | undefined => itemOf(line.requested_item_id)?.request_unit;
  const entryOf = (line: IssueCorrectionContextLine): LineEntry =>
    entries?.[line.id] ?? { stockMaterialId: line.stock_material.id, unitId: line.unit.id, quantity: line.quantity, recalculate: false };
  // A line keeps its Stock Material and Unit: only then may it be recalculated, and its quantity counts by the factors
  // recorded (Q29).
  const keepsPair = (line: IssueCorrectionContextLine, entry: LineEntry): boolean => entry.stockMaterialId === line.stock_material.id && entry.unitId === line.unit.id;
  // The Units a line's field offers: its Stock Material's active Units, and the Unit it was handed over in while it keeps
  // its Stock Material, active or not.
  const lineUnits = (line: IssueCorrectionContextLine, entry: LineEntry): Unit[] => {
    const choice = line.choices.find(({ stock_material_id: found }) => found === entry.stockMaterialId);
    const units = unitChoices(requestUnitOf(line) ?? { unit_id: line.unit.id, name: line.unit.name }, choice);
    const own = { unit_id: line.unit.id, name: line.unit.name };
    return entry.stockMaterialId === line.stock_material.id && !units.some(({ unit_id }) => unit_id === own.unit_id) ? [own, ...units] : units;
  };
  // A line the form changes: another Stock Material, Unit or quantity, or recalculated. Only those are sent.
  const changes = (line: IssueCorrectionContextLine, entry: LineEntry): boolean =>
    !keepsPair(line, entry) || !sameQuantity(entry.quantity, line.quantity) || (entry.recalculate && keepsPair(line, entry));
  const changedLines = inEffect.filter((line) => changes(line, entryOf(line)));
  // An added line is sent once it names a Stock Material and a quantity.
  const addedLines = added.filter((entry) => entry.stockMaterialId !== '' && entry.unitId !== '' && entry.quantity.trim() !== '');
  const headerChanges = context
    ? ([
        [ISSUE_DATE_LABEL, context.issue_date, issueDate, thaiDate],
        [RECIPIENT_NAME_LABEL, context.recipient_name ?? '', recipient.trim(), (value: string) => value],
        ['หมายเหตุ', context.note ?? '', note.trim(), (value: string) => value],
      ] as const).filter(([, before, after]) => before !== after)
    : [];

  // What a line counts in the Request Unit as entered.
  const convertedOf = (line: IssueCorrectionContextLine, entry: LineEntry): ConvertedScaled => {
    if (keepsPair(line, entry) && !entry.recalculate) {
      return convertedScaled(entry.quantity.trim(), line.conversion_factor, line.request_unit_conversion_factor);
    }
    const choice = line.choices.find(({ stock_material_id: found }) => found === entry.stockMaterialId);
    const factorOf = (unitId: string) => choice?.units.find(({ unit_id }) => unit_id === unitId)?.conversion_factor;
    const from = factorOf(entry.unitId);
    const to = choice?.request_unit?.conversion_factor;
    return from === undefined || to === undefined || to === null ? null : convertedScaled(entry.quantity.trim(), from, to);
  };

  const setEntry = (lineId: string, change: Partial<LineEntry>) => setEntries((current) => (current === null ? current : { ...current, [lineId]: { ...current[lineId], ...change } }));
  const setAddedEntry = (key: number, change: Partial<AddedEntry>) => setAdded((current) => current.map((entry) => (entry.key === key ? { ...entry, ...change } : entry)));

  const toSummary = (e: React.FormEvent) => {
    e.preventDefault();
    if (issueDate === '') {
      setEntryError(`กรุณากรอก${ISSUE_DATE_LABEL}`);
      return;
    }
    if (changedLines.length === 0 && addedLines.length === 0 && headerChanges.length === 0) {
      setEntryError('ยังไม่มีสิ่งที่แก้ไข');
      return;
    }
    if (reason.trim() === '') {
      setEntryError('กรุณากรอกเหตุผลที่แก้ไข');
      return;
    }
    setEntryError(null);
    // A refusal's problems name what was sent then: the summary shows what will be sent now.
    setLineProblems({});
    setAddedProblems({});
    setOtherProblems([]);
    setStep('summary');
  };

  // Called once per send: it remembers which line went where.
  const requestBody = (): Record<string, unknown> => {
    sentRef.current = { lines: changedLines.map(({ id: lineId }) => lineId), added: addedLines.map(({ key }) => key) };
    return {
      expected_version: context!.version,
      reason,
      // The server trims ผู้รับวัสดุ and the note and keeps a blank one as absent (P11).
      issue_date: issueDate,
      recipient_name: recipient,
      note,
      lines: changedLines.map((line) => {
        const entry = entryOf(line);
        return {
          line_id: line.id,
          stock_material_id: entry.stockMaterialId,
          unit_id: entry.unitId,
          quantity: entry.quantity.trim(),
          ...(keepsPair(line, entry) && entry.recalculate ? { recalculate: true } : {}),
        };
      }),
      added_lines: addedLines.map((entry) => ({ requested_item_id: entry.requestedItemId, stock_material_id: entry.stockMaterialId, unit_id: entry.unitId, quantity: entry.quantity.trim() })),
    };
  };

  // NOT_CORRECTABLE and HELD_BY_LATER_RECORD name each problem by its field (#339 R5, R6): one of a line shows on that
  // line, here and back on the entry, the others above the summary; INSUFFICIENT_STOCK lists each Stock Material short.
  const refusedList = (body: any): React.ReactNode => {
    if (body?.code === 'VOIDED') {
      return <p style={{ margin: 0 }}>{LOAD_ERRORS[409]} หรือมีรายการที่ถูกยกเลิกไปแล้ว กรุณาโหลดข้อมูลล่าสุด</p>;
    }
    const shortfall = stockShortfallRefusal(body, 'material-issue-correct-shortfalls');
    if (shortfall !== null) {
      return shortfall;
    }
    if (body?.code !== 'NOT_CORRECTABLE' && body?.code !== 'HELD_BY_LATER_RECORD') {
      return null;
    }
    const named: IssueProblem[] = body.problems ?? [];
    const byLine: Record<string, IssueProblem[]> = {};
    const byAdded: Record<number, IssueProblem[]> = {};
    const others: IssueProblem[] = [];
    for (const problem of named) {
      const line = /^lines\[(\d+)\]/.exec(problem.field);
      const add = /^added_lines\[(\d+)\]/.exec(problem.field);
      const lineId = line === null ? undefined : sentRef.current.lines[Number(line[1])];
      const addedKey = add === null ? undefined : sentRef.current.added[Number(add[1])];
      if (lineId !== undefined) {
        byLine[lineId] = [...(byLine[lineId] ?? []), problem];
      } else if (addedKey !== undefined) {
        byAdded[addedKey] = [...(byAdded[addedKey] ?? []), problem];
      } else {
        others.push(problem);
      }
    }
    setLineProblems(byLine);
    setAddedProblems(byAdded);
    setOtherProblems(others);
    return (
      <>
        <p style={{ margin: 0 }}>ยังบันทึกการ{ISSUE_CORRECTION_LABEL}ไม่ได้ กรุณากด "แก้ไข" แล้วแก้ตามที่ระบุ</p>
        {others.length > 0 && (
          <div data-testid="material-issue-correct-problems" style={{ marginTop: '0.5rem' }}>
            {others.map((problem) => (
              <ProblemItem key={`${problem.field} ${problem.message}`} problem={problem} />
            ))}
          </div>
        )}
      </>
    );
  };

  // A line as the summary says it: its Stock Material, quantity and Unit.
  const lineWords = (stockMaterial: string, quantity: string, unit: string) => `${stockMaterial} ${quantity} ${unit}`;
  const choiceOf = (choices: IssueContextStockMaterial[], stockMaterialId: string) => choices.find(({ stock_material_id: found }) => found === stockMaterialId);
  const unitName = (units: Unit[], unitId: string) => units.find(({ unit_id }) => unit_id === unitId)?.name ?? '';

  return (
    <main style={{ minHeight: '100vh', backgroundColor: '#f3f4f6', padding: '1rem', fontFamily: 'system-ui, -apple-system, sans-serif', boxSizing: 'border-box' }}>
      <div style={{ maxWidth: '1000px', margin: '0 auto', backgroundColor: '#ffffff', borderRadius: '8px', boxShadow: '0 1px 3px 0 rgba(0, 0, 0, 0.1)', padding: '1.25rem', boxSizing: 'border-box' }}>
        <Link to={issuePage} id="back-material-issue-link" style={{ color: '#4b5563', textDecoration: 'none', fontSize: '0.875rem', fontWeight: 500 }}>
          ← กลับสู่{MATERIAL_ISSUE_LABEL}
        </Link>

        {read.isError && (
          <div role="alert" id="material-issue-correct-error" style={{ ...alertStyle, margin: '1rem 0' }}>
            {LOAD_ERRORS[Number(read.error.status)] ?? `เกิดข้อผิดพลาดในการโหลดข้อมูล${MATERIAL_ISSUE_LABEL}`}
          </div>
        )}
        {read.isPending && (
          <div role="status" aria-busy="true" style={{ padding: '2rem', textAlign: 'center', color: '#6b7280', fontSize: '0.875rem' }}>
            กำลังโหลดข้อมูล{MATERIAL_ISSUE_LABEL}...
          </div>
        )}

        {context && entries !== null && (
          <>
            <h1 style={{ fontSize: '1.5rem', fontWeight: 700, color: '#111827', margin: '1rem 0 1.5rem 0' }}>
              {ISSUE_CORRECTION_LABEL} {MATERIAL_ISSUE_LABEL} {issueNumberLine(context.issue_number)}
            </h1>

            {step === 'entry' && (
              <form id="material-issue-correct-entry" noValidate onSubmit={toSummary}>
                {entryError !== null && (
                  <div role="alert" id="material-issue-correct-entry-error" style={alertStyle}>
                    {entryError}
                  </div>
                )}
                {otherProblems.length > 0 && (
                  <div role="alert" data-testid="material-issue-correct-entry-problems" style={alertStyle}>
                    {otherProblems.map((problem) => (
                      <ProblemItem key={`${problem.field} ${problem.message}`} problem={problem} />
                    ))}
                  </div>
                )}

                <section style={sectionStyle} aria-label="รายการที่จ่าย">
                  <h2 style={{ fontSize: '1rem', fontWeight: 600, color: '#111827', margin: 0 }}>รายการที่จ่าย</h2>
                  <div style={{ overflowX: 'auto' }}>
                    <table id="material-issue-correct-lines" style={{ width: '100%', borderCollapse: 'collapse', marginTop: '0.5rem' }}>
                      <thead>
                        <tr>
                          <th style={headStyle}>{REQUESTED_ITEM_LABEL}</th>
                          <th style={headStyle}>{STOCK_MATERIAL_LABEL}</th>
                          <th style={headStyle}>จำนวนที่จ่าย</th>
                        </tr>
                      </thead>
                      <tbody>
                        {context.lines.map((line) => {
                          const item = itemOf(line.requested_item_id);
                          const requestUnit = requestUnitOf(line);
                          // F013-T6 (#338 R11): a voided line stays shown, struck through, as ยกเลิกแล้ว, with no field.
                          if (line.is_voided) {
                            return (
                              <tr key={line.id} data-testid={`correct-line-${line.position}`} style={{ borderBottom: '1px solid #f3f4f6', ...STRUCK_ROW }}>
                                <td style={cellStyle}>{item === undefined ? '-' : `${requestedItemAt(item.position)}: ${item.requestable_material.name}`}</td>
                                <td style={cellStyle}>
                                  {line.stock_material.name}
                                  <VoidedTag testId={`correct-line-${line.position}-voided`} />
                                </td>
                                <td style={cellStyle}>{lineWords('', line.quantity, line.unit.name).trim()}</td>
                              </tr>
                            );
                          }
                          const entry = entryOf(line);
                          const units = lineUnits(line, entry);
                          return (
                            <tr key={line.id} data-testid={`correct-line-${line.position}`} style={{ borderBottom: '1px solid #f3f4f6' }}>
                              <td style={cellStyle}>
                                {item === undefined ? '-' : `${requestedItemAt(item.position)}: ${item.requestable_material.name}`}
                                {/* Q14: what came back of the line, and each Material Return in effect holding it. */}
                                {line.held_by.length > 0 && (
                                  <p data-testid={`correct-line-returned-${line.position}`} style={factStyle}>
                                    รับคืนแล้ว {line.returned} {line.base_unit.name}:{' '}
                                    {line.held_by.map(({ material_return_id: returnId, return_number: number }) => (
                                      <React.Fragment key={returnId}>
                                        <Link to={`/material-returns/${returnId}`} style={linkStyle}>
                                          {returnNumberLine(number)}
                                        </Link>{' '}
                                      </React.Fragment>
                                    ))}
                                  </p>
                                )}
                              </td>
                              <td style={cellStyle}>
                                <select
                                  id={`correct-line-stock-material-${line.position}`}
                                  aria-label={`${STOCK_MATERIAL_LABEL} รายการที่ ${line.position + 1}`}
                                  value={entry.stockMaterialId}
                                  onChange={(e) => {
                                    const choice = choiceOf(line.choices, e.target.value);
                                    setEntry(line.id, { stockMaterialId: e.target.value, unitId: unitChoices(requestUnit ?? { unit_id: '', name: '' }, choice)[0]?.unit_id ?? '', recalculate: false });
                                  }}
                                  style={{ ...fieldInputStyle, width: 'auto', maxWidth: '100%' }}
                                >
                                  {line.choices.map((choice) => (
                                    <option key={choice.stock_material_id} value={choice.stock_material_id}>
                                      {choiceName(choice)}
                                    </option>
                                  ))}
                                </select>
                              </td>
                              <td style={cellStyle}>
                                <input
                                  id={`correct-line-quantity-${line.position}`}
                                  type="text"
                                  inputMode="decimal"
                                  aria-label={`จำนวนที่จ่าย รายการที่ ${line.position + 1}`}
                                  value={entry.quantity}
                                  onChange={(e) => setEntry(line.id, { quantity: e.target.value })}
                                  style={{ ...fieldInputStyle, width: '8rem' }}
                                />{' '}
                                <select
                                  id={`correct-line-unit-${line.position}`}
                                  aria-label={`${UNIT_LABEL} รายการที่ ${line.position + 1}`}
                                  value={entry.unitId}
                                  onChange={(e) => setEntry(line.id, { unitId: e.target.value, recalculate: false })}
                                  style={{ ...fieldInputStyle, width: 'auto' }}
                                >
                                  {units.map((unit) => (
                                    <option key={unit.unit_id} value={unit.unit_id}>
                                      {unit.name}
                                    </option>
                                  ))}
                                </select>
                                {/* #339 R3: only a line that keeps its Stock Material and Unit may take today's factors. */}
                                {keepsPair(line, entry) && (
                                  <label style={{ display: 'block', fontSize: '0.8125rem', color: '#374151', marginTop: '0.25rem' }}>
                                    <input
                                      type="checkbox"
                                      id={`correct-line-recalculate-${line.position}`}
                                      checked={entry.recalculate}
                                      onChange={(e) => setEntry(line.id, { recalculate: e.target.checked })}
                                    />{' '}
                                    {RECALCULATE_LABEL}
                                  </label>
                                )}
                                {requestUnit !== undefined && (
                                  <ConversionNote converted={convertedOf(line, entry)} unitId={entry.unitId} requestUnit={requestUnit} testId={`correct-line-conversion-${line.position}`} />
                                )}
                                <Problems problems={lineProblems[line.id]} requestUnit={requestUnit} testId={`correct-line-problems-${line.position}`} />
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </section>

                {/* Story 52: a line left out, for a Requested Item with an Allowed Quantity (#339 SQ6). */}
                <section style={sectionStyle} aria-label="รายการที่เพิ่ม">
                  <h2 style={{ fontSize: '1rem', fontWeight: 600, color: '#111827', margin: 0 }}>รายการที่ตกหล่น</h2>
                  {added.map((entry, index) => {
                    const item = itemOf(entry.requestedItemId);
                    const choice = item === undefined ? undefined : choiceOf(item.stock_materials, entry.stockMaterialId);
                    const units = item === undefined ? [] : unitChoices(item.request_unit, choice);
                    return (
                      <div key={entry.key} data-testid={`correct-added-${index}`} style={{ borderTop: index === 0 ? 'none' : '1px solid #f3f4f6', padding: '0.5rem 0' }}>
                        <select
                          id={`correct-added-item-${index}`}
                          aria-label={`${REQUESTED_ITEM_LABEL} รายการที่เพิ่ม ${index + 1}`}
                          value={entry.requestedItemId}
                          onChange={(e) => setAddedEntry(entry.key, { requestedItemId: e.target.value, stockMaterialId: '', unitId: '' })}
                          style={{ ...fieldInputStyle, width: 'auto', maxWidth: '100%' }}
                        >
                          {context.requested_items.map((offered) => (
                            <option key={offered.id} value={offered.id}>
                              {requestedItemAt(offered.position)}: {offered.requestable_material.name}
                            </option>
                          ))}
                        </select>
                        {item !== undefined && (
                          <p data-testid={`correct-added-facts-${index}`} style={factStyle}>
                            {ALLOWED_QUANTITY_LABEL} {item.allowed_quantity} · {ISSUED_QUANTITY_LABEL} {item.issued_quantity} · {REMAINING_TO_ISSUE_LABEL} {item.remaining_to_issue ?? '-'} {item.request_unit.name}
                          </p>
                        )}
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', marginTop: '0.25rem', alignItems: 'center' }}>
                          <select
                            id={`correct-added-stock-material-${index}`}
                            aria-label={`${STOCK_MATERIAL_LABEL} รายการที่เพิ่ม ${index + 1}`}
                            value={entry.stockMaterialId}
                            onChange={(e) => {
                              const picked = item === undefined ? undefined : choiceOf(item.stock_materials, e.target.value);
                              setAddedEntry(entry.key, { stockMaterialId: e.target.value, unitId: item === undefined ? '' : (unitChoices(item.request_unit, picked)[0]?.unit_id ?? '') });
                            }}
                            style={{ ...fieldInputStyle, width: 'auto', maxWidth: '100%' }}
                          >
                            <option value="">เลือก{STOCK_MATERIAL_LABEL}</option>
                            {(item?.stock_materials ?? []).map((offered) => (
                              <option key={offered.stock_material_id} value={offered.stock_material_id}>
                                {choiceName(offered)}
                              </option>
                            ))}
                          </select>
                          <input
                            id={`correct-added-quantity-${index}`}
                            type="text"
                            inputMode="decimal"
                            aria-label={`จำนวนที่จ่าย รายการที่เพิ่ม ${index + 1}`}
                            value={entry.quantity}
                            onChange={(e) => setAddedEntry(entry.key, { quantity: e.target.value })}
                            style={{ ...fieldInputStyle, width: '8rem' }}
                          />
                          <select
                            id={`correct-added-unit-${index}`}
                            aria-label={`${UNIT_LABEL} รายการที่เพิ่ม ${index + 1}`}
                            value={entry.unitId}
                            onChange={(e) => setAddedEntry(entry.key, { unitId: e.target.value })}
                            style={{ ...fieldInputStyle, width: 'auto' }}
                          >
                            {units.map((unit) => (
                              <option key={unit.unit_id} value={unit.unit_id}>
                                {unit.name}
                              </option>
                            ))}
                          </select>
                          <button type="button" id={`correct-added-remove-${index}`} onClick={() => setAdded((current) => current.filter(({ key }) => key !== entry.key))} style={secondaryStyle}>
                            เอาออก
                          </button>
                        </div>
                        <Problems problems={addedProblems[entry.key]} requestUnit={item?.request_unit} testId={`correct-added-problems-${index}`} />
                      </div>
                    );
                  })}
                  {context.requested_items.length > 0 && (
                    <button
                      type="button"
                      id="correct-add-line"
                      onClick={() => {
                        const key = nextKey.current++;
                        setAdded((current) => [...current, { key, requestedItemId: context.requested_items[0].id, stockMaterialId: '', unitId: '', quantity: '' }]);
                      }}
                      style={{ ...secondaryStyle, marginTop: '0.5rem' }}
                    >
                      เพิ่มรายการ
                    </button>
                  )}
                </section>

                <div style={{ display: 'grid', gap: '0.75rem', marginBottom: '1rem', maxWidth: '32rem' }}>
                  <div>
                    <label htmlFor="material-issue-correct-date" style={fieldLabelStyle}>
                      {ISSUE_DATE_LABEL}
                    </label>
                    <input
                      id="material-issue-correct-date"
                      type="date"
                      value={issueDate}
                      min={context.request_date}
                      max={context.today}
                      onChange={(e) => setIssueDate(e.target.value)}
                      style={fieldInputStyle}
                    />
                  </div>
                  <div>
                    <label htmlFor="material-issue-correct-recipient" style={fieldLabelStyle}>
                      {RECIPIENT_NAME_LABEL} (ไม่บังคับ)
                    </label>
                    <input
                      id="material-issue-correct-recipient"
                      type="text"
                      value={recipient}
                      maxLength={RECIPIENT_NAME_MAX_LENGTH}
                      onChange={(e) => setRecipient(e.target.value)}
                      style={fieldInputStyle}
                    />
                  </div>
                  <div>
                    <label htmlFor="material-issue-correct-note" style={fieldLabelStyle}>
                      หมายเหตุ (ไม่บังคับ)
                    </label>
                    <textarea id="material-issue-correct-note" value={note} maxLength={ISSUE_NOTE_MAX_LENGTH} rows={3} onChange={(e) => setNote(e.target.value)} style={fieldInputStyle} />
                  </div>
                  <div>
                    <label htmlFor="material-issue-correct-reason" style={fieldLabelStyle}>
                      เหตุผลที่แก้ไข
                    </label>
                    <textarea id="material-issue-correct-reason" value={reason} maxLength={2000} rows={3} onChange={(e) => setReason(e.target.value)} style={fieldInputStyle} />
                  </div>
                </div>

                <div style={{ display: 'flex', gap: '0.75rem', alignItems: 'center' }}>
                  <button type="submit" id="material-issue-correct-review" style={primaryStyle}>
                    ตรวจสอบก่อนยืนยัน
                  </button>
                  <Link to={issuePage} id="material-issue-correct-leave" style={secondaryStyle}>
                    ยกเลิก
                  </Link>
                </div>
              </form>
            )}

            {/* The summary waits for the token: a save sent without it is refused as if the grant were gone (#135). */}
            {step === 'summary' && csrfToken !== null && (
              <LoanSaveForm
                idPrefix="material-issue-correct"
                heading={`สรุปการ${ISSUE_CORRECTION_LABEL}`}
                saveUrl={`/material-issues/${encodeURIComponent(id)}/correct`}
                csrfToken={csrfToken}
                requestError={() => null}
                requestBody={requestBody}
                refusedList={refusedList}
                forbiddenMessage={`คุณไม่มีสิทธิ์${ISSUE_CORRECTION_LABEL}`}
                refusedMessage={`ไม่สามารถบันทึกการ${ISSUE_CORRECTION_LABEL}นี้ได้`}
                staleMessage={`มีผู้แก้ไข${MATERIAL_ISSUE_LABEL}นี้ไปแล้ว กรุณาโหลดข้อมูลล่าสุดแล้วตรวจสอบอีกครั้ง`}
                submitLabel={CONFIRM_ISSUE_CORRECTION_LABEL}
                dismissLabel="แก้ไข"
                // A new read starts the form again from what it shows; a failed one shows neither.
                onRefresh={async () => {
                  const ok = (await read.refetch()).isSuccess;
                  setStep('entry');
                  return ok;
                }}
                onSaved={async () => {
                  navigate(issuePage, { state: { corrected: true } });
                }}
                onCancel={() => setStep('entry')}
                onPermissionRevoked={() => void read.refetch()}
              >
                {() => (
                  <ul id="material-issue-correct-summary" style={{ margin: '0 0 1rem 0', paddingLeft: '1.25rem', fontSize: '0.875rem', color: '#111827' }}>
                    {headerChanges.map(([label, before, after, shown]) => (
                      <li key={label}>
                        {label} {before === '' ? '-' : shown(before)} → {after === '' ? '-' : shown(after)}
                      </li>
                    ))}
                    {changedLines.map((line) => {
                      const entry = entryOf(line);
                      const choice = choiceOf(line.choices, entry.stockMaterialId);
                      const converted = convertedOf(line, entry);
                      const requestUnit = requestUnitOf(line);
                      return (
                        <li key={line.id} data-testid={`correct-summary-line-${line.position}`}>
                          รายการที่ {line.position + 1}: {lineWords(line.stock_material.name, line.quantity, line.unit.name)} →{' '}
                          {lineWords(choice?.name ?? line.stock_material.name, entry.quantity.trim(), unitName(lineUnits(line, entry), entry.unitId))}
                          {requestUnit !== undefined && entry.unitId !== requestUnit.unit_id && typeof converted === 'bigint' && ` (= ${formatScaled(converted)} ${requestUnit.name})`}
                          {keepsPair(line, entry) && entry.recalculate && ` — ${RECALCULATE_LABEL}`}
                          <Problems problems={lineProblems[line.id]} requestUnit={requestUnit} testId={`correct-summary-problems-${line.position}`} />
                        </li>
                      );
                    })}
                    {addedLines.map((entry, index) => {
                      const item = itemOf(entry.requestedItemId);
                      const choice = item === undefined ? undefined : choiceOf(item.stock_materials, entry.stockMaterialId);
                      return (
                        <li key={entry.key} data-testid={`correct-summary-added-${index}`}>
                          เพิ่มรายการ{item === undefined ? '' : ` (${requestedItemAt(item.position)})`}:{' '}
                          {lineWords(choice?.name ?? '', entry.quantity.trim(), item === undefined ? '' : unitName(unitChoices(item.request_unit, choice), entry.unitId))}
                          <Problems problems={addedProblems[entry.key]} requestUnit={item?.request_unit} testId={`correct-summary-added-problems-${index}`} />
                        </li>
                      );
                    })}
                    <li data-testid="correct-summary-reason" style={{ whiteSpace: 'pre-line' }}>
                      เหตุผล: {reason.trim()}
                    </li>
                  </ul>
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
 * F013-T7 (#339 R14): the Issue Correction form ("แก้ไขรายการที่บันทึกผิด") of a Material Issue, for a holder of
 * material-issue:record. Each line in effect shows its Requested Item, its Stock Material among its own and the current
 * Compatible Stock Materials, its quantity and Unit, and "คำนวณใหม่ด้วยอัตราแปลงปัจจุบัน" while it keeps its Stock Material
 * and Unit; what came back of it links each Material Return holding it. A voided line stays shown as ยกเลิกแล้ว. A line
 * left out may be added for a Requested Item with an Allowed Quantity. The Issue Date, ผู้รับวัสดุ and หมายเหตุ start as
 * recorded, and a reason is required. A summary of what changes comes before "ยืนยันการแก้ไข"; refusals show on their
 * lines with links to each Material Return, and a saved correction returns to the Material Issue page with a notice.
 */
export const MaterialIssueCorrect: React.FC = () => {
  const { id = '' } = useParams();
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } }));

  useEffect(() => () => queryClient.clear(), [queryClient]);

  return (
    <QueryClientProvider client={queryClient}>
      <MaterialIssueCorrectContent id={id} />
    </QueryClientProvider>
  );
};
