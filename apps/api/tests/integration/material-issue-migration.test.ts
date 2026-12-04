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

// F012-T1 (#305): 0037_material_issues against a populated 0036 database (Seam C): the Material Issue (การจ่ายวัสดุ) with
// its Issue Number from its own sequence and its Issue Lines, both append-only; the Issue Line as the third source of
// a Stock Movement, of the kind MATERIAL_ISSUE with a negative Base Quantity; and the history kind MATERIAL_ISSUED
// (#304 P1–P3, P10, P13, Q10, Q33; ADR 0005). Feature 012 has this one migration (Q33).
describe('Material Issue Migration Integration (Seam C - F012-T1)', () => {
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
      client.query(`SELECT sequencename FROM pg_sequences WHERE schemaname = 'public' ORDER BY 1`),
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

  // A Material Issue of the Material Request, handed over on 2026-12-01.
  const issue = (client: pg.Client, fields: Record<string, unknown> = {}) =>
    insert(client, 'material_issues', { material_request_id: ids.request, issue_date: '2026-12-01', recorded_by: ids.user, ...fields });

  // An Issue Line of the first Material Issue: 1 รีม of the copier paper for the Requested Item, at 500 แผ่น to the รีม,
  // counted as 1 รีม of its Request Unit.
  const line = (client: pg.Client, fields: Record<string, unknown> = {}) =>
    insert(client, 'material_issue_lines', {
      material_issue_id: ids.issue,
      material_request_id: ids.request,
      position: 0,
      requested_item_id: ids.item,
      stock_material_id: ids.copier,
      decision_id: ids.decision,
      quantity: '1',
      unit_id: ids.ream,
      base_unit_id: ids.sheet,
      conversion_factor: '500',
      base_quantity: '500',
      request_unit_quantity: '1',
      request_unit_conversion_factor: '500',
      ...fields,
    });

  // The จ่ายวัสดุ Stock Movement of the Issue Line: 500 แผ่น out.
  const movement = (client: pg.Client, fields: Record<string, unknown> = {}) =>
    insert(client, 'stock_movements', {
      stock_material_id: ids.copier,
      kind: 'MATERIAL_ISSUE',
      material_issue_line_id: ids.line,
      effective_date: '2026-12-01',
      original_quantity: '1',
      original_unit_id: ids.ream,
      base_unit_id: ids.sheet,
      conversion_factor: '500',
      base_quantity: '-500',
      recorded_by: ids.user,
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

  it('adds the empty Material Issue tables to a populated database, leaving its Material Request, Decision and Stock Movement as they were', async () => {
    for (let step = 1; step <= 36; step++) {
      expect((await runMigrator({ command: 'up', databaseUrl, migrationFolder })).error).toBeUndefined();
    }

    // A Material Request decided ให้จ่าย before 0037 over the copier paper, which an Opening Balance holds.
    const rowsBefore = await withClient(async (client) => {
      ids.schemaBefore = JSON.stringify(await schemaOf(client));
      ids.user = (await client.query(`INSERT INTO users (username, password_hash) VALUES ('t1_issue_user', 'hash') RETURNING id`)).rows[0].id;
      ids.ream = (await client.query(`INSERT INTO units (name, created_by, updated_by) VALUES ('รีม', $1, $1) RETURNING id`, [ids.user])).rows[0].id;
      ids.sheet = (await client.query(`INSERT INTO units (name, created_by, updated_by) VALUES ('แผ่น', $1, $1) RETURNING id`, [ids.user])).rows[0].id;
      ids.copier = (await insert(client, 'stock_materials', { name: 'กระดาษถ่ายเอกสาร A4', created_by: ids.user })).id;
      const paper = (await insert(client, 'requestable_materials', { name: 'กระดาษ A4', request_unit_id: ids.ream, created_by: ids.user })).id;
      ids.request = (await insert(client, 'material_requests', { requested_by: ids.user, version: 2 })).id;
      ids.item = (await insert(client, 'requested_items', { material_request_id: ids.request, position: 0, requestable_material_id: paper, requested_quantity: '5', request_unit_id: ids.ream })).id;
      ids.decision = (await insert(client, 'requested_item_decisions', { requested_item_id: ids.item, number: 1, decided_by: ids.user })).id;
      await insert(client, 'planned_allocations', { decision_id: ids.decision, stock_material_id: ids.copier, quantity: '5', base_unit_id: ids.sheet, conversion_factor: '500', base_quantity: '2500' });
      // A second Material Request, whose Requested Item and Decision no line of the first may name.
      ids.otherRequest = (await insert(client, 'material_requests', { requested_by: ids.user })).id;
      ids.otherItem = (await insert(client, 'requested_items', { material_request_id: ids.otherRequest, position: 0, requestable_material_id: paper, requested_quantity: '1', request_unit_id: ids.ream })).id;
      ids.otherDecision = (await insert(client, 'requested_item_decisions', { requested_item_id: ids.otherItem, number: 1, decided_by: ids.user })).id;
      const opening = (
        await client.query(
          `INSERT INTO opening_balances (as_of_date, source, created_by, opening_balance_number, confirmed_by, confirmed_at)
           VALUES ('2026-09-30', 'สมุด', $1, nextval('opening_balance_numbers'), $1, now()) RETURNING id`,
          [ids.user]
        )
      ).rows[0].id;
      ids.openingLine = (await insert(client, 'opening_balance_lines', { opening_balance_id: opening, position: 0, stock_material_id: ids.copier, unit_id: ids.sheet, quantity: '5000' })).id;
      await insert(client, 'stock_movements', {
        stock_material_id: ids.copier,
        kind: 'OPENING_BALANCE',
        opening_balance_line_id: ids.openingLine,
        effective_date: '2026-09-30',
        original_quantity: '5000',
        original_unit_id: ids.sheet,
        base_unit_id: ids.sheet,
        conversion_factor: '1',
        base_quantity: '5000',
        recorded_by: ids.user,
      });
      return Promise.all(
        ['material_requests', 'requested_items', 'requested_item_decisions', 'planned_allocations', 'stock_movements', 'material_request_history'].map((table) =>
          client.query(`SELECT * FROM ${table} ORDER BY id`).then((res) => res.rows)
        )
      );
    });

    const upgrade = await runMigrator({ command: 'up', databaseUrl, migrationFolder });
    expect(upgrade.error).toBeUndefined();
    expect(upgrade.results?.[0]?.migrationName).toBe('0037_material_issues');

    await withClient(async (client) => {
      for (const table of ['material_issues', 'material_issue_lines']) {
        expect((await client.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n).toBe(0);
      }
      // The Stock Movement and the history gain their Material Issue references, empty.
      expect((await client.query('SELECT count(*)::int AS n FROM stock_movements WHERE material_issue_line_id IS NOT NULL')).rows[0].n).toBe(0);
      const rowsAfter = await Promise.all(
        ['material_requests', 'requested_items', 'requested_item_decisions', 'planned_allocations', 'stock_movements', 'material_request_history'].map((table) =>
          client.query(`SELECT * FROM ${table} ORDER BY id`).then((res) => res.rows.map(({ material_issue_line_id: _line, ...row }) => row))
        )
      );
      expect(rowsAfter).toEqual(rowsBefore);
    });
  });

  it('numbers each Material Issue from its own sequence, and keeps ผู้รับวัสดุ and the note optional, never blank (P1, P11)', async () => {
    await withClient(async (client) => {
      const first = await issue(client, { recipient_name: 'นางสาวสมใจ', note: 'รับแทนผู้ขอ' });
      const second = await issue(client);
      ids.issue = first.id;
      ids.secondIssue = second.id;
      expect(first).toMatchObject({ material_request_id: ids.request, issue_date: expect.any(Date), recipient_name: 'นางสาวสมใจ', note: 'รับแทนผู้ขอ', recorded_by: ids.user });
      expect(first.recorded_at).toBeInstanceOf(Date);
      expect(Number(second.issue_number)).toBe(Number(first.issue_number) + 1);
      // The Material Request's own Request Number is not shared.
      expect((await client.query(`SELECT last_value::text FROM material_issue_numbers`)).rows[0].last_value).toBe(String(second.issue_number));
      await expect(issue(client, { issue_number: first.issue_number })).rejects.toThrow(/material_issues_issue_number_key/);
      await expect(issue(client, { recipient_name: '  ' })).rejects.toThrow(/material_issues_recipient_name_check/);
      await expect(issue(client, { recipient_name: 'ก'.repeat(201) })).rejects.toThrow(/value too long/);
      await expect(issue(client, { note: ' ' })).rejects.toThrow(/material_issues_note_check/);
      await expect(issue(client, { note: 'ก'.repeat(2001) })).rejects.toThrow(/value too long/);
      await expect(issue(client, { issue_date: null })).rejects.toThrow(/issue_date/);
      await expect(issue(client, { material_request_id: crypto.randomUUID() })).rejects.toThrow(/material_issues_material_request_id_fkey/);
    });
  });

  it('keeps an Issue Line per Requested Item and Stock Material of its Material Issue, of that Material Request and its own Decision, every quantity above 0 (P2, ADR 0005)', async () => {
    await withClient(async (client) => {
      const columns = await client.query(
        `SELECT column_name, data_type, numeric_precision, numeric_scale, is_nullable FROM information_schema.columns WHERE table_name = 'material_issue_lines' ORDER BY column_name`
      );
      const numeric = { data_type: 'numeric', numeric_precision: 18, numeric_scale: 4, is_nullable: 'NO' };
      const uuid = { data_type: 'uuid', numeric_precision: null, numeric_scale: null, is_nullable: 'NO' };
      expect(columns.rows).toEqual([
        { column_name: 'base_quantity', ...numeric },
        { column_name: 'base_unit_id', ...uuid },
        { column_name: 'conversion_factor', ...numeric },
        { column_name: 'decision_id', ...uuid },
        { column_name: 'id', ...uuid },
        { column_name: 'material_issue_id', ...uuid },
        { column_name: 'material_request_id', ...uuid },
        { column_name: 'position', data_type: 'smallint', numeric_precision: 16, numeric_scale: 0, is_nullable: 'NO' },
        { column_name: 'quantity', ...numeric },
        { column_name: 'request_unit_conversion_factor', ...numeric },
        { column_name: 'request_unit_quantity', ...numeric },
        { column_name: 'requested_item_id', ...uuid },
        { column_name: 'stock_material_id', ...uuid },
        { column_name: 'unit_id', ...uuid },
      ]);

      const otherStock = (await insert(client, 'stock_materials', { name: 'กระดาษ A4 (คลัง)', created_by: ids.user })).id;
      const first = await line(client);
      ids.line = first.id;
      expect(first).toMatchObject({ quantity: '1.0000', base_quantity: '500.0000', request_unit_quantity: '1.0000', request_unit_conversion_factor: '500.0000' });
      // The pair once per Material Issue; another Material Issue may name it again (MRQ-18). A position once.
      await expect(line(client, { position: 1 })).rejects.toThrow(/material_issue_lines_pair_once/);
      await line(client, { material_issue_id: ids.secondIssue });
      await expect(line(client, { stock_material_id: otherStock })).rejects.toThrow(/material_issue_lines_material_issue_id_position_key/);
      // The Requested Item of the Material Issue's Material Request, and the Decision of that Requested Item.
      await expect(line(client, { position: 1, requested_item_id: ids.otherItem, decision_id: ids.otherDecision })).rejects.toThrow(
        /material_issue_lines_requested_item_id_material_request_id_fkey/
      );
      await expect(line(client, { position: 1, material_request_id: ids.otherRequest, requested_item_id: ids.otherItem, decision_id: ids.otherDecision })).rejects.toThrow(
        /material_issue_lines_material_issue_id_material_request_id_fkey/
      );
      await expect(line(client, { position: 1, stock_material_id: otherStock, decision_id: ids.otherDecision })).rejects.toThrow(
        /material_issue_lines_decision_id_requested_item_id_fkey/
      );
      for (const column of ['quantity', 'conversion_factor', 'base_quantity', 'request_unit_quantity', 'request_unit_conversion_factor']) {
        await expect(line(client, { position: 1, stock_material_id: otherStock, [column]: '0' })).rejects.toThrow(new RegExp(`material_issue_lines_${column}_check`));
      }
      await expect(line(client, { position: 200, stock_material_id: otherStock })).rejects.toThrow(/material_issue_lines_position_check/);
      await expect(line(client, { position: 1, stock_material_id: crypto.randomUUID() })).rejects.toThrow(/material_issue_lines_stock_material_id_fkey/);
      await expect(line(client, { position: 1, stock_material_id: otherStock, unit_id: crypto.randomUUID() })).rejects.toThrow(/material_issue_lines_unit_id_fkey/);
      await expect(line(client, { position: 1, stock_material_id: otherStock, base_unit_id: crypto.randomUUID() })).rejects.toThrow(/material_issue_lines_base_unit_id_fkey/);
    });
  });

  it('takes an Issue Line as the one source of a จ่ายวัสดุ Stock Movement, which takes stock out, once per line (P3, MSL-04)', async () => {
    await withClient(async (client) => {
      // A MATERIAL_ISSUE that adds stock, names no Issue Line, or names another source too.
      await expect(movement(client, { base_quantity: '500' })).rejects.toThrow(/stock_movements_sign_check/);
      await expect(movement(client, { base_quantity: '0' })).rejects.toThrow(/stock_movements_sign_check/);
      await expect(movement(client, { material_issue_line_id: null, opening_balance_line_id: ids.openingLine })).rejects.toThrow(/stock_movements_kind_source_line/);
      await expect(movement(client, { opening_balance_line_id: ids.openingLine })).rejects.toThrow(/stock_movements_one_source_line/);
      // Another kind naming the Issue Line.
      await expect(movement(client, { kind: 'OPENING_BALANCE', base_quantity: '500' })).rejects.toThrow(/stock_movements_kind_source_line/);
      await expect(movement(client, { kind: 'ISSUE', base_quantity: '500' })).rejects.toThrow(/stock_movements_kind_check/);

      const issued = await movement(client);
      expect(issued).toMatchObject({ kind: 'MATERIAL_ISSUE', material_issue_line_id: ids.line, base_quantity: '-500.0000', original_quantity: '1.0000' });
      await expect(movement(client)).rejects.toThrow(/stock_movements_material_issue_line_id_key/);
      // The other kinds keep their signs: a Reversal takes stock back, an Opening Balance adds it.
      await expect(
        insert(client, 'stock_movements', {
          stock_material_id: ids.copier,
          kind: 'REVERSAL',
          reverses_stock_movement_id: issued.id,
          material_issue_line_id: ids.line,
          effective_date: '2026-12-01',
          original_quantity: '1',
          original_unit_id: ids.ream,
          base_unit_id: ids.sheet,
          conversion_factor: '500',
          base_quantity: '500',
          recorded_by: ids.user,
        })
      ).rejects.toThrow(/stock_movements_sign_check/);
      await expect(
        insert(client, 'stock_movements', {
          stock_material_id: ids.copier,
          kind: 'OPENING_BALANCE',
          opening_balance_line_id: ids.openingLine,
          effective_date: '2026-09-30',
          original_quantity: '1',
          original_unit_id: ids.sheet,
          base_unit_id: ids.sheet,
          conversion_factor: '1',
          base_quantity: '-1',
          recorded_by: ids.user,
        })
      ).rejects.toThrow(/stock_movements_sign_check/);
      await expect(client.query('UPDATE stock_movements SET base_quantity = -1 WHERE id = $1', [issued.id])).rejects.toThrow('Stock Movements are append-only: UPDATE refused');
    });
  });

  it('records the history kind MATERIAL_ISSUED naming its Material Issue of the same Material Request and the Requested Items it handed out for, with no note (P10)', async () => {
    await withClient(async (client) => {
      const history = (fields: Record<string, unknown>) =>
        insert(client, 'material_request_history', { material_request_id: ids.request, version: 3, kind: 'MATERIAL_ISSUED', requested_item_ids: [ids.item], material_issue_id: ids.issue, recorded_by: ids.user, ...fields });
      await expect(history({ material_issue_id: null })).rejects.toThrow(/material_request_history_material_issue_check/);
      await expect(history({ note: 'จ่ายแล้ว' })).rejects.toThrow(/material_request_history_material_issue_check/);
      await expect(history({ requested_item_ids: null })).rejects.toThrow(/material_request_history_lists_requested_items/);
      await expect(history({ kind: 'DECISION_REVISED' })).rejects.toThrow(/material_request_history_material_issue_check/);
      await expect(history({ material_request_id: ids.otherRequest })).rejects.toThrow(/material_request_history_material_issue_fkey/);
      await expect(history({ kind: 'MATERIAL_RECEIVED', material_issue_id: null })).rejects.toThrow(/material_request_history_kind_check/);
      expect(await history({})).toMatchObject({ kind: 'MATERIAL_ISSUED', material_issue_id: ids.issue, requested_item_ids: [ids.item], note: null });
    });
  });

  it('refuses any UPDATE or DELETE of a Material Issue or an Issue Line (Q10, MRQ-20)', async () => {
    await withClient(async (client) => {
      await expect(client.query(`UPDATE material_issues SET note = 'แก้' WHERE id = $1`, [ids.issue])).rejects.toThrow(/Material Issues are append-only: UPDATE refused/);
      await expect(client.query('DELETE FROM material_issues WHERE id = $1', [ids.secondIssue])).rejects.toThrow(/Material Issues are append-only: DELETE refused/);
      await expect(client.query('UPDATE material_issue_lines SET quantity = 2 WHERE id = $1', [ids.line])).rejects.toThrow(/Issue Lines are append-only: UPDATE refused/);
      await expect(client.query('DELETE FROM material_issue_lines WHERE material_issue_id = $1', [ids.secondIssue])).rejects.toThrow(/Issue Lines are append-only: DELETE refused/);
      expect((await client.query('SELECT count(*)::int AS n FROM material_issue_lines')).rows[0].n).toBe(2);
    });
  });

  it('refuses a rollback while a Material Issue exists, and rolls back to the 0036 schema once none does', async () => {
    const down = () => runMigrator({ command: 'down', databaseUrl, migrationFolder });

    const refused = await down();
    expect(String(refused.error)).toMatch(/Refusing destructive rollback: Material Issues exist/);
    await withClient(async (client) => {
      expect((await client.query('SELECT count(*)::int AS n FROM material_issues')).rows[0].n).toBe(2);
    });

    // Only the test removes them, past their append-only triggers: the Stock Movement, the Issue Lines and the Material
    // Issues, after the history line that names one.
    await withClient(async (client) => {
      await client.query('DELETE FROM material_request_history WHERE material_issue_id IS NOT NULL');
      for (const [table, trigger, condition] of [
        ['stock_movements', 'stock_movements_append_only', 'material_issue_line_id IS NOT NULL'],
        ['material_issue_lines', 'material_issue_lines_append_only', 'true'],
        ['material_issues', 'material_issues_append_only', 'true'],
      ]) {
        await client.query(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`);
        await client.query(`DELETE FROM ${table} WHERE ${condition}`);
        await client.query(`ALTER TABLE ${table} ENABLE TRIGGER ${trigger}`);
      }
    });
    const rollback = await down();
    expect(rollback.error).toBeUndefined();
    expect(rollback.results?.[0]).toMatchObject({ migrationName: '0037_material_issues', direction: 'Down', status: 'Success' });
    await withClient(async (client) => {
      expect(JSON.stringify(await schemaOf(client))).toBe(ids.schemaBefore);
    });

    const reapply = await runMigrator({ command: 'up', databaseUrl, migrationFolder });
    expect(reapply.error).toBeUndefined();
    expect(reapply.results?.[0]?.migrationName).toBe('0037_material_issues');
  });
});
