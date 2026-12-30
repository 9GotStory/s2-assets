import pg from 'pg';
import { containsPattern } from './asset-lookups.ts';
import type { NamedListEntry } from './catalog-list-entries.ts';
import { bangkokDate } from './assignment.service.ts';
import { fiscalYearOf, movementsToReviewOf } from './current-stock.ts';
import { adjustmentLinesCiting, type CitingAdjustmentLine } from './stock-adjustment-read.service.ts';
import { stockFiguresOfStockMaterials, stockMaterialSummariesOf, stockMaterialUnitsOf, type StockMaterialUnit } from './stock-material-read.service.ts';
import {
  ADJUSTMENT_FILTERS,
  citedCountsOf,
  countAdjustmentsOf,
  IS_AWAITING_ADJUSTMENT,
  type AdjustmentFilter,
  type CitedCountState,
  type CountAdjustment,
} from './stocktake-citation.ts';
import { countRevisionsOf, currentCount, currentCountsOf, enteredCountedAt, stockAtCount, type ListedStocktakeCount, type StocktakeCount } from './stocktake-count-read.ts';
import type { SourceGrants } from './stock-movements.ts';
import { movementsToReviewOfCount, type MovementsToReview } from './stocktake-movements-to-review.ts';

// ไม่มีหมวด, where a Round is opened or its Items are filtered by Material Category id (#392 Q3, Q18).
export const NO_MATERIAL_CATEGORY = 'none';

export type StocktakeRoundState = 'OPEN' | 'CLOSED' | 'VOIDED';

// The open Round as a refusal names it (#392 Q2).
export interface OpenStocktakeRound {
  id: string;
  name: string;
  fiscal_year: number;
  start_date: string;
}

// How far a Round's count has come (F014-T2, #394): its Items, those with a current count, those Not Counted, and those
// whose current count has a Count Difference.
export interface StocktakeRoundFigures {
  item_count: number;
  counted_count: number;
  not_counted_count: number;
  difference_count: number;
  // F014-T5 (#397 SQ1): those whose current count has a Movement to Review, however many.
  movement_to_review_count: number;
  // F014-T6 (#398 R7): those whose current count is Awaiting Adjustment (ยังไม่ได้ปรับยอด).
  awaiting_adjustment_count: number;
}

// One row of the "รอบตรวจนับวัสดุ" list.
export interface StocktakeRoundRow extends OpenStocktakeRound, StocktakeRoundFigures {
  state: StocktakeRoundState;
}

// What the Items may be filtered by of their current count (#392 story 64): ยังไม่ได้นับ, นับแล้ว, มีผลต่าง, ตรง, ขาด and
// เกิน, each as SQL over the current count joined as `cc`.
const COUNT_RESULTS = {
  not_counted: 'cc.id IS NULL',
  // F014-T7 (#399 SQ1): what the figures of a Round count, whatever the count said and with a Count Difference either way.
  counted: 'cc.id IS NOT NULL',
  difference: 'cc.count_difference <> 0',
  match: 'cc.count_difference = 0',
  short: 'cc.count_difference < 0',
  over: 'cc.count_difference > 0',
} as const;
export type CountResult = keyof typeof COUNT_RESULTS;
export const COUNT_RESULT_NAMES = Object.keys(COUNT_RESULTS) as [CountResult, ...CountResult[]];

export interface StocktakeRoundList {
  items: StocktakeRoundRow[];
  limit: number;
  offset: number;
  total_count: number;
  has_more: boolean;
  // Today's Fiscal Year (ปีงบประมาณ) in Asia/Bangkok, which the label of a Round to open starts as (#392 Q2).
  current_fiscal_year: number;
}

// One entry of a Round's history.
export interface StocktakeRoundEvent {
  id: string;
  kind: 'OPENED' | 'EDITED' | 'CLOSED' | 'REOPENED' | 'VOIDED';
  // F014-T4 (#396 R7): why the Round was voided or reopened (F014-T7, #399), null for a kind that takes no reason, and each
  // field an edit changed.
  reason: string | null;
  changes: { field: 'name' | 'fiscal_year' | 'notes'; before: string | number | null; after: string | number | null }[];
  // F014-T7 (#399 R8): the Round's figures as a close kept them, null for every other kind.
  figures: StocktakeRoundFigures | null;
  recorded_by: string;
  recorded_by_username: string;
  recorded_at: string;
}

