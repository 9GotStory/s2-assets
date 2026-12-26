import pg from 'pg';
import { joinUnitEntry } from './catalog-list-entries.ts';
import { issueLineInEffect } from './material-issue-joins.ts';
import { joinMaterialRequest, joinRequestedItem } from './material-request-joins.ts';
import type { VoidedFacts } from './material-return-read.service.ts';
import { returnedBaseQuantity } from './material-return-returned.ts';
import { plannedIn } from './material-request-plan.ts';
import { requestableMaterialNamesOf } from './requestable-material-read.service.ts';
import { rollbackQuietly } from './retryable-write.ts';
import { joinStockMaterial } from './stock-material-joins.ts';

// F012-T2 (#306): the reads of the Material Issues (การจ่ายวัสดุ): a Material Issue's page, and the Material Issues of a
// Material Request as its page shows them (#304 Q19, Q21, P7). Every name is as it is now.

// An Issue Line as a Material Issue's page shows it: its Requested Item, under its Requestable Material's name and with
// its Request Unit, the Stock Material handed over, the quantity and Unit handed over, what it counts in the Request
// Unit, and its Base Quantity in the Base Unit (#306 R2). Quantities are decimal strings without trailing zeros.
// F012-T3 (#307 R11): and whether it is "จ่ายต่างจากแผน": its Stock Material is not among the Planned Allocations of the
// Decision it keeps, whatever a later Decision plans (#304 Q20, P2).
export interface MaterialIssueLine {
  id: string;
  position: number;
  requested_item_id: string;
  requestable_material_name: string;
  request_unit: { unit_id: string; name: string };
  stock_material_id: string;
  stock_material_name: string;
  quantity: string;
  unit: { unit_id: string; name: string };
  request_unit_quantity: string;
  base_quantity: string;
  base_unit: { unit_id: string; name: string };
  // F013-T6 (#338 SQ4): false on a voided line: "จ่ายต่างจากแผน" counts lines in effect only (#332 P3).
  is_off_plan: boolean;
  // F013-T6 (#338 R11): voided (ยกเลิกแล้ว), and then the reason, who voided it and when, from its VOIDED entry; null
  // while it is in effect.
  is_voided: boolean;
  voided: VoidedFacts | null;
}

// A Material Issue as its Material Request's page shows it to the office (#306 R2). F013-T6 (#338 R11): with whether it
// is voided as a whole.
export interface MaterialIssueDetail {
  id: string;
  // A bigint as a string of digits.
  issue_number: string;
  issue_date: string;
  material_request_id: string;
  request_number: string;
  requested_by: string;
  requested_by_username: string;
  recipient_name: string | null;
  note: string | null;
  recorded_by: string;
  recorded_by_username: string;
  recorded_at: string;
  // F013-T6 (#338 R11): voided as a whole (ยกเลิกแล้ว).
  is_voided: boolean;
  // In their order.
  lines: MaterialIssueLine[];
}

// F013-T6 (#338 R11): an entry of a Material Issue's history, oldest first: RECORDED, and each void, VOIDED with its
// reason (null on RECORDED). F013-T7 (#339 R10, SQ4): each Issue Correction, CORRECTED with its reason and what it
// changed, each value before and after, as its page lists them; no other entry carries `facts`.
export interface MaterialIssueHistoryEntry {
  version: number;
  kind: 'RECORDED' | 'CORRECTED' | 'VOIDED';
  reason: string | null;
  facts?: Record<string, unknown>;
  recorded_by: string;
  recorded_by_username: string;
  recorded_at: string;
}

// F013-T6 (#338 R11): a Material Issue's page: what its Material Request's page shows of it, with the version a void
// expects and its history.
export interface MaterialIssuePage extends MaterialIssueDetail {
  version: number;
  history: MaterialIssueHistoryEntry[];
}

// One row of the "จ่ายวัสดุ" list (#306 R1).
export interface MaterialIssueRow {
  id: string;
  issue_number: string;
  issue_date: string;
  material_request_id: string;
  request_number: string;
  requested_by: string;
  requested_by_username: string;
  recipient_name: string | null;
  line_count: number;
  recorded_by: string;
  recorded_by_username: string;
  // F013-T6 (#338 R11): voided as a whole (ยกเลิกแล้ว).
  is_voided: boolean;
}

