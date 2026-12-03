import { Kysely, sql } from 'kysely';

// F011-T1 (#271, #270): the Decision (ผลการพิจารณา) of a Requested Item. One row per Decision, numbered within its
// Requested Item from 1, the current one the highest; a Decision Revision (T4) adds a row and none is changed (P1,
// Q13, Q22). It holds an optional reason, who decided and when, the time of the write (Q9); it stores neither an
// outcome nor an Allowed Quantity, which come from its Planned Allocations (T2): a Decision with none is ไม่ให้จ่าย
// (P1, ADR 0004). The Material Request history gains its two kinds here, so that T4 needs no migration (P9, P13).

// The kinds of entry a Material Request's history records: 0031's, and a Requested Item decided (T1) and a Decision
// revised (T4), each naming its one Requested Item.
const HISTORY_KINDS_0031 = ['CREATED', 'REQUESTED_ITEM_CANCELLED', 'MATERIAL_REQUEST_CANCELLED'];
const DECISION_HISTORY_KINDS = ['REQUESTED_ITEM_DECIDED', 'DECISION_REVISED'];

const kindCheck = (kinds: string[]) => sql`CHECK (kind IN (${sql.join(kinds.map((kind) => sql.lit(kind)))}))`;

// 0031's rule: created lists nothing and has no note; a Cancel lists the Requested Items it cancelled.
const LISTS_0031 = sql`(kind = 'CREATED') = (requested_item_ids IS NULL) AND (kind <> 'CREATED' OR note IS NULL) AND (requested_item_ids IS NULL OR cardinality(requested_item_ids) > 0)`;

export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable('requested_item_decisions')
    .addColumn('id', 'uuid', (col) => col.primaryKey().defaultTo(sql`gen_random_uuid()`).notNull())
    .addColumn('requested_item_id', 'uuid', (col) => col.references('requested_items.id').onDelete('restrict').notNull())
    .addColumn('number', 'integer', (col) => col.notNull().check(sql`number >= 1`))
    // #270 P12: at most 500 characters, like the Cancel note.
    .addColumn('reason', 'varchar(500)', (col) => col.check(sql`btrim(reason) <> ''`))
    .addColumn('decided_by', 'uuid', (col) => col.references('users.id').onDelete('restrict').notNull())
    // The time of the write; nothing dates a Decision earlier (Q9).
    .addColumn('decided_at', 'timestamptz', (col) => col.defaultTo(sql`now()`).notNull())
    // The pair names one Decision and backs the reads of the current one, the highest number.
    .addUniqueConstraint('requested_item_decisions_requested_item_id_number_key', ['requested_item_id', 'number'])
    .execute();

  // Nobody changes or removes a Decision, not even through the database, as for Stock Movements (Q22).
  await sql`CREATE FUNCTION refuse_requested_item_decision_change() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
              RAISE EXCEPTION 'Decisions are append-only: % refused', TG_OP USING ERRCODE = 'restrict_violation';
            END
            $$`.execute(db);
  await sql`CREATE TRIGGER requested_item_decisions_append_only BEFORE UPDATE OR DELETE ON requested_item_decisions
            FOR EACH ROW EXECUTE FUNCTION refuse_requested_item_decision_change()`.execute(db);

  // P9: the two new kinds each name their one Requested Item; the reason stays on the Decision, so they carry no note.
  await sql`ALTER TABLE material_request_history DROP CONSTRAINT material_request_history_kind_check`.execute(db);
  await sql`ALTER TABLE material_request_history ADD CONSTRAINT material_request_history_kind_check ${kindCheck([...HISTORY_KINDS_0031, ...DECISION_HISTORY_KINDS])}`.execute(db);
  await sql`ALTER TABLE material_request_history DROP CONSTRAINT material_request_history_lists_cancelled_items`.execute(db);
  await sql`ALTER TABLE material_request_history ADD CONSTRAINT material_request_history_lists_requested_items
            CHECK (${LISTS_0031} AND (kind NOT IN (${sql.join(DECISION_HISTORY_KINDS.map((kind) => sql.lit(kind)))}) OR (cardinality(requested_item_ids) = 1 AND note IS NULL)))`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  // Refuse a destructive rollback while a Decision exists (#270 P13). A decide refused stores no retry receipt, so
  // every receipt of one comes with its Decision, and every history entry of the new kinds too.
  const facts = await sql<{ count: string }>`SELECT count(*)::text AS count FROM requested_item_decisions`.execute(db);
  if (Number(facts.rows[0].count) > 0) {
    throw new Error('Refusing destructive rollback: Decisions exist');
  }

  await sql`ALTER TABLE material_request_history DROP CONSTRAINT material_request_history_lists_requested_items`.execute(db);
  await sql`ALTER TABLE material_request_history ADD CONSTRAINT material_request_history_lists_cancelled_items CHECK (${LISTS_0031})`.execute(db);
  await sql`ALTER TABLE material_request_history DROP CONSTRAINT material_request_history_kind_check`.execute(db);
  await sql`ALTER TABLE material_request_history ADD CONSTRAINT material_request_history_kind_check ${kindCheck(HISTORY_KINDS_0031)}`.execute(db);
  await db.schema.dropTable('requested_item_decisions').execute();
  await sql`DROP FUNCTION refuse_requested_item_decision_change()`.execute(db);
}