export interface StocktakeRoundPage extends StocktakeRoundRow {
  notes: string | null;
  version: number;
  // The Material Categories it was opened with, under their names then, null being ไม่มีหมวด; none for the whole catalog
  // (#392 Q3, #393 SQ1).
  chosen_material_categories: (NamedListEntry | null)[];
  // Those its Items hold, which a reader may filter them by.
  item_material_categories: (NamedListEntry | null)[];
  // Oldest first.
  history: StocktakeRoundEvent[];
}

// A Stocktake Item with the identity and the Snapshot Quantity it joined with (MST-02, MST-18).
export interface StocktakeItemRow {
  id: string;
  stock_material_id: string;
  name: string;
  brand_name: string | null;
  model: string | null;
  specification: string | null;
  material_category: NamedListEntry | null;
  base_unit: { unit_id: string; name: string };
  is_active: boolean;
  // In the Base Unit, a decimal string without trailing zeros; '0' for one with no Stock Movement (ยังไม่มีรายการเคลื่อนไหว).
  snapshot_quantity: string;
  has_stock_movement: boolean;
  // F014-T2 (#394): its current count, or null while Not Counted (ยังไม่ได้นับ).
  current_count: StocktakeCount | null;
  // F014-T4 (#396 R6): who added it to the open Round, when and why (เพิ่มเข้ารอบภายหลัง), or null for one of the opening.
  late_addition: { recorded_by: string; recorded_by_username: string; recorded_at: string; reason: string } | null;
}

// An Item as the Round's page lists it.
export interface ListedStocktakeItem extends StocktakeItemRow, CountAdjustment {
  // F014-T5 (#397 R6): whether its current count has a Movement to Review (รายการเคลื่อนไหวที่ต้องตรวจสอบ).
  has_movement_to_review: boolean;
}

// F014-T2 (#394): an Item's own page.
export interface StocktakeItemDetail extends StocktakeItemRow, CountAdjustment {
  round: { id: string; name: string; state: StocktakeRoundState };
  // No count of it is earlier (#392 Q5).
  joined_at: string;
  // The active Units of its Stock Material as they are now, the Base Unit first (#392 Q7).
  units: StockMaterialUnit[];
  // F014-T3 (#395 R6): every count of it, newest first, voided ones included.
  count_revisions: ListedStocktakeCount[];
  // F014-T5 (#397): the Movements to Review of its current count.
  movements_to_review: MovementsToReview;
  // F014-T6 (#398 R9): the Adjustment Lines that cite a count of it, voided ones included, the last recorded first, each
  // with whether that count was replaced or voided since (#392 Q11).
  stock_adjustments: (Omit<CitingAdjustmentLine, 'count_revision_id'> & { count_state: CitedCountState })[];
}

export interface StocktakeItemPage {
  items: ListedStocktakeItem[];
  limit: number;
  offset: number;
  total_count: number;
  has_more: boolean;
}

// F014-T4 (#396 R8): an Item as the Count Sheet (ใบตรวจนับ) prints it, without its Snapshot, Expected or counted quantity, so
// that whoever counts has no number to go by (#392 Q19).
export type CountSheetItem = Pick<StocktakeItemRow, 'id' | 'name' | 'brand_name' | 'model' | 'specification' | 'base_unit'>;

// F014-T6 (#398 R13): the chosen Items as the Stock Adjustment form reads them when it opens.
export interface CountsToAdjust {
  stocktake_round: { id: string; name: string };
  items: {
    stocktake_item_id: string;
    // The current count, its Count Difference in the Base Unit, and the day of its Counted At in Asia/Bangkok.
    count_revision_id: string;
    count_difference: string;
    counted_on: string;
    // As it is now, with its Current Stock, null with no Stock Movement, and its active Units, the Base Unit first.
    stock_material: { id: string; name: string; is_active: boolean };
    current_stock: string | null;
    units: { unit_id: string; name: string }[];
    // Whether the count has a Movement to Review, as the list marks its Item (#414).
    has_movement_to_review: boolean;
  }[];
  // Those no longer Awaiting Adjustment, under the names they joined with.
  left_out: { stocktake_item_id: string; name: string }[];
}

