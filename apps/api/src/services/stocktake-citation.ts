import pg from 'pg';
import { joinUnitEntry } from './catalog-list-entries.ts';
import type { RefusalReason } from './refusal-reason.ts';
import { adjustmentLineInEffectCiting } from './stock-adjustment-joins.ts';
import type { InEffectStockAdjustment } from './stock-adjustment-read.service.ts';
import { joinStockMaterial } from './stock-material-joins.ts';
import { COUNTS, currentCount } from './stocktake-count-read.ts';

// F014-T6 (#398): the count an Adjustment Line cites (#392 Q9, Q14), and what the Adjustment Lines in effect make of a
// current count: Adjusted (ปรับยอดแล้ว) or Awaiting Adjustment (ยังไม่ได้ปรับยอด), read from them and never stored (Q13).

// Whether a cited count is the current one of its Stocktake Item, was replaced by a Recount, or was voided (Q11).
export type CitedCountState = 'CURRENT' | 'REPLACED' | 'VOIDED';

// A Count Revision an Adjustment Line cites, or names to cite.
export interface CitedCount {
  stocktake_round: { id: string; name: string };
  stocktake_item_id: string;
  stock_material: { id: string; name: string };
  state: CitedCountState;
  count_difference: string;
  // What is current of its Stocktake Item now, or null while Not Counted.
  current_count: { count_difference: string; base_unit: { unit_id: string; name: string } } | null;
  // The Stock Adjustment with the line in effect that cites it.
  in_effect_stock_adjustment: InEffectStockAdjustment | null;
}

/** The Count Revisions `countIds` as lines cite them, by id; an id of none, and the null of a line that cites none, is left out. */
export async function citedCountsOf(runner: pg.Pool | pg.PoolClient, countIds: (string | null)[]): Promise<Map<string, CitedCount>> {
  const res = await runner.query(
    `SELECT cr.id, json_build_object('id', r.id, 'name', r.name) AS stocktake_round, i.id AS stocktake_item_id, json_build_object('id', sm.id, 'name', sm.name) AS stock_material,
            CASE WHEN cr.is_voided THEN 'VOIDED' WHEN cr.id = cc.id THEN 'CURRENT' ELSE 'REPLACED' END AS state, trim_scale(cr.count_difference)::text AS count_difference,
            CASE WHEN cc.id IS NOT NULL
                 THEN json_build_object('count_difference', trim_scale(cc.count_difference)::text, 'base_unit', json_build_object('unit_id', bu.id, 'name', bu.name)) END AS current_count,
            CASE WHEN al.line_id IS NOT NULL
                 THEN json_build_object('stock_adjustment_id', al.stock_adjustment_id, 'adjustment_number', al.adjustment_number::text) END AS in_effect_stock_adjustment
     FROM (${COUNTS}) cr
     JOIN stocktake_items i ON i.id = cr.stocktake_item_id
     JOIN stocktake_rounds r ON r.id = i.stocktake_round_id
     ${joinStockMaterial('sm', 'i.stock_material_id')}
     LEFT JOIN LATERAL ${currentCount('i.id')} cc ON true
     LEFT ${joinUnitEntry('bu', 'cc.base_unit_id')}
     LEFT JOIN LATERAL ${adjustmentLineInEffectCiting('cr.id')} al ON true
     WHERE cr.id = ANY($1::uuid[])`,
    [countIds]
  );
  return new Map(res.rows.map(({ id, ...count }: any) => [id, count]));
}

/**
 * Why a line of the Stock Material `stockMaterialId` may not cite `count`, undefined for an id that names none, or null
 * when it may (#392 Q14; #398 R2): it is the current count of that Stock Material, ขาด or เกิน, and no line in effect cites
 * it. A Round is voided only without a count in effect, so a count of a voided Round is a voided one (R3).
 */