export interface MaterialIssueList {
  items: MaterialIssueRow[];
  limit: number;
  offset: number;
  total_count: number;
  has_more: boolean;
}

// What the "จ่ายวัสดุ" list and a Material Issue's page both show of a Material Issue `mi`: its Issue Number, Issue Date,
// Material Request and Requester, ผู้รับวัสดุ and who recorded it, from the tables they are read from.
const HEADER_COLUMNS = `mi.id, mi.issue_number::text AS issue_number, mi.issue_date::text AS issue_date, mi.material_request_id, mr.request_number::text AS request_number,
            mr.requested_by, mr.requested_by_username, mi.recipient_name, mi.recorded_by, rb.username AS recorded_by_username, mi.is_voided`;
const HEADER_TABLES = `material_issues mi
     ${joinMaterialRequest('mr', 'mi.material_request_id')}
     JOIN users rb ON rb.id = mi.recorded_by`;

// The Material Issues the SQL condition `condition` on `mi` picks with `param` as $1, oldest first, as `runner` reads them.
const materialIssuesWhere = async (runner: pg.Pool | pg.PoolClient, condition: string, param: string): Promise<MaterialIssueDetail[]> => {
  const headers = await runner.query(
    `SELECT ${HEADER_COLUMNS}, mi.note, mi.recorded_at
     FROM ${HEADER_TABLES}
     WHERE ${condition}
     ORDER BY mi.issue_number`,
    [param]
  );
  const lines = await runner.query(
    `SELECT l.material_issue_id, l.id, l.position, l.requested_item_id, ri.requestable_material_id, ru.id AS request_unit_id, ru.name AS request_unit_name,
            l.stock_material_id, sm.name AS stock_material_name, trim_scale(l.quantity)::text AS quantity, u.id AS unit_id, u.name AS unit_name,
            trim_scale(l.request_unit_quantity)::text AS request_unit_quantity, trim_scale(l.base_quantity)::text AS base_quantity, bu.id AS base_unit_id, bu.name AS base_unit_name,
            ${issueLineInEffect('l', 'mi')} AND NOT ${plannedIn('l.decision_id', 'l.stock_material_id')} AS is_off_plan,
            l.is_voided, v.reason AS voided_reason, v.recorded_by AS voided_by, vu.username AS voided_by_username, v.recorded_at AS voided_at
     FROM material_issue_lines l
     JOIN material_issues mi ON mi.id = l.material_issue_id
     -- F013-T6 (#338 R11): the VOIDED entry naming a voided line, which one void records once; only a void names a line.
     LEFT JOIN material_issue_history v ON v.material_issue_id = l.material_issue_id AND v.kind = 'VOIDED'
                                          AND v.facts->'lines' @> jsonb_build_array(jsonb_build_object('line_id', l.id))
     LEFT JOIN users vu ON vu.id = v.recorded_by
     ${joinRequestedItem('ri', 'l.requested_item_id')}
     ${joinUnitEntry('ru', 'ri.request_unit_id')}
     ${joinStockMaterial('sm', 'l.stock_material_id')}
     ${joinUnitEntry('u', 'l.unit_id')}
     ${joinUnitEntry('bu', 'l.base_unit_id')}
     WHERE ${condition}
     ORDER BY l.position`,
    [param]
  );
  const names = await requestableMaterialNamesOf(runner, [...new Set<string>(lines.rows.map(({ requestable_material_id }: any) => requestable_material_id))]);
  return headers.rows.map((row: any) => ({
    ...row,
    recorded_at: new Date(row.recorded_at).toISOString(),
    lines: lines.rows
      .filter(({ material_issue_id }: any) => material_issue_id === row.id)
      .map((line: any) => ({
        id: line.id,
        position: line.position,
        requested_item_id: line.requested_item_id,
        requestable_material_name: names.get(line.requestable_material_id)!,
        request_unit: { unit_id: line.request_unit_id, name: line.request_unit_name },
        stock_material_id: line.stock_material_id,
        stock_material_name: line.stock_material_name,
        quantity: line.quantity,
        unit: { unit_id: line.unit_id, name: line.unit_name },
        request_unit_quantity: line.request_unit_quantity,
        base_quantity: line.base_quantity,
        base_unit: { unit_id: line.base_unit_id, name: line.base_unit_name },
        is_off_plan: line.is_off_plan,
        is_voided: line.is_voided,
        voided: line.is_voided
          ? { reason: line.voided_reason, voided_by: line.voided_by, voided_by_username: line.voided_by_username, voided_at: new Date(line.voided_at).toISOString() }
          : null,
      })),
  }));
};

