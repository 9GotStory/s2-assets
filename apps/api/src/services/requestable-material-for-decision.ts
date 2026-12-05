import type pg from 'pg';

// F011-T2 (#272): the read the Material Request module asks the Requestable Material module through when a Requested
// Item is decided as ให้จ่าย, and for the decide form (#270 P4, P6; CODING_STANDARDS, "A feature's code gets its own
// files"); from F011-T6 (#276), also whether a planned Stock Material is still a current Compatible Stock Material. A
// leaf of the Requestable Material module: it imports nothing but pg's types.

// What deciding a Requested Item, and issuing for it (F012-T1, #305), needs of its Requestable Material.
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
            ARRAY(${currentCompatibleStockMaterialIds('r.id')} ORDER BY c.stock_material_id) AS compatible_stock_material_ids
     FROM requestable_materials r WHERE r.id = $1`,
    [id]
  );
  return res.rows[0];
}

/**
 * SQL selecting, as c.stock_material_id, the current Compatible Stock Materials (ใช้อยู่) of the Requestable Material that
 * `requestable` names, Inactive ones included (#270 Q5): what a decide may plan, and, through `currentlyCompatible`, what
 * the Material Request page reads as not ended (F011-T6, #276; CODING_STANDARDS, "A derived condition has one SQL
 * source").
 */
const currentCompatibleStockMaterialIds = (requestable: string): string =>
  `SELECT c.stock_material_id FROM compatible_stock_materials c WHERE c.requestable_material_id = ${requestable} AND c.is_current`;

/** SQL that holds while the Stock Material that `stockMaterial` names is one of them. */
export const currentlyCompatible = (requestable: string, stockMaterial: string): string => `${stockMaterial} IN (${currentCompatibleStockMaterialIds(requestable)})`;