export interface StocktakeItemFilters {
  // Text found in the name, Brand or Model an Item joined with (#392 Q18).
  search?: string;
  // The id of a Material Category, or 'none' for ไม่มีหมวด.
  material_category_id?: string;
  count_result?: CountResult;
  // F014-T4 (#396 SQ3): the Late Additions alone.
  late_addition?: true;
  // F014-T5 (#397 R7): those with a Movement to Review alone.
  movement_to_review?: true;
  // F014-T6 (#398 R6): those ยังไม่ได้ปรับยอด, or those ปรับยอดแล้ว.
  adjustment?: AdjustmentFilter;
}

// SQL holding for an Item joined as `item` whose current count, joined as `cc`, has a Movement to Review (F014-T5, #397);
// not for one Not Counted, whose `cc` is null.
const hasMovementToReview = (item: string): string => `EXISTS ${movementsToReviewOf(`${item}.stock_material_id`, 'cc')}`;

// The facts of the Round `r` that the list and its page share.
const ROUND_COLUMNS = `r.id, r.name, r.fiscal_year, to_char(r.start_date, 'YYYY-MM-DD') AS start_date, r.state`;

// A LATERAL subquery for `CROSS JOIN LATERAL`: the figures of the Round whose id is the SQL expression `roundId`.
const roundFigures = (roundId: string): string =>
  `(SELECT count(*)::int AS item_count, count(cc.id)::int AS counted_count, (count(*) - count(cc.id))::int AS not_counted_count,
           (count(*) FILTER (WHERE cc.count_difference <> 0))::int AS difference_count,
           (count(*) FILTER (WHERE ${hasMovementToReview('i')}))::int AS movement_to_review_count,
           (count(*) FILTER (WHERE ${IS_AWAITING_ADJUSTMENT}))::int AS awaiting_adjustment_count
    FROM stocktake_items i
    LEFT JOIN LATERAL ${currentCount('i.id')} cc ON true
    WHERE i.stocktake_round_id = ${roundId})`;

/** F014-T4 (#396): the figures of the Round `roundId` as they are now, as a write reads them behind its lock. */
export async function stocktakeRoundFiguresOf(client: pg.PoolClient, roundId: string): Promise<StocktakeRoundFigures> {
  return (await client.query(`SELECT fg.* FROM ${roundFigures('$1')} fg`, [roundId])).rows[0];
}

// The order of a Round's Items joined as `item`: by Material Category then name, ไม่มีหมวด last (#392 Q18).
const itemOrder = (item: string): string => `lower(${item}.material_category_name) NULLS LAST, lower(${item}.name), ${item}.id`;

// SQL holding for an Item joined as `i`, its current count as `cc`, that passes `filters`; it adds their values to `params`.
const passes = (
  { search, material_category_id: categoryId, count_result: countResult, late_addition: lateAddition, movement_to_review: movementToReview, adjustment }: StocktakeItemFilters,
  params: unknown[]
): string => {
  const conditions = ['true'];
  if (search !== undefined) {
    params.push(containsPattern(search));
    conditions.push(`(${['name', 'brand_name', 'model'].map((column) => `i.${column} ILIKE $${params.length} ESCAPE '\\'`).join(' OR ')})`);
  }
  if (categoryId === NO_MATERIAL_CATEGORY) {
    conditions.push('i.material_category_id IS NULL');
  } else if (categoryId !== undefined) {
    params.push(categoryId);
    conditions.push(`i.material_category_id = $${params.length}`);
  }
  if (countResult !== undefined) {
    conditions.push(COUNT_RESULTS[countResult]);
  }
  if (lateAddition) {
    conditions.push(`i.joined_as = 'LATE_ADDITION'`);
  }
  if (movementToReview) {
    conditions.push(hasMovementToReview('i'));
  }
  if (adjustment !== undefined) {
    conditions.push(ADJUSTMENT_FILTERS[adjustment]);
  }
  return conditions.join(' AND ');
};

