import type pg from 'pg';
import { ISSUABLE_STATES, currentDecision, requestedItemState } from './material-request-state.ts';

// F011-T6 (#276): the read the Requestable Material and Stock Material modules ask the Material Request module through
// for how many Requested Items plan a Stock Material, shown before a Supply Officer ends a Compatible Stock Material or
// makes a Stock Material Inactive (#270 P3, P10, Q18; CODING_STANDARDS, "A derived condition has one SQL source" and "A
// feature's code gets its own files"). F012-T6 (#310 R9): those that still have Remaining-to-Issue, ให้จ่าย and
// จ่ายบางส่วน (#304 Q25). A leaf of the Material Request module: it imports only its own state SQL and pg's types.

/**
 * How many Requested Items that are ให้จ่าย or จ่ายบางส่วน have a current Decision with a Planned Allocation of each of
 * the Stock Materials `stockMaterialIds`, by id, 0 for one that none plans: those of the Requestable Material
 * `requestableMaterialId`, or of every Requestable Material when it is null (#276 start reading R1–R4). A Planned
 * Allocation names its Stock Material once in a Decision, so each counts one Requested Item. It takes no lock; the
 * page reads it as a fact of the moment (#276 start decision SQ4).
 */
export async function allowedRequestedItemCounts(
  db: pg.Pool | pg.PoolClient,
  stockMaterialIds: string[],
  requestableMaterialId: string | null
): Promise<Map<string, number>> {
  const res = await db.query(
    `SELECT s.id AS stock_material_id,
            (SELECT count(*)::int
             FROM requested_items i
             JOIN planned_allocations pa ON pa.decision_id = ${currentDecision('i')}
             WHERE pa.stock_material_id = s.id AND ($2::uuid IS NULL OR i.requestable_material_id = $2::uuid) AND ${requestedItemState('i')} = ANY($3::text[])) AS n
     FROM unnest($1::uuid[]) AS s(id)`,
    [stockMaterialIds, requestableMaterialId, ISSUABLE_STATES]
  );
  return new Map(res.rows.map(({ stock_material_id, n }: any) => [stock_material_id, n]));
}
