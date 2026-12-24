import { Kysely, sql, type CreateTableBuilder } from 'kysely';

// F013-T1 (#333, #332): Feature 013's one migration (P1, Q26): the Material Return (รับคืนวัสดุ), the Replacement
// (จ่ายทดแทน) and the Stock Adjustment (ปรับยอดวัสดุ) with their lines and histories, the Material Issue's version, void
// and history, and the Stock Movement kinds and source lines they add (P1, P2, P9; ADR 0006, ADR 0007).
// - Each record has its own running number, a version, a voided flag, Recorded By and At, and a history of RECORDED and
//   VOIDED entries with the reason, one per version. Each line has `is_voided` and, while in effect, its Stock Movement.
//   They are fixed by voiding only (Q6, Q8, Q16).
// - A Return Line names an Issue Line of its Material Request and that line's Stock Material, or, in a Material Return
//   without a Material Request, no Issue Line (Q2, Q3); only a Usable one moves stock (Q4). It counts in the Request
//   Unit by its Issue Line's factor (#333 SQ1, ADR 0005).
// - A Material Issue gains a version and `is_voided`, its Issue Lines `is_voided` and their Stock Movement in effect, as
//   a Receipt Line has one, and a history as a Material Receipt's (Q13, P1); every existing Material Issue gets version 1
//   and a RECORDED entry from its own facts. Their append-only triggers let through only what an Issue Correction or a
//   void changes; DELETE stays refused.
// - A Stock Movement names exactly one of six source lines, each kind but a Reversal its own (P2). A Reversal has the
//   opposite sign of the movement it reverses, names its source line and is never reversed itself.
// - The Material Request history gains the six kinds of P9, each naming its record.

// P8: a record holds at most 200 lines, at positions 0 to 199.
const MAX_LINES = 200;

const KINDS_BEFORE = ['OPENING_BALANCE', 'MATERIAL_RECEIPT', 'MATERIAL_ISSUE', 'REVERSAL'];
const KINDS_AFTER = ['OPENING_BALANCE', 'MATERIAL_RECEIPT', 'MATERIAL_ISSUE', 'MATERIAL_RETURN', 'REPLACEMENT', 'STOCK_ADJUSTMENT', 'REVERSAL'];

// The six source lines of a Stock Movement (P2).
const SOURCE_LINES = ['opening_balance_line_id', 'material_receipt_line_id', 'material_issue_line_id', 'material_return_line_id', 'replacement_line_id', 'stock_adjustment_line_id'];

const ISSUE_HISTORY_KINDS = ['MATERIAL_ISSUED', 'MATERIAL_ISSUE_CORRECTED', 'MATERIAL_ISSUE_VOIDED'];
const RETURN_HISTORY_KINDS = ['MATERIAL_RETURNED', 'MATERIAL_RETURN_VOIDED'];
const REPLACEMENT_HISTORY_KINDS = ['REPLACEMENT_ISSUED', 'REPLACEMENT_VOIDED'];
const HISTORY_KINDS_BEFORE = ['CREATED', 'REQUESTED_ITEM_CANCELLED', 'MATERIAL_REQUEST_CANCELLED', 'REQUESTED_ITEM_DECIDED', 'DECISION_REVISED', 'MATERIAL_ISSUED'];
const HISTORY_KINDS_AFTER = [...HISTORY_KINDS_BEFORE, 'MATERIAL_RETURNED', 'MATERIAL_RETURN_VOIDED', 'MATERIAL_ISSUE_CORRECTED', 'MATERIAL_ISSUE_VOIDED', 'REPLACEMENT_ISSUED', 'REPLACEMENT_VOIDED'];

// The columns an Issue Correction or a void changes (Q13): the rest of a Material Issue or an Issue Line stays as recorded.
const ISSUE_CHANGEABLE = ['issue_date', 'recipient_name', 'note', 'version', 'is_voided'];
const ISSUE_LINE_CHANGEABLE = [
  'stock_material_id',
  'quantity',
  'unit_id',
  'base_unit_id',
  'conversion_factor',
  'base_quantity',
  'request_unit_quantity',
  'request_unit_conversion_factor',
  'is_voided',
  'stock_movement_id',
];

const inList = (values: string[]) => sql.join(values.map((value) => sql.lit(value)));
const kindCheck = (kinds: string[]) => sql`kind IN (${inList(kinds)})`;

// A function refusing every DELETE of the rows it guards, and every UPDATE of a column outside `changeable`, named
// `concept` in its message.
const narrowedAppendOnly = (fn: string, concept: string, changeable: string[]) =>
  sql`CREATE OR REPLACE FUNCTION ${sql.raw(fn)}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP = 'DELETE' OR (to_jsonb(NEW) - ${sql.raw(`ARRAY[${changeable.map((column) => `'${column}'`).join(', ')}]`)}) IS DISTINCT FROM (to_jsonb(OLD) - ${sql.raw(`ARRAY[${changeable.map((column) => `'${column}'`).join(', ')}]`)}) THEN
          RAISE EXCEPTION '${sql.raw(concept)} are append-only: % refused', TG_OP USING ERRCODE = 'restrict_violation';
        END IF;
        RETURN NEW;
      END
      $$`;

