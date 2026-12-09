import pg from 'pg';
import { joinUnitEntry } from './catalog-list-entries.ts';
import { joinIssueLine } from './material-issue-joins.ts';
import { joinStockMaterial } from './stock-material-joins.ts';

// F013-T1 (#333 R9): the reads of the Material Returns (รับคืนวัสดุ): the Material Returns of a Material Request as its
// page shows them (#332 stories 23, 25). Every name is as it is now. T2 adds the list and a Material Return's page.

// A Return Line as the office reads it: the Issue Line it names with its Material Issue and Requested Item, its Stock
// Material, Usable or not, the quantity and Unit it came back in, what it counts in the Request Unit, and its Base
// Quantity in the Base Unit. Quantities are decimal strings without trailing zeros.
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
  request_unit_quantity: string;
  base_quantity: string;
  base_unit: { unit_id: string; name: string };
}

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
}

export interface RequesterMaterialReturn {
  return_number: string;
  return_date: string;
  returned_by_name: string | null;
  lines: RequesterReturnLine[];
}

const requesterPartOf = (materialReturn: MaterialReturnDetail): RequesterMaterialReturn => ({
  return_number: materialReturn.return_number,
  return_date: materialReturn.return_date,
  returned_by_name: materialReturn.returned_by_name,
  lines: materialReturn.lines.map(({ requested_item_id, stock_material_name, is_usable, quantity, unit }) => ({ requested_item_id, stock_material_name, is_usable, quantity, unit })),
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
    `SELECT r.id, r.return_number::text AS return_number, r.return_date::text AS return_date, r.returned_by_name, r.note, r.recorded_by, rb.username AS recorded_by_username, r.recorded_at
     FROM material_returns r
     JOIN users rb ON rb.id = r.recorded_by
     WHERE r.material_request_id = $1
     ORDER BY r.return_number`,
    [requestId]
  );
  const lines = await runner.query(
    `SELECT l.material_return_id, l.id, l.position, l.material_issue_line_id, il.material_issue_id, il.issue_number::text AS issue_number, il.requested_item_id,
            l.stock_material_id, sm.name AS stock_material_name, l.is_usable, trim_scale(l.quantity)::text AS quantity, u.id AS unit_id, u.name AS unit_name,
            trim_scale(l.request_unit_quantity)::text AS request_unit_quantity, trim_scale(l.base_quantity)::text AS base_quantity, bu.id AS base_unit_id, bu.name AS base_unit_name
     FROM material_return_lines l
     JOIN material_returns r ON r.id = l.material_return_id
     ${joinIssueLine('il', 'l.material_issue_line_id')}
     ${joinStockMaterial('sm', 'l.stock_material_id')}
     ${joinUnitEntry('u', 'l.unit_id')}
     ${joinUnitEntry('bu', 'l.base_unit_id')}
     WHERE r.material_request_id = $1
     ORDER BY l.position`,
    [requestId]
  );
  const returns: MaterialReturnDetail[] = headers.rows.map((row: any) => ({
    ...row,
    recorded_at: new Date(row.recorded_at).toISOString(),
    lines: lines.rows
      .filter(({ material_return_id: id }: any) => id === row.id)
      .map((line: any) => ({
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
        request_unit_quantity: line.request_unit_quantity,
        base_quantity: line.base_quantity,
        base_unit: { unit_id: line.base_unit_id, name: line.base_unit_name },
      })),
  }));
  return mayViewReturns ? returns : returns.map(requesterPartOf);
};
