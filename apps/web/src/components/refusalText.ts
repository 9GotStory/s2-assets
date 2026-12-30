import { thaiDate, thaiDateTime } from './assignmentFacts';
import { holderOf, type InEffectHolder, type InEffectHolders } from './inEffectHolder';
import { BASE_UNIT_LABEL, CURRENT_STOCK_LABEL, INACTIVE_LABEL, MINIMUM_STOCK_LABEL, NO_STOCK_MOVEMENT_LABEL, STOCK_MATERIAL_LABEL, UNIT_LABEL, WHOLE_NUMBER_UNIT_LABEL } from './materialFacts';
import { ISSUE_DATE_LABEL, ISSUED_QUANTITY_LABEL, issueNumberLine, MATERIAL_ISSUE_LABEL, REMAINING_TO_ISSUE_LABEL, type NamedMaterialReturn } from './materialIssueFacts';
import { VOID_LINE_LABEL } from './materialReceiptFacts';
import {
  ALLOWED_QUANTITY_LABEL,
  CREATE_MATERIAL_REQUEST_LABEL,
  MATERIAL_REQUEST_LABEL,
  REQUESTED_ITEM_LABEL,
  REQUESTED_ITEM_STATE_LABELS,
  REQUESTED_QUANTITY_LABEL,
  type RequestedItemState,
} from './materialRequestFacts';
import { RETURN_DATE_LABEL, RETURN_MATERIAL_LABEL, UNUSABLE_LABEL, USABLE_LABEL } from './materialReturnFacts';
import { OPENING_BALANCE_LABEL } from './openingBalanceFacts';
import { REPLACE_LABEL, REPLACEABLE_LABEL } from './replacementFacts';
import { COMPATIBLE_STOCK_MATERIAL_LABEL, END_COMPATIBLE_STOCK_MATERIAL_LABEL, REQUEST_UNIT_LABEL } from './requestableMaterialFacts';
import { CITED_COUNT_STATE_TEXTS } from './stockAdjustmentFacts';
import { ADJUSTED_LABEL, COUNT_DIFFERENCE_LABEL, COUNT_RESULT_LABELS, countDifferenceLine, CURRENT_COUNT_LABEL, NOT_COUNTED_LABEL, STOCKTAKE_ROUND_LABEL } from './stocktakeFacts';

// #367 (#365): why a material write was refused, in Thai, from the problem's code and figures. The API's codes are in
// apps/api/src/services/refusal-reason.ts; tests/e2e/support/refusal-reasons.ts fails the typecheck when one of them, or
// one of its figures, is not here.

// The Stock Material a problem is about, and the record in effect that holds it.
type HeldStockMaterial = { stock_material: { id: string; name: string } } & InEffectHolder;

// The Request Unit a Requested Item's quantities are in.
type InRequestUnit = { request_unit: { name: string } };

// The current count of a Stocktake Item (F014-T6, #398).
type CurrentCount = { count_difference: string; base_unit: { name: string } };

