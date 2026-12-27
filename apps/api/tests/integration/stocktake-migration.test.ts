import * as path from 'node:path';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from './support/test-database.ts';
import pg from 'pg';
import { runMigrator } from '../../../../packages/db/src/migrator.ts';

const { Client } = pg;
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const migrationFolder = path.resolve(__dirname, '../../../../packages/db/src/migrations');

// F014-T1 (#393, #392 P1, Q24): 0039_stocktake_rounds against a populated 0038 database (Seam C): Feature 014's one
// migration. The Stocktake Round with its chosen Material Categories, Stocktake Items and history, the Count Revisions and
// Count Corrections, the count an Adjustment Line cites, and the recording number of a Stock Movement, which existing ones
// are given with nothing else of them changed; and a down migration that refuses while a Round exists.
describe('Stocktake Migration Integration (Seam C - F014-T1)', () => {
  let container: StartedPostgreSqlContainer;
  let databaseUrl: string;
  const ids: Record<string, string> = {};

  const withClient = async <T>(run: (client: pg.Client) => Promise<T>): Promise<T> => {
    const client = new Client({ connectionString: databaseUrl });
    await client.connect();
    try {
      return await run(client);
    } finally {
      await client.end();
    }
  };

  const schemaOf = (client: pg.Client) =>
    Promise.all([
      client.query(`SELECT table_name, column_name, data_type, is_nullable, column_default, is_identity
                    FROM information_schema.columns WHERE table_schema = 'public'
                    ORDER BY table_name, column_name`),
      client.query(`SELECT conrelid::regclass::text AS table_name, conname, pg_get_constraintdef(oid) AS definition
                    FROM pg_constraint WHERE connamespace = 'public'::regnamespace
                    ORDER BY 1, 2`),
      client.query(`SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'
                    ORDER BY tablename, indexname`),
      client.query(`SELECT event_object_table, trigger_name FROM information_schema.triggers WHERE trigger_schema = 'public'
                    ORDER BY 1, 2`),
      client.query(`SELECT proname FROM pg_proc WHERE pronamespace = 'public'::regnamespace ORDER BY 1`),
      client.query(`SELECT sequencename FROM pg_sequences WHERE schemaname = 'public' ORDER BY 1`),
    ]).then((results) => JSON.parse(JSON.stringify(results.map((res) => res.rows))));

  const insert = async (client: pg.Client, table: string, values: Record<string, unknown>) => {
    const columns = Object.keys(values);
    const res = await client.query(
      `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
      Object.values(values)
    );
    return res.rows[0];
  };

  // An Opening Balance Line of `quantity` รีม of the Stock Material, and its Stock Movement.
  const openingMovement = async (client: pg.Client, position: number, stockMaterialId: string, quantity: string) => {
    const line = await insert(client, 'opening_balance_lines', { opening_balance_id: ids.opening, position, stock_material_id: stockMaterialId, unit_id: ids.ream, quantity });
    return insert(client, 'stock_movements', {
      kind: 'OPENING_BALANCE',
      opening_balance_line_id: line.id,
      stock_material_id: stockMaterialId,
      effective_date: '2026-09-30',
      original_quantity: quantity,
      original_unit_id: ids.ream,
      base_unit_id: ids.ream,
      conversion_factor: '1',
      base_quantity: quantity,
      recorded_by: ids.user,
    });
  };

  const round = (client: pg.Client, fields: Record<string, unknown> = {}) =>
    insert(client, 'stocktake_rounds', { name: 'ตรวจนับวัสดุ ปี 2569', fiscal_year: 2569, start_date: '2026-10-05', opened_by: ids.user, ...fields });

  const item = (client: pg.Client, fields: Record<string, unknown> = {}) =>
    insert(client, 'stocktake_items', {
      stocktake_round_id: ids.round,
      stock_material_id: ids.copier,
      joined_as: 'OPENING',
      recorded_by: ids.user,
      name: 'กระดาษถ่ายเอกสาร A4',
      base_unit_id: ids.ream,
      base_unit_name: 'รีม',
      is_active: true,
      snapshot_quantity: '12',
      has_stock_movement: true,
      ...fields,
    });

  const event = (client: pg.Client, fields: Record<string, unknown>) => insert(client, 'stocktake_round_events', { stocktake_round_id: ids.round, recorded_by: ids.user, ...fields });

  const count = (client: pg.Client, fields: Record<string, unknown> = {}) =>
    insert(client, 'stocktake_count_revisions', {
      stocktake_item_id: ids.item,
      revision_number: 1,
      original_quantity: '10',
      original_unit_id: ids.ream,
      base_unit_id: ids.ream,
      conversion_factor: '1',
      base_quantity: '10',
      counted_at: '2026-10-05T04:00:00.000Z',
      expected_quantity: '12',
      last_recording_number: '1',
      recorded_by: ids.user,
      ...fields,
    });

  // An Adjustment Line of a Stock Adjustment of its own, taking 2 รีม of copier paper away.
  const adjustmentLine = async (client: pg.Client, fields: Record<string, unknown> = {}) => {
    const adjustment = await insert(client, 'stock_adjustments', { adjustment_date: '2026-10-05', reason: 'นับได้น้อยกว่า', recorded_by: ids.user });
    return insert(client, 'stock_adjustment_lines', {
      stock_adjustment_id: adjustment.id,
      position: 0,
      stock_material_id: ids.copier,
      direction: 'DECREASE',
      quantity: '2',
      unit_id: ids.ream,
      base_unit_id: ids.ream,
      conversion_factor: '1',
      base_quantity: '-2',
      ...fields,
    });
  };

  beforeAll(async () => {
    if (!process.env.TESTCONTAINERS_RYUK_DISABLED) {
      process.env.TESTCONTAINERS_RYUK_DISABLED = 'true';
    }
    if (!process.env.DOCKER_HOST) {
      const uid = typeof process.getuid === 'function' ? process.getuid() : 1001;
      const podmanSocket = `/run/user/${uid}/podman/podman.sock`;
      if (fs.existsSync(podmanSocket)) {
        process.env.DOCKER_HOST = `unix://${podmanSocket}`;
      }
    }
    container = await new PostgreSqlContainer('postgres:18.6-alpine').start();
    databaseUrl = container.getConnectionUri();
  }, 120_000);

  afterAll(async () => {
    if (container) {
      await container.stop().catch(() => {});
    }
  });

  it('numbers every existing Stock Movement and leaves each otherwise as it was (Q24)', async () => {
    for (let step = 1; step <= 38; step++) {
      expect((await runMigrator({ command: 'up', databaseUrl, migrationFolder })).error).toBeUndefined();
    }

    const before = await withClient(async (client) => {
      ids.schemaBefore = JSON.stringify(await schemaOf(client));
      ids.user = (await insert(client, 'users', { username: 't1_stocktake_user', password_hash: 'hash' })).id;
      ids.ream = (await insert(client, 'units', { name: 'รีม', created_by: ids.user, updated_by: ids.user })).id;
      ids.paper = (await insert(client, 'material_categories', { name: 'กระดาษ', created_by: ids.user, updated_by: ids.user })).id;
      ids.copier = (await insert(client, 'stock_materials', { name: 'กระดาษถ่ายเอกสาร A4', material_category_id: ids.paper, created_by: ids.user })).id;
      ids.toner = (await insert(client, 'stock_materials', { name: 'ผงหมึก', created_by: ids.user })).id;
      ids.opening = (
        await client.query(
          `INSERT INTO opening_balances (as_of_date, source, created_by, opening_balance_number, confirmed_by, confirmed_at)
           VALUES ('2026-09-30', 'สมุด', $1, nextval('opening_balance_numbers'), $1, now()) RETURNING id`,
          [ids.user]
        )
      ).rows[0].id;
      await openingMovement(client, 0, ids.copier, '12');
      await openingMovement(client, 1, ids.toner, '7');
      return (await client.query('SELECT * FROM stock_movements ORDER BY id')).rows;
    });
    expect(before).toHaveLength(2);

    const upgrade = await runMigrator({ command: 'up', databaseUrl, migrationFolder });
    expect(upgrade.error).toBeUndefined();
    expect(upgrade.results?.[0]?.migrationName).toBe('0039_stocktake_rounds');

    await withClient(async (client) => {
      const after = (await client.query('SELECT * FROM stock_movements ORDER BY id')).rows;
      expect(after.map(({ recording_number: _number, ...row }) => row)).toEqual(before);
      expect(after.map((row) => Number(row.recording_number)).sort()).toEqual([1, 2]);
    });
  });

  it('numbers a new Stock Movement after every earlier one, by itself alone, and keeps Stock Movements append-only (Q24)', async () => {
    await withClient(async (client) => {
      const pens = (await insert(client, 'stock_materials', { name: 'ปากกา', created_by: ids.user })).id;
      const added = await openingMovement(client, 2, pens, '3');
      expect(Number(added.recording_number)).toBe(3);
      const { id: _id, recording_number: _number, ...again } = added;
      await expect(insert(client, 'stock_movements', { ...again, recording_number: 9 })).rejects.toThrow(/cannot insert a non-DEFAULT value into column "recording_number"/);
      await expect(client.query('UPDATE stock_movements SET recording_number = DEFAULT WHERE id = $1', [added.id])).rejects.toThrow(/Stock Movements are append-only: UPDATE refused/);
      await expect(client.query('DELETE FROM stock_movements WHERE id = $1', [added.id])).rejects.toThrow(/Stock Movements are append-only: DELETE refused/);
      const unique = await client.query(`SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conname = 'stock_movements_recording_number_key'`);
      expect(unique.rows).toEqual([{ definition: 'UNIQUE (recording_number)' }]);
    });
  });

  it('holds one open Round at a time beside any number closed or voided, each with a name and a four-digit fiscal-year label (Q2, P2)', async () => {
    await withClient(async (client) => {
      const opened = await round(client, { notes: 'นับทั้งคลัง' });
      ids.round = opened.id;
      expect(opened).toMatchObject({ state: 'OPEN', version: 1, fiscal_year: 2569 });
      await expect(round(client)).rejects.toThrow(/stocktake_rounds_one_open/);
      await round(client, { state: 'CLOSED' });
      await round(client, { state: 'CLOSED' });
      ids.voidedRound = (await round(client, { state: 'VOIDED' })).id;
      await expect(round(client, { state: 'PAUSED' })).rejects.toThrow(/stocktake_rounds_state_check/);
      await expect(round(client, { state: 'CLOSED', name: ' ' })).rejects.toThrow(/stocktake_rounds_name_check/);
      await expect(round(client, { state: 'CLOSED', name: 'ก'.repeat(201) })).rejects.toThrow(/value too long/);
      await expect(round(client, { state: 'CLOSED', notes: ' ' })).rejects.toThrow(/stocktake_rounds_notes_check/);
      await expect(round(client, { state: 'CLOSED', notes: 'ก'.repeat(2001) })).rejects.toThrow(/value too long/);
      await expect(round(client, { state: 'CLOSED', fiscal_year: 999 })).rejects.toThrow(/stocktake_rounds_fiscal_year_check/);
      await expect(round(client, { state: 'CLOSED', fiscal_year: 10000 })).rejects.toThrow(/stocktake_rounds_fiscal_year_check/);
      // P2: an open Verification Round is another table's, and makes no difference.
      await insert(client, 'verification_rounds', { name: 'ตรวจครุภัณฑ์ ปี 2569', fiscal_year: 2569, start_date: '2026-10-05', opened_by: ids.user });
    });
  });

  it("keeps each chosen Material Category once with its name, ไม่มีหมวด as one choice with none (Q3, SQ1)", async () => {
    await withClient(async (client) => {
      const choice = (fields: Record<string, unknown>) => insert(client, 'stocktake_round_categories', { stocktake_round_id: ids.round, ...fields });
      await choice({ material_category_id: ids.paper, material_category_name: 'กระดาษ' });
      await choice({});
      await expect(choice({ material_category_id: ids.paper, material_category_name: 'กระดาษ' })).rejects.toThrow(/stocktake_round_categories_once/);
      await expect(choice({})).rejects.toThrow(/stocktake_round_categories_once/);
      const other = (await insert(client, 'material_categories', { name: 'หมึก', created_by: ids.user, updated_by: ids.user })).id;
      await expect(choice({ material_category_id: other })).rejects.toThrow(/stocktake_round_categories_named/);
      await expect(insert(client, 'stocktake_round_categories', { stocktake_round_id: ids.voidedRound, material_category_name: 'กระดาษ' })).rejects.toThrow(/stocktake_round_categories_named/);
    });
  });

  it('holds a Stock Material once per Round, a reason for a Late Addition alone, and a Snapshot Quantity of 0 with no Stock Movement (P1, Q3)', async () => {
    await withClient(async (client) => {
      ids.item = (await item(client, { material_category_id: ids.paper, material_category_name: 'กระดาษ' })).id;
      await expect(item(client)).rejects.toThrow(/stocktake_items_stock_material_once/);
      // The same Stock Material in another Round.
      await item(client, { stocktake_round_id: ids.voidedRound });
      const toner = (fields: Record<string, unknown>) => item(client, { stock_material_id: ids.toner, name: 'ผงหมึก', ...fields });
      await expect(toner({ joined_as: 'LATE_ADDITION' })).rejects.toThrow(/stocktake_items_late_addition_reason/);
      await expect(toner({ reason: 'พบในตู้' })).rejects.toThrow(/stocktake_items_late_addition_reason/);
      await expect(toner({ joined_as: 'LATE_ADDITION', reason: ' ' })).rejects.toThrow(/stocktake_items_reason_check/);
      await expect(toner({ material_category_id: ids.paper })).rejects.toThrow(/stocktake_items_category_named/);
      await expect(toner({ has_stock_movement: false })).rejects.toThrow(/stocktake_items_no_movement_is_zero/);
      // R3: a sum of Stock Movements may pass what one of them holds.
      const late = await toner({ joined_as: 'LATE_ADDITION', reason: 'พบในตู้', snapshot_quantity: '199999999999999.9998' });
      expect(late.snapshot_quantity).toBe('199999999999999.9998');
    });
  });

  it("records a Round's history: a reason for a Reopen or a void, the changes of an edit, and all six figures of a close (P1)", async () => {
    await withClient(async (client) => {
      const figures = { item_count: 6, counted_count: 4, not_counted_count: 2, difference_count: 3, awaiting_adjustment_count: 1, movement_to_review_count: 0 };
      await event(client, { kind: 'OPENED' });
      await event(client, { kind: 'EDITED', changes: JSON.stringify([{ field: 'name', before: 'ก', after: 'ข' }]) });
      await event(client, { kind: 'CLOSED', ...figures });
      await event(client, { kind: 'REOPENED', reason: 'นับใหม่' });
      await event(client, { kind: 'VOIDED', reason: 'เปิดผิด' });
      await expect(event(client, { kind: 'PAUSED' })).rejects.toThrow(/stocktake_round_events_kind_check/);
      await expect(event(client, { kind: 'REOPENED' })).rejects.toThrow(/stocktake_round_events_reason_by_kind/);
      await expect(event(client, { kind: 'VOIDED' })).rejects.toThrow(/stocktake_round_events_reason_by_kind/);
      await expect(event(client, { kind: 'OPENED', reason: 'ไม่ต้องมี' })).rejects.toThrow(/stocktake_round_events_reason_by_kind/);
      await expect(event(client, { kind: 'EDITED' })).rejects.toThrow(/stocktake_round_events_edit_lists_changes/);
      await expect(event(client, { kind: 'OPENED', changes: JSON.stringify([{ field: 'name' }]) })).rejects.toThrow(/stocktake_round_events_edit_lists_changes/);
      await expect(event(client, { kind: 'CLOSED' })).rejects.toThrow(/stocktake_round_events_close_figures/);
      await expect(event(client, { kind: 'CLOSED', ...figures, awaiting_adjustment_count: null })).rejects.toThrow(/stocktake_round_events_close_figures/);
      await expect(event(client, { kind: 'OPENED', item_count: 6 })).rejects.toThrow(/stocktake_round_events_close_figures/);
    });
  });

  it('numbers the Count Revisions of an Item in order, takes a count of 0 and none below it, and voids one with a single Count Correction (Q7, Q11)', async () => {
    await withClient(async (client) => {
      ids.count = (await count(client, { note: 'ชั้นล่าง' })).id;
      await expect(count(client)).rejects.toThrow(/stocktake_count_revisions_number_once/);
      const zero = await count(client, { revision_number: 2, original_quantity: '0', base_quantity: '0', expected_quantity: '0', last_recording_number: '0' });
      expect(zero).toMatchObject({ is_voided: false, note: null });
      ids.zero = zero.id;
      const third = (fields: Record<string, unknown>) => count(client, { revision_number: 3, ...fields });
      await expect(third({ revision_number: 0 })).rejects.toThrow(/stocktake_count_revisions_revision_number_check/);
      await expect(third({ original_quantity: '-1' })).rejects.toThrow(/stocktake_count_revisions_original_quantity_check/);
      await expect(third({ base_quantity: '-1' })).rejects.toThrow(/stocktake_count_revisions_base_quantity_check/);
      await expect(third({ conversion_factor: '0' })).rejects.toThrow(/stocktake_count_revisions_conversion_factor_check/);
      await expect(third({ last_recording_number: null })).rejects.toThrow(/null value in column "last_recording_number"/);
      await expect(third({ note: ' ' })).rejects.toThrow(/stocktake_count_revisions_note_check/);

      const correction = (fields: Record<string, unknown> = {}) =>
        insert(client, 'stocktake_count_corrections', { count_revision_id: ids.zero, reason: 'นับผิดชั้น', recorded_by: ids.user, ...fields });
      await client.query('UPDATE stocktake_count_revisions SET is_voided = true WHERE id = $1', [ids.zero]);
      await correction();
      await expect(correction()).rejects.toThrow(/stocktake_count_corrections_once/);
      await expect(correction({ count_revision_id: ids.count, reason: ' ' })).rejects.toThrow(/stocktake_count_corrections_reason_check/);
    });
  });

  it('holds one Adjustment Line in effect per Count Revision, a voided one freeing it, and any number that cite none (Q9)', async () => {
    await withClient(async (client) => {
      await adjustmentLine(client);
      await adjustmentLine(client);
      const cited = await adjustmentLine(client, { count_revision_id: ids.count });
      await expect(adjustmentLine(client, { count_revision_id: ids.count })).rejects.toThrow(/stock_adjustment_lines_count_cited_once/);
      await client.query('UPDATE stock_adjustment_lines SET is_voided = true WHERE id = $1', [cited.id]);
      await adjustmentLine(client, { count_revision_id: ids.count });
      await expect(adjustmentLine(client, { count_revision_id: ids.round })).rejects.toThrow(/stock_adjustment_lines_count_revision_id_fkey/);
    });
  });

  it('refuses a rollback while a Stocktake Round or a retry receipt of one exists, and rolls back to the 0038 schema once none does (P1)', async () => {
    const down = () => runMigrator({ command: 'down', databaseUrl, migrationFolder });
    const refusesWhile = async (what: string) => {
      expect(String((await down()).error), what).toMatch(/Refusing destructive rollback: Stocktake Rounds or their retry receipts exist/);
    };
    await withClient(async (client) => {
      await client.query('DELETE FROM stock_adjustment_lines');
      await client.query('DELETE FROM stock_adjustments');
      await client.query('DELETE FROM stocktake_count_corrections');
      await client.query('DELETE FROM stocktake_count_revisions');
      await client.query('DELETE FROM stocktake_round_events');
      await client.query('DELETE FROM stocktake_items');
      await client.query('DELETE FROM stocktake_round_categories');
      await client.query('DELETE FROM stocktake_rounds WHERE id <> $1', [ids.voidedRound]);
    });
    await refusesWhile('a voided Round');
    await withClient(async (client) => {
      await client.query('DELETE FROM stocktake_rounds');
      await client.query(
        `INSERT INTO registration_retry_tokens (token, actor_id, operation, payload_fingerprint, response_status, response_body) VALUES ('t1-stocktake', $1, 'stocktake:open', 'fingerprint', 201, '{}')`,
        [ids.user]
      );
    });
    await refusesWhile('a retry receipt');
    const before = await withClient(async (client) => {
      await client.query(`DELETE FROM registration_retry_tokens WHERE token = 't1-stocktake'`);
      return (await client.query('SELECT * FROM stock_movements ORDER BY id')).rows;
    });

    const rollback = await down();
    expect(rollback.error).toBeUndefined();
    expect(rollback.results?.[0]).toMatchObject({ migrationName: '0039_stocktake_rounds', direction: 'Down', status: 'Success' });
    await withClient(async (client) => {
      expect(await schemaOf(client)).toEqual(JSON.parse(ids.schemaBefore));
      expect((await client.query('SELECT * FROM stock_movements ORDER BY id')).rows).toEqual(before.map(({ recording_number: _number, ...row }) => row));
    });

    const reapply = await runMigrator({ command: 'up', databaseUrl, migrationFolder });
    expect(reapply.error).toBeUndefined();
    expect(reapply.results?.[0]?.migrationName).toBe('0039_stocktake_rounds');
  });
});
