import pg from 'pg';
import type { CapabilityService } from './capability.service.ts';
import { joinUnitEntry } from './catalog-list-entries.ts';
import { CANCELLABLE_STATES, materialRequestState, requestedItemState, type MaterialRequestState } from './material-request-state.ts';
import { requestableMaterialNamesOf } from './requestable-material-read.service.ts';
import { rollbackQuietly } from './retryable-write.ts';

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
  state: MaterialRequestState;
  cancelled_by: string | null;
  cancelled_by_username: string | null;
  cancelled_at: string | null;
  cancel_note: string | null;
  // Whether the page offers its Cancel (P9): while it can be Cancelled (#270 Q14), to its Requester holding
  // material-request:create (#207 start decision 2, #208).
  can_cancel: boolean;
  // F011-T1 (#270 P6): whether the page offers "พิจารณา": while it is Pending, to a holder of material-request:decide.
  can_decide: boolean;
  // Its current Decision, the one with the highest number, or null while it has none (#270 P1, P6, Q19).
  decision: CurrentDecision | null;
}

// F011-T1 (#270 P6, Q19): a Requested Item's current Decision as everyone who reads the page sees it: its number, its
// reason, who made it and when.
export interface CurrentDecision {
  number: number;
  reason: string | null;
  decided_by: string;
  decided_by_username: string;
  decided_at: string;
}

// Who reads a Material Request's page, for what it offers them: `mayCancelAs`, the user who may Cancel if they created
// it (the caller when they hold material-request:create, otherwise null; #207 start decision 2, #208), and
// `mayDecide`, whether the caller holds material-request:decide (F011-T1, #270 P6).
export interface MaterialRequestViewer {
  mayCancelAs: string | null;
  mayDecide: boolean;
}

/** The viewer `caller` is, for every route that answers the Material Request's page: its read and the decide. */
export const viewerOf = async (capabilities: Pick<CapabilityService, 'hasCapability'>, caller: string): Promise<MaterialRequestViewer> => ({
  mayCancelAs: (await capabilities.hasCapability(caller, 'material-request:create')) ? caller : null,
  mayDecide: await capabilities.hasCapability(caller, 'material-request:decide'),
});

// One entry of a Material Request's history: created, one of T5's Cancels with the Requested Items it cancelled, or a
// Requested Item decided (F011-T1, #270 P9) naming it.
export interface MaterialRequestHistoryEntry {
  version: number;
  kind: 'CREATED' | 'REQUESTED_ITEM_CANCELLED' | 'MATERIAL_REQUEST_CANCELLED' | 'REQUESTED_ITEM_DECIDED';
  requested_item_ids: string[] | null;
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
  // In the order asked.
  requested_items: RequestedItem[];
  // Oldest first.
  history: MaterialRequestHistoryEntry[];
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
export const materialRequestDetailIn = async (client: pg.PoolClient, id: string, viewer: MaterialRequestViewer): Promise<MaterialRequestDetail | null> => {
  const res = await client.query(
    `SELECT m.id, m.request_number::text, m.requested_by, u.username AS requested_by_username, m.recorded_at, m.note, m.version,
            ${materialRequestState('m')} AS state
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
            d.number AS decision_number, d.reason AS decision_reason, d.decided_by, du.username AS decided_by_username, d.decided_at
     FROM requested_items i
     ${joinUnitEntry('ru', 'i.request_unit_id')}
     LEFT JOIN users c ON c.id = i.cancelled_by
     LEFT JOIN LATERAL (SELECT cd.number, cd.reason, cd.decided_by, cd.decided_at FROM requested_item_decisions cd
                        WHERE cd.requested_item_id = i.id ORDER BY cd.number DESC LIMIT 1) d ON true
     LEFT JOIN users du ON du.id = d.decided_by
     WHERE i.material_request_id = $1
     ORDER BY i.position ASC`,
    [id]
  );
  const names = await requestableMaterialNamesOf(client, items.rows.map(({ requestable_material_id }: any) => requestable_material_id));
  const history = await client.query(
    `SELECT h.version, h.kind, h.requested_item_ids, h.note, h.recorded_by, u.username AS recorded_by_username, h.recorded_at
     FROM material_request_history h
     JOIN users u ON u.id = h.recorded_by
     WHERE h.material_request_id = $1
     ORDER BY h.version ASC`,
    [id]
  );
  // Only its Requester holding material-request:create is offered a Cancel (P9).
  const mayCancel = row.requested_by === viewer.mayCancelAs;
  return {
    ...row,
    recorded_at: new Date(row.recorded_at).toISOString(),
    can_cancel: mayCancel && items.rows.some(({ state }: any) => CANCELLABLE_STATES.includes(state)),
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
      decision:
        item.decision_number === null
          ? null
          : {
              number: item.decision_number,
              reason: item.decision_reason,
              decided_by: item.decided_by,
              decided_by_username: item.decided_by_username,
              decided_at: new Date(item.decided_at).toISOString(),
            },
    })),
    history: history.rows.map((entry: any) => ({ ...entry, recorded_at: new Date(entry.recorded_at).toISOString() })),
  };
};