export const citationRefusalOf = (count: CitedCount | undefined, stockMaterialId: string): { message: string; reason: RefusalReason } | null => {
  if (count === undefined) {
    return { message: 'is not a count', reason: { code: 'UNKNOWN_COUNT' } };
  }
  if (count.stock_material.id !== stockMaterialId) {
    return { message: `is a count of another Stock Material, ${count.stock_material.name}`, reason: { code: 'COUNT_OF_ANOTHER_STOCK_MATERIAL', stock_material: count.stock_material } };
  }
  if (count.state === 'VOIDED') {
    return { message: 'is a voided count', reason: { code: 'COUNT_VOIDED', current_count: count.current_count } };
  }
  if (count.state === 'REPLACED') {
    // A Recount replaced it, so there is a current one.
    return { message: 'is a count that a Recount replaced', reason: { code: 'COUNT_NOT_CURRENT', current_count: count.current_count! } };
  }
  if (count.count_difference === '0') {
    return { message: 'is a count with no Count Difference', reason: { code: 'COUNT_WITHOUT_DIFFERENCE' } };
  }
  if (count.in_effect_stock_adjustment !== null) {
    return {
      message: `is a count that Stock Adjustment ${count.in_effect_stock_adjustment.adjustment_number} cites already`,
      reason: { code: 'COUNT_ALREADY_CITED', in_effect_stock_adjustment: count.in_effect_stock_adjustment },
    };
  }
  return null;
};

export type AdjustmentState = 'ADJUSTED' | 'AWAITING';

// Each state as SQL over the current count joined as `cc`, which is null for an Item Not Counted: that one has neither,
// as a count that is ตรง has.
const IS_ADJUSTED = `EXISTS ${adjustmentLineInEffectCiting('cc.id')}`;
export const IS_AWAITING_ADJUSTMENT = `(cc.count_difference <> 0 AND NOT ${IS_ADJUSTED})`;

// What the Items may be filtered by of it (#392 story 64): ยังไม่ได้ปรับยอด and ปรับยอดแล้ว.
export const ADJUSTMENT_FILTERS = { awaiting: IS_AWAITING_ADJUSTMENT, adjusted: IS_ADJUSTED } as const;
export type AdjustmentFilter = keyof typeof ADJUSTMENT_FILTERS;
export const ADJUSTMENT_FILTER_NAMES = Object.keys(ADJUSTMENT_FILTERS) as [AdjustmentFilter, ...AdjustmentFilter[]];

// What the Adjustment Lines in effect make of a Stocktake Item's current count.
export interface CountAdjustment {
  // Null for a count that is ตรง, and for an Item Not Counted.
  adjustment_state: AdjustmentState | null;
  // While Adjusted: the Stock Adjustment, and what it adjusted, signed by its direction, in the Base Unit.
  stock_adjustment: (InEffectStockAdjustment & { base_quantity: string; base_unit: { unit_id: string; name: string } }) | null;
}

/** The CountAdjustment of each of the Stocktake Items `itemIds`, by Item. */
export async function countAdjustmentsOf(runner: pg.Pool | pg.PoolClient, itemIds: string[]): Promise<Map<string, CountAdjustment>> {
  const res = await runner.query(
    `SELECT i.id, CASE WHEN ${IS_ADJUSTED} THEN 'ADJUSTED' WHEN ${IS_AWAITING_ADJUSTMENT} THEN 'AWAITING' END AS adjustment_state,
            CASE WHEN al.line_id IS NOT NULL
                 THEN json_build_object('stock_adjustment_id', al.stock_adjustment_id, 'adjustment_number', al.adjustment_number::text, 'base_quantity', trim_scale(al.base_quantity)::text,
                                        'base_unit', json_build_object('unit_id', bu.id, 'name', bu.name)) END AS stock_adjustment
     FROM unnest($1::uuid[]) AS i (id)
     LEFT JOIN LATERAL ${currentCount('i.id')} cc ON true
     LEFT JOIN LATERAL ${adjustmentLineInEffectCiting('cc.id')} al ON true
     LEFT ${joinUnitEntry('bu', 'al.base_unit_id')}`,
    [itemIds]
  );
  return new Map(res.rows.map(({ id, ...adjustment }: any) => [id, adjustment]));
}
