import pg from 'pg';
import type { CapabilityService } from './capability.service.ts';
import { joinUnitEntry } from './catalog-list-entries.ts';
import { issuedQuantity } from './material-issue-issued-quantity.ts';
import { hasIssueLineInEffect, issueLineIdsOfRequestedItem, joinMaterialIssue } from './material-issue-joins.ts';
import { materialIssuesOfMaterialRequest, type MaterialIssueDetail, type RequesterMaterialIssue } from './material-issue-read.service.ts';
import {
  CANCELLABLE_STATES,
  currentDecision,
  decisionAllowedQuantity,
  decisionPartiallyAllowed,
  ISSUABLE_STATES,
  isRevisable,
  materialRequestState,
  remainderCancelled,
  remainingToIssue,
  requestedItemState,
  type MaterialRequestState,
  type RequestedItemState,
} from './material-request-state.ts';
import { currentlyCompatible } from './requestable-material-for-decision.ts';
import { requestableMaterialNamesOf } from './requestable-material-read.service.ts';
import { rollbackQuietly } from './retryable-write.ts';
import { joinMaterialReturn } from './material-return-joins.ts';
import { materialReturnsOfMaterialRequest, type MaterialReturnDetail, type RequesterMaterialReturn } from './material-return-read.service.ts';
import { returnedQuantity, returnLineIdsOfIssueLines } from './material-return-returned.ts';
import { joinReplacement } from './replacement-joins.ts';
import { replacementsOfMaterialRequest, type ReplacementDetail, type RequesterReplacement } from './replacement-read.service.ts';
import { replacedQuantity } from './replacement-replaced.ts';
import { joinStockMaterial } from './stock-material-joins.ts';

// One row of "คำขอของฉัน" and of "คำขอเบิก" (#202 Q19; #208 start decision 3).
export interface MaterialRequestRow {
  id: string;
  request_number: string;
  requested_by: string;
  requested_by_username: string;
  recorded_at: string;
  state: MaterialRequestState;
  requested_item_count: number;
}

export interface MaterialRequestListFilters {
  // Only the Material Requests this user created ("คำขอของฉัน"); every person's when left out ("คำขอเบิก", Q4).
  requestedBy?: string;
  // Only Material Requests in this state; every state when left out (Q19).
  state?: MaterialRequestState;
  limit: number;
  offset: number;
}

export interface MaterialRequestList {
  items: MaterialRequestRow[];
  limit: number;
  offset: number;
  total_count: number;
  has_more: boolean;
}

// A Requested Item on the Material Request page: its Requestable Material and Request Unit under their names now
// (#206 start decision 3), the Request Unit the one it recorded (P3), and T5's Cancel facts (P4).
export interface RequestedItem {
  id: string;
  position: number;
  requestable_material_id: string;
  requestable_material_name: string;
  requested_quantity: string;
  request_unit: { unit_id: string; name: string };
  note: string | null;
  state: RequestedItemState;
  cancelled_by: string | null;
  cancelled_by_username: string | null;
  cancelled_at: string | null;
  cancel_note: string | null;
  // Whether the page offers its Cancel (P9): while it can be Cancelled (#270 Q14), to its Requester holding
  // material-request:create (#207 start decision 2, #208).
  can_cancel: boolean;
  // F011-T1 (#270 P6): whether the page offers "พิจารณา": while it is Pending, to a holder of material-request:decide.
  can_decide: boolean;
  // F011-T4 (#270 P6, Q13): whether the page offers "แก้ผลการพิจารณา": while it is ให้จ่าย or ไม่ให้จ่าย, to a holder of
  // material-request:decide. F012-T4 and T5 (#304 Q15, Q17): also จ่ายบางส่วน and จ่ายเสร็จแล้ว, unless its remainder
  // was Cancelled.
  can_revise: boolean;
  // Its current Decision, the one with the highest number, or null while it has none (#270 P1, P6, Q19).
  decision: Decision | null;
  // F012-T1 (#304 P4, P8): จ่ายแล้ว, "0" before anything is issued, and ค้างจ่าย, null while it is Pending, ไม่ให้จ่าย or
  // Cancelled; both in the Request Unit, for everyone who reads the page, the Requester included.
  issued_quantity: string;
  remaining_to_issue: string | null;
  // F013-T1 (#333 R9, #332 P4): คืนแล้ว, what came back of it on Return Lines in effect, in the Request Unit by each Issue
  // Line's factor, "0" when nothing did; for everyone who reads the page, the Requester included (MRQ-38, Q5).
  returned_quantity: string;
  // F013-T5 (#337 R11, #332 P4): ทดแทนแล้ว, what was handed out in place of what came back Unusable on Replacement Lines
  // in effect, in the Request Unit, "0" when nothing was; for everyone who reads the page, the Requester included
  // (MRQ-40, ADR 0007).
  replaced_quantity: string;
  // F012-T5 (#304 Q15, Q17; #309 R2): whether its remainder was Cancelled (ยกเลิกส่วนที่เหลือ): it is จ่ายเสร็จแล้ว with
  // ค้างจ่าย 0; for everyone who reads the page, the Requester included.
  is_remainder_cancelled: boolean;
  // F011-T4 (#270 P6, Q19): for a holder of material-request:view, every Decision before the current one, newest first;
  // for anyone else the key is absent.
  earlier_decisions?: Decision[];
  // F011-T6 (#276 SQ1): for a holder of material-request:view, whether it is ให้จ่าย or จ่ายบางส่วน (#310 SQ1) with a row of its current Decision
  // whose Compatible Stock Material was ended or whose Stock Material is Inactive, so that the Supply Officer knows to
  // revise it (Q18, P10); for anyone else the key is absent.
  has_plan_warning?: boolean;
}

