import pg from 'pg';
import { joinCatalogListEntry, joinUnitEntry } from './catalog-list-entries.ts';
import { joinIssueLine } from './material-issue-joins.ts';
import { joinMaterialRequest, leftJoinRequestedItem } from './material-request-joins.ts';
import { joinMaterialReturn, joinReturnLine } from './material-return-joins.ts';
import { replacementLineInEffect } from './replacement-replaced.ts';
import { requestableMaterialNamesOf } from './requestable-material-read.service.ts';
import { rollbackQuietly } from './retryable-write.ts';
import { joinStockMaterial } from './stock-material-joins.ts';

// F013-T5 (#337, #332): the reads of the Replacements (จ่ายทดแทน): a Replacement's page, the Replacements of a Material
// Request as its page shows them, and what holds a Stock Material or a Return Line for other modules' rules. Every name
// is as it is now.

// The void of a Replacement Line: the reason, who voided it and when, from its VOIDED entry.
export interface VoidedReplacementFacts {
  reason: string;
  voided_by: string;
  voided_by_username: string;
  voided_at: string;
}

// A Replacement Line as the office reads it (R10): the Return Line it replaces, with the Stock Material that came back,
// the Requested Item and its Requestable Material, the Stock Material handed out, the quantity and Unit, what it counts
// in the Request Unit and its Base Quantity in the Base Unit. Quantities are decimal strings without trailing zeros.
export interface ReplacementLine {
  id: string;
  position: number;
  return_line: { id: string; position: number; stock_material_name: string };
  requested_item_id: string;
  requestable_material_name: string;
  stock_material_id: string;
  stock_material_name: string;
  quantity: string;
  unit: { unit_id: string; name: string };
  request_unit: { unit_id: string; name: string };
  request_unit_quantity: string;
  base_quantity: string;
  base_unit: { unit_id: string; name: string };
  // ยกเลิกแล้ว, and then the reason, who voided it and when; null while it is in effect.
  is_voided: boolean;
  voided: VoidedReplacementFacts | null;
}

// A Replacement as the office reads it on its Material Request's page (R11).
export interface ReplacementDetail {
  id: string;
  // A bigint as a string of digits.
  replacement_number: string;
  replacement_date: string;
  material_return_id: string;
  return_number: string;
  recipient_name: string | null;
  reason: string;
  note: string | null;
  recorded_by: string;
  recorded_by_username: string;
  recorded_at: string;
  // ยกเลิกแล้ว as a whole.
  is_voided: boolean;
  // In their order.
  lines: ReplacementLine[];
}

// What the Requester reads of a Replacement of their own Material Request (SQ6): what they were given in place of what
// came back Unusable and when, struck through when voided, with no id, reason, note, recorder, Base Quantity or stock
// figure.
export interface RequesterReplacementLine {
  requested_item_id: string;
  stock_material_name: string;
  quantity: string;
  unit: { unit_id: string; name: string };
  is_voided: boolean;
}

export interface RequesterReplacement {
  replacement_number: string;
  replacement_date: string;
  recipient_name: string | null;
  is_voided: boolean;
  lines: RequesterReplacementLine[];
}

// An entry of a Replacement's history, oldest first: RECORDED, and each void, VOIDED with its reason (null on RECORDED).
export interface ReplacementHistoryEntry {
  version: number;
  kind: 'RECORDED' | 'VOIDED';
  reason: string | null;
  recorded_by: string;
  recorded_by_username: string;
  recorded_at: string;
}

// A Replacement's page (R10): what its Material Request's page shows of it, with that Material Request, its Requester,
// the version a void expects and its history.
export interface ReplacementPage extends ReplacementDetail {
  material_request_id: string;
  request_number: string;
  requested_by: string;
  requested_by_username: string;
  version: number;
  history: ReplacementHistoryEntry[];
}

