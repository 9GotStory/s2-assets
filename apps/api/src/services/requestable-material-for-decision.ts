import type pg from 'pg';

// F011-T2 (#272): the read the Material Request module asks the Requestable Material module through when a Requested
// Item is decided as ให้จ่าย, and for the decide form (#270 P4, P6; CODING_STANDARDS, "A feature's code gets its own
// files"). A leaf of the Requestable Material module: it imports nothing but pg's types.

// What deciding a Requested Item needs of its Requestable Material.
export interface RequestableMaterialForDecision {
  name: string;
  whole_number_only: boolean;
  // Its current Compatible Stock Materials, Inactive ones included (#270 Q5), in id order.
  compatible_stock_material_ids: string[];
}

/**
 * The Requestable Material `id`, which a Requested Item names. `locked`: a decide first locks it `FOR SHARE`, so that
 * ending or adding a Compatible Stock Material and changing its whole-number setting, each of which locks it `FOR
 * UPDATE`, wait for the decide or are seen by it (#270 P4). Its facts are read in a statement after the lock, whose
 * snapshot sees each such write that committed while the lock waited (PostgreSQL 18, §13.2.1).
 */
export async function requestableMaterialForDecision(client: pg.PoolClient, id: string, { locked = false }: { locked?: boolean } = {}): Promise<RequestableMaterialForDecision> {
  if (locked) {
    await client.query('SELECT 1 FROM requestable_materials WHERE id = $1 FOR SHARE', [id]);
  }
  const res = await client.query(
    `SELECT r.name, r.whole_number_only,
            ARRAY(SELECT c.stock_material_id FROM compatible_stock_materials c WHERE c.requestable_material_id = r.id AND c.is_current ORDER BY c.stock_material_id) AS compatible_stock_material_ids
     FROM requestable_materials r WHERE r.id = $1`,
    [id]
  );
  return res.rows[0];
}