// F011-T1 (#270 P6, Q19): a Requested Item's Decision as everyone who reads the page sees it: its number, its reason,
// who made it and when. F011-T2 (#272): its Allowed Quantity in the Request Unit, null for ไม่ให้จ่าย, whether it is
// ให้จ่ายบางส่วน, and for a holder of material-request:view its Planned Allocations; for anyone else the key is absent
// (P6). F011-T4 (#274): an earlier Decision in the same shape.
export interface Decision {
  number: number;
  allowed_quantity: string | null;
  is_partial: boolean;
  reason: string | null;
  decided_by: string;
  decided_by_username: string;
  decided_at: string;
  planned_allocations?: PlannedAllocation[];
}

// F011-T2 (#272): one Planned Allocation (วัสดุที่จะจ่าย) as a viewer reads it: its Stock Material under its name now, its
// quantity in the Request Unit, and the Conversion Snapshot of that Unit (the Base Unit under its name now and the
// factor then) with the Base Quantity (#270 P2, P6). F011-T6 (#276 SQ1): and, from today's catalog, whether its Stock
// Material is active and whether it is still a current Compatible Stock Material of the Requested Item's Requestable
// Material (P10).
export interface PlannedAllocation {
  stock_material: { id: string; name: string; is_active: boolean };
  quantity: string;
  base_unit: { unit_id: string; name: string };
  conversion_factor: string;
  base_quantity: string;
  is_compatible: boolean;
}

// Who reads a Material Request's page, for what it offers them: `mayCancelAs`, the user who may Cancel if they created
// it (the caller when they hold material-request:create, otherwise null; #207 start decision 2, #208), `mayDecide`,
// whether the caller holds material-request:decide (F011-T1, #270 P6), and `mayViewPlan`, whether they hold
// material-request:view and so read the Planned Allocations (F011-T2, P6) and every fact of each Material Issue (F012-T2,
// #306 R3).
export interface MaterialRequestViewer {
  mayCancelAs: string | null;
  mayDecide: boolean;
  mayViewPlan: boolean;
  // F012-T1 (#304 P8): whether the caller holds material-issue:record.
  mayIssue: boolean;
}

/** The viewer `caller` is, for every route that answers the Material Request's page: its read and the decide. */
export const viewerOf = async (capabilities: Pick<CapabilityService, 'hasCapability'>, caller: string): Promise<MaterialRequestViewer> => ({
  mayCancelAs: (await capabilities.hasCapability(caller, 'material-request:create')) ? caller : null,
  mayDecide: await capabilities.hasCapability(caller, 'material-request:decide'),
  mayViewPlan: await capabilities.hasCapability(caller, 'material-request:view'),
  mayIssue: await capabilities.hasCapability(caller, 'material-issue:record'),
});

