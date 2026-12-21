// F013-T7 (#339 R12): what the Issue Correction form (แก้ไขรายการที่บันทึกผิด) reads, in the caller's snapshot: the
// Material Issue as it is, each line with what came back and the Material Returns in effect holding it, the Stock
// Materials it may take, and each Requested Item a line may be added for.
import pg from 'pg';
import { joinUnitEntry } from './catalog-list-entries.ts';
import { issueFormRowsOf, type IssueContextStockMaterial } from './material-issue-form-rows.ts';
import { materialRequestForIssue, requestedItemsForIssue } from './material-request-issuable.ts';
import type { RequestedItemState } from './material-request-state.ts';
import { returnsOfIssueLines, type InEffectMaterialReturn } from './material-return-read.service.ts';
import { requestableMaterialForDecision, type RequestableMaterialForDecision } from './requestable-material-for-decision.ts';
import { joinStockMaterial } from './stock-material-joins.ts';

type Named = { id: string; name: string };

// An Issue Line as the form shows it, by position, voided ones too: what it holds, the Base Quantity its Material
// Returns in effect took back with each of them, and, while in effect, the Stock Materials it may take: its own and
// every current Compatible Stock Material of its Requestable Material, Inactive or not, by name (MC-14).
export interface IssueCorrectionContextLine {
  id: string;
  position: number;
  requested_item_id: string;
  is_voided: boolean;
  stock_material: Named;
  unit: Named;
  quantity: string;
  base_unit: Named;
  conversion_factor: string;
  base_quantity: string;
  request_unit_quantity: string;
  request_unit_conversion_factor: string;
  returned: string;
  held_by: (InEffectMaterialReturn & { return_date: string })[];
  choices: IssueContextStockMaterial[];
}

// A Requested Item with an Allowed Quantity, which an added line may hand out against (SQ6), quantities in its Request
// Unit, with every current Compatible Stock Material by name.
export interface IssueCorrectionContextItem {
  id: string;
  position: number;
  requestable_material: { name: string; whole_number_only: boolean };
  request_unit: { unit_id: string; name: string };
  requested_quantity: string;
  allowed_quantity: string;
  issued_quantity: string;
  remaining_to_issue: string | null;
  state: RequestedItemState;
  stock_materials: IssueContextStockMaterial[];
}

export interface IssueCorrectionContext {
  material_issue_id: string;
  issue_number: string;
  version: number;
  issue_date: string;
  recipient_name: string | null;
  note: string | null;
  material_request_id: string;
  request_number: string;
  request_date: string;
  today: string;
  lines: IssueCorrectionContextLine[];
  requested_items: IssueCorrectionContextItem[];
}

/**
 * The form of the Material Issue `id`, which is not voided, at `version`, of the Material Request `requestId`.
 */
export async function issueCorrectionContextIn(client: pg.PoolClient, id: string, version: number, requestId: string, today: string): Promise<IssueCorrectionContext> {
  const header = (
    await client.query('SELECT issue_number::text AS issue_number, issue_date::text AS issue_date, recipient_name, note FROM material_issues WHERE id = $1', [id])
  ).rows[0];
  const recorded = (
    await client.query(
      `SELECT l.id, l.position, l.requested_item_id, l.is_voided,
              json_build_object('id', sm.id, 'name', sm.name) AS stock_material,
              json_build_object('id', u.id, 'name', u.name) AS unit, trim_scale(l.quantity)::text AS quantity,
              json_build_object('id', bu.id, 'name', bu.name) AS base_unit, trim_scale(l.conversion_factor)::text AS conversion_factor,
              trim_scale(l.base_quantity)::text AS base_quantity, trim_scale(l.request_unit_quantity)::text AS request_unit_quantity,
              trim_scale(l.request_unit_conversion_factor)::text AS request_unit_conversion_factor
       FROM material_issue_lines l
       ${joinStockMaterial('sm', 'l.stock_material_id')}
       ${joinUnitEntry('u', 'l.unit_id')}
       ${joinUnitEntry('bu', 'l.base_unit_id')}
       WHERE l.material_issue_id = $1
       ORDER BY l.position`,
      [id]
    )
  ).rows;
  const request = (await materialRequestForIssue(client, requestId))!;
  const items = await requestedItemsForIssue(client, requestId);
  const itemOf = new Map(items.map((item) => [item.id, item]));
  const requestables = new Map<string, RequestableMaterialForDecision>();
  for (const requestableId of new Set(items.map(({ requestable_material_id: found }) => found))) {
    requestables.set(requestableId, await requestableMaterialForDecision(client, requestableId));
  }
  const returns = await returnsOfIssueLines(
    client,
    recorded.map(({ id: lineId }) => lineId)
  );
  const rows = await issueFormRowsOf(client, [
    ...new Set([...recorded.map(({ stock_material: material }) => material.id as string), ...[...requestables.values()].flatMap(({ compatible_stock_material_ids: ids }) => ids)]),
  ]);
  // The Stock Materials `requestedItemId` may take by name, `own` too when given, each with what its current Decision
  // plans of it.
  const choicesOf = (requestedItemId: string, own: string | null): IssueContextStockMaterial[] => {
    const item = itemOf.get(requestedItemId)!;
    const { compatible_stock_material_ids: compatible } = requestables.get(item.requestable_material_id)!;
    const planned = new Map(item.planned_allocations.map(({ stock_material_id: found, quantity }) => [found, quantity]));
    return rows.ids
      .filter((found) => found === own || compatible.includes(found))
      .map((found) => rows.rowOf(item.request_unit.unit_id, compatible, found, planned.get(found) ?? null));
  };

  return {
    material_issue_id: id,
    issue_number: header.issue_number,
    version,
    issue_date: header.issue_date,
    recipient_name: header.recipient_name,
    note: header.note,
    material_request_id: requestId,
    request_number: request.request_number,
    request_date: request.request_date,
    today,
    lines: recorded.map((line) => {
      const { returned, holders } = returns.get(line.id)!;
      return { ...line, returned, held_by: holders, choices: line.is_voided ? [] : choicesOf(line.requested_item_id, line.stock_material.id) };
    }),
    requested_items: items
      .filter(({ allowed_quantity: allowed }) => allowed !== null)
      .map((item) => {
        const requestable = requestables.get(item.requestable_material_id)!;
        return {
          id: item.id,
          position: item.position,
          requestable_material: { name: requestable.name, whole_number_only: requestable.whole_number_only },
          request_unit: item.request_unit,
          requested_quantity: item.requested_quantity,
          allowed_quantity: item.allowed_quantity!,
          issued_quantity: item.issued_quantity,
          remaining_to_issue: item.remaining_to_issue,
          state: item.state,
          stock_materials: choicesOf(item.id, null),
        };
      }),
  };
}
