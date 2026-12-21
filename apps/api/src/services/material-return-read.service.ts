import pg from 'pg';
import { joinCatalogListEntry, joinUnitEntry } from './catalog-list-entries.ts';
import { joinIssueLine } from './material-issue-joins.ts';
import { leftJoinMaterialRequest, leftJoinRequestedItem } from './material-request-joins.ts';
import { inEffect, returnedBaseQuantity } from './material-return-returned.ts';
import { replaceable } from './replacement-replaced.ts';
import { rollbackQuietly } from './retryable-write.ts';
import { joinStockMaterial } from './stock-material-joins.ts';

// F013-T1 (#333 R9): the reads of the Material Returns (รับคืนวัสดุ): the Material Returns of a Material Request as its
// page shows them (#332 stories 23, 25). Every name is as it is now. T2 adds the list and a Material Return's page.

// A Return Line as the office reads it: the Issue Line it names with its Material Issue and Requested Item, its Stock
// Material, Usable or not, the quantity and Unit it came back in, what it counts in its Request Unit, and its Base
// Quantity in the Base Unit. Quantities are decimal strings without trailing zeros. F013-T3 (#335 R10): a Return Line of
// a Material Return without a Material Request names no Issue Line: its Issue Line, Material Issue, Requested Item and
// Request Unit fields are null on its page; on a Material Request's page every line has them.
export interface MaterialReturnLine {
  id: string;
  position: number;
  material_issue_line_id: string;
  material_issue_id: string;
  issue_number: string;
  requested_item_id: string;
  stock_material_id: string;
  stock_material_name: string;
  is_usable: boolean;
  quantity: string;
  unit: { unit_id: string; name: string };
  request_unit: { unit_id: string; name: string };
  request_unit_quantity: string;
  base_quantity: string;
  base_unit: { unit_id: string; name: string };
  // F013-T4 (#336 R11): voided (ยกเลิกแล้ว), and then the reason, who voided it and when, from its VOIDED entry; null
  // while it is in effect.
  is_voided: boolean;
  voided: VoidedFacts | null;
}

// F013-T4 (#336 R11): the void of a Return Line: the reason, who voided it and when.
export interface VoidedFacts {
  reason: string;
  voided_by: string;
  voided_by_username: string;
  voided_at: string;
}

// F013-T3 (#335 R10): a Return Line as a Material Return's page reads it: one of a Material Return without a Material
// Request has no Issue Line, Material Issue, Requested Item or Request Unit.
export type MaterialReturnPageLine = Omit<
  MaterialReturnLine,
  'material_issue_line_id' | 'material_issue_id' | 'issue_number' | 'requested_item_id' | 'request_unit' | 'request_unit_quantity'
> & {
  material_issue_line_id: string | null;
  material_issue_id: string | null;
  issue_number: string | null;
  requested_item_id: string | null;
  request_unit: { unit_id: string; name: string } | null;
  request_unit_quantity: string | null;
};

// A Material Return as the office reads it on its Material Request's page.
export interface MaterialReturnDetail {
  id: string;
  // A bigint as a string of digits.
  return_number: string;
  return_date: string;
  returned_by_name: string | null;
  note: string | null;
  recorded_by: string;
  recorded_by_username: string;
  recorded_at: string;
  // F013-T4 (#336 R11): voided as a whole (ยกเลิกแล้ว).
  is_voided: boolean;
  // In their order.
  lines: MaterialReturnLine[];
}

// What the Requester reads of a Material Return of their own Material Request: what came back and when, Usable or not,
// with no id, note, recorder, Base Quantity or stock figure (#332 Q5, story 25, story 96; #333 R9).
export interface RequesterReturnLine {
  requested_item_id: string;
  stock_material_name: string;
  is_usable: boolean;
  quantity: string;
  unit: { unit_id: string; name: string };
  // F013-T4 (#336 SQ2): ยกเลิกแล้ว, with no reason, voider or time.
  is_voided: boolean;
}

export interface RequesterMaterialReturn {
  return_number: string;
  return_date: string;
  returned_by_name: string | null;
  // F013-T4 (#336 SQ2): ยกเลิกแล้ว as a whole.
  is_voided: boolean;
  lines: RequesterReturnLine[];
}

const requesterPartOf = (materialReturn: MaterialReturnDetail): RequesterMaterialReturn => ({
  return_number: materialReturn.return_number,
  return_date: materialReturn.return_date,
  returned_by_name: materialReturn.returned_by_name,
  is_voided: materialReturn.is_voided,
  lines: materialReturn.lines.map(({ requested_item_id, stock_material_name, is_usable, quantity, unit, is_voided }) => ({
    requested_item_id,
    stock_material_name,
    is_usable,
    quantity,
    unit,
    is_voided,
  })),
});

