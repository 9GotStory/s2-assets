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

// F011-T2 (#272): 0036_planned_allocations against a populated 0035 database (Seam C): the Planned Allocation table
// (วัสดุที่จะจ่าย), the rows of one Decision, each a Stock Material with a quantity in the Request Unit, its Conversion
// Snapshot and its Base Quantity, append-only (#270 P2, P13, Q16, Q22, ADR 0004; #272 start decision SQ3).
describe('Planned Allocation Migration Integration (Seam C - F011-T2)', () => {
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

  // A Planned Allocation of the Decision: 1 รีม of the copier paper, 500 แผ่น at 500 แผ่น to the รีม.
  const allocation = (client: pg.Client, fields: Record<string, unknown> = {}) =>
    insert(client, 'planned_allocations', {
      decision_id: ids.decision,
      stock_material_id: ids.copier,
      quantity: '1',
      base_unit_id: ids.sheet,
      conversion_factor: '500',
      base_quantity: '500',
      ...fields,
    });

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

  it('adds the empty Planned Allocation table to a populated database, leaving its Decisions and Stock Materials as they were', async () => {
    for (let step = 1; step <= 35; step++) {
      expect((await runMigrator({ command: 'up', databaseUrl, migrationFolder })).error).toBeUndefined();
    }

    // A Material Request made before 0036, its Requested Item decided once, and two Stock Materials.
    const rowsBefore = await withClient(async (client) => {
      ids.schemaBefore = JSON.stringify(await schemaOf(client));
      ids.user = (await client.query(`INSERT INTO users (username, password_hash) VALUES ('t2_plan_user', 'hash') RETURNING id`)).rows[0].id;
      ids.ream = (await client.query(`INSERT INTO units (name, created_by, updated_by) VALUES ('รีม', $1, $1) RETURNING id`, [ids.user])).rows[0].id;
      ids.sheet = (await client.query(`INSERT INTO units (name, created_by, updated_by) VALUES ('แผ่น', $1, $1) RETURNING id`, [ids.user])).rows[0].id;
      ids.copier = (await insert(client, 'stock_materials', { name: 'กระดาษถ่ายเอกสาร A4', created_by: ids.user })).id;
      ids.stock = (await insert(client, 'stock_materials', { name: 'กระดาษ A4 (คลัง)', created_by: ids.user })).id;
      const paper = (await insert(client, 'requestable_materials', { name: 'กระดาษ A4', request_unit_id: ids.ream, created_by: ids.user })).id;
      const request = (await insert(client, 'material_requests', { requested_by: ids.user, version: 2 })).id;
      ids.item = (await insert(client, 'requested_items', { material_request_id: request, position: 0, requestable_material_id: paper, requested_quantity: '5', request_unit_id: ids.ream })).id;
      ids.decision = (await insert(client, 'requested_item_decisions', { requested_item_id: ids.item, number: 1, reason: 'ให้บางส่วน', decided_by: ids.user })).id;
      return Promise.all(['requested_item_decisions', 'stock_materials'].map((table) => client.query(`SELECT * FROM ${table} ORDER BY id`).then((res) => res.rows)));
    });

    const upgrade = await runMigrator({ command: 'up', databaseUrl, migrationFolder });
    expect(upgrade.error).toBeUndefined();
    expect(upgrade.results?.[0]?.migrationName).toBe('0036_planned_allocations');

    await withClient(async (client) => {
      expect((await client.query('SELECT count(*)::int AS n FROM planned_allocations')).rows[0].n).toBe(0);
      const rowsAfter = await Promise.all(['requested_item_decisions', 'stock_materials'].map((table) => client.query(`SELECT * FROM ${table} ORDER BY id`).then((res) => res.rows)));
      expect(rowsAfter).toEqual(rowsBefore);
    });
  });

  it('keeps one row per Stock Material of a Decision: its quantity in the Request Unit above 0, the Base Unit and Conversion Factor then, and the Base Quantity, with no Request Unit of its own (P2, SQ3)', async () => {
    await withClient(async (client) => {
      const columns = await client.query(`SELECT column_name, data_type, numeric_precision, numeric_scale, is_nullable FROM information_schema.columns WHERE table_name = 'planned_allocations' ORDER BY column_name`);
      expect(columns.rows).toEqual([
        { column_name: 'base_quantity', data_type: 'numeric', numeric_precision: 18, numeric_scale: 4, is_nullable: 'NO' },
        { column_name: 'base_unit_id', data_type: 'uuid', numeric_precision: null, numeric_scale: null, is_nullable: 'NO' },
        { column_name: 'conversion_factor', data_type: 'numeric', numeric_precision: 18, numeric_scale: 4, is_nullable: 'NO' },
        { column_name: 'decision_id', data_type: 'uuid', numeric_precision: null, numeric_scale: null, is_nullable: 'NO' },
        { column_name: 'id', data_type: 'uuid', numeric_precision: null, numeric_scale: null, is_nullable: 'NO' },
        { column_name: 'quantity', data_type: 'numeric', numeric_precision: 18, numeric_scale: 4, is_nullable: 'NO' },
        { column_name: 'stock_material_id', data_type: 'uuid', numeric_precision: null, numeric_scale: null, is_nullable: 'NO' },
      ]);

      const first = await allocation(client);
      expect(first).toMatchObject({ decision_id: ids.decision, stock_material_id: ids.copier, quantity: '1.0000', base_unit_id: ids.sheet, conversion_factor: '500.0000', base_quantity: '500.0000' });
      await expect(allocation(client, { quantity: '2' })).rejects.toThrow(/planned_allocations_decision_id_stock_material_id_key/);
      await expect(allocation(client, { stock_material_id: ids.stock, quantity: '0' })).rejects.toThrow(/planned_allocations_quantity_check/);
      await expect(allocation(client, { stock_material_id: ids.stock, conversion_factor: '0' })).rejects.toThrow(/planned_allocations_conversion_factor_check/);
      await expect(allocation(client, { stock_material_id: ids.stock, base_quantity: '0' })).rejects.toThrow(/planned_allocations_base_quantity_check/);
      await expect(allocation(client, { stock_material_id: ids.stock, decision_id: crypto.randomUUID() })).rejects.toThrow(/decision_id/);
      await expect(allocation(client, { stock_material_id: crypto.randomUUID() })).rejects.toThrow(/stock_material_id/);
      await expect(allocation(client, { stock_material_id: ids.stock, base_unit_id: crypto.randomUUID() })).rejects.toThrow(/base_unit_id/);
      // A second Stock Material of the same Decision, counted at 1 รีม to the รีม.
      const second = await allocation(client, { stock_material_id: ids.stock, quantity: '2.5', base_unit_id: ids.ream, conversion_factor: '1', base_quantity: '2.5' });
      expect(second).toMatchObject({ stock_material_id: ids.stock, quantity: '2.5000', base_quantity: '2.5000' });
      // Nothing the plan names goes while it stands.
      await expect(client.query('DELETE FROM stock_materials WHERE id = $1', [ids.copier])).rejects.toThrow(/planned_allocations/);
      await expect(client.query('DELETE FROM units WHERE id = $1', [ids.sheet])).rejects.toThrow(/planned_allocations/);
    });
  });

  it('refuses any UPDATE or DELETE of a Planned Allocation, as it does a Decision (Q22)', async () => {
    await withClient(async (client) => {
      await expect(client.query(`UPDATE planned_allocations SET quantity = 3 WHERE stock_material_id = $1`, [ids.copier])).rejects.toThrow(/Planned Allocations are append-only: UPDATE refused/);
      await expect(client.query('DELETE FROM planned_allocations WHERE stock_material_id = $1', [ids.copier])).rejects.toThrow(/Planned Allocations are append-only: DELETE refused/);
      expect((await client.query('SELECT stock_material_id, quantity FROM planned_allocations ORDER BY quantity')).rows).toEqual([
        { stock_material_id: ids.copier, quantity: '1.0000' },
        { stock_material_id: ids.stock, quantity: '2.5000' },
      ]);
    });
  });

  it('refuses a rollback while a Planned Allocation exists, and rolls back to the 0035 schema once none does', async () => {
    const down = () => runMigrator({ command: 'down', databaseUrl, migrationFolder });

    const refused = await down();
    expect(String(refused.error)).toMatch(/Refusing destructive rollback: Planned Allocations exist/);
    await withClient(async (client) => {
      expect((await client.query('SELECT count(*)::int AS n FROM planned_allocations')).rows[0].n).toBe(2);
    });

    // TRUNCATE is not a row's DELETE, so the append-only trigger lets it clear the table, as for Stock Movements.
    await withClient(async (client) => {
      await client.query('TRUNCATE planned_allocations');
    });
    const rollback = await down();
    expect(rollback.error).toBeUndefined();
    expect(rollback.results?.[0]).toMatchObject({ migrationName: '0036_planned_allocations', direction: 'Down', status: 'Success' });
    await withClient(async (client) => {
      expect(JSON.stringify(await schemaOf(client))).toBe(ids.schemaBefore);
    });

    const reapply = await runMigrator({ command: 'up', databaseUrl, migrationFolder });
    expect(reapply.error).toBeUndefined();
    expect(reapply.results?.[0]?.migrationName).toBe('0036_planned_allocations');
  });
});