// Each code with the figures its text needs.
interface ReasonFigures {
  REQUIRED: unknown;
  NOT_A_DATE: unknown;
  AFTER_TODAY: { today: string };
  BEFORE_ITEM_JOINED: { joined_at: string };
  AFTER_NOW: { now: string };
  TOO_LONG: { max_length: number };
  CONTROL_CHARACTERS: unknown;
  NO_LINE: unknown;
  TOO_MANY_LINES: { max_lines: number };
  REPEATED_STOCK_MATERIAL: { repeated_line: number };
  STOCK_MATERIAL_OF_RECORDED_LINE: { recorded_position: number };
  STOCK_MATERIAL_HELD: HeldStockMaterial;
  AS_OF_DATE_NOT_BEFORE_RECORD: { record_date: string } & HeldStockMaterial;
  REPEATED_STOCK_MATERIAL_AND_UNIT: { repeated_line: number };
  STOCK_MATERIAL_AND_UNIT_OF_VOIDED_LINE: { recorded_position: number };
  INACTIVE_LIST_ENTRY: { list_entry: { name: string } };
  DATE_NOT_AFTER_OPENING_BALANCE: { date_field: string; stock_material: { name: string }; in_effect_opening_balance: { as_of_date: string } };
  EVERY_LINE_VOIDED: unknown;
  CHANGES_NOTHING: unknown;
  INACTIVE_UNIT: unknown;
  UNKNOWN_UNIT: unknown;
  UNKNOWN_CONVERSION_FACTOR: unknown;
  NOT_A_DECIMAL: unknown;
  TOO_MANY_DECIMAL_PLACES: unknown;
  OUT_OF_RANGE: unknown;
  NOT_GREATER_THAN_ZERO: unknown;
  LESS_THAN_ZERO: unknown;
  FRACTION_WITH_WHOLE_NUMBER_BASE_UNIT: unknown;
  MINIMUM_STOCK_WITH_FRACTION: { minimum_stock: string };
  CURRENT_STOCK_WITH_FRACTION: { current_stock: string; base_unit: { name: string } };
  REQUEST_UNIT_OF_REQUESTABLE_MATERIALS: { requestable_materials: { name: string }[] };
  REQUEST_UNIT_USED_BY_REQUESTED_ITEMS: unknown;
  REQUEST_UNIT_NOT_OF_COMPATIBLE_STOCK_MATERIALS: { stock_materials: { name: string }[] } & InRequestUnit;
  INACTIVE_STOCK_MATERIAL: { stock_material: { name: string } };
  FRACTION_IN_WHOLE_NUMBER_UNIT: unknown;
  BASE_QUANTITY_TOO_MANY_DECIMAL_PLACES: unknown;
  BASE_QUANTITY_OUT_OF_RANGE: unknown;
  BASE_QUANTITY_NOT_WHOLE: unknown;
  NOT_COMPATIBLE_STOCK_MATERIAL: unknown;
  NO_STOCK_MOVEMENT: unknown;
  UNKNOWN_REQUESTED_ITEM: unknown;
  REQUEST_UNIT_NOT_ACTIVE: InRequestUnit;
  FRACTION_OF_WHOLE_NUMBER_REQUESTABLE_MATERIAL: InRequestUnit;
  NOT_EXACT_IN_REQUEST_UNIT: InRequestUnit;
  REQUEST_UNIT_QUANTITY_NOT_WHOLE: { request_unit_quantity: string } & InRequestUnit;
  BEFORE_REQUEST_DATE: { request_date: string };
  NO_REMAINING_TO_ISSUE: { requested_item_state: RequestedItemState };
  REPEATED_REQUESTED_ITEM_AND_STOCK_MATERIAL: unknown;
  ABOVE_REMAINING_TO_ISSUE: { remaining_to_issue: string } & InRequestUnit;
  ABOVE_CURRENT_STOCK: { current_stock: string; shortfall: string; base_unit: { name: string } };
  ABOVE_REQUESTED_QUANTITY: { allowed_quantity: string; requested_quantity: string } & InRequestUnit;
  REQUIRED_BELOW_REQUESTED_QUANTITY: { allowed_quantity: string; requested_quantity: string } & InRequestUnit;
  BELOW_ISSUED_QUANTITY: { allowed_quantity: string; issued_quantity: string } & InRequestUnit;
  REQUESTED_ITEM_AND_STOCK_MATERIAL_OF_RECORDED_LINE: { recorded_position: number };
  REQUESTED_ITEM_AND_STOCK_MATERIAL_OF_ADDED_LINE: { added_line: number };
  NO_ALLOWED_QUANTITY: { requested_item_state: RequestedItemState };
  ABOVE_ALLOWED_QUANTITY: { allowed_quantity: string; issued_quantity: string } & InRequestUnit;
  STOCK_MATERIAL_HELD_BY_RETURN: { held_by: NamedMaterialReturn[] };
  BELOW_RETURNED_QUANTITY: { returned_quantity: string; base_unit: { name: string }; held_by: NamedMaterialReturn[] };
  AFTER_RETURN_DATE: { return_date: string; held_by: NamedMaterialReturn[] };
  STOCK_MATERIAL_NAMED_BY_VOIDED_RETURN: { only_line_in_effect: boolean; voided_material_returns: NamedMaterialReturn[] };
  MATERIAL_RETURN_WITHOUT_REQUEST: unknown;
  MATERIAL_RETURN_VOIDED: unknown;
  UNKNOWN_RETURN_LINE: unknown;
  USABLE_RETURN_LINE: unknown;
  VOIDED_RETURN_LINE: unknown;
  NEITHER_RETURNED_NOR_COMPATIBLE_STOCK_MATERIAL: unknown;
  BEFORE_RETURN_DATE: { return_date: string };
  ABOVE_REPLACEABLE: { replaceable: string } & InRequestUnit;
  UNKNOWN_STOCK_MATERIAL: unknown;
  UNKNOWN_ISSUE_LINE: unknown;
  BEFORE_ISSUE_DATE: { issue_date: string };
  ABOVE_RETURNABLE: { returnable: string; base_unit: { name: string } };
  REPEATED_ISSUE_LINE: { stock_material: { name: string }; issue_number: string; is_usable: boolean };
  REPEATED_RETURNED_STOCK_MATERIAL: { stock_material: { name: string }; is_usable: boolean };
  REPEATED_ADJUSTED_STOCK_MATERIAL: { stock_material: { name: string } };
  UNKNOWN_COUNT: unknown;
  COUNT_OF_ANOTHER_STOCK_MATERIAL: { stock_material: { name: string } };
  COUNT_VOIDED: { current_count: CurrentCount | null };
  COUNT_NOT_CURRENT: { current_count: CurrentCount };
  COUNT_WITHOUT_DIFFERENCE: unknown;
  COUNT_ALREADY_CITED: { in_effect_stock_adjustment: { adjustment_number: string } };
}

