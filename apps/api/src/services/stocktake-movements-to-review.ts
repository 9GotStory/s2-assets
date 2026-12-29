import pg from 'pg';
import { movementsToReviewOf, timelineOrder } from './current-stock.ts';
import { joinStockMovementSource, sourcedStockMovementColumns, sourcedStockMovementOf, type SourcedStockMovementRow } from './stock-movements.ts';

// F014-T5 (#397, #392 Q10): one Movement to Review (รายการเคลื่อนไหวที่ต้องตรวจสอบ), dated on the day of the count (วันเดียวกับที่นับ)
// or before it (ย้อนหลัง).
export interface MovementToReview extends SourcedStockMovementRow {
  timing: 'SAME_DAY' | 'BACKDATED';
}

export interface MovementsToReview {
  // In the order of the business timeline.
  items: MovementToReview[];
  // Their signed sum in the Base Unit, '0' with none.
  base_quantity: string;
}

/**
 * The Movements to Review of the Count Revision `countId`, none for an Item Not Counted, where it is undefined. The id of a
 * Material Issue, a Material Return and a Replacement is given only when `mayViewMaterialRequests`, as in the ledger.
 */
export async function movementsToReviewOfCount(
  runner: pg.Pool | pg.PoolClient,
  countId: string | undefined,
  { mayViewMaterialRequests }: { mayViewMaterialRequests: boolean }
): Promise<MovementsToReview> {
  const res = await runner.query(
    `SELECT ${sourcedStockMovementColumns('tr')}, tr.timing, trim_scale(sum(tr.base_quantity) OVER ())::text AS sum_of_all
     FROM stocktake_count_revisions cr
     JOIN stocktake_items i ON i.id = cr.stocktake_item_id
     CROSS JOIN LATERAL ${movementsToReviewOf('i.stock_material_id', 'cr')} tr
     ${joinStockMovementSource('tr')}
     WHERE cr.id = $1
     ORDER BY ${timelineOrder('tr')}`,
    [countId ?? null]
  );
  return {
    items: res.rows.map((row: any) => ({ ...sourcedStockMovementOf(row, { mayViewMaterialRequests }), timing: row.timing })),
    base_quantity: res.rows[0]?.sum_of_all ?? '0',
  };
}
