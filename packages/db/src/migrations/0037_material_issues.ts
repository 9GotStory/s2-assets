import { Kysely, sql } from 'kysely';

// F012-T1 (#305, #304): the Material Issue (การจ่ายวัสดุ) and its Issue Lines, Feature 012's one migration (Q33).
// - A Material Issue is one hand-over for one Material Request, written once with no Draft and no version: its Issue
//   Number (เลขที่จ่าย) from its own sequence, the Issue Date (วันที่จ่าย), ผู้รับวัสดุ and a note, each optional, and who
//   recorded it when (P1, Q1–Q6, P11).
// - An Issue Line names one Requested Item of that Material Request and one Stock Material, the pair once per Material
//   Issue, with what was handed over (quantity, Unit, Conversion Snapshot, Base Quantity), what it counts in the
//   Request Unit with that Unit's factor then, and the Decision then current (P2, MRQ-36, ADR 0005).
// - Both are append-only (Q10, MRQ-20). Feature 013 decides how a Material Issue is corrected.
// - stock_movements takes the Issue Line as a third source line and the จ่ายวัสดุ kind (MATERIAL_ISSUE), the first kind
//   with a negative Base Quantity that is not a Reversal, one per Issue Line (P3).
// - The Material Request history gains MATERIAL_ISSUED, naming its Material Issue and the Requested Items it handed out
//   for (P10).

// P11: a Material Issue holds 1 to 200 lines, at positions 0 to 199.
const MAX_LINES = 200;

// The Stock Movement kinds before and after this migration (0034; #304 P3).
const KINDS_BEFORE = ['OPENING_BALANCE', 'MATERIAL_RECEIPT', 'REVERSAL'];
const KINDS_AFTER = ['OPENING_BALANCE', 'MATERIAL_RECEIPT', 'MATERIAL_ISSUE', 'REVERSAL'];

// The Material Request history kinds before and after this migration (0035; P10).
const HISTORY_KINDS_BEFORE = ['CREATED', 'REQUESTED_ITEM_CANCELLED', 'MATERIAL_REQUEST_CANCELLED', 'REQUESTED_ITEM_DECIDED', 'DECISION_REVISED'];
const HISTORY_KINDS_AFTER = [...HISTORY_KINDS_BEFORE, 'MATERIAL_ISSUED'];

const kindCheck = (kinds: string[]) => sql`kind IN (${sql.join(kinds.map((kind) => sql.lit(kind)))})`;

// A function refusing every UPDATE and DELETE of the rows it guards, named `concept` in its message.
const appendOnly = (fn: string, concept: string) =>
  sql`CREATE FUNCTION ${sql.raw(fn)}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION '${sql.raw(concept)} are append-only: % refused', TG_OP USING ERRCODE = 'restrict_violation';
      END
      $$`;