const requesterPartOf = (replacement: ReplacementDetail): RequesterReplacement => ({
  replacement_number: replacement.replacement_number,
  replacement_date: replacement.replacement_date,
  recipient_name: replacement.recipient_name,
  is_voided: replacement.is_voided,
  lines: replacement.lines.map(({ requested_item_id, stock_material_name, quantity, unit, is_voided }) => ({ requested_item_id, stock_material_name, quantity, unit, is_voided })),
});

// What a Replacement's page and its Material Request's page both show of a Replacement `rp`.
const HEADER_COLUMNS = `rp.id, rp.replacement_number::text AS replacement_number, rp.replacement_date::text AS replacement_date, rp.material_return_id,
            mrt.return_number::text AS return_number, rp.recipient_name, rp.reason, rp.note, rp.recorded_by, rb.username AS recorded_by_username, rp.recorded_at,
            rp.is_voided`;
const HEADER_TABLES = `replacements rp
     ${joinMaterialReturn('mrt', 'rp.material_return_id')}
     JOIN users rb ON rb.id = rp.recorded_by`;

const headerOf = (row: any): Omit<ReplacementDetail, 'lines'> => ({
  id: row.id,
  replacement_number: row.replacement_number,
  replacement_date: row.replacement_date,
  material_return_id: row.material_return_id,
  return_number: row.return_number,
  recipient_name: row.recipient_name,
  reason: row.reason,
  note: row.note,
  recorded_by: row.recorded_by,
  recorded_by_username: row.recorded_by_username,
  recorded_at: new Date(row.recorded_at).toISOString(),
  is_voided: row.is_voided,
});

// The Replacement Lines of the Replacements `rp` the SQL condition `condition` picks with `param` as $1, each with its
// Replacement's id, in their order.
const replacementLinesWhere = async (runner: pg.Pool | pg.PoolClient, condition: string, param: string): Promise<(ReplacementLine & { replacement_id: string })[]> => {
  const lines = await runner.query(
    `SELECT l.replacement_id, l.id, l.position, rl.id AS return_line_id, rl.position AS return_line_position, rsm.name AS return_stock_material_name,
            il.requested_item_id, ri.requestable_material_id, l.stock_material_id, sm.name AS stock_material_name, trim_scale(l.quantity)::text AS quantity,
            u.id AS unit_id, u.name AS unit_name, ru.id AS request_unit_id, ru.name AS request_unit_name,
            trim_scale(l.request_unit_quantity)::text AS request_unit_quantity, trim_scale(l.base_quantity)::text AS base_quantity,
            bu.id AS base_unit_id, bu.name AS base_unit_name,
            l.is_voided, v.reason AS voided_reason, v.recorded_by AS voided_by, vu.username AS voided_by_username, v.recorded_at AS voided_at
     FROM replacement_lines l
     JOIN replacements rp ON rp.id = l.replacement_id
     -- The VOIDED entry naming a voided line, which one void records once; only a void names a line.
     LEFT JOIN replacement_history v ON v.replacement_id = l.replacement_id AND v.kind = 'VOIDED'
                                      AND v.facts->'lines' @> jsonb_build_array(jsonb_build_object('line_id', l.id))
     LEFT JOIN users vu ON vu.id = v.recorded_by
     ${joinReturnLine('rl', 'l.material_return_line_id')}
     ${joinStockMaterial('rsm', 'rl.stock_material_id')}
     ${joinIssueLine('il', 'rl.material_issue_line_id')}
     ${leftJoinRequestedItem('ri', 'il.requested_item_id')}
     ${joinCatalogListEntry('unit', 'ru', 'ri.request_unit_id')}
     ${joinStockMaterial('sm', 'l.stock_material_id')}
     ${joinUnitEntry('u', 'l.unit_id')}
     ${joinUnitEntry('bu', 'l.base_unit_id')}
     WHERE ${condition}
     ORDER BY rp.replacement_number, l.position`,
    [param]
  );
  const names = await requestableMaterialNamesOf(runner, [...new Set(lines.rows.map(({ requestable_material_id: id }: any) => id as string))]);
  return lines.rows.map((line: any) => ({
    replacement_id: line.replacement_id,
    id: line.id,
    position: line.position,
    return_line: { id: line.return_line_id, position: line.return_line_position, stock_material_name: line.return_stock_material_name },
    requested_item_id: line.requested_item_id,
    requestable_material_name: names.get(line.requestable_material_id)!,
    stock_material_id: line.stock_material_id,
    stock_material_name: line.stock_material_name,
    quantity: line.quantity,
    unit: { unit_id: line.unit_id, name: line.unit_name },
    request_unit: { unit_id: line.request_unit_id, name: line.request_unit_name },
    request_unit_quantity: line.request_unit_quantity,
    base_quantity: line.base_quantity,
    base_unit: { unit_id: line.base_unit_id, name: line.base_unit_name },
    is_voided: line.is_voided,
    voided: line.is_voided
      ? { reason: line.voided_reason, voided_by: line.voided_by, voided_by_username: line.voided_by_username, voided_at: new Date(line.voided_at).toISOString() }
      : null,
  }));
};