/**
 * The Material Returns of the Material Request `requestId`, oldest first, as `runner` reads them: each as the office
 * reads it for a holder of material-request:view (`mayViewReturns`), and the Requester's part of each for anyone else.
 */
export const materialReturnsOfMaterialRequest = async (
  runner: pg.Pool | pg.PoolClient,
  requestId: string,
  { mayViewReturns }: { mayViewReturns: boolean }
): Promise<MaterialReturnDetail[] | RequesterMaterialReturn[]> => {
  const headers = await runner.query(
    `SELECT r.id, r.return_number::text AS return_number, r.return_date::text AS return_date, r.returned_by_name, r.note, r.recorded_by, rb.username AS recorded_by_username, r.recorded_at,
            r.is_voided
     FROM material_returns r
     JOIN users rb ON rb.id = r.recorded_by
     WHERE r.material_request_id = $1
     ORDER BY r.return_number`,
    [requestId]
  );
  // Every line of a Material Return of a Material Request names an Issue Line (material_return_lines_issue_line_check).
  const lines = (await returnLinesWhere(runner, 'r.material_request_id = $1', requestId)) as (MaterialReturnLine & { material_return_id: string })[];
  const returns: MaterialReturnDetail[] = headers.rows.map((row: any) => ({
    ...row,
    recorded_at: new Date(row.recorded_at).toISOString(),
    lines: lines.filter(({ material_return_id: id }) => id === row.id).map(({ material_return_id: _id, ...line }) => line),
  }));
  return mayViewReturns ? returns : returns.map(requesterPartOf);
};

// The Return Lines of the Material Returns `r` the SQL condition `condition` picks with `param` as $1, each with its
// Material Return's id, in their order.
const returnLinesWhere = async (runner: pg.Pool | pg.PoolClient, condition: string, param: string): Promise<(MaterialReturnPageLine & { material_return_id: string })[]> => {
  const lines = await runner.query(
    `SELECT l.material_return_id, l.id, l.position, l.material_issue_line_id, il.material_issue_id, il.issue_number::text AS issue_number, il.requested_item_id,
            l.stock_material_id, sm.name AS stock_material_name, l.is_usable, trim_scale(l.quantity)::text AS quantity, u.id AS unit_id, u.name AS unit_name,
            ru.id AS request_unit_id, ru.name AS request_unit_name, trim_scale(l.request_unit_quantity)::text AS request_unit_quantity,
            trim_scale(l.base_quantity)::text AS base_quantity, bu.id AS base_unit_id, bu.name AS base_unit_name,
            l.is_voided, v.reason AS voided_reason, v.recorded_by AS voided_by, vu.username AS voided_by_username, v.recorded_at AS voided_at
     FROM material_return_lines l
     JOIN material_returns r ON r.id = l.material_return_id
     -- F013-T4 (#336 R11): the VOIDED entry naming a voided line, which one void records once; only a void names a line.
     LEFT JOIN material_return_history v ON v.material_return_id = l.material_return_id AND v.kind = 'VOIDED'
                                           AND v.facts->'lines' @> jsonb_build_array(jsonb_build_object('line_id', l.id))
     LEFT JOIN users vu ON vu.id = v.recorded_by
     ${joinIssueLine('il', 'l.material_issue_line_id')}
     ${leftJoinRequestedItem('ri', 'il.requested_item_id')}
     ${joinCatalogListEntry('unit', 'ru', 'ri.request_unit_id')}
     ${joinStockMaterial('sm', 'l.stock_material_id')}
     ${joinUnitEntry('u', 'l.unit_id')}
     ${joinUnitEntry('bu', 'l.base_unit_id')}
     WHERE ${condition}
     ORDER BY l.position`,
    [param]
  );
  return lines.rows.map((line: any) => ({
    material_return_id: line.material_return_id,
    id: line.id,
    position: line.position,
    material_issue_line_id: line.material_issue_line_id,
    material_issue_id: line.material_issue_id,
    issue_number: line.issue_number,
    requested_item_id: line.requested_item_id,
    stock_material_id: line.stock_material_id,
    stock_material_name: line.stock_material_name,
    is_usable: line.is_usable,
    quantity: line.quantity,
    unit: { unit_id: line.unit_id, name: line.unit_name },
    request_unit: line.request_unit_id === null ? null : { unit_id: line.request_unit_id, name: line.request_unit_name },
    request_unit_quantity: line.request_unit_quantity,
    base_quantity: line.base_quantity,
    base_unit: { unit_id: line.base_unit_id, name: line.base_unit_name },
    is_voided: line.is_voided,
    voided: line.is_voided
      ? { reason: line.voided_reason, voided_by: line.voided_by, voided_by_username: line.voided_by_username, voided_at: new Date(line.voided_at).toISOString() }
      : null,
  }));
};

