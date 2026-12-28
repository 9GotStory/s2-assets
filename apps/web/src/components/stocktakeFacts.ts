// What the API answers about Stocktake Rounds and their Stocktake Items (F014-T1, #393), and their labels from
// GLOSSARY.md (#392).

import { NO_MATERIAL_CATEGORY_LABEL, NO_STOCK_MOVEMENT_LABEL, type NamedListEntry } from './materialFacts';
import type { RefusalNames } from './refusalText';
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

export interface StocktakeRoundSummary extends OpenStocktakeRound {
  state: StocktakeRoundState;
  item_count: number;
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
  recorded_by: string;
  recorded_by_username: string;
  recorded_at: string;
}

// A Material Category under the name it had when it joined the Round, or null for ไม่มีหมวด (#393 SQ1).
export type RoundMaterialCategory = NamedListEntry | null;

export interface StocktakeRound extends StocktakeRoundSummary {
  notes: string | null;
  version: number;
  // None for the whole catalog.
  chosen_material_categories: RoundMaterialCategory[];
  item_material_categories: RoundMaterialCategory[];
  history: StocktakeRoundEvent[];
}

export interface StocktakeItem {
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
export const SNAPSHOT_QUANTITY_LABEL = 'ยอดตามระบบเมื่อเปิดรอบ';
export const NOT_COUNTED_LABEL = 'ยังไม่ได้นับ';

// The value that stands for ไม่มีหมวด where the API takes the id of a Material Category.
export const NO_MATERIAL_CATEGORY = 'none';

/** A Round's Material Category by name, or "ไม่มีหมวด". */
export const roundCategoryName = (category: RoundMaterialCategory): string => category?.name ?? NO_MATERIAL_CATEGORY_LABEL;

/** ยอดตามระบบเมื่อเปิดรอบ in the Base Unit, saying so when the 0 is that of a Stock Material with no Stock Movement. */
export const snapshotQuantityLine = ({ snapshot_quantity: quantity, base_unit: unit, has_stock_movement: hasStockMovement }: StocktakeItem): string =>
  `${quantity} ${unit.name}${hasStockMovement ? '' : ` (${NO_STOCK_MOVEMENT_LABEL})`}`;

// The fields of an opening, as a refusal names them (#393).
export const STOCKTAKE_ROUND_REFUSAL_NAMES: RefusalNames = {
  fields: { name: 'ชื่อรอบ', fiscal_year: FISCAL_YEAR_LABEL, notes: 'หมายเหตุ' },
  line: () => '',
  record: STOCKTAKE_ROUND_LABEL,
};