// The Material Categories a Round was opened with, by name, ไม่มีหมวด last as null.
const CHOSEN_CATEGORIES = `SELECT material_category_id AS id, material_category_name AS name
   FROM stocktake_round_categories WHERE stocktake_round_id = $1
   ORDER BY lower(material_category_name) NULLS LAST, id`;

// Those its Items joined under, in the same order, each once: a rename between two Items leaves it the name of the one that
// joined last (F014-T4, #396 SQ2).
const HELD_CATEGORIES = `SELECT held.id, held.name
   FROM (SELECT DISTINCT ON (material_category_id) material_category_id AS id, material_category_name AS name
         FROM stocktake_items WHERE stocktake_round_id = $1
         ORDER BY material_category_id, joined_at DESC) held
   ORDER BY lower(held.name) NULLS LAST, held.id`;

const categoryOf = ({ id, name }: { id: string | null; name: string | null }): NamedListEntry | null => (id === null ? null : { id, name: name! });

// An Item as its row of stocktake_items, with `snapshot`, its Snapshot Quantity as text, `added_by_username`, who recorded
// it, and its current count give it.
const itemOf = (row: any, count: StocktakeCount | undefined): StocktakeItemRow => ({
  id: row.id,
  stock_material_id: row.stock_material_id,
  name: row.name,
  brand_name: row.brand_name,
  model: row.model,
  specification: row.specification,
  material_category: categoryOf({ id: row.material_category_id, name: row.material_category_name }),
  base_unit: { unit_id: row.base_unit_id, name: row.base_unit_name },
  is_active: row.is_active,
  snapshot_quantity: row.snapshot,
  has_stock_movement: row.has_stock_movement,
  current_count: count ?? null,
  late_addition:
    row.joined_as === 'LATE_ADDITION'
      ? { recorded_by: row.recorded_by, recorded_by_username: row.added_by_username, recorded_at: row.joined_at.toISOString(), reason: row.reason }
      : null,
});

/** The open Stocktake Round, or null when none is. */
export async function openStocktakeRoundOf(client: pg.PoolClient): Promise<OpenStocktakeRound | null> {
  const res = await client.query(`SELECT id, name, fiscal_year, to_char(start_date, 'YYYY-MM-DD') AS start_date FROM stocktake_rounds WHERE state = 'OPEN'`);
  return res.rows[0] ?? null;
}

/** F014-T1 (#393): the "รอบตรวจนับวัสดุ" list, a Stocktake Round's page and its Items, for a holder of material:view (#392 Q15). */
export class StocktakeReadService {
  private readonly db: pg.Pool | any;
  private readonly clock: () => Date;

  constructor(options: { db: pg.Pool | any; clock?: () => Date }) {
    this.db = options.db;
    this.clock = options.clock ?? (() => new Date());
  }

  /** A page of every Round, the last recorded first (#392 Q18). */
  async list({ limit, offset }: { limit: number; offset: number }): Promise<StocktakeRoundList> {
    // The count joins the page, so a page past the end still says how many there are.
    const res = await this.db.query(
      `WITH counted AS (SELECT count(*)::int AS total_count, ${fiscalYearOf('$3::date')} AS current_fiscal_year FROM stocktake_rounds),
            paged AS (
              SELECT ${ROUND_COLUMNS}, r.recorded_at
              FROM stocktake_rounds r
              ORDER BY r.recorded_at DESC, r.id DESC
              LIMIT $1 OFFSET $2
            )
       SELECT p.*, fg.*, c.total_count, c.current_fiscal_year
       FROM counted c
       LEFT JOIN paged p ON true
       CROSS JOIN LATERAL ${roundFigures('p.id')} fg
       ORDER BY p.recorded_at DESC, p.id DESC`,
      [limit, offset, bangkokDate(this.clock())]
    );
    // counted gives one row however many there are.
    const { total_count: totalCount, current_fiscal_year: currentFiscalYear } = res.rows[0];
    const items: StocktakeRoundRow[] = res.rows
      .filter((row: any) => row.id !== null)
      .map(({ recorded_at: _recordedAt, total_count: _totalCount, current_fiscal_year: _currentFiscalYear, ...round }: any) => round);
    return { items, limit, offset, total_count: totalCount, has_more: offset + items.length < totalCount, current_fiscal_year: currentFiscalYear };
  }