// One entry of a Material Request's history: created, one of T5's Cancels with the Requested Items it cancelled, or a
// Requested Item decided (F011-T1, #270 P9) or its Decision revised (F011-T4) naming it. F012-T1 (#304 P10): a Material
// Issue with the Requested Items it handed out for, and its Issue Number, null for every other kind.
export interface MaterialRequestHistoryEntry {
  version: number;
  kind:
    | 'CREATED'
    | 'REQUESTED_ITEM_CANCELLED'
    | 'MATERIAL_REQUEST_CANCELLED'
    | 'REQUESTED_ITEM_DECIDED'
    | 'DECISION_REVISED'
    | 'MATERIAL_ISSUED'
    | 'MATERIAL_RETURNED'
    | 'MATERIAL_RETURN_VOIDED'
    | 'REPLACEMENT_ISSUED'
    | 'REPLACEMENT_VOIDED';
  requested_item_ids: string[] | null;
  issue_number: string | null;
  // F013-T1 (#333 R9, #332 P9): a Material Return's Return Number, of its record or (F013-T4, #336 R8) its void; null for
  // every other kind.
  return_number: string | null;
  // F013-T5 (#337 R6, R8): a Replacement's Replacement Number, of its record or its void; null for every other kind.
  replacement_number: string | null;
  note: string | null;
  recorded_by: string;
  recorded_by_username: string;
  recorded_at: string;
}

export interface MaterialRequestDetail {
  id: string;
  request_number: string;
  requested_by: string;
  requested_by_username: string;
  recorded_at: string;
  note: string | null;
  version: number;
  state: MaterialRequestState;
  // Whether the page offers Cancelling every Requested Item that can be Cancelled (P9): while any can, to its Requester
  // holding material-request:create (#207 start decision 2, #208; #270 Q14).
  can_cancel: boolean;
  // F012-T1 (#304 P8): whether the page offers "จ่ายวัสดุ": while a Requested Item has Remaining-to-Issue, to a holder of
  // material-issue:record, the Requester among them when they hold it (Q5).
  can_issue: boolean;
  // F013-T1 (#333 R9): whether the page offers "รับคืนวัสดุ": while it has an Issue Line in effect, to a holder of
  // material-issue:record (#332 Q17, Q19).
  can_return: boolean;
  // In the order asked.
  requested_items: RequestedItem[];
  // Oldest first.
  history: MaterialRequestHistoryEntry[];
  // F012-T2 (#306 R3): its Material Issues, oldest first: each as its page reads for a holder of material-request:view,
  // and only the Requester's part of each for anyone else (#304 Q21).
  material_issues: MaterialIssueDetail[] | RequesterMaterialIssue[];
  // F013-T1 (#333 R9): its Material Returns, oldest first: as the office reads them for a holder of material-request:view,
  // and only the Requester's part of each for anyone else (#332 Q5, story 25).
  material_returns: MaterialReturnDetail[] | RequesterMaterialReturn[];
  // F013-T5 (#337 R11): its Replacements, oldest first: as the office reads them for a holder of material-request:view,
  // and only the Requester's part of each for anyone else (SQ6).
  replacements: ReplacementDetail[] | RequesterReplacement[];
}

const isoOrNull = (value: Date | string | null): string | null => (value === null ? null : new Date(value).toISOString());

/** F009-T4 (#206): the reads of the Material Requests: "คำขอของฉัน" and a Material Request's page (#202 Q19). */
export class MaterialRequestReadService {
  private readonly db: pg.Pool | any;

  constructor(options: { db: pg.Pool | any }) {
    this.db = options.db;
  }

