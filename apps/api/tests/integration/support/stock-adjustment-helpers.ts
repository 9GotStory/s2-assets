import * as crypto from 'node:crypto';
import { expect } from 'vitest';
import type { Actor, ApiHarness } from './api-harness.ts';

// One line of a Stock Adjustment as a test names it: the Stock Material, เพิ่ม (INCREASE) or ลด (DECREASE), the quantity
// and its Unit, and the Count Revision it cites when it cites one (F014-T6, #398).
export type AdjustmentLine = [stockMaterialId: string, direction: string, quantity: string, unitId: string, countRevisionId?: string];

export interface AdjustOptions {
  // วันที่ปรับยอด, the context's `adjustmentDate` when left out.
  date?: string;
  // The reason, "ตรวจนับแล้วไม่ตรง" when left out.
  reason?: string | null;
  // More fields of the body: the evidence note, or a field the write does not take.
  extra?: Record<string, unknown>;
  token?: string;
  actor?: Actor;
}

export interface VoidAdjustmentOptions {
  // The version the void expects, the Stock Adjustment's current one when left out.
  version?: number;
  reason?: string;
  // The Adjustment Lines to void; left out, the whole Stock Adjustment.
  lineIds?: string[];
  extra?: Record<string, unknown>;
  token?: string;
  actor?: Actor;
}

/**
 * F013-T8 (#340): the Stock Adjustment (ปรับยอดวัสดุ) writes and its page, as a Supply Officer sends them.
 * `adjustmentDate` is the date a write takes when it names none. `context` is read on every call.
 */
export function stockAdjustmentHelpers(context: () => { api: ApiHarness; officer: Actor; adjustmentDate: string }) {
  // Records a Stock Adjustment with `lines`.
  const adjust = (lines: AdjustmentLine[], { date, reason = 'ตรวจนับแล้วไม่ตรง', extra = {}, token = crypto.randomUUID(), actor = context().officer }: AdjustOptions = {}) =>
    context().api.post(
      actor,
      '/stock-adjustments',
      {
        adjustment_date: date ?? context().adjustmentDate,
        reason,
        lines: lines.map(([stock_material_id, direction, quantity, unit_id, count_revision_id]) => ({
          stock_material_id,
          direction,
          quantity,
          unit_id,
          ...(count_revision_id === undefined ? {} : { count_revision_id }),
        })),
        ...extra,
      },
      { 'x-retry-token': token }
    );

  // A Stock Adjustment recorded as `adjust` records it: its id and Adjustment Number.
  const adjusted = async (lines: AdjustmentLine[], options: AdjustOptions = {}): Promise<{ stock_adjustment_id: string; adjustment_number: string }> => {
    const res = await adjust(lines, options);
    expect(res.statusCode, res.body).toBe(201);
    return res.json();
  };

  // A Stock Adjustment's page as the Supply Officer reads it.
  const stockAdjustmentOf = async (id: string, actor: Actor = context().officer) => {
    const res = await context().api.get(actor, `/stock-adjustments/${id}`);
    expect(res.statusCode, res.body).toBe(200);
    return res.json();
  };

  // Voids ("ยกเลิกรายการ") the Adjustment Lines `lineIds` of the Stock Adjustment `id`, or the whole of it.
  const voidAdjustment = async (
    id: string,
    { version, reason = 'บันทึกผิด', lineIds, extra = {}, token = crypto.randomUUID(), actor = context().officer }: VoidAdjustmentOptions = {}
  ) =>
    context().api.post(
      actor,
      `/stock-adjustments/${id}/void`,
      { expected_version: version ?? (await stockAdjustmentOf(id)).version, reason, ...(lineIds === undefined ? {} : { line_ids: lineIds }), ...extra },
      { 'x-retry-token': token }
    );

  // A void made as `voidAdjustment` makes it: the version it leaves.
  const voided = async (id: string, options: VoidAdjustmentOptions = {}): Promise<{ stock_adjustment_id: string; version: number }> => {
    const res = await voidAdjustment(id, options);
    expect(res.statusCode, res.body).toBe(200);
    return res.json();
  };

  return { adjust, adjusted, stockAdjustmentOf, voidAdjustment, voided };
}