// F013-T2 (#334 R1): one row of the "รับคืนวัสดุ" list. F013-T3 (#335 R10): one without a Material Request has its
// ที่มา and no Material Request or Requester; one with a Material Request has no ที่มา.
export interface MaterialReturnRow {
  id: string;
  return_number: string;
  return_date: string;
  material_request_id: string | null;
  request_number: string | null;
  requested_by: string | null;
  requested_by_username: string | null;
  source_note: string | null;
  returned_by_name: string | null;
  line_count: number;
  recorded_by: string;
  recorded_by_username: string;
  // F013-T4 (#336 R11): voided as a whole (ยกเลิกแล้ว).
  is_voided: boolean;
}

// F013-T2 (#334 R2): an entry of a Material Return's history, oldest first: RECORDED, and F013-T4 (#336 R8) each void,
// VOIDED with its reason (null on RECORDED).
export interface MaterialReturnHistoryEntry {
  version: number;
  kind: 'RECORDED' | 'VOIDED';
  reason: string | null;
  recorded_by: string;
  recorded_by_username: string;
  recorded_at: string;
}

// F013-T2 (#334 R2): a Material Return's page: what its Material Request's page shows of it, with that Material Request,
// its Requester and its history. F013-T3 (#335 R10): or, without a Material Request, its ที่มา.
export interface MaterialReturnPage extends Omit<MaterialReturnDetail, 'lines'> {
  material_request_id: string | null;
  request_number: string | null;
  requested_by: string | null;
  requested_by_username: string | null;
  source_note: string | null;
  // F013-T4 (#336 R11): the version a void expects.
  version: number;
  lines: MaterialReturnPageLine[];
  history: MaterialReturnHistoryEntry[];
}

export interface MaterialReturnList {
  items: MaterialReturnRow[];
  limit: number;
  offset: number;
  total_count: number;
  has_more: boolean;
}

// What the "รับคืนวัสดุ" list and a Material Return's page both show of a Material Return `r`: its Return Number, Material
// Return Date, Material Request and Requester, or its ที่มา when it has no Material Request (F013-T3, #335 R10),
// ผู้นำมาคืน and who recorded it.
const HEADER_COLUMNS = `r.id, r.return_number::text AS return_number, r.return_date::text AS return_date, r.material_request_id, mr.request_number::text AS request_number,
            mr.requested_by, mr.requested_by_username, r.source_note, r.returned_by_name, r.recorded_by, rb.username AS recorded_by_username, r.is_voided`;
const HEADER_TABLES = `material_returns r
     ${leftJoinMaterialRequest('mr', 'r.material_request_id')}
     JOIN users rb ON rb.id = r.recorded_by`;

// F013-T3 (#335 R8, SQ1): a Material Return without a Material Request naming a Stock Material in a Return Line in
// effect, Usable or Unusable: the fourth holder an Opening Balance confirmation or correction names (#332 Q29). A
// Material Return of a Material Request holds none: its Material Issue came after the Opening Balance already.
export interface InEffectMaterialReturn {
  material_return_id: string;
  return_number: string;
}

// A Return Line in effect of a Material Return without a Material Request, the SQL of the two reads below. F013-T4's
// void (#336 R7) marks the line, or its Material Return, voided.
const RETURN_LINES_WITHOUT_REQUEST = `material_return_lines l
     JOIN material_returns r ON r.id = l.material_return_id
     WHERE l.stock_material_id = ANY($1::uuid[]) AND l.material_issue_line_id IS NULL AND ${inEffect('l', 'r')}`;

/**
 * F013-T3 (#335 R8): of the Stock Materials `ids`, those a Return Line in effect of a Material Return without a Material
 * Request names, each with that Material Return of the lowest Return Number. A write reads it under the Stock Material
 * lock, which such a Material Return takes too (P5).
 */
