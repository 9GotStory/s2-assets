import { test, expect } from '@playwright/test';
import { actorSwitch } from './support/actors.ts';
import { holdRead } from './support/held-read.ts';
import { createServer, type ViteDevServer } from 'vite';
import * as crypto from 'node:crypto';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PostgreSqlContainer, pg, type FastifyInstance, type StartedPostgreSqlContainer } from '../../../api/tests/journey-deps.ts';
import { runMigrator } from '../../../../packages/db/src/migrator.ts';
import { buildApp } from '../../../api/src/app.ts';
import { UserService } from '../../../api/src/services/user.service.ts';
import { SessionService } from '../../../api/src/services/session.service.ts';
import { CatalogListService } from '../../../api/src/services/catalog-list.service.ts';
import { StockMaterialService } from '../../../api/src/services/stock-material.service.ts';
import { MaterialReceiptService } from '../../../api/src/services/material-receipt.service.ts';
import { StockAdjustmentService } from '../../../api/src/services/stock-adjustment.service.ts';
import { repositoryProxyConfig } from '../../vite.config.ts';

const { Pool } = pg;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const webRoot = path.resolve(__dirname, '../..');
const migrationFolder = path.resolve(__dirname, '../../../../packages/db/src/migrations');

// Feature 013 (#332, Seam B). F013-T9 (#342, start decision 7975462297, SQ3): Journey F013-T9.2, the Negative Running
// Balance warning (คงเหลือติดลบย้อนหลัง) on a form with no summary step, the void of a Material Receipt, and on the Stock
// Adjustment form for a ลด dated in the past; the Read-only User then sees the marks and the list filter. J3 ends with
// the warning on a Material Issue and the marks cleared by an Issue Date correction, in material-return.spec.ts
// (F013-T9.1).
test.describe.serial('Negative Running Balance journeys: Real SPA -> Composed API -> PostgreSQL (Seam B)', () => {
  let container: StartedPostgreSqlContainer;
  let pool: pg.Pool;
  let fastifyApp: FastifyInstance;
  let viteServer: ViteDevServer;
  let targetBaseUrl: string;
  let sessionService: SessionService;

  let officerUserId: string;
  let readonlyUserId: string;
  // กระดาษโน้ต (คลัง): 10 รีม received five days ago in the Material Receipt `receiptId`, 4 taken off three days ago and
  // 10 more received yesterday, 16 รีม today. That first Material Receipt alone holds three days ago above nothing.
  let notesId: string;
  let receiptId: string;
  // กระดาษกาว (คลัง): 3 รีม received five days ago, with every date at or above nothing.
  let glueId: string;

  const bangkokToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok' }).format(new Date());
  const daysAgo = (days: number) => new Date(Date.parse(`${bangkokToday()}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
  const thai = (date: string) => new Intl.DateTimeFormat('th-TH', { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(`${date}T00:00:00Z`));

  test.beforeAll(async () => {
    test.setTimeout(120_000);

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
    const databaseUrl = container.getConnectionUri();
    await runMigrator({ command: 'latest', databaseUrl, migrationFolder });

    pool = new Pool({ connectionString: databaseUrl });
    sessionService = new SessionService({ db: pool });

    fastifyApp = await buildApp({
      db: pool,
      cookieSecret: 'test-secret-at-least-32-chars-long-negative-balance-e2e',
      logger: false,
    });
    const fastifyAddr = await fastifyApp.listen({ port: 0, host: '127.0.0.1' });
    const match = fastifyAddr.match(/:(\d+)$/);
    const fastifyPort = match ? parseInt(match[1], 10) : 3000;

    const passwordHash = await UserService.hashPassword('Password123!');
    const createUser = async (username: string, role: string): Promise<string> => {
      const res = await pool.query('INSERT INTO users (username, password_hash, is_active) VALUES ($1, $2, true) RETURNING id', [username, passwordHash]);
      await pool.query('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)', [res.rows[0].id, role]);
      return res.rows[0].id;
    };
    officerUserId = await createUser('officer_balance', 'SUPPLY_OFFICER');
    readonlyUserId = await createUser('readonly_balance', 'READ_ONLY');

    const retry = () => ({ retryToken: crypto.randomUUID() });
    const ream = await new CatalogListService({ db: pool }).add(officerUserId, 'unit', { name: 'รีม' }, retry());
    const stockMaterials = new StockMaterialService({ db: pool });
    const created = async (name: string) => (await stockMaterials.create(officerUserId, { name, base_unit: { unit_id: ream.id, whole_number_only: false } }, retry())).stock_material_id;
    notesId = await created('กระดาษโน้ต (คลัง)');
    glueId = await created('กระดาษกาว (คลัง)');
    const receipts = new MaterialReceiptService({ db: pool });
    const received = async (stockMaterialId: string, quantity: string, days: number) => {
      const { material_receipt_id: id } = await receipts.create(
        officerUserId,
        { received_date: daysAgo(days), lines: [{ stock_material_id: stockMaterialId, unit_id: ream.id, quantity }] },
        retry()
      );
      await receipts.confirm(officerUserId, id, { expected_version: 1 }, retry());
      return id;
    };
    receiptId = await received(notesId, '10', 5);
    await new StockAdjustmentService({ db: pool }).record(
      officerUserId,
      { adjustment_date: daysAgo(3), reason: 'นับของจริงได้น้อยกว่าบัญชี', lines: [{ stock_material_id: notesId, direction: 'DECREASE', quantity: '4', unit_id: ream.id }] },
      retry()
    );
    await received(notesId, '10', 1);
    await received(glueId, '3', 5);

    const testProxy: Record<string, any> = {};
    for (const [route, opts] of Object.entries(repositoryProxyConfig)) {
      testProxy[route] = { ...opts, target: `http://127.0.0.1:${fastifyPort}` };
    }
    viteServer = await createServer({
      root: webRoot,
      configFile: path.resolve(webRoot, 'vite.config.ts'),
      server: { port: 0, strictPort: false, proxy: testProxy },
    });
    await viteServer.listen();
    const address = viteServer.httpServer?.address();
    targetBaseUrl = typeof address === 'object' && address ? `http://localhost:${address.port}` : 'http://localhost:5173';
    (fastifyApp as any).publicAppOrigin = targetBaseUrl;
  });

  test.afterAll(async () => {
    if (viteServer) await viteServer.close();
    if (fastifyApp) await fastifyApp.close();
    if (pool) await pool.end();
    if (container) await container.stop();
  });

  const { loginAs, switchActor } = actorSwitch(() => sessionService, () => targetBaseUrl);

  test('Journey F013-T9.2: a Supply Officer voiding a Material Receipt is warned of คงเหลือติดลบย้อนหลัง on the form itself, its reason locked, and confirms again; a ลด dated before that is warned about on the Stock Adjustment summary with its own date; the Read-only User sees the notice with the first date, the mark on each such date\'s last row and on the list, and the filter', async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    // What each form sends.
    const sent: { path: string; body: Record<string, unknown> }[] = [];
    page.on('request', (req) => {
      const { pathname } = new URL(req.url());
      if (req.method() === 'POST' && (pathname === `/material-receipts/${receiptId}/void` || pathname === '/stock-adjustments')) {
        sent.push({ path: pathname, body: req.postDataJSON() });
      }
    });
    const warning = page.locator('[data-testid="negative-running-balance-warning"]');
    const currentStock = page.locator('[data-testid="stock-material-current-stock"]');
    const notice = page.locator('[data-testid="stock-material-negative-running-balance"]');
    const rowMarks = page.locator('[data-testid^="stock-movement-negative-balance-"]');
    const movements = page.locator('#stock-movement-table tbody tr');

    // Every date of กระดาษโน้ต (คลัง) is at or above nothing: no notice and no mark.
    await loginAs(context, officerUserId);
    await page.goto(`${targetBaseUrl}/stock-materials/${notesId}`);
    await expect(currentStock).toContainText('16 รีม');
    await expect(movements).toHaveCount(3);
    await expect(notice).toHaveCount(0);
    await expect(rowMarks).toHaveCount(0);
    // So the list's filter, opened by its address, finds none, and says so as a search does.
    await page.goto(`${targetBaseUrl}/stock-materials?negative_running_balance=true`);
    await expect(page.locator('#stock-material-negative-running-balance-filter')).toBeChecked();
    await expect(page.locator('#stock-material-list-empty')).toHaveText('ไม่พบวัสดุที่ค้นหา');

    // The void of the first Material Receipt leaves คงเหลือ at 6 รีม today, but three days ago below nothing: the form,
    // which has no summary step, shows the warning with that date and locks its reason; nothing is saved.
    await page.goto(`${targetBaseUrl}/material-receipts/${receiptId}`);
    await page.locator('#material-receipt-void-action').click();
    await page.locator('#material-receipt-void-reason').fill('ไม่ได้รับจริง');
    await expect(warning).toHaveCount(0);
    await page.locator('#material-receipt-void-submit').click();
    await expect(warning.locator('> div').first()).toHaveText('การบันทึกนี้จะทำให้คงเหลือติดลบย้อนหลัง');
    await expect(warning.locator('li')).toHaveText([`กระดาษโน้ต (คลัง) ตั้งแต่วันที่ ${thai(daysAgo(3))}`]);
    // Under the void form's own save button (#342 R6).
    await expect(page.locator(':has(> #material-receipt-void-submit) ~ [data-testid="negative-running-balance-warning"]')).toHaveCount(1);
    await expect(page.locator('#material-receipt-void-reason')).toBeDisabled();
    await expect(page.locator('#material-receipt-void-submit')).toBeDisabled();
    await expect(page.locator('[data-testid="material-receipt-void-shortfalls"]')).toHaveCount(0);
    expect((await pool.query('SELECT count(*)::int AS n FROM stock_movements WHERE stock_material_id = $1', [notesId])).rows[0].n).toBe(3);

    // "ยืนยันอีกครั้ง" sends the same request under the same retry token with the acknowledgement (#342 R5).
    await page.locator('#negative-running-balance-confirm').click();
    await expect(page.locator('[data-testid="material-receipt-state"]')).toHaveText('ยกเลิกแล้ว');
    expect(sent.map(({ path: sentTo }) => sentTo)).toEqual([`/material-receipts/${receiptId}/void`, `/material-receipts/${receiptId}/void`]);
    expect(sent[0].body.acknowledge_negative_running_balance).toBeUndefined();
    expect(sent[1].body).toEqual({ ...sent[0].body, acknowledge_negative_running_balance: true });

    // A ลด of 1 รีม dated four days ago, a date that still ended at nothing: the summary's save is answered with the
    // warning naming that date. "กลับไปแก้ไข" drops it with nothing saved; sent again it is warned about again, and
    // "ยืนยันอีกครั้ง" saves Stock Adjustment 2, the warning gone while that request is under way.
    await page.goto(`${targetBaseUrl}/stock-materials/${notesId}`);
    await expect(currentStock).toContainText('6 รีม');
    await page.locator('#stock-material-adjust').click();
    await expect(page).toHaveURL(new RegExp(`/stock-adjustments/new\\?stock_material_id=${notesId}$`));
    await page.locator('#adjustment-line-direction-0').selectOption('DECREASE');
    await page.locator('#adjustment-line-quantity-0').fill('1');
    await page.locator('#stock-adjustment-date').fill(daysAgo(4));
    await page.locator('#stock-adjustment-reason').fill('ตรวจนับย้อนหลัง');
    await page.locator('#stock-adjustment-review').click();
    await page.locator('#stock-adjustment-submit').click();
    await expect(warning.locator('li')).toHaveText([`กระดาษโน้ต (คลัง) ตั้งแต่วันที่ ${thai(daysAgo(4))}`]);
    await expect(page.locator('#stock-adjustment-submit')).toBeDisabled();
    await page.locator('#negative-running-balance-back').click();
    await expect(warning).toHaveCount(0);
    await expect(page.locator('#stock-adjustment-submit')).toBeEnabled();
    expect((await pool.query('SELECT count(*)::int AS n FROM stock_adjustments')).rows[0].n).toBe(1);
    await page.locator('#stock-adjustment-submit').click();
    await expect(warning.locator('li')).toHaveText([`กระดาษโน้ต (คลัง) ตั้งแต่วันที่ ${thai(daysAgo(4))}`]);
    const confirmed = await holdRead(page, /\/stock-adjustments$/);
    await page.locator('#negative-running-balance-confirm').click();
    await expect(page.locator('#stock-adjustment-submit')).toBeDisabled();
    await expect(warning).toHaveCount(0);
    await confirmed.release();
    await expect(page.getByRole('heading', { level: 1, name: 'ปรับยอดวัสดุ เลขที่ปรับยอด 2' })).toBeVisible();
    expect(sent).toHaveLength(5);
    expect(sent[2].body.acknowledge_negative_running_balance).toBeUndefined();
    expect(sent[3].body.acknowledge_negative_running_balance).toBeUndefined();
    expect(sent[4].body).toEqual({ ...sent[3].body, acknowledge_negative_running_balance: true });

    // The Read-only User: the notice with the first date and what to check, and the mark on the last row of each date
    // that ends below nothing, four days ago at -1 รีม and three days ago at -5 รีม; yesterday's ends at 5 รีม.
    await switchActor(page, context, readonlyUserId);
    await page.goto(`${targetBaseUrl}/stock-materials/${notesId}`);
    await expect(currentStock).toContainText('5 รีม');
    await expect(notice.locator('div')).toHaveText([
      `คงเหลือติดลบย้อนหลัง ตั้งแต่วันที่ ${thai(daysAgo(4))}`,
      'ตรวจรายการเคลื่อนไหวว่ารายการใดลงวันที่หรือจำนวนผิด หรือยังไม่ได้บันทึกรายการใด',
    ]);
    await expect(movements.locator('td:nth-child(6)')).toHaveText(['10 รีม', '0 รีม', '-1 รีมคงเหลือติดลบย้อนหลัง', '-5 รีมคงเหลือติดลบย้อนหลัง', '5 รีม']);
    await expect(page.locator('#stock-material-adjust')).toHaveCount(0);

    // The list marks its row and not กระดาษกาว (คลัง)'s; the filter keeps the marked row alone.
    await page.goto(`${targetBaseUrl}/stock-materials`);
    await expect(page.locator(`[data-testid="stock-material-negative-running-balance-${notesId}"]`)).toHaveText('คงเหลือติดลบย้อนหลัง');
    await expect(page.locator(`[data-testid="stock-material-row-${glueId}"]`)).toBeVisible();
    await expect(page.locator(`[data-testid="stock-material-negative-running-balance-${glueId}"]`)).toHaveCount(0);
    // A click, not check(): the URL renders in a transition, so the box reads unchecked right after the click.
    await page.locator('#stock-material-negative-running-balance-filter').click();
    await expect(page).toHaveURL(/\?negative_running_balance=true$/);
    await expect(page.locator('#stock-material-negative-running-balance-filter')).toBeChecked();
    await expect(page.locator('#stock-material-list-table tbody tr')).toHaveCount(1);
    await expect(page.locator(`[data-testid="stock-material-row-${notesId}"]`)).toBeVisible();
    // Another filter keeps it.
    await page.locator('#stock-material-status-filter').selectOption('all');
    await expect(page).toHaveURL(/\?status=all&negative_running_balance=true$/);
    await expect(page.locator('#stock-material-list-table tbody tr')).toHaveCount(1);
  });
});