export type RefusalReason = { [Code in keyof ReasonFigures]: { code: Code } & ReasonFigures[Code] }[keyof ReasonFigures];

// The Material Returns a problem names: in effect and holding an Issue Line or its date, or voided and naming it (#339).
export interface NamedMaterialReturns {
  held_by?: NamedMaterialReturn[];
  voided_material_returns?: NamedMaterialReturn[];
}

// A problem as the API sends it: its field, null for the request as a whole, and the English message.
export type RefusalProblem = { field: string | null; message: string } & InEffectHolders & NamedMaterialReturns & RefusalReason;

// What a form or page calls the things a problem names.
export interface RefusalNames {
  // Each field by its name in the request, a line's field without its `lines[<i>].`, `added_lines[<i>].`,
  // `planned_allocations[<i>].`, `alternate_units[<i>].` or `requested_items[<i>].`; and the lines as a whole, where the
  // form calls them something other than รายการ.
  fields: Record<string, string>;
  // A line's field that the form calls something other than the record's own field of the same name (#384).
  lineFields?: Record<string, string>;
  // The line at `index` of the request, as the person sees it: its number, its Stock Material, or an Alternate Unit's
  // Unit; '' where the problem shows on the line itself, and on a form with no lines.
  line: (index: number) => string;
  // The added line at `index` of the request, as another line's problem names it. A form that adds lines beside recorded
  // ones has it, and shows an added line's own problems on that line.
  addedLine?: (index: number) => string;
  // The record the write is about, such as "ยอดตั้งต้น".
  record: string;
}

// Nothing is replaced from a voided Material Return: its refusal, and what the Replacement form shows once it reads the
// void (#370 SQ2).
export const VOIDED_RETURN_NOT_REPLACED = `${RETURN_MATERIAL_LABEL}นี้ยกเลิกแล้ว จึง${REPLACE_LABEL}ไม่ได้`;

const usableLabel = (isUsable: boolean): string => (isUsable ? USABLE_LABEL : UNUSABLE_LABEL);

// The names of `records`, each in quotes.
const quotedNames = (records: { name: string }[]): string => records.map(({ name }) => `"${name}"`).join(', ');

// What to do with a line that may not cite its count (F014-T6, #398), and what the count of its Stocktake Item is now.
const CHOOSE_COUNT_AGAIN = `ให้ลบรายการนี้ หากยังต้องปรับยอด ให้เลือกใหม่จาก${STOCKTAKE_ROUND_LABEL}`;
const countNow = (count: CurrentCount | null): string => `${CURRENT_COUNT_LABEL}ขณะนี้: ${count === null ? NOT_COUNTED_LABEL : countDifferenceLine(count.count_difference, count.base_unit.name)}`;

// Each code's text, given what `names` calls the problem's field and its line; null when it names a kind of record not
// known here.
type ReasonText<Figures> = (figures: Figures, field: string, names: RefusalNames, line: string) => string | null;

