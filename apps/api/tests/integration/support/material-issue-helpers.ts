import * as crypto from 'node:crypto';
import { expect } from 'vitest';
import type { Actor, ApiHarness } from './api-harness.ts';

// One line of a Material Issue as a test names it: the Requested Item, the Stock Material, the quantity and, from F012-T3
// (#307 R1), the Unit handed over, sent only when named (the Request Unit otherwise).
export type IssueLine = [requestedItemId: string, stockMaterialId: string, quantity: string, unitId?: string | null];

// F013-T7 (#339 R2): a line an Issue Correction changes, as a test names it: the Issue Line, its Stock Material, Unit and
// quantity as they should be, and "คำนวณใหม่ด้วยอัตราแปลงปัจจุบัน", sent only when named.
export type CorrectedIssueLine = [lineId: string, stockMaterialId: string, unitId: string, quantity: string, recalculate?: boolean];

// F013-T7 (#339 R2): a line an Issue Correction adds: its Requested Item, Stock Material, Unit and quantity.
export type AddedIssueLine = [requestedItemId: string, stockMaterialId: string, unitId: string, quantity: string];

export interface IssueOptions {
  // The version the write expects, the Material Request's current one when left out.
  version?: number;
  // The Issue Date, the context's `issueDate` when left out.
  issueDate?: string;
  // More fields of the body: ผู้รับวัสดุ, the note, or a field the write does not take.
  extra?: Record<string, unknown>;
  token?: string;
  actor?: Actor;
}

/**
 * F012-T1 (#305): the Material Issue (การจ่ายวัสดุ) write and the issue form's read, as a Supply Officer sends them.
 * `issueDate` is the Issue Date a write takes when it names none. `context` is read on every call, as in
 * `materialHelpers`.
 */
export function materialIssueHelpers(context: () => { api: ApiHarness; officer: Actor; issueDate: string }) {
  const versionOf = async (id: string): Promise<number> => (await context().api.get(context().officer, `/material-requests/${id}`)).json().version;

  // Records a Material Issue of the Material Request `id` with `lines`.
  const issue = async (id: string, lines: IssueLine[], { version, issueDate, extra = {}, token = crypto.randomUUID(), actor = context().officer }: IssueOptions = {}) =>
    context().api.post(
      actor,
      `/material-requests/${id}/material-issues`,
      {
        expected_version: version ?? (await versionOf(id)),
        issue_date: issueDate ?? context().issueDate,
        lines: lines.map(([requested_item_id, stock_material_id, quantity, unit_id]) => ({ requested_item_id, stock_material_id, quantity, ...(unit_id === undefined ? {} : { unit_id }) })),
        ...extra,
      },
      { 'x-retry-token': token }
    );

  // A Material Issue recorded as `issue` records it: its id and Issue Number.
  const issued = async (id: string, lines: IssueLine[], options: IssueOptions = {}): Promise<{ material_issue_id: string; issue_number: string }> => {
    const res = await issue(id, lines, options);
    expect(res.statusCode, res.body).toBe(201);
    return res.json();
  };

  // The issue form's read of the Material Request `id`.
  const issueContextOf = async (id: string, actor: Actor = context().officer) => {
    const res = await context().api.get(actor, `/material-requests/${id}/issue-context`);
    expect(res.statusCode, res.body).toBe(200);
    return res.json();
  };

  // F013-T6 (#338): a Material Issue's page as the Supply Officer reads it.
  const materialIssueOf = async (id: string, actor: Actor = context().officer) => {
    const res = await context().api.get(actor, `/material-issues/${id}`);
    expect(res.statusCode, res.body).toBe(200);
    return res.json();
  };

  // F013-T6 (#338 R1): voids the Issue Lines `lineIds` of the Material Issue `id`, or the whole Material Issue when
  // `lineIds` is left out, with `reason`, at `version` (its current one when left out).
  const voidIssue = async (
    id: string,
    { lineIds, reason = 'บันทึกผิด', version, extra = {}, token = crypto.randomUUID(), actor = context().officer }: { lineIds?: string[]; reason?: string; version?: number; extra?: Record<string, unknown>; token?: string; actor?: Actor } = {}
  ) =>
    context().api.post(
      actor,
      `/material-issues/${id}/void`,
      { expected_version: version ?? (await materialIssueOf(id)).version, reason, ...(lineIds === undefined ? {} : { line_ids: lineIds }), ...extra },
      { 'x-retry-token': token }
    );

  // F013-T7 (#339 R2): an Issue Correction of the Material Issue `id` with `reason`, at `version` (its current one when
  // left out): the header as it should be (each field as the page reads it when left out), the lines it changes and the
  // lines it adds.
  const correctIssue = async (
    id: string,
    {
      lines = [],
      addedLines = [],
      reason = 'บันทึกผิด',
      version,
      header = {},
      extra = {},
      token = crypto.randomUUID(),
      actor = context().officer,
    }: {
      lines?: CorrectedIssueLine[];
      addedLines?: AddedIssueLine[];
      reason?: string;
      version?: number;
      header?: { issue_date?: string; recipient_name?: string | null; note?: string | null };
      extra?: Record<string, unknown>;
      token?: string;
      actor?: Actor;
    } = {}
  ) => {
    const page = await materialIssueOf(id);
    return context().api.post(
      actor,
      `/material-issues/${id}/correct`,
      {
        expected_version: version ?? page.version,
        reason,
        issue_date: header.issue_date ?? page.issue_date,
        recipient_name: header.recipient_name === undefined ? page.recipient_name : header.recipient_name,
        note: header.note === undefined ? page.note : header.note,
        lines: lines.map(([line_id, stock_material_id, unit_id, quantity, recalculate]) => ({ line_id, stock_material_id, unit_id, quantity, ...(recalculate === undefined ? {} : { recalculate }) })),
        added_lines: addedLines.map(([requested_item_id, stock_material_id, unit_id, quantity]) => ({ requested_item_id, stock_material_id, unit_id, quantity })),
        ...extra,
      },
      { 'x-retry-token': token }
    );
  };

  // F013-T7 (#339 R12): the Issue Correction form's read of the Material Issue `id`.
  const correctionContextOf = async (id: string, actor: Actor = context().officer) => {
    const res = await context().api.get(actor, `/material-issues/${id}/correction-context`);
    expect(res.statusCode, res.body).toBe(200);
    return res.json();
  };

  return { issue, issued, issueContextOf, materialIssueOf, voidIssue, correctIssue, correctionContextOf };
}
