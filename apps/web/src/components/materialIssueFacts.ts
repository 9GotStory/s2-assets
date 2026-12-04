// F012-T1 (#305): what the API answers to the issue form of a Material Request, and the labels of Material Issues from
// GLOSSARY.md (Material Issues; #304 P14). A leaf: it imports nothing.

export const ISSUE_MATERIAL_LABEL = 'จ่ายวัสดุ';
export const ISSUE_NUMBER_LABEL = 'เลขที่จ่าย';
export const ISSUE_DATE_LABEL = 'วันที่จ่าย';
export const ISSUED_QUANTITY_LABEL = 'จ่ายแล้ว';
export const REMAINING_TO_ISSUE_LABEL = 'ค้างจ่าย';
export const PARTLY_ISSUED_LABEL = 'จ่ายบางส่วน';
export const ISSUE_COMPLETE_LABEL = 'จ่ายเสร็จแล้ว';
export const RECIPIENT_NAME_LABEL = 'ผู้รับวัสดุ';
// #304 Q3: the summary's submit; nothing is saved before it.
export const CONFIRM_ISSUE_LABEL = 'ยืนยันการจ่าย';
// #304 P11: ผู้รับวัสดุ is at most 200 characters and the note at most 2000.
export const RECIPIENT_NAME_MAX_LENGTH = 200;
export const ISSUE_NOTE_MAX_LENGTH = 2000;

// An Issue Number as shown: a plain number (#304 Q1).
export const issueNumberLine = (issueNumber: string): string => `${ISSUE_NUMBER_LABEL} ${issueNumber}`;

// The Opening Balance in effect of a Stock Material, whose As-of Date the Issue Date must follow (#304 Q4).
export interface InEffectOpeningBalance {
  opening_balance_id: string;
  opening_balance_number: string;
  as_of_date: string;
}

// One Stock Material the current Decision plans for a Requested Item, as the issue form lists it (#305 R11): its name
// and status now, whether it is still a current Compatible Stock Material, the planned quantity in the Request Unit, and
// its stock in the Base Unit, null while it has no Stock Movement.
export interface IssueContextStockMaterial {
  stock_material_id: string;
  name: string;
  is_active: boolean;
  is_compatible: boolean;
  planned_quantity: string;
  current_stock: string | null;
  base_unit: { unit_id: string; name: string };
  request_unit: { conversion_factor: string | null; whole_number_only: boolean; is_active: boolean } | null;
  in_effect_opening_balance: InEffectOpeningBalance | null;
}

// A Requested Item with Remaining-to-Issue, its quantities in its Request Unit.
export interface IssueContextRequestedItem {
  id: string;
  position: number;
  requestable_material: { id: string; name: string; whole_number_only: boolean };
  request_unit: { unit_id: string; name: string };
  requested_quantity: string;
  allowed_quantity: string;
  issued_quantity: string;
  remaining_to_issue: string;
  planned_stock_materials: IssueContextStockMaterial[];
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

// One rule a Material Issue broke, naming its field, such as lines[0].quantity, with the figures that put it right
// (#304 P6).
export interface IssueProblem {
  field: string;
  message: string;
  remaining_to_issue?: string;
  current_stock?: string;
  shortfall?: string;
  base_unit?: { unit_id: string; name: string };
  in_effect_opening_balance?: InEffectOpeningBalance;
}