  /**
   * A page of the Material Requests that pass the filters, newest first, with how many do. The sequence makes the
   * Request Number unique, so the order needs no tiebreak.
   */
  async list(filters: MaterialRequestListFilters): Promise<MaterialRequestList> {
    const params: unknown[] = [];
    const conditions = ['true'];
    if (filters.requestedBy !== undefined) {
      params.push(filters.requestedBy);
      conditions.push(`m.requested_by = $${params.length}`);
    }
    if (filters.state !== undefined) {
      params.push(filters.state);
      conditions.push(`${materialRequestState('m')} = $${params.length}`);
    }
    const values = [...params, filters.limit, filters.offset];
    // The count joins the page, so a page past the end still says how many Material Requests pass.
    const res = await this.db.query(
      `WITH filtered AS (
         SELECT m.id, m.request_number, m.requested_by, u.username AS requested_by_username, m.recorded_at, ${materialRequestState('m')} AS state,
                (SELECT count(*)::int FROM requested_items i WHERE i.material_request_id = m.id) AS requested_item_count
         FROM material_requests m
         JOIN users u ON u.id = m.requested_by
         WHERE ${conditions.join(' AND ')}
       ),
       counted AS (SELECT count(*)::int AS total_count FROM filtered),
       paged AS (
         SELECT * FROM filtered
         ORDER BY request_number DESC
         LIMIT $${values.length - 1} OFFSET $${values.length}
       )
       SELECT p.id, p.request_number::text, p.requested_by, p.requested_by_username, p.recorded_at, p.state, p.requested_item_count, c.total_count
       FROM counted c
       LEFT JOIN paged p ON true
       ORDER BY p.request_number DESC`,
      values
    );
    const totalCount: number = res.rows[0].total_count;
    const items = res.rows
      .filter((row: any) => row.id !== null)
      .map((row: any) => ({
        id: row.id,
        request_number: row.request_number,
        requested_by: row.requested_by,
        requested_by_username: row.requested_by_username,
        recorded_at: new Date(row.recorded_at).toISOString(),
        state: row.state,
        requested_item_count: row.requested_item_count,
      }));
    return { items, limit: filters.limit, offset: filters.offset, total_count: totalCount, has_more: filters.offset + items.length < totalCount };
  }

  /**
   * A Material Request with its Requested Items and history, or null when there is none. Its reads share one snapshot,
   * so a Cancel or a Decision committed meanwhile shows on all of them or none (#206 review decision 1, F009-T5), as
   * `viewer` reads it.
   */
  async read(id: string, viewer: MaterialRequestViewer): Promise<MaterialRequestDetail | null> {
    const client: pg.PoolClient = await this.db.connect();
    try {
      await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const detail = await materialRequestDetailIn(client, id, viewer);
      await client.query('COMMIT');
      return detail;
    } catch (err) {
      await rollbackQuietly(client);
      throw err;
    } finally {
      client.release();
    }
  }
}

/**
 * The Material Request page as `client` reads it for `viewer`, or null when there is none: `read` in its own snapshot,
 * and a decide in its transaction, whose answer it is (F011-T1, #270 API contracts).
 */
// The columns of the Decision joined as `d`, of the Requested Item joined as `i`, made by the user joined as `du`, as a
// DecisionRow reads them: the current Decision's (#270 P1, P3) and an earlier one's (F011-T4) alike.
const DECISION_COLUMNS = `d.id AS decision_id, d.number AS decision_number, d.reason AS decision_reason, d.decided_by, du.username AS decided_by_username, d.decided_at,
  trim_scale(${decisionAllowedQuantity('d.id')})::text AS allowed_quantity, ${decisionPartiallyAllowed('d.id', 'i')} AS is_partial`;

