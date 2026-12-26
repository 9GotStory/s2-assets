import React, { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { thaiDate } from '../components/assignmentFacts';
import { scaled } from '../components/exactDecimal';
import { LoanSaveForm } from '../components/LoanSaveForm';
import { STOCK_MATERIAL_LABEL, UNIT_LABEL } from '../components/materialFacts';
import {
  CONFIRM_ISSUE_CORRECTION_LABEL,
  ISSUE_CORRECTION_LABEL,
  ISSUE_DATE_LABEL,
  ISSUE_NOTE_MAX_LENGTH,
  ISSUED_QUANTITY_LABEL,
  MATERIAL_ISSUE_FIELD_LABELS,
  MATERIAL_ISSUE_LABEL,
  RECIPIENT_NAME_LABEL,
  RECIPIENT_NAME_MAX_LENGTH,
  issueNumberLine,
  stockLine,
  stockMaterialName,
  type IssueContextStockMaterial,
  type IssueCorrectionContext,
  type IssueCorrectionContextItem,
  type IssueCorrectionContextLine,
} from '../components/materialIssueFacts';
import { useCsrfToken } from '../components/materialQueries';
import { RECALCULATE_LABEL } from '../components/materialReceiptFacts';
import { ALLOWED_QUANTITY_LABEL, REQUESTED_ITEM_LABEL, requestedItemAt } from '../components/materialRequestFacts';
import { returnNumberLine } from '../components/materialReturnFacts';
import { fieldInputStyle, fieldLabelStyle } from '../components/ReferenceContextFields';
import { LineRefusals } from '../components/RefusalProblems';
import type { RefusalNames, RefusalProblem } from '../components/refusalText';
import { stockShortfallRefusal } from '../components/StockShortfallRefusal';
import { STRUCK_ROW, VoidedTag } from '../components/VoidedTag';

const LOAD_ERRORS: Record<number, string> = {
  403: `คุณไม่มีสิทธิ์${ISSUE_CORRECTION_LABEL} (403 Forbidden)`,
  404: `ไม่พบ${MATERIAL_ISSUE_LABEL}ที่ระบุ (404 Not Found)`,
  409: `${MATERIAL_ISSUE_LABEL}นี้ถูกยกเลิกแล้ว จึง${ISSUE_CORRECTION_LABEL}ไม่ได้`,
};

const sectionStyle: React.CSSProperties = { border: '1px solid #e5e7eb', borderRadius: '6px', padding: '0.75rem 1rem', marginBottom: '1rem' };
const factStyle: React.CSSProperties = { fontSize: '0.8125rem', color: '#4b5563', margin: '0.25rem 0 0 0' };
const headStyle: React.CSSProperties = { textAlign: 'left', padding: '0.375rem 0.5rem', fontSize: '0.8125rem', color: '#4b5563', borderBottom: '1px solid #e5e7eb' };
const cellStyle: React.CSSProperties = { padding: '0.375rem 0.5rem', fontSize: '0.875rem', color: '#111827', verticalAlign: 'top' };
const alertStyle: React.CSSProperties = { padding: '0.75rem 1rem', borderRadius: '6px', backgroundColor: '#fee2e2', color: '#991b1b', fontSize: '0.875rem', marginBottom: '1rem' };
const primaryStyle: React.CSSProperties = { padding: '0.5rem 1.25rem', backgroundColor: '#2563eb', color: '#ffffff', border: 'none', borderRadius: '6px', fontSize: '0.875rem', fontWeight: 500, cursor: 'pointer' };
const secondaryStyle: React.CSSProperties = { padding: '0.5rem 1rem', backgroundColor: '#f3f4f6', color: '#374151', border: '1px solid #d1d5db', borderRadius: '6px', fontSize: '0.875rem', textDecoration: 'none', cursor: 'pointer' };
const linkStyle: React.CSSProperties = { color: '#2563eb', textDecoration: 'underline' };

type Unit = { unit_id: string; name: string };

// The active Units of a Stock Material, none before one is chosen.
const unitChoices = (stockMaterial: IssueContextStockMaterial | undefined): Unit[] => (stockMaterial?.units ?? []).map(({ unit_id, name }) => ({ unit_id, name }));

const choiceOf = (choices: IssueContextStockMaterial[], stockMaterialId: string) => choices.find(({ stock_material_id: found }) => found === stockMaterialId);

// A Stock Material a line may take, with its state and Current Stock, so that they are known before a save (#339 D4,
// story 65).
const choiceText = (stockMaterial: IssueContextStockMaterial): string => `${stockMaterialName(stockMaterial)} · ${stockLine(stockMaterial)}`;

// What a line holds in the form, as typed. `recalculate` is set only while the line keeps its Stock Material and Unit:
// changing either clears it.
interface LineEntry {
  stockMaterialId: string;
  unitId: string;
  quantity: string;
  recalculate: boolean;
}

// A line the form adds, for a Requested Item with an Allowed Quantity (#339 SQ6); its Unit is chosen with its Stock
// Material.
interface AddedEntry {
  key: number;
  requestedItemId: string;
  stockMaterialId: string;
  unitId?: string;
  quantity: string;
}

// The same quantity, however it is written; what is not a decimal is a change, which the server refuses.
const sameQuantity = (a: string, b: string): boolean => scaled(a.trim()) === scaled(b);

// #370 SQ1: a line's number, on the entry, in the summary and where another line's problem names it.
const recordedLineAt = (position: number): string => `รายการที่ ${position + 1}`;
const addedLineAt = (index: number): string => `รายการที่เพิ่ม ${index + 1}`;

const REASON_LABEL = 'เหตุผลที่แก้ไข';

const lineNumberStyle: React.CSSProperties = { fontSize: '0.8125rem', fontWeight: 600, color: '#374151', margin: 0 };

interface FormProps {
  id: string;
  context: IssueCorrectionContext;
  csrfToken: string | null;
  reason: string;
  setReason: (reason: string) => void;
  onRefresh: () => Promise<boolean>;
  onPermissionRevoked: () => void;
}

/**
 * The form over one read of the correction form: each read mounts it again (its `key`), so it starts from what that
 * read shows and sends only that (CODING_STANDARDS). The reason, typed once, outlives a read.
 */
const IssueCorrectionForm: React.FC<FormProps> = ({ id, context, csrfToken, reason, setReason, onRefresh, onPermissionRevoked }) => {
  const navigate = useNavigate();
  const issuePage = `/material-issues/${encodeURIComponent(id)}`;
  // #339 R14: entry, then a summary of what changes before "ยืนยันการแก้ไข"; nothing is saved before it.
  const [step, setStep] = useState<'entry' | 'summary'>('entry');
  // Each line in effect as recorded, and the header as it is.
  const [entries, setEntries] = useState<Record<string, LineEntry>>(() =>
    Object.fromEntries(
      context.lines
        .filter(({ is_voided: voided }) => !voided)
        .map((line) => [line.id, { stockMaterialId: line.stock_material.id, unitId: line.unit.id, quantity: line.quantity, recalculate: false }])
    )
  );
  const [added, setAdded] = useState<AddedEntry[]>([]);
  const nextKey = useRef(0);
  const recordedRecipient = context.recipient_name ?? '';
  const recordedNote = context.note ?? '';
  const [issueDate, setIssueDate] = useState(context.issue_date);
  const [recipient, setRecipient] = useState(recordedRecipient);
  const [note, setNote] = useState(recordedNote);
  const [entryError, setEntryError] = useState<string | null>(null);
  // The problems a refusal names, by where they show: `line:<id>`, `added:<key>`, or `other`. A refusal names a line by
  // its place in the request sent; `refusedAdded` is the added lines of the request it refused.
  const [problems, setProblems] = useState<Record<string, RefusalProblem[]>>({});
  const [refusedAdded, setRefusedAdded] = useState<number[]>([]);
  const sentRef = useRef<{ lines: string[]; added: number[] }>({ lines: [], added: [] });
  // An added line of the refused request by its place on the form now, -1 once it is taken out.
  const placeNow = (index: number): number => added.findIndex(({ key }) => key === refusedAdded[index]);
  // #370 R6: what the form calls the fields a refusal names. One of a line shows on that line, so it names no line.
  const names: RefusalNames = {
    fields: { ...MATERIAL_ISSUE_FIELD_LABELS, reason: REASON_LABEL },
    line: () => '',
    addedLine: (index) => addedLineAt(placeNow(index)),
    record: MATERIAL_ISSUE_LABEL,
  };
  // The problems at `place`, without one that repeats an added line since taken out: it repeats nothing now.
  const problemsAt = (place: string): RefusalProblem[] | undefined =>
    problems[place]?.filter((problem) => problem.code !== 'REQUESTED_ITEM_AND_STOCK_MATERIAL_OF_ADDED_LINE' || placeNow(problem.added_line) !== -1);

  // An Issue Line in effect counts toward its Requested Item's Issued Quantity, which its Allowed Quantity bounds: its
  // Requested Item is always among those with one. A voided line's may not be.
  const items = new Map(context.requested_items.map((item) => [item.id, item]));
  const itemOf = (itemId: string): IssueCorrectionContextItem => items.get(itemId)!;
  const inEffect = context.lines.filter(({ is_voided: voided }) => !voided);
  const keepsPair = (line: IssueCorrectionContextLine, entry: LineEntry): boolean => entry.stockMaterialId === line.stock_material.id && entry.unitId === line.unit.id;
  // The Units a line's field offers: its Stock Material's active Units, and, while it keeps its Stock Material, the Unit
  // it was handed over in, active or not.
  const lineUnits = (line: IssueCorrectionContextLine, entry: LineEntry): Unit[] => {
    const units = unitChoices(choiceOf(line.choices, entry.stockMaterialId));
    const own = { unit_id: line.unit.id, name: line.unit.name };
    return entry.stockMaterialId === line.stock_material.id && !units.some(({ unit_id }) => unit_id === own.unit_id) ? [own, ...units] : units;
  };
  // The Unit a line takes with the Stock Material chosen: the one it was handed over in when that is its own again.
  const unitTakenWith = (line: IssueCorrectionContextLine, stockMaterialId: string): string =>
    stockMaterialId === line.stock_material.id ? line.unit.id : unitChoices(choiceOf(line.choices, stockMaterialId))[0].unit_id;
  // A line the form changes: another Stock Material, Unit or quantity, or recalculated. Only those are sent.
  const changedLines = inEffect.filter((line) => !keepsPair(line, entries[line.id]) || !sameQuantity(entries[line.id].quantity, line.quantity) || entries[line.id].recalculate);
  // Each header field changed, as it was and as it becomes, and how the summary shows a value: "-" for none.
  const shownText = (value: string) => (value === '' ? '-' : value);
  const headerChanges = (
    [
      [ISSUE_DATE_LABEL, context.issue_date, issueDate, thaiDate],
      [RECIPIENT_NAME_LABEL, recordedRecipient, recipient.trim(), shownText],
      ['หมายเหตุ', recordedNote, note.trim(), shownText],
    ] as const
  ).filter(([, before, after]) => before !== after);

  const setEntry = (lineId: string, change: Partial<LineEntry>) => setEntries((current) => ({ ...current, [lineId]: { ...current[lineId], ...change } }));
  const setAddedEntry = (key: number, change: Partial<AddedEntry>) => setAdded((current) => current.map((entry) => (entry.key === key ? { ...entry, ...change } : entry)));

  const toSummary = (e: React.FormEvent) => {
    e.preventDefault();
    if (issueDate === '') {
      setEntryError(`กรุณากรอก${ISSUE_DATE_LABEL}`);
      return;
    }
    if (added.some((entry) => entry.stockMaterialId === '' || entry.quantity.trim() === '')) {
      setEntryError(`กรุณาเลือก${STOCK_MATERIAL_LABEL}และกรอกจำนวนที่จ่ายของรายการที่เพิ่ม`);
      return;
    }
    if (changedLines.length === 0 && added.length === 0 && headerChanges.length === 0) {
      setEntryError('ยังไม่มีสิ่งที่แก้ไข');
      return;
    }
    if (reason.trim() === '') {
      setEntryError(`กรุณากรอก${REASON_LABEL}`);
      return;
    }
    setEntryError(null);
    // A refusal's problems name what was sent then: the summary shows what will be sent now.
    setProblems({});
    setStep('summary');
  };

  // Called once per send: it remembers which line went where.
  const requestBody = (): Record<string, unknown> => {
    sentRef.current = { lines: changedLines.map(({ id: lineId }) => lineId), added: added.map(({ key }) => key) };
    return {
      expected_version: context.version,
      reason,
      // The server trims ผู้รับวัสดุ and the note and keeps a blank one as absent (P11).
      issue_date: issueDate,
      recipient_name: recipient,
      note,
      lines: changedLines.map((line) => {
        const { stockMaterialId, unitId, quantity, recalculate } = entries[line.id];
        return { line_id: line.id, stock_material_id: stockMaterialId, unit_id: unitId, quantity: quantity.trim(), recalculate };
      }),
      added_lines: added.map((entry) => ({ requested_item_id: entry.requestedItemId, stock_material_id: entry.stockMaterialId, unit_id: entry.unitId, quantity: entry.quantity.trim() })),
    };
  };

  // Where a problem shows: on the line or added line its field names, or above them.
  const placeOf = ({ field }: RefusalProblem): string => {
    const at = /^(lines|added_lines)\[(\d+)\]/.exec(field ?? '');
    if (at === null) {
      return 'other';
    }
    return at[1] === 'lines' ? `line:${sentRef.current.lines[Number(at[2])]}` : `added:${sentRef.current.added[Number(at[2])]}`;
  };

  // A refusal names each problem by its field, NOT_CORRECTABLE and HELD_BY_LATER_RECORD every one at once (#339 R5, R6)
  // and one before the rules its own alone (#370 R2): one of a line shows on that line, here and back on the entry, the
  // others above them; INSUFFICIENT_STOCK lists each Stock Material short. Any other refusal shows its message, as the
  // save form does.
  const refusedList = (body: any): React.ReactNode => {
    const shortfall = stockShortfallRefusal(body, 'material-issue-correct-shortfalls');
    if (shortfall !== null) {
      return shortfall;
    }
    if (!Array.isArray(body?.problems)) {
      return null;
    }
    const named: RefusalProblem[] = body.problems;
    const placed = Object.fromEntries([...new Set(named.map(placeOf))].map((place) => [place, named.filter((problem) => placeOf(problem) === place)]));
    setProblems(placed);
    setRefusedAdded(sentRef.current.added);
    return (
      <>
        <p style={{ margin: 0 }}>ยังบันทึกการ{ISSUE_CORRECTION_LABEL}ไม่ได้ กรุณากด "แก้ไข" แล้วแก้ตามที่ระบุ</p>
        <LineRefusals problems={placed.other} names={names} testId="material-issue-correct-problems" />
      </>
    );
  };

  // A line as the summary says it: its Stock Material, quantity and Unit.
  const unitName = (units: Unit[], unitId: string | undefined) => units.find(({ unit_id }) => unit_id === unitId)!.name;

  return (
    <>
      {step === 'entry' && (
        <form id="material-issue-correct-entry" noValidate onSubmit={toSummary}>
          {entryError !== null && (
            <div role="alert" id="material-issue-correct-entry-error" style={alertStyle}>
              {entryError}
            </div>
          )}
          <LineRefusals problems={problems.other} names={names} testId="material-issue-correct-entry-problems" />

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
                    // F013-T6 (#338 R11): a voided line stays shown, struck through, as ยกเลิกแล้ว, with no field.
                    if (line.is_voided) {
                      return (
                        <tr key={line.id} data-testid={`correct-line-${line.position}`} style={{ borderBottom: '1px solid #f3f4f6', ...STRUCK_ROW }}>
                          <td style={cellStyle}>
                            <p style={lineNumberStyle}>{recordedLineAt(line.position)}</p>
                            {items.get(line.requested_item_id)?.requestable_material.name}
                          </td>
                          <td style={cellStyle}>
                            {line.stock_material.name}
                            <VoidedTag testId={`correct-line-${line.position}-voided`} />
                          </td>
                          <td style={cellStyle}>
                            {line.quantity} {line.unit.name}
                          </td>
                        </tr>
                      );
                    }
                    const item = itemOf(line.requested_item_id);
                    const entry = entries[line.id];
                    return (
                      <tr key={line.id} data-testid={`correct-line-${line.position}`} style={{ borderBottom: '1px solid #f3f4f6' }}>
                        <td style={cellStyle}>
                          <p style={lineNumberStyle}>{recordedLineAt(line.position)}</p>
                          {requestedItemAt(item.position)}: {item.requestable_material.name}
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
                            aria-label={`${STOCK_MATERIAL_LABEL} ${recordedLineAt(line.position)}`}
                            value={entry.stockMaterialId}
                            onChange={(e) => setEntry(line.id, { stockMaterialId: e.target.value, unitId: unitTakenWith(line, e.target.value), recalculate: false })}
                            style={{ ...fieldInputStyle, width: 'auto', maxWidth: '100%' }}
                          >
                            {line.choices.map((choice) => (
                              <option key={choice.stock_material_id} value={choice.stock_material_id}>
                                {choiceText(choice)}
                              </option>
                            ))}
                          </select>
                        </td>
                        <td style={cellStyle}>
                          <input
                            id={`correct-line-quantity-${line.position}`}
                            type="text"
                            inputMode="decimal"
                            aria-label={`จำนวนที่จ่าย ${recordedLineAt(line.position)}`}
                            value={entry.quantity}
                            onChange={(e) => setEntry(line.id, { quantity: e.target.value })}
                            style={{ ...fieldInputStyle, width: '8rem' }}
                          />{' '}
                          <select
                            id={`correct-line-unit-${line.position}`}
                            aria-label={`${UNIT_LABEL} ${recordedLineAt(line.position)}`}
                            value={entry.unitId}
                            onChange={(e) => setEntry(line.id, { unitId: e.target.value, recalculate: false })}
                            style={{ ...fieldInputStyle, width: 'auto' }}
                          >
                            {lineUnits(line, entry).map((unit) => (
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
                          <LineRefusals problems={problemsAt(`line:${line.id}`)} names={names} testId={`correct-line-problems-${line.position}`} />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          {/* Story 52: a line left out, for a Requested Item with an Allowed Quantity (#339 SQ6). */}
          <section style={sectionStyle} aria-label="รายการที่ตกหล่น">
            <h2 style={{ fontSize: '1rem', fontWeight: 600, color: '#111827', margin: 0 }}>รายการที่ตกหล่น</h2>
            {added.map((entry, index) => {
              const item = itemOf(entry.requestedItemId);
              return (
                <div key={entry.key} data-testid={`correct-added-${index}`} style={{ padding: '0.5rem 0' }}>
                  <p style={{ ...lineNumberStyle, marginBottom: '0.25rem' }}>{addedLineAt(index)}</p>
                  <select
                    id={`correct-added-item-${index}`}
                    aria-label={`${REQUESTED_ITEM_LABEL} ${addedLineAt(index)}`}
                    value={entry.requestedItemId}
                    onChange={(e) => setAddedEntry(entry.key, { requestedItemId: e.target.value, stockMaterialId: '', unitId: undefined })}
                    style={{ ...fieldInputStyle, width: 'auto', maxWidth: '100%' }}
                  >
                    {context.requested_items.map((offered) => (
                      <option key={offered.id} value={offered.id}>
                        {requestedItemAt(offered.position)}: {offered.requestable_material.name}
                      </option>
                    ))}
                  </select>
                  <p data-testid={`correct-added-facts-${index}`} style={factStyle}>
                    {ALLOWED_QUANTITY_LABEL} {item.allowed_quantity} · {ISSUED_QUANTITY_LABEL} {item.issued_quantity} {item.request_unit.name}
                  </p>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', marginTop: '0.25rem', alignItems: 'center' }}>
                    <select
                      id={`correct-added-stock-material-${index}`}
                      aria-label={`${STOCK_MATERIAL_LABEL} ${addedLineAt(index)}`}
                      value={entry.stockMaterialId}
                      onChange={(e) => setAddedEntry(entry.key, { stockMaterialId: e.target.value, unitId: unitChoices(choiceOf(item.stock_materials, e.target.value))[0]?.unit_id })}
                      style={{ ...fieldInputStyle, width: 'auto', maxWidth: '100%' }}
                    >
                      <option value="">เลือก{STOCK_MATERIAL_LABEL}</option>
                      {item.stock_materials.map((offered) => (
                        <option key={offered.stock_material_id} value={offered.stock_material_id}>
                          {choiceText(offered)}
                        </option>
                      ))}
                    </select>
                    <input
                      id={`correct-added-quantity-${index}`}
                      type="text"
                      inputMode="decimal"
                      aria-label={`จำนวนที่จ่าย ${addedLineAt(index)}`}
                      value={entry.quantity}
                      onChange={(e) => setAddedEntry(entry.key, { quantity: e.target.value })}
                      style={{ ...fieldInputStyle, width: '8rem' }}
                    />
                    <select
                      id={`correct-added-unit-${index}`}
                      aria-label={`${UNIT_LABEL} ${addedLineAt(index)}`}
                      value={entry.unitId}
                      onChange={(e) => setAddedEntry(entry.key, { unitId: e.target.value })}
                      style={{ ...fieldInputStyle, width: 'auto' }}
                    >
                      {unitChoices(choiceOf(item.stock_materials, entry.stockMaterialId)).map((unit) => (
                        <option key={unit.unit_id} value={unit.unit_id}>
                          {unit.name}
                        </option>
                      ))}
                    </select>
                    <button type="button" id={`correct-added-remove-${index}`} onClick={() => setAdded((current) => current.filter(({ key }) => key !== entry.key))} style={secondaryStyle}>
                      เอาออก
                    </button>
                  </div>
                  <LineRefusals problems={problemsAt(`added:${entry.key}`)} names={names} testId={`correct-added-problems-${index}`} />
                </div>
              );
            })}
            {/* The Material Issue holds a line in effect, so a Requested Item with an Allowed Quantity is always offered. */}
            <button
              type="button"
              id="correct-add-line"
              onClick={() => {
                const key = nextKey.current++;
                setAdded((current) => [...current, { key, requestedItemId: context.requested_items[0].id, stockMaterialId: '', quantity: '' }]);
              }}
              style={{ ...secondaryStyle, marginTop: '0.5rem' }}
            >
              เพิ่มรายการ
            </button>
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
                {REASON_LABEL}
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
          onRefresh={onRefresh}
          onSaved={async () => {
            navigate(issuePage, { state: { corrected: true } });
          }}
          onCancel={() => setStep('entry')}
          onPermissionRevoked={onPermissionRevoked}
        >
          {() => (
            <ul id="material-issue-correct-summary" style={{ margin: '0 0 1rem 0', paddingLeft: '1.25rem', fontSize: '0.875rem', color: '#111827' }}>
              {headerChanges.map(([label, before, after, shown]) => (
                <li key={label}>
                  {label} {shown(before)} → {shown(after)}
                </li>
              ))}
              {changedLines.map((line) => {
                const entry = entries[line.id];
                return (
                  <li key={line.id} data-testid={`correct-summary-line-${line.position}`}>
                    {recordedLineAt(line.position)}: {line.stock_material.name} {line.quantity} {line.unit.name} → {choiceOf(line.choices, entry.stockMaterialId)!.name} {entry.quantity.trim()}{' '}
                    {unitName(lineUnits(line, entry), entry.unitId)}
                    {entry.recalculate && ` — ${RECALCULATE_LABEL}`}
                    <LineRefusals problems={problemsAt(`line:${line.id}`)} names={names} testId={`correct-summary-problems-${line.position}`} />
                  </li>
                );
              })}
              {added.map((entry, index) => {
                const item = itemOf(entry.requestedItemId);
                const choice = choiceOf(item.stock_materials, entry.stockMaterialId)!;
                return (
                  <li key={entry.key} data-testid={`correct-summary-added-${index}`}>
                    {addedLineAt(index)} ({requestedItemAt(item.position)}): {choice.name} {entry.quantity.trim()} {unitName(unitChoices(choice), entry.unitId)}
                    <LineRefusals problems={problemsAt(`added:${entry.key}`)} names={names} testId={`correct-summary-added-problems-${index}`} />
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
  );
};

const MaterialIssueCorrectContent: React.FC<{ id: string }> = ({ id }) => {
  const navigate = useNavigate();
  const [reason, setReason] = useState('');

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
  // The write waits for the token: a request sent without it is refused as if the grant were gone (#135).
  const session = useCsrfToken(read.isSuccess);

  return (
    <main style={{ minHeight: '100vh', backgroundColor: '#f3f4f6', padding: '1rem', fontFamily: 'system-ui, -apple-system, sans-serif', boxSizing: 'border-box' }}>
      <div style={{ maxWidth: '1000px', margin: '0 auto', backgroundColor: '#ffffff', borderRadius: '8px', boxShadow: '0 1px 3px 0 rgba(0, 0, 0, 0.1)', padding: '1.25rem', boxSizing: 'border-box' }}>
        <Link to={`/material-issues/${encodeURIComponent(id)}`} id="back-material-issue-link" style={{ color: '#4b5563', textDecoration: 'none', fontSize: '0.875rem', fontWeight: 500 }}>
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

        {context !== undefined && (
          <>
            <h1 style={{ fontSize: '1.5rem', fontWeight: 700, color: '#111827', margin: '1rem 0 1.5rem 0' }}>
              {ISSUE_CORRECTION_LABEL} {MATERIAL_ISSUE_LABEL} {issueNumberLine(context.issue_number)}
            </h1>
            <IssueCorrectionForm
              key={read.dataUpdatedAt}
              id={id}
              context={context}
              csrfToken={session.data ?? null}
              reason={reason}
              setReason={setReason}
              // A new read mounts the form again from what it shows; a failed one shows neither.
              onRefresh={async () => (await read.refetch()).isSuccess}
              onPermissionRevoked={() => void read.refetch()}
            />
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
