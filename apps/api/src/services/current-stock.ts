// F010-T2 (#233): the one SQL source of what a Stock Material's Stock Movements give it (#231 P3; ADR 0003;
// CODING_STANDARDS, "A derived condition has one SQL source"): its Current Stock (คงเหลือ), whether it has a Stock
// Movement, whether one is in effect, and Low Stock (ต่ำกว่าขั้นต่ำ). The Stock Material list and page read it, and an
// Opening Balance confirm checks "in effect" through it. No stored copy exists (MSL-06). A leaf of the Stock Movement
// module: it imports other leaves alone.
// F010-T4 (#235): and the running balance after each Stock Movement in the business timeline.

import { adjustmentLineCites } from './stock-adjustment-joins.ts';

/**
 * SQL holding when the Stock Movement joined as `movement` is in effect: neither a Reversal nor reversed by one (#231
 * Q28). An Opening Balance line points at it; T6 and T7 reverse it.
 */
export const stockMovementInEffect = (movement: string): string =>
  `(${movement}.reverses_stock_movement_id IS NULL AND NOT EXISTS (SELECT 1 FROM stock_movements rv WHERE rv.reverses_stock_movement_id = ${movement}.id))`;

/**
 * A LATERAL subquery for `CROSS JOIN LATERAL`, one row however many there are, over the Stock Movements of the Stock Material whose id is the
 * SQL expression `stockMaterialId`, giving:
 * - `current_stock`: the sum of their Base Quantities in the Base Unit (MSL-03), or NULL when there is none;
 * - `has_stock_movement`: whether any exists, Reversals included;
 * - `has_stock_movement_in_effect`: whether one is in effect (Q28).
 */
export const stockFiguresOf = (stockMaterialId: string): string =>
  `(SELECT sum(sf.base_quantity) AS current_stock,
           count(*) > 0 AS has_stock_movement,
           coalesce(bool_or(${stockMovementInEffect('sf')}), false) AS has_stock_movement_in_effect
    FROM stock_movements sf
    WHERE sf.stock_material_id = ${stockMaterialId})`;

/**
 * F014-T2 (#394): a LATERAL subquery for `CROSS JOIN LATERAL`, one row however many there are, giving what the system
 * knew of the Stock Material whose id is the SQL expression `stockMaterialId` at the timestamptz expression `moment`
 * (#392 Q5, ADR 0008):
 * - `expected_quantity`: the sum of its Stock Movements whose Recorded At is not after `moment`, 0 with none;
 * - `last_recording_number`: the highest recording number of all of them, whatever their Recorded At, 0 with none (Q24).
 */
export const stockKnownAt = (stockMaterialId: string, moment: string): string =>
  `(SELECT coalesce(sum(sk.base_quantity) FILTER (WHERE sk.recorded_at <= ${moment}), 0) AS expected_quantity,
           coalesce(max(sk.recording_number), 0) AS last_recording_number
    FROM stock_movements sk
    WHERE sk.stock_material_id = ${stockMaterialId})`;

/**
 * F014-T5 (#397): a LATERAL subquery for `CROSS JOIN LATERAL` or `EXISTS`, giving the Movements to Review
 * (รายการเคลื่อนไหวที่ต้องตรวจสอบ) of the Count Revision joined as `count` of the Stock Material whose id is the SQL expression
 * `stockMaterialId` (#392 Q10): its Stock Movements dated on or before the Bangkok day of Counted At that the Expected
 * Quantity of `stockKnownAt` left out, being recorded after Counted At, or begun before the count and finished after it,
 * which their later recording number tells (Q24). Each has every column of stock_movements and `timing`, 'SAME_DAY'
 * (วันเดียวกับที่นับ) or 'BACKDATED' (ย้อนหลัง). F014-T6 (#398 R11): the Stock Movement of an Adjustment Line that cites that
 * count, and its Reversal, which keeps the line, are never one.
 */