  /** A Round with the Material Categories it was opened with, those its Items hold and its history, or null when there is none. */
  async read(id: string): Promise<StocktakeRoundPage | null> {
    const res = await this.db.query(`SELECT ${ROUND_COLUMNS}, r.notes, r.version, fg.* FROM stocktake_rounds r CROSS JOIN LATERAL ${roundFigures('r.id')} fg WHERE r.id = $1`, [id]);
    const row = res.rows[0];
    if (!row) {
      return null;
    }
    const chosen = await this.db.query(CHOSEN_CATEGORIES, [id]);
    const held = await this.db.query(HELD_CATEGORIES, [id]);
    const history = await this.db.query(
      `SELECT ev.id, ev.kind, ev.reason, ev.changes,
              CASE WHEN ev.kind = 'CLOSED'
                   THEN json_build_object('item_count', ev.item_count, 'counted_count', ev.counted_count, 'not_counted_count', ev.not_counted_count, 'difference_count', ev.difference_count,
                                          'awaiting_adjustment_count', ev.awaiting_adjustment_count, 'movement_to_review_count', ev.movement_to_review_count) END AS figures,
              ev.recorded_by, u.username AS recorded_by_username, ev.recorded_at
       FROM stocktake_round_events ev JOIN users u ON u.id = ev.recorded_by
       WHERE ev.stocktake_round_id = $1
       ORDER BY ev.recorded_at, ev.id`,
      [id]
    );
    return {
      ...row,
      chosen_material_categories: chosen.rows.map(categoryOf),
      item_material_categories: held.rows.map(categoryOf),
      history: history.rows.map((event: any) => ({ ...event, recorded_at: new Date(event.recorded_at).toISOString() })),
    };
  }

  /**
   * A page of the Items of the Round `roundId` that pass `filters`, in the order of `itemOrder`, each as it joined and with
   * its current count, or null when there is no such Round.
   */
  async items(roundId: string, { limit, offset, ...filters }: StocktakeItemFilters & { limit: number; offset: number }): Promise<StocktakeItemPage | null> {
    if (!(await this.hasRound(roundId))) {
      return null;
    }
    const params: unknown[] = [roundId];
    const condition = passes(filters, params);
    params.push(limit, offset);
    // The count joins the page, so a page past the end still says how many Items pass.
    const res = await this.db.query(
      `WITH filtered AS (
              SELECT i.* FROM stocktake_items i LEFT JOIN LATERAL ${currentCount('i.id')} cc ON true
              WHERE i.stocktake_round_id = $1 AND ${condition}
            ),
            counted AS (SELECT count(*)::int AS total_count FROM filtered),
            paged AS (SELECT * FROM filtered f ORDER BY ${itemOrder('f')} LIMIT $${params.length - 1} OFFSET $${params.length})
       SELECT p.*, trim_scale(p.snapshot_quantity)::text AS snapshot, u.username AS added_by_username, ${hasMovementToReview('p')} AS has_movement_to_review, c.total_count
       FROM counted c
       LEFT JOIN paged p ON true
       LEFT JOIN LATERAL ${currentCount('p.id')} cc ON true
       LEFT JOIN users u ON u.id = p.recorded_by
       ORDER BY ${itemOrder('p')}`,
      params
    );
    const totalCount: number = res.rows[0].total_count;
    const rows = res.rows.filter((row: any) => row.id !== null);
    const itemIds: string[] = rows.map((row: any) => row.id);
    const counts = await currentCountsOf(this.db, itemIds);
    const adjustments = await countAdjustmentsOf(this.db, itemIds);
    const items: ListedStocktakeItem[] = rows.map((row: any) => ({
      ...itemOf(row, counts.get(row.id)),
      has_movement_to_review: row.has_movement_to_review,
      ...adjustments.get(row.id)!,
    }));
    return { items, limit, offset, total_count: totalCount, has_more: offset + items.length < totalCount };
  }

