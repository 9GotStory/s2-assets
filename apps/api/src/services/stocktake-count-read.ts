import pg from 'pg';
import { isCalendarDate } from './assignment.service.ts';
import { joinUnitEntry } from './catalog-list-entries.ts';
import { stockKnownAt } from './current-stock.ts';
import { ValidationError } from './validation-error.ts';

// F014-T2 (#394): what a Stocktake Item's Count Revisions give it, and what the system knew at a count's Counted At, each
// from one SQL source for the reads, the form and the write (CODING_STANDARDS, "A derived condition has one SQL source").

// A count as it is kept (#392 Q5 to Q7), its Units and who recorded it under their names now.
export interface StocktakeCount {
  id: string;
  revision_number: number;
  // The Physical Quantity in the Unit it was counted in, with its Conversion Snapshot and Base Quantity (MC-07 to MC-09).
  quantity: string;
  unit: { unit_id: string; name: string };
  conversion_factor: string;
  base_quantity: string;
  base_unit: { unit_id: string; name: string };
  // Both in the Base Unit; the Count Difference is below nothing for ขาด and nothing for ตรง.
  expected_quantity: string;
  count_difference: string;
  counted_at: string;
  note: string | null;
  recorded_by: string;
  recorded_by_username: string;
  recorded_at: string;
}

// A Count Correction as it is kept (#392 Q11): why a count was voided, by whom and when.
export interface StocktakeCountCorrection {
  reason: string;
  recorded_by: string;
  recorded_by_username: string;
  recorded_at: string;
}

// One count as an Item's history lists it, with its Count Correction when it is voided (F014-T3, #395 R6).
export interface ListedStocktakeCount extends StocktakeCount {
  correction: StocktakeCountCorrection | null;
}

// The rows of stocktake_count_revisions as `cr`, each with its Count Difference (#392 P3).
export const COUNTS = 'SELECT cr.*, cr.base_quantity - cr.expected_quantity AS count_difference FROM stocktake_count_revisions cr';

/**
 * A LATERAL subquery for `LEFT JOIN LATERAL … ON true`, giving the current count of the Stocktake Item whose id is the SQL
 * expression `itemId`, the latest Count Revision not voided (#392 P3), with its columns and `count_difference`; no row
 * for an Item Not Counted.
 */
export const currentCount = (itemId: string): string =>
  `(${COUNTS}
    WHERE cr.stocktake_item_id = ${itemId} AND NOT cr.is_voided
    ORDER BY cr.revision_number DESC
    LIMIT 1)`;

// What a StocktakeCount takes of a row `cc` of `COUNTS`, and the joins it takes it through.
const COUNT_FIELDS = `cc.id, cc.revision_number, trim_scale(cc.original_quantity)::text AS quantity,
            jsonb_build_object('unit_id', cc.original_unit_id, 'name', ou.name) AS unit, trim_scale(cc.conversion_factor)::text AS conversion_factor,
            trim_scale(cc.base_quantity)::text AS base_quantity, jsonb_build_object('unit_id', cc.base_unit_id, 'name', bu.name) AS base_unit,
            trim_scale(cc.expected_quantity)::text AS expected_quantity, trim_scale(cc.count_difference)::text AS count_difference,
            cc.counted_at, cc.note, cc.recorded_by, u.username AS recorded_by_username, cc.recorded_at`;
const COUNT_JOINS = `${joinUnitEntry('ou', 'cc.original_unit_id')}
     ${joinUnitEntry('bu', 'cc.base_unit_id')}
     JOIN users u ON u.id = cc.recorded_by`;

const countOf = (row: any): StocktakeCount => ({ ...row, counted_at: row.counted_at.toISOString(), recorded_at: row.recorded_at.toISOString() });

/** The current counts of the Stocktake Items `itemIds`, by Item; one Not Counted is left out. */
export async function currentCountsOf(runner: pg.Pool | pg.PoolClient, itemIds: string[]): Promise<Map<string, StocktakeCount>> {
  const res = await runner.query(
    `SELECT cc.stocktake_item_id, ${COUNT_FIELDS}
     FROM unnest($1::uuid[]) AS i (id)
     CROSS JOIN LATERAL ${currentCount('i.id')} cc
     ${COUNT_JOINS}`,
    [itemIds]
  );
  return new Map(res.rows.map(({ stocktake_item_id: itemId, ...row }: any) => [itemId, countOf(row)]));
}

/** Every Count Revision of the Stocktake Item `itemId`, newest first, voided ones included (F014-T3, #395 R12). */
export async function countRevisionsOf(runner: pg.Pool | pg.PoolClient, itemId: string): Promise<ListedStocktakeCount[]> {
  const res = await runner.query(
    `SELECT ${COUNT_FIELDS},
            co.reason, co.recorded_by AS voided_by, vu.username AS voided_by_username, co.recorded_at AS voided_at
     FROM (${COUNTS} WHERE cr.stocktake_item_id = $1) cc
     ${COUNT_JOINS}
     LEFT JOIN stocktake_count_corrections co ON co.count_revision_id = cc.id
     LEFT JOIN users vu ON vu.id = co.recorded_by
     ORDER BY cc.revision_number DESC`,
    [itemId]
  );
  return res.rows.map(({ reason, voided_by: voidedBy, voided_by_username: voidedByUsername, voided_at: voidedAt, ...row }: any) => ({
    ...countOf(row),
    correction: reason === null ? null : { reason, recorded_by: voidedBy, recorded_by_username: voidedByUsername, recorded_at: voidedAt.toISOString() },
  }));
}