export async function up(db: Kysely<any>): Promise<void> {
  // The pairs an Issue Line's composite references name.
  await sql`ALTER TABLE requested_items ADD CONSTRAINT requested_items_id_material_request_id_key UNIQUE (id, material_request_id)`.execute(db);
  await sql`ALTER TABLE requested_item_decisions ADD CONSTRAINT requested_item_decisions_id_requested_item_id_key UNIQUE (id, requested_item_id)`.execute(db);

  await sql`CREATE SEQUENCE material_issue_numbers AS bigint`.execute(db);
  await db.schema
    .createTable('material_issues')
    .addColumn('id', 'uuid', (col) => col.primaryKey().defaultTo(sql`gen_random_uuid()`).notNull())
    // เลขที่จ่าย, its own running number (P1, Q1).
    .addColumn('issue_number', 'bigint', (col) => col.notNull().unique().defaultTo(sql`nextval('material_issue_numbers')`))
    .addColumn('material_request_id', 'uuid', (col) => col.references('material_requests.id').onDelete('restrict').notNull())
    // วันที่จ่าย, the Effective Date of its Stock Movements (Q4).
    .addColumn('issue_date', 'date', (col) => col.notNull())
    // ผู้รับวัสดุ, absent when the Requester collected it (Q6, P11).
    .addColumn('recipient_name', 'varchar(200)', (col) => col.check(sql`btrim(recipient_name) <> ''`))
    .addColumn('note', 'varchar(2000)', (col) => col.check(sql`btrim(note) <> ''`))
    .addColumn('recorded_by', 'uuid', (col) => col.references('users.id').onDelete('restrict').notNull())
    .addColumn('recorded_at', 'timestamptz', (col) => col.defaultTo(sql`now()`).notNull())
    // The pair its lines and its history line name.
    .addUniqueConstraint('material_issues_id_material_request_id_key', ['id', 'material_request_id'])
    .execute();
  await sql`ALTER SEQUENCE material_issue_numbers OWNED BY material_issues.issue_number`.execute(db);
  // The Material Issues of a Material Request: its state and its page (Q16).
  await db.schema.createIndex('idx_material_issues_material_request').on('material_issues').column('material_request_id').execute();

  await db.schema
    .createTable('material_issue_lines')
    .addColumn('id', 'uuid', (col) => col.primaryKey().defaultTo(sql`gen_random_uuid()`).notNull())
    .addColumn('material_issue_id', 'uuid', (col) => col.notNull())
    // Its Material Issue's Material Request, which its Requested Item belongs to.
    .addColumn('material_request_id', 'uuid', (col) => col.notNull())
    .addColumn('position', 'smallint', (col) => col.notNull().check(sql`position >= 0 AND position < ${sql.lit(MAX_LINES)}`))
    .addColumn('requested_item_id', 'uuid', (col) => col.notNull())
    .addColumn('stock_material_id', 'uuid', (col) => col.references('stock_materials.id').onDelete('restrict').notNull())
    // The Decision current for the Requested Item when it was issued (MRQ-36), from which จ่ายต่างจากแผน is derived (Q20).
    .addColumn('decision_id', 'uuid', (col) => col.notNull())
    // What was handed over, in the Unit it was handed over in, with its Conversion Snapshot and Base Quantity (MC-08, MC-09).
    .addColumn('quantity', 'numeric(18, 4)', (col) => col.notNull().check(sql`quantity > 0`))
    .addColumn('unit_id', 'uuid', (col) => col.references('units.id').onDelete('restrict').notNull())
    .addColumn('base_unit_id', 'uuid', (col) => col.references('units.id').onDelete('restrict').notNull())
    .addColumn('conversion_factor', 'numeric(18, 4)', (col) => col.notNull().check(sql`conversion_factor > 0`))
    .addColumn('base_quantity', 'numeric(18, 4)', (col) => col.notNull().check(sql`base_quantity > 0`))
    // What it counts toward the Issued Quantity, in the Request Unit, by that Unit's factor then (ADR 0005).
    .addColumn('request_unit_quantity', 'numeric(18, 4)', (col) => col.notNull().check(sql`request_unit_quantity > 0`))
    .addColumn('request_unit_conversion_factor', 'numeric(18, 4)', (col) => col.notNull().check(sql`request_unit_conversion_factor > 0`))
    .addUniqueConstraint('material_issue_lines_material_issue_id_position_key', ['material_issue_id', 'position'])
    // The pair of Requested Item and Stock Material once per Material Issue (P2).
    .addUniqueConstraint('material_issue_lines_pair_once', ['material_issue_id', 'requested_item_id', 'stock_material_id'])
    .addForeignKeyConstraint('material_issue_lines_material_issue_id_material_request_id_fkey', ['material_issue_id', 'material_request_id'], 'material_issues', ['id', 'material_request_id'], (fk) =>
      fk.onDelete('restrict')
    )
    .addForeignKeyConstraint('material_issue_lines_requested_item_id_material_request_id_fkey', ['requested_item_id', 'material_request_id'], 'requested_items', ['id', 'material_request_id'], (fk) =>
      fk.onDelete('restrict')
    )
    .addForeignKeyConstraint('material_issue_lines_decision_id_requested_item_id_fkey', ['decision_id', 'requested_item_id'], 'requested_item_decisions', ['id', 'requested_item_id'], (fk) =>
      fk.onDelete('restrict')
    )
    .execute();
  // A Requested Item's Issue Lines: its Issued Quantity (P4).
  await db.schema.createIndex('idx_material_issue_lines_requested_item').on('material_issue_lines').column('requested_item_id').execute();

  // Nobody changes or removes a Material Issue or an Issue Line, not even through the database (Q10, MRQ-20).
  await appendOnly('refuse_material_issue_change', 'Material Issues').execute(db);
  await sql`CREATE TRIGGER material_issues_append_only BEFORE UPDATE OR DELETE ON material_issues
            FOR EACH ROW EXECUTE FUNCTION refuse_material_issue_change()`.execute(db);
  await appendOnly('refuse_material_issue_line_change', 'Issue Lines').execute(db);
  await sql`CREATE TRIGGER material_issue_lines_append_only BEFORE UPDATE OR DELETE ON material_issue_lines
            FOR EACH ROW EXECUTE FUNCTION refuse_material_issue_line_change()`.execute(db);

  // P3: the Issue Line as a Stock Movement's third source line, once per line, and the จ่ายวัสดุ kind, which takes stock
  // out. Each kind but a Reversal names the source line of its own kind (CODING_STANDARDS, "A relaxed constraint").
  await sql`ALTER TABLE stock_movements ADD COLUMN material_issue_line_id uuid REFERENCES material_issue_lines (id) ON DELETE RESTRICT`.execute(db);
  await sql`ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_material_issue_line_id_key UNIQUE (material_issue_line_id)`.execute(db);
  await sql`ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_kind_check`.execute(db);
  await sql`ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_kind_check CHECK (${kindCheck(KINDS_AFTER)})`.execute(db);
  await sql`ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_one_source_line`.execute(db);
  await sql`ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_one_source_line CHECK (num_nonnulls(opening_balance_line_id, material_receipt_line_id, material_issue_line_id) = 1)`.execute(db);
  await sql`ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_kind_source_line`.execute(db);
  await sql`ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_kind_source_line
              CHECK ((kind <> 'OPENING_BALANCE' OR opening_balance_line_id IS NOT NULL) AND (kind <> 'MATERIAL_RECEIPT' OR material_receipt_line_id IS NOT NULL)
                     AND (kind <> 'MATERIAL_ISSUE' OR material_issue_line_id IS NOT NULL))`.execute(db);
  // 0032's reversal check held the sign too; the sign now has its own check, a Reversal and a จ่ายวัสดุ taking stock out.
  await sql`ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_reversal_check`.execute(db);
  await sql`ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_reversal_check CHECK ((kind = 'REVERSAL') = (reverses_stock_movement_id IS NOT NULL))`.execute(db);
  await sql`ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_sign_check
              CHECK (CASE WHEN kind IN ('REVERSAL', 'MATERIAL_ISSUE') THEN base_quantity < 0 ELSE base_quantity > 0 END)`.execute(db);

  // P10: MATERIAL_ISSUED names its Material Issue, of the same Material Request, and no other kind names one; it lists
  // the Requested Items it handed out for (0031's rule) and has no note.
  await sql`ALTER TABLE material_request_history ADD COLUMN material_issue_id uuid`.execute(db);
  await sql`ALTER TABLE material_request_history ADD CONSTRAINT material_request_history_material_issue_fkey
              FOREIGN KEY (material_issue_id, material_request_id) REFERENCES material_issues (id, material_request_id) ON DELETE RESTRICT`.execute(db);
  await sql`ALTER TABLE material_request_history DROP CONSTRAINT material_request_history_kind_check`.execute(db);
  await sql`ALTER TABLE material_request_history ADD CONSTRAINT material_request_history_kind_check CHECK (${kindCheck(HISTORY_KINDS_AFTER)})`.execute(db);
  await sql`ALTER TABLE material_request_history ADD CONSTRAINT material_request_history_material_issue_check
              CHECK ((kind = 'MATERIAL_ISSUED') = (material_issue_id IS NOT NULL) AND (kind <> 'MATERIAL_ISSUED' OR note IS NULL))`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  // Refuse a destructive rollback while a Material Issue exists (#304 P13). A Material Issue refused stores no retry
  // receipt, so every receipt of one comes with its Material Issue, and so does every Issue Line, every จ่ายวัสดุ Stock
  // Movement and every MATERIAL_ISSUED history line.
  const facts = await sql<{ count: string }>`SELECT count(*)::text AS count FROM material_issues`.execute(db);
  if (Number(facts.rows[0].count) > 0) {
    throw new Error('Refusing destructive rollback: Material Issues exist');
  }

  await sql`ALTER TABLE material_request_history DROP CONSTRAINT material_request_history_material_issue_check`.execute(db);
  await sql`ALTER TABLE material_request_history DROP CONSTRAINT material_request_history_kind_check`.execute(db);
  await sql`ALTER TABLE material_request_history ADD CONSTRAINT material_request_history_kind_check CHECK (${kindCheck(HISTORY_KINDS_BEFORE)})`.execute(db);
  await sql`ALTER TABLE material_request_history DROP COLUMN material_issue_id`.execute(db);

  await sql`ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_sign_check`.execute(db);
  await sql`ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_reversal_check`.execute(db);
  await sql`ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_reversal_check
              CHECK ((kind = 'REVERSAL') = (reverses_stock_movement_id IS NOT NULL) AND (CASE WHEN kind = 'REVERSAL' THEN base_quantity < 0 ELSE base_quantity > 0 END))`.execute(db);
  await sql`ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_kind_source_line`.execute(db);
  await sql`ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_kind_source_line
              CHECK ((kind <> 'OPENING_BALANCE' OR opening_balance_line_id IS NOT NULL) AND (kind <> 'MATERIAL_RECEIPT' OR material_receipt_line_id IS NOT NULL))`.execute(db);
  await sql`ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_one_source_line`.execute(db);
  await sql`ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_one_source_line CHECK (num_nonnulls(opening_balance_line_id, material_receipt_line_id) = 1)`.execute(db);
  await sql`ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_kind_check`.execute(db);
  await sql`ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_kind_check CHECK (${kindCheck(KINDS_BEFORE)})`.execute(db);
  await sql`ALTER TABLE stock_movements DROP COLUMN material_issue_line_id`.execute(db);

  await db.schema.dropTable('material_issue_lines').execute();
  await db.schema.dropTable('material_issues').execute();
  await sql`DROP FUNCTION refuse_material_issue_line_change()`.execute(db);
  await sql`DROP FUNCTION refuse_material_issue_change()`.execute(db);
  await sql`ALTER TABLE requested_item_decisions DROP CONSTRAINT requested_item_decisions_id_requested_item_id_key`.execute(db);
  await sql`ALTER TABLE requested_items DROP CONSTRAINT requested_items_id_material_request_id_key`.execute(db);
}