  /**
   * F014-T4 (#396 R8): every Item of the Round `roundId` that passes `filters`, in the order of the list, as the Count Sheet
   * prints it, or null when there is no such Round.
   */
  async countSheet(roundId: string, filters: StocktakeItemFilters): Promise<{ items: CountSheetItem[] } | null> {
    if (!(await this.hasRound(roundId))) {
      return null;
    }
    const params: unknown[] = [roundId];
    const condition = passes(filters, params);
    const res = await this.db.query(
      `SELECT i.id, i.name, i.brand_name, i.model, i.specification, json_build_object('unit_id', i.base_unit_id, 'name', i.base_unit_name) AS base_unit
       FROM stocktake_items i LEFT JOIN LATERAL ${currentCount('i.id')} cc ON true
       WHERE i.stocktake_round_id = $1 AND ${condition}
       ORDER BY ${itemOrder('i')}`,
      params
    );
    return { items: res.rows };
  }

  private async hasRound(roundId: string): Promise<boolean> {
    return (await this.db.query('SELECT 1 FROM stocktake_rounds WHERE id = $1', [roundId])).rowCount > 0;
  }

  /**
   * F014-T2 (#394): the Item `itemId` of the Round `roundId`, with its current count and the Units it may be counted in, or
   * null when there is none. F014-T5 (#397): `mayViewMaterialRequests` as in `movementsToReviewOfCount`.
   */
  async item(roundId: string, itemId: string, grants: SourceGrants): Promise<StocktakeItemDetail | null> {
    const res = await this.db.query(
      `SELECT i.*, trim_scale(i.snapshot_quantity)::text AS snapshot, u.username AS added_by_username, r.name AS round_name, r.state AS round_state
       FROM stocktake_items i JOIN stocktake_rounds r ON r.id = i.stocktake_round_id JOIN users u ON u.id = i.recorded_by
       WHERE i.id = $1 AND i.stocktake_round_id = $2`,
      [itemId, roundId]
    );
    const row = res.rows[0];
    if (!row) {
      return null;
    }
    const units = await stockMaterialUnitsOf(this.db, row.stock_material_id);
    const count = (await currentCountsOf(this.db, [itemId])).get(itemId);
    const revisions = await countRevisionsOf(this.db, itemId);
    const revisionIds = revisions.map(({ id }) => id);
    const citedCounts = await citedCountsOf(this.db, revisionIds);
    const citing = await adjustmentLinesCiting(this.db, revisionIds);
    return {
      ...itemOf(row, count),
      ...(await countAdjustmentsOf(this.db, [itemId])).get(itemId)!,
      round: { id: roundId, name: row.round_name, state: row.round_state },
      joined_at: row.joined_at.toISOString(),
      units: units.filter((unit) => unit.is_active),
      count_revisions: revisions,
      movements_to_review: await movementsToReviewOfCount(this.db, count?.id, grants),
      stock_adjustments: citing.map(({ count_revision_id: countId, ...line }) => ({ ...line, count_state: citedCounts.get(countId)!.state })),
    };
  }

  /** F014-T2 (#394): whether the Round `roundId` has the Item `itemId`. */
  private async hasItem(roundId: string, itemId: string): Promise<boolean> {
    return (await this.db.query('SELECT 1 FROM stocktake_items WHERE id = $1 AND stocktake_round_id = $2', [itemId, roundId])).rowCount > 0;
  }