// What the Requester reads of a Material Issue on their own Material Request: its Issue Number, Issue Date and
// ผู้รับวัสดุ, and per line the Requested Item, the Stock Material's name, the quantity and the Unit, and nothing else:
// no id, note, recorder, Base Quantity or stock figure (#304 Q21; #306 R3).
export interface RequesterIssueLine {
  requested_item_id: string;
  stock_material_name: string;
  quantity: string;
  unit: { unit_id: string; name: string };
  // F013-T6 (#338 SQ2): ยกเลิกแล้ว, with no reason, voider or time.
  is_voided: boolean;
}

export interface RequesterMaterialIssue {
  issue_number: string;
  issue_date: string;
  recipient_name: string | null;
  // F013-T6 (#338 SQ2): ยกเลิกแล้ว as a whole.
  is_voided: boolean;
  lines: RequesterIssueLine[];
}

const requesterPartOf = (issue: MaterialIssueDetail): RequesterMaterialIssue => ({
  issue_number: issue.issue_number,
  issue_date: issue.issue_date,
  recipient_name: issue.recipient_name,
  is_voided: issue.is_voided,
  lines: issue.lines.map((line) => ({
    requested_item_id: line.requested_item_id,
    stock_material_name: line.stock_material_name,
    quantity: line.quantity,
    unit: line.unit,
    is_voided: line.is_voided,
  })),
});

/**
 * The Material Issues of the Material Request `requestId`, oldest first, as `client` reads them for its page: each as
 * its own page reads for a holder of material-request:view, who may open it (`mayOpenMaterialIssues`), and the
 * Requester's part of each for anyone else (#304 P7; #306 R3).
 */
export const materialIssuesOfMaterialRequest = async (
  client: pg.PoolClient,
  requestId: string,
  { mayOpenMaterialIssues }: { mayOpenMaterialIssues: boolean }
): Promise<MaterialIssueDetail[] | RequesterMaterialIssue[]> => {
  const issues = await materialIssuesWhere(client, 'mi.material_request_id = $1', requestId);
  return mayOpenMaterialIssues ? issues : issues.map(requesterPartOf);
};

/** F012-T2 (#306): the "จ่ายวัสดุ" list and a Material Issue's page, for a holder of material-request:view (#304 Q24). */
export class MaterialIssueReadService {
  private readonly db: pg.Pool | any;

  constructor(options: { db: pg.Pool | any }) {
    this.db = options.db;
  }

  /**
   * A page of every Material Issue, newest first, with how many there are. Newest is the largest Issue Number, the order
   * they were recorded, whatever their Issue Dates (#306 SQ2); the sequence makes it unique
   * (material_issues_issue_number_key), so the order needs no tiebreak.
   */
  async list({ limit, offset }: { limit: number; offset: number }): Promise<MaterialIssueList> {
    // The count joins the page, so a page past the end still says how many there are.
    const res = await this.db.query(
      `WITH counted AS (SELECT count(*)::int AS total_count FROM material_issues),
            paged AS (
              SELECT ${HEADER_COLUMNS}, mi.issue_number AS issue_order,
                     -- F013-T6 (#338 SQ3): the Issue Lines in effect (#332 P3), none on a voided Material Issue.
                     (SELECT count(*)::int FROM material_issue_lines cl WHERE cl.material_issue_id = mi.id AND ${issueLineInEffect('cl', 'mi')}) AS line_count
              FROM ${HEADER_TABLES}
              ORDER BY mi.issue_number DESC
              LIMIT $1 OFFSET $2
            )
       SELECT p.*, c.total_count
       FROM counted c
       LEFT JOIN paged p ON true
       ORDER BY p.issue_order DESC`,
      [limit, offset]
    );
    // counted gives one row however many there are.
    const totalCount: number = res.rows[0].total_count;
    const items: MaterialIssueRow[] = res.rows
      .filter((row: any) => row.id !== null)
      .map((row: any) => ({
        id: row.id,
        issue_number: row.issue_number,
        issue_date: row.issue_date,
        material_request_id: row.material_request_id,
        request_number: row.request_number,
        requested_by: row.requested_by,
        requested_by_username: row.requested_by_username,
        recipient_name: row.recipient_name,
        line_count: row.line_count,
        recorded_by: row.recorded_by,
        recorded_by_username: row.recorded_by_username,
        is_voided: row.is_voided,
      }));
    return { items, limit, offset, total_count: totalCount, has_more: offset + items.length < totalCount };
  }

