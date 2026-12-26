// F012-T1 (#305): what the API answers to the issue form of a Material Request, and the labels of Material Issues from
// GLOSSARY.md (Material Issues; #304 P14). F012-T2 (#306): what it answers to the "จ่ายวัสดุ" list, a Material Issue's
// page and a Material Request's Material Issues. F012-T3 (#307): the Units a line may be handed over in, the
// unplanned Compatible Stock Materials and "จ่ายต่างจากแผน". F013-T6 (#338): a void of a Material Issue or its Issue
// Lines, and its history, named as the other voids are. F013-T7 (#339): its Issue Correction and the form's read.

import { CURRENT_STOCK_LABEL, INACTIVE_LABEL, NO_STOCK_MOVEMENT_LABEL } from './materialFacts';
import { VOID_LINE_LABEL } from './materialReceiptFacts';
import type { VoidedFacts } from './materialReturnFacts';
import { ENDED_COMPATIBLE_STOCK_MATERIAL_LABEL } from './requestableMaterialFacts';

export const ISSUE_MATERIAL_LABEL = 'จ่ายวัสดุ';
// F012-T2 (#306 R8, R9): the Material Issue itself, which heads its list and its page.
export const MATERIAL_ISSUE_LABEL = 'การจ่ายวัสดุ';
export const ISSUE_NUMBER_LABEL = 'เลขที่จ่าย';
export const ISSUE_DATE_LABEL = 'วันที่จ่าย';
export const ISSUED_QUANTITY_LABEL = 'จ่ายแล้ว';
export const REMAINING_TO_ISSUE_LABEL = 'ค้างจ่าย';
export const PARTLY_ISSUED_LABEL = 'จ่ายบางส่วน';
export const ISSUE_COMPLETE_LABEL = 'จ่ายเสร็จแล้ว';
export const RECIPIENT_NAME_LABEL = 'ผู้รับวัสดุ';
// #369: the fields a refusal names and an Issue Correction records a change of, as the Material Issue pages call them.
export const MATERIAL_ISSUE_FIELD_LABELS: Record<string, string> = {
  issue_date: ISSUE_DATE_LABEL,
  recipient_name: RECIPIENT_NAME_LABEL,
  note: 'หมายเหตุ',
  quantity: 'จำนวนที่จ่าย',
};
// #304 Q3: the summary's submit; nothing is saved before it.
export const CONFIRM_ISSUE_LABEL = 'ยืนยันการจ่าย';
// #304 P11: ผู้รับวัสดุ is at most 200 characters and the note at most 2000.
export const RECIPIENT_NAME_MAX_LENGTH = 200;
export const ISSUE_NOTE_MAX_LENGTH = 2000;

// F012-T3 (#307 R11, R14): an Issue Line whose Stock Material the Decision it keeps did not plan (GLOSSARY.md, Issue
// Line; #304 Q20), shown to the office alone.
export const OFF_PLAN_LABEL = 'จ่ายต่างจากแผน';

// An Issue Number as shown: a plain number (#304 Q1).
export const issueNumberLine = (issueNumber: string): string => `${ISSUE_NUMBER_LABEL} ${issueNumber}`;

// The Opening Balance in effect of a Stock Material, whose As-of Date the Issue Date must follow (#304 Q4).
export interface InEffectOpeningBalance {
  opening_balance_id: string;
  opening_balance_number: string;
  as_of_date: string;
}

// An active Unit of a Stock Material that a line may be handed over in (#307 R9).
export interface IssueContextUnit {
  unit_id: string;
  name: string;
  conversion_factor: string;
  whole_number_only: boolean;
  is_base: boolean;
}

// One Stock Material the issue form lists for a Requested Item (#305 R11): its name and status now, whether it is still
// a current Compatible Stock Material, the planned quantity in the Request Unit (null when the Decision did not plan it,
// #307 R9), its stock in the Base Unit, null while it has no Stock Movement, and its active Units, the Base Unit first.
export interface IssueContextStockMaterial {
  stock_material_id: string;
  name: string;
  is_active: boolean;
  is_compatible: boolean;
  planned_quantity: string | null;
  current_stock: string | null;
  base_unit: { unit_id: string; name: string };
  request_unit: { conversion_factor: string | null; whole_number_only: boolean; is_active: boolean } | null;
  units: IssueContextUnit[];
  in_effect_opening_balance: InEffectOpeningBalance | null;
}

// คงเหลือ in the Base Unit, or "ยังไม่มีรายการเคลื่อนไหว" while there is no Stock Movement (#270 Q20).
export const stockLine = (stockMaterial: IssueContextStockMaterial): string =>
  stockMaterial.current_stock === null ? NO_STOCK_MOVEMENT_LABEL : `${CURRENT_STOCK_LABEL} ${stockMaterial.current_stock} ${stockMaterial.base_unit.name}`;

