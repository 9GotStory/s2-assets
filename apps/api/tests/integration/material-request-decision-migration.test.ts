import * as path from 'node:path';
import * as fs from 'node:fs';
import * as crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import pg from 'pg';
import { runMigrator } from '../../../../packages/db/src/migrator.ts';

const { Client } = pg;
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const migrationFolder = path.resolve(__dirname, '../../../../packages/db/src/migrations');

// F011-T1 (#271): 0035_requested_item_decisions against a populated 0034 database (Seam C): the Decision table
// (ผลการพิจารณา), one row per Decision of a Requested Item, append-only, and the Material Request history's two new kinds
// (#270 P1, P9, P13, Q22).
describe('Decision Migration Integration (Seam C - F011-T1)', () => {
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
      client.query(`SELECT table_name, column_name, data_type, is_nullable, column_default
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
    ]).then((results) => results.map((res) => res.rows));

  // Inserts a row of `table` from `values`, returning it.
  const insert = async (client: pg.Client, table: string, values: Record<string, unknown>) => {
    const columns = Object.keys(values);
    const res = await client.query(
      `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
      Object.values(values)
    );
    return res.rows[0];
  };

  // A Decision of the Pending Requested Item, number 1, with a reason, decided by the user.
  const decision = (client: pg.Client, fields: Record<string, unknown> = {}) =>
    insert(client, 'requested_item_decisions', { requested_item_id: ids.pending, number: 1, reason: 'ไม่มีงบประมาณ', decided_by: ids.user, ...fields });

  // A history entry of the Material Request, at version 3 unless given.
  const historyEntry = (client: pg.Client, fields: Record<string, unknown> = {}) =>
    insert(client, 'material_request_history', { material_request_id: ids.request, version: 3, kind: 'REQUESTED_ITEM_DECIDED', requested_item_ids: [ids.pending], recorded_by: ids.user, ...fields });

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

  it('adds the empty Decision table to a populated database, leaving its Material Request, Requested Items and history as they were', async () => {
    for (let step = 1; step <= 34; step++) {
      expect((await runMigrator({ command: 'up', databaseUrl, migrationFolder })).error).toBeUndefined();
    }

    // A Material Request made before 0035: one Requested Item Pending, one Cancelled, and its two history entries.
    const rowsBefore = await withClient(async (client) => {
      ids.schemaBefore = JSON.stringify(await schemaOf(client));
      ids.user = (await client.query(`INSERT INTO users (username, password_hash) VALUES ('t1_decision_user', 'hash') RETURNING id`)).rows[0].id;
      await client.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'REQUESTER')`, [ids.user]);
      ids.ream = (await client.query(`INSERT INTO units (name, created_by, updated_by) VALUES ('รีม', $1, $1) RETURNING id`, [ids.user])).rows[0].id;
      const paper = (await insert(client, 'requestable_materials', { name: 'กระดาษ A4', request_unit_id: ids.ream, created_by: ids.user })).id;
      const pens = (await insert(client, 'requestable_materials', { name: 'ปากกา', request_unit_id: ids.ream, created_by: ids.user })).id;
      ids.request = (await insert(client, 'material_requests', { requested_by: ids.user, version: 2 })).id;
      ids.pending = (await insert(client, 'requested_items', { material_request_id: ids.request, position: 0, requestable_material_id: paper, requested_quantity: '2', request_unit_id: ids.ream })).id;
      ids.cancelled = (
        await client.query(
          `INSERT INTO requested_items (material_request_id, position, requestable_material_id, requested_quantity, request_unit_id, cancelled_by, cancelled_at)
           VALUES ($1, 1, $2, 1, $3, $4, now()) RETURNING id`,
          [ids.request, pens, ids.ream, ids.user]
        )
      ).rows[0].id;
      await insert(client, 'material_request_history', { material_request_id: ids.request, version: 1, kind: 'CREATED', recorded_by: ids.user });
      await insert(client, 'material_request_history', { material_request_id: ids.request, version: 2, kind: 'REQUESTED_ITEM_CANCELLED', requested_item_ids: [ids.cancelled], recorded_by: ids.user });
      return Promise.all(['material_requests', 'requested_items', 'material_request_history'].map((table) => client.query(`SELECT * FROM ${table} ORDER BY id`).then((res) => res.rows)));
    });

    const upgrade = await runMigrator({ command: 'up', databaseUrl, migrationFolder });
    expect(upgrade.error).toBeUndefined();
    expect(upgrade.results?.[0]?.migrationName).toBe('0035_requested_item_decisions');

    await withClient(async (client) => {
      expect((await client.query('SELECT count(*)::int AS n FROM requested_item_decisions')).rows[0].n).toBe(0);
      const rowsAfter = await Promise.all(['material_requests', 'requested_items', 'material_request_history'].map((table) => client.query(`SELECT * FROM ${table} ORDER BY id`).then((res) => res.rows)));
      expect(rowsAfter).toEqual(rowsBefore);
    });
  });

  it('keeps one row per Decision: its Requested Item and a number from 1, the pair once, a reason of at most 500 characters never blank, Decided By and Decided At the time of the write, and no outcome or Allowed Quantity (P1)', async () => {
    await withClient(async (client) => {
      const columns = await client.query(`SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_name = 'requested_item_decisions' ORDER BY column_name`);
      expect(columns.rows).toEqual([
        { column_name: 'decided_at', data_type: 'timestamp with time zone', is_nullable: 'NO' },
        { column_name: 'decided_by', data_type: 'uuid', is_nullable: 'NO' },
        { column_name: 'id', data_type: 'uuid', is_nullable: 'NO' },
        { column_name: 'number', data_type: 'integer', is_nullable: 'NO' },
        { column_name: 'reason', data_type: 'character varying', is_nullable: 'YES' },
        { column_name: 'requested_item_id', data_type: 'uuid', is_nullable: 'NO' },
      ]);

      await client.query('BEGIN');
      const before = (await client.query('SELECT now() AS now')).rows[0].now;
      const first = await decision(client);
      await client.query('COMMIT');
      expect(first.decided_at).toEqual(before);

      await expect(decision(client)).rejects.toThrow(/requested_item_decisions_requested_item_id_number_key/);
      await expect(decision(client, { number: 0 })).rejects.toThrow(/requested_item_decisions_number_check/);
      await expect(decision(client, { number: 2, reason: '   ' })).rejects.toThrow(/requested_item_decisions_reason_check/);
      await expect(decision(client, { number: 2, reason: 'ก'.repeat(501) })).rejects.toThrow(/character varying\(500\)/);
      await expect(decision(client, { number: 2, requested_item_id: crypto.randomUUID() })).rejects.toThrow(/requested_item_id/);
      await expect(decision(client, { number: 2, decided_by: crypto.randomUUID() })).rejects.toThrow(/decided_by/);
      // A second number of the same Requested Item, as a Decision Revision adds (T4), and a reason left out (T2).
      const second = await decision(client, { number: 2, reason: null });
      expect(second).toMatchObject({ requested_item_id: ids.pending, number: 2, reason: null, decided_by: ids.user });
      await expect(client.query('DELETE FROM requested_items WHERE id = $1', [ids.pending])).rejects.toThrow(/requested_item_decisions/);
    });
  });

  it('refuses any UPDATE or DELETE of a Decision, as it does a Stock Movement (Q22)', async () => {
    await withClient(async (client) => {
      await expect(client.query(`UPDATE requested_item_decisions SET reason = 'แก้แล้ว' WHERE number = 1`)).rejects.toThrow(/Decisions are append-only: UPDATE refused/);
      await expect(client.query('DELETE FROM requested_item_decisions WHERE number = 1')).rejects.toThrow(/Decisions are append-only: DELETE refused/);
      expect((await client.query('SELECT number, reason FROM requested_item_decisions ORDER BY number')).rows).toEqual([
        { number: 1, reason: 'ไม่มีงบประมาณ' },
        { number: 2, reason: null },
      ]);
    });
  });

  it("takes the history's two new kinds, each naming one Requested Item with no note, and keeps the 0031 rules of the others (P9)", async () => {
    await withClient(async (client) => {
      await expect(historyEntry(client, { requested_item_ids: [ids.pending, ids.cancelled] })).rejects.toThrow(/material_request_history_lists_requested_items/);
      await expect(historyEntry(client, { requested_item_ids: null })).rejects.toThrow(/material_request_history_lists_requested_items/);
      await expect(historyEntry(client, { requested_item_ids: [] })).rejects.toThrow(/material_request_history_lists_requested_items/);
      await expect(historyEntry(client, { note: 'ไม่มีงบประมาณ' })).rejects.toThrow(/material_request_history_lists_requested_items/);
      await expect(historyEntry(client, { kind: 'DECISION_REVISED', requested_item_ids: [ids.pending, ids.cancelled] })).rejects.toThrow(/material_request_history_lists_requested_items/);
      await expect(historyEntry(client, { kind: 'DECISION_REVISED', note: 'แก้' })).rejects.toThrow(/material_request_history_lists_requested_items/);
      await expect(historyEntry(client, { kind: 'EDITED' })).rejects.toThrow(/material_request_history_kind_check/);
      // The 0031 rules: created lists nothing and has no note; a Cancel lists one or more, with an optional note.
      await expect(historyEntry(client, { kind: 'CREATED' })).rejects.toThrow(/material_request_history_lists_requested_items/);
      await expect(historyEntry(client, { kind: 'CREATED', requested_item_ids: null, note: 'สร้าง' })).rejects.toThrow(/material_request_history_lists_requested_items/);
      await expect(historyEntry(client, { kind: 'MATERIAL_REQUEST_CANCELLED', requested_item_ids: [] })).rejects.toThrow(/material_request_history_lists_requested_items/);
      await expect(historyEntry(client, { kind: 'REQUESTED_ITEM_CANCELLED', requested_item_ids: null })).rejects.toThrow(/material_request_history_lists_requested_items/);

      await historyEntry(client);
      await historyEntry(client, { version: 4, kind: 'DECISION_REVISED' });
      await historyEntry(client, { version: 5, kind: 'MATERIAL_REQUEST_CANCELLED', requested_item_ids: [ids.pending, ids.cancelled], note: 'ไม่ใช้แล้ว' });
      expect((await client.query('SELECT version, kind, requested_item_ids FROM material_request_history WHERE version >= 3 ORDER BY version')).rows).toEqual([
        { version: 3, kind: 'REQUESTED_ITEM_DECIDED', requested_item_ids: [ids.pending] },
        { version: 4, kind: 'DECISION_REVISED', requested_item_ids: [ids.pending] },
        { version: 5, kind: 'MATERIAL_REQUEST_CANCELLED', requested_item_ids: [ids.pending, ids.cancelled] },
      ]);
    });
  });

  it('refuses a rollback while a Decision exists, and rolls back to the 0034 schema once none does', async () => {
    const down = () => runMigrator({ command: 'down', databaseUrl, migrationFolder });

    const refused = await down();
    expect(String(refused.error)).toMatch(/Refusing destructive rollback: Decisions exist/);
    await withClient(async (client) => {
      expect((await client.query('SELECT count(*)::int AS n FROM requested_item_decisions')).rows[0].n).toBe(2);
    });

    // TRUNCATE is not a row's DELETE, so the append-only trigger lets it clear the table, as for Stock Movements.
    await withClient(async (client) => {
      await client.query('TRUNCATE requested_item_decisions');
      await client.query(`DELETE FROM material_request_history WHERE kind IN ('REQUESTED_ITEM_DECIDED', 'DECISION_REVISED') OR version = 5`);
    });
    const rollback = await down();
    expect(rollback.error).toBeUndefined();
    expect(rollback.results?.[0]).toMatchObject({ migrationName: '0035_requested_item_decisions', direction: 'Down', status: 'Success' });
    await withClient(async (client) => {
      expect(JSON.stringify(await schemaOf(client))).toBe(ids.schemaBefore);
    });

    const reapply = await runMigrator({ command: 'up', databaseUrl, migrationFolder });
    expect(reapply.error).toBeUndefined();
    expect(reapply.results?.[0]?.migrationName).toBe('0035_requested_item_decisions');
  });
});
