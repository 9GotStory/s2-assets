import { VOID_LINE_LABEL } from './materialReceiptFacts';

// F013-T5 (#337): what the API answers about Replacements (จ่ายทดแทน): the form of a Material Return, a Replacement's
// page and the Replacements of a Material Request, and their labels from GLOSSARY.md (Replacement; R14).

export const REPLACE_LABEL = 'จ่ายทดแทน';
export const REPLACEMENT_NUMBER_LABEL = 'เลขที่จ่ายทดแทน';
export const REPLACEMENT_DATE_LABEL = 'วันที่จ่ายทดแทน';
export const REPLACED_QUANTITY_LABEL = 'ทดแทนแล้ว';
// The summary's submit; nothing is saved before it (R13).
export const CONFIRM_REPLACEMENT_LABEL = 'ยืนยันการจ่ายทดแทน';
export const REPLACEABLE_LABEL = 'ทดแทนได้อีก';
export const REPLACEMENT_REASON_LABEL = 'เหตุผล';
// #332 P8: ผู้รับวัสดุ is at most 200 characters, the reason and the note at most 2000.
export const RECIPIENT_NAME_MAX_LENGTH = 200;
export const REPLACEMENT_REASON_MAX_LENGTH = 2000;
export const REPLACEMENT_NOTE_MAX_LENGTH = 2000;

// A Replacement Number as shown: a plain number.
export const replacementNumberLine = (replacementNumber: string): string => `${REPLACEMENT_NUMBER_LABEL} ${replacementNumber}`;

export interface ReplacementUnit {
  unit_id: string;
  name: string;
}

// An active Unit of a Stock Material as the form offers it, the Base Unit first, then by name.
export interface ReplacementContextUnit extends ReplacementUnit {
  conversion_factor: string;
  whole_number_only: boolean;
  is_base: boolean;
}

// A Stock Material the form offers for a Return Line: the one that came back first, then the current Compatible Stock
// Materials by name; its Current Stock in its Base Unit, null before any Stock Movement (R7).
export interface ReplacementContextStockMaterial {
  id: string;
  name: string;
  is_active: boolean;
  is_returned: boolean;
  current_stock: string | null;
  base_unit: ReplacementUnit;
  units: ReplacementContextUnit[];
}

// An Unusable Return Line in effect as the form lists it (R7).
export interface ReplacementContextLine {
  id: string;
  position: number;
  requested_item_id: string;
  requestable_material_name: string;
  request_unit: ReplacementUnit;
  returned_stock_material: { id: string; name: string; is_active: boolean };
  quantity: string;
  unit: ReplacementUnit;
  request_unit_quantity: string;
  replaceable: string;
  stock_materials: ReplacementContextStockMaterial[];
}

// What GET /material-returns/:id/replacement-context answers (R7): the Material Request's version a write expects.
export interface ReplacementContext {
  material_return_id: string;
  return_number: string;
  return_date: string;
  material_request_id: string | null;
  request_number: string | null;
  version: number | null;
  is_voided: boolean;
  today: string;
  lines: ReplacementContextLine[];
}

// One rule a Replacement breaks, as NOT_REPLACEABLE names it (SQ2, SQ3).
export interface ReplacementProblem {
  field: string;
  message: string;
  material_return_line_id?: string;
  replaceable?: string;
  request_unit?: ReplacementUnit;
  in_effect_opening_balance?: { opening_balance_id: string; opening_balance_number: string; as_of_date: string };
}

// The void of a Replacement Line: the reason, who voided it and when.
export interface VoidedReplacementFacts {
  reason: string;
  voided_by: string;
  voided_by_username: string;
  voided_at: string;
}

// A Replacement Line as the office reads it (R10).
export interface ReplacementLine {
  id: string;
  position: number;
  return_line: { id: string; position: number; stock_material_name: string };
  requested_item_id: string;
  requestable_material_name: string;
  stock_material_id: string;
  stock_material_name: string;
  quantity: string;
  unit: ReplacementUnit;
  request_unit: ReplacementUnit;
  request_unit_quantity: string;
  base_quantity: string;
  base_unit: ReplacementUnit;
  is_voided: boolean;
  voided: VoidedReplacementFacts | null;
}

// A Replacement as the office reads it on its Material Request's page (R11).
export interface ReplacementDetail {
  id: string;
  replacement_number: string;
  replacement_date: string;
  material_return_id: string;
  return_number: string;
  recipient_name: string | null;
  reason: string;
  note: string | null;
  recorded_by: string;
  recorded_by_username: string;
  recorded_at: string;
  is_voided: boolean;
  lines: ReplacementLine[];
}

// What the Requester reads of a Replacement of their own Material Request (SQ6).
export interface RequesterReplacement {
  replacement_number: string;
  replacement_date: string;
  recipient_name: string | null;
  is_voided: boolean;
  lines: { requested_item_id: string; stock_material_name: string; quantity: string; unit: ReplacementUnit; is_voided: boolean }[];
}

export interface ReplacementHistoryEntry {
  version: number;
  kind: 'RECORDED' | 'VOIDED';
  reason: string | null;
  recorded_by: string;
  recorded_by_username: string;
  recorded_at: string;
}

// A Replacement's history line by kind: its recording, then each void (R8).
export const REPLACEMENT_HISTORY_KIND_LABELS: Record<ReplacementHistoryEntry['kind'], string> = {
  RECORDED: REPLACE_LABEL,
  VOIDED: VOID_LINE_LABEL,
};

// What GET /replacements/:id answers (R10).
export interface ReplacementPage extends ReplacementDetail {
  material_request_id: string;
  request_number: string;
  requested_by: string;
  requested_by_username: string;
  version: number;
  can_void: boolean;
  history: ReplacementHistoryEntry[];
}

// A Replacement as a refusal names it: a Material Return void held by it (R9).
export interface NamedReplacement {
  replacement_id: string;
  replacement_number: string;
}
