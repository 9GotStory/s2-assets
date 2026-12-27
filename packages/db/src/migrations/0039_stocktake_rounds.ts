import { Kysely, sql } from 'kysely';

// F014-T1 (#393, #392 P1): Feature 014's one migration. The Stocktake Round (รอบตรวจนับวัสดุ) with its chosen Material
// Categories, its Stocktake Items, its history, their Count Revisions and Count Corrections, the count an Adjustment Line
// cites, and the recording number of a Stock Movement (Q24). The tables already hold what the later tickets write: an
// edit, a Late Addition, a count, a close, a Reopen and a void.

export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable('stocktake_rounds')
    .addColumn('id', 'uuid', (col) => col.primaryKey().defaultTo(sql`gen_random_uuid()`).notNull())
    // P8: a name of at most 200 characters, notes of at most 2000.
    .addColumn('name', 'varchar(200)', (col) => col.notNull().check(sql`btrim(name) <> ''`))
    // A Buddhist-era year used as a label, never worked out from the start date (Q2).
    .addColumn('fiscal_year', 'integer', (col) => col.notNull().check(sql`fiscal_year BETWEEN 1000 AND 9999`))
    .addColumn('start_date', 'date', (col) => col.notNull())
    .addColumn('notes', 'varchar(2000)', (col) => col.check(sql`btrim(notes) <> ''`))
    .addColumn('state', 'varchar(10)', (col) => col.defaultTo('OPEN').notNull().check(sql`state IN ('OPEN', 'CLOSED', 'VOIDED')`))
    .addColumn('opened_by', 'uuid', (col) => col.references('users.id').onDelete('restrict').notNull())
    .addColumn('recorded_at', 'timestamptz', (col) => col.defaultTo(sql`now()`).notNull())
    .addColumn('version', 'integer', (col) => col.defaultTo(1).notNull().check(sql`version >= 1`))
    .execute();
  // Q2: at most one Stocktake Round is open at a time; an open Verification Round makes no difference (P2).
  await sql`CREATE UNIQUE INDEX stocktake_rounds_one_open ON stocktake_rounds (state) WHERE state = 'OPEN'`.execute(db);

  // The Material Categories a Round was opened with (Q3), each under its name then (#393 SQ1), ไม่มีหมวด as a row that
  // names none; a Round with no row covers the whole catalog.
  await db.schema
    .createTable('stocktake_round_categories')
    .addColumn('stocktake_round_id', 'uuid', (col) => col.references('stocktake_rounds.id').onDelete('restrict').notNull())
    .addColumn('material_category_id', 'uuid', (col) => col.references('material_categories.id').onDelete('restrict'))
    .addColumn('material_category_name', 'varchar(200)', (col) => col.check(sql`btrim(material_category_name) <> ''`))
    .addCheckConstraint('stocktake_round_categories_named', sql`(material_category_id IS NULL) = (material_category_name IS NULL)`)
    .addUniqueConstraint('stocktake_round_categories_once', ['stocktake_round_id', 'material_category_id'], (constraint) => constraint.nullsNotDistinct())
    .execute();

  // One Stock Material in a Round, with how and when it joined, the identity the catalog showed then and its Snapshot
  // Quantity (MST-02, MST-18). No write updates or removes one: the stored values are the record.
  await db.schema
    .createTable('stocktake_items')
    .addColumn('id', 'uuid', (col) => col.primaryKey().defaultTo(sql`gen_random_uuid()`).notNull())
    .addColumn('stocktake_round_id', 'uuid', (col) => col.references('stocktake_rounds.id').onDelete('restrict').notNull())
    .addColumn('stock_material_id', 'uuid', (col) => col.references('stock_materials.id').onDelete('restrict').notNull())
    .addColumn('joined_as', 'varchar(20)', (col) => col.notNull().check(sql`joined_as IN ('OPENING', 'LATE_ADDITION')`))
    // A Late Addition's reason (MST-06).
    .addColumn('reason', 'varchar(2000)', (col) => col.check(sql`btrim(reason) <> ''`))
    .addColumn('recorded_by', 'uuid', (col) => col.references('users.id').onDelete('restrict').notNull())
    // The start of the statement that read its Snapshot Quantity, not of its transaction: no count of it is earlier (Q5).
    .addColumn('joined_at', 'timestamptz', (col) => col.defaultTo(sql`statement_timestamp()`).notNull())
    .addColumn('name', 'varchar(200)', (col) => col.notNull().check(sql`btrim(name) <> ''`))
    .addColumn('brand_name', 'varchar(200)', (col) => col.check(sql`btrim(brand_name) <> ''`))
    .addColumn('model', 'varchar(200)', (col) => col.check(sql`btrim(model) <> ''`))
    .addColumn('specification', 'varchar(500)', (col) => col.check(sql`btrim(specification) <> ''`))
    .addColumn('material_category_id', 'uuid', (col) => col.references('material_categories.id').onDelete('restrict'))
    .addColumn('material_category_name', 'varchar(200)', (col) => col.check(sql`btrim(material_category_name) <> ''`))
    .addColumn('base_unit_id', 'uuid', (col) => col.references('units.id').onDelete('restrict').notNull())
    .addColumn('base_unit_name', 'varchar(200)', (col) => col.notNull().check(sql`btrim(base_unit_name) <> ''`))
    .addColumn('is_active', 'boolean', (col) => col.notNull())
    // A sum of Stock Movements, which may pass the bound of one of them, so it has none of its own (#393 R3).
    .addColumn('snapshot_quantity', 'numeric', (col) => col.notNull())
    .addColumn('has_stock_movement', 'boolean', (col) => col.notNull())
    .addCheckConstraint('stocktake_items_late_addition_reason', sql`(joined_as = 'LATE_ADDITION') = (reason IS NOT NULL)`)
    .addCheckConstraint('stocktake_items_category_named', sql`(material_category_id IS NULL) = (material_category_name IS NULL)`)
    .addCheckConstraint('stocktake_items_no_movement_is_zero', sql`has_stock_movement OR snapshot_quantity = 0`)
    // A Stock Material once per Round.
    .addUniqueConstraint('stocktake_items_stock_material_once', ['stocktake_round_id', 'stock_material_id'])
    .execute();
  await sql`CREATE INDEX idx_stocktake_items_stock_material ON stocktake_items (stock_material_id)`.execute(db);

  // A Round's history: one event per open, edit, close, Reopen or void.
  await db.schema
    .createTable('stocktake_round_events')
    .addColumn('id', 'uuid', (col) => col.primaryKey().defaultTo(sql`gen_random_uuid()`).notNull())
    .addColumn('stocktake_round_id', 'uuid', (col) => col.references('stocktake_rounds.id').onDelete('restrict').notNull())
    .addColumn('kind', 'varchar(10)', (col) => col.notNull().check(sql`kind IN ('OPENED', 'EDITED', 'CLOSED', 'REOPENED', 'VOIDED')`))
    .addColumn('reason', 'varchar(2000)', (col) => col.check(sql`btrim(reason) <> ''`))
    // An edit's before and after of each field it changed.
    .addColumn('changes', 'jsonb', (col) => col.defaultTo(sql`'[]'::jsonb`).notNull())
    // A close's figures at that moment.
    .addColumn('item_count', 'integer', (col) => col.check(sql`item_count >= 0`))
    .addColumn('counted_count', 'integer', (col) => col.check(sql`counted_count >= 0`))
    .addColumn('not_counted_count', 'integer', (col) => col.check(sql`not_counted_count >= 0`))
    .addColumn('difference_count', 'integer', (col) => col.check(sql`difference_count >= 0`))
    .addColumn('awaiting_adjustment_count', 'integer', (col) => col.check(sql`awaiting_adjustment_count >= 0`))
    .addColumn('movement_to_review_count', 'integer', (col) => col.check(sql`movement_to_review_count >= 0`))
    .addColumn('recorded_by', 'uuid', (col) => col.references('users.id').onDelete('restrict').notNull())
    .addColumn('recorded_at', 'timestamptz', (col) => col.defaultTo(sql`now()`).notNull())
    .addCheckConstraint('stocktake_round_events_reason_by_kind', sql`(kind IN ('REOPENED', 'VOIDED')) = (reason IS NOT NULL)`)
    .addCheckConstraint('stocktake_round_events_edit_lists_changes', sql`jsonb_typeof(changes) = 'array' AND (kind = 'EDITED') = (changes <> '[]'::jsonb)`)
    .addCheckConstraint(
      'stocktake_round_events_close_figures',
      sql`num_nonnulls(item_count, counted_count, not_counted_count, difference_count, awaiting_adjustment_count, movement_to_review_count)
          = CASE WHEN kind = 'CLOSED' THEN 6 ELSE 0 END`
    )
    .execute();
  await sql`CREATE INDEX idx_stocktake_round_events_round ON stocktake_round_events (stocktake_round_id)`.execute(db);

  // A count of an Item (Q5 to Q7, Q11): what was counted, when, and what the system knew at that moment (ADR 0008). A write
  // only ever changes is_voided.
  await db.schema
    .createTable('stocktake_count_revisions')
    .addColumn('id', 'uuid', (col) => col.primaryKey().defaultTo(sql`gen_random_uuid()`).notNull())
    .addColumn('stocktake_item_id', 'uuid', (col) => col.references('stocktake_items.id').onDelete('restrict').notNull())
    .addColumn('revision_number', 'integer', (col) => col.notNull().check(sql`revision_number >= 1`))
    // 0 is a count of nothing; an Item Not Counted has no row (MST-04).
    .addColumn('original_quantity', 'numeric(18, 4)', (col) => col.notNull().check(sql`original_quantity >= 0`))
    .addColumn('original_unit_id', 'uuid', (col) => col.references('units.id').onDelete('restrict').notNull())
    .addColumn('base_unit_id', 'uuid', (col) => col.references('units.id').onDelete('restrict').notNull())
    .addColumn('conversion_factor', 'numeric(18, 4)', (col) => col.notNull().check(sql`conversion_factor > 0`))
    .addColumn('base_quantity', 'numeric(18, 4)', (col) => col.notNull().check(sql`base_quantity >= 0`))
    .addColumn('counted_at', 'timestamptz', (col) => col.notNull())
    // A sum of Stock Movements, as a Snapshot Quantity is.
    .addColumn('expected_quantity', 'numeric', (col) => col.notNull())
    // The highest recording number of its Stock Material's Stock Movements when it was recorded, 0 with none (Q24).
    .addColumn('last_recording_number', 'bigint', (col) => col.notNull().check(sql`last_recording_number >= 0`))
    .addColumn('note', 'varchar(2000)', (col) => col.check(sql`btrim(note) <> ''`))
    .addColumn('is_voided', 'boolean', (col) => col.defaultTo(false).notNull())
    .addColumn('recorded_by', 'uuid', (col) => col.references('users.id').onDelete('restrict').notNull())
    .addColumn('recorded_at', 'timestamptz', (col) => col.defaultTo(sql`now()`).notNull())
    .addUniqueConstraint('stocktake_count_revisions_number_once', ['stocktake_item_id', 'revision_number'])
    .execute();

  // Why a Count Revision was voided, by whom and when (Q11).
  await db.schema
    .createTable('stocktake_count_corrections')
    .addColumn('id', 'uuid', (col) => col.primaryKey().defaultTo(sql`gen_random_uuid()`).notNull())
    .addColumn('count_revision_id', 'uuid', (col) => col.references('stocktake_count_revisions.id').onDelete('restrict').notNull())
    .addColumn('reason', 'varchar(2000)', (col) => col.notNull().check(sql`btrim(reason) <> ''`))
    .addColumn('recorded_by', 'uuid', (col) => col.references('users.id').onDelete('restrict').notNull())
    .addColumn('recorded_at', 'timestamptz', (col) => col.defaultTo(sql`now()`).notNull())
    .addUniqueConstraint('stocktake_count_corrections_once', ['count_revision_id'])
    .execute();

  // Q9: the count an Adjustment Line was recorded for, cited by one line in effect; a void frees it.
  await sql`ALTER TABLE stock_adjustment_lines
              ADD COLUMN count_revision_id uuid REFERENCES stocktake_count_revisions (id) ON DELETE RESTRICT`.execute(db);
  await sql`CREATE UNIQUE INDEX stock_adjustment_lines_count_cited_once ON stock_adjustment_lines (count_revision_id) WHERE NOT is_voided`.execute(db);

  // Q24: the running number a Stock Movement is given as it is added. Every write that adds one holds its Stock Material's
  // lock, so for one Stock Material the numbers follow the order the writes finished in; among the existing ones, which no
  // count refers to, the order means nothing. No order and no balance reads it: those are by Effective Date (MSL-07).
  await sql`ALTER TABLE stock_movements
              ADD COLUMN recording_number bigint GENERATED ALWAYS AS IDENTITY CONSTRAINT stock_movements_recording_number_key UNIQUE`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  // Refuse a destructive rollback while a Stocktake Round or a retry receipt of its writes exists (P1). Items, counts,
  // history and citations exist only with their Round, so this covers them too.
  const facts = await sql<{ count: string }>`
    SELECT ((SELECT count(*) FROM stocktake_rounds)
            + (SELECT count(*) FROM registration_retry_tokens WHERE operation LIKE 'stocktake:%'))::text AS count`.execute(db);
  if (Number(facts.rows[0].count) > 0) {
    throw new Error('Refusing destructive rollback: Stocktake Rounds or their retry receipts exist');
  }

  // Dropping a column drops its index, constraint and sequence.
  await sql`ALTER TABLE stock_movements DROP COLUMN recording_number`.execute(db);
  await sql`ALTER TABLE stock_adjustment_lines DROP COLUMN count_revision_id`.execute(db);
  await db.schema.dropTable('stocktake_count_corrections').execute();
  await db.schema.dropTable('stocktake_count_revisions').execute();
  await db.schema.dropTable('stocktake_round_events').execute();
  await db.schema.dropTable('stocktake_items').execute();
  await db.schema.dropTable('stocktake_round_categories').execute();
  await db.schema.dropTable('stocktake_rounds').execute();
}
