// What the API answers about the Requester's Material Requests (F009-T4), and their labels from GLOSSARY.md (#202, Web).

import { CURRENT_STOCK_LABEL, HISTORY_KIND_LABELS, INACTIVE_LABEL, NO_STOCK_MOVEMENT_LABEL, STOCK_MATERIAL_LABEL, type StockFigures } from './materialFacts';
import { ISSUE_COMPLETE_LABEL, ISSUE_MATERIAL_LABEL, PARTLY_ISSUED_LABEL, type MaterialIssueDetail, type RequesterMaterialIssue } from './materialIssueFacts';
import { VOID_LINE_LABEL } from './materialReceiptFacts';
import { RETURN_MATERIAL_LABEL, type MaterialReturnDetail, type RequesterMaterialReturn } from './materialReturnFacts';
import { REPLACE_LABEL, type ReplacementDetail, type RequesterReplacement } from './replacementFacts';
import { ENDED_COMPATIBLE_STOCK_MATERIAL_LABEL } from './requestableMaterialFacts';

// The states of a Requested Item and a Material Request (#202 Q13): F011-T1 adds ไม่ให้จ่าย, F011-T2 ให้จ่าย for a
// Requested Item and พิจารณาแล้ว for a Material Request (#270 Q12), F012-T1 จ่ายบางส่วน and จ่ายเสร็จแล้ว for both (#304 Q16).
export type RequestedItemState = 'PENDING' | 'ALLOWED' | 'PARTLY_ISSUED' | 'ISSUE_COMPLETE' | 'DENIED' | 'CANCELLED';
export type MaterialRequestState = 'PENDING' | 'DECIDED' | 'PARTLY_ISSUED' | 'ISSUE_COMPLETE' | 'DENIED' | 'CANCELLED';

// One offered Requestable Material as a Requester finds it (#202 Q18).
export interface OfferedRequestableMaterial {
  id: string;
  name: string;
  request_unit: { unit_id: string; name: string };
  whole_number_only: boolean;
  description: string | null;
}

export interface OfferedRequestableMaterialList {
  items: OfferedRequestableMaterial[];
  limit: number;
  offset: number;
  total_count: number;
  has_more: boolean;
}

// One row of "คำขอของฉัน" and of "คำขอเบิก" (#208 start decision 3).
export interface MaterialRequestRow {
  id: string;
  request_number: string;
  requested_by: string;
  requested_by_username: string;
  recorded_at: string;
  state: MaterialRequestState;
  requested_item_count: number;
}

export interface MaterialRequestList {
  items: MaterialRequestRow[];
  limit: number;
  offset: number;
  total_count: number;
  has_more: boolean;
}

// A Requested Item, its Requestable Material and Request Unit under their names now (#206 start decision 3).
export interface RequestedItem {
  id: string;
  position: number;
  requestable_material_id: string;
  requestable_material_name: string;
  requested_quantity: string;
  request_unit: { unit_id: string; name: string };
  note: string | null;
  state: RequestedItemState;
  // Who Cancelled it, when and why, all null while it is Pending (F009-T5, #202 P4).
  cancelled_by: string | null;
  cancelled_by_username: string | null;
  cancelled_at: string | null;
  cancel_note: string | null;
  // Whether the page offers its Cancel (P9).
  can_cancel: boolean;
  // F011-T1 (#270 P6): whether the page offers "พิจารณา", and its current Decision, null while it has none.
  can_decide: boolean;
  // F011-T4 (#274): whether the page offers "แก้ผลการพิจารณา", and, for a reader holding material-request:view, the
  // Decisions before the current one, newest first.
  can_revise: boolean;
  decision: Decision | null;
  earlier_decisions?: Decision[];
  // F011-T6 (#276 SQ1): for a reader holding material-request:view, whether it is ให้จ่าย or จ่ายบางส่วน (#310 SQ1) with a row of its current
  // Decision whose Compatible Stock Material was ended or whose Stock Material is Inactive.
  has_plan_warning?: boolean;
  // F012-T1 (#305 R12): จ่ายแล้ว and ค้างจ่าย in the Request Unit; ค้างจ่าย is null once it is Cancelled or has no
  // Decision that is ให้จ่าย. F012-T5 (#309 R1): ค้างจ่าย is 0 once its remainder was Cancelled.
  issued_quantity: string;
  remaining_to_issue: string | null;
  // F013-T1 (#333 R9): คืนแล้ว in the Request Unit, "0" when nothing came back.
  returned_quantity: string;
  // F013-T5 (#337 R11): ทดแทนแล้ว in the Request Unit, "0" when nothing was replaced.
  replaced_quantity: string;
  // F012-T5 (#309 R2): whether its remainder was Cancelled: it is จ่ายเสร็จแล้ว and shows "ยกเลิกส่วนที่เหลือ".
  is_remainder_cancelled: boolean;
}