// 0037's function, refusing every UPDATE and DELETE.
const appendOnly = (fn: string, concept: string) =>
  sql`CREATE OR REPLACE FUNCTION ${sql.raw(fn)}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION '${sql.raw(concept)} are append-only: % refused', TG_OP USING ERRCODE = 'restrict_violation';
      END
      $$`;

// A record's history: one entry per version, RECORDED first and then `kinds`, each holding the facts it records with names
// as they were then (#175 P6), a reason on every entry but RECORDED (P1).
const createHistory = async (db: Kysely<any>, table: string, recordColumn: string, recordTable: string, kinds: string[]) => {
  await db.schema
    .createTable(table)
    .addColumn('id', 'uuid', (col) => col.primaryKey().defaultTo(sql`gen_random_uuid()`).notNull())
    .addColumn(recordColumn, 'uuid', (col) => col.references(`${recordTable}.id`).onDelete('restrict').notNull())
    .addColumn('version', 'integer', (col) => col.notNull().check(sql`version >= 1`))
    .addColumn('kind', 'varchar(40)', (col) => col.notNull().check(kindCheck(['RECORDED', ...kinds])))
    .addColumn('facts', 'jsonb', (col) => col.notNull())
    // P8: at most 2000 characters.
    .addColumn('reason', 'varchar(2000)', (col) => col.check(sql`btrim(reason) <> ''`))
    .addColumn('recorded_by', 'uuid', (col) => col.references('users.id').onDelete('restrict').notNull())
    .addColumn('recorded_at', 'timestamptz', (col) => col.defaultTo(sql`now()`).notNull())
    .addUniqueConstraint(`${table}_${recordColumn}_version_key`, [recordColumn, 'version'])
    .addCheckConstraint(`${table}_reason_by_kind`, sql`(kind = 'RECORDED') = (reason IS NULL)`)
    .execute();
};

// What a line keeps of what moved: the quantity in the Unit it was given in, its Conversion Snapshot and Base Quantity
// (MC-06, MC-08, MC-09).
const quantityColumns = <T extends string>(table: CreateTableBuilder<T, any>): CreateTableBuilder<T, any> =>
  table
    .addColumn('quantity', 'numeric(18, 4)', (col) => col.notNull().check(sql`quantity > 0`))
    .addColumn('unit_id', 'uuid', (col) => col.references('units.id').onDelete('restrict').notNull())
    .addColumn('base_unit_id', 'uuid', (col) => col.references('units.id').onDelete('restrict').notNull())
    .addColumn('conversion_factor', 'numeric(18, 4)', (col) => col.notNull().check(sql`conversion_factor > 0`));

// Links the line table `table` to its Stock Movement in effect, which names it in `sourceColumn`, as a Receipt Line is
// linked (0034).
const linkStockMovement = async (db: Kysely<any>, table: string, sourceColumn: string) => {
  await sql`ALTER TABLE stock_movements ADD CONSTRAINT ${sql.raw(`stock_movements_id_${sourceColumn}_key`)} UNIQUE (id, ${sql.raw(sourceColumn)})`.execute(db);
  await sql`CREATE INDEX ${sql.raw(`idx_stock_movements_${sourceColumn.replace(/_id$/, '')}`)} ON stock_movements (${sql.raw(sourceColumn)})`.execute(db);
  await sql`ALTER TABLE ${sql.raw(table)} ADD CONSTRAINT ${sql.raw(`${table}_stock_movement_fkey`)}
              FOREIGN KEY (stock_movement_id, id) REFERENCES stock_movements (id, ${sql.raw(sourceColumn)}) ON DELETE RESTRICT`.execute(db);
};

