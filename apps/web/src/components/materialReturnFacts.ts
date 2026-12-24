// F013-T1 (#333): what the API answers to the return form of a Material Request and about a Material Request's Material
// Returns, and the labels of Material Returns from GLOSSARY.md (Material Returns and Adjustments; #333 R13). F013-T2
// (#334): the "รับคืนวัสดุ" list and a Material Return's page. F013-T3 (#335): a Material Return without a Material
// Request, its form and the Stock Materials it names. F013-T4 (#336): its void, with the void label of Material
// Receipts (ยกเลิกรายการ), its one import.

import { VOID_LINE_LABEL } from './materialReceiptFacts';

export const RETURN_MATERIAL_LABEL = 'รับคืนวัสดุ';
export const RETURN_NUMBER_LABEL = 'เลขที่รับคืน';
export const RETURN_DATE_LABEL = 'วันที่รับคืน';
export const RETURNED_QUANTITY_LABEL = 'คืนแล้ว';
export const USABLE_LABEL = 'ใช้ต่อได้';
export const UNUSABLE_LABEL = 'ใช้ต่อไม่ได้';
export const RETURNED_BY_NAME_LABEL = 'ผู้นำมาคืน';
// #332 story 9: the summary's submit; nothing is saved before it.
export const CONFIRM_RETURN_LABEL = 'ยืนยันการรับคืน';
// #332 P8: ผู้นำมาคืน is at most 200 characters and the note at most 2000.
export const RETURNED_BY_NAME_MAX_LENGTH = 200;
export const RETURN_NOTE_MAX_LENGTH = 2000;
// F013-T3 (#335 R16): a Material Return without a Material Request, shown in place of its Material Request, the form
// that records it, and its ที่มา, at most 200 characters (P8).
export const NO_MATERIAL_REQUEST_LABEL = 'ไม่มีคำขอ';
export const RETURN_WITHOUT_REQUEST_LABEL = 'รับคืนวัสดุที่ไม่มีคำขอ';
export const RETURN_SOURCE_LABEL = 'ที่มา';
export const RETURN_SOURCE_MAX_LENGTH = 200;

// A Return Number as shown: a plain number.
export const returnNumberLine = (returnNumber: string): string => `${RETURN_NUMBER_LABEL} ${returnNumber}`;

// An active Unit of a Stock Material as the return form offers it, the Base Unit first, then by name.
export interface ReturnContextUnit {
  unit_id: string;
  name: string;
  conversion_factor: string;
  whole_number_only: boolean;
  is_base: boolean;
}

// An Issue Line in effect as the return form lists it, by Issue Number and position (#333 R8).
export interface ReturnContextIssueLine {
  id: string;
  material_issue_id: string;
  issue_number: string;
  issue_date: string;
  requested_item_id: string;
  requestable_material_name: string;
  request_unit: { unit_id: string; name: string };
  stock_material: { id: string; name: string; is_active: boolean };
  quantity: string;
  unit: { unit_id: string; name: string };
  base_quantity: string;
  base_unit: { unit_id: string; name: string };
  request_unit_quantity: string;
  // What may still come back of it, in the Base Unit.
  returnable: string;
  units: ReturnContextUnit[];
}

// GET /material-requests/:id/return-context (#333 R8).
export interface ReturnContext {
  material_request_id: string;
  request_number: string;
  version: number;
  // The latest Material Return Date, Asia/Bangkok.
  today: string;
  issue_lines: ReturnContextIssueLine[];
}

// One rule a Material Return broke, naming its field, such as lines[0].quantity; a line beyond its Issue Line's
// returnable carries that Issue Line and its returnable in the Base Unit (#333 SQ2).
export interface ReturnProblem {
  field: string;
  message: string;
  material_issue_line_id?: string;
  returnable?: string;
  base_unit?: { unit_id: string; name: string };
}

// A Return Line as a Material Request's page shows it to the office (#333 R9).
export interface MaterialReturnLine {
  id: string;
  position: number;
  material_issue_line_id: string;
  material_issue_id: string;
  issue_number: string;
  requested_item_id: string;
  stock_material_id: string;
  stock_material_name: string;
  is_usable: boolean;
  quantity: string;
  unit: { unit_id: string; name: string };
  request_unit: { unit_id: string; name: string };
  request_unit_quantity: string;
  base_quantity: string;
  base_unit: { unit_id: string; name: string };
  // F013-T4 (#336 R11): ยกเลิกแล้ว, with the reason, who voided it and when; null while it is in effect.
  is_voided: boolean;
  voided: VoidedFacts | null;
}

