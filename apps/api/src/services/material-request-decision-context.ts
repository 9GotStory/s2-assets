import type pg from 'pg';
import { joinUnitEntry } from './catalog-list-entries.ts';
import { awaitingIssue } from './material-request-awaiting-issue.ts';
import { currentDecision, requestedItemState, type RequestedItemState } from './material-request-state.ts';
import { requestableMaterialForDecision } from './requestable-material-for-decision.ts';
import { NotFoundError } from './service-errors.ts';
import { stockFiguresOfStockMaterials, stockMaterialSummariesOf, type StockFigures } from './stock-material-read.service.ts';

// F011-T2 (#272): one current Compatible Stock Material as the decide form offers it (#270 P6, Q5): its name and status
// now, its Base Unit, and how it counts the Request Unit, or null when it does not (#272 start decision SQ4). F011-T3
// (#273): and its stock as the Stock Material page shows it (#270 Q6, Q20): never "0" while it has no Stock Movement.
// F011-T5 (#275): and its Awaiting Issue beside it, never subtracted from it (Q15).
export interface DecisionContextStockMaterial extends StockFigures {
  stock_material_id: string;
  name: string;
  is_active: boolean;
  base_unit: { unit_id: string; name: string };
  request_unit: { conversion_factor: string | null; whole_number_only: boolean; is_active: boolean } | null;
  // รอจ่าย in the Base Unit without the Requested Item in hand, a decimal string without trailing zeros, "0" when
  // nothing awaits (#275 start decision SQ3).
  awaiting_issue: string;
}

// F011-T2 (#272): what the decide form reads (R10): the Material Request's version, the Requested Item, its Requestable
// Material and its current Compatible Stock Materials by name, with their stock from F011-T3. F011-T4 (#274 R10): the
// current Decision's reason and Planned Allocations, from which the revise form starts; null while it has none.
export interface DecisionContext {
  material_request_id: string;
  version: number;
  requested_item: { id: string; position: number; requested_quantity: string; request_unit: { unit_id: string; name: string }; state: RequestedItemState };
  requestable_material: { id: string; name: string; whole_number_only: boolean };
  compatible_stock_materials: DecisionContextStockMaterial[];
  decision: { reason: string | null; planned_allocations: DecisionContextPlannedEntry[] } | null;
}

// F011-T4 (#274): one Planned Allocation of a Decision as stored: its Stock Material and its quantity in the Request Unit.
export interface PlannedEntry {
  stock_material_id: string;
  quantity: string;
}

// F011-T6 (#276 SQ1, SQ2): a Planned Allocation of the current Decision as the revise form shows it: with its Stock
// Material's name and status now, and whether it is still a current Compatible Stock Material, so that a row that is
// not, which has no place among the Compatible Stock Materials, still shows as "เลิกแล้ว" (P10).
export interface DecisionContextPlannedEntry extends PlannedEntry {
  name: string;
  is_active: boolean;
  is_compatible: boolean;
}

/**
 * F011-T4 (#274): the current Decision of the Requested Item `itemId`, null while it has none: its number, its reason and
 * its Planned Allocations, none for ไม่ให้จ่าย. The decide form starts a revise from it (R10), and a revise reads it after
 * the Material Request lock to refuse one that changes nothing (start decision SQ3).
 */
export const currentDecisionOf = async (
  client: pg.PoolClient,
  itemId: string
): Promise<{ number: number; reason: string | null; planned_allocations: PlannedEntry[] } | null> => {
  // One row per Planned Allocation, or one row with no Stock Material for ไม่ให้จ่าย.
  const res = await client.query(
    `SELECT d.number, d.reason, pa.stock_material_id, trim_scale(pa.quantity)::text AS quantity
     FROM requested_items i
     JOIN requested_item_decisions d ON d.id = ${currentDecision('i')}
     LEFT JOIN planned_allocations pa ON pa.decision_id = d.id
     WHERE i.id = $1
     ORDER BY pa.stock_material_id`,
    [itemId]
  );
  if (res.rows.length === 0) {
    return null;
  }
  return {
    number: res.rows[0].number,
    reason: res.rows[0].reason,
    planned_allocations: res.rows.filter(({ stock_material_id }) => stock_material_id !== null).map(({ stock_material_id, quantity }) => ({ stock_material_id, quantity })),
  };
};

/**
 * F011-T5 (#275): the Awaiting Issue of each Stock Material of `stockMaterialBaseUnits` in the Base Unit named beside
 * it, by id, leaving out the Requested Item `itemId` (#270 P3, P6; start decision SQ2).
 */