export async function up(db: Kysely<any>): Promise<void> {
  // --- The Material Issue: version, void and history (P1, Q13).
  await sql`ALTER TABLE material_issues ADD COLUMN version integer NOT NULL DEFAULT 1 CHECK (version >= 1)`.execute(db);
  await sql`ALTER TABLE material_issues ADD COLUMN is_voided boolean NOT NULL DEFAULT false`.execute(db);
  await sql`ALTER TABLE material_issue_lines ADD COLUMN is_voided boolean NOT NULL DEFAULT false`.execute(db);
  // Its one Stock Movement in effect (MSL-04), none once voided; a correction moves it as a Receipt Line's (0034).
  await sql`ALTER TABLE material_issue_lines ADD COLUMN stock_movement_id uuid UNIQUE`.execute(db);
  await sql`ALTER TABLE material_issue_lines ADD CONSTRAINT material_issue_lines_in_effect_check CHECK (stock_movement_id IS NULL OR NOT is_voided)`.execute(db);
  // The pair of Requested Item and Stock Material once per Material Issue among the lines in effect (#304 P2; P3).
  await sql`ALTER TABLE material_issue_lines DROP CONSTRAINT material_issue_lines_pair_once`.execute(db);
  await sql`CREATE UNIQUE INDEX material_issue_lines_pair_once ON material_issue_lines (material_issue_id, requested_item_id, stock_material_id) WHERE NOT is_voided`.execute(db);
  // The triple a Return Line names, so that it keeps its Issue Line's Material Request and Stock Material (Q2, Q14).
  await sql`ALTER TABLE material_issue_lines ADD CONSTRAINT material_issue_lines_id_request_stock_material_key UNIQUE (id, material_request_id, stock_material_id)`.execute(db);
  await narrowedAppendOnly('refuse_material_issue_change', 'Material Issues', ISSUE_CHANGEABLE).execute(db);
  await narrowedAppendOnly('refuse_material_issue_line_change', 'Issue Lines', ISSUE_LINE_CHANGEABLE).execute(db);

  // A Reversal may now copy an Issue Line, so an Issue Line may name more than one Stock Movement (P2).
  await sql`ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_material_issue_line_id_key`.execute(db);
  await linkStockMovement(db, 'material_issue_lines', 'material_issue_line_id');
  await sql`UPDATE material_issue_lines l SET stock_movement_id = sm.id FROM stock_movements sm WHERE sm.material_issue_line_id = l.id`.execute(db);

  await createHistory(db, 'material_issue_history', 'material_issue_id', 'material_issues', ['CORRECTED', 'VOIDED']);
  // Every Material Issue so far, at version 1, from its own facts, names as they are now.
  await sql`INSERT INTO material_issue_history (material_issue_id, version, kind, facts, recorded_by, recorded_at)
            SELECT mi.id, 1, 'RECORDED',
                   jsonb_build_object(
                     'issue_number', mi.issue_number::text, 'issue_date', mi.issue_date::text, 'recipient_name', mi.recipient_name, 'note', mi.note,
                     'lines', (SELECT jsonb_agg(jsonb_build_object(
                                 'line_id', l.id, 'position', l.position, 'requested_item_id', l.requested_item_id,
                                 'stock_material', jsonb_build_object('id', sm.id, 'name', sm.name),
                                 'quantity', trim_scale(l.quantity)::text, 'unit', jsonb_build_object('id', u.id, 'name', u.name),
                                 'base_unit', jsonb_build_object('id', bu.id, 'name', bu.name), 'conversion_factor', trim_scale(l.conversion_factor)::text,
                                 'base_quantity', trim_scale(l.base_quantity)::text, 'request_unit_quantity', trim_scale(l.request_unit_quantity)::text,
                                 'request_unit_conversion_factor', trim_scale(l.request_unit_conversion_factor)::text) ORDER BY l.position)
                               FROM material_issue_lines l
                               JOIN stock_materials sm ON sm.id = l.stock_material_id
                               JOIN units u ON u.id = l.unit_id
                               JOIN units bu ON bu.id = l.base_unit_id
                               WHERE l.material_issue_id = mi.id)),
                   mi.recorded_by, mi.recorded_at
            FROM material_issues mi`.execute(db);

  // --- The Material Return and its Return Lines (Q2–Q6, Q21, P1, P8).
  await sql`CREATE SEQUENCE material_return_numbers AS bigint`.execute(db);
  await db.schema
    .createTable('material_returns')
    .addColumn('id', 'uuid', (col) => col.primaryKey().defaultTo(sql`gen_random_uuid()`).notNull())
    // เลขที่รับคืน, its own running number (Q1).
    .addColumn('return_number', 'bigint', (col) => col.notNull().unique().defaultTo(sql`nextval('material_return_numbers')`))
    // Its Material Request, or none for material handed out before the system kept Material Issues (Q3).
    .addColumn('material_request_id', 'uuid', (col) => col.references('material_requests.id').onDelete('restrict'))
    // ที่มา, required exactly when it has no Material Request (Q3, P8).
    .addColumn('source_note', 'varchar(200)', (col) => col.check(sql`btrim(source_note) <> ''`))
    // วันที่รับคืน, the Effective Date of its Stock Movements (Q6).
    .addColumn('return_date', 'date', (col) => col.notNull())
    // ผู้นำมาคืน, absent when the Requester brought it (Q21, P8).
    .addColumn('returned_by_name', 'varchar(200)', (col) => col.check(sql`btrim(returned_by_name) <> ''`))
    .addColumn('note', 'varchar(2000)', (col) => col.check(sql`btrim(note) <> ''`))
    .addColumn('version', 'integer', (col) => col.defaultTo(1).notNull().check(sql`version >= 1`))
    .addColumn('is_voided', 'boolean', (col) => col.defaultTo(false).notNull())
    .addColumn('recorded_by', 'uuid', (col) => col.references('users.id').onDelete('restrict').notNull())
    .addColumn('recorded_at', 'timestamptz', (col) => col.defaultTo(sql`now()`).notNull())
    .addUniqueConstraint('material_returns_id_material_request_id_key', ['id', 'material_request_id'])
    .addCheckConstraint('material_returns_source_check', sql`(material_request_id IS NULL) = (source_note IS NOT NULL)`)
    .execute();
  await sql`ALTER SEQUENCE material_return_numbers OWNED BY material_returns.return_number`.execute(db);
  await db.schema.createIndex('idx_material_returns_material_request').on('material_returns').column('material_request_id').execute();

  await db.schema
    .createTable('material_return_lines')
    .addColumn('id', 'uuid', (col) => col.primaryKey().defaultTo(sql`gen_random_uuid()`).notNull())
    .addColumn('material_return_id', 'uuid', (col) => col.references('material_returns.id').onDelete('restrict').notNull())
    // Its Material Return's Material Request, which its Issue Line belongs to; absent with no Material Request.
    .addColumn('material_request_id', 'uuid')
    .addColumn('position', 'smallint', (col) => col.notNull().check(sql`position >= 0 AND position < ${sql.lit(MAX_LINES)}`))
    .addColumn('material_issue_line_id', 'uuid')
    // The Issue Line's own Stock Material when it names one (Q2).
    .addColumn('stock_material_id', 'uuid', (col) => col.references('stock_materials.id').onDelete('restrict').notNull())
    // ใช้ต่อได้ or ใช้ต่อไม่ได้ (Q4).
    .addColumn('is_usable', 'boolean', (col) => col.notNull())
    .$call(quantityColumns)
    .addColumn('base_quantity', 'numeric(18, 4)', (col) => col.notNull().check(sql`base_quantity > 0`))
    // What it counts in the Request Unit, by its Issue Line's factor (#333 SQ1, ADR 0005); absent with no Issue Line.
    .addColumn('request_unit_quantity', 'numeric(18, 4)', (col) => col.check(sql`request_unit_quantity > 0`))
    .addColumn('request_unit_conversion_factor', 'numeric(18, 4)', (col) => col.check(sql`request_unit_conversion_factor > 0`))
    .addColumn('is_voided', 'boolean', (col) => col.defaultTo(false).notNull())
    // A Usable line's one Stock Movement in effect (Q4, MSL-04).
    .addColumn('stock_movement_id', 'uuid', (col) => col.unique())
    .addUniqueConstraint('material_return_lines_material_return_id_position_key', ['material_return_id', 'position'])
    // An Issue Line once Usable and once Unusable per Material Return (P1).
    .addUniqueConstraint('material_return_lines_pair_once', ['material_return_id', 'material_issue_line_id', 'is_usable'])
    // The pair a Replacement Line names (ADR 0007).
    .addUniqueConstraint('material_return_lines_id_material_return_id_key', ['id', 'material_return_id'])
    .addForeignKeyConstraint('material_return_lines_material_return_fkey', ['material_return_id', 'material_request_id'], 'material_returns', ['id', 'material_request_id'], (fk) =>
      fk.onDelete('restrict')
    )
    .addForeignKeyConstraint(
      'material_return_lines_issue_line_fkey',
      ['material_issue_line_id', 'material_request_id', 'stock_material_id'],
      'material_issue_lines',
      ['id', 'material_request_id', 'stock_material_id'],
      (fk) => fk.onDelete('restrict')
    )
    .addCheckConstraint(
      'material_return_lines_issue_line_check',
      sql`(material_request_id IS NULL) = (material_issue_line_id IS NULL)
          AND (material_issue_line_id IS NULL) = (request_unit_quantity IS NULL)
          AND (material_issue_line_id IS NULL) = (request_unit_conversion_factor IS NULL)`
    )
    .addCheckConstraint('material_return_lines_in_effect_check', sql`stock_movement_id IS NULL OR (is_usable AND NOT is_voided)`)
    .execute();
  // F013-T3 (#335 SQ4): a Stock Material once Usable and once Unusable per Material Return without a Material Request,
  // whose lines name no Issue Line for the pair-once constraint above to hold them.
  await sql`CREATE UNIQUE INDEX material_return_lines_stock_material_pair_once ON material_return_lines (material_return_id, stock_material_id, is_usable)
            WHERE material_issue_line_id IS NULL`.execute(db);
  // An Issue Line's Return Lines: its returnable (P4).
  await db.schema.createIndex('idx_material_return_lines_issue_line').on('material_return_lines').column('material_issue_line_id').execute();
  await createHistory(db, 'material_return_history', 'material_return_id', 'material_returns', ['VOIDED']);

  // --- The Replacement and its lines (Q7, Q16, Q20, Q21, ADR 0007).
  await sql`CREATE SEQUENCE replacement_numbers AS bigint`.execute(db);
  await db.schema
    .createTable('replacements')
    .addColumn('id', 'uuid', (col) => col.primaryKey().defaultTo(sql`gen_random_uuid()`).notNull())
    // เลขที่จ่ายทดแทน (Q16).
    .addColumn('replacement_number', 'bigint', (col) => col.notNull().unique().defaultTo(sql`nextval('replacement_numbers')`))
    .addColumn('material_return_id', 'uuid', (col) => col.notNull())
    // Only a Material Return with a Material Request is replaced (Q20).
    .addColumn('material_request_id', 'uuid', (col) => col.notNull())
    .addColumn('replacement_date', 'date', (col) => col.notNull())
    .addColumn('recipient_name', 'varchar(200)', (col) => col.check(sql`btrim(recipient_name) <> ''`))
    .addColumn('reason', 'varchar(2000)', (col) => col.notNull().check(sql`btrim(reason) <> ''`))
    .addColumn('note', 'varchar(2000)', (col) => col.check(sql`btrim(note) <> ''`))
    .addColumn('version', 'integer', (col) => col.defaultTo(1).notNull().check(sql`version >= 1`))
    .addColumn('is_voided', 'boolean', (col) => col.defaultTo(false).notNull())
    .addColumn('recorded_by', 'uuid', (col) => col.references('users.id').onDelete('restrict').notNull())
    .addColumn('recorded_at', 'timestamptz', (col) => col.defaultTo(sql`now()`).notNull())
    .addUniqueConstraint('replacements_id_material_return_id_key', ['id', 'material_return_id'])
    .addUniqueConstraint('replacements_id_material_request_id_key', ['id', 'material_request_id'])
    .addForeignKeyConstraint('replacements_material_return_fkey', ['material_return_id', 'material_request_id'], 'material_returns', ['id', 'material_request_id'], (fk) =>
      fk.onDelete('restrict')
    )
    .execute();
  await sql`ALTER SEQUENCE replacement_numbers OWNED BY replacements.replacement_number`.execute(db);
  await db.schema.createIndex('idx_replacements_material_return').on('replacements').column('material_return_id').execute();

  await db.schema
    .createTable('replacement_lines')
    .addColumn('id', 'uuid', (col) => col.primaryKey().defaultTo(sql`gen_random_uuid()`).notNull())
    .addColumn('replacement_id', 'uuid', (col) => col.notNull())
    .addColumn('material_return_id', 'uuid', (col) => col.notNull())
    .addColumn('position', 'smallint', (col) => col.notNull().check(sql`position >= 0 AND position < ${sql.lit(MAX_LINES)}`))
    // The Unusable Return Line of the same Material Return it replaces (Q7).
    .addColumn('material_return_line_id', 'uuid', (col) => col.notNull())
    .addColumn('stock_material_id', 'uuid', (col) => col.references('stock_materials.id').onDelete('restrict').notNull())
    .$call(quantityColumns)
    .addColumn('base_quantity', 'numeric(18, 4)', (col) => col.notNull().check(sql`base_quantity > 0`))
    .addColumn('request_unit_quantity', 'numeric(18, 4)', (col) => col.notNull().check(sql`request_unit_quantity > 0`))
    .addColumn('request_unit_conversion_factor', 'numeric(18, 4)', (col) => col.notNull().check(sql`request_unit_conversion_factor > 0`))
    .addColumn('is_voided', 'boolean', (col) => col.defaultTo(false).notNull())
    .addColumn('stock_movement_id', 'uuid', (col) => col.unique())
    .addUniqueConstraint('replacement_lines_replacement_id_position_key', ['replacement_id', 'position'])
    .addForeignKeyConstraint('replacement_lines_replacement_fkey', ['replacement_id', 'material_return_id'], 'replacements', ['id', 'material_return_id'], (fk) =>
      fk.onDelete('restrict')
    )
    .addForeignKeyConstraint(
      'replacement_lines_material_return_line_fkey',
      ['material_return_line_id', 'material_return_id'],
      'material_return_lines',
      ['id', 'material_return_id'],
      (fk) => fk.onDelete('restrict')
    )
    .addCheckConstraint('replacement_lines_in_effect_check', sql`stock_movement_id IS NULL OR NOT is_voided`)
    .execute();
  // A Return Line's Replacement Lines: its replaceable (P4).
  await db.schema.createIndex('idx_replacement_lines_material_return_line').on('replacement_lines').column('material_return_line_id').execute();
  await createHistory(db, 'replacement_history', 'replacement_id', 'replacements', ['VOIDED']);

  // --- The Stock Adjustment and its lines (Q8, Q9, Q12).
  await sql`CREATE SEQUENCE stock_adjustment_numbers AS bigint`.execute(db);
  await db.schema
    .createTable('stock_adjustments')
    .addColumn('id', 'uuid', (col) => col.primaryKey().defaultTo(sql`gen_random_uuid()`).notNull())
    // เลขที่ปรับยอด (Q1).
    .addColumn('adjustment_number', 'bigint', (col) => col.notNull().unique().defaultTo(sql`nextval('stock_adjustment_numbers')`))
    .addColumn('adjustment_date', 'date', (col) => col.notNull())
    .addColumn('reason', 'varchar(2000)', (col) => col.notNull().check(sql`btrim(reason) <> ''`))
    // The evidence as text; no stored file (Q8).
    .addColumn('evidence_note', 'varchar(2000)', (col) => col.check(sql`btrim(evidence_note) <> ''`))
    .addColumn('version', 'integer', (col) => col.defaultTo(1).notNull().check(sql`version >= 1`))
    .addColumn('is_voided', 'boolean', (col) => col.defaultTo(false).notNull())
    .addColumn('recorded_by', 'uuid', (col) => col.references('users.id').onDelete('restrict').notNull())
    .addColumn('recorded_at', 'timestamptz', (col) => col.defaultTo(sql`now()`).notNull())
    .execute();
  await sql`ALTER SEQUENCE stock_adjustment_numbers OWNED BY stock_adjustments.adjustment_number`.execute(db);

  await db.schema
    .createTable('stock_adjustment_lines')
    .addColumn('id', 'uuid', (col) => col.primaryKey().defaultTo(sql`gen_random_uuid()`).notNull())
    .addColumn('stock_adjustment_id', 'uuid', (col) => col.references('stock_adjustments.id').onDelete('restrict').notNull())
    .addColumn('position', 'smallint', (col) => col.notNull().check(sql`position >= 0 AND position < ${sql.lit(MAX_LINES)}`))
    .addColumn('stock_material_id', 'uuid', (col) => col.references('stock_materials.id').onDelete('restrict').notNull())
    // เพิ่ม or ลด (Q8).
    .addColumn('direction', 'varchar(10)', (col) => col.notNull().check(sql`direction IN ('INCREASE', 'DECREASE')`))
    .$call(quantityColumns)
    // Signed by its direction.
    .addColumn('base_quantity', 'numeric(18, 4)', (col) =>
      col.notNull().check(sql`(direction = 'INCREASE' AND base_quantity > 0) OR (direction = 'DECREASE' AND base_quantity < 0)`)
    )
    .addColumn('is_voided', 'boolean', (col) => col.defaultTo(false).notNull())
    .addColumn('stock_movement_id', 'uuid', (col) => col.unique())
    .addUniqueConstraint('stock_adjustment_lines_stock_adjustment_id_position_key', ['stock_adjustment_id', 'position'])
    // A Stock Material once per Stock Adjustment (#332 story 72).
    .addUniqueConstraint('stock_adjustment_lines_stock_material_once', ['stock_adjustment_id', 'stock_material_id'])
    .addCheckConstraint('stock_adjustment_lines_in_effect_check', sql`stock_movement_id IS NULL OR NOT is_voided`)
    .execute();
  await createHistory(db, 'stock_adjustment_history', 'stock_adjustment_id', 'stock_adjustments', ['VOIDED']);

  // --- Stock Movements: three source lines and kinds more (P2).
  await sql`ALTER TABLE stock_movements ADD COLUMN material_return_line_id uuid REFERENCES material_return_lines (id) ON DELETE RESTRICT`.execute(db);
  await sql`ALTER TABLE stock_movements ADD COLUMN replacement_line_id uuid REFERENCES replacement_lines (id) ON DELETE RESTRICT`.execute(db);
  await sql`ALTER TABLE stock_movements ADD COLUMN stock_adjustment_line_id uuid REFERENCES stock_adjustment_lines (id) ON DELETE RESTRICT`.execute(db);
  await linkStockMovement(db, 'material_return_lines', 'material_return_line_id');
  await linkStockMovement(db, 'replacement_lines', 'replacement_line_id');
  await linkStockMovement(db, 'stock_adjustment_lines', 'stock_adjustment_line_id');
  await sql`ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_kind_check`.execute(db);
  await sql`ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_kind_check CHECK (${kindCheck(KINDS_AFTER)})`.execute(db);
  await sql`ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_one_source_line`.execute(db);
  await sql`ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_one_source_line CHECK (num_nonnulls(${sql.raw(SOURCE_LINES.join(', '))}) = 1)`.execute(db);
  await sql`ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_kind_source_line`.execute(db);
  await sql`ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_kind_source_line
              CHECK ((kind <> 'OPENING_BALANCE' OR opening_balance_line_id IS NOT NULL) AND (kind <> 'MATERIAL_RECEIPT' OR material_receipt_line_id IS NOT NULL)
                     AND (kind <> 'MATERIAL_ISSUE' OR material_issue_line_id IS NOT NULL) AND (kind <> 'MATERIAL_RETURN' OR material_return_line_id IS NOT NULL)
                     AND (kind <> 'REPLACEMENT' OR replacement_line_id IS NOT NULL) AND (kind <> 'STOCK_ADJUSTMENT' OR stock_adjustment_line_id IS NOT NULL))`.execute(db);
  // The sign of each kind; a Reversal's sign against the movement it reverses is the trigger's below.
  await sql`ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_sign_check`.execute(db);
  await sql`ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_sign_check
              CHECK (CASE WHEN kind IN ('MATERIAL_ISSUE', 'REPLACEMENT') THEN base_quantity < 0
                          WHEN kind IN ('STOCK_ADJUSTMENT', 'REVERSAL') THEN base_quantity <> 0
                          ELSE base_quantity > 0 END)`.execute(db);
  // A Reversal takes back a movement that is not a Reversal, with the opposite sign, of the same Stock Material and
  // source line (P2); a CHECK cannot read the row it reverses.
  await sql`CREATE FUNCTION check_stock_movement_reversal() RETURNS trigger LANGUAGE plpgsql AS $$
            DECLARE
              reversed stock_movements%ROWTYPE;
            BEGIN
              IF NEW.kind = 'REVERSAL' THEN
                SELECT * INTO reversed FROM stock_movements WHERE id = NEW.reverses_stock_movement_id;
                IF reversed.kind = 'REVERSAL' OR sign(reversed.base_quantity) <> -sign(NEW.base_quantity)
                   OR reversed.stock_material_id <> NEW.stock_material_id
                   OR ${sql.raw(SOURCE_LINES.map((column) => `reversed.${column} IS DISTINCT FROM NEW.${column}`).join(' OR '))} THEN
                  RAISE EXCEPTION 'A Reversal takes back a Stock Movement that is not a Reversal, with the opposite sign and the same source line'
                    USING ERRCODE = 'check_violation';
                END IF;
              END IF;
              RETURN NEW;
            END
            $$`.execute(db);
  await sql`CREATE TRIGGER stock_movements_reversal_check BEFORE INSERT ON stock_movements FOR EACH ROW EXECUTE FUNCTION check_stock_movement_reversal()`.execute(db);

  // --- The Material Request history (P9): each new kind names its record of the same Material Request, and no note.
  await sql`ALTER TABLE material_request_history ADD COLUMN material_return_id uuid`.execute(db);
  await sql`ALTER TABLE material_request_history ADD COLUMN replacement_id uuid`.execute(db);
  await sql`ALTER TABLE material_request_history ADD CONSTRAINT material_request_history_material_return_fkey
              FOREIGN KEY (material_return_id, material_request_id) REFERENCES material_returns (id, material_request_id) ON DELETE RESTRICT`.execute(db);
  await sql`ALTER TABLE material_request_history ADD CONSTRAINT material_request_history_replacement_fkey
              FOREIGN KEY (replacement_id, material_request_id) REFERENCES replacements (id, material_request_id) ON DELETE RESTRICT`.execute(db);
  await sql`ALTER TABLE material_request_history DROP CONSTRAINT material_request_history_kind_check`.execute(db);
  await sql`ALTER TABLE material_request_history ADD CONSTRAINT material_request_history_kind_check CHECK (${kindCheck(HISTORY_KINDS_AFTER)})`.execute(db);
  await sql`ALTER TABLE material_request_history DROP CONSTRAINT material_request_history_material_issue_check`.execute(db);
  await sql`ALTER TABLE material_request_history ADD CONSTRAINT material_request_history_record_check
              CHECK ((kind IN (${inList(ISSUE_HISTORY_KINDS)})) = (material_issue_id IS NOT NULL)
                     AND (kind IN (${inList(RETURN_HISTORY_KINDS)})) = (material_return_id IS NOT NULL)
                     AND (kind IN (${inList(REPLACEMENT_HISTORY_KINDS)})) = (replacement_id IS NOT NULL)
                     AND (kind NOT IN (${inList([...ISSUE_HISTORY_KINDS, ...RETURN_HISTORY_KINDS, ...REPLACEMENT_HISTORY_KINDS])}) OR note IS NULL))`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  // Refuse a destructive rollback while Feature 013 has recorded anything (P1): a Material Return, a Stock Adjustment, a
  // Material Issue corrected or voided, or a retry receipt of one of their writes. A Replacement exists only with its
  // Material Return; lines, Stock Movements and history entries only with their records; a Material Issue's RECORDED
  // entry is rebuilt from its facts on the way up.
  const facts = await sql<{ count: string }>`
    SELECT ((SELECT count(*) FROM material_returns) + (SELECT count(*) FROM stock_adjustments)
            + (SELECT count(*) FROM material_issue_history WHERE kind <> 'RECORDED')
            + (SELECT count(*) FROM material_issues WHERE version > 1 OR is_voided)
            + (SELECT count(*) FROM material_issue_lines WHERE is_voided)
            + (SELECT count(*) FROM registration_retry_tokens
               WHERE operation LIKE 'material-return:%' OR operation LIKE 'replacement:%' OR operation LIKE 'stock-adjustment:%'
                     OR operation IN ('material-issue:correct', 'material-issue:void')))::text AS count`.execute(db);
  if (Number(facts.rows[0].count) > 0) {
    throw new Error('Refusing destructive rollback: Material Returns, Replacements, Stock Adjustments, Material Issue corrections or voids, or their retry receipts exist');
  }

  await sql`ALTER TABLE material_request_history DROP CONSTRAINT material_request_history_record_check`.execute(db);
  await sql`ALTER TABLE material_request_history DROP CONSTRAINT material_request_history_kind_check`.execute(db);
  await sql`ALTER TABLE material_request_history ADD CONSTRAINT material_request_history_kind_check CHECK (${kindCheck(HISTORY_KINDS_BEFORE)})`.execute(db);
  await sql`ALTER TABLE material_request_history ADD CONSTRAINT material_request_history_material_issue_check
              CHECK ((kind = 'MATERIAL_ISSUED') = (material_issue_id IS NOT NULL) AND (kind <> 'MATERIAL_ISSUED' OR note IS NULL))`.execute(db);
  await sql`ALTER TABLE material_request_history DROP COLUMN replacement_id`.execute(db);
  await sql`ALTER TABLE material_request_history DROP COLUMN material_return_id`.execute(db);

  await sql`DROP TRIGGER stock_movements_reversal_check ON stock_movements`.execute(db);
  await sql`DROP FUNCTION check_stock_movement_reversal()`.execute(db);
  await sql`ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_sign_check`.execute(db);
  await sql`ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_sign_check
              CHECK (CASE WHEN kind IN ('REVERSAL', 'MATERIAL_ISSUE') THEN base_quantity < 0 ELSE base_quantity > 0 END)`.execute(db);
  await sql`ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_kind_source_line`.execute(db);
  await sql`ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_kind_source_line
              CHECK ((kind <> 'OPENING_BALANCE' OR opening_balance_line_id IS NOT NULL) AND (kind <> 'MATERIAL_RECEIPT' OR material_receipt_line_id IS NOT NULL)
                     AND (kind <> 'MATERIAL_ISSUE' OR material_issue_line_id IS NOT NULL))`.execute(db);
  await sql`ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_one_source_line`.execute(db);
  await sql`ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_one_source_line CHECK (num_nonnulls(opening_balance_line_id, material_receipt_line_id, material_issue_line_id) = 1)`.execute(db);
  await sql`ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_kind_check`.execute(db);
  await sql`ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_kind_check CHECK (${kindCheck(KINDS_BEFORE)})`.execute(db);
  // Dropping a line table drops the foreign key its Stock Movement link holds; the stock_movements side goes with its column.
  for (const [table, column] of [
    ['stock_adjustment_lines', 'stock_adjustment_line_id'],
    ['replacement_lines', 'replacement_line_id'],
    ['material_return_lines', 'material_return_line_id'],
  ]) {
    await sql`ALTER TABLE ${sql.raw(table)} DROP CONSTRAINT ${sql.raw(`${table}_stock_movement_fkey`)}`.execute(db);
    await sql`ALTER TABLE stock_movements DROP COLUMN ${sql.raw(column)}`.execute(db);
  }

  await db.schema.dropTable('stock_adjustment_history').execute();
  await db.schema.dropTable('stock_adjustment_lines').execute();
  await db.schema.dropTable('stock_adjustments').execute();
  await db.schema.dropTable('replacement_history').execute();
  await db.schema.dropTable('replacement_lines').execute();
  await db.schema.dropTable('replacements').execute();
  await db.schema.dropTable('material_return_history').execute();
  await db.schema.dropTable('material_return_lines').execute();
  await db.schema.dropTable('material_returns').execute();

  await db.schema.dropTable('material_issue_history').execute();
  await appendOnly('refuse_material_issue_line_change', 'Issue Lines').execute(db);
  await appendOnly('refuse_material_issue_change', 'Material Issues').execute(db);
  await sql`ALTER TABLE material_issue_lines DROP CONSTRAINT material_issue_lines_stock_movement_fkey`.execute(db);
  await sql`DROP INDEX idx_stock_movements_material_issue_line`.execute(db);
  await sql`ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_id_material_issue_line_id_key`.execute(db);
  await sql`ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_material_issue_line_id_key UNIQUE (material_issue_line_id)`.execute(db);
  await sql`ALTER TABLE material_issue_lines DROP CONSTRAINT material_issue_lines_id_request_stock_material_key`.execute(db);
  await sql`DROP INDEX material_issue_lines_pair_once`.execute(db);
  await sql`ALTER TABLE material_issue_lines ADD CONSTRAINT material_issue_lines_pair_once UNIQUE (material_issue_id, requested_item_id, stock_material_id)`.execute(db);
  await sql`ALTER TABLE material_issue_lines DROP COLUMN stock_movement_id`.execute(db);
  await sql`ALTER TABLE material_issue_lines DROP COLUMN is_voided`.execute(db);
  await sql`ALTER TABLE material_issues DROP COLUMN is_voided`.execute(db);
  await sql`ALTER TABLE material_issues DROP COLUMN version`.execute(db);
}