export const movementsToReviewOf = (stockMaterialId: string, count: string): string =>
  `(SELECT tr.*, CASE WHEN tr.effective_date = counting.day THEN 'SAME_DAY' ELSE 'BACKDATED' END AS timing
    FROM stock_movements tr
    CROSS JOIN (SELECT (${count}.counted_at AT TIME ZONE 'Asia/Bangkok')::date AS day) counting
    WHERE tr.stock_material_id = ${stockMaterialId}
      AND tr.effective_date <= counting.day
      AND (tr.recorded_at > ${count}.counted_at OR tr.recording_number > ${count}.last_recording_number)
      AND NOT ${adjustmentLineCites('tr.stock_adjustment_line_id', `${count}.id`)})`;

/**
 * The order of the Stock Movements joined as `movement` in the business timeline: Effective Date, then Recorded At, then
 * id (MSL-07, MSL-12). F010-T6 (#237 build decision 5): at one Effective Date and Recorded At, as a Receipt Correction
 * records them, a Reversal comes before any other kind.
 */
export const timelineOrder = (movement: string): string => `${movement}.effective_date, ${movement}.recorded_at, ${movement}.kind <> 'REVERSAL', ${movement}.id`;

/**
 * SQL holding when a Stock Material is Low Stock, over the figures joined as `figures` (from `stockFiguresOf`) and its
 * Minimum Stock, the SQL expression `minimumStock`: it has a Stock Movement, a Minimum Stock is set, and its Current
 * Stock is below it (Q22, MC-20).
 */
export const lowStock = (figures: string, minimumStock: string): string =>
  `(${figures}.has_stock_movement AND ${minimumStock} IS NOT NULL AND ${figures}.current_stock < ${minimumStock})`;

/**
 * F010-T4 (#235): a subquery of the Stock Movements of the Stock Material whose id is the SQL expression
 * `stockMaterialId`, each with every column of stock_movements and:
 * - `balance`: the sum of the Base Quantities up to and including it, the stock right after it (#231 P3);
 * - `position`: its place in the business timeline, from 1.
 * Both follow the timeline of `timelineOrder`, so a backdated fact takes its place by its Effective Date, and the balance
 * between a Reversal and the new Stock Movement of its correction is always the stock taken back. The window spans every
 * Stock Movement of the Stock Material, so a filter over the rows keeps each balance the whole ledger's: the ledger never
 * restarts at a new year (MSL-09; #235 start decision 4).
 * F013-T9 (#342 SQ1): and `negative_running_balance`, holding on the last Stock Movement of an Effective Date when the
 * balance after it is below nothing: the Negative Running Balance (คงเหลือติดลบย้อนหลัง, #332 P4, ADR 0006) is counted by
 * date, so the Reversal a correction records before its new Stock Movement, and a Stock Movement reversed on its own
 * date, mark nothing.
 */
export const stockLedgerOf = (stockMaterialId: string): string => stockLedgerOver('stock_movements', stockMaterialId);

// The ledger of `stockLedgerOf` over the relation `movements`, which holds the columns of stock_movements that the
// timeline reads. A function declaration, so that `stockLedgerOf` above keeps its place beside its description.
function stockLedgerOver(movements: string, stockMaterialId: string): string {
  return `(SELECT sl.*, sum(sl.base_quantity) OVER timeline AS balance, row_number() OVER timeline AS position,
           (sum(sl.base_quantity) OVER timeline < 0 AND lead(sl.effective_date) OVER timeline IS DISTINCT FROM sl.effective_date) AS negative_running_balance
    FROM ${movements} sl
    WHERE sl.stock_material_id = ${stockMaterialId}
    WINDOW timeline AS (ORDER BY ${timelineOrder('sl')}))`;
}

/**
 * F013-T9 (#342 SQ1, R4): what a write is about to do to stock, as SQL parameters: `reversed`, a uuid[] of the Stock
 * Movements it reverses, and the Stock Movements it records as three arrays of one length, `stockMaterialIds` (uuid[]),
 * `effectiveDates` (date[]) and `baseQuantities` (numeric[], signed).
 */
export interface PlannedStockMovementParams {
  reversed: string;
  stockMaterialIds: string;
  effectiveDates: string;
  baseQuantities: string;
}