const awaitingIssueOf = async (
  client: pg.PoolClient,
  stockMaterialBaseUnits: { stock_material_id: string; base_unit_id: string }[],
  itemId: string
): Promise<Map<string, string>> => {
  const res = await client.query(
    `SELECT b.stock_material_id, trim_scale(${awaitingIssue('b.stock_material_id', 'b.base_unit_id', '$3::uuid')})::text AS awaiting_issue
     FROM unnest($1::uuid[], $2::uuid[]) AS b(stock_material_id, base_unit_id)`,
    [stockMaterialBaseUnits.map(({ stock_material_id }) => stock_material_id), stockMaterialBaseUnits.map(({ base_unit_id }) => base_unit_id), itemId]
  );
  return new Map(res.rows.map(({ stock_material_id, awaiting_issue }) => [stock_material_id, awaiting_issue]));
};

/**
 * The decision-context of the Requested Item `itemId` of the Material Request `requestId`, as `client` reads it in the
 * caller's snapshot, refused as the decide refuses one that does not exist (#270 P5).
 */
export async function decisionContextIn(client: pg.PoolClient, requestId: string, itemId: string): Promise<DecisionContext> {
  const request = await client.query('SELECT m.version FROM material_requests m WHERE m.id = $1', [requestId]);
  if (request.rows.length === 0) {
    throw new NotFoundError('Material Request not found');
  }
  const items = await client.query(
    `SELECT i.id, i.position, trim_scale(i.requested_quantity)::text AS requested_quantity, i.request_unit_id, ru.name AS request_unit_name,
            i.requestable_material_id, ${requestedItemState('i')} AS state
     FROM requested_items i
     ${joinUnitEntry('ru', 'i.request_unit_id')}
     WHERE i.id = $1 AND i.material_request_id = $2`,
    [itemId, requestId]
  );
  const item = items.rows[0];
  if (!item) {
    throw new NotFoundError('Requested Item not found');
  }
  const requestable = await requestableMaterialForDecision(client, item.requestable_material_id);
  const stockMaterials = await stockMaterialSummariesOf(client, requestable.compatible_stock_material_ids);
  const figures = await stockFiguresOfStockMaterials(client, requestable.compatible_stock_material_ids);
  const baseUnits = new Map(stockMaterials.map(({ stock_material_id, units }) => [stock_material_id, units.find(({ is_base }) => is_base)!]));
  const awaiting = await awaitingIssueOf(
    client,
    [...baseUnits].map(([stock_material_id, { unit_id }]) => ({ stock_material_id, base_unit_id: unit_id })),
    itemId
  );
  const decision = await currentDecisionOf(client, itemId);
  return {
    material_request_id: requestId,
    version: request.rows[0].version,
    requested_item: {
      id: item.id,
      position: item.position,
      requested_quantity: item.requested_quantity,
      request_unit: { unit_id: item.request_unit_id, name: item.request_unit_name },
      state: item.state,
    },
    requestable_material: { id: item.requestable_material_id, name: requestable.name, whole_number_only: requestable.whole_number_only },
    compatible_stock_materials: stockMaterials.map(({ stock_material_id, name, is_active, units }) => {
      const base = baseUnits.get(stock_material_id)!;
      const unit = units.find(({ unit_id }) => unit_id === item.request_unit_id);
      // Both reads see one snapshot (context()'s REPEATABLE READ), so each Stock Material has its figures; one missing
      // fails the read here rather than answering a row without its stock.
      const { current_stock, has_stock_movement, low_stock } = figures.get(stock_material_id)!;
      return {
        stock_material_id,
        name,
        is_active,
        base_unit: { unit_id: base.unit_id, name: base.name },
        request_unit: unit ? { conversion_factor: unit.conversion_factor, whole_number_only: unit.whole_number_only, is_active: unit.is_active } : null,
        current_stock,
        has_stock_movement,
        low_stock,
        awaiting_issue: awaiting.get(stock_material_id)!,
      };
    }),
    decision:
      decision === null
        ? null
        : { reason: decision.reason, planned_allocations: await plannedEntriesOf(client, decision.planned_allocations, requestable.compatible_stock_material_ids) },
  };
}

/**
 * F011-T6 (#276 SQ1, SQ2): each row of the current Decision's plan `planned` with its Stock Material's name and status
 * now, an ended one's included, read in the same snapshot as the current Compatible Stock Materials `compatibleIds`, and
 * whether it is still one of them.
 */
async function plannedEntriesOf(client: pg.PoolClient, planned: PlannedEntry[], compatibleIds: string[]): Promise<DecisionContextPlannedEntry[]> {
  const summaries = new Map((await stockMaterialSummariesOf(client, planned.map(({ stock_material_id }) => stock_material_id))).map((summary) => [summary.stock_material_id, summary]));
  return planned.map((entry) => {
    const { name, is_active } = summaries.get(entry.stock_material_id)!;
    return { ...entry, name, is_active, is_compatible: compatibleIds.includes(entry.stock_material_id) };
  });
}