// A Stocktake Round as the answers about a Stock Material's Base Unit name it.
export interface StocktakeRoundWithCount {
  id: string;
  name: string;
}

/**
 * The Stocktake Rounds in which the Stock Material `stockMaterialId` has a current count, whatever their state, the last
 * opened first: a Stock Material with one keeps its Base Unit (F014-T3, #395 R7, R8; #392 Q25).
 */
export async function stocktakeRoundsWithCountOf(runner: pg.Pool | pg.PoolClient, stockMaterialId: string): Promise<StocktakeRoundWithCount[]> {
  const res = await runner.query(
    `SELECT r.id, r.name
     FROM stocktake_items i
     JOIN stocktake_rounds r ON r.id = i.stocktake_round_id
     CROSS JOIN LATERAL ${currentCount('i.id')} cc
     WHERE i.stock_material_id = $1
     ORDER BY r.recorded_at DESC, r.id`,
    [stockMaterialId]
  );
  return res.rows;
}

// A Counted At as it is entered: a date and time in Asia/Bangkok, to the minute (#394 R2).
const ENTERED_PATTERN = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):[0-5]\d$/;

/** A Counted At as entered, or null for now, refused when it is no date and time. */
export const enteredCountedAt = (value: string | null | undefined): string | null => {
  if (value === undefined || value === null) {
    return null;
  }
  const date = ENTERED_PATTERN.exec(value)?.[1];
  if (date === undefined || !isCalendarDate(date)) {
    throw new ValidationError('counted_at must be a date and time to the minute (YYYY-MM-DDTHH:mm, Asia/Bangkok)', { field: 'counted_at', code: 'NOT_A_DATE' });
  }
  return value;
};

// What the system knew of a Stock Material at a Counted At, and now by the database clock.
export interface StockAtCount {
  // PostgreSQL's own text of both, for a count to keep: it has the microseconds that a Stock Movement's Recorded At has.
  counted_at: string;
  now: string;
  // Counted At as the API writes a moment.
  counted_at_moment: string;
  expected_quantity: string;
  last_recording_number: string;
}

/**
 * What the system knows of the Stock Material of the Stocktake Item `itemId` at the Counted At `entered`, or now when it
 * is null (#392 Q5, P5). Now is read as this statement runs, so a write calls it after its locks. An entered minute that
 * is the one the Item joined in is the moment it joined; one before it, or after now, is refused with that bound.
 */
export async function stockAtCount(runner: pg.Pool | pg.PoolClient, itemId: string, entered: string | null): Promise<StockAtCount> {
  const res = await runner.query(
    `WITH clock AS (SELECT clock_timestamp() AS now),
          moment AS (
            SELECT c.now, i.joined_at, i.stock_material_id,
                   CASE WHEN en.minute IS NULL THEN c.now WHEN en.minute = date_trunc('minute', i.joined_at) THEN i.joined_at ELSE en.minute END AS counted_at
            FROM clock c
            CROSS JOIN stocktake_items i
            CROSS JOIN (SELECT $2::timestamp AT TIME ZONE 'Asia/Bangkok' AS minute) en
            WHERE i.id = $1
          )
     SELECT m.counted_at::text AS counted_at, m.now::text AS now, m.counted_at AS counted_at_moment, m.joined_at, m.now AS now_moment,
            m.counted_at < m.joined_at AS is_before_joining, m.counted_at > m.now AS is_after_now,
            trim_scale(sk.expected_quantity)::text AS expected_quantity, sk.last_recording_number::text AS last_recording_number
     FROM moment m
     CROSS JOIN LATERAL ${stockKnownAt('m.stock_material_id', 'm.counted_at')} sk`,
    [itemId, entered]
  );
  const { joined_at: joinedAt, now_moment: nowMoment, is_before_joining: isBeforeJoining, is_after_now: isAfterNow, ...stock } = res.rows[0];
  if (isBeforeJoining) {
    const bound = joinedAt.toISOString();
    throw new ValidationError(`counted_at must not be before the Stocktake Item joined its Round (${bound})`, { field: 'counted_at', code: 'BEFORE_ITEM_JOINED', joined_at: bound });
  }
  if (isAfterNow) {
    const bound = nowMoment.toISOString();
    throw new ValidationError(`counted_at must not be after now (${bound})`, { field: 'counted_at', code: 'AFTER_NOW', now: bound });
  }
  return { ...stock, counted_at_moment: stock.counted_at_moment.toISOString() };
}
