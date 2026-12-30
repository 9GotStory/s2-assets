// What the API answers about Stocktake Rounds, their Stocktake Items (F014-T1, #393), their counts (F014-T2, #394), the
// Count Corrections of those (F014-T3, #395), their Late Additions and Count Sheet (F014-T4, #396), the Movements to Review
// of a count (F014-T5, #397), the Stock Adjustments that cite one (F014-T6, #398) and the figures each close keeps (F014-T7,
// #399), and their labels from GLOSSARY.md (#392).

import { BRAND_LABEL, MODEL_LABEL, NO_MATERIAL_CATEGORY_LABEL, NO_STOCK_MOVEMENT_LABEL, SPECIFICATION_LABEL, STOCK_MATERIAL_LABEL, UNIT_LABEL, type NamedListEntry, type StockMaterialUnit } from './materialFacts';
import type { RefusalNames } from './refusalText';
import { adjustedQuantityLine, type CitedCountState } from './stockAdjustmentFacts';
import type { SourcedStockMovement } from './stockMovementFacts';
import { FISCAL_YEAR_LABEL } from './verificationFacts';

export type StocktakeRoundState = 'OPEN' | 'CLOSED' | 'VOIDED';
export type StocktakeRoundEventKind = 'OPENED' | 'EDITED' | 'CLOSED' | 'REOPENED' | 'VOIDED';

// The open Round as a refusal names it.
export interface OpenStocktakeRound {
  id: string;
  name: string;
  fiscal_year: number;
  start_date: string;
}

// How far a Round's count has come, now or at the moment of a close.
export interface StocktakeRoundFigures {
  item_count: number;
  counted_count: number;
  not_counted_count: number;
  // The counted ones whose current count is ขาด or เกิน.
  difference_count: number;
  // The Items whose current count has a Movement to Review.
  movement_to_review_count: number;
  // The Items whose current count is ยังไม่ได้ปรับยอด.
  awaiting_adjustment_count: number;
}

export interface StocktakeRoundSummary extends OpenStocktakeRound, StocktakeRoundFigures {
  state: StocktakeRoundState;
}

export interface StocktakeRoundList {
  items: StocktakeRoundSummary[];
  limit: number;
  offset: number;
  total_count: number;
  has_more: boolean;
  can_open: boolean;
  // Today's Fiscal Year, which the label of a Round to open starts as.
  current_fiscal_year: number;
}

export interface StocktakeRoundEvent {
  id: string;
  kind: StocktakeRoundEventKind;
  // Why the Round was voided or reopened, each field an edit changed, and the figures a close kept, null for any other.
  reason: string | null;
  changes: { field: 'name' | 'fiscal_year' | 'notes'; before: string | number | null; after: string | number | null }[];
  figures: StocktakeRoundFigures | null;
  recorded_by: string;
  recorded_by_username: string;
  recorded_at: string;
}

// A Material Category, or null for ไม่มีหมวด, under a name the Round keeps: that of the opening in its scope (#393 SQ1),
// that of the Item that joined last in the filter (#396 SQ2).
export type RoundMaterialCategory = NamedListEntry | null;

export interface StocktakeRound extends StocktakeRoundSummary {
  notes: string | null;
  version: number;
  // None for the whole catalog.
  chosen_material_categories: RoundMaterialCategory[];
  item_material_categories: RoundMaterialCategory[];
  history: StocktakeRoundEvent[];
  can_manage: boolean;
  can_correct: boolean;
  // Whether the reader may record a Stock Adjustment from its counts.
  can_adjust: boolean;
}

// Who added an Item to the open Round, when and why.
export interface LateAddition {
  recorded_by_username: string;
  recorded_at: string;
  reason: string;
}

// A count as it is kept, its Units under their names now.
export interface StocktakeCount {
  id: string;
  revision_number: number;
  quantity: string;
  unit: { unit_id: string; name: string };
  base_quantity: string;
  base_unit: { unit_id: string; name: string };
  expected_quantity: string;
  // Below nothing for ขาด.
  count_difference: string;
  counted_at: string;
  note: string | null;
  recorded_by_username: string;
  recorded_at: string;
}

// One count as an Item's history lists it, with its Count Correction when it is voided.
export interface ListedStocktakeCount extends StocktakeCount {
  correction: { reason: string; recorded_by_username: string; recorded_at: string } | null;
}

// The Movements to Review of a current count, in the order of the business timeline, and their signed sum in the Base Unit.
export interface MovementsToReview {
  items: (SourcedStockMovement & { timing: 'SAME_DAY' | 'BACKDATED' })[];
  base_quantity: string;
}