/**
 * The Replacements of the Material Request `requestId`, oldest first, as `runner` reads them: each as the office reads it
 * for a holder of material-request:view (`mayViewReplacements`), and the Requester's part of each for anyone else (SQ6).
 */
export const replacementsOfMaterialRequest = async (
  runner: pg.Pool | pg.PoolClient,
  requestId: string,
  { mayViewReplacements }: { mayViewReplacements: boolean }
): Promise<ReplacementDetail[] | RequesterReplacement[]> => {
  const headers = await runner.query(
    `SELECT ${HEADER_COLUMNS}
     FROM ${HEADER_TABLES}
     WHERE rp.material_request_id = $1
     ORDER BY rp.replacement_number`,
    [requestId]
  );
  const lines = await replacementLinesWhere(runner, 'rp.material_request_id = $1', requestId);
  const replacements: ReplacementDetail[] = headers.rows.map((row: any) => ({
    ...headerOf(row),
    lines: lines.filter(({ replacement_id: id }) => id === row.id).map(({ replacement_id: _id, ...line }) => line),
  }));
  return mayViewReplacements ? replacements : replacements.map(requesterPartOf);
};

// A Replacement as another record's refusal or holder names it.
export interface NamedReplacement {
  replacement_id: string;
  replacement_number: string;
}

/**
 * R9: the Replacements in effect with a Replacement Line in effect naming one of the Return Lines `returnLineIds`, lowest
 * Replacement Number first. A Material Return void reads it under the Material Request lock, which a Replacement takes
 * too (P5).
 */
export async function replacementsHoldingReturnLines(runner: pg.Pool | pg.PoolClient, returnLineIds: string[]): Promise<NamedReplacement[]> {
  const res = await runner.query(
    `SELECT DISTINCT rp.id AS replacement_id, rp.replacement_number::text AS replacement_number, rp.replacement_number AS replacement_order
     FROM replacement_lines l
     JOIN replacements rp ON rp.id = l.replacement_id
     WHERE l.material_return_line_id = ANY($1::uuid[]) AND ${replacementLineInEffect('l', 'rp')}
     ORDER BY rp.replacement_number`,
    [returnLineIds]
  );
  return res.rows.map(({ replacement_id, replacement_number }: any) => ({ replacement_id, replacement_number }));
}

// R12: a Replacement Line in effect of the Stock Materials `$1`, the SQL of the two holder reads below.
const REPLACEMENT_LINES_OF_STOCK_MATERIALS = `replacement_lines l
     JOIN replacements rp ON rp.id = l.replacement_id
     WHERE l.stock_material_id = ANY($1::uuid[]) AND ${replacementLineInEffect('l', 'rp')}`;

/**
 * R12 (#332 Q29): of the Stock Materials `ids`, those a Replacement Line in effect names, each with that Replacement of
 * the lowest Replacement Number: the fifth holder an Opening Balance confirmation or correction names. A write reads it
 * under the Stock Material lock, which a Replacement takes too (P5).
 */