// The Stock Movements as they will be once the write of `planned` is saved: those there are, a Reversal of each it
// reverses on that movement's Effective Date, and each it records, recorded now.
const stockMovementsAfter = ({ reversed, stockMaterialIds, effectiveDates, baseQuantities }: PlannedStockMovementParams): string =>
  `(SELECT id, stock_material_id, kind::text AS kind, effective_date, recorded_at, base_quantity FROM stock_movements
    UNION ALL
    SELECT gen_random_uuid(), rv.stock_material_id, 'REVERSAL', rv.effective_date, now(), -rv.base_quantity FROM stock_movements rv WHERE rv.id = ANY(${reversed})
    UNION ALL
    SELECT gen_random_uuid(), pl.stock_material_id, 'PLANNED', pl.effective_date, now(), pl.base_quantity
    FROM unnest(${stockMaterialIds}, ${effectiveDates}, ${baseQuantities}) AS pl (stock_material_id, effective_date, base_quantity))`;

/**
 * F013-T9 (#342 SQ1): a scalar subquery giving, as text, the first Effective Date that the write of `planned` would make
 * below nothing for the Stock Material whose id is the SQL expression `stockMaterialId`, or NULL when it makes none
 * (#332 Q10, Q18). A date counts when the ledger after the write marks it and the ledger now does not hold it below
 * nothing: the balance now on a date is the one after the last Stock Movement on or before it, so a date with no Stock
 * Movement yet takes the balance carried into it.
 */
export const firstNewNegativeRunningBalanceDateOf = (stockMaterialId: string, planned: PlannedStockMovementParams): string =>
  `(SELECT min(af.effective_date)::text
    FROM ${stockLedgerOver(stockMovementsAfter(planned), stockMaterialId)} af
    WHERE af.negative_running_balance
      AND NOT coalesce((SELECT nw.negative_running_balance FROM ${stockLedgerOf(stockMaterialId)} nw WHERE nw.effective_date <= af.effective_date ORDER BY nw.position DESC LIMIT 1), false))`;

/**
 * F013-T9 (#342 SQ1, R1): a scalar subquery giving the first Effective Date at which the Stock Material whose id is the
 * SQL expression `stockMaterialId` has a Negative Running Balance, as text, or NULL when it has none (#332 P4).
 */
export const firstNegativeRunningBalanceDateOf = (stockMaterialId: string): string =>
  `(SELECT min(nb.effective_date)::text FROM ${stockLedgerOf(stockMaterialId)} nb WHERE nb.negative_running_balance)`;

/**
 * F010-T4 (#235): SQL giving, as an integer, the Fiscal Year (ปีงบประมาณ) of the date expression `date`: the period from
 * 1 October to 30 September it falls in, named by the Buddhist-era year in which that period ends (#231 P3, MSL-11).
 * NULL for a NULL date. A Fiscal Year is worked out, never stored, and a new one moves no stock (MSL-09).
 */
export const fiscalYearOf = (date: string): string => `(extract(year FROM ${date})::int + CASE WHEN extract(month FROM ${date}) >= 10 THEN 544 ELSE 543 END)`;

/**
 * F010-T4 (#235): SQL aggregating, over the rows it is grouped on, the Fiscal Years of the date expression `date`, newest
 * first, each once, as an integer array. A row with no date, such as a Draft with no Received Date, gives none; no row
 * with a date gives an empty array, never NULL (#235 start decisions 1 and 2).
 */
export const fiscalYearsOf = (date: string): string =>
  `coalesce(array_agg(DISTINCT ${fiscalYearOf(date)} ORDER BY ${fiscalYearOf(date)} DESC) FILTER (WHERE ${date} IS NOT NULL), '{}')`;

/**
 * F010-T4 (#235): SQL holding when the date expression `date` falls in the Fiscal Year that the integer SQL expression
 * `fiscalYear` names, written as the range of dates from its 1 October to the next (#231 P3), the same period as
 * `fiscalYearOf`.
 */
export const inFiscalYear = (date: string, fiscalYear: string): string =>
  `(${date} >= make_date(${fiscalYear} - 544, 10, 1) AND ${date} < make_date(${fiscalYear} - 543, 10, 1))`;
