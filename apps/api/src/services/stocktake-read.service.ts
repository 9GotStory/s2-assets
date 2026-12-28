import pg from 'pg';
import { containsPattern } from './asset-lookups.ts';
import type { NamedListEntry } from './catalog-list-entries.ts';
import { bangkokDate } from './assignment.service.ts';
import { fiscalYearOf } from './current-stock.ts';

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

// One row of the "รอบตรวจนับวัสดุ" list.
export interface StocktakeRoundRow extends OpenStocktakeRound {
  state: StocktakeRoundState;
  item_count: number;
}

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
}

export interface StocktakeItemPage {
  items: StocktakeItemRow[];
  limit: number;
  offset: number;
  total_count: number;
  has_more: boolean;
}

export interface StocktakeItemFilters {
  // Text found in the name, Brand or Model an Item joined with (#392 Q18).
  search?: string;
  // The id of a Material Category, or 'none' for ไม่มีหมวด.
  material_category_id?: string;
  limit: number;
  offset: number;
}

// The facts of the Round `r` that the list and its page share.
const ROUND_COLUMNS = `r.id, r.name, r.fiscal_year, to_char(r.start_date, 'YYYY-MM-DD') AS start_date, r.state,
  (SELECT count(*)::int FROM stocktake_items i WHERE i.stocktake_round_id = r.id) AS item_count`;

// The Material Categories the rows of `table` name in a Round, by name, ไม่มีหมวด last as null.
const categoriesIn = (table: 'stocktake_round_categories' | 'stocktake_items') =>
  `SELECT DISTINCT material_category_id AS id, material_category_name AS name, lower(material_category_name) AS name_order
   FROM ${table} WHERE stocktake_round_id = $1
   ORDER BY name_order NULLS LAST, id`;

const categoryOf = ({ id, name }: { id: string | null; name: string | null }): NamedListEntry | null => (id === null ? null : { id, name: name! });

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
       SELECT p.*, c.total_count, c.current_fiscal_year
       FROM counted c
       LEFT JOIN paged p ON true
       ORDER BY p.recorded_at DESC, p.id DESC`,
      [limit, offset, bangkokDate(this.clock())]
    );
    // counted gives one row however many there are.
    const { total_count: totalCount, current_fiscal_year: currentFiscalYear } = res.rows[0];
    const items: StocktakeRoundRow[] = res.rows
      .filter((row: any) => row.id !== null)
      .map(({ id, name, fiscal_year, start_date, state, item_count }: any) => ({ id, name, fiscal_year, start_date, state, item_count }));
    return { items, limit, offset, total_count: totalCount, has_more: offset + items.length < totalCount, current_fiscal_year: currentFiscalYear };
  }

  /** A Round with the Material Categories it was opened with, those its Items hold and its history, or null when there is none. */
  async read(id: string): Promise<StocktakeRoundPage | null> {
    const res = await this.db.query(`SELECT ${ROUND_COLUMNS}, r.notes, r.version FROM stocktake_rounds r WHERE r.id = $1`, [id]);
    const row = res.rows[0];
    if (!row) {
      return null;
    }
    const chosen = await this.db.query(categoriesIn('stocktake_round_categories'), [id]);
    const held = await this.db.query(categoriesIn('stocktake_items'), [id]);
    const history = await this.db.query(
      `SELECT ev.id, ev.kind, ev.recorded_by, u.username AS recorded_by_username, ev.recorded_at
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
   * A page of the Items of the Round `roundId` by Material Category then name, ไม่มีหมวด last (#392 Q18), all as they
   * joined, or null when there is no such Round.
   */
  async items(roundId: string, { search, material_category_id: categoryId, limit, offset }: StocktakeItemFilters): Promise<StocktakeItemPage | null> {
    const exists = await this.db.query('SELECT 1 FROM stocktake_rounds WHERE id = $1', [roundId]);
    if (exists.rowCount === 0) {
      return null;
    }
    const params: unknown[] = [roundId];
    const conditions = ['i.stocktake_round_id = $1'];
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
    params.push(limit, offset);
    const order = (alias: string) => `lower(${alias}.material_category_name) NULLS LAST, lower(${alias}.name), ${alias}.id`;
    // The count joins the page, so a page past the end still says how many Items pass.
    const res = await this.db.query(
      `WITH filtered AS (SELECT i.* FROM stocktake_items i WHERE ${conditions.join(' AND ')}),
            counted AS (SELECT count(*)::int AS total_count FROM filtered),
            paged AS (SELECT * FROM filtered f ORDER BY ${order('f')} LIMIT $${params.length - 1} OFFSET $${params.length})
       SELECT p.*, trim_scale(p.snapshot_quantity)::text AS snapshot, c.total_count
       FROM counted c
       LEFT JOIN paged p ON true
       ORDER BY ${order('p')}`,
      params
    );
    const totalCount: number = res.rows[0].total_count;
    const items: StocktakeItemRow[] = res.rows
      .filter((row: any) => row.id !== null)
      .map((row: any) => ({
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
      }));
    return { items, limit, offset, total_count: totalCount, has_more: offset + items.length < totalCount };
  }
}
