// F010-T3 (#234): what the Material Receipt (รายการรับวัสดุ) pages show and send, and their labels (GLOSSARY.md, Material
// Stock; #231 Q4–Q11, Q24, Q25).
import { scaled } from './exactDecimal';
import { MATERIAL_RECEIPT_LABEL, SOURCE_PARTY_LABEL, SOURCE_TYPE_LABEL, UNIT_LABEL } from './materialFacts';
import type { LineStockMovement } from './openingBalanceFacts';

// F010-T7 (#238): a Received one whose whole Material Receipt is voided (ยกเลิกรายการ) is ยกเลิกแล้ว.
export type MaterialReceiptState = 'DRAFT' | 'RECEIVED' | 'VOIDED';

// An entry of the Source Party or Source Type list under its name now.
export interface ReceiptListEntry {
  id: string;
  name: string;
  is_active: boolean;
}

// One row of the Material Receipt list.
export interface MaterialReceiptRow {
  id: string;
  // A bigint as digits, or none while Draft.
  receipt_number: string | null;
  received_date: string | null;
  // F010-T4 (#235): the ปีงบประมาณ of the Received Date, or none without one.
  fiscal_year: number | null;
  source_party: { id: string; name: string } | null;
  state: MaterialReceiptState;
  line_count: number;
  created_at: string;
}

export interface MaterialReceiptList {
  items: MaterialReceiptRow[];
  limit: number;
  offset: number;
  total_count: number;
  has_more: boolean;
  // F010-T4 (#235): each ปีงบประมาณ a Material Receipt has, newest first.
  fiscal_years: number[];
  can_manage: boolean;
}

export interface MaterialReceiptLine {
  id: string;
  position: number;
  stock_material: { id: string; name: string; is_active: boolean };
  unit: { unit_id: string; name: string } | null;
  quantity: string | null;
  unit_price: string | null;
  note: string | null;
  is_voided: boolean;
  stock_movement_id: string | null;
  stock_movements: LineStockMovement[];
}

export interface MaterialReceiptHistoryEntry {
  version: number;
  kind: 'CONFIRMED' | 'CORRECTED' | 'VOIDED';
  facts: Record<string, unknown>;
  reason: string | null;
  recorded_by_username: string | null;
  recorded_at: string;
}

export interface MaterialReceiptDetail {
  id: string;
  receipt_number: string | null;
  received_date: string | null;
  fiscal_year: number | null;
  source_party: ReceiptListEntry | null;
  source_type: ReceiptListEntry | null;
  receipt_reference: string | null;
  note: string | null;
  state: MaterialReceiptState;
  version: number;
  created_by_username: string | null;
  created_at: string;
  confirmed_by_username: string | null;
  confirmed_at: string | null;
  lines: MaterialReceiptLine[];
  history: MaterialReceiptHistoryEntry[];
  can_manage: boolean;
}

// The "วัสดุ" menu's entry (#231 Q2, Q24).
export const RECEIVE_MATERIAL_LABEL = 'รับวัสดุ';
export const RECEIPT_NUMBER_LABEL = 'เลขที่รับ';
export const RECEIVED_DATE_LABEL = 'วันที่รับ';
export const RECEIPT_REFERENCE_LABEL = 'เอกสารอ้างอิง';
export const UNIT_PRICE_LABEL = 'ราคาต่อหน่วย';
// #368: the fields a refusal names, a line's included, as the Material Receipt pages call them.
export const MATERIAL_RECEIPT_FIELD_LABELS: Record<string, string> = {
  received_date: RECEIVED_DATE_LABEL,
  source_party_id: SOURCE_PARTY_LABEL,
  source_type_id: SOURCE_TYPE_LABEL,
  receipt_reference: RECEIPT_REFERENCE_LABEL,
  note: 'หมายเหตุ',
  unit_id: UNIT_LABEL,
  quantity: 'จำนวน',
  unit_price: UNIT_PRICE_LABEL,
};
// #368: a Draft another officer removed while its form, or its confirm or ลบร่าง, was open (start decision 8031607808, SQ2).
export const MATERIAL_RECEIPT_GONE = `ไม่พบ${MATERIAL_RECEIPT_LABEL}นี้แล้ว อาจมีผู้ลบร่างไปแล้ว`;
export const CONFIRM_RECEIPT_LABEL = 'ยืนยันรับวัสดุ';
// glossary: no entry — the action that starts a Draft, made of the term รายการรับวัสดุ (Material Receipt)
export const ADD_MATERIAL_RECEIPT_LABEL = 'เพิ่มรายการรับวัสดุ';
// glossary: no entry — a form field: a line's amount, worked out from ราคาต่อหน่วย (Unit Price) and never stored
export const AMOUNT_LABEL = 'จำนวนเงิน';
// glossary: no entry — a form field: the note under the amounts, which GLOSSARY.md words under ราคาต่อหน่วย (Unit Price)
export const AMOUNT_FOR_REFERENCE_LABEL = 'ใช้เพื่ออ้างอิงเท่านั้น ระบบไม่บันทึกมูลค่าของวัสดุ';

