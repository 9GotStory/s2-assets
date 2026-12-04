import { test, expect } from '@playwright/test';
import { actorSwitch } from './support/actors.ts';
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
import { RequestableMaterialService } from '../../../api/src/services/requestable-material.service.ts';
import { MaterialRequestService } from '../../../api/src/services/material-request.service.ts';
import { MaterialRequestDecisionService } from '../../../api/src/services/material-request-decision.service.ts';
import { OpeningBalanceService } from '../../../api/src/services/opening-balance.service.ts';
import { StockMaterialService } from '../../../api/src/services/stock-material.service.ts';
import { repositoryProxyConfig } from '../../vite.config.ts';

const { Pool } = pg;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const webRoot = path.resolve(__dirname, '../..');
const migrationFolder = path.resolve(__dirname, '../../../../packages/db/src/migrations');

// Feature 012 (#304, Seam B). F012-T1 (#305 R16): Journey J1 starts: a Supply Officer issues part of a Requested Item
// from a planned Stock Material, sees "จ่ายบางส่วน", the fallen คงเหลือ and "จ่ายวัสดุ" in the movements; a second
// Material Issue above Current Stock is refused with คงเหลือ and the shortfall on its line, and once corrected it brings
// the Requested Item to "จ่ายเสร็จแล้ว". Journey J2 starts: the Requester sees the state, จ่ายแล้ว and ค้างจ่าย, and no
// stock figure.
test.describe.serial('Material Issue journeys: Real SPA -> Composed API -> PostgreSQL (Seam B)', () => {
  let container: StartedPostgreSqlContainer;
  let pool: pg.Pool;
  let fastifyApp: FastifyInstance;
  let viteServer: ViteDevServer;
  let targetBaseUrl: string;
  let sessionService: SessionService;

  let officerUserId: string;
  let requesterUserId: string;
  // The Requester's Material Request of 4 รีม of กระดาษ A4, counted in fractions, ให้จ่าย in full: 3 รีม from กระดาษ A4 (คลัง), which holds 3,
  // and 1 รีม from กระดาษ A4 (สำรอง), which holds 2.
  let requestId: string;
  let requestNumber: string;
  let storeId: string;
  // A Material Request of 3 แฟ้ม of แฟ้มเอกสาร, ให้จ่าย 1 from each of แฟ้มเอกสาร (คลัง), the Inactive แฟ้มเอกสาร (เก่า) and
  // แฟ้มเอกสาร (เลิก), whose compatibility then ended.
  let folderRequestId: string;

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
      cookieSecret: 'test-secret-at-least-32-chars-long-material-issue-e2e',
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
    officerUserId = await createUser('officer_issue', 'SUPPLY_OFFICER');
    requesterUserId = await createUser('requester_issue', 'REQUESTER');

    const retry = () => ({ retryToken: crypto.randomUUID() });
    const ream = await new CatalogListService({ db: pool }).add(officerUserId, 'unit', { name: 'รีม' }, retry());
    const requestables = new RequestableMaterialService({ db: pool });
    const stockMaterials = new StockMaterialService({ db: pool });
    const { stock_material_id: store } = await stockMaterials.create(officerUserId, { name: 'กระดาษ A4 (คลัง)', base_unit: { unit_id: ream.id, whole_number_only: false } }, retry());
    const { stock_material_id: spare } = await stockMaterials.create(officerUserId, { name: 'กระดาษ A4 (สำรอง)', base_unit: { unit_id: ream.id, whole_number_only: false } }, retry());
    storeId = store;
    // Counted in fractions of a รีม, so that a Material Issue may hand over half of one.
    const { requestable_material_id: paper } = await requestables.create(officerUserId, { name: 'กระดาษ A4', request_unit_id: ream.id, whole_number_only: false }, retry());
    await requestables.addCompatibleStockMaterial(officerUserId, paper, { stock_material_id: store, expected_version: 1 }, retry());
    await requestables.addCompatibleStockMaterial(officerUserId, paper, { stock_material_id: spare, expected_version: 2 }, retry());

    const openingBalances = new OpeningBalanceService({ db: pool });
    const { opening_balance_id: openingBalanceId } = await openingBalances.create(
      officerUserId,
      {
        as_of_date: '2026-09-30',
        source: 'สมุดคุมวัสดุ',
        lines: [
          { stock_material_id: store, unit_id: ream.id, quantity: '3' },
          { stock_material_id: spare, unit_id: ream.id, quantity: '2' },
        ],
      },
      retry()
    );
    await openingBalances.confirm(officerUserId, openingBalanceId, { expected_version: 1 }, retry());

    // F012-T1.3: แฟ้มเอกสาร, counted in แฟ้ม, from three Stock Materials.
    const file = await new CatalogListService({ db: pool }).add(officerUserId, 'unit', { name: 'แฟ้ม' }, retry());
    const folderStock = async (name: string) => (await stockMaterials.create(officerUserId, { name, base_unit: { unit_id: file.id } }, retry())).stock_material_id;
    const folderStore = await folderStock('แฟ้มเอกสาร (คลัง)');
    const folderOld = await folderStock('แฟ้มเอกสาร (เก่า)');
    const folderEnded = await folderStock('แฟ้มเอกสาร (เลิก)');
    const { requestable_material_id: folder } = await requestables.create(officerUserId, { name: 'แฟ้มเอกสาร', request_unit_id: file.id }, retry());
    for (const [index, stockMaterial] of [folderStore, folderOld, folderEnded].entries()) {
      await requestables.addCompatibleStockMaterial(officerUserId, folder, { stock_material_id: stockMaterial, expected_version: index + 1 }, retry());
    }
    const { opening_balance_id: folderBalanceId } = await openingBalances.create(
      officerUserId,
      {
        as_of_date: '2026-09-30',
        source: 'สมุดคุมวัสดุ',
        lines: [
          { stock_material_id: folderStore, unit_id: file.id, quantity: '5' },
          { stock_material_id: folderOld, unit_id: file.id, quantity: '2' },
          { stock_material_id: folderEnded, unit_id: file.id, quantity: '2' },
        ],
      },
      retry()
    );
    await openingBalances.confirm(officerUserId, folderBalanceId, { expected_version: 1 }, retry());
    await stockMaterials.inactivate(officerUserId, folderOld, { expected_version: 1 }, retry());

    ({ material_request_id: requestId, request_number: requestNumber } = await new MaterialRequestService({ db: pool }).create(
      requesterUserId,
      { requested_items: [{ requestable_material_id: paper, requested_quantity: '4' }] },
      retry()
    ));
    const itemId = (await pool.query('SELECT id FROM requested_items WHERE material_request_id = $1', [requestId])).rows[0].id;
    await new MaterialRequestDecisionService({ db: pool }).decide(
      officerUserId,
      requestId,
      itemId,
      {
        expected_version: 1,
        outcome: 'ALLOWED',
        planned_allocations: [
          { stock_material_id: store, quantity: '3' },
          { stock_material_id: spare, quantity: '1' },
        ],
      },
      { mayCancelAs: null, mayDecide: true, mayViewPlan: true, mayIssue: true },
      retry()
    );
    ({ material_request_id: folderRequestId } = await new MaterialRequestService({ db: pool }).create(
      requesterUserId,
      { requested_items: [{ requestable_material_id: folder, requested_quantity: '3' }] },
      retry()
    ));
    const folderItemId = (await pool.query('SELECT id FROM requested_items WHERE material_request_id = $1', [folderRequestId])).rows[0].id;
    await new MaterialRequestDecisionService({ db: pool }).decide(
      officerUserId,
      folderRequestId,
      folderItemId,
      {
        expected_version: 1,
        outcome: 'ALLOWED',
        planned_allocations: [
          { stock_material_id: folderStore, quantity: '1' },
          { stock_material_id: folderOld, quantity: '1' },
          { stock_material_id: folderEnded, quantity: '1' },
        ],
      },
      { mayCancelAs: null, mayDecide: true, mayViewPlan: true, mayIssue: true },
      retry()
    );
    await requestables.endCompatibleStockMaterial(officerUserId, folder, folderEnded, { expected_version: 4 }, retry());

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
  // The Thai calendar day now, which the form fills in as วันที่จ่าย (#304 Q4).
  const bangkokToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok' }).format(new Date());

  test('Journey F012-T1.1: a Supply Officer issues part of a Requested Item from a planned Stock Material and sees จ่ายบางส่วน, the fallen คงเหลือ and จ่ายวัสดุ in its movements; a second Material Issue above คงเหลือ is refused on its line with the shortfall, and once corrected it brings the Requested Item to จ่ายเสร็จแล้ว', async ({
    page,
    context,
  }) => {
    await loginAs(context, officerUserId);
    // Nothing is sent before "ยืนยันการจ่าย" (#304 Q3).
    const writes: string[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && request.url().includes('/material-issues')) {
        writes.push(request.url());
      }
    });

    await page.goto(`${targetBaseUrl}/material-requests/${requestId}?from=all`);
    await expect(page.getByRole('heading', { level: 1, name: `คำขอเบิก เลขที่คำขอ ${requestNumber}` })).toBeVisible();
    await expect(page.locator('#material-request-state')).toHaveText('พิจารณาแล้ว');
    await expect(page.locator('[data-testid="requested-item-issued-0"]')).toHaveText('จ่ายแล้ว 0 รีม\nค้างจ่าย 4 รีม');
    await page.locator('#material-request-issue-action').click();

    await expect(page).toHaveURL(new RegExp(`/material-requests/${requestId}/issue\\?from=all$`));
    await expect(page.getByRole('heading', { level: 1, name: `จ่ายวัสดุ เลขที่คำขอ ${requestNumber}` })).toBeVisible();
    await expect(page.locator('[data-testid="issue-item-facts-0"]')).toHaveText('จำนวนที่ขอ 4 · จำนวนที่ให้จ่าย 4 · จ่ายแล้ว 0 · ค้างจ่าย 4 รีม');
    await expect(page.locator('[data-testid="issue-row-0-0"] td')).toHaveText(['กระดาษ A4 (คลัง)', '3 รีม', 'คงเหลือ 3 รีม', 'รีม']);
    await expect(page.locator('[data-testid="issue-row-0-1"] td')).toHaveText(['กระดาษ A4 (สำรอง)', '1 รีม', 'คงเหลือ 2 รีม', 'รีม']);
    await expect(page.locator('#material-issue-date')).toHaveValue(bangkokToday());
    await expect(page.locator('#material-issue-recipient')).toHaveValue('');

    // The running total is exact: 1.5 of the 4 รีม still owed.
    await page.locator('#issue-quantity-0-0').fill('1.5');
    await expect(page.locator('[data-testid="issue-item-total-0"]')).toHaveText('รวมที่จ่ายครั้งนี้ 1.5 จากค้างจ่าย 4 รีม');
    await page.locator('#material-issue-recipient').fill('ผู้รับแทนฝ่ายธุรการ');
    await page.locator('#material-issue-review').click();

    await expect(page.locator('#material-issue-form')).toBeVisible();
    await expect(page.locator('[data-testid="issue-summary-line-0"] td')).toHaveText(['กระดาษ A4', 'กระดาษ A4 (คลัง)', '1.5 รีม']);
    await expect(page.locator('#material-issue-summary tbody tr')).toHaveCount(1);
    await expect(page.locator('#material-issue-summary-recipient')).toHaveText('ผู้รับแทนฝ่ายธุรการ');
    await expect(page.locator('#material-issue-summary-note')).toHaveText('-');
    expect(writes).toEqual([]);
    await page.locator('#material-issue-submit').click();

    // Saved, it returns to the Material Request page.
    await expect(page).toHaveURL(new RegExp(`/material-requests/${requestId}\\?from=all$`));
    await expect(page.locator('#material-request-state')).toHaveText('จ่ายบางส่วน');
    await expect(page.locator('[data-testid="requested-item-state-0"]')).toHaveText('จ่ายบางส่วน');
    await expect(page.locator('[data-testid="requested-item-issued-0"]')).toHaveText('จ่ายแล้ว 1.5 รีม\nค้างจ่าย 2.5 รีม');
    const firstIssue = page.locator('#material-request-history li', { hasText: 'เลขที่จ่าย 1' });
    await expect(firstIssue).toContainText('จ่ายวัสดุ');
    await expect(firstIssue).toContainText('รายการที่ขอ: กระดาษ A4');
    expect(writes).toHaveLength(1);

    // คงเหลือ fell, and the movement names its Material Issue with no link.
    await page.goto(`${targetBaseUrl}/stock-materials/${storeId}`);
    await expect(page.locator('[data-testid="stock-material-current-stock"]')).toContainText('1.5 รีม');
    const movement = page.locator('#stock-movement-table tbody tr', { hasText: 'เลขที่จ่าย 1' });
    await expect(movement).toContainText('จ่ายวัสดุ');
    await expect(movement).toContainText('-1.5 รีม');
    await expect(movement.locator('a')).toHaveCount(0);

    // A second Material Issue of 2.5 รีม from กระดาษ A4 (คลัง) goes beyond its คงเหลือ of 1.5 รีม.
    await page.goto(`${targetBaseUrl}/material-requests/${requestId}?from=all`);
    await page.locator('#material-request-issue-action').click();
    await expect(page.locator('[data-testid="issue-item-facts-0"]')).toHaveText('จำนวนที่ขอ 4 · จำนวนที่ให้จ่าย 4 · จ่ายแล้ว 1.5 · ค้างจ่าย 2.5 รีม');
    await expect(page.locator('[data-testid="issue-row-0-0"] td').nth(2)).toHaveText('คงเหลือ 1.5 รีม');
    await page.locator('#issue-quantity-0-0').fill('2.5');
    await page.locator('#material-issue-review').click();
    await page.locator('#material-issue-submit').click();
    await expect(page.locator('[data-testid="material-issue-refused"]')).toBeVisible();
    await expect(page.locator('[data-testid="issue-summary-problems-0"]')).toHaveText('มากกว่าคงเหลือ 1.5 รีม (ขาดอีก 1 รีม)');
    await expect(page.locator('#material-request-state')).toHaveCount(0);

    // Back on the entry, the problem stays on its row; the rest comes from กระดาษ A4 (สำรอง).
    await page.locator('#material-issue-cancel').click();
    await expect(page.locator('[data-testid="issue-row-problems-0-0"]')).toHaveText('มากกว่าคงเหลือ 1.5 รีม (ขาดอีก 1 รีม)');
    await page.locator('#issue-quantity-0-0').fill('1.5');
    await page.locator('#issue-quantity-0-1').fill('1');
    await expect(page.locator('[data-testid="issue-item-total-0"]')).toHaveText('รวมที่จ่ายครั้งนี้ 2.5 จากค้างจ่าย 2.5 รีม');
    await page.locator('#material-issue-review').click();
    await expect(page.locator('#material-issue-summary tbody tr')).toHaveCount(2);
    await expect(page.locator('[data-testid="issue-summary-line-1"] td')).toHaveText(['กระดาษ A4', 'กระดาษ A4 (สำรอง)', '1 รีม']);
    await page.locator('#material-issue-submit').click();

    await expect(page).toHaveURL(new RegExp(`/material-requests/${requestId}\\?from=all$`));
    await expect(page.locator('#material-request-state')).toHaveText('จ่ายเสร็จแล้ว');
    await expect(page.locator('[data-testid="requested-item-state-0"]')).toHaveText('จ่ายเสร็จแล้ว');
    await expect(page.locator('[data-testid="requested-item-issued-0"]')).toHaveText('จ่ายแล้ว 4 รีม\nค้างจ่าย 0 รีม');
    await expect(page.locator('#material-request-history li', { hasText: 'เลขที่จ่าย 2' })).toContainText('จ่ายวัสดุ');
    // Nothing is left to issue, so "จ่ายวัสดุ" is gone.
    await expect(page.locator('#material-request-issue-action')).toHaveCount(0);

    // "คำขอเบิก" finds it under จ่ายเสร็จแล้ว.
    await page.locator('#back-material-request-list-link').click();
    await expect(page).toHaveURL(/\/material-requests$/);
    await page.locator('#material-request-state-filter').selectOption('issue_complete');
    await expect(page).toHaveURL(/\/material-requests\?state=issue_complete$/);
    await expect(page.locator(`[data-testid="material-request-row-${requestId}"] td`).nth(3)).toHaveText('จ่ายเสร็จแล้ว');
  });

  test('Journey F012-T1.2: the Requester sees จ่ายเสร็จแล้ว with จ่ายแล้ว and ค้างจ่าย in the Request Unit, each Material Issue in the history, and no stock figure, and cannot open the issue form', async ({
    page,
    context,
  }) => {
    await switchActor(page, context, requesterUserId);
    await page.goto(`${targetBaseUrl}/my-material-requests`);
    await page.locator('#material-request-state-filter').selectOption('issue_complete');
    await expect(page).toHaveURL(/\/my-material-requests\?state=issue_complete$/);
    await page.locator(`[data-testid="material-request-row-${requestId}"]`).getByRole('link', { name: requestNumber }).click();

    await expect(page.getByRole('heading', { level: 1, name: `คำขอเบิก เลขที่คำขอ ${requestNumber}` })).toBeVisible();
    await expect(page.locator('#material-request-state')).toHaveText('จ่ายเสร็จแล้ว');
    await expect(page.locator('[data-testid="requested-item-issued-0"]')).toHaveText('จ่ายแล้ว 4 รีม\nค้างจ่าย 0 รีม');
    await expect(page.locator('#material-request-history li', { hasText: 'จ่ายวัสดุ' })).toHaveCount(2);
    // The Requester reads no Stock Material and no stock (#304 Q20).
    await expect(page.locator('main')).not.toContainText('คงเหลือ');
    await expect(page.locator('main')).not.toContainText('กระดาษ A4 (คลัง)');
    await expect(page.locator('#material-request-issue-action')).toHaveCount(0);

    // The issue form fails closed.
    await page.goto(`${targetBaseUrl}/material-requests/${requestId}/issue`);
    await expect(page.locator('#material-issue-error')).toHaveText('คุณไม่มีสิทธิ์จ่ายวัสดุ (403 Forbidden)');
    await expect(page.locator('#material-issue-entry')).toHaveCount(0);
  });

  test('Journey F012-T1.3: the issue form shows a planned Stock Material whose compatibility ended as เลิกแล้ว with no field and an Inactive one as หยุดใช้ that may be handed over, and a row left empty is not sent', async ({
    page,
    context,
  }) => {
    await switchActor(page, context, officerUserId);
    await page.goto(`${targetBaseUrl}/material-requests/${folderRequestId}/issue`);
    const rows = page.locator('[data-testid^="issue-row-0-"]');
    await expect(rows).toHaveCount(3);
    const ended = rows.filter({ hasText: 'แฟ้มเอกสาร (เลิก)' });
    await expect(ended.locator('td')).toHaveText(['แฟ้มเอกสาร (เลิก) (เลิกแล้ว)', '1 แฟ้ม', 'คงเหลือ 2 แฟ้ม', '']);
    await expect(ended.getByRole('textbox')).toHaveCount(0);
    const inactive = rows.filter({ hasText: 'แฟ้มเอกสาร (เก่า)' });
    await expect(inactive.locator('td').first()).toHaveText('แฟ้มเอกสาร (เก่า) (หยุดใช้)');

    // With every row empty there is nothing to issue, and nothing is sent.
    await page.locator('#material-issue-review').click();
    await expect(page.locator('#material-issue-entry-error')).toHaveText('กรุณากรอกจำนวนที่จ่ายอย่างน้อยหนึ่งรายการ');
    await expect(page.locator('#material-issue-form')).toHaveCount(0);

    await inactive.getByRole('textbox').fill('1');
    await page.locator('#material-issue-review').click();
    await expect(page.locator('#material-issue-summary tbody tr')).toHaveCount(1);
    await expect(page.locator('[data-testid="issue-summary-line-0"] td')).toHaveText(['แฟ้มเอกสาร', 'แฟ้มเอกสาร (เก่า) (หยุดใช้)', '1 แฟ้ม']);
    await page.locator('#material-issue-submit').click();

    await expect(page).toHaveURL(new RegExp(`/material-requests/${folderRequestId}$`));
    await expect(page.locator('#material-request-state')).toHaveText('จ่ายบางส่วน');
    await expect(page.locator('[data-testid="requested-item-issued-0"]')).toHaveText('จ่ายแล้ว 1 แฟ้ม\nค้างจ่าย 2 แฟ้ม');
  });
});
