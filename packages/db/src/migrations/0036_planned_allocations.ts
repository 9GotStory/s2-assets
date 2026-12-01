import { Kysely, sql } from 'kysely';

// F011-T2 (#272, #270): the Planned Allocations (วัสดุที่จะจ่าย) of a Decision that is ให้จ่าย. Each row names one Stock
// Material, at most once per Decision, with a quantity counted in the Request Unit, the Conversion Snapshot of that Unit
// then and the Base Quantity (P2, Q16, ADR 0004). The Request Unit is the one recorded on the Requested Item, so the row
// keeps only the Base Unit and the factor (#272 start decision SQ3). A Decision with none is ไม่ให้จ่าย, and the Allowed
// Quantity is their sum, stored nowhere (P1). The service holds a Decision to 50 rows (P2).

export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable('planned_allocations')
    .addColumn('id', 'uuid', (col) => col.primaryKey().defaultTo(sql`gen_random_uuid()`).notNull())
    .addColumn('decision_id', 'uuid', (col) => col.references('requested_item_decisions.id').onDelete('restrict').notNull())
    .addColumn('stock_material_id', 'uuid', (col) => col.references('stock_materials.id').onDelete('restrict').notNull())
    // In the Request Unit, never rounded (Q17).
    .addColumn('quantity', 'numeric(18, 4)', (col) => col.notNull().check(sql`quantity > 0`))
    // The Conversion Snapshot: the Base Unit and the factor of the Request Unit then, as a Stock Movement keeps them.
    .addColumn('base_unit_id', 'uuid', (col) => col.references('units.id').onDelete('restrict').notNull())
    .addColumn('conversion_factor', 'numeric(18, 4)', (col) => col.notNull().check(sql`conversion_factor > 0`))
    .addColumn('base_quantity', 'numeric(18, 4)', (col) => col.notNull().check(sql`base_quantity > 0`))
    // A Stock Material once per Decision (Q4); the pair also backs the reads of a Decision's rows.
    .addUniqueConstraint('planned_allocations_decision_id_stock_material_id_key', ['decision_id', 'stock_material_id'])
    .execute();

  // Nobody changes or removes a Planned Allocation, not even through the database, as for Decisions (Q22).
  await sql`CREATE FUNCTION refuse_planned_allocation_change() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
              RAISE EXCEPTION 'Planned Allocations are append-only: % refused', TG_OP USING ERRCODE = 'restrict_violation';
            END
            $$`.execute(db);
  await sql`CREATE TRIGGER planned_allocations_append_only BEFORE UPDATE OR DELETE ON planned_allocations
            FOR EACH ROW EXECUTE FUNCTION refuse_planned_allocation_change()`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  // Refuse a destructive rollback while a Planned Allocation exists (#272, #270 P13).
  const facts = await sql<{ count: string }>`SELECT count(*)::text AS count FROM planned_allocations`.execute(db);
  if (Number(facts.rows[0].count) > 0) {
    throw new Error('Refusing destructive rollback: Planned Allocations exist');
  }

  await db.schema.dropTable('planned_allocations').execute();
  await sql`DROP FUNCTION refuse_planned_allocation_change()`.execute(db);
}