// A Stock Material as the issue form's rows and summary and the correction form's choices name it: "(เลิกแล้ว)" once it is
// no longer a current Compatible Stock Material, "(หยุดใช้)" while Inactive (#305 R15; #339 D4).
export const stockMaterialName = (stockMaterial: IssueContextStockMaterial): string =>
  `${stockMaterial.name}${stockMaterial.is_compatible ? '' : ` (${ENDED_COMPATIBLE_STOCK_MATERIAL_LABEL})`}${stockMaterial.is_active ? '' : ` (${INACTIVE_LABEL})`}`;

// A Requested Item with Remaining-to-Issue, its quantities in its Request Unit.
export interface IssueContextRequestedItem {
  id: string;
  position: number;
  requestable_material: { name: string; whole_number_only: boolean };
  request_unit: { unit_id: string; name: string };
  requested_quantity: string;
  allowed_quantity: string;
  issued_quantity: string;
  remaining_to_issue: string;
  planned_stock_materials: IssueContextStockMaterial[];
  // F012-T3 (#307 R9): the other current Compatible Stock Materials that hold stock, by name.
  unplanned_stock_materials: IssueContextStockMaterial[];
}

// What the issue form reads: the Material Request's version and Thai day, today, and each Requested Item with
// Remaining-to-Issue. The Issue Date lies from the request's day to today.
export interface IssueContext {
  material_request_id: string;
  request_number: string;
  version: number;
  request_date: string;
  today: string;
  requested_items: IssueContextRequestedItem[];
}

// One rule an Issue Correction broke, naming its field, such as lines[0].quantity, with the figures that put it right
// (#304 P6; F013-T7, #339 R5, R6, SQ1): the Requested Item's Allowed and Issued Quantities, the voided Material Returns
// that keep a line's Stock Material, and the Material Returns in effect holding it.
export interface IssueCorrectionProblem {
  field: string;
  message: string;
  allowed_quantity?: string;
  issued_quantity?: string;
  voided_material_returns?: NamedMaterialReturn[];
  held_by?: NamedMaterialReturn[];
}

// F012-T2 (#306 R2): an Issue Line as a Material Issue's page shows it: its Requested Item under its Requestable
// Material's name with its Request Unit, the Stock Material handed over, the quantity and Unit handed over, what it counts
// in the Request Unit and its Base Quantity in the Base Unit, each name as it is now.
export interface MaterialIssueLine {
  id: string;
  position: number;
  requested_item_id: string;
  requestable_material_name: string;
  request_unit: { unit_id: string; name: string };
  stock_material_id: string;
  stock_material_name: string;
  quantity: string;
  unit: { unit_id: string; name: string };
  request_unit_quantity: string;
  base_quantity: string;
  base_unit: { unit_id: string; name: string };
  // F012-T3 (#307 R11): "จ่ายต่างจากแผน", false on a voided line (#338 SQ4).
  is_off_plan: boolean;
  // F013-T6 (#338 R11): voided, with the reason, who voided it and when.
  is_voided: boolean;
  voided: VoidedFacts | null;
}

// A Material Issue's page, which a holder of material-request:view reads, also on its Material Request's page (#306 R2,
// R3).
export interface MaterialIssueDetail {
  id: string;
  issue_number: string;
  issue_date: string;
  material_request_id: string;
  request_number: string;
  requested_by: string;
  requested_by_username: string;
  recipient_name: string | null;
  note: string | null;
  recorded_by: string;
  recorded_by_username: string;
  recorded_at: string;
  // F013-T6 (#338 R11): voided as a whole.
  is_voided: boolean;
  lines: MaterialIssueLine[];
}

// F013-T7 (#339 R14, R16; GLOSSARY.md, Issue Correction): the Supply Officer's fix of a Material Issue recorded wrongly,
// and the recalculation of a line kept in its Stock Material and Unit, named as a Material Receipt's are.
export const ISSUE_CORRECTION_LABEL = 'แก้ไขรายการที่บันทึกผิด';
// #339 R14: the summary's submit; nothing is saved before it.
export const CONFIRM_ISSUE_CORRECTION_LABEL = 'ยืนยันการแก้ไข';

// F013-T7 (#339 R10): one value an Issue Correction changed, as it was and as it became: a date or a quantity as text,
// a Stock Material or a Unit by its id and its name when the correction was saved, null for none.
export interface IssueCorrectionChange {
  field: string;
  before: string | { id: string; name: string } | null;
  after: string | { id: string; name: string } | null;
}

// What an added line held when the correction was saved.
export interface IssueCorrectionLineFacts {
  requested_item_id: string;
  stock_material: { id: string; name: string };
  unit: { id: string; name: string };
  quantity: string;
  base_unit: { id: string; name: string };
  conversion_factor: string;
  base_quantity: string;
  request_unit_quantity: string;
  request_unit_conversion_factor: string;
}

