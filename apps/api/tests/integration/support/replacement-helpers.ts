import * as crypto from 'node:crypto';
import { expect } from 'vitest';
import type { Actor, ApiHarness } from './api-harness.ts';

// One line of a Replacement as a test names it: the Unusable Return Line it replaces, the Stock Material handed out in
// its place, the quantity and the Unit.
export type ReplacementLine = [materialReturnLineId: string, stockMaterialId: string, quantity: string, unitId: string];

export interface ReplacementOptions {
  // The Material Request's version the write expects, its current one when left out (#337 SQ1).
  version?: number;
  // The Replacement Date, the context's `replacementDate` when left out.
  replacementDate?: string;
  reason?: string | null;
  // More fields of the body: ผู้รับวัสดุ, the note, or a field the write does not take.
  extra?: Record<string, unknown>;
  token?: string;
  actor?: Actor;
}

/**
 * F013-T5 (#337): the Replacement (จ่ายทดแทน) write, its form's read, its page and its void, as a Supply Officer sends
 * them. `replacementDate` is the Replacement Date a write takes when it names none. `context` is read on every call.
 */
export function replacementHelpers(context: () => { api: ApiHarness; officer: Actor; replacementDate: string }) {
  // The version of the Material Request of the Material Return `returnId`, as the form reads it.
  const versionOf = async (returnId: string): Promise<number> => {
    const materialReturn = (await context().api.get(context().officer, `/material-returns/${returnId}`)).json();
    return (await context().api.get(context().officer, `/material-requests/${materialReturn.material_request_id}`)).json().version;
  };

  // Records a Replacement from the Material Return `returnId` with `lines`.
  const replace = async (
    returnId: string,
    lines: ReplacementLine[],
    { version, replacementDate, reason = 'ชำรุดจากการใช้งาน', extra = {}, token = crypto.randomUUID(), actor = context().officer }: ReplacementOptions = {}
  ) =>
    context().api.post(
      actor,
      `/material-returns/${returnId}/replacements`,
      {
        expected_version: version ?? (await versionOf(returnId)),
        replacement_date: replacementDate ?? context().replacementDate,
        reason,
        lines: lines.map(([material_return_line_id, stock_material_id, quantity, unit_id]) => ({ material_return_line_id, stock_material_id, quantity, unit_id })),
        ...extra,
      },
      { 'x-retry-token': token }
    );

  // A Replacement recorded as `replace` records it: its id and Replacement Number.
  const replaced = async (returnId: string, lines: ReplacementLine[], options: ReplacementOptions = {}): Promise<{ replacement_id: string; replacement_number: string }> => {
    const res = await replace(returnId, lines, options);
    expect(res.statusCode, res.body).toBe(201);
    return res.json();
  };

  // The Replacement form's read of the Material Return `returnId`.
  const replacementContextOf = async (returnId: string, actor: Actor = context().officer) => {
    const res = await context().api.get(actor, `/material-returns/${returnId}/replacement-context`);
    expect(res.statusCode, res.body).toBe(200);
    return res.json();
  };

  // A Replacement's page as the Supply Officer reads it.
  const replacementOf = async (id: string, actor: Actor = context().officer) => {
    const res = await context().api.get(actor, `/replacements/${id}`);
    expect(res.statusCode, res.body).toBe(200);
    return res.json();
  };

  // Voids the Replacement Lines `lineIds` of the Replacement `id`, or the whole Replacement when `lineIds` is left out,
  // with `reason`, at `version` (its current one when left out).
  const voidReplacement = async (
    id: string,
    { lineIds, reason = 'บันทึกผิด', version, extra = {}, token = crypto.randomUUID(), actor = context().officer }: { lineIds?: string[]; reason?: string; version?: number; extra?: Record<string, unknown>; token?: string; actor?: Actor } = {}
  ) =>
    context().api.post(
      actor,
      `/replacements/${id}/void`,
      { expected_version: version ?? (await replacementOf(id)).version, reason, ...(lineIds === undefined ? {} : { line_ids: lineIds }), ...extra },
      { 'x-retry-token': token }
    );

  return { replace, replaced, replacementContextOf, replacementOf, voidReplacement };
}