// What the Items list and an Item's own page both give.
interface StocktakeItemFacts {
  id: string;
  stock_material_id: string;
  name: string;
  brand_name: string | null;
  model: string | null;
  specification: string | null;
  material_category: RoundMaterialCategory;
  base_unit: { unit_id: string; name: string };
  is_active: boolean;
  snapshot_quantity: string;
  has_stock_movement: boolean;
  // Null while ยังไม่ได้นับ.
  current_count: StocktakeCount | null;
  // Null for one of the opening.
  late_addition: LateAddition | null;
  // Null while ยังไม่ได้นับ and for a count that is ตรง.
  adjustment_state: 'ADJUSTED' | 'AWAITING' | null;
  // The Stock Adjustment that makes it ปรับยอดแล้ว, with what it adjusted, signed, in the Base Unit.
  stock_adjustment: AdjustedCount | null;
}

interface AdjustedCount {
  stock_adjustment_id: string;
  adjustment_number: string;
  base_quantity: string;
  base_unit: { unit_id: string; name: string };
}

// A Stock Adjustment that cites a count of an Item, in effect or voided, as the Item's page lists it.
export interface CitingStockAdjustment extends AdjustedCount {
  adjustment_date: string;
  is_voided: boolean;
  count_state: CitedCountState;
}

// The chosen Items as the Stock Adjustment form reads them when it opens (#398 R13).
export interface CountsToAdjust {
  stocktake_round: { id: string; name: string };
  items: {
    stocktake_item_id: string;
    count_revision_id: string;
    // In the Base Unit, below nothing for ขาด.
    count_difference: string;
    // The day it was counted, in Asia/Bangkok.
    counted_on: string;
    stock_material: { id: string; name: string; is_active: boolean };
    current_stock: string | null;
    // The active ones, the Base Unit first.
    units: { unit_id: string; name: string }[];
    has_movement_to_review: boolean;
  }[];
  // Those no longer ยังไม่ได้ปรับยอด.
  left_out: { stocktake_item_id: string; name: string }[];
}

// An Item in the list.
export interface StocktakeItem extends StocktakeItemFacts {
  has_movement_to_review: boolean;
}

// An Item as the Count Sheet prints it: no quantity the system knows (#392 Q19).
export type CountSheetItem = Pick<StocktakeItem, 'id' | 'name' | 'brand_name' | 'model' | 'specification' | 'base_unit'>;

// An Item's own page.
export interface StocktakeItemDetail extends StocktakeItemFacts {
  round: { id: string; name: string; state: StocktakeRoundState };
  joined_at: string;
  // The active Units of its Stock Material now, the Base Unit first.
  units: StockMaterialUnit[];
  // Newest first, the current one and the voided ones among them.
  count_revisions: ListedStocktakeCount[];
  movements_to_review: MovementsToReview;
  // The last recorded first.
  stock_adjustments: CitingStockAdjustment[];
  can_record: boolean;
  can_correct: boolean;
}

export interface StocktakeItemPage {
  items: StocktakeItem[];
  limit: number;
  offset: number;
  total_count: number;
  has_more: boolean;
}

export const STOCKTAKE_ROUND_LABEL = 'รอบตรวจนับวัสดุ';
export const OPEN_STOCKTAKE_ROUND_LABEL = 'เปิดรอบตรวจนับ';
export const STOCKTAKE_ITEM_LABEL = 'รายการตรวจนับ';
export const STOCKTAKE_START_DATE_LABEL = 'วันที่เริ่มตรวจนับ';
export const WHOLE_CATALOG_LABEL = 'วัสดุทุกหมวด';
export const SNAPSHOT_QUANTITY_LABEL = 'ยอดตามระบบเมื่อเข้ารอบ';
export const NOT_COUNTED_LABEL = 'ยังไม่ได้นับ';
export const COUNTED_LABEL = 'นับแล้ว';
export const WITH_DIFFERENCE_LABEL = 'มีผลต่าง';
export const CURRENT_COUNT_LABEL = 'ผลการนับ';
export const PHYSICAL_QUANTITY_LABEL = 'จำนวนที่นับได้';
export const COUNTED_AT_LABEL = 'วันเวลาที่นับ';
export const EXPECTED_QUANTITY_LABEL = 'ยอดตามระบบ ณ เวลานับ';
export const COUNT_DIFFERENCE_LABEL = 'ผลต่าง';
export const RECOUNT_LABEL = 'นับซ้ำ';
export const COUNT_CORRECTION_LABEL = 'แก้ไขรายการที่บันทึกผิด';
export const COUNT_REVISIONS_LABEL = 'ประวัติการนับ';
export const COUNT_SHEET_LABEL = 'ใบตรวจนับ';
export const MOVEMENT_TO_REVIEW_LABEL = 'รายการเคลื่อนไหวที่ต้องตรวจสอบ';
export const WITH_MOVEMENT_TO_REVIEW_LABEL = 'มีรายการเคลื่อนไหวที่ต้องตรวจสอบ';
export const AWAITING_ADJUSTMENT_LABEL = 'ยังไม่ได้ปรับยอด';
export const ADJUSTED_LABEL = 'ปรับยอดแล้ว';
export const MOVEMENT_TIMING_LABELS = { SAME_DAY: 'วันเดียวกับที่นับ', BACKDATED: 'ย้อนหลัง' } as const;