  /**
   * The Material Issue `id` with its lines, version and history, or undefined when there is none. F013-T6 (#338 R11): a
   * void changes it, so its reads share one snapshot.
   */
  async read(id: string): Promise<MaterialIssuePage | undefined> {
    const client: pg.PoolClient = await this.db.connect();
    try {
      await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const [detail] = await materialIssuesWhere(client, 'mi.id = $1', id);
      let page: MaterialIssuePage | undefined;
      if (detail !== undefined) {
        const version: number = (await client.query('SELECT version FROM material_issues WHERE id = $1', [id])).rows[0].version;
        const history = await client.query(
          `SELECT h.version, h.kind, h.reason, h.facts, h.recorded_by, u.username AS recorded_by_username, h.recorded_at
           FROM material_issue_history h
           JOIN users u ON u.id = h.recorded_by
           WHERE h.material_issue_id = $1
           ORDER BY h.version`,
          [id]
        );
        page = {
          ...detail,
          version,
          history: history.rows.map(({ facts, ...row }: any) => ({ ...row, ...(row.kind === 'CORRECTED' ? { facts } : {}), recorded_at: new Date(row.recorded_at).toISOString() })),
        };
      }
      await client.query('COMMIT');
      return page;
    } catch (err) {
      await rollbackQuietly(client);
      throw err;
    } finally {
      client.release();
    }
  }
}

// F012-T8 (#312): a Material Issue holding a Stock Material's Stock Movement in effect, the third holder an Opening
// Balance confirm names (#255 Q28; #304 Q13). A correction names one only to keep the As-of Date before its Issue Date
// (#304 Q14; F013-T10, #332 Q11). F013-T6 (#338 R6, #332 P3): the reads below take the Issue Lines in effect only: a
// voided line's Stock Movement is reversed, and holds nothing. A Material Return names one too, the Material Issue its
// date is before (#371 R4), which holds no Stock Material there.
export interface InEffectMaterialIssue {
  material_issue_id: string;
  issue_number: string;
}

/**
 * F012-T8 (#312): of the Stock Materials `ids`, those with a Stock Movement in effect from an Issue Line, each with the
 * Material Issue of the lowest Issue Number whose line it comes from (#304 Q13, Q14; start decision 7503732674 R1). A
 * write reads it under the Stock Material lock, which a Material Issue takes too (Q22).
 */
export async function materialIssuesInEffectOf(runner: pg.Pool | pg.PoolClient, ids: string[]): Promise<Map<string, InEffectMaterialIssue>> {
  const res = await runner.query(
    `SELECT DISTINCT ON (l.stock_material_id) l.stock_material_id, mi.id AS material_issue_id, mi.issue_number::text AS issue_number
     FROM material_issue_lines l
     JOIN material_issues mi ON mi.id = l.material_issue_id
     WHERE l.stock_material_id = ANY($1::uuid[]) AND ${issueLineInEffect('l', 'mi')}
     ORDER BY l.stock_material_id, mi.issue_number`,
    [ids]
  );
  return new Map(res.rows.map(({ stock_material_id: id, ...issue }: any) => [id, issue]));
}

// F012-T8 (#312): a Material Issue holding a Stock Material's Stock Movement in effect, with its Issue Date.
export interface DatedMaterialIssue extends InEffectMaterialIssue {
  issue_date: string;
}

/**
 * F012-T8 (#312): of the Stock Materials `ids`, those with a Stock Movement in effect from an Issue Line of a Material
 * Issue dated on or before `date`, each with the earliest such Material Issue, the lowest Issue Number first on one date.
 * An Opening Balance correction refuses an As-of Date that one would not come after (#304 Q4, Q14; start decision R5).
 */