// One Decision of a Requested Item: its number, reason, who made it and when (#270 P6, Q19). F011-T2 (#272): its
// Allowed Quantity in the Request Unit, null for ไม่ให้จ่าย, whether it is ให้จ่ายบางส่วน, and, for a reader holding
// material-request:view, its Planned Allocations.
export interface Decision {
  number: number;
  allowed_quantity: string | null;
  is_partial: boolean;
  reason: string | null;
  decided_by: string;
  decided_by_username: string;
  decided_at: string;
  planned_allocations?: PlannedAllocation[];
}

// F011-T2 (#272): one Planned Allocation (วัสดุที่จะจ่าย): its Stock Material, its quantity in the Request Unit, and the
// Conversion Snapshot with the Base Quantity (#270 P2). F011-T6 (#276 SQ1): from today's catalog, whether its Stock
// Material is active and whether it is still a current Compatible Stock Material.
export interface PlannedAllocation {
  stock_material: { id: string; name: string; is_active: boolean };
  quantity: string;
  base_unit: { unit_id: string; name: string };
  conversion_factor: string;
  base_quantity: string;
  is_compatible: boolean;
}

// F011-T2 (#272): one current Compatible Stock Material as the decide form offers it: its name and status, its Base Unit,
// and how it counts the Request Unit, or null when it does not; from F011-T3 (#273) its stock as the Stock Material page
// shows it.
export interface DecisionContextStockMaterial extends StockFigures {
  stock_material_id: string;
  name: string;
  is_active: boolean;
  base_unit: { unit_id: string; name: string };
  request_unit: { conversion_factor: string | null; whole_number_only: boolean; is_active: boolean } | null;
  // F011-T5 (#275 SQ3): รอจ่าย in the Base Unit without this Requested Item, "0" when nothing awaits.
  awaiting_issue: string;
}

// F011-T2 (#272): what the decide form reads (decision-context): the Requested Item, its Requestable Material and its
// current Compatible Stock Materials by name. F011-T4 (#274 R10): the current Decision's reason and plan, from which the
// revise form starts, null while there is none. F011-T6 (#276 SQ1, SQ2): each row of that plan with its Stock Material's
// name and status now, and whether it is still a current Compatible Stock Material.
export interface DecisionContext {
  material_request_id: string;
  version: number;
  requested_item: { id: string; position: number; requested_quantity: string; request_unit: { unit_id: string; name: string }; state: RequestedItemState };
  requestable_material: { id: string; name: string; whole_number_only: boolean };
  compatible_stock_materials: DecisionContextStockMaterial[];
  decision: { reason: string | null; planned_allocations: DecisionContextPlannedEntry[] } | null;
}

export interface DecisionContextPlannedEntry {
  stock_material_id: string;
  name: string;
  quantity: string;
  is_active: boolean;
  is_compatible: boolean;
}

// F011-T2 (#272): one rule a plan broke, naming its field, such as planned_allocations[0].quantity (#270 P5).
export interface DecisionProblem {
  field: string;
  message: string;
}