export async function materialReturnsInEffectOf(runner: pg.Pool | pg.PoolClient, ids: string[]): Promise<Map<string, InEffectMaterialReturn>> {
  const res = await runner.query(
    `SELECT DISTINCT ON (l.stock_material_id) l.stock_material_id, r.id AS material_return_id, r.return_number::text AS return_number
     FROM ${RETURN_LINES_WITHOUT_REQUEST}
     ORDER BY l.stock_material_id, r.return_number`,
    [ids]
  );
  return new Map(res.rows.map(({ stock_material_id: id, ...materialReturn }: any) => [id, materialReturn]));
}

// F013-T3 (#335 R8): such a Material Return with its Material Return Date.
export interface DatedMaterialReturn extends InEffectMaterialReturn {
  return_date: string;
}

/**
 * F013-T3 (#335 R8): of the Stock Materials `ids`, those a Return Line in effect of a Material Return without a Material
 * Request dated on or before `date` names, each with the earliest such Material Return, the lowest Return Number first on
 * one date. An Opening Balance correction refuses an As-of Date that one would not come after (#332 Q6, Q29).
 */
export async function materialReturnsInEffectOnOrBefore(runner: pg.Pool | pg.PoolClient, ids: string[], date: string): Promise<Map<string, DatedMaterialReturn>> {
  const res = await runner.query(
    `SELECT DISTINCT ON (l.stock_material_id) l.stock_material_id, r.id AS material_return_id, r.return_number::text AS return_number, r.return_date::text AS return_date
     FROM ${RETURN_LINES_WITHOUT_REQUEST} AND r.return_date <= $2::date
     ORDER BY l.stock_material_id, r.return_date, r.return_number`,
    [ids, date]
  );
  return new Map(res.rows.map(({ stock_material_id: id, ...materialReturn }: any) => [id, materialReturn]));
}

// F013-T5 (#337 R2, R7): a Return Line as a Replacement reads it: Usable or not, in effect or not, the Stock Material
// that came back, what it counts in the Request Unit, and the Requested Item, Requestable Material and Request Unit of
// its Issue Line.
export interface ReturnLineForReplacement {
  id: string;
  position: number;
  is_usable: boolean;
  is_voided: boolean;
  stock_material: { id: string; name: string; is_active: boolean };
  quantity: string;
  unit: { unit_id: string; name: string };
  request_unit_quantity: string;
  // Its Request Unit quantity less what Replacement Lines in effect handed out in its place (P4).
  replaceable: string;
  requested_item_id: string;
  requestable_material_id: string;
  request_unit: { unit_id: string; name: string };
}

// F013-T5 (#337 R2, R7): a Material Return as a Replacement reads it: its Material Request, none for one without, its
// Return Number and Material Return Date, whether it is voided as a whole, and every line of it with a Material Request.
export interface MaterialReturnForReplacement {
  id: string;
  return_number: string;
  return_date: string;
  material_request_id: string | null;
  is_voided: boolean;
  lines: ReturnLineForReplacement[];
}

/**
 * F013-T5 (#337): the Material Return `id` as a Replacement reads it, or undefined when there is none. With `locked`, its
 * row is taken FOR SHARE: a Replacement takes it before its Material Request, in the order a Material Return void locks
 * them (decision on the L17 deadlock), and reads its rules again under the Material Request's lock (P5).
 */
export async function materialReturnForReplacement(
  runner: pg.Pool | pg.PoolClient,
  id: string,
  { locked = false }: { locked?: boolean } = {}
): Promise<MaterialReturnForReplacement | undefined> {
  const header = await runner.query(
    `SELECT r.id, r.return_number::text AS return_number, r.return_date::text AS return_date, r.material_request_id, r.is_voided FROM material_returns r WHERE r.id = $1${locked ? ' FOR SHARE' : ''}`,
    [id]
  );
  if (header.rows.length === 0) {
    return undefined;
  }
  const lines = await runner.query(
    `SELECT l.id, l.position, l.is_usable, l.is_voided, l.stock_material_id, sm.name AS stock_material_name, sm.is_active AS stock_material_is_active,
            trim_scale(l.quantity)::text AS quantity, u.id AS unit_id, u.name AS unit_name, trim_scale(l.request_unit_quantity)::text AS request_unit_quantity,
            trim_scale(${replaceable('l')})::text AS replaceable, il.requested_item_id, ri.requestable_material_id, ru.id AS request_unit_id, ru.name AS request_unit_name
     FROM material_return_lines l
     ${joinIssueLine('il', 'l.material_issue_line_id')}
     ${leftJoinRequestedItem('ri', 'il.requested_item_id')}
     ${joinCatalogListEntry('unit', 'ru', 'ri.request_unit_id')}
     ${joinStockMaterial('sm', 'l.stock_material_id')}
     ${joinUnitEntry('u', 'l.unit_id')}
     WHERE l.material_return_id = $1 AND l.material_issue_line_id IS NOT NULL
     ORDER BY l.position`,
    [id]
  );
  return {
    ...header.rows[0],
    lines: lines.rows.map((line: any) => ({
      id: line.id,
      position: line.position,
      is_usable: line.is_usable,
      is_voided: line.is_voided,
      stock_material: { id: line.stock_material_id, name: line.stock_material_name, is_active: line.stock_material_is_active },
      quantity: line.quantity,
      unit: { unit_id: line.unit_id, name: line.unit_name },
      request_unit_quantity: line.request_unit_quantity,
      replaceable: line.replaceable,
      requested_item_id: line.requested_item_id,
      requestable_material_id: line.requestable_material_id,
      request_unit: { unit_id: line.request_unit_id, name: line.request_unit_name },
    })),
  };
}