// F013-T4 (#336 R11): the void of a Return Line.
export interface VoidedFacts {
  reason: string;
  voided_by: string;
  voided_by_username: string;
  voided_at: string;
}

// A Material Return as a Material Request's page shows it to the office.
export interface MaterialReturnDetail {
  id: string;
  return_number: string;
  return_date: string;
  returned_by_name: string | null;
  note: string | null;
  recorded_by: string;
  recorded_by_username: string;
  recorded_at: string;
  // F013-T4 (#336 R11): voided as a whole.
  is_voided: boolean;
  lines: MaterialReturnLine[];
}

// What the Requester reads of a Material Return of their own Material Request: no id, note or recorder (#333 R9);
// F013-T4 (#336 SQ2): ยกเลิกแล้ว with no reason, voider or time.
export interface RequesterMaterialReturn {
  return_number: string;
  return_date: string;
  returned_by_name: string | null;
  is_voided: boolean;
  lines: { requested_item_id: string; stock_material_name: string; is_usable: boolean; quantity: string; unit: { unit_id: string; name: string }; is_voided: boolean }[];
}

// F013-T2 (#334 R1): one row of the "รับคืนวัสดุ" list, newest first. F013-T3 (#335 R10): one without a Material Request
// has its ที่มา and no Material Request or Requester; one with a Material Request has no ที่มา.
export interface MaterialReturnRow {
  id: string;
  return_number: string;
  return_date: string;
  material_request_id: string | null;
  request_number: string | null;
  requested_by: string | null;
  requested_by_username: string | null;
  source_note: string | null;
  returned_by_name: string | null;
  line_count: number;
  recorded_by: string;
  recorded_by_username: string;
  // F013-T4 (#336 R11): voided as a whole.
  is_voided: boolean;
}

// GET /material-returns.
export interface MaterialReturnList {
  items: MaterialReturnRow[];
  limit: number;
  offset: number;
  total_count: number;
  has_more: boolean;
  // F013-T3 (#335 R10): whether the reader may record a Material Return without a Material Request.
  can_record: boolean;
}

// F013-T2 (#334 R2): an entry of a Material Return's history, oldest first; F013-T4 (#336 R8): each void is VOIDED with
// its reason, null on RECORDED.
export interface MaterialReturnHistoryEntry {
  version: number;
  kind: 'RECORDED' | 'VOIDED';
  reason: string | null;
  recorded_by: string;
  recorded_by_username: string;
  recorded_at: string;
}

// F013-T3 (#335 R10): a Return Line as a Material Return's page shows it: one of a Material Return without a Material
// Request has no Issue Line, Material Issue, Requested Item or Request Unit.
export type MaterialReturnPageLine = Omit<
  MaterialReturnLine,
  'material_issue_line_id' | 'material_issue_id' | 'issue_number' | 'requested_item_id' | 'request_unit' | 'request_unit_quantity'
> & {
  material_issue_line_id: string | null;
  material_issue_id: string | null;
  issue_number: string | null;
  requested_item_id: string | null;
  request_unit: { unit_id: string; name: string } | null;
  request_unit_quantity: string | null;
};

// GET /material-returns/:id (#334 R2). F013-T3 (#335 R10): one without a Material Request has its ที่มา and no
// Material Request or Requester.
export interface MaterialReturnPage extends Omit<MaterialReturnDetail, 'lines'> {
  material_request_id: string | null;
  request_number: string | null;
  requested_by: string | null;
  requested_by_username: string | null;
  source_note: string | null;
  // F013-T4 (#336 R11): the version a void expects, and whether the page offers "ยกเลิกรายการ".
  version: number;
  can_void: boolean;
  // F013-T5 (#337 R11): whether the page offers "จ่ายทดแทน".
  can_replace: boolean;
  lines: MaterialReturnPageLine[];
  history: MaterialReturnHistoryEntry[];
}


// F013-T3 (#335 R14): a line of a Material Return without a Material Request as POST /material-returns takes it.
export interface ReturnWithoutRequestLine {
  stock_material_id: string;
  is_usable: boolean;
  quantity: string;
  unit_id: string;
}

// F013-T3 (#335 R2): one rule such a Material Return broke; a Material Return Date on or before the As-of Date names
// the Opening Balance in effect.
export interface ReturnWithoutRequestProblem {
  field: string;
  message: string;
  in_effect_opening_balance?: { opening_balance_id: string; opening_balance_number: string; as_of_date: string };
}

export const MATERIAL_RETURN_HISTORY_KIND_LABELS: Record<MaterialReturnHistoryEntry['kind'], string> = {
  RECORDED: RETURN_MATERIAL_LABEL,
  // F013-T4 (#336 R8).
  VOIDED: VOID_LINE_LABEL,
};