// What the Items of a Round are filtered by, as the API takes it. มีผลต่าง is ขาด and เกิน (F014-T7, #399 SQ1).
export const COUNT_RESULT_LABELS = { not_counted: NOT_COUNTED_LABEL, counted: COUNTED_LABEL, difference: WITH_DIFFERENCE_LABEL, match: 'ตรง', short: 'ขาด', over: 'เกิน' } as const;
export const ADJUSTMENT_FILTER_LABELS = { awaiting: AWAITING_ADJUSTMENT_LABEL, adjusted: ADJUSTED_LABEL } as const;

// The filters of a Round's Items, by the names its page's URL, an Item's page and the API give them (#394 R11).
// `late_addition` is 'true' for the Late Additions alone (#396 SQ3), and `movement_to_review` for the Items with a Movement to
// Review alone (F014-T5, #397 R7); `adjustment` is one of ADJUSTMENT_FILTER_LABELS (F014-T6, #398 R6).
const ITEM_FILTERS = ['search', 'material_category_id', 'count_result', 'adjustment', 'late_addition', 'movement_to_review'] as const;
export type ItemFilter = (typeof ITEM_FILTERS)[number];

// The figures of a Round that a close is confirmed on, each with the filter that gives as many Items (F014-T7, #399 SQ1).
export const ROUND_FIGURES: { figure: Exclude<keyof StocktakeRoundFigures, 'item_count'>; label: string; filter: Partial<Record<ItemFilter, string>> }[] = [
  { figure: 'counted_count', label: COUNTED_LABEL, filter: { count_result: 'counted' } },
  { figure: 'not_counted_count', label: NOT_COUNTED_LABEL, filter: { count_result: 'not_counted' } },
  { figure: 'difference_count', label: WITH_DIFFERENCE_LABEL, filter: { count_result: 'difference' } },
  { figure: 'awaiting_adjustment_count', label: AWAITING_ADJUSTMENT_LABEL, filter: { adjustment: 'awaiting' } },
  { figure: 'movement_to_review_count', label: WITH_MOVEMENT_TO_REVIEW_LABEL, filter: { movement_to_review: 'true' } },
];

/** The query of the filters to which `valueOf` gives a value. */
export const itemFilterQuery = (valueOf: (name: ItemFilter) => string | null): URLSearchParams => {
  const query = new URLSearchParams();
  for (const name of ITEM_FILTERS) {
    const value = valueOf(name)?.trim();
    if (value) {
      query.set(name, value);
    }
  }
  return query;
};

/** A Count Difference in the Base Unit named `unitName`: "ตรง", "ขาด 2 รีม" or "เกิน 1 รีม". */
export const countDifferenceLine = (difference: string, unitName: string): string => {
  if (difference === '0') {
    return COUNT_RESULT_LABELS.match;
  }
  return difference.startsWith('-') ? `${COUNT_RESULT_LABELS.short} ${difference.slice(1)} ${unitName}` : `${COUNT_RESULT_LABELS.over} ${difference} ${unitName}`;
};

/** Whether an Item's count is adjusted: "ยังไม่ได้ปรับยอด", "ปรับยอดแล้ว ลด 3 รีม", or null for one with nothing to adjust. */
export const adjustmentStateLine = ({ adjustment_state: state, stock_adjustment: adjustment }: Pick<StocktakeItemFacts, 'adjustment_state' | 'stock_adjustment'>): string | null =>
  adjustment ? `${ADJUSTED_LABEL} ${adjustedQuantityLine(adjustment)}` : state && AWAITING_ADJUSTMENT_LABEL;

