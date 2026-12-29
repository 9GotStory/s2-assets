import pg from 'pg';
import { joinUnitEntry } from './catalog-list-entries.ts';
import { rollbackQuietly } from './retryable-write.ts';
import { adjustmentLineInEffect } from './stock-adjustment-joins.ts';
import { joinStockMaterial } from './stock-material-joins.ts';
import { citedCountsOf, type CitedCount } from './stocktake-citation.ts';

// F013-T8 (#340): what is read of a Stock Adjustment (ปรับยอดวัสดุ): the "ปรับยอดวัสดุ" list and a Stock Adjustment's
// page, for a holder of material:view (#332 Q17, R11), and what holds a Stock Material for an Opening Balance's rules
// (R13). Every name is as it is now.

// One row of "ปรับยอดวัสดุ".
export interface StockAdjustmentRow {
  id: string;
  // A bigint as a string of digits.
  adjustment_number: string;
  adjustment_date: string;
  reason: string;
  line_count: number;
  recorded_by: string;
  recorded_by_username: string;
  // ยกเลิกแล้ว as a whole.
  is_voided: boolean;
}

export interface StockAdjustmentList {
  items: StockAdjustmentRow[];
  limit: number;
  offset: number;
  total_count: number;
  has_more: boolean;
}

// An Adjustment Line as its page shows it: the Stock Material, Inactive or not, เพิ่ม or ลด, the quantity and Unit, and
// its Base Quantity, signed by its direction, in the Base Unit. Quantities are decimal strings without trailing zeros.
export interface StockAdjustmentLine {
  id: string;
  position: number;
  stock_material_id: string;
  stock_material_name: string;
  stock_material_is_active: boolean;
  direction: 'INCREASE' | 'DECREASE';
  quantity: string;
  unit: { unit_id: string; name: string };
  conversion_factor: string;
  base_quantity: string;
  base_unit: { unit_id: string; name: string };
  // ยกเลิกแล้ว, and then the reason, who voided it and when; null while it is in effect.
  is_voided: boolean;
  voided: { reason: string; voided_by: string; voided_by_username: string; voided_at: string } | null;
  // F014-T6 (#398 R10): the Stocktake Item whose count it cites, its Round, and whether that count was replaced or voided
  // since (#392 Q11); null for a line that cites none.
  cited_count: Pick<CitedCount, 'stocktake_round' | 'stocktake_item_id' | 'state'> | null;
}

// One entry of its history: RECORDED at version 1, then a VOIDED entry per void, with its reason and the lines it voided.
export interface StockAdjustmentHistoryEntry {
  version: number;
  kind: 'RECORDED' | 'VOIDED';
  reason: string | null;
  voided_line_ids: string[];
  recorded_by: string;
  recorded_by_username: string;
  recorded_at: string;
}

// A Stock Adjustment's page (R11).
export interface StockAdjustmentPage extends Omit<StockAdjustmentRow, 'line_count'> {
  evidence_note: string | null;
  recorded_at: string;
  // What a void expects.
  version: number;
  // In their order.
  lines: StockAdjustmentLine[];
  // Oldest first.
  history: StockAdjustmentHistoryEntry[];
}

const HEADER_COLUMNS = `a.id, a.adjustment_number::text AS adjustment_number, a.adjustment_date::text AS adjustment_date, a.reason, a.recorded_by,
            rb.username AS recorded_by_username, a.is_voided`;
const HEADER_TABLES = `stock_adjustments a
     JOIN users rb ON rb.id = a.recorded_by`;

const rowOf = (row: any): Omit<StockAdjustmentRow, 'line_count'> => ({
  id: row.id,
  adjustment_number: row.adjustment_number,
  adjustment_date: row.adjustment_date,
  reason: row.reason,
  recorded_by: row.recorded_by,
  recorded_by_username: row.recorded_by_username,
  is_voided: row.is_voided,
});

/** F013-T8 (#340 R11): the "ปรับยอดวัสดุ" list and a Stock Adjustment's page, for a holder of material:view (#332 Q17). */
export class StockAdjustmentReadService {
  private readonly db: pg.Pool | any;

  constructor(options: { db: pg.Pool | any }) {
    this.db = options.db;
  }

