import React, { useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { useCsrfToken } from '../components/materialQueries';
import { MaterialRequestCancelForm, RequestedItemCancelForm } from '../components/MaterialRequestCancelForms';
import { RequestedItemDecideForm } from '../components/MaterialRequestDecisionForm';
import { catalogChangeNoticeStyle } from '../components/PendingCountNotice';
import { OffPlanTag } from '../components/OffPlanTag';
import { STRUCK_ROW, VoidedTag, voidedFactsLine } from '../components/VoidedTag';
import { REQUESTABLE_MATERIAL_LABEL } from '../components/requestableMaterialFacts';
import { BASE_UNIT_LABEL, CONVERSION_FACTOR_LABEL, STOCK_MATERIAL_LABEL, conversionLine } from '../components/materialFacts';
import { thaiDate } from '../components/assignmentFacts';
import {
  RETURN_DATE_LABEL,
  RETURN_MATERIAL_LABEL,
  RETURNED_BY_NAME_LABEL,
  RETURNED_QUANTITY_LABEL,
  returnNumberLine,
  UNUSABLE_LABEL,
  USABLE_LABEL,
} from '../components/materialReturnFacts';
import { REPLACE_LABEL, REPLACED_QUANTITY_LABEL, REPLACEMENT_DATE_LABEL, REPLACEMENT_REASON_LABEL, replacementNumberLine } from '../components/replacementFacts';
import {
  ISSUE_DATE_LABEL,
  ISSUE_MATERIAL_LABEL,
  ISSUED_QUANTITY_LABEL,
  MATERIAL_ISSUE_LABEL,
  RECIPIENT_NAME_LABEL,
  REMAINING_TO_ISSUE_LABEL,
  issueNumberLine,
} from '../components/materialIssueFacts';
import {
  ALLOWED_LABEL,
  ALLOWED_QUANTITY_LABEL,
  CANCEL_LABEL,
  CANCEL_MATERIAL_REQUEST_LABEL,
  CANCEL_REMAINDER_LABEL,
  DECIDE_LABEL,
  DECISION_LABEL,
  DECISION_REASON_LABEL,
  DENIED_LABEL,
  EARLIER_DECISIONS_LABEL,
  MATERIAL_REQUEST_HISTORY_KIND_LABELS,
  MATERIAL_REQUEST_LABEL,
  MATERIAL_REQUEST_STATE_LABELS,
  MY_MATERIAL_REQUESTS_LABEL,
  PARTIALLY_ALLOWED_LABEL,
  PLAN_WARNING,
  PLANNED_ALLOCATION_LABEL,
  REQUEST_NUMBER_LABEL,
  REQUESTED_ITEM_LABEL,
  REQUESTED_ITEM_STATE_LABELS,
  REQUESTED_QUANTITY_LABEL,
  REQUESTER_LABEL,
  REVISE_DECISION_LABEL,
  catalogMarks,
  requestNumberLine,
  withdrawsRemainder,
  type Decision,
  type MaterialRequestDetail as RequestDetail,
  type MaterialRequestHistoryEntry,
  type RequestedItem,
} from '../components/materialRequestFacts';

const THAI_DATE_TIME = new Intl.DateTimeFormat('th-TH', { dateStyle: 'long', timeStyle: 'short', timeZone: 'Asia/Bangkok' });

// F011-T2 (#272, #270 P3): the Allowed Quantity of a Decision that is ให้จ่าย in the Request Unit, marked when it is
// below the Requested Quantity; nothing for ไม่ให้จ่าย.
const allowedLine = (item: RequestedItem, decision: Decision): string =>
  decision.allowed_quantity === null
    ? ''
    : `${ALLOWED_QUANTITY_LABEL} ${decision.allowed_quantity} ${item.request_unit.name}${decision.is_partial ? ` (${PARTIALLY_ALLOWED_LABEL})` : ''}\n`;

// Another person's Material Request answers 404, as if it did not exist (#202 P5).
const LOAD_ERRORS: Record<number, string> = {
  403: `คุณไม่มีสิทธิ์เข้าถึงข้อมูล${MATERIAL_REQUEST_LABEL} (403 Forbidden)`,
  404: `ไม่พบ${MATERIAL_REQUEST_LABEL}ที่ระบุ (404 Not Found)`,
  400: `ไม่พบ${MATERIAL_REQUEST_LABEL}ที่ระบุ`,
};

const sectionHeadingStyle: React.CSSProperties = { fontSize: '1.125rem', fontWeight: 600, color: '#374151', margin: '1.5rem 0 0.75rem 0' };
const termStyle: React.CSSProperties = { fontWeight: 500, color: '#4b5563' };
const headStyle: React.CSSProperties = { textAlign: 'left', padding: '0.5rem 0.75rem', fontSize: '0.8125rem', color: '#4b5563', borderBottom: '1px solid #e5e7eb' };
const cellStyle: React.CSSProperties = { padding: '0.5rem 0.75rem', fontSize: '0.875rem', color: '#111827', verticalAlign: 'top' };
const factStyle: React.CSSProperties = { fontSize: '0.8125rem', color: '#6b7280', marginTop: '0.25rem', whiteSpace: 'pre-line' };
const actionStyle: React.CSSProperties = { padding: '0.375rem 0.75rem', backgroundColor: '#ffffff', color: '#991b1b', border: '1px solid #fca5a5', borderRadius: '6px', fontSize: '0.8125rem', fontWeight: 500, cursor: 'pointer' };
const decideStyle: React.CSSProperties = { ...actionStyle, color: '#1e40af', border: '1px solid #93c5fd' };
const warningStyle: React.CSSProperties = { ...catalogChangeNoticeStyle, fontSize: '0.8125rem', padding: '0.375rem 0.5rem', margin: '0.375rem 0 0 0' };
const stateLineStyle: React.CSSProperties = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' };
const remainderTagStyle: React.CSSProperties = {
  display: 'inline-block',
  padding: '0.0625rem 0.5rem',
  backgroundColor: '#f3f4f6',
  color: '#374151',
  border: '1px solid #d1d5db',
  borderRadius: '9999px',
  fontSize: '0.75rem',
  fontWeight: 500,
};

// F012-T5 (#309 R8): the Cancel of a Requested Item that is จ่ายบางส่วน is "ยกเลิกส่วนที่เหลือ" (#304 Q17).
const cancelLabelOf = (item: RequestedItem): string => (withdrawsRemainder(item) ? CANCEL_REMAINDER_LABEL : CANCEL_LABEL);

// Which form is open: one Requested Item's Cancel, the whole Material Request's Cancel, or one Requested Item's
// "พิจารณา" (F011-T1) or "แก้ผลการพิจารณา" (F011-T4).
type PageAction =
  | { kind: 'cancel-item'; requestedItemId: string }
  | { kind: 'cancel-request' }
  | { kind: 'decide'; requestedItemId: string }
  | { kind: 'revise'; requestedItemId: string };

// One Decision of a Requested Item: its Allowed Quantity, who made it, when and why (#270 Q19), and, only for a reader
// holding material-request:view, its Planned Allocations with the Conversion Snapshot (F011-T2, #270 P2, P6). An
// earlier Decision also names its outcome, which the Requested Item's state names for the current one (F011-T4, R13).
const DecisionFacts: React.FC<{ item: RequestedItem; decision: Decision; testId: string; planTestId: string; earlier?: boolean }> = ({
  item,
  decision,
  testId,
  planTestId,
  earlier = false,
}) => (
  <>
    <div data-testid={testId} style={factStyle}>
      {earlier && `${DECISION_LABEL}: ${decision.allowed_quantity === null ? DENIED_LABEL : ALLOWED_LABEL}\n`}
      {allowedLine(item, decision)}
      โดย {decision.decided_by_username} เมื่อ <time dateTime={decision.decided_at}>{THAI_DATE_TIME.format(new Date(decision.decided_at))}</time>
      {decision.reason !== null && `\n${DECISION_REASON_LABEL}: ${decision.reason}`}
    </div>
    {decision.planned_allocations !== undefined && decision.planned_allocations.length > 0 && (
      <table
        data-testid={planTestId}
        aria-label={`${PLANNED_ALLOCATION_LABEL} ${item.requestable_material_name}${earlier ? ` (${EARLIER_DECISIONS_LABEL} ${decision.number})` : ''}`}
        style={{ borderCollapse: 'collapse', marginTop: '0.375rem' }}
      >
        <caption style={{ ...factStyle, textAlign: 'left', marginTop: 0 }}>{PLANNED_ALLOCATION_LABEL}</caption>
        <thead>
          <tr>
            <th style={headStyle}>{STOCK_MATERIAL_LABEL}</th>
            <th style={headStyle}>จำนวน</th>
            <th style={headStyle}>{CONVERSION_FACTOR_LABEL}</th>
            <th style={headStyle}>จำนวน ({BASE_UNIT_LABEL})</th>
          </tr>
        </thead>
        <tbody>
          {decision.planned_allocations.map((allocation) => (
            <tr key={allocation.stock_material.id}>
              {/* F011-T6 (#276 R12): "(เลิกแล้ว)" and "(หยุดใช้)" from today's catalog; the Decision itself stays as made. */}
              <td style={cellStyle}>
                {allocation.stock_material.name}
                {catalogMarks(allocation)}
              </td>
              <td style={cellStyle}>
                {allocation.quantity} {item.request_unit.name}
              </td>
              {/* The Conversion Snapshot taken at the Decision (#270 P2); none to show where the Request Unit is the Base Unit. */}
              <td style={cellStyle}>
                {allocation.base_unit.unit_id === item.request_unit.unit_id ? '-' : conversionLine(item.request_unit.name, allocation.conversion_factor, allocation.base_unit.name)}
              </td>
              <td style={cellStyle}>
                {allocation.base_quantity} {allocation.base_unit.name}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    )}
  </>
);

// F012-T2 (#306 R10): the Issue Number of a Material Issue, a link to its page when the reader is given its id, which
// only a holder of material-request:view is (#304 Q21, Q24); plain text otherwise.
const IssueNumber: React.FC<{ issue: RequestDetail['material_issues'][number] }> = ({ issue }) =>
  'id' in issue ? (
    <Link to={`/material-issues/${issue.id}`} style={{ color: '#2563eb', textDecoration: 'underline' }}>
      {issueNumberLine(issue.issue_number)}
    </Link>
  ) : (
    <>{issueNumberLine(issue.issue_number)}</>
  );

// F012-T2 (#306 R10): the Material Issues of the Material Request, oldest first, each with its Issue Number, Issue Date and
// ผู้รับวัสดุ, and what each line handed over: the same for every reader (#304 Q19, Q21).
const MaterialIssues: React.FC<{ detail: RequestDetail }> = ({ detail }) => (
  <section aria-labelledby="material-request-issues-heading" id="material-request-issues">
    <h2 id="material-request-issues-heading" style={sectionHeadingStyle}>
      {MATERIAL_ISSUE_LABEL}
    </h2>
    {detail.material_issues.map((issue) => (
      <div key={issue.issue_number} data-testid={`material-request-issue-${issue.issue_number}`} style={{ borderLeft: '3px solid #93c5fd', padding: '0.25rem 0 0.75rem 0.75rem', marginBottom: '0.75rem' }}>
        <div style={{ fontWeight: 600, color: '#111827' }}>
          <IssueNumber issue={issue} />
          {/* F013-T6 (#338 R11, SQ2): voided as a whole, for every reader. */}
          {issue.is_voided && <VoidedTag testId={`material-request-issue-voided-${issue.issue_number}`} />}
        </div>
        <div data-testid={`material-request-issue-facts-${issue.issue_number}`} style={factStyle}>
          {`${ISSUE_DATE_LABEL} ${thaiDate(issue.issue_date)} · ${RECIPIENT_NAME_LABEL} ${issue.recipient_name ?? '-'}`}
        </div>
        <table style={{ borderCollapse: 'collapse', marginTop: '0.25rem' }}>
          <thead>
            <tr>
              <th style={headStyle}>{REQUESTED_ITEM_LABEL}</th>
              <th style={headStyle}>{STOCK_MATERIAL_LABEL}</th>
              <th style={headStyle}>จำนวนที่จ่าย</th>
            </tr>
          </thead>
          <tbody>
            {issue.lines.map((line, index) => (
              <React.Fragment key={index}>
                {/* F013-T6 (#338 R11): a voided line stays shown, struck through, as ยกเลิกแล้ว. */}
                <tr data-testid={`material-request-issue-line-${issue.issue_number}-${index}`} style={line.is_voided ? STRUCK_ROW : undefined}>
                  <td style={cellStyle}>{detail.requested_items.find((requested) => requested.id === line.requested_item_id)!.requestable_material_name}</td>
                  <td style={cellStyle}>
                    {line.stock_material_name}
                    {/* F012-T3 (#307 R14): "จ่ายต่างจากแผน" for a reader given it, the office alone (#304 Q21). */}
                    {line.is_off_plan && <OffPlanTag testId={`material-request-issue-line-off-plan-${issue.issue_number}-${index}`} />}
                    {line.is_voided && <VoidedTag testId={`material-request-issue-line-${issue.issue_number}-${index}-voided`} />}
                  </td>
                  <td style={cellStyle}>
                    {line.quantity} {line.unit.name}
                  </td>
                </tr>
                {/* The reason, who voided it and when, for a reader given them; the Requester sees the mark alone (SQ2). */}
                {'voided' in line && line.voided !== null && (
                  <tr data-testid={`material-request-issue-line-${issue.issue_number}-${index}-void-facts`}>
                    <td colSpan={3} style={{ ...cellStyle, fontSize: '0.8125rem', color: '#4b5563', paddingTop: 0 }}>
                      {voidedFactsLine(line.voided)}
                    </td>
                  </tr>
                )}
              </React.Fragment>
            ))}
          </tbody>
        </table>
      </div>
    ))}
  </section>
);

// F013-T2 (#334 R11): the Return Number of a Material Return, a link to its page when the reader is given its id, which
// only a holder of material-request:view is (#332 Q17); plain text for the Requester.
const ReturnNumber: React.FC<{ materialReturn: RequestDetail['material_returns'][number] }> = ({ materialReturn }) =>
  'id' in materialReturn ? (
    <Link to={`/material-returns/${materialReturn.id}`} style={{ color: '#2563eb', textDecoration: 'underline' }}>
      {returnNumberLine(materialReturn.return_number)}
    </Link>
  ) : (
    <>{returnNumberLine(materialReturn.return_number)}</>
  );

// F013-T1 (#333 R12): the Material Returns of the Material Request, oldest first, each with its Return Number (F013-T2: a
// link for a reader given it), its Material Return Date and ผู้นำมาคืน, and what each line brought back, Usable or not:
// the same for every reader, the note only for a reader given it (#332 Q5, story 25).
const MaterialReturns: React.FC<{ detail: RequestDetail }> = ({ detail }) => (
  <section aria-labelledby="material-request-returns-heading" id="material-request-returns">
    <h2 id="material-request-returns-heading" style={sectionHeadingStyle}>
      {RETURN_MATERIAL_LABEL}
    </h2>
    {detail.material_returns.map((materialReturn) => (
      <div
        key={materialReturn.return_number}
        data-testid={`material-request-return-${materialReturn.return_number}`}
        style={{ borderLeft: '3px solid #86efac', padding: '0.25rem 0 0.75rem 0.75rem', marginBottom: '0.75rem' }}
      >
        <div style={{ fontWeight: 600, color: '#111827' }}>
          <ReturnNumber materialReturn={materialReturn} />
          {/* F013-T4 (#336 R12, SQ2): voided as a whole, for every reader. */}
          {materialReturn.is_voided && <VoidedTag testId={`material-request-return-voided-${materialReturn.return_number}`} />}
        </div>
        <div data-testid={`material-request-return-facts-${materialReturn.return_number}`} style={factStyle}>
          {`${RETURN_DATE_LABEL} ${thaiDate(materialReturn.return_date)} · ${RETURNED_BY_NAME_LABEL} ${materialReturn.returned_by_name ?? '-'}`}
        </div>
        {'note' in materialReturn && materialReturn.note !== null && (
          <div style={{ ...factStyle, whiteSpace: 'pre-line' }}>หมายเหตุ: {materialReturn.note}</div>
        )}
        <table style={{ borderCollapse: 'collapse', marginTop: '0.25rem' }}>
          <thead>
            <tr>
              <th style={headStyle}>{REQUESTED_ITEM_LABEL}</th>
              <th style={headStyle}>{STOCK_MATERIAL_LABEL}</th>
              <th style={headStyle}>{`${USABLE_LABEL}/${UNUSABLE_LABEL}`}</th>
              <th style={headStyle}>จำนวนที่รับคืน</th>
            </tr>
          </thead>
          <tbody>
            {materialReturn.lines.map((line, index) => (
              <React.Fragment key={index}>
                {/* F013-T4 (#336 R12): a voided line stays shown, struck through, as ยกเลิกแล้ว. */}
                <tr
                  data-testid={`material-request-return-line-${materialReturn.return_number}-${index}`}
                  style={line.is_voided ? STRUCK_ROW : undefined}
                >
                  <td style={cellStyle}>{detail.requested_items.find((requested) => requested.id === line.requested_item_id)!.requestable_material_name}</td>
                  <td style={cellStyle}>
                    {line.stock_material_name}
                    {line.is_voided && <VoidedTag testId={`material-request-return-line-${materialReturn.return_number}-${index}-voided`} />}
                  </td>
                  <td style={cellStyle}>{line.is_usable ? USABLE_LABEL : UNUSABLE_LABEL}</td>
                  <td style={cellStyle}>
                    {line.quantity} {line.unit.name}
                  </td>
                </tr>
                {/* The reason, who voided it and when, for a reader given them; the Requester sees the mark alone (SQ2). */}
                {'voided' in line && line.voided !== null && (
                  <tr data-testid={`material-request-return-line-${materialReturn.return_number}-${index}-void-facts`}>
                    <td colSpan={4} style={{ ...cellStyle, fontSize: '0.8125rem', color: '#4b5563', paddingTop: 0 }}>
                      {voidedFactsLine(line.voided)}
                    </td>
                  </tr>
                )}
              </React.Fragment>
            ))}
          </tbody>
        </table>
      </div>
    ))}
  </section>
);

// F013-T5 (#337 R13): the Replacement Number, a link to its page when the reader is given its id, which only a holder of
// material-request:view is; plain text for the Requester (SQ6).
const ReplacementNumber: React.FC<{ replacement: RequestDetail['replacements'][number] }> = ({ replacement }) =>
  'id' in replacement ? (
    <Link to={`/replacements/${replacement.id}`} style={{ color: '#2563eb', textDecoration: 'underline' }}>
      {REPLACE_LABEL} {replacementNumberLine(replacement.replacement_number)}
    </Link>
  ) : (
    <>
      {REPLACE_LABEL} {replacementNumberLine(replacement.replacement_number)}
    </>
  );

// F013-T5 (#337 R11, R13, SQ6): the Replacements of the Material Request, oldest first, each with its number (a link for a
// reader given it), วันที่จ่ายทดแทน and ผู้รับวัสดุ, and each line's Requested Item, Stock Material, quantity and Unit,
// struck through as ยกเลิกแล้ว when voided; the Material Return it replaces from, the reason, the note and a void's facts
// only for a reader given them.
const Replacements: React.FC<{ detail: RequestDetail }> = ({ detail }) => (
  <section aria-labelledby="material-request-replacements-heading" id="material-request-replacements">
    <h2 id="material-request-replacements-heading" style={sectionHeadingStyle}>
      {REPLACE_LABEL}
    </h2>
    {detail.replacements.map((replacement) => (
      <div
        key={replacement.replacement_number}
        data-testid={`material-request-replacement-${replacement.replacement_number}`}
        style={{ borderLeft: '3px solid #fcd34d', padding: '0.25rem 0 0.75rem 0.75rem', marginBottom: '0.75rem' }}
      >
        <div style={{ fontWeight: 600, color: '#111827' }}>
          <ReplacementNumber replacement={replacement} />
          {replacement.is_voided && <VoidedTag testId={`material-request-replacement-voided-${replacement.replacement_number}`} />}
        </div>
        <div data-testid={`material-request-replacement-facts-${replacement.replacement_number}`} style={factStyle}>
          {`${REPLACEMENT_DATE_LABEL} ${thaiDate(replacement.replacement_date)} · ${RECIPIENT_NAME_LABEL} ${replacement.recipient_name ?? '-'}`}
        </div>
        {'reason' in replacement && (
          <div style={{ ...factStyle, whiteSpace: 'pre-line' }}>
            <Link to={`/material-returns/${replacement.material_return_id}`} style={{ color: '#2563eb', textDecoration: 'underline' }}>
              {RETURN_MATERIAL_LABEL} {returnNumberLine(replacement.return_number)}
            </Link>
            {` · ${REPLACEMENT_REASON_LABEL}: ${replacement.reason}`}
            {replacement.note !== null && `\nหมายเหตุ: ${replacement.note}`}
          </div>
        )}
        <table style={{ borderCollapse: 'collapse', marginTop: '0.25rem' }}>
          <thead>
            <tr>
              <th style={headStyle}>{REQUESTED_ITEM_LABEL}</th>
              <th style={headStyle}>{STOCK_MATERIAL_LABEL}</th>
              <th style={headStyle}>จำนวนที่{REPLACE_LABEL}</th>
            </tr>
          </thead>
          <tbody>
            {replacement.lines.map((line, index) => (
              <React.Fragment key={index}>
                <tr data-testid={`material-request-replacement-line-${replacement.replacement_number}-${index}`} style={line.is_voided ? STRUCK_ROW : undefined}>
                  <td style={cellStyle}>{detail.requested_items.find((requested) => requested.id === line.requested_item_id)!.requestable_material_name}</td>
                  <td style={cellStyle}>
                    {line.stock_material_name}
                    {line.is_voided && <VoidedTag testId={`material-request-replacement-line-${replacement.replacement_number}-${index}-voided`} />}
                  </td>
                  <td style={cellStyle}>
                    {line.quantity} {line.unit.name}
                  </td>
                </tr>
                {'voided' in line && line.voided !== null && (
                  <tr data-testid={`material-request-replacement-line-${replacement.replacement_number}-${index}-void-facts`}>
                    <td colSpan={3} style={{ ...cellStyle, fontSize: '0.8125rem', color: '#4b5563', paddingTop: 0 }}>
                      {voidedFactsLine(line.voided)}
                    </td>
                  </tr>
                )}
              </React.Fragment>
            ))}
          </tbody>
        </table>
      </div>
    ))}
  </section>
);

// A history entry: its kind, the Requested Items a Cancel named under their names now, the Issue Number of a Material
// Issue (F012-T1, #304 P9), linked to its page for a reader who may open it (F012-T2, #306 R10), its note, and who
// recorded it when (#202 P4).
// F012-T5 (#309 SQ1): a Requested Item Cancel of one with Issue Lines is headed "ยกเลิกส่วนที่เหลือ", and "ยกเลิกคำขอเบิก"
// marks each such Requested Item it names. A Requested Item is Cancelled once, so its flag is what its Cancel did.
const HistoryEntry: React.FC<{ entry: MaterialRequestHistoryEntry; detail: RequestDetail }> = ({ entry, detail }) => {
  const named = (entry.requested_item_ids ?? []).map((itemId) => detail.requested_items.find((requested) => requested.id === itemId)!);
  const cancelsRemainder = entry.kind === 'REQUESTED_ITEM_CANCELLED' && named[0].is_remainder_cancelled;
  return (
  <li data-testid={`material-request-history-${entry.version}`} style={{ borderLeft: '3px solid #d1d5db', padding: '0.25rem 0 0.75rem 0.75rem', marginBottom: '0.5rem' }}>
    <div style={{ fontWeight: 600, color: '#111827' }}>{cancelsRemainder ? CANCEL_REMAINDER_LABEL : MATERIAL_REQUEST_HISTORY_KIND_LABELS[entry.kind]}</div>
    {entry.requested_item_ids !== null && (
      <div style={{ fontSize: '0.875rem', color: '#374151' }}>
        {REQUESTED_ITEM_LABEL}:{' '}
        {named
          .map(
            (requested) =>
              `${requested.requestable_material_name}${entry.kind === 'MATERIAL_REQUEST_CANCELLED' && requested.is_remainder_cancelled ? ` (${CANCEL_REMAINDER_LABEL})` : ''}`
          )
          .join(', ')}
      </div>
    )}
    {/* The history and the Material Issues are read in one snapshot, so every Issue Number the history names is among
        them. */}
    {entry.issue_number !== null && (
      <div style={{ fontSize: '0.875rem', color: '#374151' }}>
        <IssueNumber issue={detail.material_issues.find((issue) => issue.issue_number === entry.issue_number)!} />
      </div>
    )}
    {/* F013-T1 (#333 R9): a Material Return's Return Number; F013-T2 (#334 R11): linked as in its section, read in the same
        snapshot. */}
    {entry.return_number !== null && (
      <div style={{ fontSize: '0.875rem', color: '#374151' }}>
        <ReturnNumber materialReturn={detail.material_returns.find((materialReturn) => materialReturn.return_number === entry.return_number)!} />
      </div>
    )}
    {/* F013-T5 (#337 R13): a Replacement's number, linked as in its section, read in the same snapshot. */}
    {entry.replacement_number !== null && (
      <div style={{ fontSize: '0.875rem', color: '#374151' }}>
        <ReplacementNumber replacement={detail.replacements.find((replacement) => replacement.replacement_number === entry.replacement_number)!} />
      </div>
    )}
    {entry.note !== null && <div style={{ fontSize: '0.875rem', color: '#374151', whiteSpace: 'pre-line' }}>หมายเหตุ: {entry.note}</div>}
    <div style={{ fontSize: '0.8125rem', color: '#6b7280' }}>
      บันทึกเมื่อ <time dateTime={entry.recorded_at}>{THAI_DATE_TIME.format(new Date(entry.recorded_at))}</time> โดย {entry.recorded_by_username}
    </div>
  </li>
  );
};

const MaterialRequestDetailContent: React.FC<{ id: string }> = ({ id }) => {
  const navigate = useNavigate();
  // Opened from "คำขอเบิก", the page leads back to it; otherwise to "คำขอของฉัน" (#208 start decision 2).
  const [params] = useSearchParams();
  const back = params.get('from') === 'all' ? { to: '/material-requests', label: MATERIAL_REQUEST_LABEL } : { to: '/my-material-requests', label: MY_MATERIAL_REQUESTS_LABEL };
  const [action, setAction] = useState<PageAction | null>(null);

  const request = useQuery<RequestDetail, Error & { status?: number }>({
    queryKey: ['material-request', id],
    queryFn: async ({ signal }) => {
      const res = await fetch(`/material-requests/${encodeURIComponent(id)}`, { credentials: 'include', signal });
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`) as Error & { status?: number };
        err.status = res.status;
        throw err;
      }
      return res.json();
    },
  });

  const isSignedOut = request.error?.status === 401;
  useEffect(() => {
    if (isSignedOut) {
      navigate('/login', { replace: true });
    }
  }, [isSignedOut, navigate]);

  // A failed read hides what an earlier one showed: a lost grant fails closed.
  const detail = request.isError ? undefined : request.data;
  const isForbidden = request.error?.status === 403 || request.error?.status === 404 || request.error?.status === 400;
  // Each write waits for the token: a request sent without it is refused as if the grant were gone (#135). The page
  // offers a Cancel from `can_cancel` alone (P9), "พิจารณา" from `can_decide` alone (#270 P6) and "แก้ผลการพิจารณา" from
  // `can_revise` alone (#274), so the token is read for every viewer.
  const session = useCsrfToken(true);
  const csrfToken = session.data ?? null;
  // The open form's target while it still offers that write: a read after a save or a stale one closes the form otherwise.
  const cancelling = action?.kind === 'cancel-item' ? detail?.requested_items.find((requested) => requested.id === action.requestedItemId && requested.can_cancel) : undefined;
  const cancellingAll = action?.kind === 'cancel-request' && detail?.can_cancel === true;
  const deciding = action?.kind === 'decide' ? detail?.requested_items.find((requested) => requested.id === action.requestedItemId && requested.can_decide) : undefined;
  const revising = action?.kind === 'revise' ? detail?.requested_items.find((requested) => requested.id === action.requestedItemId && requested.can_revise) : undefined;
  // The actions show while no form is open.
  const offersAction = csrfToken !== null && cancelling === undefined && !cancellingAll && deciding === undefined && revising === undefined;
  const formHandlers = {
    onRefresh: async () => (await request.refetch()).isSuccess,
    // A save closes its form after the page is read again; a revised Requested Item may still be revised (F011-T4).
    onSaved: async () => {
      await request.refetch();
      setAction(null);
    },
    onCancel: () => setAction(null),
    onPermissionRevoked: () => void request.refetch(),
  };

  return (
    <main style={{ minHeight: '100vh', backgroundColor: '#f3f4f6', padding: '1rem', fontFamily: 'system-ui, -apple-system, sans-serif', boxSizing: 'border-box' }}>
      <div style={{ maxWidth: '1000px', margin: '0 auto', backgroundColor: '#ffffff', borderRadius: '8px', boxShadow: '0 1px 3px 0 rgba(0, 0, 0, 0.1)', padding: '1.25rem', boxSizing: 'border-box' }}>
        <Link to={back.to} id="back-material-request-list-link" style={{ color: '#4b5563', textDecoration: 'none', fontSize: '0.875rem', fontWeight: 500 }}>
          ← กลับสู่{back.label}
        </Link>

        {request.isError && (
          <div role="alert" id="material-request-error" style={{ padding: '0.75rem 1rem', margin: '1rem 0', borderRadius: '6px', backgroundColor: '#fee2e2', color: '#991b1b', fontSize: '0.875rem' }}>
            {LOAD_ERRORS[Number(request.error.status)] ?? `เกิดข้อผิดพลาดในการโหลดข้อมูล${MATERIAL_REQUEST_LABEL}`}{' '}
            {!isForbidden && (
              <button type="button" id="material-request-retry" onClick={() => request.refetch()}>
                ลองใหม่
              </button>
            )}
          </div>
        )}

        {request.isPending && (
          <div role="status" aria-busy="true" style={{ padding: '2rem', textAlign: 'center', color: '#6b7280', fontSize: '0.875rem' }}>
            กำลังโหลดข้อมูล{MATERIAL_REQUEST_LABEL}...
          </div>
        )}

        {detail && (
          <>
            <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem', margin: '1rem 0 1.5rem 0' }}>
              <h1 style={{ fontSize: '1.5rem', fontWeight: 700, color: '#111827', margin: 0 }}>
                {MATERIAL_REQUEST_LABEL} {requestNumberLine(detail.request_number)}
              </h1>
              {/* The state beside the heading, not inside it, so the heading keeps its name (#204 lesson). */}
              <span id="material-request-state" style={{ padding: '0.125rem 0.5rem', backgroundColor: '#dbeafe', color: '#1f2937', borderRadius: '9999px', fontSize: '0.75rem', fontWeight: 600 }}>
                {MATERIAL_REQUEST_STATE_LABELS[detail.state]}
              </span>
            </div>

            <dl style={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '0.5rem 1rem', margin: 0, fontSize: '0.875rem' }}>
              <dt style={termStyle}>{REQUEST_NUMBER_LABEL}</dt>
              <dd id="material-request-number" style={{ margin: 0 }}>
                {detail.request_number}
              </dd>
              <dt style={termStyle}>วันที่</dt>
              <dd style={{ margin: 0 }}>
                <time dateTime={detail.recorded_at}>{THAI_DATE_TIME.format(new Date(detail.recorded_at))}</time>
              </dd>
              <dt style={termStyle}>{REQUESTER_LABEL}</dt>
              <dd style={{ margin: 0 }}>{detail.requested_by_username}</dd>
              <dt style={termStyle}>หมายเหตุ</dt>
              <dd id="material-request-note" style={{ margin: 0, whiteSpace: 'pre-line' }}>
                {detail.note ?? '-'}
              </dd>
            </dl>

            <h2 style={sectionHeadingStyle}>{REQUESTED_ITEM_LABEL}</h2>
            <div style={{ overflowX: 'auto' }}>
              <table id="material-request-items" style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead>
                  <tr>
                    <th style={headStyle}>ที่</th>
                    <th style={headStyle}>{REQUESTABLE_MATERIAL_LABEL}</th>
                    <th style={headStyle}>{REQUESTED_QUANTITY_LABEL}</th>
                    <th style={headStyle}>หมายเหตุ</th>
                    <th style={headStyle}>สถานะ</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.requested_items.map((item) => (
                    <tr key={item.id} data-testid={`requested-item-${item.position}`} style={{ borderBottom: '1px solid #e5e7eb' }}>
                      <td style={cellStyle}>{item.position + 1}</td>
                      <td style={cellStyle}>{item.requestable_material_name}</td>
                      <td style={cellStyle}>
                        {item.requested_quantity} {item.request_unit.name}
                      </td>
                      <td style={{ ...cellStyle, whiteSpace: 'pre-line' }}>{item.note ?? '-'}</td>
                      {/* The state, who Cancelled it, when and why (#202 P4), its Decision with who made it, when and why
                          (#270 Q19), the earlier Decisions (#274), and its Cancel, "พิจารณา" and "แก้ผลการพิจารณา".
                          จ่ายแล้ว and ค้างจ่าย show while ค้างจ่าย is not null: not while Pending, ไม่ให้จ่าย or Cancelled
                          (#305 R15). */}
                      <td style={cellStyle}>
                        {/* F012-T5 (#309 R8): the tag of a Requested Item whose remainder was Cancelled, beside จ่ายเสร็จแล้ว
                            on its line, for every reader (#304 Q15, Q17; review decision 7459946513, P4). */}
                        <div style={stateLineStyle}>
                          <div data-testid={`requested-item-state-${item.position}`}>{REQUESTED_ITEM_STATE_LABELS[item.state]}</div>
                          {item.is_remainder_cancelled && (
                            <span data-testid={`requested-item-remainder-cancelled-${item.position}`} style={remainderTagStyle}>
                              {CANCEL_REMAINDER_LABEL}
                            </span>
                          )}
                        </div>
                        {item.remaining_to_issue !== null && (
                          <div data-testid={`requested-item-issued-${item.position}`} style={factStyle}>
                            {`${ISSUED_QUANTITY_LABEL} ${item.issued_quantity} ${item.request_unit.name}\n${REMAINING_TO_ISSUE_LABEL} ${item.remaining_to_issue} ${item.request_unit.name}`}
                          </div>
                        )}
                        {/* F013-T1 (#333 R12): คืนแล้ว beside จ่ายแล้ว, apart from it (MRQ-38). */}
                        {item.remaining_to_issue !== null && (
                          <div data-testid={`requested-item-returned-${item.position}`} style={factStyle}>
                            {`${RETURNED_QUANTITY_LABEL} ${item.returned_quantity} ${item.request_unit.name}`}
                          </div>
                        )}
                        {/* F013-T5 (#337 R11, R13): ทดแทนแล้ว beside คืนแล้ว, for every reader (SQ6). */}
                        {item.remaining_to_issue !== null && (
                          <div data-testid={`requested-item-replaced-${item.position}`} style={factStyle}>
                            {`${REPLACED_QUANTITY_LABEL} ${item.replaced_quantity} ${item.request_unit.name}`}
                          </div>
                        )}
                        {item.decision !== null && (
                          <DecisionFacts item={item} decision={item.decision} testId={`requested-item-decision-${item.position}`} planTestId={`requested-item-plan-${item.position}`} />
                        )}
                        {/* F011-T6 (#276 SQ1): a ให้จ่าย or จ่ายบางส่วน (#310 SQ1) Requested Item whose plan names an ended or Inactive Stock Material,
                            for a reader holding material-request:view. */}
                        {item.has_plan_warning && (
                          <p data-testid={`requested-item-plan-warning-${item.position}`} role="status" style={warningStyle}>
                            {PLAN_WARNING}
                          </p>
                        )}
                        {/* F011-T4 (#274 R13): only a reader holding material-request:view is sent the earlier Decisions,
                            newest first. */}
                        {item.earlier_decisions !== undefined && item.earlier_decisions.length > 0 && (
                          <section
                            data-testid={`requested-item-earlier-decisions-${item.position}`}
                            aria-label={`${EARLIER_DECISIONS_LABEL} ${item.requestable_material_name}`}
                            style={{ marginTop: '0.5rem', paddingLeft: '0.5rem', borderLeft: '2px solid #e5e7eb' }}
                          >
                            <div style={{ ...factStyle, fontWeight: 600, color: '#4b5563' }}>{EARLIER_DECISIONS_LABEL}</div>
                            <ol style={{ listStyle: 'none', padding: 0, margin: 0 }}>
                              {item.earlier_decisions.map((earlier, index) => (
                                <li key={earlier.number} style={{ marginTop: '0.375rem' }}>
                                  <DecisionFacts
                                    item={item}
                                    decision={earlier}
                                    testId={`requested-item-earlier-decision-${item.position}-${index}`}
                                    planTestId={`requested-item-earlier-plan-${item.position}-${index}`}
                                    earlier
                                  />
                                </li>
                              ))}
                            </ol>
                          </section>
                        )}
                        {item.cancelled_at !== null && (
                          <div data-testid={`requested-item-cancelled-${item.position}`} style={factStyle}>
                            โดย {item.cancelled_by_username} เมื่อ <time dateTime={item.cancelled_at}>{THAI_DATE_TIME.format(new Date(item.cancelled_at))}</time>
                            {item.cancel_note !== null && `\nหมายเหตุ: ${item.cancel_note}`}
                          </div>
                        )}
                        {offersAction && item.can_decide && (
                          <button
                            type="button"
                            data-testid={`requested-item-decide-${item.position}`}
                            aria-label={`${DECIDE_LABEL} ${item.requestable_material_name}`}
                            onClick={() => setAction({ kind: 'decide', requestedItemId: item.id })}
                            style={{ ...decideStyle, marginTop: '0.375rem', marginRight: '0.375rem' }}
                          >
                            {DECIDE_LABEL}
                          </button>
                        )}
                        {offersAction && item.can_revise && (
                          <button
                            type="button"
                            data-testid={`requested-item-revise-${item.position}`}
                            aria-label={`${REVISE_DECISION_LABEL} ${item.requestable_material_name}`}
                            onClick={() => setAction({ kind: 'revise', requestedItemId: item.id })}
                            style={{ ...decideStyle, marginTop: '0.375rem', marginRight: '0.375rem' }}
                          >
                            {REVISE_DECISION_LABEL}
                          </button>
                        )}
                        {/* F012-T5 (#309 R8): on a Requested Item that is จ่ายบางส่วน the Cancel withdraws its remainder. */}
                        {offersAction && item.can_cancel && (
                          <button
                            type="button"
                            data-testid={`requested-item-cancel-${item.position}`}
                            aria-label={`${cancelLabelOf(item)} ${item.requestable_material_name}`}
                            onClick={() => setAction({ kind: 'cancel-item', requestedItemId: item.id })}
                            style={{ ...actionStyle, marginTop: '0.375rem' }}
                          >
                            {cancelLabelOf(item)}
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* F012-T1 (#305 R15): the issue form has its own page, which returns here after a save, so it needs no token
                here and shows beside an open form. */}
            {detail.can_issue && (
              <Link
                to={`/material-requests/${encodeURIComponent(detail.id)}/issue${back.to === '/material-requests' ? '?from=all' : ''}`}
                id="material-request-issue-action"
                style={{ ...decideStyle, display: 'inline-block', textDecoration: 'none', marginTop: '0.75rem', marginRight: '0.5rem' }}
              >
                {ISSUE_MATERIAL_LABEL}
              </Link>
            )}
            {/* F013-T1 (#333 R12): the return form has its own page too. */}
            {detail.can_return && (
              <Link
                to={`/material-requests/${encodeURIComponent(detail.id)}/return${back.to === '/material-requests' ? '?from=all' : ''}`}
                id="material-request-return-action"
                style={{ ...decideStyle, display: 'inline-block', textDecoration: 'none', marginTop: '0.75rem', marginRight: '0.5rem' }}
              >
                {RETURN_MATERIAL_LABEL}
              </Link>
            )}
            {offersAction && detail.can_cancel && (
              <button type="button" id="material-request-cancel-action" onClick={() => setAction({ kind: 'cancel-request' })} style={{ ...actionStyle, marginTop: '0.75rem' }}>
                {CANCEL_MATERIAL_REQUEST_LABEL}
              </button>
            )}
            {/* A new read starts a form again from what it shows, so a write never carries a version read before it. */}
            {csrfToken !== null && deciding && (
              <div style={{ marginTop: '1rem' }}>
                <RequestedItemDecideForm key={detail.version} materialRequest={detail} requestedItem={deciding} csrfToken={csrfToken} {...formHandlers} />
              </div>
            )}
            {csrfToken !== null && revising && (
              <div style={{ marginTop: '1rem' }}>
                <RequestedItemDecideForm key={detail.version} materialRequest={detail} requestedItem={revising} revise csrfToken={csrfToken} {...formHandlers} />
              </div>
            )}
            {csrfToken !== null && cancelling && (
              <div style={{ marginTop: '1rem' }}>
                <RequestedItemCancelForm key={detail.version} materialRequest={detail} requestedItem={cancelling} csrfToken={csrfToken} {...formHandlers} />
              </div>
            )}
            {csrfToken !== null && cancellingAll && (
              <div style={{ marginTop: '1rem' }}>
                <MaterialRequestCancelForm key={detail.version} materialRequest={detail} csrfToken={csrfToken} {...formHandlers} />
              </div>
            )}

            {detail.material_issues.length > 0 && <MaterialIssues detail={detail} />}
            {detail.material_returns.length > 0 && <MaterialReturns detail={detail} />}
            {detail.replacements.length > 0 && <Replacements detail={detail} />}

            <h2 style={sectionHeadingStyle}>ประวัติ</h2>
            <ol id="material-request-history" style={{ listStyle: 'none', padding: 0, margin: 0 }}>
              {detail.history.map((entry) => (
                <HistoryEntry key={entry.version} entry={entry} detail={detail} />
              ))}
            </ol>
          </>
        )}
      </div>
    </main>
  );
};

/**
 * A Material Request's page (F009-T4): its Request Number, date, note, each Requested Item with its Requestable Material,
 * Requested Quantity, Request Unit as recorded, note and state, and its history; there is no edit (#202 MRQ-04, Q11, Q19).
 * F009-T5 (#207): "ยกเลิก" on each Pending Requested Item and "ยกเลิกคำขอเบิก" on the whole, each with an optional note,
 * and who Cancelled each Requested Item, when and why (MRQ-19, Q12, P4).
 * F011-T1 (#271): "พิจารณา" on each Pending Requested Item for a holder of material-request:decide, and each Decision
 * with who made it, when and its reason, for every reader (#270 Q19, Q20, P6, P14).
 * F011-T4 (#274): "แก้ผลการพิจารณา" on each decided Requested Item that is not Cancelled for the same holder, and the
 * earlier Decisions under the current one for a holder of material-request:view (#270 Q13, Q19).
 * F012-T1 (#305): จ่ายแล้ว and ค้างจ่าย on each Requested Item that is ให้จ่าย, จ่ายบางส่วน or จ่ายเสร็จแล้ว, "จ่ายวัสดุ"
 * for a holder of material-issue:record while a Requested Item has Remaining-to-Issue, and each Material Issue in the
 * history with its Issue Number (#304 Q19, P9).
 * F012-T2 (#306): its Material Issues with what each handed over, and each Issue Number linked to its Material Issue's
 * page for a holder of material-request:view (#304 Q19, Q21, Q24).
 * F012-T5 (#309): "ยกเลิกส่วนที่เหลือ" on each Requested Item that is จ่ายบางส่วน, the tag "ยกเลิกส่วนที่เหลือ" on one
 * whose remainder was Cancelled, and the wording of its Cancel in the history (#304 Q15, Q17; SQ1).
 */
export const MaterialRequestDetail: React.FC = () => {
  const { id = '' } = useParams();
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: true } } }));

  useEffect(() => () => queryClient.clear(), [queryClient]);

  return (
    <QueryClientProvider client={queryClient}>
      <MaterialRequestDetailContent id={id} />
    </QueryClientProvider>
  );
};