// The facts of a CORRECTED entry (#339 R10): the header fields it changed, then each line it changed or added.
export interface IssueCorrectionFacts {
  issue_number: string;
  changes: IssueCorrectionChange[];
  lines: ({ change: 'CHANGED'; line_id: string; position: number; changes: IssueCorrectionChange[] } | { change: 'ADDED'; line_id: string; position: number; line: IssueCorrectionLineFacts })[];
}

// F013-T6 (#338 R5, R11): an entry of a Material Issue's history, oldest first; each void is VOIDED with its reason,
// null on RECORDED. F013-T7 (#339 R10, SQ4): each Issue Correction is CORRECTED with its reason and what it changed.
export type MaterialIssueHistoryEntry = {
  version: number;
  reason: string | null;
  recorded_by: string;
  recorded_by_username: string;
  recorded_at: string;
} & ({ kind: 'RECORDED' | 'VOIDED' } | { kind: 'CORRECTED'; facts: IssueCorrectionFacts });

// F013-T6 (#338 R11): what each entry of a Material Issue's history is called.
export const MATERIAL_ISSUE_HISTORY_KIND_LABELS: Record<MaterialIssueHistoryEntry['kind'], string> = {
  RECORDED: ISSUE_MATERIAL_LABEL,
  CORRECTED: ISSUE_CORRECTION_LABEL,
  VOIDED: VOID_LINE_LABEL,
};

// GET /material-issues/:id: the page, and whether the caller may record a Material Return of it, holding
// material-issue:record (#334 R5). F013-T6 (#338 R11): its version and history, and whether the caller may void it,
// which neither is offered once it is voided (SQ6). F013-T7 (#339 R13): and whether the caller may correct it, on the
// same terms.
export interface MaterialIssuePage extends MaterialIssueDetail {
  version: number;
  history: MaterialIssueHistoryEntry[];
  can_return: boolean;
  can_void: boolean;
  can_correct: boolean;
}

// F013-T7 (#339 R12): an Issue Line as the correction form shows it, voided ones too: what it holds, the Base Quantity
// its Material Returns in effect took back with each of them, and the Stock Materials it may take, none once voided.
export interface IssueCorrectionContextLine {
  id: string;
  position: number;
  requested_item_id: string;
  is_voided: boolean;
  stock_material: { id: string; name: string };
  unit: { id: string; name: string };
  quantity: string;
  base_unit: { id: string; name: string };
  conversion_factor: string;
  base_quantity: string;
  request_unit_quantity: string;
  request_unit_conversion_factor: string;
  returned: string;
  held_by: (NamedMaterialReturn & { return_date: string })[];
  choices: IssueContextStockMaterial[];
}

// A Requested Item with an Allowed Quantity, which an added line may hand out against (#339 SQ6).
export interface IssueCorrectionContextItem {
  id: string;
  position: number;
  requestable_material: { name: string; whole_number_only: boolean };
  request_unit: { unit_id: string; name: string };
  requested_quantity: string;
  allowed_quantity: string;
  issued_quantity: string;
  remaining_to_issue: string | null;
  state: string;
  stock_materials: IssueContextStockMaterial[];
}

// GET /material-issues/:id/correction-context (#339 R12), read in one snapshot.
export interface IssueCorrectionContext {
  material_issue_id: string;
  issue_number: string;
  version: number;
  issue_date: string;
  recipient_name: string | null;
  note: string | null;
  material_request_id: string;
  request_number: string;
  request_date: string;
  today: string;
  lines: IssueCorrectionContextLine[];
  requested_items: IssueCorrectionContextItem[];
}

// F013-T6 (#338 R4): a Material Return as a refusal names it: a void held by it.
export interface NamedMaterialReturn {
  material_return_id: string;
  return_number: string;
}

// What the Requester reads of a Material Issue on their own Material Request: no id, so no link (#304 Q21; #306 R3).
// F013-T6 (#338 SQ2): ยกเลิกแล้ว with no reason, voider or time.
export interface RequesterMaterialIssue {
  issue_number: string;
  issue_date: string;
  recipient_name: string | null;
  is_voided: boolean;
  // No "จ่ายต่างจากแผน" for the Requester (#307 R11).
  lines: { requested_item_id: string; stock_material_name: string; quantity: string; unit: { unit_id: string; name: string }; is_voided: boolean; is_off_plan?: never }[];
}

// One row of the "จ่ายวัสดุ" list, newest first (#306 R1, SQ2).
export interface MaterialIssueRow {
  id: string;
  issue_number: string;
  issue_date: string;
  material_request_id: string;
  request_number: string;
  requested_by: string;
  requested_by_username: string;
  recipient_name: string | null;
  // F013-T6 (#338 SQ3): the Issue Lines in effect, 0 once it is voided.
  line_count: number;
  recorded_by: string;
  recorded_by_username: string;
  // F013-T6 (#338 R11): voided as a whole.
  is_voided: boolean;
}

export interface MaterialIssueList {
  items: MaterialIssueRow[];
  limit: number;
  offset: number;
  total_count: number;
  has_more: boolean;
}