  /**
   * A page of every Stock Adjustment, newest first, with how many there are. Newest is the largest Adjustment Number,
   * the order they were recorded, whatever their dates (as #334 R1); the sequence makes it unique
   * (stock_adjustments_adjustment_number_key), so the order needs no tiebreak.
   */
  async list({ limit, offset }: { limit: number; offset: number }): Promise<StockAdjustmentList> {
    // The count joins the page, so a page past the end still says how many there are.
    const res = await this.db.query(
      `WITH counted AS (SELECT count(*)::int AS total_count FROM stock_adjustments),
            paged AS (
              SELECT ${HEADER_COLUMNS}, a.adjustment_number AS adjustment_order,
                     (SELECT count(*)::int FROM stock_adjustment_lines cl WHERE cl.stock_adjustment_id = a.id) AS line_count
              FROM ${HEADER_TABLES}
              ORDER BY a.adjustment_number DESC
              LIMIT $1 OFFSET $2
            )
       SELECT p.*, c.total_count
       FROM counted c
       LEFT JOIN paged p ON true
       ORDER BY p.adjustment_order DESC`,
      [limit, offset]
    );
    // counted gives one row however many there are.
    const totalCount: number = res.rows[0].total_count;
    const items: StockAdjustmentRow[] = res.rows.filter((row: any) => row.id !== null).map((row: any) => ({ ...rowOf(row), line_count: row.line_count }));
    return { items, limit, offset, total_count: totalCount, has_more: offset + items.length < totalCount };
  }

  /**
   * The Stock Adjustment `id` with its lines and history, or undefined when there is none. A void changes its header,
   * lines and history at once, so they are read in one snapshot.
   */
  async read(id: string): Promise<StockAdjustmentPage | undefined> {
    const client: pg.PoolClient = await this.db.connect();
    try {
      await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const header = await client.query(`SELECT ${HEADER_COLUMNS}, a.evidence_note, a.recorded_at, a.version FROM ${HEADER_TABLES} WHERE a.id = $1`, [id]);
      const row = header.rows[0];
      if (!row) {
        await client.query('COMMIT');
        return undefined;
      }
      const lines = await client.query(
        `SELECT l.id, l.position, l.stock_material_id, sm.name AS stock_material_name, sm.is_active AS stock_material_is_active, l.direction,
                trim_scale(l.quantity)::text AS quantity, u.id AS unit_id, u.name AS unit_name, trim_scale(l.conversion_factor)::text AS conversion_factor,
                trim_scale(l.base_quantity)::text AS base_quantity, bu.id AS base_unit_id, bu.name AS base_unit_name,
                l.count_revision_id, l.is_voided, v.reason AS voided_reason, v.recorded_by AS voided_by, vu.username AS voided_by_username, v.recorded_at AS voided_at
         FROM stock_adjustment_lines l
         -- The VOIDED entry naming a voided line, which one void records once; only a void names a line by 'line_id' there.
         LEFT JOIN stock_adjustment_history v ON v.stock_adjustment_id = l.stock_adjustment_id AND v.kind = 'VOIDED'
                                             AND v.facts->'lines' @> jsonb_build_array(jsonb_build_object('line_id', l.id))
         LEFT JOIN users vu ON vu.id = v.recorded_by
         ${joinStockMaterial('sm', 'l.stock_material_id')}
         ${joinUnitEntry('u', 'l.unit_id')}
         ${joinUnitEntry('bu', 'l.base_unit_id')}
         WHERE l.stock_adjustment_id = $1
         ORDER BY l.position`,
        [id]
      );
      const history = await client.query(
        `SELECT h.version, h.kind, h.reason, h.recorded_by, u.username AS recorded_by_username, h.recorded_at,
                CASE WHEN h.kind = 'VOIDED'
                     THEN ARRAY(SELECT fl.line->>'line_id' FROM jsonb_array_elements(h.facts->'lines') WITH ORDINALITY AS fl(line, at) ORDER BY fl.at)
                     ELSE ARRAY[]::text[] END AS voided_line_ids
         FROM stock_adjustment_history h
         JOIN users u ON u.id = h.recorded_by
         WHERE h.stock_adjustment_id = $1
         ORDER BY h.version`,
        [id]
      );
      const citedCounts = await citedCountsOf(client, lines.rows.map((line: any) => line.count_revision_id));
      await client.query('COMMIT');
      const placeOf = ({ stocktake_round, stocktake_item_id, state }: CitedCount) => ({ stocktake_round, stocktake_item_id, state });
      return {
        ...rowOf(row),
        evidence_note: row.evidence_note,
        recorded_at: new Date(row.recorded_at).toISOString(),
        version: row.version,
        lines: lines.rows.map((line: any) => ({
          id: line.id,
          position: line.position,
          stock_material_id: line.stock_material_id,
          stock_material_name: line.stock_material_name,
          stock_material_is_active: line.stock_material_is_active,
          direction: line.direction,
          quantity: line.quantity,
          unit: { unit_id: line.unit_id, name: line.unit_name },
          conversion_factor: line.conversion_factor,
          base_quantity: line.base_quantity,
          base_unit: { unit_id: line.base_unit_id, name: line.base_unit_name },
          is_voided: line.is_voided,
          voided: line.is_voided
            ? { reason: line.voided_reason, voided_by: line.voided_by, voided_by_username: line.voided_by_username, voided_at: new Date(line.voided_at).toISOString() }
            : null,
          cited_count: line.count_revision_id === null ? null : placeOf(citedCounts.get(line.count_revision_id)!),
        })),
        history: history.rows.map((entry: any) => ({ ...entry, recorded_at: new Date(entry.recorded_at).toISOString() })),
      };
    } catch (err) {
      await rollbackQuietly(client);
      throw err;
    } finally {
      client.release();
    }
  }
}