/** F013-T2 (#334): the "รับคืนวัสดุ" list and a Material Return's page, for a holder of material-request:view (#332 Q17). */
export class MaterialReturnReadService {
  private readonly db: pg.Pool | any;

  constructor(options: { db: pg.Pool | any }) {
    this.db = options.db;
  }

  /**
   * A page of every Material Return, newest first, with how many there are. Newest is the largest Return Number, the
   * order they were recorded, whatever their Material Return Dates (#334 R1, as #306 SQ2); the sequence makes it unique
   * (material_returns_return_number_key), so the order needs no tiebreak.
   */
  async list({ limit, offset }: { limit: number; offset: number }): Promise<MaterialReturnList> {
    // The count joins the page, so a page past the end still says how many there are.
    const res = await this.db.query(
      `WITH counted AS (SELECT count(*)::int AS total_count FROM material_returns),
            paged AS (
              SELECT ${HEADER_COLUMNS}, r.return_number AS return_order,
                     (SELECT count(*)::int FROM material_return_lines cl WHERE cl.material_return_id = r.id) AS line_count
              FROM ${HEADER_TABLES}
              ORDER BY r.return_number DESC
              LIMIT $1 OFFSET $2
            )
       SELECT p.*, c.total_count
       FROM counted c
       LEFT JOIN paged p ON true
       ORDER BY p.return_order DESC`,
      [limit, offset]
    );
    // counted gives one row however many there are.
    const totalCount: number = res.rows[0].total_count;
    const items: MaterialReturnRow[] = res.rows
      .filter((row: any) => row.id !== null)
      .map((row: any) => ({
        id: row.id,
        return_number: row.return_number,
        return_date: row.return_date,
        material_request_id: row.material_request_id,
        request_number: row.request_number,
        requested_by: row.requested_by,
        requested_by_username: row.requested_by_username,
        source_note: row.source_note,
        returned_by_name: row.returned_by_name,
        line_count: row.line_count,
        recorded_by: row.recorded_by,
        recorded_by_username: row.recorded_by_username,
        is_voided: row.is_voided,
      }));
    return { items, limit, offset, total_count: totalCount, has_more: offset + items.length < totalCount };
  }

  /**
   * The Material Return `id` with its lines and history, or undefined when there is none. F013-T4 (#336 R11): a void
   * changes its header, lines and history at once, so they are read in one snapshot.
   */
  async read(id: string): Promise<(MaterialReturnPage & { has_replaceable_line: boolean }) | undefined> {
    const client: pg.PoolClient = await this.db.connect();
    try {
      await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      // F013-T5 (#337 R11): and whether an Unusable Return Line in effect has some of what came back not yet replaced,
      // for "จ่ายทดแทน"; a line without a Material Request has no Replaceable.
      const header = await client.query(
        `SELECT ${HEADER_COLUMNS}, r.note, r.recorded_at, r.version,
                EXISTS (SELECT 1 FROM material_return_lines rl
                        WHERE rl.material_return_id = r.id AND NOT rl.is_usable AND ${inEffect('rl', 'r')}
                          AND ${replaceable('rl')} > 0) AS has_replaceable_line
         FROM ${HEADER_TABLES}
         WHERE r.id = $1`,
        [id]
      );
      const row = header.rows[0];
      if (!row) {
        await client.query('COMMIT');
        return undefined;
      }
      const lines = await returnLinesWhere(client, 'r.id = $1', id);
      const history = await client.query(
        `SELECT h.version, h.kind, h.reason, h.recorded_by, u.username AS recorded_by_username, h.recorded_at
         FROM material_return_history h
         JOIN users u ON u.id = h.recorded_by
         WHERE h.material_return_id = $1
         ORDER BY h.version`,
        [id]
      );
      await client.query('COMMIT');
      return {
        id: row.id,
        return_number: row.return_number,
        return_date: row.return_date,
        material_request_id: row.material_request_id,
        request_number: row.request_number,
        requested_by: row.requested_by,
        requested_by_username: row.requested_by_username,
        source_note: row.source_note,
        returned_by_name: row.returned_by_name,
        note: row.note,
        recorded_by: row.recorded_by,
        recorded_by_username: row.recorded_by_username,
        recorded_at: new Date(row.recorded_at).toISOString(),
        version: row.version,
        is_voided: row.is_voided,
        lines: lines.map(({ material_return_id: _id, ...line }) => line),
        history: history.rows.map((entry: any) => ({ ...entry, recorded_at: new Date(entry.recorded_at).toISOString() })),
        has_replaceable_line: row.has_replaceable_line,
      };
    } catch (err) {
      await rollbackQuietly(client);
      throw err;
    } finally {
      client.release();
    }
  }
}