// F009-T4 writes CREATED; F009-T5 writes a Requested Item's Cancel and a Material Request's, each naming the Requested
// Items it Cancelled; F011-T1 a Requested Item decided, naming it (#270 P9); F011-T4 its Decision revised, naming it;
// F012-T1 a Material Issue, naming the Requested Items it handed over for and its Issue Number (#304 P9); F013-T1 a
// Material Return, naming the Requested Items it brought material back for and its Return Number (#333 R3).
export type MaterialRequestHistoryKind =
  | 'CREATED'
  | 'REQUESTED_ITEM_CANCELLED'
  | 'MATERIAL_REQUEST_CANCELLED'
  | 'REQUESTED_ITEM_DECIDED'
  | 'DECISION_REVISED'
  | 'MATERIAL_ISSUED'
  | 'MATERIAL_RETURNED'
  // F013-T6 (#338 R5): a void of a Material Issue or its Issue Lines, naming it and the Requested Items of the lines it
  // voided.
  | 'MATERIAL_ISSUE_VOIDED'
  // F013-T7 (#339 R10, SQ3): an Issue Correction, naming the Material Issue and the Requested Items of the lines it
  // changed or added, or of every line in effect when it fixed the header alone.
  | 'MATERIAL_ISSUE_CORRECTED'
  // F013-T4 (#336 R8): a void of a Material Return, naming it and the Requested Items of the lines it voided.
  | 'MATERIAL_RETURN_VOIDED'
  // F013-T5 (#337 R6, R8): a Replacement and its void, naming it and the Requested Items of its lines.
  | 'REPLACEMENT_ISSUED'
  | 'REPLACEMENT_VOIDED';

export interface MaterialRequestHistoryEntry {
  version: number;
  kind: MaterialRequestHistoryKind;
  requested_item_ids: string[] | null;
  note: string | null;
  issue_number: string | null;
  return_number: string | null;
  replacement_number: string | null;
  recorded_by: string;
  recorded_by_username: string;
  recorded_at: string;
}

export interface MaterialRequestDetail {
  id: string;
  request_number: string;
  requested_by: string;
  requested_by_username: string;
  recorded_at: string;
  note: string | null;
  version: number;
  state: MaterialRequestState;
  // Whether the page offers Cancelling every Pending Requested Item (P9).
  can_cancel: boolean;
  // F012-T1 (#305 R12): whether the page offers "จ่ายวัสดุ": the reader records Material Issues and a Requested Item has
  // Remaining-to-Issue.
  can_issue: boolean;
  // F013-T1 (#333 R9): whether the page offers "รับคืนวัสดุ": the reader records Material Issues and something handed
  // out is in effect.
  can_return: boolean;
  requested_items: RequestedItem[];
  history: MaterialRequestHistoryEntry[];
  // F012-T2 (#306 R3): its Material Issues, oldest first: as their pages read for a holder of material-request:view, and
  // only the Requester's part for anyone else.
  material_issues: (MaterialIssueDetail | RequesterMaterialIssue)[];
  // F013-T1 (#333 R9): its Material Returns, oldest first: in full for a holder of material-request:view, and only the
  // Requester's part for anyone else.
  material_returns: (MaterialReturnDetail | RequesterMaterialReturn)[];
  // F013-T5 (#337 R11): its Replacements, oldest first: in full for a holder of material-request:view, and only the
  // Requester's part for anyone else (SQ6).
  replacements: (ReplacementDetail | RequesterReplacement)[];
}