/** A Physical Quantity in the Unit it was counted in, and in the Base Unit when that is another. */
export const physicalQuantityLine = ({ quantity, unit, base_quantity: baseQuantity, base_unit: baseUnit }: StocktakeCount): string =>
  `${quantity} ${unit.name}${unit.unit_id === baseUnit.unit_id ? '' : ` (${baseQuantity} ${baseUnit.name})`}`;

/** A Counted At as entered, 'YYYY-MM-DDTHH:mm' in Asia/Bangkok, as a moment, or null when it is no time, as one half typed. */
export const enteredMoment = (countedAt: string): string | null => {
  const moment = `${countedAt}:00+07:00`;
  return Number.isNaN(Date.parse(moment)) ? null : moment;
};

/** The Brand, Model and Specification an Item joined with, or '' with none. */
export const itemIdentityLine = ({ brand_name: brand, model, specification }: Pick<StocktakeItem, 'brand_name' | 'model' | 'specification'>): string =>
  [brand && `${BRAND_LABEL} ${brand}`, model && `${MODEL_LABEL} ${model}`, specification && `${SPECIFICATION_LABEL} ${specification}`].filter(Boolean).join(' · ');

// The value that stands for ไม่มีหมวด where the API takes the id of a Material Category.
export const NO_MATERIAL_CATEGORY = 'none';

/** A Round's Material Category by name, or "ไม่มีหมวด". */
export const roundCategoryName = (category: RoundMaterialCategory): string => category?.name ?? NO_MATERIAL_CATEGORY_LABEL;

/** ยอดตามระบบเมื่อเข้ารอบ in the Base Unit, saying so when the 0 is that of a Stock Material with no Stock Movement. */
export const snapshotQuantityLine = ({ snapshot_quantity: quantity, base_unit: unit, has_stock_movement: hasStockMovement }: StocktakeItemFacts): string =>
  `${quantity} ${unit.name}${hasStockMovement ? '' : ` (${NO_STOCK_MOVEMENT_LABEL})`}`;

// The fields of an opening and of an edit, as a refusal and the Round's history name them (#393, #396).
export const STOCKTAKE_ROUND_REFUSAL_NAMES: RefusalNames = {
  fields: { name: 'ชื่อรอบ', fiscal_year: FISCAL_YEAR_LABEL, notes: 'หมายเหตุ' },
  line: () => '',
  record: STOCKTAKE_ROUND_LABEL,
};

/** What an opening or an edit of a Round lacks, before it is sent, or null; the server decides again. */
export const roundFactsError = ({ name, fiscalYear }: { name: string; fiscalYear: string }): string | null => {
  if (name.trim() === '') {
    return 'กรุณากรอกชื่อรอบ';
  }
  return /^[1-9]\d{3}$/.test(fiscalYear.trim()) ? null : `กรุณากรอก${FISCAL_YEAR_LABEL}เป็นปี พ.ศ. 4 หลัก`;
};

// The fields of a void of a Round, of its Reopen (#399) and of a Late Addition, as their forms and a refusal name them (#396).
// glossary: no entry — a form field
export const ROUND_VOID_REASON_LABEL = 'เหตุผลที่ยกเลิกรอบ';
// glossary: no entry — a form field
export const ROUND_REOPEN_REASON_LABEL = 'เหตุผลที่เปิดรอบอีกครั้ง';
// glossary: no entry — a form field
export const LATE_ADDITION_REASON_LABEL = 'เหตุผลที่เพิ่มเข้ารอบ';
export const LATE_ADDITION_REFUSAL_NAMES: RefusalNames = {
  fields: { reason: LATE_ADDITION_REASON_LABEL, stock_material_id: STOCK_MATERIAL_LABEL },
  line: () => '',
  record: STOCKTAKE_ITEM_LABEL,
};

// The fields of a count, as a refusal names them (#394).
export const STOCKTAKE_COUNT_REFUSAL_NAMES: RefusalNames = {
  fields: { quantity: PHYSICAL_QUANTITY_LABEL, unit_id: UNIT_LABEL, counted_at: COUNTED_AT_LABEL, note: 'หมายเหตุ' },
  line: () => '',
  record: CURRENT_COUNT_LABEL,
};

// The field of a Count Correction, as its form and a refusal name it (#395).
// glossary: no entry — a form field
export const COUNT_CORRECTION_REASON_LABEL = 'เหตุผลที่ยกเลิก';
export const COUNT_CORRECTION_REFUSAL_NAMES: RefusalNames = {
  fields: { reason: COUNT_CORRECTION_REASON_LABEL },
  line: () => '',
  record: CURRENT_COUNT_LABEL,
};
