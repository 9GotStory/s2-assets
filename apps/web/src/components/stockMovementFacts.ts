// F010-T4 (#235): what a Stock Material's รายการเคลื่อนไหว table shows, and its labels (GLOSSARY.md, Material Stock;
// #231 Q16, Q23, P6).
import { ISSUE_MATERIAL_LABEL, ISSUE_NUMBER_LABEL } from './materialIssueFacts';
import { RECEIPT_NUMBER_LABEL, RECEIVE_MATERIAL_LABEL } from './materialReceiptFacts';
import { RETURN_MATERIAL_LABEL, RETURN_NUMBER_LABEL } from './materialReturnFacts';
import { OPENING_BALANCE_LABEL, OPENING_BALANCE_NUMBER_LABEL } from './openingBalanceFacts';
import { REPLACE_LABEL, REPLACEMENT_NUMBER_LABEL } from './replacementFacts';
import { ADJUSTMENT_NUMBER_LABEL, STOCK_ADJUSTMENT_LABEL } from './stockAdjustmentFacts';

export type StockMovementKind = 'OPENING_BALANCE' | 'MATERIAL_RECEIPT' | 'MATERIAL_ISSUE' | 'MATERIAL_RETURN' | 'REPLACEMENT' | 'STOCK_ADJUSTMENT' | 'REVERSAL';

// The record whose line made the Stock Movement, or whose Stock Movement a Reversal takes back. F012-T1 (#305): a
// Material Issue's id is null, so its row names the Issue Number with no link (#304 Web). F013-T2 (#334 R4): a Material
// Return's id likewise, given only to a holder of material-request:view; F013-T5 (#337 R10) a Replacement's too.
// F013-T8 (#340 R12): a Stock Adjustment's id is given to every reader of the table.
export interface StockMovementSource {
  kind: 'OPENING_BALANCE' | 'MATERIAL_RECEIPT' | 'MATERIAL_ISSUE' | 'MATERIAL_RETURN' | 'REPLACEMENT' | 'STOCK_ADJUSTMENT';
  id: string | null;
  number: string;
}

// A Stock Movement with the record behind it, as the table and a count's Movements to Review (F014-T5, #397) show it.
export interface SourcedStockMovement {
  id: string;
  kind: StockMovementKind;
  effective_date: string;
  source: StockMovementSource;
  original_quantity: string;
  original_unit: { unit_id: string; name: string };
  // The Conversion Snapshot.
  base_unit: { unit_id: string; name: string };
  conversion_factor: string;
  // Signed, in the Base Unit.
  base_quantity: string;
  recorded_by_username: string | null;
  recorded_at: string;
}

export interface StockLedgerRow extends SourcedStockMovement {
  // The stock right after it, in the Base Unit.
  balance: string;
  // F013-T9 (#342 SQ1): the last row of a date whose Running Balance ends below nothing (คงเหลือติดลบย้อนหลัง).
  negative_running_balance: boolean;
}

export interface StockLedger {
  items: StockLedgerRow[];
  limit: number;
  offset: number;
  total_count: number;
  has_more: boolean;
  // Newest first.
  fiscal_years: number[];
}

export const EFFECTIVE_DATE_LABEL = 'วันที่มีผล';
export const RECORDED_AT_LABEL = 'วันที่บันทึก';
// The Running Balance, the stock right after a row; คงเหลือ alone is the Current Stock (#235 review decision 1).
export const RUNNING_BALANCE_LABEL = 'คงเหลือหลังรายการ';
export const REVERSAL_LABEL = 'กลับรายการ';

export const STOCK_MOVEMENT_KIND_LABELS: Record<StockMovementKind, string> = {
  OPENING_BALANCE: OPENING_BALANCE_LABEL,
  MATERIAL_RECEIPT: RECEIVE_MATERIAL_LABEL,
  MATERIAL_ISSUE: ISSUE_MATERIAL_LABEL,
  MATERIAL_RETURN: RETURN_MATERIAL_LABEL,
  REPLACEMENT: REPLACE_LABEL,
  STOCK_ADJUSTMENT: STOCK_ADJUSTMENT_LABEL,
  REVERSAL: REVERSAL_LABEL,
};

// The page and the number label of each source record.
export const STOCK_MOVEMENT_SOURCES: Record<StockMovementSource['kind'], { path: string; numberLabel: string }> = {
  OPENING_BALANCE: { path: '/opening-balances', numberLabel: OPENING_BALANCE_NUMBER_LABEL },
  MATERIAL_RECEIPT: { path: '/material-receipts', numberLabel: RECEIPT_NUMBER_LABEL },
  // The Material Issue page of `GET /material-issues/:id` (#304 Q5); linked only when the id is given.
  MATERIAL_ISSUE: { path: '/material-issues', numberLabel: ISSUE_NUMBER_LABEL },
  // The Material Return page of `GET /material-returns/:id` (#334 R8); linked only when the id is given.
  MATERIAL_RETURN: { path: '/material-returns', numberLabel: RETURN_NUMBER_LABEL },
  // The Replacement page of `GET /replacements/:id` (#337 R10); linked only when the id is given.
  REPLACEMENT: { path: '/replacements', numberLabel: REPLACEMENT_NUMBER_LABEL },
  // The Stock Adjustment page of `GET /stock-adjustments/:id` (#340 R11).
  STOCK_ADJUSTMENT: { path: '/stock-adjustments', numberLabel: ADJUSTMENT_NUMBER_LABEL },
};