export const MATERIAL_REQUEST_LABEL = 'คำขอเบิก';
export const REQUEST_NUMBER_LABEL = 'เลขที่คำขอ';
export const REQUESTED_ITEM_LABEL = 'รายการที่ขอ';
export const REQUESTED_QUANTITY_LABEL = 'จำนวนที่ขอ';
export const PENDING_LABEL = 'รอพิจารณา';
export const CANCELLED_LABEL = 'ยกเลิกแล้ว';
export const REQUESTER_LABEL = 'ผู้ขอเบิก';
// The Requester's menu and its pages (#202 Q19).
export const REQUEST_MATERIALS_LABEL = 'ขอเบิกวัสดุ';
export const MY_MATERIAL_REQUESTS_LABEL = 'คำขอของฉัน';
export const CREATE_MATERIAL_REQUEST_LABEL = 'สร้างคำขอเบิก';
// F009-T5 (#207 start decision 3): Cancel on a Requested Item's row, and on the whole Material Request.
export const CANCEL_LABEL = 'ยกเลิก';
// glossary: no entry — the history entry and form of a Requested Item's Cancel, made of the term ยกเลิก (Cancel)
export const CANCEL_REQUESTED_ITEM_LABEL = 'ยกเลิกรายการที่ขอ';
// glossary: no entry — the page's action, made of the term ยกเลิก (Cancel)
export const CANCEL_MATERIAL_REQUEST_LABEL = 'ยกเลิกคำขอเบิก';
// F012-T5 (#309 R8, R9; #304 Q15, Q17): the Cancel of a Requested Item that is จ่ายบางส่วน, its form and history entry,
// and the tag of one whose remainder was Cancelled.
export const CANCEL_REMAINDER_LABEL = 'ยกเลิกส่วนที่เหลือ';
// Whether a Cancel of the Requested Item withdraws its remainder: it is จ่ายบางส่วน (#309 R8; #304 Q17).
export const withdrawsRemainder = (item: RequestedItem): boolean => item.state === 'PARTLY_ISSUED';
// glossary: no entry — the Cancel form's submit, made of the term ยกเลิก (Cancel)
export const CONFIRM_CANCEL_LABEL = 'ยืนยันการยกเลิก';
// glossary: no entry — a form field
export const CANCEL_NOTE_LABEL = 'หมายเหตุการยกเลิก';
// P7: a Cancel's note is at most 500 characters.
export const CANCEL_NOTE_MAX_LENGTH = 500;
// F011-T1 (#270 Q1, Q8): "พิจารณา" on a Pending Requested Item, its outcome ไม่ให้จ่าย, and the reason the Requester sees.
export const DECIDE_LABEL = 'พิจารณา';
export const DECISION_LABEL = 'ผลการพิจารณา';
export const DENIED_LABEL = 'ไม่ให้จ่าย';
export const DECISION_REASON_LABEL = 'เหตุผล/หมายเหตุ';
// F011-T2 (#272, #270 Q4, Q12, P3): ให้จ่าย with its Planned Allocations, their sum, and the Material Request's state.
export const ALLOWED_LABEL = 'ให้จ่าย';
export const DECIDED_LABEL = 'พิจารณาแล้ว';
export const PARTIALLY_ALLOWED_LABEL = 'ให้จ่ายบางส่วน';
export const ALLOWED_QUANTITY_LABEL = 'จำนวนที่ให้จ่าย';
export const PLANNED_ALLOCATION_LABEL = 'วัสดุที่จะจ่าย';
// glossary: no entry — the decide form's checkbox, made of the term หยุดใช้ (Inactive)
export const INCLUDE_INACTIVE_LABEL = 'รวมรายการที่หยุดใช้';
// glossary: no entry — the decide form's submit, made of the term ผลการพิจารณา (Decision)
export const SAVE_DECISION_LABEL = 'บันทึกผลการพิจารณา';
// #270 P12: a reason is at most 500 characters.
export const DECISION_REASON_MAX_LENGTH = 500;
// F011-T4 (#274 R12–R14, #270 Q13): "แก้ผลการพิจารณา" on a decided Requested Item, and the Decisions before the current one.
export const REVISE_DECISION_LABEL = 'แก้ผลการพิจารณา';
// glossary: no entry — made of the term ผลการพิจารณา (Decision)
export const EARLIER_DECISIONS_LABEL = 'ผลการพิจารณาก่อนหน้า';
// F011-T3 (#273 start decision SQ1): a row of the plan above its คงเหลือ, or on a Stock Material with no Stock Movement,
// warns and still saves; Current Stock is checked when material is really issued (MRQ-22, Q7).
const SAVES_ANYWAY = `บันทึกได้ จะตรวจ${CURRENT_STOCK_LABEL}อีกครั้งตอนจ่ายจริง`;
export const ABOVE_CURRENT_STOCK_WARNING = `มากกว่า${CURRENT_STOCK_LABEL} — ${SAVES_ANYWAY}`;
export const NO_STOCK_MOVEMENT_WARNING = `${NO_STOCK_MOVEMENT_LABEL} — ${SAVES_ANYWAY}`;
// F011-T5 (#275, #270 Q15, Q20): what the other ให้จ่าย Requested Items plan to take of a Stock Material, shown beside its
// คงเหลือ and never subtracted from it.
export const AWAITING_ISSUE_LABEL = 'รอจ่าย';
// F011-T6 (#276 SQ4, R12): the marks a Planned Allocation's Stock Material carries from today's catalog, the warning of
// a Requested Item that is ให้จ่าย with such a row, and the note over the rows a revise cannot keep (#270 Q18, P10).
export const PLAN_WARNING = `${PLANNED_ALLOCATION_LABEL}บางรายการ${ENDED_COMPATIBLE_STOCK_MATERIAL_LABEL}หรือ${INACTIVE_LABEL} — ตรวจสอบแล้ว${REVISE_DECISION_LABEL}หากต้องเปลี่ยน`;
export const ENDED_COMPATIBLE_STOCK_MATERIALS_NOTE = `${STOCK_MATERIAL_LABEL}ที่${ENDED_COMPATIBLE_STOCK_MATERIAL_LABEL} ใช้ใน${DECISION_LABEL}ใหม่ไม่ได้`;
export const catalogMarks = ({ is_compatible, stock_material }: PlannedAllocation): string =>
  `${is_compatible ? '' : ` (${ENDED_COMPATIBLE_STOCK_MATERIAL_LABEL})`}${stock_material.is_active ? '' : ` (${INACTIVE_LABEL})`}`;