export const materialRequestDetailIn = async (client: pg.PoolClient, id: string, viewer: MaterialRequestViewer): Promise<MaterialRequestDetail | null> => {
  const res = await client.query(
    `SELECT m.id, m.request_number::text, m.requested_by, u.username AS requested_by_username, m.recorded_at, m.note, m.version,
            ${materialRequestState('m')} AS state, ${hasIssueLineInEffect('m')} AS has_issue_line
     FROM material_requests m
     JOIN users u ON u.id = m.requested_by
     WHERE m.id = $1`,
    [id]
  );
  const row = res.rows[0];
  if (!row) {
    return null;
  }
  const items = await client.query(
    `SELECT i.id, i.position, i.requestable_material_id, trim_scale(i.requested_quantity)::text AS requested_quantity, ru.id AS request_unit_id, ru.name AS request_unit_name, i.note,
            ${requestedItemState('i')} AS state, i.cancelled_by, c.username AS cancelled_by_username, i.cancelled_at, i.cancel_note,
            trim_scale(${issuedQuantity('i')})::text AS issued_quantity, trim_scale(${remainingToIssue('i')})::text AS remaining_to_issue,
            trim_scale(${returnedQuantity(issueLineIdsOfRequestedItem('i'))})::text AS returned_quantity,
            trim_scale(${replacedQuantity(returnLineIdsOfIssueLines(issueLineIdsOfRequestedItem('i')))})::text AS replaced_quantity,
            ${remainderCancelled('i')} AS is_remainder_cancelled,
            ${DECISION_COLUMNS}
     FROM requested_items i
     ${joinUnitEntry('ru', 'i.request_unit_id')}
     LEFT JOIN users c ON c.id = i.cancelled_by
     LEFT JOIN requested_item_decisions d ON d.id = ${currentDecision('i')}
     LEFT JOIN users du ON du.id = d.decided_by
     WHERE i.material_request_id = $1
     ORDER BY i.position ASC`,
    [id]
  );
  const names = await requestableMaterialNamesOf(client, items.rows.map(({ requestable_material_id }: any) => requestable_material_id));
  // Only a holder of material-request:view reads the earlier Decisions (F011-T4) and every Decision's Planned Allocations
  // (F011-T2, #270 P6).
  const earlier = viewer.mayViewPlan ? await earlierDecisionsOf(client, id) : null;
  const plans =
    earlier === null ? null : await plannedAllocationsOf(client, [...items.rows.map(({ decision_id }: any) => decision_id), ...earlier.map(({ decision_id }) => decision_id)]);
  const history = await client.query(
    `SELECT h.version, h.kind, h.requested_item_ids, mi.issue_number::text AS issue_number, mrt.return_number::text AS return_number,
            rpl.replacement_number::text AS replacement_number, h.note, h.recorded_by, u.username AS recorded_by_username, h.recorded_at
     FROM material_request_history h
     JOIN users u ON u.id = h.recorded_by
     ${joinMaterialIssue('mi', 'h.material_issue_id')}
     ${joinMaterialReturn('mrt', 'h.material_return_id')}
     ${joinReplacement('rpl', 'h.replacement_id')}
     WHERE h.material_request_id = $1
     ORDER BY h.version ASC`,
    [id]
  );
  // Only its Requester holding material-request:create is offered a Cancel (P9).
  const mayCancel = row.requested_by === viewer.mayCancelAs;
  const { has_issue_line: hasIssueLine, ...header } = row;
  return {
    ...header,
    recorded_at: new Date(row.recorded_at).toISOString(),
    can_cancel: mayCancel && items.rows.some(({ state }: any) => CANCELLABLE_STATES.includes(state)),
    can_issue: viewer.mayIssue && items.rows.some(({ state }: any) => ISSUABLE_STATES.includes(state)),
    can_return: viewer.mayIssue && hasIssueLine,
    requested_items: items.rows.map((item: any) => ({
      id: item.id,
      position: item.position,
      requestable_material_id: item.requestable_material_id,
      requestable_material_name: names.get(item.requestable_material_id)!,
      requested_quantity: item.requested_quantity,
      request_unit: { unit_id: item.request_unit_id, name: item.request_unit_name },
      note: item.note,
      state: item.state,
      cancelled_by: item.cancelled_by,
      cancelled_by_username: item.cancelled_by_username,
      cancelled_at: isoOrNull(item.cancelled_at),
      cancel_note: item.cancel_note,
      can_cancel: mayCancel && CANCELLABLE_STATES.includes(item.state),
      can_decide: viewer.mayDecide && item.state === 'PENDING',
      can_revise: viewer.mayDecide && isRevisable(item.state, item.is_remainder_cancelled),
      decision: item.decision_id === null ? null : decisionOf(item, plans),
      issued_quantity: item.issued_quantity,
      remaining_to_issue: item.remaining_to_issue,
      returned_quantity: item.returned_quantity,
      replaced_quantity: item.replaced_quantity,
      is_remainder_cancelled: item.is_remainder_cancelled,
      ...(earlier === null
        ? {}
        : {
            earlier_decisions: earlier.filter(({ requested_item_id }) => requested_item_id === item.id).map((row) => decisionOf(row, plans)),
            has_plan_warning: warnsOfPlan(item.state, plans!.get(item.decision_id)),
          }),
    })),
    history: history.rows.map((entry: any) => ({ ...entry, recorded_at: new Date(entry.recorded_at).toISOString() })),
    material_issues: await materialIssuesOfMaterialRequest(client, id, { mayOpenMaterialIssues: viewer.mayViewPlan }),
    material_returns: await materialReturnsOfMaterialRequest(client, id, { mayViewReturns: viewer.mayViewPlan }),
    replacements: await replacementsOfMaterialRequest(client, id, { mayViewReplacements: viewer.mayViewPlan }),
  };
};

// One Decision as it is read: its id, number, reason, who made it and when, its Allowed Quantity and whether it is
// ให้จ่ายบางส่วน (#270 P1, P3).
interface DecisionRow {
  decision_id: string;
  decision_number: number;
  decision_reason: string | null;
  decided_by: string;
  decided_by_username: string;
  decided_at: Date | string;
  allowed_quantity: string | null;
  is_partial: boolean;
}