const TEXTS: { [Code in keyof ReasonFigures]: ReasonText<ReasonFigures[Code]> } = {
  REQUIRED: (_, field) => `ยังไม่ได้ระบุ${field}`,
  NOT_A_DATE: (_, field) => `${field}ยังไม่ได้ระบุหรือไม่ใช่วันที่ที่ถูกต้อง`,
  AFTER_TODAY: ({ today }, field) => `${field}ต้องไม่หลังวันนี้ (${thaiDate(today)})`,
  // #394: the count form's Counted At.
  BEFORE_ITEM_JOINED: ({ joined_at }, field) => `${field}ต้องไม่ก่อนเวลาที่รายการนี้เข้ารอบ (${thaiDateTime(joined_at)})`,
  AFTER_NOW: ({ now }, field) => `${field}ต้องไม่หลังเวลานี้ (${thaiDateTime(now)})`,
  TOO_LONG: ({ max_length }, field) => `${field}ยาวได้ไม่เกิน ${max_length} ตัวอักษร`,
  CONTROL_CHARACTERS: (_, field) => `${field}มีอักขระที่ใช้ไม่ได้`,
  NO_LINE: () => 'ต้องมีอย่างน้อย 1 รายการ',
  TOO_MANY_LINES: ({ max_lines }, field = 'รายการ') => `มี${field}ได้ไม่เกิน ${max_lines} รายการ`,
  // Where a line is called by its Stock Material, the line it repeats has the same name.
  REPEATED_STOCK_MATERIAL: ({ repeated_line }, _field, names, line) =>
    names.line(repeated_line) === line ? 'มีวัสดุนี้มากกว่า 1 รายการ' : `ใช้วัสดุเดียวกับ${names.line(repeated_line)}`,
  STOCK_MATERIAL_OF_RECORDED_LINE: ({ recorded_position }) => `รายการที่ ${recorded_position + 1} ที่บันทึกไว้ใช้วัสดุนี้อยู่`,
  // The record itself follows as a link (InEffectHolderLink).
  STOCK_MATERIAL_HELD: (held) => {
    const holder = holderOf(held);
    return holder && `${held.stock_material.name} มีรายการที่มีผลอยู่แล้วจาก${holder.kind}`;
  },
  AS_OF_DATE_NOT_BEFORE_RECORD: (held, _, { fields }) => {
    const holder = holderOf(held);
    return holder && `${fields.as_of_date}ต้องก่อน ${thaiDate(held.record_date)} เพราะ ${held.stock_material.name} มีรายการจาก${holder.kind}ในวันนั้น`;
  },
  // As REPEATED_STOCK_MATERIAL, where a Stock Material may come again in another Unit.
  REPEATED_STOCK_MATERIAL_AND_UNIT: ({ repeated_line }, _field, names, line) =>
    names.line(repeated_line) === line ? `มีวัสดุและ${UNIT_LABEL}นี้มากกว่า 1 รายการ` : `ใช้วัสดุและ${UNIT_LABEL}เดียวกับ${names.line(repeated_line)}`,
  STOCK_MATERIAL_AND_UNIT_OF_VOIDED_LINE: ({ recorded_position }) => `ใช้วัสดุและ${UNIT_LABEL}เดียวกับรายการที่ ${recorded_position + 1} ที่ยกเลิก`,
  // A line's entry is an Alternate Unit's: its row may have a หยุดใช้ of its own, so the text says the list (#383 SQ2), and
  // where the line is called by the entry's name, the name is not said again (#382 SQ1).
  INACTIVE_LIST_ENTRY: ({ list_entry }, field, _names, line) => {
    if (line === '') {
      return `${field} "${list_entry.name}" ${INACTIVE_LABEL}แล้ว`;
    }
    return `${field}${line === list_entry.name ? 'นี้' : ` "${list_entry.name}" `}${INACTIVE_LABEL}ในรายการ${field}แล้ว`;
  },
  // The Opening Balance itself follows as a link (InEffectHolderLink).
  DATE_NOT_AFTER_OPENING_BALANCE: ({ date_field, stock_material, in_effect_opening_balance }, _field, { fields }) =>
    `${fields[date_field]}ต้องหลัง ${thaiDate(in_effect_opening_balance.as_of_date)} เพราะ ${stock_material.name} มี${OPENING_BALANCE_LABEL} ณ วันนั้น`,
  EVERY_LINE_VOIDED: (_figures, _field, { record }) => `ต้องเหลืออย่างน้อย 1 รายการที่ไม่ยกเลิก หากต้องการยกเลิกทั้งหมด ให้กด "${VOID_LINE_LABEL}" ในหน้า${record}แทน`,
  CHANGES_NOTHING: () => 'ยังไม่มีการแก้ไขใดให้บันทึก',
  INACTIVE_UNIT: () => `${UNIT_LABEL}ที่เลือกหยุดใช้กับวัสดุนี้แล้ว`,
  UNKNOWN_UNIT: () => `วัสดุนี้ไม่มี${UNIT_LABEL}ที่เลือก`,
  UNKNOWN_CONVERSION_FACTOR: () => `${UNIT_LABEL}ที่เลือกยังไม่มีอัตราแปลง`,
  // The pages show amounts with commas, and the API takes none (#368 review decision RQ1).
  NOT_A_DECIMAL: (_, field) => `${field}ต้องเป็นตัวเลข และไม่ใส่จุลภาค (,)`,
  TOO_MANY_DECIMAL_PLACES: (_, field) => `${field}มีทศนิยมได้ไม่เกิน 4 ตำแหน่ง`,
  OUT_OF_RANGE: (_, field) => `${field}มากเกินไป`,
  NOT_GREATER_THAN_ZERO: (_, field) => `${field}ต้องมากกว่า 0`,
  LESS_THAN_ZERO: (_, field) => `${field}ต้องไม่น้อยกว่า 0`,
  // #382: a Stock Material's Conversion Factor or Minimum Stock.
  FRACTION_WITH_WHOLE_NUMBER_BASE_UNIT: (_, field) => `${field}ต้องเป็นจำนวนเต็ม เพราะ${BASE_UNIT_LABEL}${WHOLE_NUMBER_UNIT_LABEL}`,
  // #383: the Units form's (SQ1).
  MINIMUM_STOCK_WITH_FRACTION: ({ minimum_stock }) => `${BASE_UNIT_LABEL}ตั้งเป็น${WHOLE_NUMBER_UNIT_LABEL}ไม่ได้ เพราะ${MINIMUM_STOCK_LABEL} ${minimum_stock} มีทศนิยม`,
  // #421: the Units form's too.
  CURRENT_STOCK_WITH_FRACTION: ({ current_stock, base_unit }) =>
    `${BASE_UNIT_LABEL}ตั้งเป็น${WHOLE_NUMBER_UNIT_LABEL}ไม่ได้ เพราะ${CURRENT_STOCK_LABEL} ${current_stock} ${base_unit.name} มีทศนิยม`,
  REQUEST_UNIT_OF_REQUESTABLE_MATERIALS: ({ requestable_materials }) =>
    `${INACTIVE_LABEL}ไม่ได้ เพราะเป็น${REQUEST_UNIT_LABEL}ของ ${quotedNames(requestable_materials)} ต้อง${END_COMPATIBLE_STOCK_MATERIAL_LABEL}วัสดุนี้จาก${COMPATIBLE_STOCK_MATERIAL_LABEL}ของรายการเหล่านั้นก่อน`,
  // #384: the forms of a Requestable Material and its Compatible Stock Materials (SQ1).
  REQUEST_UNIT_USED_BY_REQUESTED_ITEMS: () => `เปลี่ยน${REQUEST_UNIT_LABEL}ไม่ได้ เพราะมี${REQUESTED_ITEM_LABEL}ใช้วัสดุนี้แล้ว`,
  REQUEST_UNIT_NOT_OF_COMPATIBLE_STOCK_MATERIALS: ({ request_unit, stock_materials }) =>
    `เปลี่ยน${REQUEST_UNIT_LABEL}เป็น "${request_unit.name}" ไม่ได้ เพราะ${COMPATIBLE_STOCK_MATERIAL_LABEL} ${quotedNames(stock_materials)} ไม่มีหน่วยนี้หรือ${INACTIVE_LABEL}หน่วยนี้แล้ว ต้องเพิ่มหรือเปิดใช้หน่วยนี้ในวัสดุเหล่านั้น หรือ${END_COMPATIBLE_STOCK_MATERIAL_LABEL}วัสดุเหล่านั้นก่อน`,
  INACTIVE_STOCK_MATERIAL: ({ stock_material }) => `${STOCK_MATERIAL_LABEL} "${stock_material.name}" ${INACTIVE_LABEL}แล้ว`,
  FRACTION_IN_WHOLE_NUMBER_UNIT: (_, field) => `${field}ต้องเป็นจำนวนเต็มใน${UNIT_LABEL}นี้`,
  BASE_QUANTITY_TOO_MANY_DECIMAL_PLACES: (_, field) => `${field}เมื่อแปลงเป็น${BASE_UNIT_LABEL}มีทศนิยมได้ไม่เกิน 4 ตำแหน่ง`,
  BASE_QUANTITY_OUT_OF_RANGE: (_, field) => `${field}เมื่อแปลงเป็น${BASE_UNIT_LABEL}มากเกินไป`,
  BASE_QUANTITY_NOT_WHOLE: (_, field) => `${field}เมื่อแปลงเป็น${BASE_UNIT_LABEL}ต้องเป็นจำนวนเต็ม`,
  // #369: the decide form's and the issue form's.
  NOT_COMPATIBLE_STOCK_MATERIAL: () => `วัสดุนี้ไม่ใช่${COMPATIBLE_STOCK_MATERIAL_LABEL}ของ${REQUESTED_ITEM_LABEL}แล้ว`,
  NO_STOCK_MOVEMENT: () => `วัสดุนี้${NO_STOCK_MOVEMENT_LABEL}`,
  UNKNOWN_REQUESTED_ITEM: () => `${REQUESTED_ITEM_LABEL}นี้ไม่อยู่ใน${MATERIAL_REQUEST_LABEL}นี้`,
  REQUEST_UNIT_NOT_ACTIVE: ({ request_unit }) => `วัสดุนี้ไม่มี${REQUEST_UNIT_LABEL} (${request_unit.name}) หรือ${INACTIVE_LABEL}หน่วยนี้แล้ว`,
  FRACTION_OF_WHOLE_NUMBER_REQUESTABLE_MATERIAL: ({ request_unit }, field) => `${field}ต้องเป็นจำนวนเต็ม${request_unit.name}`,
  NOT_EXACT_IN_REQUEST_UNIT: ({ request_unit }, field) => `${field}ไม่ลงตัวเป็น${request_unit.name}ในทศนิยม 4 ตำแหน่ง`,
  REQUEST_UNIT_QUANTITY_NOT_WHOLE: ({ request_unit_quantity, request_unit }, field) =>
    `${field}คิดเป็น ${request_unit_quantity} ${request_unit.name} ต้องเป็นจำนวนเต็ม${request_unit.name}`,
  BEFORE_REQUEST_DATE: ({ request_date }, field) => `${field}ต้องไม่ก่อนวันที่${CREATE_MATERIAL_REQUEST_LABEL} (${thaiDate(request_date)})`,
  NO_REMAINING_TO_ISSUE: ({ requested_item_state }) => `${REQUESTED_ITEM_LABEL}นี้${REQUESTED_ITEM_STATE_LABELS[requested_item_state]} ไม่มี${REMAINING_TO_ISSUE_LABEL}`,
  REPEATED_REQUESTED_ITEM_AND_STOCK_MATERIAL: () => `มี${REQUESTED_ITEM_LABEL}และวัสดุนี้มากกว่า 1 รายการ`,
  ABOVE_REMAINING_TO_ISSUE: ({ remaining_to_issue, request_unit }) => `เกิน${REMAINING_TO_ISSUE_LABEL} ${remaining_to_issue} ${request_unit.name}`,
  ABOVE_CURRENT_STOCK: ({ current_stock, shortfall, base_unit }) => `มากกว่า${CURRENT_STOCK_LABEL} ${current_stock} ${base_unit.name} (ขาดอีก ${shortfall} ${base_unit.name})`,
  ABOVE_REQUESTED_QUANTITY: ({ allowed_quantity, requested_quantity, request_unit }) =>
    `${ALLOWED_QUANTITY_LABEL} ${allowed_quantity} ${request_unit.name} เกิน${REQUESTED_QUANTITY_LABEL} ${requested_quantity} ${request_unit.name}`,
  REQUIRED_BELOW_REQUESTED_QUANTITY: ({ allowed_quantity, requested_quantity, request_unit }, field) =>
    `ต้องระบุ${field} เพราะ${ALLOWED_QUANTITY_LABEL} ${allowed_quantity} ${request_unit.name} น้อยกว่า${REQUESTED_QUANTITY_LABEL} ${requested_quantity} ${request_unit.name}`,
  BELOW_ISSUED_QUANTITY: ({ allowed_quantity, issued_quantity, request_unit }) =>
    `${ALLOWED_QUANTITY_LABEL} ${allowed_quantity} ${request_unit.name} น้อยกว่าที่${ISSUED_QUANTITY_LABEL} ${issued_quantity} ${request_unit.name}`,
  // #370: the Issue Correction form's; each Material Return named follows as a link (RefusalReasonLine).
  REQUESTED_ITEM_AND_STOCK_MATERIAL_OF_RECORDED_LINE: ({ recorded_position }) => `ใช้${REQUESTED_ITEM_LABEL}และวัสดุเดียวกับรายการที่ ${recorded_position + 1}`,
  REQUESTED_ITEM_AND_STOCK_MATERIAL_OF_ADDED_LINE: ({ added_line }, _field, names) => `ใช้${REQUESTED_ITEM_LABEL}และวัสดุเดียวกับ${names.addedLine!(added_line)}`,
  NO_ALLOWED_QUANTITY: ({ requested_item_state }) => `${REQUESTED_ITEM_LABEL}นี้${REQUESTED_ITEM_STATE_LABELS[requested_item_state]} ไม่มี${ALLOWED_QUANTITY_LABEL}`,
  ABOVE_ALLOWED_QUANTITY: ({ allowed_quantity, issued_quantity, request_unit }) =>
    `ทำให้${ISSUED_QUANTITY_LABEL} ${issued_quantity} ${request_unit.name} เกิน${ALLOWED_QUANTITY_LABEL} ${allowed_quantity} ${request_unit.name}`,
  STOCK_MATERIAL_HELD_BY_RETURN: () => 'เปลี่ยนวัสดุไม่ได้ เพราะรับคืนวัสดุของรายการนี้แล้ว',
  BELOW_RETURNED_QUANTITY: ({ returned_quantity, base_unit }, field) => `${field}ต้องไม่น้อยกว่าที่รับคืนแล้ว ${returned_quantity} ${base_unit.name}`,
  AFTER_RETURN_DATE: ({ return_date }, field) => `${field}ต้องไม่หลัง${RETURN_DATE_LABEL} (${thaiDate(return_date)})`,
  STOCK_MATERIAL_NAMED_BY_VOIDED_RETURN: ({ only_line_in_effect }) =>
    `เปลี่ยนวัสดุไม่ได้ เพราะเคยรับคืนวัสดุของรายการนี้ แม้ยกเลิกการรับคืนแล้ว ${
      only_line_in_effect
        ? `ให้ยกเลิก${MATERIAL_ISSUE_LABEL}นี้ทุกรายการ แล้วบันทึก${MATERIAL_ISSUE_LABEL}ใหม่ด้วยวัสดุที่ถูกต้องแทน`
        : `ให้${VOID_LINE_LABEL}นี้ในหน้า${MATERIAL_ISSUE_LABEL} แล้วเพิ่มรายการด้วยวัสดุที่ถูกต้องแทน`
    }`,
  // The Replacement form's.
  MATERIAL_RETURN_WITHOUT_REQUEST: () => `${RETURN_MATERIAL_LABEL}นี้ไม่มี${MATERIAL_REQUEST_LABEL} จึง${REPLACE_LABEL}ไม่ได้`,
  MATERIAL_RETURN_VOIDED: () => VOIDED_RETURN_NOT_REPLACED,
  UNKNOWN_RETURN_LINE: () => `รายการนี้ไม่อยู่ในการ${RETURN_MATERIAL_LABEL}นี้`,
  USABLE_RETURN_LINE: () => `รายการที่คืนมานี้${USABLE_LABEL} จึง${REPLACE_LABEL}ไม่ได้`,
  VOIDED_RETURN_LINE: () => `รายการที่คืนมานี้ยกเลิกแล้ว จึง${REPLACE_LABEL}ไม่ได้`,
  NEITHER_RETURNED_NOR_COMPATIBLE_STOCK_MATERIAL: () => `วัสดุนี้ไม่ใช่วัสดุที่คืนมา และไม่ใช่${COMPATIBLE_STOCK_MATERIAL_LABEL}ของ${REQUESTED_ITEM_LABEL}แล้ว`,
  BEFORE_RETURN_DATE: ({ return_date }, field) => `${field}ต้องไม่ก่อน${RETURN_DATE_LABEL} (${thaiDate(return_date)})`,
  ABOVE_REPLACEABLE: ({ replaceable, request_unit }) => `เกินจำนวนที่${REPLACEABLE_LABEL} ${replaceable} ${request_unit.name}`,
  // #371: the Material Return forms' and the Stock Adjustment form's, which number no lines: a line that repeats another
  // is named by its Stock Material.
  UNKNOWN_STOCK_MATERIAL: () => 'ไม่พบวัสดุนี้',
  UNKNOWN_ISSUE_LINE: () => `รายการนี้ไม่มีผลแล้ว หรือไม่ได้จ่ายตาม${MATERIAL_REQUEST_LABEL}นี้`,
  // The Material Issue itself follows as a link (InEffectHolderLink).
  BEFORE_ISSUE_DATE: ({ issue_date }, field) => `${field}ต้องไม่ก่อน${ISSUE_DATE_LABEL} (${thaiDate(issue_date)})`,
  ABOVE_RETURNABLE: ({ returnable, base_unit }) => `เกินจำนวนที่คืนได้ ${returnable} ${base_unit.name}`,
  REPEATED_ISSUE_LINE: ({ stock_material, issue_number, is_usable }) =>
    `มี ${stock_material.name} ${usableLabel(is_usable)} จาก${MATERIAL_ISSUE_LABEL} ${issueNumberLine(issue_number)} มากกว่า 1 รายการ`,
  REPEATED_RETURNED_STOCK_MATERIAL: ({ stock_material, is_usable }) => `มี ${stock_material.name} ${usableLabel(is_usable)} มากกว่า 1 รายการ`,
  REPEATED_ADJUSTED_STOCK_MATERIAL: ({ stock_material }) => `มี ${stock_material.name} มากกว่า 1 รายการ`,
  // F014-T6 (#398): the count a line of the Stock Adjustment form cites; a Stock Adjustment that cites it already follows as
  // a link (InEffectHolderLink).
  UNKNOWN_COUNT: () => `ไม่พบ${CURRENT_COUNT_LABEL}ที่อ้างถึง ${CHOOSE_COUNT_AGAIN}`,
  COUNT_OF_ANOTHER_STOCK_MATERIAL: ({ stock_material }) => `${CURRENT_COUNT_LABEL}ที่อ้างถึงเป็นของ "${stock_material.name}" ${CHOOSE_COUNT_AGAIN}`,
  COUNT_VOIDED: ({ current_count }) => `${CITED_COUNT_STATE_TEXTS.VOIDED} (${countNow(current_count)}) ${CHOOSE_COUNT_AGAIN}`,
  COUNT_NOT_CURRENT: ({ current_count }) => `${CITED_COUNT_STATE_TEXTS.REPLACED} (${countNow(current_count)}) ${CHOOSE_COUNT_AGAIN}`,
  COUNT_WITHOUT_DIFFERENCE: () => `${CURRENT_COUNT_LABEL}ที่อ้างถึง${COUNT_RESULT_LABELS.match} ไม่มี${COUNT_DIFFERENCE_LABEL}ให้ปรับยอด ให้ลบรายการนี้`,
  COUNT_ALREADY_CITED: () => `${CURRENT_COUNT_LABEL}ที่อ้างถึง${ADJUSTED_LABEL} ให้ลบรายการนี้`,
};

/**
 * `problem` in Thai as `names` calls its line and field, or the API's message when its code, or the kind of record it
 * names, has no text here.
 */
export const refusalText = (problem: RefusalProblem, names: RefusalNames): string => {
  if (!Object.hasOwn(TEXTS, problem.code)) {
    return problem.message;
  }
  const [, index, name] = /^(?:(?:lines|planned_allocations|alternate_units|requested_items)\[(\d+)\]\.|added_lines\[\d+\]\.)?(.*)$/.exec(problem.field ?? '')!;
  const line = index === undefined ? '' : names.line(Number(index));
  const field = (index === undefined ? undefined : names.lineFields?.[name]) ?? names.fields[name];
  const text = (TEXTS[problem.code] as ReasonText<RefusalProblem>)(problem, field, names, line);
  if (text === null) {
    return problem.message;
  }
  return line === '' ? text : `${line}: ${text}`;
};
