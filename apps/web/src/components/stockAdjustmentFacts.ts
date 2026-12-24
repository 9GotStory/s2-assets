import { VOID_LINE_LABEL } from './materialReceiptFacts';
import type { VoidedFacts } from './materialReturnFacts';

// F013-T8 (#340): what the API answers about Stock Adjustments (ปรับยอดวัสดุ): the list, a Stock Adjustment's page and
// the refusals of its form, and their labels from GLOSSARY.md (Stock Adjustment; R14, R15).

export const STOCK_ADJUSTMENT_LABEL = 'ปรับยอดวัสดุ';
export const ADJUSTMENT_NUMBER_LABEL = 'เลขที่ปรับยอด';
export const ADJUSTMENT_DATE_LABEL = 'วันที่ปรับยอด';
// The two directions of an Adjustment Line.
export const INCREASE_LABEL = 'เพิ่ม';
export const DECREASE_LABEL = 'ลด';
export const EVIDENCE_NOTE_LABEL = 'หมายเหตุหลักฐาน';
// The summary's submit; nothing is saved before it.
export const CONFIRM_ADJUSTMENT_LABEL = 'ยืนยันการปรับยอด';
// glossary: no entry — the list's action, made of the term ปรับยอดวัสดุ (Stock Adjustment)
export const ADD_STOCK_ADJUSTMENT_LABEL = 'เพิ่มรายการปรับยอดวัสดุ';
// glossary: no entry — a form field
export const ADJUSTMENT_REASON_LABEL = 'เหตุผล';
// #332 P8: the reason and the evidence note are at most 2000 characters each.
export const ADJUSTMENT_REASON_MAX_LENGTH = 2000;
export const EVIDENCE_NOTE_MAX_LENGTH = 2000;

// An Adjustment Number as shown: a plain number.
export const adjustmentNumberLine = (adjustmentNumber: string): string => `${ADJUSTMENT_NUMBER_LABEL} ${adjustmentNumber}`;

export type AdjustmentDirection = 'INCREASE' | 'DECREASE';

export const ADJUSTMENT_DIRECTION_LABELS: Record<AdjustmentDirection, string> = {
  INCREASE: INCREASE_LABEL,
  DECREASE: DECREASE_LABEL,
};

// One row of "ปรับยอดวัสดุ".
export interface StockAdjustmentRow {
  id: string;
  adjustment_number: string;
  adjustment_date: string;
  reason: string;
  line_count: number;
  recorded_by: string;
  recorded_by_username: string;
  is_voided: boolean;
}

// What GET /stock-adjustments answers: a page of them, newest first, and whether the reader may record one.
export interface StockAdjustmentList {
  items: StockAdjustmentRow[];
  limit: number;
  offset: number;
  total_count: number;
  has_more: boolean;
  can_record: boolean;
}

// An Adjustment Line as its page shows it; the Base Quantity is signed by its direction.
export interface StockAdjustmentLine {
  id: string;
  position: number;
  stock_material_id: string;
  stock_material_name: string;
  stock_material_is_active: boolean;
  direction: AdjustmentDirection;
  quantity: string;
  unit: { unit_id: string; name: string };
  conversion_factor: string;
  base_quantity: string;
  base_unit: { unit_id: string; name: string };
  // ยกเลิกแล้ว, with the reason, who voided it and when; null while it is in effect.
  is_voided: boolean;
  voided: VoidedFacts | null;
}

export interface StockAdjustmentHistoryEntry {
  version: number;
  kind: 'RECORDED' | 'VOIDED';
  reason: string | null;
  voided_line_ids: string[];
  recorded_by: string;
  recorded_by_username: string;
  recorded_at: string;
}

// A Stock Adjustment's history line by kind: its recording, then each void.
export const STOCK_ADJUSTMENT_HISTORY_KIND_LABELS: Record<StockAdjustmentHistoryEntry['kind'], string> = {
  RECORDED: STOCK_ADJUSTMENT_LABEL,
  VOIDED: VOID_LINE_LABEL,
};

// What GET /stock-adjustments/:id answers.
export interface StockAdjustmentPage extends Omit<StockAdjustmentRow, 'line_count'> {
  evidence_note: string | null;
  recorded_at: string;
  version: number;
  lines: StockAdjustmentLine[];
  history: StockAdjustmentHistoryEntry[];
  can_void: boolean;
}

// One reason NOT_ADJUSTABLE gives, named by its field: `reason`, `lines`, `adjustment_date` or `lines[<i>].<field>`; a
// date on or before an As-of Date names the Opening Balance in effect.
export interface StockAdjustmentProblem {
  field: string;
  message: string;
  in_effect_opening_balance?: { opening_balance_id: string; opening_balance_number: string; as_of_date: string };
}
