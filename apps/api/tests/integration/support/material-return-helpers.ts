import * as crypto from 'node:crypto';
import { expect } from 'vitest';
import type { Actor, ApiHarness } from './api-harness.ts';

// One line of a Material Return as a test names it: the Issue Line, Usable or not, the quantity and the Unit it came
// back in.
export type ReturnLine = [materialIssueLineId: string, isUsable: boolean, quantity: string, unitId: string];

export interface ReturnOptions {
  // The version the write expects, the Material Request's current one when left out.
  version?: number;
  // The Material Return Date, the context's `returnDate` when left out.
  returnDate?: string;
  // More fields of the body: ผู้นำมาคืน, the note, or a field the write does not take.
  extra?: Record<string, unknown>;
  token?: string;
  actor?: Actor;
}

/**
 * F013-T1 (#333): the Material Return (รับคืนวัสดุ) write and the return form's read, as a Supply Officer sends them.
 * `returnDate` is the Material Return Date a write takes when it names none. `context` is read on every call.
 */
export function materialReturnHelpers(context: () => { api: ApiHarness; officer: Actor; returnDate: string }) {
  const versionOf = async (id: string): Promise<number> => (await context().api.get(context().officer, `/material-requests/${id}`)).json().version;

  // Records a Material Return of the Material Request `id` with `lines`.
  const giveBack = async (id: string, lines: ReturnLine[], { version, returnDate, extra = {}, token = crypto.randomUUID(), actor = context().officer }: ReturnOptions = {}) =>
    context().api.post(
      actor,
      `/material-requests/${id}/material-returns`,
      {
        expected_version: version ?? (await versionOf(id)),
        return_date: returnDate ?? context().returnDate,
        lines: lines.map(([material_issue_line_id, is_usable, quantity, unit_id]) => ({ material_issue_line_id, is_usable, quantity, unit_id })),
        ...extra,
      },
      { 'x-retry-token': token }
    );

  // A Material Return recorded as `giveBack` records it: its id and Return Number.
  const givenBack = async (id: string, lines: ReturnLine[], options: ReturnOptions = {}): Promise<{ material_return_id: string; return_number: string }> => {
    const res = await giveBack(id, lines, options);
    expect(res.statusCode, res.body).toBe(201);
    return res.json();
  };

  // The return form's read of the Material Request `id`.
  const returnContextOf = async (id: string, actor: Actor = context().officer) => {
    const res = await context().api.get(actor, `/material-requests/${id}/return-context`);
    expect(res.statusCode, res.body).toBe(200);
    return res.json();
  };

  // F013-T3 (#335 R1): records a Material Return without a Material Request with `source` as its ที่มา and `lines`, each
  // a Stock Material, Usable or not, the quantity and the Unit it came back in.
  const takeBack = async (source: string | null, lines: LooseReturnLine[], { returnDate, extra = {}, token = crypto.randomUUID(), actor = context().officer }: ReturnOptions = {}) =>
    context().api.post(
      actor,
      '/material-returns',
      {
        source_note: source,
        return_date: returnDate ?? context().returnDate,
        lines: lines.map(([stock_material_id, is_usable, quantity, unit_id]) => ({ stock_material_id, is_usable, quantity, unit_id })),
        ...extra,
      },
      { 'x-retry-token': token }
    );

  // A Material Return without a Material Request recorded as `takeBack` records it: its id and Return Number.
  const takenBack = async (source: string, lines: LooseReturnLine[], options: ReturnOptions = {}): Promise<{ material_return_id: string; return_number: string }> => {
    const res = await takeBack(source, lines, options);
    expect(res.statusCode, res.body).toBe(201);
    return res.json();
  };

  // F013-T4 (#336): a Material Return's page as the Supply Officer reads it.
  const materialReturnOf = async (id: string, actor: Actor = context().officer) => {
    const res = await context().api.get(actor, `/material-returns/${id}`);
    expect(res.statusCode, res.body).toBe(200);
    return res.json();
  };

  // F013-T4 (#336 R1): voids the Return Lines `lineIds` of the Material Return `id`, or the whole Material Return when
  // `lineIds` is left out, with `reason`, at `version` (its current one when left out).
  const voidReturn = async (
    id: string,
    { lineIds, reason = 'บันทึกผิด', version, extra = {}, token = crypto.randomUUID(), actor = context().officer }: { lineIds?: string[]; reason?: string; version?: number; extra?: Record<string, unknown>; token?: string; actor?: Actor } = {}
  ) =>
    context().api.post(
      actor,
      `/material-returns/${id}/void`,
      { expected_version: version ?? (await materialReturnOf(id)).version, reason, ...(lineIds === undefined ? {} : { line_ids: lineIds }), ...extra },
      { 'x-retry-token': token }
    );

  return { giveBack, givenBack, returnContextOf, takeBack, takenBack, materialReturnOf, voidReturn };
}

// F013-T3 (#335): one line of a Material Return without a Material Request as a test names it: the Stock Material, Usable
// or not, the quantity and the Unit it came back in.
export type LooseReturnLine = [stockMaterialId: string, isUsable: boolean, quantity: string, unitId: string];