export async function materialIssuesInEffectOnOrBefore(runner: pg.Pool | pg.PoolClient, ids: string[], date: string): Promise<Map<string, DatedMaterialIssue>> {
  const res = await runner.query(
    `SELECT DISTINCT ON (l.stock_material_id) l.stock_material_id, mi.id AS material_issue_id, mi.issue_number::text AS issue_number, mi.issue_date::text AS issue_date
     FROM material_issue_lines l
     JOIN material_issues mi ON mi.id = l.material_issue_id
     WHERE l.stock_material_id = ANY($1::uuid[]) AND mi.issue_date <= $2::date AND ${issueLineInEffect('l', 'mi')}
     ORDER BY l.stock_material_id, mi.issue_date, mi.issue_number`,
    [ids, date]
  );
  return new Map(res.rows.map(({ stock_material_id: id, ...issue }: any) => [id, issue]));
}

// F013-T1 (#333 R8): an Issue Line in effect as a Material Return reads it: its Material Issue with Issue Number and
// Issue Date, its Requested Item under its Requestable Material and Request Unit, its Stock Material now, what it
// handed over, the factor it counts the Request Unit by (#333 SQ1) and its returnable in the Base Unit (MRT-02).
// Quantities are decimal strings without trailing zeros.
export interface IssueLineForReturn {
  id: string;
  position: number;
  material_issue_id: string;
  issue_number: string;
  issue_date: string;
  requested_item_id: string;
  requestable_material_id: string;
  request_unit: { unit_id: string; name: string };
  stock_material: { id: string; name: string; is_active: boolean };
  quantity: string;
  unit: { unit_id: string; name: string };
  base_quantity: string;
  base_unit: { unit_id: string; name: string };
  request_unit_quantity: string;
  request_unit_conversion_factor: string;
  returnable: string;
}

/**
 * F013-T1 (#333 R4, R8, SQ4): the Issue Lines in effect of the Material Request `requestId`, by Issue Number and
 * position, each with its returnable: its Base Quantity less what the Return Lines in effect naming it brought back
 * (`returnedBaseQuantity`, #332 P4). A write reads them in a statement after its locks.
 */
export async function issueLinesForReturn(runner: pg.Pool | pg.PoolClient, requestId: string): Promise<IssueLineForReturn[]> {
  const res = await runner.query(
    `SELECT l.id, l.position, mi.id AS material_issue_id, mi.issue_number::text AS issue_number, mi.issue_date::text AS issue_date,
            l.requested_item_id, ri.requestable_material_id, ru.id AS request_unit_id, ru.name AS request_unit_name,
            l.stock_material_id, sm.name AS stock_material_name, sm.is_active AS stock_material_is_active,
            trim_scale(l.quantity)::text AS quantity, u.id AS unit_id, u.name AS unit_name,
            trim_scale(l.base_quantity)::text AS base_quantity, bu.id AS base_unit_id, bu.name AS base_unit_name,
            trim_scale(l.request_unit_quantity)::text AS request_unit_quantity, trim_scale(l.request_unit_conversion_factor)::text AS request_unit_conversion_factor,
            trim_scale(l.base_quantity - ${returnedBaseQuantity('l.id')})::text AS returnable
     FROM material_issue_lines l
     JOIN material_issues mi ON mi.id = l.material_issue_id
     ${joinRequestedItem('ri', 'l.requested_item_id')}
     ${joinUnitEntry('ru', 'ri.request_unit_id')}
     ${joinStockMaterial('sm', 'l.stock_material_id')}
     ${joinUnitEntry('u', 'l.unit_id')}
     ${joinUnitEntry('bu', 'l.base_unit_id')}
     WHERE mi.material_request_id = $1 AND ${issueLineInEffect('l', 'mi')}
     ORDER BY mi.issue_number, l.position`,
    [requestId]
  );
  return res.rows.map((row: any) => ({
    id: row.id,
    position: row.position,
    material_issue_id: row.material_issue_id,
    issue_number: row.issue_number,
    issue_date: row.issue_date,
    requested_item_id: row.requested_item_id,
    requestable_material_id: row.requestable_material_id,
    request_unit: { unit_id: row.request_unit_id, name: row.request_unit_name },
    stock_material: { id: row.stock_material_id, name: row.stock_material_name, is_active: row.stock_material_is_active },
    quantity: row.quantity,
    unit: { unit_id: row.unit_id, name: row.unit_name },
    base_quantity: row.base_quantity,
    base_unit: { unit_id: row.base_unit_id, name: row.base_unit_name },
    request_unit_quantity: row.request_unit_quantity,
    request_unit_conversion_factor: row.request_unit_conversion_factor,
    returnable: row.returnable,
  }));
}