// A Decision as the page gives it, with its Planned Allocations when `plans` holds them (P6).
const decisionOf = (row: DecisionRow, plans: Map<string, PlannedAllocation[]> | null): Decision => ({
  number: row.decision_number,
  allowed_quantity: row.allowed_quantity,
  is_partial: row.is_partial,
  reason: row.decision_reason,
  decided_by: row.decided_by,
  decided_by_username: row.decided_by_username,
  decided_at: new Date(row.decided_at).toISOString(),
  ...(plans === null ? {} : { planned_allocations: plans.get(row.decision_id) ?? [] }),
});

/**
 * F011-T4 (#274): every Decision of the Requested Items of the Material Request `id` before their current one, newest
 * first (#270 P1, P6, Q13).
 */
const earlierDecisionsOf = async (client: pg.PoolClient, id: string): Promise<(DecisionRow & { requested_item_id: string })[]> =>
  (
    await client.query(
      `SELECT d.requested_item_id, ${DECISION_COLUMNS}
       FROM requested_item_decisions d
       JOIN requested_items i ON i.id = d.requested_item_id
       JOIN users du ON du.id = d.decided_by
       WHERE i.material_request_id = $1 AND d.id <> ${currentDecision('i')}
       ORDER BY d.number DESC`,
      [id]
    )
  ).rows;

/**
 * F011-T2 (#272): the Planned Allocations of the Decisions `decisionIds`, by Decision, each Stock Material and Base Unit
 * under its name now, by Stock Material name (#270 P6). F011-T6 (#276 SQ1): each with its Stock Material's status now
 * and whether it is still a current Compatible Stock Material of its Requested Item's Requestable Material.
 */
const plannedAllocationsOf = async (client: pg.PoolClient, decisionIds: string[]): Promise<Map<string, PlannedAllocation[]>> => {
  const res = await client.query(
    `SELECT pa.decision_id, pa.stock_material_id, sm.name AS stock_material_name, sm.is_active AS stock_material_is_active, trim_scale(pa.quantity)::text AS quantity,
            pa.base_unit_id, bu.name AS base_unit_name, trim_scale(pa.conversion_factor)::text AS conversion_factor, trim_scale(pa.base_quantity)::text AS base_quantity,
            ${currentlyCompatible('i.requestable_material_id', 'pa.stock_material_id')} AS is_compatible
     FROM planned_allocations pa
     JOIN requested_item_decisions d ON d.id = pa.decision_id
     JOIN requested_items i ON i.id = d.requested_item_id
     ${joinStockMaterial('sm', 'pa.stock_material_id')}
     ${joinUnitEntry('bu', 'pa.base_unit_id')}
     WHERE pa.decision_id = ANY($1::uuid[])
     ORDER BY lower(sm.name) ASC, sm.id ASC`,
    [decisionIds]
  );
  const plans = new Map<string, PlannedAllocation[]>();
  for (const row of res.rows) {
    plans.set(row.decision_id, [
      ...(plans.get(row.decision_id) ?? []),
      {
        stock_material: { id: row.stock_material_id, name: row.stock_material_name, is_active: row.stock_material_is_active },
        quantity: row.quantity,
        base_unit: { unit_id: row.base_unit_id, name: row.base_unit_name },
        conversion_factor: row.conversion_factor,
        base_quantity: row.base_quantity,
        is_compatible: row.is_compatible,
      },
    ]);
  }
  return plans;
};

/**
 * F011-T6 (#276 SQ1): whether the Requested Item in `state`, whose current Decision has the Planned Allocations `plan`,
 * warns: it is ให้จ่าย and a row's Compatible Stock Material was ended or its Stock Material is Inactive (Q18, P10). A
 * Cancelled one is never revised (Q14), so it does not warn. F012-T6 (#304 Q25; #310 SQ1): จ่ายบางส่วน warns too, as
 * every Requested Item with Remaining-to-Issue; one that is จ่ายเสร็จแล้ว does not. One with Remaining-to-Issue always
 * has a plan (#270 MRQ-26); a Pending or ไม่ให้จ่าย one has none, and is not read.
 */
const warnsOfPlan = (state: RequestedItemState, plan: PlannedAllocation[] | undefined): boolean =>
  ISSUABLE_STATES.includes(state) && plan!.some((row) => !row.is_compatible || !row.stock_material.is_active);