export async function replacementsInEffectOf(runner: pg.Pool | pg.PoolClient, ids: string[]): Promise<Map<string, NamedReplacement>> {
  const res = await runner.query(
    `SELECT DISTINCT ON (l.stock_material_id) l.stock_material_id, rp.id AS replacement_id, rp.replacement_number::text AS replacement_number
     FROM ${REPLACEMENT_LINES_OF_STOCK_MATERIALS}
     ORDER BY l.stock_material_id, rp.replacement_number`,
    [ids]
  );
  return new Map(res.rows.map(({ stock_material_id: id, ...replacement }: any) => [id, replacement]));
}

// R12: such a Replacement with its Replacement Date.
export interface DatedReplacement extends NamedReplacement {
  replacement_date: string;
}

/**
 * R12: of the Stock Materials `ids`, those a Replacement Line in effect dated on or before `date` names, each with the
 * earliest such Replacement, the lowest Replacement Number first on one date. An Opening Balance correction refuses an
 * As-of Date that one would not come after (#332 Q29).
 */
export async function replacementsInEffectOnOrBefore(runner: pg.Pool | pg.PoolClient, ids: string[], date: string): Promise<Map<string, DatedReplacement>> {
  const res = await runner.query(
    `SELECT DISTINCT ON (l.stock_material_id) l.stock_material_id, rp.id AS replacement_id, rp.replacement_number::text AS replacement_number,
            rp.replacement_date::text AS replacement_date
     FROM ${REPLACEMENT_LINES_OF_STOCK_MATERIALS} AND rp.replacement_date <= $2::date
     ORDER BY l.stock_material_id, rp.replacement_date, rp.replacement_number`,
    [ids, date]
  );
  return new Map(res.rows.map(({ stock_material_id: id, ...replacement }: any) => [id, replacement]));
}

/** R10: a Replacement's page, for a holder of material-request:view (#332 Q17). */
export class ReplacementReadService {
  private readonly db: pg.Pool | any;

  constructor(options: { db: pg.Pool | any }) {
    this.db = options.db;
  }

  /**
   * The Replacement `id` with its lines and history, or undefined when there is none. A void changes its header, lines
   * and history at once, so they are read in one snapshot.
   */
  async read(id: string): Promise<ReplacementPage | undefined> {
    const client: pg.PoolClient = await this.db.connect();
    try {
      await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const header = await client.query(
        `SELECT ${HEADER_COLUMNS}, rp.material_request_id, mr.request_number::text AS request_number, mr.requested_by, mr.requested_by_username, rp.version
         FROM ${HEADER_TABLES}
         ${joinMaterialRequest('mr', 'rp.material_request_id')}
         WHERE rp.id = $1`,
        [id]
      );
      const row = header.rows[0];
      if (!row) {
        await client.query('COMMIT');
        return undefined;
      }
      const lines = await replacementLinesWhere(client, 'rp.id = $1', id);
      const history = await client.query(
        `SELECT h.version, h.kind, h.reason, h.recorded_by, u.username AS recorded_by_username, h.recorded_at
         FROM replacement_history h
         JOIN users u ON u.id = h.recorded_by
         WHERE h.replacement_id = $1
         ORDER BY h.version`,
        [id]
      );
      await client.query('COMMIT');
      return {
        ...headerOf(row),
        material_request_id: row.material_request_id,
        request_number: row.request_number,
        requested_by: row.requested_by,
        requested_by_username: row.requested_by_username,
        version: row.version,
        lines: lines.map(({ replacement_id: _id, ...line }) => line),
        history: history.rows.map((entry: any) => ({ ...entry, recorded_at: new Date(entry.recorded_at).toISOString() })),
      };
    } catch (err) {
      await rollbackQuietly(client);
      throw err;
    } finally {
      client.release();
    }
  }
}