// What a write refused as stale says on the Material Request page (F009-T5, F011-T1).
export const MATERIAL_REQUEST_STALE_MESSAGE = `${MATERIAL_REQUEST_LABEL}นี้เปลี่ยนไปหลังจากเปิดฟอร์ม กรุณาโหลดข้อมูลล่าสุดแล้วตรวจสอบอีกครั้ง`;

// What each state is called.
export const MATERIAL_REQUEST_STATE_LABELS: Record<MaterialRequestState, string> = {
  PENDING: PENDING_LABEL,
  DECIDED: DECIDED_LABEL,
  PARTLY_ISSUED: PARTLY_ISSUED_LABEL,
  ISSUE_COMPLETE: ISSUE_COMPLETE_LABEL,
  DENIED: DENIED_LABEL,
  CANCELLED: CANCELLED_LABEL,
};
export const REQUESTED_ITEM_STATE_LABELS: Record<RequestedItemState, string> = {
  PENDING: PENDING_LABEL,
  ALLOWED: ALLOWED_LABEL,
  PARTLY_ISSUED: PARTLY_ISSUED_LABEL,
  ISSUE_COMPLETE: ISSUE_COMPLETE_LABEL,
  DENIED: DENIED_LABEL,
  CANCELLED: CANCELLED_LABEL,
};

// What the kind of each history entry is called on the Material Request page.
export const MATERIAL_REQUEST_HISTORY_KIND_LABELS: Record<MaterialRequestHistoryKind, string> = {
  CREATED: HISTORY_KIND_LABELS.CREATED,
  REQUESTED_ITEM_CANCELLED: CANCEL_REQUESTED_ITEM_LABEL,
  MATERIAL_REQUEST_CANCELLED: CANCEL_MATERIAL_REQUEST_LABEL,
  REQUESTED_ITEM_DECIDED: DECIDE_LABEL,
  DECISION_REVISED: REVISE_DECISION_LABEL,
  MATERIAL_ISSUED: ISSUE_MATERIAL_LABEL,
  MATERIAL_RETURNED: RETURN_MATERIAL_LABEL,
  // ยกเลิกรายการจ่ายวัสดุ (#338 R11).
  MATERIAL_ISSUE_VOIDED: `${VOID_LINE_LABEL}${ISSUE_MATERIAL_LABEL}`,
  // แก้ไขรายการจ่ายวัสดุที่บันทึกผิด (#339 R10).
  MATERIAL_ISSUE_CORRECTED: `แก้ไขรายการ${ISSUE_MATERIAL_LABEL}ที่บันทึกผิด`,
  // ยกเลิกรายการรับคืนวัสดุ (#336 R12).
  MATERIAL_RETURN_VOIDED: `${VOID_LINE_LABEL}${RETURN_MATERIAL_LABEL}`,
  // จ่ายทดแทน and ยกเลิกรายการจ่ายทดแทน (#337 R13).
  REPLACEMENT_ISSUED: REPLACE_LABEL,
  REPLACEMENT_VOIDED: `${VOID_LINE_LABEL}${REPLACE_LABEL}`,
};

// "รายการที่ขอที่ 2": the Requested Item at the zero-based `position`, as a refusal names it.
export const requestedItemAt = (position: number): string => `${REQUESTED_ITEM_LABEL}ที่ ${position + 1}`;

// A Request Number as shown: a plain number (#202 P3).
export const requestNumberLine = (requestNumber: string): string => `${REQUEST_NUMBER_LABEL} ${requestNumber}`;
