import * as path from 'node:path';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import pg from 'pg';
import { runMigrator } from '../../../../packages/db/src/migrator.ts';
import { reverseStockMovement } from '../../src/services/stock-movements.ts';

const { Client } = pg;
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const migrationFolder = path.resolve(__dirname, '../../../../packages/db/src/migrations');

// F013-T1 (#333, #332): 0038_material_returns_adjustments against a populated 0037 database (Seam C): Feature 013's one
// migration (P1, Q26). Existing Material Issues get version 1 and a RECORDED entry from their own facts; the Material
// Return, Replacement and Stock Adjustment tables and their Stock Movement kinds; the sign check of P2, under which a
// Reversal of a MATERIAL_ISSUE is positive; the narrowed Material Issue triggers; the Material Request history kinds of
// P9; and a down migration that refuses while Feature 013 has recorded anything.
describe('Material Return Migration Integration (Seam C - F013-T1)', () => {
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

  const insert = async (client: pg.Client, table: string, values: Record<string, unknown>) => {
    const columns = Object.keys(values);
    const res = await client.query(
      `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
      Object.values(values)
    );
    return res.rows[0];
  };

  // A Material Return of the Material Request, on 2026-12-03.
  const materialReturn = (client: pg.Client, fields: Record<string, unknown> = {}) =>
    insert(client, 'material_returns', { material_request_id: ids.request, return_date: '2026-12-03', recorded_by: ids.user, ...fields });

  // A Usable Return Line of 100 แผ่น of the Issue Line, 0.2 รีม in the Request Unit.
  const returnLine = (client: pg.Client, fields: Record<string, unknown> = {}) =>
    insert(client, 'material_return_lines', {
      material_return_id: ids.return,
      material_request_id: ids.request,
      position: 0,
      material_issue_line_id: ids.line,
      stock_material_id: ids.copier,
      is_usable: true,
      quantity: '100',
      unit_id: ids.sheet,
      base_unit_id: ids.sheet,
      conversion_factor: '1',
      base_quantity: '100',
      request_unit_quantity: '0.2',
      request_unit_conversion_factor: '500',
      ...fields,
    });

  // A Stock Movement of the copier paper in แผ่น, on 2026-12-03.
  const movement = (client: pg.Client, fields: Record<string, unknown>) =>
    insert(client, 'stock_movements', {
      stock_material_id: ids.copier,
      effective_date: '2026-12-03',
      original_quantity: '100',
      original_unit_id: ids.sheet,
      base_unit_id: ids.sheet,
      conversion_factor: '1',
      recorded_by: ids.user,
      ...fields,
    });

  const countOf = async (client: pg.Client, table: string) => (await client.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;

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

  it('gives an existing Material Issue version 1 and a RECORDED entry from its own facts, and each Issue Line its Stock Movement, leaving every other row as it was', async () => {
    for (let step = 1; step <= 37; step++) {
      expect((await runMigrator({ command: 'up', databaseUrl, migrationFolder })).error).toBeUndefined();
    }

    // A Material Request ให้จ่าย before 0038, one รีม of copier paper (500 แผ่น) issued from an Opening Balance of 5000 แผ่น.
    const rowsBefore = await withClient(async (client) => {
      ids.schemaBefore = JSON.stringify(await schemaOf(client));
      ids.user = (await client.query(`INSERT INTO users (username, password_hash) VALUES ('t1_return_user', 'hash') RETURNING id`)).rows[0].id;
      ids.recorder = (await client.query(`INSERT INTO users (username, password_hash) VALUES ('t1_return_recorder', 'hash') RETURNING id`)).rows[0].id;
      ids.ream = (await client.query(`INSERT INTO units (name, created_by, updated_by) VALUES ('รีม', $1, $1) RETURNING id`, [ids.user])).rows[0].id;
      ids.sheet = (await client.query(`INSERT INTO units (name, created_by, updated_by) VALUES ('แผ่น', $1, $1) RETURNING id`, [ids.user])).rows[0].id;
      ids.copier = (await insert(client, 'stock_materials', { name: 'กระดาษถ่ายเอกสาร A4', created_by: ids.user })).id;
      ids.toner = (await insert(client, 'stock_materials', { name: 'ผงหมึก', created_by: ids.user })).id;
      const paper = (await insert(client, 'requestable_materials', { name: 'กระดาษ A4', request_unit_id: ids.ream, created_by: ids.user })).id;
      ids.request = (await insert(client, 'material_requests', { requested_by: ids.user, version: 3 })).id;
      ids.item = (await insert(client, 'requested_items', { material_request_id: ids.request, position: 0, requestable_material_id: paper, requested_quantity: '5', request_unit_id: ids.ream })).id;
      const decision = (await insert(client, 'requested_item_decisions', { requested_item_id: ids.item, number: 1, decided_by: ids.user })).id;
      ids.otherRequest = (await insert(client, 'material_requests', { requested_by: ids.user })).id;
      const opening = (
        await client.query(
          `INSERT INTO opening_balances (as_of_date, source, created_by, opening_balance_number, confirmed_by, confirmed_at)
           VALUES ('2026-09-30', 'สมุด', $1, nextval('opening_balance_numbers'), $1, now()) RETURNING id`,
          [ids.user]
        )
      ).rows[0].id;
      const openingLine = (await insert(client, 'opening_balance_lines', { opening_balance_id: opening, position: 0, stock_material_id: ids.copier, unit_id: ids.sheet, quantity: '5000' })).id;
      await movement(client, { kind: 'OPENING_BALANCE', opening_balance_line_id: openingLine, effective_date: '2026-09-30', original_quantity: '5000', base_quantity: '5000' });
      const issue = await insert(client, 'material_issues', {
        material_request_id: ids.request,
        issue_date: '2026-12-01',
        recipient_name: 'สมชาย',
        note: 'จ่ายครั้งแรก',
        recorded_by: ids.recorder,
        recorded_at: '2026-12-01T03:04:05.000Z',
      });
      ids.issue = issue.id;
      ids.issueNumber = issue.issue_number;
      ids.line = (
        await insert(client, 'material_issue_lines', {
          material_issue_id: ids.issue,
          material_request_id: ids.request,
          position: 0,
          requested_item_id: ids.item,
          stock_material_id: ids.copier,
          decision_id: decision,
          quantity: '1.0000',
          unit_id: ids.ream,
          base_unit_id: ids.sheet,
          conversion_factor: '500.0000',
          base_quantity: '500',
          request_unit_quantity: '1',
          request_unit_conversion_factor: '500',
        })
      ).id;
      ids.issueMovement = (
        await movement(client, {
          kind: 'MATERIAL_ISSUE',
          material_issue_line_id: ids.line,
          effective_date: '2026-12-01',
          original_quantity: '1',
          original_unit_id: ids.ream,
          conversion_factor: '500',
          base_quantity: '-500',
        })
      ).id;
      await insert(client, 'material_request_history', {
        material_request_id: ids.request,
        version: 3,
        kind: 'MATERIAL_ISSUED',
        requested_item_ids: [ids.item],
        recorded_by: ids.recorder,
        material_issue_id: ids.issue,
      });
      return Promise.all(
        ['material_requests', 'requested_items', 'stock_movements', 'material_request_history', 'material_issues', 'material_issue_lines'].map((table) =>
          client.query(`SELECT * FROM ${table} ORDER BY id`).then((res) => res.rows)
        )
      );
    });

    const upgrade = await runMigrator({ command: 'up', databaseUrl, migrationFolder });
    expect(upgrade.error).toBeUndefined();
    expect(upgrade.results?.[0]?.migrationName).toBe('0038_material_returns_adjustments');

    await withClient(async (client) => {
      for (const table of ['material_returns', 'material_return_lines', 'material_return_history', 'replacements', 'replacement_lines', 'replacement_history', 'stock_adjustments', 'stock_adjustment_lines', 'stock_adjustment_history']) {
        expect(await countOf(client, table)).toBe(0);
      }
      const issue = (await client.query('SELECT version, is_voided FROM material_issues WHERE id = $1', [ids.issue])).rows[0];
      expect(issue).toEqual({ version: 1, is_voided: false });
      const line = (await client.query('SELECT is_voided, stock_movement_id FROM material_issue_lines WHERE id = $1', [ids.line])).rows[0];
      expect(line).toEqual({ is_voided: false, stock_movement_id: ids.issueMovement });
      const history = await client.query('SELECT material_issue_id, version, kind, facts, reason, recorded_by, recorded_at FROM material_issue_history');
      expect(history.rows).toEqual([
        {
          material_issue_id: ids.issue,
          version: 1,
          kind: 'RECORDED',
          facts: {
            issue_number: String(ids.issueNumber),
            issue_date: '2026-12-01',
            recipient_name: 'สมชาย',
            note: 'จ่ายครั้งแรก',
            lines: [
              {
                line_id: ids.line,
                position: 0,
                requested_item_id: ids.item,
                stock_material: { id: ids.copier, name: 'กระดาษถ่ายเอกสาร A4' },
                quantity: '1',
                unit: { id: ids.ream, name: 'รีม' },
                base_unit: { id: ids.sheet, name: 'แผ่น' },
                conversion_factor: '500',
                base_quantity: '500',
                request_unit_quantity: '1',
                request_unit_conversion_factor: '500',
              },
            ],
          },
          reason: null,
          recorded_by: ids.recorder,
          recorded_at: new Date('2026-12-01T03:04:05.000Z'),
        },
      ]);
      // Every row as it was, but for the columns 0038 adds.
      const added: Record<string, string[]> = {
        material_requests: [],
        requested_items: [],
        stock_movements: ['material_return_line_id', 'replacement_line_id', 'stock_adjustment_line_id'],
        material_request_history: ['material_return_id', 'replacement_id'],
        material_issues: ['version', 'is_voided'],
        material_issue_lines: ['is_voided', 'stock_movement_id'],
      };
      const rowsAfter = await Promise.all(
        Object.entries(added).map(([table, columns]) =>
          client.query(`SELECT * FROM ${table} ORDER BY id`).then((res) => res.rows.map((row) => Object.fromEntries(Object.entries(row).filter(([column]) => !columns.includes(column)))))
        )
      );
      expect(rowsAfter).toEqual(rowsBefore);
    });
  });

  it('numbers each Material Return from its own sequence, with ที่มา exactly when it has no Material Request (Q1, Q3)', async () => {
    await withClient(async (client) => {
      const first = await materialReturn(client, { returned_by_name: 'สมหญิง', note: 'คืนครบ' });
      ids.return = first.id;
      const second = await materialReturn(client, { material_request_id: null, source_note: 'ทะเบียนเดิม' });
      ids.legacyReturn = second.id;
      expect(Number(second.return_number)).toBe(Number(first.return_number) + 1);
      expect(first).toMatchObject({ version: 1, is_voided: false, source_note: null });
      await expect(materialReturn(client, { source_note: 'ทะเบียนเดิม' })).rejects.toThrow(/material_returns_source_check/);
      await expect(materialReturn(client, { material_request_id: null })).rejects.toThrow(/material_returns_source_check/);
      await expect(materialReturn(client, { returned_by_name: ' ' })).rejects.toThrow(/check/);
    });
  });

  it('keeps a Return Line on an Issue Line of its own Material Request and Stock Material, once Usable and once Unusable, counted in the Request Unit exactly when it names one (Q2, Q4, P1)', async () => {
    await withClient(async (client) => {
      ids.returnLine = (await returnLine(client)).id;
      ids.unusableLine = (await returnLine(client, { position: 1, is_usable: false })).id;
      await expect(returnLine(client, { position: 2 })).rejects.toThrow(/material_return_lines_pair_once/);
      const sameRequest = await materialReturn(client);
      await expect(returnLine(client, { material_return_id: sameRequest.id, stock_material_id: ids.toner })).rejects.toThrow(/material_return_lines_issue_line_fkey/);
      await client.query(`DELETE FROM material_returns WHERE id = $1`, [sameRequest.id]);
      const otherReturn = await materialReturn(client, { material_request_id: ids.otherRequest });
      await expect(returnLine(client, { material_return_id: otherReturn.id, material_request_id: ids.otherRequest })).rejects.toThrow(/material_return_lines_issue_line_fkey/);
      await expect(returnLine(client, { position: 2, is_usable: false, request_unit_quantity: null })).rejects.toThrow(/material_return_lines_issue_line_check/);
      // Without a Material Request: no Issue Line and no Request Unit figures.
      const legacy = await returnLine(client, {
        material_return_id: ids.legacyReturn,
        material_request_id: null,
        material_issue_line_id: null,
        request_unit_quantity: null,
        request_unit_conversion_factor: null,
      });
      expect(legacy).toMatchObject({ is_voided: false, stock_movement_id: null });
      // F013-T3 (#335 SQ4): a Stock Material once Usable and once Unusable per Material Return without a Material
      // Request; another Stock Material, or another Material Return, takes the same pair.
      const withoutIssueLine = { material_return_id: ids.legacyReturn, material_request_id: null, material_issue_line_id: null, request_unit_quantity: null, request_unit_conversion_factor: null };
      const unusable = await returnLine(client, { ...withoutIssueLine, position: 1, is_usable: false });
      const toner = await returnLine(client, { ...withoutIssueLine, position: 2, stock_material_id: ids.toner });
      await expect(returnLine(client, { ...withoutIssueLine, position: 3 })).rejects.toThrow(/material_return_lines_stock_material_pair_once/);
      await expect(returnLine(client, { ...withoutIssueLine, position: 3, is_usable: false })).rejects.toThrow(/material_return_lines_stock_material_pair_once/);
      const otherLegacy = await materialReturn(client, { material_request_id: null, source_note: 'ทะเบียนเดิม' });
      const elsewhere = await returnLine(client, { ...withoutIssueLine, material_return_id: otherLegacy.id });
      await client.query(`DELETE FROM material_return_lines WHERE id = ANY($1::uuid[])`, [[legacy.id, unusable.id, toner.id, elsewhere.id]]);
      await client.query(`DELETE FROM material_returns WHERE id = $1`, [otherLegacy.id]);
      await client.query(`DELETE FROM material_returns WHERE id = $1`, [otherReturn.id]);
    });
  });

  it('takes a Usable Return Line as the source of a MATERIAL_RETURN Stock Movement that adds stock, and refuses one that takes stock out or names no Return Line (P2)', async () => {
    await withClient(async (client) => {
      const added = await movement(client, { kind: 'MATERIAL_RETURN', material_return_line_id: ids.returnLine, base_quantity: '100' });
      ids.returnMovement = added.id;
      await client.query('UPDATE material_return_lines SET stock_movement_id = $2 WHERE id = $1', [ids.returnLine, added.id]);
      await expect(movement(client, { kind: 'MATERIAL_RETURN', material_return_line_id: ids.unusableLine, base_quantity: '-100' })).rejects.toThrow(/stock_movements_sign_check/);
      await expect(movement(client, { kind: 'MATERIAL_RETURN', material_issue_line_id: ids.line, base_quantity: '100' })).rejects.toThrow(/stock_movements_kind_source_line/);
      await expect(movement(client, { kind: 'MATERIAL_RETURN', material_return_line_id: ids.unusableLine, material_issue_line_id: ids.line, base_quantity: '100' })).rejects.toThrow(
        /stock_movements_one_source_line/
      );
      // An Unusable line holds no Stock Movement.
      await expect(client.query('UPDATE material_return_lines SET stock_movement_id = $2 WHERE id = $1', [ids.unusableLine, added.id])).rejects.toThrow(
        /material_return_lines_in_effect_check|material_return_lines_stock_movement_fkey/
      );
    });
  });

  it('accepts a positive Reversal of a MATERIAL_ISSUE naming its Issue Line, and refuses a Reversal of the same sign, of another source line or of a Reversal (P2)', async () => {
    await withClient(async (client) => {
      const reverse = (fields: Record<string, unknown>) => movement(client, { kind: 'REVERSAL', reverses_stock_movement_id: ids.issueMovement, material_issue_line_id: ids.line, ...fields });
      await expect(reverse({ base_quantity: '-500' })).rejects.toThrow(/A Reversal takes back a Stock Movement that is not a Reversal, with the opposite sign and the same source line/);
      await expect(reverse({ material_issue_line_id: null, material_return_line_id: ids.returnLine, base_quantity: '500' })).rejects.toThrow(/A Reversal takes back/);
      await expect(reverse({ stock_material_id: ids.toner, base_quantity: '500' })).rejects.toThrow(/A Reversal takes back/);
      // The reversal helper copies the source line: of a MATERIAL_ISSUE, its Issue Line (#333).
      const reversalOf = async (id: string) =>
        (await client.query('SELECT * FROM stock_movements WHERE id = $1', [await reverseStockMovement(client as unknown as pg.PoolClient, id, ids.user)])).rows[0];
      const reversal = await reversalOf(ids.issueMovement);
      expect(reversal).toMatchObject({ kind: 'REVERSAL', material_issue_line_id: ids.line, material_return_line_id: null, base_quantity: '500.0000' });
      await expect(movement(client, { kind: 'REVERSAL', reverses_stock_movement_id: reversal.id, material_issue_line_id: ids.line, base_quantity: '-500' })).rejects.toThrow(/A Reversal takes back/);
      // A Reversal of a MATERIAL_RETURN takes stock out.
      await expect(movement(client, { kind: 'REVERSAL', reverses_stock_movement_id: ids.returnMovement, material_return_line_id: ids.returnLine, base_quantity: '100' })).rejects.toThrow(/A Reversal takes back/);
      ids.issueReversal = reversal.id;
      // Of a MATERIAL_RETURN, its Return Line.
      const returnReversal = await reversalOf(ids.returnMovement);
      expect(returnReversal).toMatchObject({ kind: 'REVERSAL', material_return_line_id: ids.returnLine, material_issue_line_id: null, base_quantity: '-100.0000' });
      ids.returnReversal = returnReversal.id;
    });
  });

  it('holds a REPLACEMENT negative and a STOCK_ADJUSTMENT not zero, each naming its own line (P2)', async () => {
    await withClient(async (client) => {
      const replacement = await insert(client, 'replacements', {
        material_return_id: ids.return,
        material_request_id: ids.request,
        replacement_date: '2026-12-04',
        reason: 'ชำรุด',
        recorded_by: ids.user,
      });
      ids.replacement = replacement.id;
      await expect(insert(client, 'replacements', { material_return_id: ids.legacyReturn, material_request_id: ids.request, replacement_date: '2026-12-04', reason: 'ชำรุด', recorded_by: ids.user })).rejects.toThrow(
        /replacements_material_return_fkey/
      );
      const replacementLine = await insert(client, 'replacement_lines', {
        replacement_id: replacement.id,
        material_return_id: ids.return,
        position: 0,
        material_return_line_id: ids.unusableLine,
        stock_material_id: ids.copier,
        quantity: '100',
        unit_id: ids.sheet,
        base_unit_id: ids.sheet,
        conversion_factor: '1',
        base_quantity: '100',
        request_unit_quantity: '0.2',
        request_unit_conversion_factor: '500',
      });
      await expect(movement(client, { kind: 'REPLACEMENT', replacement_line_id: replacementLine.id, base_quantity: '100' })).rejects.toThrow(/stock_movements_sign_check/);
      const replaced = await movement(client, { kind: 'REPLACEMENT', replacement_line_id: replacementLine.id, base_quantity: '-100' });

      const adjustment = await insert(client, 'stock_adjustments', { adjustment_date: '2026-12-04', reason: 'นับได้ขาด', recorded_by: ids.user });
      ids.adjustment = adjustment.id;
      const adjustmentLine = (direction: string, baseQuantity: string, position: number, stockMaterial = ids.copier) =>
        insert(client, 'stock_adjustment_lines', {
          stock_adjustment_id: adjustment.id,
          position,
          stock_material_id: stockMaterial,
          direction,
          quantity: '10',
          unit_id: ids.sheet,
          base_unit_id: ids.sheet,
          conversion_factor: '1',
          base_quantity: baseQuantity,
        });
      await expect(adjustmentLine('DECREASE', '10', 0)).rejects.toThrow(/check/);
      const decrease = await adjustmentLine('DECREASE', '-10', 0);
      await expect(adjustmentLine('INCREASE', '10', 1)).rejects.toThrow(/stock_adjustment_lines_stock_material_once/);
      await expect(movement(client, { kind: 'STOCK_ADJUSTMENT', stock_adjustment_line_id: decrease.id, base_quantity: '0' })).rejects.toThrow(/stock_movements_sign_check/);
      await expect(movement(client, { kind: 'STOCK_ADJUSTMENT', replacement_line_id: replacementLine.id, base_quantity: '-10' })).rejects.toThrow(/stock_movements_kind_source_line/);
      const adjusted = await movement(client, { kind: 'STOCK_ADJUSTMENT', stock_adjustment_line_id: decrease.id, base_quantity: '-10' });

      // The reversal helper copies a REPLACEMENT's Replacement Line and a STOCK_ADJUSTMENT's Adjustment Line (#333).
      const reversalOf = async (id: string) =>
        (await client.query('SELECT * FROM stock_movements WHERE id = $1', [await reverseStockMovement(client as unknown as pg.PoolClient, id, ids.user)])).rows[0];
      expect(await reversalOf(replaced.id)).toMatchObject({ kind: 'REVERSAL', replacement_line_id: replacementLine.id, stock_adjustment_line_id: null, base_quantity: '100.0000' });
      expect(await reversalOf(adjusted.id)).toMatchObject({ kind: 'REVERSAL', stock_adjustment_line_id: decrease.id, replacement_line_id: null, base_quantity: '10.0000' });
    });
  });

  it('lets through only what an Issue Correction changes of a Material Issue and an Issue Line, and refuses every DELETE (Q13)', async () => {
    await withClient(async (client) => {
      await client.query(`UPDATE material_issues SET note = 'แก้', recipient_name = NULL, issue_date = '2026-12-02', version = 2, is_voided = true WHERE id = $1`, [ids.issue]);
      await expect(client.query('UPDATE material_issues SET material_request_id = $2 WHERE id = $1', [ids.issue, ids.otherRequest])).rejects.toThrow(/Material Issues are append-only: UPDATE refused/);
      await expect(client.query('UPDATE material_issues SET recorded_by = $2 WHERE id = $1', [ids.issue, ids.user])).rejects.toThrow(/Material Issues are append-only: UPDATE refused/);
      await expect(client.query('DELETE FROM material_issues WHERE id = $1', [ids.issue])).rejects.toThrow(/Material Issues are append-only: DELETE refused/);
      await client.query(`UPDATE material_issue_lines SET quantity = 2, base_quantity = 1000, request_unit_quantity = 2, is_voided = true, stock_movement_id = NULL WHERE id = $1`, [ids.line]);
      await expect(client.query('UPDATE material_issue_lines SET position = 3 WHERE id = $1', [ids.line])).rejects.toThrow(/Issue Lines are append-only: UPDATE refused/);
      await expect(client.query('DELETE FROM material_issue_lines WHERE id = $1', [ids.line])).rejects.toThrow(/Issue Lines are append-only: DELETE refused/);
      // A Return Line holds its Issue Line's Stock Material (Q14).
      await expect(client.query('UPDATE material_issue_lines SET stock_material_id = $2 WHERE id = $1', [ids.line, ids.toner])).rejects.toThrow(/material_return_lines_issue_line_fkey/);
    });
  });

  it('records the Material Request history kinds of P9, each naming its record of the same Material Request and no note', async () => {
    await withClient(async (client) => {
      const entry = (kind: string, fields: Record<string, unknown>) =>
        insert(client, 'material_request_history', { material_request_id: ids.request, version: 10 + Math.floor(Math.random() * 1e6), kind, requested_item_ids: [ids.item], recorded_by: ids.user, ...fields });
      await entry('MATERIAL_RETURNED', { material_return_id: ids.return });
      await entry('MATERIAL_RETURN_VOIDED', { material_return_id: ids.return });
      await entry('MATERIAL_ISSUE_CORRECTED', { material_issue_id: ids.issue });
      await entry('MATERIAL_ISSUE_VOIDED', { material_issue_id: ids.issue });
      await entry('REPLACEMENT_ISSUED', { replacement_id: ids.replacement });
      await entry('REPLACEMENT_VOIDED', { replacement_id: ids.replacement });
      await expect(entry('MATERIAL_RETURNED', {})).rejects.toThrow(/material_request_history_record_check/);
      await expect(entry('MATERIAL_RETURNED', { material_issue_id: ids.issue })).rejects.toThrow(/material_request_history_record_check/);
      await expect(entry('MATERIAL_RETURNED', { material_return_id: ids.return, note: 'x' })).rejects.toThrow(/material_request_history_record_check/);
      await expect(entry('REPLACEMENT_ISSUED', { material_return_id: ids.return })).rejects.toThrow(/material_request_history_record_check/);
      await expect(entry('DECISION_REVISED', { material_return_id: ids.return })).rejects.toThrow(/material_request_history_record_check/);
      await expect(entry('MATERIAL_RETURNED', { material_request_id: ids.otherRequest, material_return_id: ids.return })).rejects.toThrow(/material_request_history_material_return_fkey/);
      await client.query(`DELETE FROM material_request_history WHERE kind IN ('MATERIAL_RETURNED', 'MATERIAL_RETURN_VOIDED', 'MATERIAL_ISSUE_CORRECTED', 'MATERIAL_ISSUE_VOIDED', 'REPLACEMENT_ISSUED', 'REPLACEMENT_VOIDED')`);
    });
  });

  it('refuses a rollback while each kind of Feature 013 record exists, and rolls back to the 0037 schema once none does', async () => {
    const down = () => runMigrator({ command: 'down', databaseUrl, migrationFolder });
    const refusesWhile = async (what: string) => {
      const refused = await down();
      expect(String(refused.error), what).toMatch(/Refusing destructive rollback: Material Returns, Replacements, Stock Adjustments, Material Issue corrections or voids, or their retry receipts exist/);
    };
    const withoutTrigger = async (client: pg.Client, table: string, trigger: string, statement: string, params: unknown[] = []) => {
      await client.query(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`);
      await client.query(statement, params);
      await client.query(`ALTER TABLE ${table} ENABLE TRIGGER ${trigger}`);
    };

    // The rows the earlier cases left are taken away one kind at a time, so that each kind alone refuses. A Replacement
    // exists only with its Material Return, so the Material Return's refusal covers it.
    await refusesWhile('everything');
    await withClient(async (client) => {
      // Their Reversals first: a Reversal holds its movement by a RESTRICT reference.
      await withoutTrigger(client, 'stock_movements', 'stock_movements_append_only', `DELETE FROM stock_movements WHERE kind = 'REVERSAL' AND (replacement_line_id IS NOT NULL OR stock_adjustment_line_id IS NOT NULL)`);
      await withoutTrigger(client, 'stock_movements', 'stock_movements_append_only', 'DELETE FROM stock_movements WHERE kind IN ($1, $2) OR id = $3', ['REPLACEMENT', 'STOCK_ADJUSTMENT', ids.issueReversal]);
      await client.query('DELETE FROM stock_adjustment_lines');
      await client.query('DELETE FROM stock_adjustments');
      await client.query('DELETE FROM replacement_lines');
      await client.query('DELETE FROM replacements');
      // The Issue Line and Material Issue back as recorded, before the earlier case voided and corrected them.
      await client.query(`UPDATE material_issue_lines SET quantity = 1, base_quantity = 500, request_unit_quantity = 1, is_voided = false, stock_movement_id = $2 WHERE id = $1`, [
        ids.line,
        ids.issueMovement,
      ]);
      await client.query(`UPDATE material_issues SET version = 1, is_voided = false WHERE id = $1`, [ids.issue]);
    });
    await refusesWhile('a Material Return');
    await withClient(async (client) => {
      await client.query('UPDATE material_return_lines SET stock_movement_id = NULL');
      await withoutTrigger(client, 'stock_movements', 'stock_movements_append_only', 'DELETE FROM stock_movements WHERE material_return_line_id IS NOT NULL');
      await client.query('DELETE FROM material_return_lines');
      await client.query('DELETE FROM material_returns');
      await insert(client, 'stock_adjustments', { adjustment_date: '2026-12-04', reason: 'นับได้ขาด', recorded_by: ids.user });
    });
    await refusesWhile('a Stock Adjustment');
    await withClient(async (client) => {
      await client.query('DELETE FROM stock_adjustments');
      await client.query(`UPDATE material_issues SET version = 2, is_voided = true WHERE id = $1`, [ids.issue]);
    });
    await refusesWhile('a Material Issue voided at version 2');
    await withClient(async (client) => {
      await client.query(`UPDATE material_issues SET is_voided = false WHERE id = $1`, [ids.issue]);
    });
    await refusesWhile('a Material Issue at version 2');
    await withClient(async (client) => {
      await client.query(`UPDATE material_issues SET version = 1 WHERE id = $1`, [ids.issue]);
      await insert(client, 'material_issue_history', { material_issue_id: ids.issue, version: 2, kind: 'CORRECTED', facts: '{}', reason: 'ผิด', recorded_by: ids.user });
    });
    await refusesWhile('a CORRECTED entry');
    await withClient(async (client) => {
      await client.query(`DELETE FROM material_issue_history WHERE kind <> 'RECORDED'`);
      await client.query(`UPDATE material_issue_lines SET is_voided = true, stock_movement_id = NULL WHERE id = $1`, [ids.line]);
    });
    await refusesWhile('a voided Issue Line');
    await withClient(async (client) => {
      await client.query(`UPDATE material_issue_lines SET is_voided = false, stock_movement_id = $2 WHERE id = $1`, [ids.line, ids.issueMovement]);
    });
    for (const operation of ['material-return:record', 'replacement:record', 'stock-adjustment:record', 'material-issue:correct', 'material-issue:void']) {
      await withClient((client) =>
        client.query(
          `INSERT INTO registration_retry_tokens (token, actor_id, operation, payload_fingerprint, response_status, response_body) VALUES ('t1-return', $1, $2, 'fingerprint', 201, '{}')`,
          [ids.user, operation]
        )
      );
      await refusesWhile(operation);
      await withClient((client) => client.query(`DELETE FROM registration_retry_tokens WHERE token = 't1-return'`));
    }

    const rollback = await down();
    expect(rollback.error).toBeUndefined();
    expect(rollback.results?.[0]).toMatchObject({ migrationName: '0038_material_returns_adjustments', direction: 'Down', status: 'Success' });
    await withClient(async (client) => {
      // The Material Issue as it was before 0038, and the 0037 schema around it.
      expect((await client.query('SELECT count(*)::int AS n FROM material_issues WHERE id = $1', [ids.issue])).rows[0].n).toBe(1);
      const restored = JSON.parse(JSON.stringify(await schemaOf(client)));
      const before = JSON.parse(ids.schemaBefore);
      expect(restored).toEqual(before);
      // 0037's triggers again refuse every change.
      await expect(client.query(`UPDATE material_issues SET note = 'แก้อีก' WHERE id = $1`, [ids.issue])).rejects.toThrow(/Material Issues are append-only: UPDATE refused/);
    });

    const reapply = await runMigrator({ command: 'up', databaseUrl, migrationFolder });
    expect(reapply.error).toBeUndefined();
    expect(reapply.results?.[0]?.migrationName).toBe('0038_material_returns_adjustments');
  });
});
