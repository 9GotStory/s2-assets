// F013-T1 (#333): what the API answers to the return form of a Material Request and about a Material Request's Material
// Returns, and the labels of Material Returns from GLOSSARY.md (Material Returns and Adjustments; #333 R13). F013-T2
// (#334): the "รับคืนวัสดุ" list and a Material Return's page. A leaf: it imports nothing.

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
  lines: MaterialReturnLine[];
}

// What the Requester reads of a Material Return of their own Material Request: no id, note or recorder (#333 R9).
export interface RequesterMaterialReturn {
  return_number: string;
  return_date: string;
  returned_by_name: string | null;
  lines: { requested_item_id: string; stock_material_name: string; is_usable: boolean; quantity: string; unit: { unit_id: string; name: string } }[];
}

// F013-T2 (#334 R1): one row of the "รับคืนวัสดุ" list, newest first.
export interface MaterialReturnRow {
  id: string;
  return_number: string;
  return_date: string;
  material_request_id: string;
  request_number: string;
  requested_by: string;
  requested_by_username: string;
  returned_by_name: string | null;
  line_count: number;
  recorded_by: string;
  recorded_by_username: string;
}

// GET /material-returns.
export interface MaterialReturnList {
  items: MaterialReturnRow[];
  limit: number;
  offset: number;
  total_count: number;
  has_more: boolean;
}

// F013-T2 (#334 R2): an entry of a Material Return's history, oldest first; T1 writes RECORDED alone.
export interface MaterialReturnHistoryEntry {
  version: number;
  kind: 'RECORDED';
  recorded_by: string;
  recorded_by_username: string;
  recorded_at: string;
}

// GET /material-returns/:id (#334 R2).
export interface MaterialReturnPage extends MaterialReturnDetail {
  material_request_id: string;
  request_number: string;
  requested_by: string;
  requested_by_username: string;
  history: MaterialReturnHistoryEntry[];
}

export const MATERIAL_RETURN_HISTORY_KIND_LABELS: Record<MaterialReturnHistoryEntry['kind'], string> = {
  RECORDED: RETURN_MATERIAL_LABEL,
};