export const MATERIAL_RECEIPT_STATE_LABELS: Record<MaterialReceiptState, string> = {
  DRAFT: 'ร่าง',
  RECEIVED: 'รับแล้ว',
  VOIDED: 'ยกเลิกแล้ว',
};

// F010-T6 (#237): a Receipt Correction (แก้ไขรายการที่บันทึกผิด), the voiding of one of its lines (ยกเลิกรายการ), which
// then stays shown as ยกเลิกแล้ว, and a line's recalculation at today's Conversion Factor (GLOSSARY.md, Receipt
// Correction).
export const RECEIPT_CORRECTION_LABEL = 'แก้ไขรายการที่บันทึกผิด';
export const VOID_LINE_LABEL = 'ยกเลิกรายการ';
export const VOIDED_LINE_LABEL = 'ยกเลิกแล้ว';
export const RECALCULATE_LABEL = 'คำนวณใหม่ด้วยอัตราแปลงปัจจุบัน';

export const MATERIAL_RECEIPT_HISTORY_KIND_LABELS: Record<MaterialReceiptHistoryEntry['kind'], string> = {
  CONFIRMED: CONFIRM_RECEIPT_LABEL,
  CORRECTED: RECEIPT_CORRECTION_LABEL,
  VOIDED: VOID_LINE_LABEL,
};

// F010-T6 (#237): a value a Receipt Correction changed, as it was and as it became; a name as it was then.
export interface ReceiptCorrectionChange {
  field: string;
  before: string | { id: string; name: string } | null;
  after: string | { id: string; name: string } | null;
}

// A line a Receipt Correction added or voided, as it was then.
export interface ReceiptCorrectionLineFacts {
  stock_material: { id: string; name: string };
  unit: { id: string; name: string };
  quantity: string;
  unit_price: string | null;
  note: string | null;
  conversion_factor: string;
  base_quantity: string;
}

// The facts of a CORRECTED history entry: each header field it changed, then each line it changed, added or voided.
// F010-T7 (#238): a VOIDED one, the void of the whole Material Receipt, holds each line it voided and no change.
export interface ReceiptCorrectionFacts {
  receipt_number: string;
  changes?: ReceiptCorrectionChange[];
  lines: (
    | { change: 'CHANGED'; line_id: string; position: number; changes: ReceiptCorrectionChange[] }
    | { change: 'ADDED' | 'VOIDED'; line_id: string; position: number; line: ReceiptCorrectionLineFacts }
  )[];
}

/** "เลขที่รับ <n>", or "-" while Draft. */
export const receiptNumberLine = (number: string | null): string => (number === null ? '-' : `${RECEIPT_NUMBER_LABEL} ${number}`);

// Every quantity and price is a decimal string of at most four places (#175 P1), so an amount has at most eight.
const AMOUNT_PLACES = 8;

/**
 * A line's amount, the quantity times the Unit Price, as a count of 10^-8, worked out exactly and never rounded; null
 * when either is missing or not a decimal (Q8).
 */
export const lineAmount = (quantity: string, unitPrice: string): bigint | null => {
  const [q, p] = [scaled(quantity), scaled(unitPrice)];
  return q === null || p === null ? null : q * p;
};

/** An amount from `lineAmount` or a sum of them, grouped by thousands, with at least two decimal places and no rounding. */
export const formatAmount = (amount: bigint): string => {
  const digits = amount.toString().padStart(AMOUNT_PLACES + 1, '0');
  const whole = digits.slice(0, -AMOUNT_PLACES).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const fraction = digits.slice(-AMOUNT_PLACES).replace(/0+$/, '').padEnd(2, '0');
  return `${whole}.${fraction}`;
};
