import { thaiDate } from './assignmentFacts';
import { holderOf, type InEffectHolders } from './inEffectHolder';
import { BASE_UNIT_LABEL, UNIT_LABEL } from './materialFacts';
import { VOID_LINE_LABEL } from './materialReceiptFacts';

// #367 (#365): why a material write was refused, in Thai, from the problem's code and figures. The API's codes are in
// apps/api/src/services/refusal-reason.ts; tests/e2e/support/refusal-reasons.ts fails the typecheck when one of them, or
// one of its figures, is not here.

// Each code with the figures its text needs.
interface ReasonFigures {
  REQUIRED: unknown;
  NOT_A_DATE: unknown;
  AFTER_TODAY: { today: string };
  TOO_LONG: { max_length: number };
  CONTROL_CHARACTERS: unknown;
  NO_LINE: unknown;
  TOO_MANY_LINES: { max_lines: number };
  REPEATED_STOCK_MATERIAL: unknown;
  STOCK_MATERIAL_OF_RECORDED_LINE: { recorded_position: number };
  STOCK_MATERIAL_HELD: { stock_material: { id: string; name: string } } & InEffectHolders;
  AS_OF_DATE_NOT_BEFORE_RECORD: { stock_material: { id: string; name: string }; record_date: string } & InEffectHolders;
  EVERY_LINE_VOIDED: unknown;
  CHANGES_NOTHING: unknown;
  INACTIVE_UNIT: unknown;
  UNKNOWN_UNIT: unknown;
  UNKNOWN_CONVERSION_FACTOR: unknown;
  NOT_A_DECIMAL: unknown;
  TOO_MANY_DECIMAL_PLACES: unknown;
  OUT_OF_RANGE: unknown;
  NOT_GREATER_THAN_ZERO: unknown;
  FRACTION_IN_WHOLE_NUMBER_UNIT: unknown;
  BASE_QUANTITY_TOO_MANY_DECIMAL_PLACES: unknown;
  BASE_QUANTITY_OUT_OF_RANGE: unknown;
  BASE_QUANTITY_NOT_WHOLE: unknown;
}

export type RefusalReason = { [Code in keyof ReasonFigures]: { code: Code } & ReasonFigures[Code] }[keyof ReasonFigures];

// A problem as the API sends it: its field, null for the request as a whole, and the English message.
export type RefusalProblem = { field: string | null; message: string } & RefusalReason;

// What a form or page calls the things a problem names.
export interface RefusalNames {
  // Each field by its name in the request, a line's field without its `lines[<i>].`.
  fields: Record<string, string>;
  // The line at `index` of the request, as the person sees it: its number, or its Stock Material.
  line: (index: number) => string;
  // The record the write is about, such as "ยอดตั้งต้น".
  record: string;
}

const TEXTS: { [Code in keyof ReasonFigures]: (figures: ReasonFigures[Code], field: string, names: RefusalNames) => string } = {
  REQUIRED: (_, field) => `ยังไม่ได้ระบุ${field}`,
  NOT_A_DATE: (_, field) => `${field}ยังไม่ได้ระบุหรือไม่ใช่วันที่ที่ถูกต้อง`,
  AFTER_TODAY: ({ today }, field) => `${field}ต้องไม่หลังวันนี้ (${thaiDate(today)})`,
  TOO_LONG: ({ max_length }, field) => `${field}ยาวได้ไม่เกิน ${max_length} ตัวอักษร`,
  CONTROL_CHARACTERS: (_, field) => `${field}มีอักขระที่ใช้ไม่ได้`,
  NO_LINE: () => 'ต้องมีอย่างน้อย 1 รายการ',
  TOO_MANY_LINES: ({ max_lines }) => `มีรายการได้ไม่เกิน ${max_lines} รายการ`,
  REPEATED_STOCK_MATERIAL: () => 'มีวัสดุนี้มากกว่า 1 รายการ',
  STOCK_MATERIAL_OF_RECORDED_LINE: ({ recorded_position }) => `รายการที่ ${recorded_position + 1} ที่บันทึกไว้ใช้วัสดุนี้อยู่`,
  // The record itself follows as a link (InEffectHolderLink).
  STOCK_MATERIAL_HELD: (held) => `${held.stock_material.name} มีรายการที่มีผลอยู่แล้วจาก${holderOf(held)!.kind}`,
  AS_OF_DATE_NOT_BEFORE_RECORD: (held, _, { fields }) =>
    `${fields.as_of_date}ต้องก่อน ${thaiDate(held.record_date)} เพราะ ${held.stock_material.name} มีรายการจาก${holderOf(held)!.kind}ในวันนั้น`,
  EVERY_LINE_VOIDED: (_figures, _field, { record }) => `ต้องเหลืออย่างน้อย 1 รายการที่ไม่ยกเลิก หากต้องการยกเลิกทั้งหมด ให้กด "${VOID_LINE_LABEL}" ในหน้า${record}แทน`,
  CHANGES_NOTHING: () => 'ยังไม่มีการแก้ไขใดให้บันทึก',
  INACTIVE_UNIT: () => `${UNIT_LABEL}ที่เลือกหยุดใช้กับวัสดุนี้แล้ว`,
  UNKNOWN_UNIT: () => `วัสดุนี้ไม่มี${UNIT_LABEL}ที่เลือก`,
  UNKNOWN_CONVERSION_FACTOR: () => `${UNIT_LABEL}ที่เลือกยังไม่มีอัตราแปลง`,
  NOT_A_DECIMAL: (_, field) => `${field}ต้องเป็นตัวเลข`,
  TOO_MANY_DECIMAL_PLACES: (_, field) => `${field}มีทศนิยมได้ไม่เกิน 4 ตำแหน่ง`,
  OUT_OF_RANGE: (_, field) => `${field}มากเกินไป`,
  NOT_GREATER_THAN_ZERO: (_, field) => `${field}ต้องมากกว่า 0`,
  FRACTION_IN_WHOLE_NUMBER_UNIT: (_, field) => `${field}ต้องเป็นจำนวนเต็มใน${UNIT_LABEL}นี้`,
  BASE_QUANTITY_TOO_MANY_DECIMAL_PLACES: (_, field) => `${field}เมื่อแปลงเป็น${BASE_UNIT_LABEL}มีทศนิยมได้ไม่เกิน 4 ตำแหน่ง`,
  BASE_QUANTITY_OUT_OF_RANGE: (_, field) => `${field}เมื่อแปลงเป็น${BASE_UNIT_LABEL}มากเกินไป`,
  BASE_QUANTITY_NOT_WHOLE: (_, field) => `${field}เมื่อแปลงเป็น${BASE_UNIT_LABEL}ต้องเป็นจำนวนเต็ม`,
};

/** `problem` in Thai as `names` calls its line and field, or the API's message when its code has no text here. */
export const refusalText = (problem: RefusalProblem, names: RefusalNames): string => {
  if (!Object.hasOwn(TEXTS, problem.code)) {
    return problem.message;
  }
  const [, line, name] = /^(?:lines\[(\d+)\]\.)?(.*)$/.exec(problem.field ?? '')!;
  const text = TEXTS[problem.code] as (figures: RefusalProblem, field: string, names: RefusalNames) => string;
  return `${line === undefined ? '' : `${names.line(Number(line))}: `}${text(problem, names.fields[name], names)}`;
};