  /**
   * F014-T6 (#398 R13): the current counts of the Items `itemIds` of the Round `roundId` as the Stock Adjustment form fills
   * its lines from them, in the order of the list, each with its Stock Material as it is now; the Items that are not
   * Awaiting Adjustment are named apart. Null when an id is no Item of the Round.
   */
  async countsToAdjust(roundId: string, itemIds: string[]): Promise<CountsToAdjust | null> {
    const res = await this.db.query(
      `SELECT i.id, i.name, i.stock_material_id, r.name AS round_name, ${IS_AWAITING_ADJUSTMENT} AS is_awaiting, ${hasMovementToReview('i')} AS has_movement_to_review, cc.id AS count_id,
              trim_scale(cc.count_difference)::text AS count_difference, to_char(cc.counted_at AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD') AS counted_on
       FROM stocktake_items i
       JOIN stocktake_rounds r ON r.id = i.stocktake_round_id
       LEFT JOIN LATERAL ${currentCount('i.id')} cc ON true
       WHERE i.stocktake_round_id = $1 AND i.id = ANY($2::uuid[])
       ORDER BY ${itemOrder('i')}`,
      [roundId, itemIds]
    );
    if (res.rows.length !== new Set(itemIds).size) {
      return null;
    }
    const awaiting = res.rows.filter((row: any) => row.is_awaiting);
    const materialIds: string[] = awaiting.map((row: any) => row.stock_material_id);
    const materials = new Map((await stockMaterialSummariesOf(this.db, materialIds)).map((material) => [material.stock_material_id, material]));
    const figures = await stockFiguresOfStockMaterials(this.db, materialIds);
    return {
      stocktake_round: { id: roundId, name: res.rows[0].round_name },
      items: awaiting.map((row: any) => {
        const { name, is_active, units } = materials.get(row.stock_material_id)!;
        return {
          stocktake_item_id: row.id,
          count_revision_id: row.count_id,
          count_difference: row.count_difference,
          counted_on: row.counted_on,
          stock_material: { id: row.stock_material_id, name, is_active },
          current_stock: figures.get(row.stock_material_id)!.current_stock,
          units: units.filter((unit) => unit.is_active).map(({ unit_id, name: unitName }) => ({ unit_id, name: unitName })),
          has_movement_to_review: row.has_movement_to_review,
        };
      }),
      left_out: res.rows.filter((row: any) => !row.is_awaiting).map(({ id, name }: any) => ({ stocktake_item_id: id, name })),
    };
  }

  /**
   * F014-T2 (#394, #392 story 25): the Expected Quantity the Item `itemId` of the Round `roundId` would have at the Counted
   * At `countedAt`, now when left out, as a count made then would keep it, or null when there is no such Item. A Counted
   * At a count would be refused for is refused alike.
   */
  async expectedQuantity(roundId: string, itemId: string, countedAt: string | undefined): Promise<{ counted_at: string; expected_quantity: string } | null> {
    if (!(await this.hasItem(roundId, itemId))) {
      return null;
    }
    const { counted_at_moment: moment, expected_quantity: expected } = await stockAtCount(this.db, itemId, enteredCountedAt(countedAt));
    return { counted_at: moment, expected_quantity: expected };
  }

  /**
   * F014-T2 (#394 SQ1): the next Item Not Counted after the Item `itemId` in the order of the list, of those that pass
   * `filters`, starting again from the first past the last one; `next_item` is null when none of them is Not Counted. Null
   * when there is no such Item.
   */
  async nextNotCounted(roundId: string, itemId: string, filters: Omit<StocktakeItemFilters, 'count_result' | 'movement_to_review' | 'adjustment'>): Promise<{ next_item: { id: string; name: string } | null } | null> {
    if (!(await this.hasItem(roundId, itemId))) {
      return null;
    }
    const params: unknown[] = [roundId, itemId];
    const condition = passes({ ...filters, count_result: 'not_counted' }, params);
    // Every Item has its place, so that one the filters leave out, as the Item just counted is, still has a next.
    const res = await this.db.query(
      `WITH placed AS (
              SELECT i.id, i.name, (${condition}) AS passes, row_number() OVER (ORDER BY ${itemOrder('i')}) AS position
              FROM stocktake_items i LEFT JOIN LATERAL ${currentCount('i.id')} cc ON true
              WHERE i.stocktake_round_id = $1
            )
       SELECT p.id, p.name
       FROM placed p JOIN placed here ON here.id = $2
       WHERE p.passes
       ORDER BY p.position <= here.position, p.position
       LIMIT 1`,
      params
    );
    return { next_item: res.rows[0] ?? null };
  }
}
