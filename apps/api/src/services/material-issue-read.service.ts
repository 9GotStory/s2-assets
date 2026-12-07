import pg from 'pg';
import { joinUnitEntry } from './catalog-list-entries.ts';
import { joinMaterialRequest, joinRequestedItem } from './material-request-joins.ts';
import { plannedIn } from './material-request-plan.ts';
import { requestableMaterialNamesOf } from './requestable-material-read.service.ts';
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
  is_off_plan: boolean;
}

// A Material Issue's page (#306 R2).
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
  // In their order.
  lines: MaterialIssueLine[];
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
            mr.requested_by, mr.requested_by_username, mi.recipient_name, mi.recorded_by, rb.username AS recorded_by_username`;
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
            NOT ${plannedIn('l.decision_id', 'l.stock_material_id')} AS is_off_plan
     FROM material_issue_lines l
     JOIN material_issues mi ON mi.id = l.material_issue_id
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
}

export interface RequesterMaterialIssue {
  issue_number: string;
  issue_date: string;
  recipient_name: string | null;
  lines: RequesterIssueLine[];
}

const requesterPartOf = (issue: MaterialIssueDetail): RequesterMaterialIssue => ({
  issue_number: issue.issue_number,
  issue_date: issue.issue_date,
  recipient_name: issue.recipient_name,
  lines: issue.lines.map((line) => ({ requested_item_id: line.requested_item_id, stock_material_name: line.stock_material_name, quantity: line.quantity, unit: line.unit })),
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
                     (SELECT count(*)::int FROM material_issue_lines cl WHERE cl.material_issue_id = mi.id) AS line_count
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
      }));
    return { items, limit, offset, total_count: totalCount, has_more: offset + items.length < totalCount };
  }

  /**
   * The Material Issue `id` with its lines, or undefined when there is none. A Material Issue and its lines are written
   * once and never changed (#304 Q10), so its reads need no shared snapshot.
   */
  async read(id: string): Promise<MaterialIssueDetail | undefined> {
    const [detail] = await materialIssuesWhere(this.db, 'mi.id = $1', id);
    return detail;
  }
}