// R13 (#332 Q11, Q29): a Stock Adjustment naming a Stock Material in an Adjustment Line in effect: the sixth holder an
// Opening Balance confirmation or correction names, after the five before it.
export interface InEffectStockAdjustment {
  stock_adjustment_id: string;
  adjustment_number: string;
}

// F014-T6 (#398 R9): an Adjustment Line that cites a count, as the page of that count's Stocktake Item lists it: its Stock
// Adjustment, and its Base Quantity, signed by its direction, in the Base Unit.
export interface CitingAdjustmentLine extends InEffectStockAdjustment {
  count_revision_id: string;
  adjustment_date: string;
  base_quantity: string;
  base_unit: { unit_id: string; name: string };
  is_voided: boolean;
}

/** The Adjustment Lines, voided ones included, that cite one of the counts `countIds`, the last recorded first (F014-T6, #398). */
export async function adjustmentLinesCiting(runner: pg.Pool | pg.PoolClient, countIds: string[]): Promise<CitingAdjustmentLine[]> {
  // Stock Adjustments name a Stock Material once, so none holds two lines that cite counts of one Stocktake Item.
  const res = await runner.query(
    `SELECT l.count_revision_id, a.id AS stock_adjustment_id, a.adjustment_number::text AS adjustment_number, a.adjustment_date::text AS adjustment_date,
            trim_scale(l.base_quantity)::text AS base_quantity, json_build_object('unit_id', bu.id, 'name', bu.name) AS base_unit, l.is_voided
     FROM stock_adjustment_lines l
     JOIN stock_adjustments a ON a.id = l.stock_adjustment_id
     ${joinUnitEntry('bu', 'l.base_unit_id')}
     WHERE l.count_revision_id = ANY($1::uuid[])
     ORDER BY a.adjustment_number DESC`,
    [countIds]
  );
  return res.rows;
}

// An Adjustment Line in effect of the Stock Materials `$1`, the SQL of the two holder reads below.
const ADJUSTMENT_LINES_OF_STOCK_MATERIALS = `stock_adjustment_lines l
     JOIN stock_adjustments a ON a.id = l.stock_adjustment_id
     WHERE l.stock_material_id = ANY($1::uuid[]) AND ${adjustmentLineInEffect('l', 'a')}`;

/**
 * R13: of the Stock Materials `ids`, those an Adjustment Line in effect names, each with that Stock Adjustment of the
 * lowest Adjustment Number. A write reads it under the Stock Material lock, which a Stock Adjustment and its void take
 * too (P5).
 */
export async function stockAdjustmentsInEffectOf(runner: pg.Pool | pg.PoolClient, ids: string[]): Promise<Map<string, InEffectStockAdjustment>> {
  const res = await runner.query(
    `SELECT DISTINCT ON (l.stock_material_id) l.stock_material_id, a.id AS stock_adjustment_id, a.adjustment_number::text AS adjustment_number
     FROM ${ADJUSTMENT_LINES_OF_STOCK_MATERIALS}
     ORDER BY l.stock_material_id, a.adjustment_number`,
    [ids]
  );
  return new Map(res.rows.map(({ stock_material_id: id, ...adjustment }: any) => [id, adjustment]));
}

// R13: such a Stock Adjustment with its date.
export interface DatedStockAdjustment extends InEffectStockAdjustment {
  adjustment_date: string;
}

/**
 * R13: of the Stock Materials `ids`, those an Adjustment Line in effect dated on or before `date` names, each with the
 * earliest such Stock Adjustment, the lowest Adjustment Number first on one date. An Opening Balance correction refuses
 * an As-of Date that one would not come after (#332 Q29).
 */
export async function stockAdjustmentsInEffectOnOrBefore(runner: pg.Pool | pg.PoolClient, ids: string[], date: string): Promise<Map<string, DatedStockAdjustment>> {
  const res = await runner.query(
    `SELECT DISTINCT ON (l.stock_material_id) l.stock_material_id, a.id AS stock_adjustment_id, a.adjustment_number::text AS adjustment_number,
            a.adjustment_date::text AS adjustment_date
     FROM ${ADJUSTMENT_LINES_OF_STOCK_MATERIALS} AND a.adjustment_date <= $2::date
     ORDER BY l.stock_material_id, a.adjustment_date, a.adjustment_number`,
    [ids, date]
  );
  return new Map(res.rows.map(({ stock_material_id: id, ...adjustment }: any) => [id, adjustment]));
}