/**
 * F013-T6 (#338 R4, #332 Q14): the Material Returns in effect with a Return Line in effect naming one of the Issue Lines
 * `issueLineIds`, lowest Return Number first: what holds those lines against a void of their Material Issue. A void reads
 * it under the Material Request lock, which a Material Return and its void take too (P5).
 */
export async function materialReturnsHoldingIssueLines(runner: pg.Pool | pg.PoolClient, issueLineIds: string[]): Promise<InEffectMaterialReturn[]> {
  const res = await runner.query(
    `SELECT DISTINCT r.id AS material_return_id, r.return_number::text AS return_number, r.return_number AS return_order
     FROM material_return_lines l
     JOIN material_returns r ON r.id = l.material_return_id
     WHERE l.material_issue_line_id = ANY($1::uuid[]) AND ${inEffect('l', 'r')}
     ORDER BY r.return_number`,
    [issueLineIds]
  );
  return res.rows.map(({ material_return_id, return_number }: any) => ({ material_return_id, return_number }));
}

// F013-T7 (#339 R6, SQ1): what came back of an Issue Line: the Base Quantity its Return Lines in effect name, Usable and
// Unusable together (`returnedBaseQuantity`), each Material Return in effect holding it with its Material Return Date,
// lowest Return Number first, and each Material Return that named it only by Return Lines voided since, which still
// keep the line on its Stock Material (0038's material_return_lines_issue_line_fkey).
export interface IssueLineReturns {
  returned: string;
  holders: (InEffectMaterialReturn & { return_date: string })[];
  voided: InEffectMaterialReturn[];
}

/**
 * F013-T7 (#339): of each of the Issue Lines `issueLineIds`, what came back of it. An Issue Correction reads it under the
 * Material Request lock, which a Material Return and its void take too (P5).
 */
export async function returnsOfIssueLines(runner: pg.Pool | pg.PoolClient, issueLineIds: string[]): Promise<Map<string, IssueLineReturns>> {
  const returned = await runner.query(`SELECT il.id, trim_scale(${returnedBaseQuantity('il.id')})::text AS returned FROM unnest($1::uuid[]) AS il(id)`, [issueLineIds]);
  const naming = await runner.query(
    `SELECT l.material_issue_line_id, r.id AS material_return_id, r.return_number::text AS return_number, r.return_date::text AS return_date,
            bool_or(${inEffect('l', 'r')}) AS in_effect
     FROM material_return_lines l
     JOIN material_returns r ON r.id = l.material_return_id
     WHERE l.material_issue_line_id = ANY($1::uuid[])
     GROUP BY l.material_issue_line_id, r.id
     ORDER BY r.return_number`,
    [issueLineIds]
  );
  return new Map(
    returned.rows.map(({ id, returned: base }: any) => {
      const rows = naming.rows.filter(({ material_issue_line_id: lineId }: any) => lineId === id);
      return [
        id,
        {
          returned: base,
          holders: rows.filter(({ in_effect: held }: any) => held).map(({ material_return_id, return_number, return_date }: any) => ({ material_return_id, return_number, return_date })),
          voided: rows.filter(({ in_effect: held }: any) => !held).map(({ material_return_id, return_number }: any) => ({ material_return_id, return_number })),
        },
      ];
    })
  );
}
