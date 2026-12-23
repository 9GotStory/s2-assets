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
import { MaterialIssueService } from '../../../api/src/services/material-issue.service.ts';
import { MaterialReceiptService } from '../../../api/src/services/material-receipt.service.ts';
import { signOutAfterRead } from './support/sign-out.ts';
import { holdRead } from './support/held-read.ts';
import { delaySessionCheck, endSessionDelay } from './support/session-check.ts';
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
// stock figure. F012-T2 (#306 R13): J1 goes on through "จ่ายวัสดุ", a Material Issue's page and the links to it; J2 goes
// on with what the Requester reads of a Material Issue; Journey J3 starts with the Administrator and the Read-only User;
// T2.4 walks the list's and the page's own states. F012-T3 (#307 R16, start decision 7471938187): J1 ends: its first
// Material Issue also hands over the unplanned กระดาษ A4 (แผ่น) in แผ่น, marked "จ่ายต่างจากแผน" for the office (SQ1);
// Journey F012-T3.1 walks the Unit choice and the unplanned rows of the issue form (SQ2).
// F012-T7 (#311, start decision 7486850975 SQ4): Journey J3 gains its step (T7.1): after a Material Issue, a Supply
// Officer voids the Material Receipt whose stock was handed out and is refused with คงเหลือ and the shortfall; Journey
// F012-T7.2 sees the same refusal on the Receipt Correction form, an Opening Balance's void and its correction form.
// F012-T8 (#312, start decision 7503732674 SQ3): Journey J3 gains its step (T8.1), before T7's: after a Material Issue,
// a Supply Officer moves the As-of Date of the Opening Balance of that Stock Material onto the Issue Date and is refused
// with a link to the Issue Number, which opens the Material Issue page; with the date as it was, the quantity is
// corrected (F013-T10, #341 start decision 8001415070 SQ2).
test.describe.serial('Material Issue journeys: Real SPA -> Composed API -> PostgreSQL (Seam B)', () => {
  let container: StartedPostgreSqlContainer;
  let pool: pg.Pool;
  let fastifyApp: FastifyInstance;
  let viteServer: ViteDevServer;
  let targetBaseUrl: string;
  let sessionService: SessionService;

  let officerUserId: string;
  let requesterUserId: string;
  // F012-T2 (#306 R13): Journey J3's Administrator and its Read-only User (SQ3).
  let adminUserId: string;
  let readonlyUserId: string;
  // J2's Material Request, left จ่ายบางส่วน by T1.2 for T2.2, T4.1 and T5.
  let partlyIssuedId: string;
  let partlyIssuedNumber: string;
  // The Requester's Material Request of 4 รีม of กระดาษ A4, counted in fractions, ให้จ่าย in full: 3 รีม from กระดาษ A4 (คลัง), which holds 3,
  // and 1 รีม from กระดาษ A4 (สำรอง), which holds 2.
  let requestId: string;
  let requestNumber: string;
  let storeId: string;
  // กระดาษ A4 and กระดาษ A4 (สำรอง), for the Material Request that J2 goes on with.
  let paperId: string;
  let spareId: string;
  // F012-T3 (#307 SQ1): กระดาษ A4 (แผ่น), counted in แผ่น with รีม at 500 แผ่น, which the Decision of J1 does not plan.
  let sheetsId: string;
  // A Material Request of 4 แฟ้ม of แฟ้มเอกสาร, ให้จ่าย 1 from each of แฟ้มเอกสาร (คลัง), the Inactive แฟ้มเอกสาร (เก่า),
  // แฟ้มเอกสาร (เลิก), whose compatibility then ended, and แฟ้มเอกสาร (ใหม่), with no Stock Movement; and of 1 รีม of
  // กระดาษ A4, still Pending.
  let folderRequestId: string;
  let folderItemId: string;
  let folderStoreId: string;
  // แฟ้มเอกสาร and แฟ้มเอกสาร (ใหม่), whose compatibility ends while the issue form is open.
  let folderId: string;
  let folderNewId: string;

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
    adminUserId = await createUser('admin_issue', 'ADMINISTRATOR');
    readonlyUserId = await createUser('readonly_issue', 'READ_ONLY');

    const retry = () => ({ retryToken: crypto.randomUUID() });
    const ream = await new CatalogListService({ db: pool }).add(officerUserId, 'unit', { name: 'รีม' }, retry());
    const requestables = new RequestableMaterialService({ db: pool });
    const stockMaterials = new StockMaterialService({ db: pool });
    const { stock_material_id: store } = await stockMaterials.create(officerUserId, { name: 'กระดาษ A4 (คลัง)', base_unit: { unit_id: ream.id, whole_number_only: false } }, retry());
    const { stock_material_id: spare } = await stockMaterials.create(officerUserId, { name: 'กระดาษ A4 (สำรอง)', base_unit: { unit_id: ream.id, whole_number_only: false } }, retry());
    storeId = store;
    spareId = spare;
    // Counted in fractions of a รีม, so that a Material Issue may hand over half of one.
    const { requestable_material_id: paper } = await requestables.create(officerUserId, { name: 'กระดาษ A4', request_unit_id: ream.id, whole_number_only: false }, retry());
    await requestables.addCompatibleStockMaterial(officerUserId, paper, { stock_material_id: store, expected_version: 1 }, retry());
    await requestables.addCompatibleStockMaterial(officerUserId, paper, { stock_material_id: spare, expected_version: 2 }, retry());
    paperId = paper;
    const sheet = await new CatalogListService({ db: pool }).add(officerUserId, 'unit', { name: 'แผ่น' }, retry());
    ({ stock_material_id: sheetsId } = await stockMaterials.create(
      officerUserId,
      { name: 'กระดาษ A4 (แผ่น)', base_unit: { unit_id: sheet.id, whole_number_only: true }, alternate_units: [{ unit_id: ream.id, conversion_factor: '500', whole_number_only: false }] },
      retry()
    ));
    await requestables.addCompatibleStockMaterial(officerUserId, paper, { stock_material_id: sheetsId, expected_version: 3 }, retry());

    const openingBalances = new OpeningBalanceService({ db: pool });
    const { opening_balance_id: openingBalanceId } = await openingBalances.create(
      officerUserId,
      {
        as_of_date: '2026-09-30',
        source: 'สมุดคุมวัสดุ',
        lines: [
          { stock_material_id: store, unit_id: ream.id, quantity: '3' },
          { stock_material_id: spare, unit_id: ream.id, quantity: '2' },
          { stock_material_id: sheetsId, unit_id: sheet.id, quantity: '1000' },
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
    const folderNew = await folderStock('แฟ้มเอกสาร (ใหม่)');
    folderStoreId = folderStore;
    folderNewId = folderNew;
    const { requestable_material_id: folder } = await requestables.create(officerUserId, { name: 'แฟ้มเอกสาร', request_unit_id: file.id }, retry());
    folderId = folder;
    for (const [index, stockMaterial] of [folderStore, folderOld, folderEnded, folderNew].entries()) {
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
      {
        requested_items: [
          { requestable_material_id: folder, requested_quantity: '4' },
          { requestable_material_id: paper, requested_quantity: '1' },
        ],
      },
      retry()
    ));
    folderItemId = (await pool.query('SELECT id FROM requested_items WHERE material_request_id = $1 AND position = 0', [folderRequestId])).rows[0].id;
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
          { stock_material_id: folderNew, quantity: '1' },
        ],
      },
      { mayCancelAs: null, mayDecide: true, mayViewPlan: true, mayIssue: true },
      retry()
    );
    await requestables.endCompatibleStockMaterial(officerUserId, folder, folderEnded, { expected_version: 5 }, retry());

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

  test('Journey F012-T1.1: a Supply Officer issues part of a Requested Item from a planned Stock Material and, in แผ่น, from an unplanned one, sees the running total in รีม, the summary and the Material Issue page mark it จ่ายต่างจากแผน, จ่ายบางส่วน, the fallen คงเหลือ and จ่ายวัสดุ in its movements; a second Material Issue above คงเหลือ is refused on its line with the shortfall, and once corrected it brings the Requested Item to จ่ายเสร็จแล้ว', async ({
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

    // F012-T2 (#306 R8): before any Material Issue, "การจ่ายวัสดุ" says there is none, with no count.
    await page.goto(`${targetBaseUrl}/material-issues`);
    await expect(page.locator('#material-issue-list-empty')).toHaveText('ยังไม่มีการจ่ายวัสดุ');
    await expect(page.locator('#material-issue-list-table, #material-issue-list-count')).toHaveCount(0);

    await page.goto(`${targetBaseUrl}/material-requests/${requestId}?from=all`);
    await expect(page.getByRole('heading', { level: 1, name: `คำขอเบิก เลขที่คำขอ ${requestNumber}` })).toBeVisible();
    await expect(page.locator('#material-request-state')).toHaveText('พิจารณาแล้ว');
    await expect(page.locator('[data-testid="requested-item-issued-0"]')).toHaveText('จ่ายแล้ว 0 รีม\nค้างจ่าย 4 รีม');
    await page.locator('#material-request-issue-action').click();

    await expect(page).toHaveURL(new RegExp(`/material-requests/${requestId}/issue\\?from=all$`));
    await expect(page.getByRole('heading', { level: 1, name: `จ่ายวัสดุ เลขที่คำขอ ${requestNumber}` })).toBeVisible();
    await expect(page.locator('#material-issue-none')).toHaveCount(0);
    await expect(page.locator('[data-testid="issue-item-facts-0"]')).toHaveText('จำนวนที่ขอ 4 · จำนวนที่ให้จ่าย 4 · จ่ายแล้ว 0 · ค้างจ่าย 4 รีม');
    await expect(page.locator('[data-testid="issue-row-0-0"] td')).toHaveText(['กระดาษ A4 (คลัง)', '3 รีม', 'คงเหลือ 3 รีม', 'รีม']);
    await expect(page.locator('[data-testid="issue-row-0-1"] td')).toHaveText(['กระดาษ A4 (สำรอง)', '1 รีม', 'คงเหลือ 2 รีม', 'รีม']);
    // F012-T3 (#307 SQ1): the unplanned กระดาษ A4 (แผ่น) follows the planned rows, its Units the Request Unit first.
    await expect(page.locator('[data-testid="issue-row-0-2"] td')).toHaveText(['กระดาษ A4 (แผ่น)', '-', 'คงเหลือ 1000 แผ่น', 'รีมแผ่น']);
    await expect(page.locator('#issue-unit-0-2 option')).toHaveText(['รีม', 'แผ่น']);
    await expect(page.locator('#issue-unit-0-2 option:checked')).toHaveText('รีม');
    await expect(page.locator('#material-issue-date')).toHaveValue(bangkokToday());
    await expect(page.locator('#material-issue-recipient')).toHaveValue('');

    // The running total is exact, each row in รีม: 1 รีม and 250 แผ่น, 0.5 รีม, are 1.5 of the 4 รีม still owed.
    await page.locator('#issue-quantity-0-0').fill('1');
    await page.locator('#issue-unit-0-2').selectOption({ label: 'แผ่น' });
    await page.locator('#issue-quantity-0-2').fill('250');
    await expect(page.locator('[data-testid="issue-row-conversion-0-2"]')).toHaveText('= 0.5 รีม');
    await expect(page.locator('[data-testid="issue-item-total-0"]')).toHaveText('รวมที่จ่ายครั้งนี้ 1.5 จากค้างจ่าย 4 รีม');
    // A row in the Request Unit says nothing more.
    await expect(page.locator('[data-testid="issue-row-conversion-0-0"]')).toHaveCount(0);
    await page.locator('#material-issue-recipient').fill('ผู้รับแทนฝ่ายธุรการ');
    await page.locator('#material-issue-review').click();

    await expect(page.locator('#material-issue-form')).toBeVisible();
    await expect(page.locator('#material-issue-entry')).toHaveCount(0);
    await expect(page.locator('[data-testid="issue-summary-line-0"] td')).toHaveText(['กระดาษ A4', 'กระดาษ A4 (คลัง)', '1 รีม']);
    await expect(page.locator('[data-testid="issue-summary-line-1"] td')).toHaveText(['กระดาษ A4', 'กระดาษ A4 (แผ่น) จ่ายต่างจากแผน', '250 แผ่น (= 0.5 รีม)']);
    await expect(page.locator('[data-testid="issue-summary-off-plan-0"]')).toHaveCount(0);
    await expect(page.locator('#material-issue-summary tbody tr')).toHaveCount(2);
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
    // F012-T3 (#307 R14): the office reads the unplanned line marked, in the Unit handed over, and the planned one not.
    await expect(page.locator('[data-testid="material-request-issue-line-1-1"] td')).toHaveText(['กระดาษ A4', 'กระดาษ A4 (แผ่น) จ่ายต่างจากแผน', '250 แผ่น']);
    await expect(page.locator('[data-testid="material-request-issue-line-1-0"] td')).toHaveText(['กระดาษ A4', 'กระดาษ A4 (คลัง)', '1 รีม']);
    await expect(page.locator('[data-testid="material-request-issue-line-off-plan-1-0"]')).toHaveCount(0);
    // So does the Material Issue's page.
    await firstIssue.getByRole('link', { name: 'เลขที่จ่าย 1' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'การจ่ายวัสดุ เลขที่จ่าย 1' })).toBeVisible();
    await expect(page.locator('[data-testid="material-issue-line-off-plan-1"]')).toHaveText('จ่ายต่างจากแผน');
    await expect(page.locator('[data-testid="material-issue-line-0"] td').nth(1)).toHaveText('กระดาษ A4 (คลัง)');
    await expect(page.locator('[data-testid="material-issue-line-off-plan-0"]')).toHaveCount(0);

    // คงเหลือ fell, and the movement names its Material Issue; T2.1 opens it from there (#306 R13).
    await page.goto(`${targetBaseUrl}/stock-materials/${storeId}`);
    await expect(page.locator('[data-testid="stock-material-current-stock"]')).toContainText('2 รีม');
    const movement = page.locator('#stock-movement-table tbody tr', { hasText: 'เลขที่จ่าย 1' });
    await expect(movement).toContainText('จ่ายวัสดุ');
    await expect(movement).toContainText('-1 รีม');
    // กระดาษ A4 (แผ่น) gave 250 แผ่น of its 1000.
    await page.goto(`${targetBaseUrl}/stock-materials/${sheetsId}`);
    await expect(page.locator('[data-testid="stock-material-current-stock"]')).toContainText('750 แผ่น');
    const sheetsMovement = page.locator('#stock-movement-table tbody tr', { hasText: 'เลขที่จ่าย 1' });
    await expect(sheetsMovement).toContainText('จ่ายวัสดุ');
    await expect(sheetsMovement).toContainText('-250 แผ่น');

    // A second Material Issue of 3 รีม from กระดาษ A4 (คลัง) goes beyond its ค้างจ่าย of 2.5 รีม and its คงเหลือ of 2 รีม.
    await page.goto(`${targetBaseUrl}/material-requests/${requestId}?from=all`);
    await page.locator('#material-request-issue-action').click();
    await expect(page.locator('[data-testid="issue-item-facts-0"]')).toHaveText('จำนวนที่ขอ 4 · จำนวนที่ให้จ่าย 4 · จ่ายแล้ว 1.5 · ค้างจ่าย 2.5 รีม');
    await expect(page.locator('[data-testid="issue-row-0-0"] td').nth(2)).toHaveText('คงเหลือ 2 รีม');
    await page.locator('#issue-quantity-0-0').fill('3');
    await expect(page.locator('[data-testid="issue-item-total-0"]')).toHaveText('รวมที่จ่ายครั้งนี้ 3 จากค้างจ่าย 2.5 รีม — เกินค้างจ่าย');
    await page.locator('#material-issue-review').click();
    await page.locator('#material-issue-submit').click();
    await expect(page.locator('[data-testid="material-issue-refused"]')).toBeVisible();
    // Both problems show on the line, and none above it.
    const lineProblems = ['เกินค้างจ่าย 2.5 รีม', 'มากกว่าคงเหลือ 2 รีม (ขาดอีก 1 รีม)'];
    await expect(page.locator('[data-testid="issue-summary-problems-0"] p')).toHaveText(lineProblems);
    await expect(page.locator('[data-testid="material-issue-problems"]')).toHaveCount(0);
    await expect(page.locator('#material-request-state')).toHaveCount(0);

    // Back on the entry, the problems stay on their row and the quantity typed stays; the rest comes from กระดาษ A4
    // (สำรอง).
    await page.locator('#material-issue-cancel').click();
    await expect(page.locator('[data-testid="issue-row-problems-0-0"] p')).toHaveText(lineProblems);
    await expect(page.locator('#issue-quantity-0-0')).toHaveValue('3');
    await expect(page.locator('[data-testid="material-issue-entry-problems"]')).toHaveCount(0);
    await expect(page.locator('#material-issue-entry-error')).toHaveCount(0);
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
    // Nothing is left to issue, so "จ่ายวัสดุ" is gone, and the form lists no Requested Item.
    await expect(page.locator('#material-request-issue-action')).toHaveCount(0);
    await page.goto(`${targetBaseUrl}/material-requests/${requestId}/issue?from=all`);
    await expect(page.locator('#material-issue-none')).toHaveText('ไม่มีรายการที่ขอที่ค้างจ่าย');
    await expect(page.locator('#material-issue-entry')).toHaveCount(0);
    await page.locator('#back-material-request-link').click();
    await expect(page).toHaveURL(new RegExp(`/material-requests/${requestId}\\?from=all$`));

    // "คำขอเบิก" finds it under จ่ายเสร็จแล้ว.
    await page.locator('#back-material-request-list-link').click();
    await expect(page).toHaveURL(/\/material-requests$/);
    await page.locator('#material-request-state-filter').selectOption('issue_complete');
    await expect(page).toHaveURL(/\/material-requests\?state=issue_complete$/);
    await expect(page.locator(`[data-testid="material-request-row-${requestId}"] td`).nth(3)).toHaveText('จ่ายเสร็จแล้ว');
  });

  test('Journey F012-T1.2: the Requester sees จ่ายเสร็จแล้ว and จ่ายบางส่วน with จ่ายแล้ว and ค้างจ่าย in the Request Unit, each Material Issue in the history, and no stock figure, and cannot open the issue form while ค้างจ่าย is left', async ({
    page,
    context,
  }) => {
    // J2 goes on to T5's Cancel of what is left (#304 breakdown), so it ends on a Material Request still จ่ายบางส่วน: 1 รีม
    // of กระดาษ A4 ให้จ่าย from กระดาษ A4 (สำรอง), which holds the 1 รีม T1.1 left, half of it issued. F012-T4 (#308 SQ1.1):
    // and 3 แฟ้ม of แฟ้มเอกสาร ให้จ่าย from แฟ้มเอกสาร (คลัง), 2 of them issued, which T4.1 revises down to 2.
    ({ material_request_id: partlyIssuedId, request_number: partlyIssuedNumber } = await new MaterialRequestService({ db: pool }).create(
      requesterUserId,
      {
        requested_items: [
          { requestable_material_id: paperId, requested_quantity: '1' },
          { requestable_material_id: folderId, requested_quantity: '3' },
        ],
      },
      { retryToken: crypto.randomUUID() }
    ));
    const [partlyIssuedItemId, folderOfJ2Id] = (await pool.query('SELECT id FROM requested_items WHERE material_request_id = $1 ORDER BY position', [partlyIssuedId])).rows.map(
      ({ id }: { id: string }) => id
    );
    for (const [version, itemId, plan] of [
      [1, partlyIssuedItemId, { stock_material_id: spareId, quantity: '1' }],
      [2, folderOfJ2Id, { stock_material_id: folderStoreId, quantity: '3' }],
    ] as const) {
      await new MaterialRequestDecisionService({ db: pool }).decide(
        officerUserId,
        partlyIssuedId,
        itemId,
        { expected_version: version, outcome: 'ALLOWED', planned_allocations: [plan] },
        { mayCancelAs: null, mayDecide: true, mayViewPlan: true, mayIssue: true },
        { retryToken: crypto.randomUUID() }
      );
    }
    await new MaterialIssueService({ db: pool }).record(
      officerUserId,
      partlyIssuedId,
      {
        expected_version: 3,
        issue_date: bangkokToday(),
        lines: [
          { requested_item_id: partlyIssuedItemId, stock_material_id: spareId, quantity: '0.5' },
          { requested_item_id: folderOfJ2Id, stock_material_id: folderStoreId, quantity: '2' },
        ],
      },
      { retryToken: crypto.randomUUID() }
    );

    await switchActor(page, context, requesterUserId);
    await page.goto(`${targetBaseUrl}/my-material-requests`);
    await page.locator('#material-request-state-filter').selectOption('issue_complete');
    await expect(page).toHaveURL(/\/my-material-requests\?state=issue_complete$/);
    await page.locator(`[data-testid="material-request-row-${requestId}"]`).getByRole('link', { name: requestNumber }).click();

    await expect(page.getByRole('heading', { level: 1, name: `คำขอเบิก เลขที่คำขอ ${requestNumber}` })).toBeVisible();
    await expect(page.locator('#material-request-state')).toHaveText('จ่ายเสร็จแล้ว');
    await expect(page.locator('[data-testid="requested-item-issued-0"]')).toHaveText('จ่ายแล้ว 4 รีม\nค้างจ่าย 0 รีม');
    await expect(page.locator('#material-request-history li', { hasText: 'จ่ายวัสดุ' })).toHaveCount(2);
    // Only a Material Issue's entry names an Issue Number.
    await expect(page.locator('#material-request-history li', { hasText: 'เลขที่จ่าย' })).toHaveCount(2);
    // The Requester reads no stock (#304 Q20); T2 shows them the name of each Stock Material handed over (#304 Q21).
    await expect(page.locator('main')).not.toContainText('คงเหลือ');
    // F012-T3 (#307 R11, R16): nor "จ่ายต่างจากแผน" on the unplanned line T1.1 marks for the office.
    await expect(page.locator('[data-testid="material-request-issue-line-1-1"] td')).toHaveText(['กระดาษ A4', 'กระดาษ A4 (แผ่น)', '250 แผ่น']);
    await expect(page.locator('[data-testid^="material-request-issue-line-off-plan-"]')).toHaveCount(0);

    await page.goto(`${targetBaseUrl}/my-material-requests`);
    await page.locator('#material-request-state-filter').selectOption('partly_issued');
    await expect(page).toHaveURL(/\/my-material-requests\?state=partly_issued$/);
    await page.locator(`[data-testid="material-request-row-${partlyIssuedId}"]`).getByRole('link', { name: partlyIssuedNumber }).click();
    await expect(page.getByRole('heading', { level: 1, name: `คำขอเบิก เลขที่คำขอ ${partlyIssuedNumber}` })).toBeVisible();
    await expect(page.locator('#material-request-state')).toHaveText('จ่ายบางส่วน');
    await expect(page.locator('[data-testid="requested-item-issued-0"]')).toHaveText('จ่ายแล้ว 0.5 รีม\nค้างจ่าย 0.5 รีม');
    await expect(page.locator('#material-request-history li', { hasText: 'เลขที่จ่าย' })).toHaveCount(1);
    // ค้างจ่าย is left, where T1.1's Supply Officer is offered "จ่ายวัสดุ"; the Requester is not.
    await expect(page.locator('#material-request-issue-action')).toHaveCount(0);

    // The issue form fails closed.
    await page.goto(`${targetBaseUrl}/material-requests/${partlyIssuedId}/issue`);
    await expect(page.locator('#material-issue-error')).toHaveText('คุณไม่มีสิทธิ์จ่ายวัสดุ (403 Forbidden)');
    await expect(page.locator('#material-issue-entry')).toHaveCount(0);
  });


  // Yesterday in Thailand, before the day every Material Request here was made.
  const bangkokYesterday = () => new Date(Date.parse(`${bangkokToday()}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

  test('Journey F012-T1.3: the issue form shows a planned Stock Material whose compatibility ended as เลิกแล้ว with no field, an Inactive one as หยุดใช้ that may be handed over and one with no Stock Movement; it stops an empty or unreadable entry, shows a refused Issue Date above the lines and a refused ผู้รับวัสดุ as the save form does, and after a stale save reads the Material Request again', async ({
    page,
    context,
  }) => {
    await switchActor(page, context, officerUserId);
    await page.goto(`${targetBaseUrl}/material-requests/${folderRequestId}`);
    await expect(page.locator('#material-request-state')).toHaveText('รอพิจารณา');
    await expect(page.locator('[data-testid="requested-item-issued-0"]')).toHaveText('จ่ายแล้ว 0 แฟ้ม\nค้างจ่าย 4 แฟ้ม');
    // A Pending Requested Item has nothing to issue.
    await expect(page.locator('[data-testid="requested-item-state-1"]')).toHaveText('รอพิจารณา');
    await expect(page.locator('[data-testid="requested-item-issued-1"]')).toHaveCount(0);
    await page.locator('#material-request-issue-action').click();
    await expect(page).toHaveURL(new RegExp(`/material-requests/${folderRequestId}/issue$`));

    await expect(page.locator('section[data-testid^="issue-item-"]')).toHaveCount(1);
    const rows = page.locator('[data-testid^="issue-row-0-"]');
    await expect(rows).toHaveCount(4);
    const ended = rows.filter({ hasText: 'แฟ้มเอกสาร (เลิก)' });
    await expect(ended.locator('td')).toHaveText(['แฟ้มเอกสาร (เลิก) (เลิกแล้ว)', '1 แฟ้ม', 'คงเหลือ 2 แฟ้ม', '']);
    await expect(ended.getByRole('textbox')).toHaveCount(0);
    const inactive = rows.filter({ hasText: 'แฟ้มเอกสาร (เก่า)' });
    await expect(inactive.locator('td').first()).toHaveText('แฟ้มเอกสาร (เก่า) (หยุดใช้)');
    await expect(rows.filter({ hasText: 'แฟ้มเอกสาร (ใหม่)' }).locator('td').nth(2)).toHaveText('ยังไม่มีรายการเคลื่อนไหว');

    // With every row empty there is nothing to issue, and nothing is sent.
    await page.locator('#material-issue-review').click();
    await expect(page.locator('#material-issue-entry-error')).toHaveText('กรุณากรอกจำนวนที่จ่ายอย่างน้อยหนึ่งรายการ');
    await expect(page.locator('#material-issue-form')).toHaveCount(0);

    // What is not a decimal of at most four places has no total.
    const inactiveQuantity = inactive.getByRole('textbox');
    await inactiveQuantity.fill('abc');
    await expect(page.locator('[data-testid="issue-item-total-0"]')).toHaveText('จำนวนที่กรอกไม่ใช่ตัวเลขทศนิยมไม่เกิน 4 ตำแหน่ง');
    await inactiveQuantity.fill('1');
    await expect(page.locator('[data-testid="issue-item-total-0"]')).toHaveText('รวมที่จ่ายครั้งนี้ 1 จากค้างจ่าย 4 แฟ้ม');

    // วันที่จ่าย is asked for; one before the day the Material Request was made is refused above the lines.
    const issueDate = page.locator('#material-issue-date');
    await issueDate.fill('');
    await page.locator('#material-issue-review').click();
    await expect(page.locator('#material-issue-entry-error')).toHaveText('กรุณากรอกวันที่จ่าย');
    await issueDate.fill(bangkokYesterday());
    await page.locator('#material-issue-note').fill('ส่งพร้อมใบนำส่ง');
    await page.locator('#material-issue-review').click();
    await expect(page.locator('#material-issue-summary-recipient')).toHaveText('-');
    await expect(page.locator('#material-issue-summary-note')).toHaveText('ส่งพร้อมใบนำส่ง');
    await expect(page.locator('[data-testid="issue-summary-line-0"] td')).toHaveText(['แฟ้มเอกสาร', 'แฟ้มเอกสาร (เก่า) (หยุดใช้)', '1 แฟ้ม']);
    await page.locator('#material-issue-submit').click();
    const dateProblem = `issue_date must not be before the day the Material Request was made (${bangkokToday()}, Asia/Bangkok)`;
    await expect(page.locator('[data-testid="material-issue-problems"] li')).toHaveText([dateProblem]);
    await expect(page.locator('[data-testid="issue-summary-problems-0"]')).toHaveCount(0);
    await page.locator('#material-issue-cancel').click();
    await expect(page.locator('[data-testid="material-issue-entry-problems"] li')).toHaveText([dateProblem]);
    await issueDate.fill(bangkokToday());

    // A ผู้รับวัสดุ with a control character is refused with the server's message, as the save form shows any refusal.
    await page.locator('#material-issue-recipient').fill('ผู้รับ\tแทน');
    await page.locator('#material-issue-review').click();
    await page.locator('#material-issue-submit').click();
    await expect(page.locator('[data-testid="material-issue-form-error"]')).toHaveText('recipient_name must not contain control characters');
    await page.locator('#material-issue-cancel').click();
    await page.locator('#material-issue-recipient').fill('');
    const newRow = rows.filter({ hasText: 'แฟ้มเอกสาร (ใหม่)' });
    await newRow.getByRole('textbox').fill('1');
    await page.locator('#material-issue-review').click();
    await expect(page.locator('[data-testid^="issue-summary-line-"]')).toHaveCount(2);

    // Another Material Issue of the Material Request is saved first, and แฟ้มเอกสาร (ใหม่) stops being compatible: the
    // save is refused as stale, and the new read goes back to the entry with what it shows, keeping what was typed on a
    // row with a field. The row now (เลิกแล้ว) has none, and what was typed on it is not sent (#305 R15).
    const { rows: [{ version }] } = await pool.query('SELECT version FROM material_requests WHERE id = $1', [folderRequestId]);
    await new MaterialIssueService({ db: pool }).record(
      officerUserId,
      folderRequestId,
      { expected_version: version, issue_date: bangkokToday(), lines: [{ requested_item_id: folderItemId, stock_material_id: folderStoreId, quantity: '1' }] },
      { retryToken: crypto.randomUUID() }
    );
    await new RequestableMaterialService({ db: pool }).endCompatibleStockMaterial(officerUserId, folderId, folderNewId, { expected_version: 6 }, { retryToken: crypto.randomUUID() });
    await page.locator('#material-issue-submit').click();
    await expect(page.locator('[data-testid="material-issue-form-error"]')).toContainText('คำขอเบิกนี้เปลี่ยนไปหลังจากเปิดฟอร์ม');
    await page.locator('#material-issue-reload').click();
    await expect(page.locator('[data-testid="issue-item-facts-0"]')).toHaveText('จำนวนที่ขอ 4 · จำนวนที่ให้จ่าย 4 · จ่ายแล้ว 1 · ค้างจ่าย 3 แฟ้ม');
    await expect(inactiveQuantity).toHaveValue('1');
    await expect(newRow.locator('td').first()).toHaveText('แฟ้มเอกสาร (ใหม่) (เลิกแล้ว)');
    await expect(newRow.getByRole('textbox')).toHaveCount(0);
    await page.locator('#material-issue-review').click();
    await expect(page.locator('[data-testid^="issue-summary-line-"] td')).toHaveText(['แฟ้มเอกสาร', 'แฟ้มเอกสาร (เก่า) (หยุดใช้)', '1 แฟ้ม']);
    await page.locator('#material-issue-submit').click();

    await expect(page).toHaveURL(new RegExp(`/material-requests/${folderRequestId}$`));
    await expect(page.locator('#material-request-state')).toHaveText('รอพิจารณา');
    await expect(page.locator('[data-testid="requested-item-state-0"]')).toHaveText('จ่ายบางส่วน');
    await expect(page.locator('[data-testid="requested-item-issued-0"]')).toHaveText('จ่ายแล้ว 2 แฟ้ม\nค้างจ่าย 2 แฟ้ม');
  });

  test('Journey F012-T1.4: the issue form says it is loading, says when its read fails, shows its summary once the session\'s token is read, fails closed when the grant goes, and asks for a sign-in when the session goes', async ({
    page,
    context,
  }) => {
    await loginAs(context, officerUserId);
    const isContext = (url: URL) => url.pathname.endsWith(`/material-requests/${folderRequestId}/issue-context`);

    // Its read is slow, then fails.
    let answer: () => void = () => undefined;
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    await page.route(isContext, async (route) => {
      await answered;
      await route.fulfill({ status: 500, body: '{}' });
    });
    await page.goto(`${targetBaseUrl}/material-requests/${folderRequestId}/issue`);
    await expect(page.getByRole('status')).toHaveText('กำลังโหลดข้อมูลคำขอเบิก...');
    answer();
    await expect(page.locator('#material-issue-error')).toHaveText('เกิดข้อผิดพลาดในการโหลดข้อมูลคำขอเบิก');
    await expect(page.getByRole('status')).toHaveCount(0);
    await page.unroute(isContext);

    // The summary waits for the session's token: a save sent without it would be refused as if the grant were gone (#135).
    await delaySessionCheck(page);
    await page.goto(`${targetBaseUrl}/material-requests/${folderRequestId}/issue`);
    await page.locator('#issue-quantity-0-0').fill('1');
    await page.locator('#material-issue-review').click();
    await expect(page.locator('#material-issue-form')).toHaveCount(0);
    await endSessionDelay(page);
    await expect(page.locator('#material-issue-form')).toBeVisible();

    // The grant goes while the summary is open: the save is refused, and the form, read again, fails closed.
    await page.goto(`${targetBaseUrl}/material-requests/${folderRequestId}/issue`);
    await page.locator('#issue-quantity-0-0').fill('1');
    await page.locator('#material-issue-review').click();
    await pool.query(`DELETE FROM user_roles WHERE user_id = $1 AND role_id = 'SUPPLY_OFFICER'`, [officerUserId]);
    try {
      await page.locator('#material-issue-submit').click();
      await expect(page.locator('#material-issue-error')).toHaveText('คุณไม่มีสิทธิ์จ่ายวัสดุ (403 Forbidden)');
      await expect(page.locator('#material-issue-form')).toHaveCount(0);
      await expect(page.getByRole('heading', { level: 1 })).toHaveCount(0);
    } finally {
      await pool.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'SUPPLY_OFFICER')`, [officerUserId]);
    }

    // The session goes while the summary is open: the save is refused, and the form, read again, asks for a sign-in.
    await page.goto(`${targetBaseUrl}/material-requests/${folderRequestId}/issue`);
    await page.locator('#issue-quantity-0-0').fill('1');
    await page.locator('#material-issue-review').click();
    await signOutAfterRead(page.locator('#material-issue-submit'));
    await page.locator('#material-issue-submit').click();
    await expect(page).toHaveURL(/\/login$/);
  });

  // Material Issues 1 and 2 are J1's (T1.1), 3 is J2's (T1.2), 4 and 5 are แฟ้มเอกสาร's (T1.3), and 6 to 26 ปากกา's (T2.4).
  const issueIdOf = async (issueNumber: string): Promise<string> =>
    (await pool.query('SELECT id FROM material_issues WHERE issue_number = $1', [issueNumber])).rows[0].id;
  const THAI_DATE = /^\d{1,2} \S+ \d{4}$/;

  test('Journey F012-T2.1: the Supply Officer opens "จ่ายวัสดุ", finds every Material Issue largest Issue Number first, opens one, goes to its Material Request, where both Material Issues and the history line link to their pages, and opens it again from its movement', async ({
    page,
    context,
  }) => {
    await loginAs(context, officerUserId);
    const firstIssueId = await issueIdOf('1');
    const secondIssueId = await issueIdOf('2');

    await page.goto(`${targetBaseUrl}/dashboard`);
    // "จ่ายวัสดุ" follows "รับวัสดุ" in the วัสดุ section.
    await expect(page.locator('#nav-material-receipt-list + #nav-material-issue-list')).toHaveText('จ่ายวัสดุ');
    await page.locator('#nav-material-issue-list').click();
    await expect(page).toHaveURL(/\/material-issues$/);
    await expect(page.getByRole('heading', { level: 1, name: 'การจ่ายวัสดุ' })).toBeVisible();
    await expect(page.locator('#material-issue-list-table tbody tr td:first-child')).toHaveText(['5', '4', '3', '2', '1']);
    await expect(page.locator(`[data-testid="material-issue-row-${firstIssueId}"] td`)).toHaveText([
      '1',
      THAI_DATE,
      requestNumber,
      'requester_issue',
      'ผู้รับแทนฝ่ายธุรการ',
      '2',
      'officer_issue',
    ]);
    await expect(page.locator(`[data-testid="material-issue-row-${secondIssueId}"] td`)).toHaveText(['2', THAI_DATE, requestNumber, 'requester_issue', '-', '2', 'officer_issue']);
    await expect(page.locator('#material-issue-list-count')).toHaveText('รายการที่ 1–5 จาก 5');

    // เลขที่จ่าย 1: what it handed over, in the Unit, the Request Unit and the Base Unit.
    await page.locator(`[data-testid="material-issue-row-${firstIssueId}"] td`).first().getByRole('link', { name: '1' }).click();
    await expect(page).toHaveURL(new RegExp(`/material-issues/${firstIssueId}$`));
    await expect(page.getByRole('heading', { level: 1, name: 'การจ่ายวัสดุ เลขที่จ่าย 1' })).toBeVisible();
    await expect(page.locator('#material-issue-date')).toHaveText(THAI_DATE);
    await expect(page.locator('#material-issue-requester')).toHaveText('requester_issue');
    await expect(page.locator('#material-issue-recipient')).toHaveText('ผู้รับแทนฝ่ายธุรการ');
    await expect(page.locator('#material-issue-note')).toHaveText('-');
    await expect(page.locator('#material-issue-recorded')).toContainText('โดย officer_issue');
    await expect(page.locator('#material-issue-lines tbody tr')).toHaveCount(2);
    await expect(page.locator('[data-testid="material-issue-line-0"] td')).toHaveText(['กระดาษ A4', 'กระดาษ A4 (คลัง)', '1 รีม', '1 รีม', '1 รีม']);
    // F012-T3 (#307 SQ1): 250 แผ่น handed over, 0.5 รีม counted, outside the plan.
    await expect(page.locator('[data-testid="material-issue-line-1"] td')).toHaveText(['กระดาษ A4', 'กระดาษ A4 (แผ่น) จ่ายต่างจากแผน', '250 แผ่น', '0.5 รีม', '250 แผ่น']);

    // Its Material Request, which leads back to "คำขอเบิก", lists both Material Issues, each linked, and so is the history line.
    await page.locator('#material-issue-request-link').click();
    await expect(page).toHaveURL(new RegExp(`/material-requests/${requestId}\\?from=all$`));
    await expect(page.getByRole('heading', { level: 1, name: `คำขอเบิก เลขที่คำขอ ${requestNumber}` })).toBeVisible();
    const issues = page.locator('#material-request-issues');
    await expect(issues.getByRole('heading', { level: 2 })).toHaveText('การจ่ายวัสดุ');
    await expect(issues.locator('[data-testid^="material-request-issue-facts-"]')).toHaveText([
      /^วันที่จ่าย .+ · ผู้รับวัสดุ ผู้รับแทนฝ่ายธุรการ$/,
      /^วันที่จ่าย .+ · ผู้รับวัสดุ -$/,
    ]);
    await expect(page.locator('[data-testid="material-request-issue-line-2-1"] td')).toHaveText(['กระดาษ A4', 'กระดาษ A4 (สำรอง)', '1 รีม']);
    await expect(issues.getByRole('link')).toHaveText(['เลขที่จ่าย 1', 'เลขที่จ่าย 2']);
    await issues.getByRole('link', { name: 'เลขที่จ่าย 2' }).click();
    await expect(page).toHaveURL(new RegExp(`/material-issues/${secondIssueId}$`));
    await expect(page.locator('#material-issue-lines tbody tr')).toHaveCount(2);
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`/material-requests/${requestId}\\?from=all$`));
    await page.locator('#material-request-history li', { hasText: 'เลขที่จ่าย 1' }).getByRole('link', { name: 'เลขที่จ่าย 1' }).click();
    await expect(page).toHaveURL(new RegExp(`/material-issues/${firstIssueId}$`));
    await page.locator('#back-material-issue-list-link').click();
    await expect(page).toHaveURL(/\/material-issues$/);

    // The movement of กระดาษ A4 (คลัง) opens it again.
    await page.goto(`${targetBaseUrl}/stock-materials/${storeId}`);
    await page.locator('#stock-movement-table tbody tr', { hasText: 'เลขที่จ่าย 1' }).getByRole('link', { name: 'เลขที่จ่าย 1' }).click();
    await expect(page).toHaveURL(new RegExp(`/material-issues/${firstIssueId}$`));
    await expect(page.getByRole('heading', { level: 1, name: 'การจ่ายวัสดุ เลขที่จ่าย 1' })).toBeVisible();
  });

  test('Journey F012-T2.2: the Requester reads the Material Issue of their Material Request that is จ่ายบางส่วน, with the Stock Material handed over and no link or stock figure, cannot open its page, and the Material Request stays จ่ายบางส่วน', async ({
    page,
    context,
  }) => {
    await switchActor(page, context, requesterUserId);
    await page.goto(`${targetBaseUrl}/my-material-requests`);
    await page.locator('#material-request-state-filter').selectOption('partly_issued');
    await expect(page).toHaveURL(/\/my-material-requests\?state=partly_issued$/);
    await page.locator(`[data-testid="material-request-row-${partlyIssuedId}"]`).getByRole('link', { name: partlyIssuedNumber }).click();
    await expect(page.getByRole('heading', { level: 1, name: `คำขอเบิก เลขที่คำขอ ${partlyIssuedNumber}` })).toBeVisible();

    const issues = page.locator('#material-request-issues');
    await expect(issues.getByRole('heading', { level: 2 })).toHaveText('การจ่ายวัสดุ');
    await expect(page.locator('[data-testid="material-request-issue-3"]')).toContainText('เลขที่จ่าย 3');
    await expect(page.locator('[data-testid="material-request-issue-facts-3"]')).toHaveText(/^วันที่จ่าย .+ · ผู้รับวัสดุ -$/);
    await expect(page.locator('[data-testid="material-request-issue-line-3-0"] td')).toHaveText(['กระดาษ A4', 'กระดาษ A4 (สำรอง)', '0.5 รีม']);
    // No id, so no link, in the section or on the history line (#304 Q21).
    await expect(issues.getByRole('link')).toHaveCount(0);
    const historyLine = page.locator('#material-request-history li', { hasText: 'เลขที่จ่าย 3' });
    await expect(historyLine).toBeVisible();
    await expect(historyLine.getByRole('link')).toHaveCount(0);
    await expect(page.locator('main')).not.toContainText('คงเหลือ');

    // Its page, opened by its URL, fails closed.
    await page.goto(`${targetBaseUrl}/material-issues/${await issueIdOf('3')}`);
    await expect(page.locator('#material-issue-page-error')).toHaveText('คุณไม่มีสิทธิ์เข้าถึงข้อมูลการจ่ายวัสดุ (403 Forbidden)');
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(0);

    // Still จ่ายบางส่วน, where T5 goes on.
    await page.goto(`${targetBaseUrl}/material-requests/${partlyIssuedId}`);
    await expect(page.locator('#material-request-state')).toHaveText('จ่ายบางส่วน');
    await expect(page.locator('[data-testid="requested-item-issued-0"]')).toHaveText('จ่ายแล้ว 0.5 รีม\nค้างจ่าย 0.5 รีม');
  });

  test('Journey F012-T2.3: the Administrator reads "จ่ายวัสดุ" and a Material Issue and is not offered "จ่ายวัสดุ" on a Material Request with ค้างจ่าย; the Read-only User has no "จ่ายวัสดุ", sees the movement\'s Issue Number unlinked and cannot open the list or a page', async ({
    page,
    context,
  }) => {
    const isAllMaterialRequests = (res: any) => new URL(res.url()).pathname === '/material-requests';
    const firstIssueId = await issueIdOf('1');
    const fifthIssueId = await issueIdOf('5');

    await switchActor(page, context, adminUserId);
    await page.goto(`${targetBaseUrl}/dashboard`);
    await page.locator('#nav-material-issue-list').click();
    await expect(page).toHaveURL(/\/material-issues$/);
    await expect(page.locator('#material-issue-list-table tbody tr')).toHaveCount(5);
    await page.locator(`[data-testid="material-issue-row-${fifthIssueId}"] td`).first().getByRole('link', { name: '5' }).click();
    await expect(page).toHaveURL(new RegExp(`/material-issues/${fifthIssueId}$`));
    await expect(page.locator('#material-issue-recipient')).toHaveText('-');
    await expect(page.locator('[data-testid="material-issue-line-0"] td')).toHaveText(['แฟ้มเอกสาร', 'แฟ้มเอกสาร (เก่า)', '1 แฟ้ม', '1 แฟ้ม', '1 แฟ้ม']);

    // แฟ้มเอกสาร still has ค้างจ่าย, which only a holder of material-issue:record is offered to issue.
    await page.locator('#material-issue-request-link').click();
    await expect(page).toHaveURL(new RegExp(`/material-requests/${folderRequestId}\\?from=all$`));
    await expect(page.locator('[data-testid="requested-item-issued-0"]')).toHaveText('จ่ายแล้ว 2 แฟ้ม\nค้างจ่าย 2 แฟ้ม');
    await expect(page.locator('#material-request-issues').getByRole('link')).toHaveText(['เลขที่จ่าย 4', 'เลขที่จ่าย 5']);
    await expect(page.locator('#material-request-issue-action')).toHaveCount(0);

    // The Read-only User (SQ3): the วัสดุ section with "รับวัสดุ" and no "จ่ายวัสดุ".
    await switchActor(page, context, readonlyUserId);
    const probed = page.waitForResponse(isAllMaterialRequests);
    await page.goto(`${targetBaseUrl}/dashboard`);
    await probed;
    await expect(page.locator('#nav-material-receipt-list')).toBeVisible();
    await expect(page.locator('#nav-material-issue-list')).toHaveCount(0);
    const movement = page.locator('#stock-movement-table tbody tr', { hasText: 'เลขที่จ่าย 1' });
    await page.goto(`${targetBaseUrl}/stock-materials/${storeId}`);
    await expect(movement).toContainText('จ่ายวัสดุ');
    await expect(movement.getByRole('link')).toHaveCount(0);
    await page.goto(`${targetBaseUrl}/material-issues`);
    await expect(page.locator('#material-issue-list-error')).toHaveText('คุณไม่มีสิทธิ์เข้าถึงการจ่ายวัสดุ (403 Forbidden)');
    await expect(page.locator('#material-issue-list-table')).toHaveCount(0);
    await page.goto(`${targetBaseUrl}/material-issues/${firstIssueId}`);
    await expect(page.locator('#material-issue-page-error')).toHaveText('คุณไม่มีสิทธิ์เข้าถึงข้อมูลการจ่ายวัสดุ (403 Forbidden)');
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(0);
  });

  test('Journey F012-T2.4: "การจ่ายวัสดุ" says it is loading, pages 25 at a time keeping the last page while the next loads, and offers a failed read again; a Material Issue\'s page says it is loading, shows its note, hides what it showed when a read fails and offers it again, says when there is no such Material Issue, and both ask for a sign-in when the session goes', async ({
    page,
    context,
  }) => {
    // ปากกา, asked for in กล่อง of 12 ด้าม: one Material Request of 21 กล่อง, handed over one กล่อง at a time, makes 26
    // Material Issues, each line counted in ด้าม apart from the กล่อง handed over.
    const retry = () => ({ retryToken: crypto.randomUUID() });
    const pen = await new CatalogListService({ db: pool }).add(officerUserId, 'unit', { name: 'ด้าม' }, retry());
    const box = await new CatalogListService({ db: pool }).add(officerUserId, 'unit', { name: 'กล่อง' }, retry());
    const { stock_material_id: pensStore } = await new StockMaterialService({ db: pool }).create(
      officerUserId,
      { name: 'ปากกา (คลัง)', base_unit: { unit_id: pen.id }, alternate_units: [{ unit_id: box.id, conversion_factor: '12' }] },
      retry()
    );
    const { requestable_material_id: pens } = await new RequestableMaterialService({ db: pool }).create(officerUserId, { name: 'ปากกา', request_unit_id: box.id }, retry());
    await new RequestableMaterialService({ db: pool }).addCompatibleStockMaterial(officerUserId, pens, { stock_material_id: pensStore, expected_version: 1 }, retry());
    const balances = new OpeningBalanceService({ db: pool });
    const { opening_balance_id: pensBalance } = await balances.create(
      officerUserId,
      { as_of_date: '2026-09-30', source: 'สมุดคุมวัสดุ', lines: [{ stock_material_id: pensStore, unit_id: pen.id, quantity: '252' }] },
      retry()
    );
    await balances.confirm(officerUserId, pensBalance, { expected_version: 1 }, retry());
    const { material_request_id: pensRequestId, request_number: pensRequestNumber } = await new MaterialRequestService({ db: pool }).create(
      requesterUserId,
      { requested_items: [{ requestable_material_id: pens, requested_quantity: '21' }] },
      retry()
    );
    const pensItemId = (await pool.query('SELECT id FROM requested_items WHERE material_request_id = $1', [pensRequestId])).rows[0].id;

    // A Material Request with no Material Issue shows no "การจ่ายวัสดุ".
    await loginAs(context, officerUserId);
    await page.goto(`${targetBaseUrl}/material-requests/${pensRequestId}?from=all`);
    await expect(page.getByRole('heading', { level: 1, name: `คำขอเบิก เลขที่คำขอ ${pensRequestNumber}` })).toBeVisible();
    await expect(page.locator('#material-request-issues')).toHaveCount(0);

    await new MaterialRequestDecisionService({ db: pool }).decide(
      officerUserId,
      pensRequestId,
      pensItemId,
      { expected_version: 1, outcome: 'ALLOWED', planned_allocations: [{ stock_material_id: pensStore, quantity: '21' }] },
      { mayCancelAs: null, mayDecide: true, mayViewPlan: true, mayIssue: true },
      retry()
    );
    const issues = new MaterialIssueService({ db: pool });
    for (let n = 0; n < 21; n++) {
      await issues.record(
        officerUserId,
        pensRequestId,
        {
          expected_version: 2 + n,
          issue_date: bangkokToday(),
          ...(n === 0 ? { note: 'จ่ายให้ฝ่ายธุรการ' } : {}),
          lines: [{ requested_item_id: pensItemId, stock_material_id: pensStore, quantity: '1' }],
        },
        retry()
      );
    }

    // The list's first read shows the loading line and no list (#241), then 25 rows, เลขที่จ่าย 26 first.
    const listUrl = /\/material-issues\?/;
    const listLoading = page.getByText('กำลังโหลดการจ่ายวัสดุ...');
    const listed = page.locator('#material-issue-list-table tbody tr');
    const firstRead = await holdRead(page, listUrl);
    await page.goto(`${targetBaseUrl}/material-issues`);
    await expect(listLoading).toBeVisible();
    await expect(page.locator('#material-issue-list-table')).toHaveCount(0);
    await firstRead.release();
    await expect(listed).toHaveCount(25);
    await expect(listLoading).toHaveCount(0);
    await expect(page.locator('#material-issue-list-count')).toHaveText('รายการที่ 1–25 จาก 26');
    await expect(listed.first().locator('td').first()).toHaveText('26');
    await expect(page.locator('#material-issue-list-previous')).toBeDisabled();

    // While the next page loads, the last one stays beside the loading line.
    const nextRead = await holdRead(page, listUrl);
    await page.locator('#material-issue-list-next').click();
    await expect(page).toHaveURL(/\/material-issues\?offset=25$/);
    await expect(listLoading).toBeVisible();
    await expect(page.locator('#material-issue-list-count')).toHaveText('รายการที่ 1–25 จาก 26');
    await nextRead.release();
    await expect(page.locator('#material-issue-list-count')).toHaveText('รายการที่ 26–26 จาก 26');
    await expect(listed).toHaveCount(1);
    await expect(listed.locator('td').first()).toHaveText('1');
    await expect(page.locator('#material-issue-list-next')).toBeDisabled();
    await page.locator('#material-issue-list-previous').click();
    await expect(page).toHaveURL(/\/material-issues$/);
    await expect(page.locator('#material-issue-list-count')).toHaveText('รายการที่ 1–25 จาก 26');
    // An offset typed into the URL that is no page starts at the first.
    for (const offset of ['abc', '-25']) {
      await page.goto(`${targetBaseUrl}/material-issues?offset=${offset}`);
      await expect(page.locator('#material-issue-list-count')).toHaveText('รายการที่ 1–25 จาก 26');
    }

    // A read again of the same page that fails hides what the list showed, as a grant lost meanwhile would, and is
    // offered again.
    const againList = await holdRead(page, listUrl);
    await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
    await againList.fail(500);
    await expect(page.locator('#material-issue-list-error')).toContainText('เกิดข้อผิดพลาดในการโหลดการจ่ายวัสดุ');
    await expect(page.locator('#material-issue-list-table, #material-issue-list-count')).toHaveCount(0);
    await page.locator('#material-issue-list-retry').click();
    await expect(page.locator('#material-issue-list-count')).toHaveText('รายการที่ 1–25 จาก 26');

    // A read that fails hides the page that stood in for it, says so and offers it again.
    const failedRead = await holdRead(page, listUrl);
    await page.locator('#material-issue-list-next').click();
    await expect(page).toHaveURL(/\/material-issues\?offset=25$/);
    await expect(listLoading).toBeVisible();
    await failedRead.fail(500);
    await expect(page.locator('#material-issue-list-error')).toContainText('เกิดข้อผิดพลาดในการโหลดการจ่ายวัสดุ');
    await expect(page.locator('#material-issue-list-table, #material-issue-list-count')).toHaveCount(0);
    await expect(listLoading).toHaveCount(0);
    await page.locator('#material-issue-list-retry').click();
    await expect(page.locator('#material-issue-list-count')).toHaveText('รายการที่ 26–26 จาก 26');
    // เลขที่คำขอ opens the Material Request, whose page leads back to "คำขอเบิก".
    await listed.locator('td').nth(2).getByRole('link', { name: requestNumber }).click();
    await expect(page).toHaveURL(new RegExp(`/material-requests/${requestId}\\?from=all$`));
    await expect(page.getByRole('heading', { level: 1, name: `คำขอเบิก เลขที่คำขอ ${requestNumber}` })).toBeVisible();

    // เลขที่จ่าย 6, the first of ปากกา, says it is loading, then shows its note.
    const notedId = await issueIdOf('6');
    const pageUrl = new RegExp(`/material-issues/${notedId}$`);
    const pageLoading = page.getByText('กำลังโหลดข้อมูลการจ่ายวัสดุ...');
    const heading = page.getByRole('heading', { level: 1, name: 'การจ่ายวัสดุ เลขที่จ่าย 6' });
    const pageRead = await holdRead(page, pageUrl);
    await page.goto(`${targetBaseUrl}/material-issues/${notedId}`);
    await expect(pageLoading).toBeVisible();
    await pageRead.release();
    await expect(heading).toBeVisible();
    await expect(pageLoading).toHaveCount(0);
    await expect(page.locator('#material-issue-note')).toHaveText('จ่ายให้ฝ่ายธุรการ');
    // Handed over in its Request Unit, so the quantity handed over and the count in the Request Unit read alike, and in
    // the Base Unit apart (#304 breakdown; another Unit since T3, #307).
    await expect(page.locator('[data-testid="material-issue-line-0"] td')).toHaveText(['ปากกา', 'ปากกา (คลัง)', '1 กล่อง', '1 กล่อง', '12 ด้าม']);

    // A read again that fails hides what the page showed, and is offered again. React Query reads again on the window's
    // visibilitychange, which a page coming back to view sends.
    const againRead = await holdRead(page, pageUrl);
    await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
    await againRead.fail(500);
    await expect(page.locator('#material-issue-page-error')).toHaveText('เกิดข้อผิดพลาดในการโหลดข้อมูลการจ่ายวัสดุ ลองใหม่');
    await expect(heading).toHaveCount(0);
    await page.locator('#material-issue-page-retry').click();
    await expect(heading).toBeVisible();
    await expect(page.locator('#material-issue-page-error')).toHaveCount(0);

    // No such Material Issue, and an id that is none, are not offered again.
    await page.goto(`${targetBaseUrl}/material-issues/${crypto.randomUUID()}`);
    await expect(page.locator('#material-issue-page-error')).toHaveText('ไม่พบการจ่ายวัสดุที่ระบุ (404 Not Found)');
    await page.goto(`${targetBaseUrl}/material-issues/not-an-id`);
    await expect(page.locator('#material-issue-page-error')).toHaveText('ไม่พบการจ่ายวัสดุที่ระบุ');
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(0);

    // The session goes: the list and the page ask for a sign-in. The page asks for the session once its heading shows.
    // Here that answer, which renews the session it was asked with, waits on the session's row until the cookies are
    // gone, and the sign-out holds all the same (#339 retro 2).
    const sessionRead = await holdRead(page, /\/auth\/session-check$/);
    await page.goto(`${targetBaseUrl}/material-issues/${notedId}`);
    await expect(heading).toBeVisible();
    const rowLock = await pool.connect();
    try {
      await rowLock.query('BEGIN');
      await rowLock.query('SELECT 1 FROM sessions FOR UPDATE');
      await sessionRead.release();
      const renewalsWaiting = `SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ~ 'UPDATE sessions'`;
      await expect.poll(async () => (await pool.query(renewalsWaiting)).rows[0].n).toBeGreaterThan(0);
      const signedOut = signOutAfterRead(heading);
      await expect.poll(async () => (await page.context().cookies()).length).toBe(0);
      await rowLock.query('COMMIT');
      await signedOut;
    } finally {
      rowLock.release(true);
    }
    for (const url of ['/material-issues', `/material-issues/${notedId}`]) {
      await page.goto(`${targetBaseUrl}${url}`);
      await expect(page).toHaveURL(/\/login$/);
    }
  });

  test('Journey F012-T4.1: on J2\'s Material Request the Supply Officer revises แฟ้มเอกสาร, which is จ่ายบางส่วน, down to จ่ายแล้ว with a reason: the form shows จ่ายแล้ว, a sum below it is refused with the problem the server names, and it shows จ่ายเสร็จแล้ว while the Material Request stays จ่ายบางส่วน for T5', async ({
    page,
    context,
  }) => {
    const isRevision = (res: any) => res.request().method() === 'POST' && res.url().endsWith('/decision-revision');
    await switchActor(page, context, officerUserId);
    await page.goto(`${targetBaseUrl}/material-requests/${partlyIssuedId}`);
    await expect(page.getByRole('heading', { level: 1, name: `คำขอเบิก เลขที่คำขอ ${partlyIssuedNumber}` })).toBeVisible();
    await expect(page.locator('[data-testid="requested-item-state-1"]')).toHaveText('จ่ายบางส่วน');
    await expect(page.locator('[data-testid="requested-item-issued-1"]')).toHaveText('จ่ายแล้ว 2 แฟ้ม\nค้างจ่าย 1 แฟ้ม');

    // SQ1.2: "แก้ผลการพิจารณา" on แฟ้มเอกสาร, which is จ่ายบางส่วน; its form shows จ่ายแล้ว under จำนวนที่ขอ.
    const revise = page.locator('[data-testid="requested-item-revise-1"]');
    await expect(revise).toHaveAccessibleName('แก้ผลการพิจารณา แฟ้มเอกสาร');
    await revise.click();
    await expect(page.locator('#requested-item-decide-form h3')).toHaveText('แก้ผลการพิจารณา แฟ้มเอกสาร');
    await expect(page.locator('[data-testid="requested-item-decide-notice"]')).toHaveText('จำนวนที่ขอ 3 แฟ้ม');
    const issuedNotice = page.locator('[data-testid="requested-item-decide-issued"]');
    await expect(issuedNotice).toHaveText('จ่ายแล้ว 2 แฟ้ม');
    const quantity = page.locator(`#requested-item-decide-quantity-${folderStoreId}`);
    await expect(quantity).toHaveValue('3');

    // SQ1.3: below จ่ายแล้ว, the server refuses the sum above the plan, naming the Issued Quantity (#308 R2).
    await quantity.fill('1');
    await page.locator('#requested-item-decide-reason').fill('ผู้ขอรับไปเพียง 2 แฟ้ม ไม่ต้องจ่ายเพิ่ม');
    const refused = page.waitForResponse(isRevision);
    await page.locator('#requested-item-decide-submit').click();
    expect((await refused).status()).toBe(409);
    await expect(page.locator('[data-testid="requested-item-decide-refused"]')).toContainText('ยังบันทึกผลการพิจารณาไม่ได้');
    await expect(page.locator('[data-testid="requested-item-decide-problems"]')).toHaveText('planned_allocations add up to 1, below the Issued Quantity 2');

    // SQ1.4: at จ่ายแล้ว it saves, and แฟ้มเอกสาร is จ่ายเสร็จแล้ว with nothing left to issue.
    await quantity.fill('2');
    const saved = page.waitForResponse(isRevision);
    await page.locator('#requested-item-decide-submit').click();
    expect((await saved).status()).toBe(200);
    await expect(page.locator('#requested-item-decide-form')).toHaveCount(0);
    await expect(page.locator('[data-testid="requested-item-state-1"]')).toHaveText('จ่ายเสร็จแล้ว');
    await expect(page.locator('[data-testid="requested-item-issued-1"]')).toHaveText('จ่ายแล้ว 2 แฟ้ม\nค้างจ่าย 0 แฟ้ม');
    await expect(page.locator('[data-testid="requested-item-decision-1"]')).toContainText('เหตุผล/หมายเหตุ: ผู้ขอรับไปเพียง 2 แฟ้ม ไม่ต้องจ่ายเพิ่ม');

    // SQ1.5: กระดาษ A4 still has ค้างจ่าย, so the Material Request stays จ่ายบางส่วน, where T5 cancels what is left.
    await expect(page.locator('#material-request-state')).toHaveText('จ่ายบางส่วน');
    await expect(page.locator('[data-testid="requested-item-state-0"]')).toHaveText('จ่ายบางส่วน');
    await expect(page.locator('[data-testid="requested-item-issued-0"]')).toHaveText('จ่ายแล้ว 0.5 รีม\nค้างจ่าย 0.5 รีม');

    // SQ1.6: "แก้ผลการพิจารณา" stays on แฟ้มเอกสาร, now จ่ายเสร็จแล้ว, and its form shows จ่ายแล้ว.
    await revise.click();
    await expect(page.locator('#requested-item-decide-form h3')).toHaveText('แก้ผลการพิจารณา แฟ้มเอกสาร');
    await expect(issuedNotice).toHaveText('จ่ายแล้ว 2 แฟ้ม');
    await page.locator('#requested-item-decide-cancel').click();
    await expect(page.locator('#requested-item-decide-form')).toHaveCount(0);
  });

  test('Journey F012-T5.1: on J2\'s Material Request the Requester cancels what is left of กระดาษ A4, which is จ่ายบางส่วน: it is จ่ายเสร็จแล้ว with the tag ยกเลิกส่วนที่เหลือ and ค้างจ่าย 0, the Material Request is จ่ายเสร็จแล้ว, and the Supply Officer is offered no "จ่ายวัสดุ" and no revise on it', async ({
    page,
    context,
  }) => {
    const paperTag = page.locator('[data-testid="requested-item-remainder-cancelled-0"]');

    // T5.1.1: before the Cancel, the Supply Officer is offered "จ่ายวัสดุ" and a revise of กระดาษ A4, and no tag shows.
    await switchActor(page, context, officerUserId);
    await page.goto(`${targetBaseUrl}/material-requests/${partlyIssuedId}`);
    await expect(page.getByRole('heading', { level: 1, name: `คำขอเบิก เลขที่คำขอ ${partlyIssuedNumber}` })).toBeVisible();
    await expect(page.locator('#material-request-issue-action')).toBeVisible();
    await expect(page.locator('[data-testid="requested-item-revise-0"]')).toHaveAccessibleName('แก้ผลการพิจารณา กระดาษ A4');
    await expect(page.locator('[data-testid^="requested-item-remainder-cancelled-"]')).toHaveCount(0);
    // The Cancel is the Requester's (#202 P9).
    await expect(page.locator('[data-testid="requested-item-cancel-0"]')).toHaveCount(0);

    // T5.1.2: the Requester, from "คำขอของฉัน" filtered จ่ายบางส่วน, is offered "ยกเลิกส่วนที่เหลือ" on กระดาษ A4 and no
    // Cancel on แฟ้มเอกสาร, which T4.1 left จ่ายเสร็จแล้ว.
    await switchActor(page, context, requesterUserId);
    await page.goto(`${targetBaseUrl}/my-material-requests`);
    await page.locator('#material-request-state-filter').selectOption('partly_issued');
    await expect(page).toHaveURL(/\/my-material-requests\?state=partly_issued$/);
    await page.locator(`[data-testid="material-request-row-${partlyIssuedId}"]`).getByRole('link', { name: partlyIssuedNumber }).click();
    await expect(page.getByRole('heading', { level: 1, name: `คำขอเบิก เลขที่คำขอ ${partlyIssuedNumber}` })).toBeVisible();
    const cancelPaper = page.locator('[data-testid="requested-item-cancel-0"]');
    await expect(cancelPaper).toHaveText('ยกเลิกส่วนที่เหลือ');
    await expect(cancelPaper).toHaveAccessibleName('ยกเลิกส่วนที่เหลือ กระดาษ A4');
    await expect(page.locator('[data-testid="requested-item-state-1"]')).toHaveText('จ่ายเสร็จแล้ว');
    await expect(page.locator('[data-testid="requested-item-cancel-1"]')).toHaveCount(0);

    // T5.1.3: "ยกเลิกคำขอเบิก" would Cancel the remainder alone, and "ปิด" closes it with nothing Cancelled.
    await page.locator('#material-request-cancel-action').click();
    await expect(page.getByRole('heading', { level: 3, name: `ยกเลิกคำขอเบิก เลขที่คำขอ ${partlyIssuedNumber}` })).toBeVisible();
    await expect(page.locator('[data-testid="material-request-cancel-notice"]')).toHaveText('ส่วนที่เหลือของรายการที่ขอที่จ่ายบางส่วนทั้ง 1 รายการจะถูกยกเลิก');
    await page.locator('#material-request-cancel-cancel').click();
    await expect(page.locator('#material-request-cancel-form')).toHaveCount(0);
    await expect(page.locator('#material-request-state')).toHaveText('จ่ายบางส่วน');

    // T5.1.4: "ยกเลิกส่วนที่เหลือ" on กระดาษ A4 says what it withdraws and what it keeps, and is confirmed with a note.
    await cancelPaper.click();
    await expect(page.getByRole('heading', { level: 3, name: 'ยกเลิกส่วนที่เหลือ กระดาษ A4' })).toBeVisible();
    await expect(page.locator('[data-testid="requested-item-cancel-notice"]')).toHaveText('ค้างจ่าย 0.5 รีม จะถูกยกเลิก ส่วนที่จ่ายแล้ว 0.5 รีม ยังคงเดิม');
    await page.getByLabel('หมายเหตุการยกเลิก (ไม่บังคับ)').fill('ได้รับพอแล้ว');
    await expect(page.locator('#requested-item-cancel-submit')).toHaveText('ยืนยันการยกเลิก');
    await page.locator('#requested-item-cancel-submit').click();
    await expect(page.locator('#requested-item-cancel-form')).toHaveCount(0);

    // T5.1.5: กระดาษ A4 is จ่ายเสร็จแล้ว with the tag, ค้างจ่าย 0 and who Cancelled it; the Material Request is
    // จ่ายเสร็จแล้ว; the history's entry is headed ยกเลิกส่วนที่เหลือ (SQ1.1); Material Issue 3 is as it was.
    await expect(page.locator('[data-testid="requested-item-state-0"]')).toHaveText('จ่ายเสร็จแล้ว');
    await expect(paperTag).toHaveText('ยกเลิกส่วนที่เหลือ');
    // The tag sits beside จ่ายเสร็จแล้ว, on its line (R8; review decision 7459946513, P4).
    const stateBox = (await page.locator('[data-testid="requested-item-state-0"]').boundingBox())!;
    const tagBox = (await paperTag.boundingBox())!;
    expect(tagBox.x).toBeGreaterThan(stateBox.x + stateBox.width);
    expect(Math.abs(tagBox.y + tagBox.height / 2 - (stateBox.y + stateBox.height / 2))).toBeLessThan(stateBox.height / 2);
    await expect(page.locator('[data-testid="requested-item-issued-0"]')).toHaveText('จ่ายแล้ว 0.5 รีม\nค้างจ่าย 0 รีม');
    await expect(page.locator('[data-testid="requested-item-cancelled-0"]')).toContainText('โดย requester_issue เมื่อ');
    await expect(page.locator('[data-testid="requested-item-cancelled-0"]')).toContainText('หมายเหตุ: ได้รับพอแล้ว');
    await expect(page.locator('[data-testid="requested-item-remainder-cancelled-1"]')).toHaveCount(0);
    await expect(page.locator('#material-request-state')).toHaveText('จ่ายเสร็จแล้ว');
    const entry = page.locator('#material-request-history li').last();
    await expect(entry.locator('div').first()).toHaveText('ยกเลิกส่วนที่เหลือ');
    await expect(entry.locator('div').nth(1)).toHaveText('รายการที่ขอ: กระดาษ A4');
    await expect(entry).not.toContainText('(ยกเลิกส่วนที่เหลือ)');
    await expect(entry).toContainText('หมายเหตุ: ได้รับพอแล้ว');
    await expect(page.locator('[data-testid="material-request-issue-line-3-0"] td')).toHaveText(['กระดาษ A4', 'กระดาษ A4 (สำรอง)', '0.5 รีม']);
    await expect(cancelPaper).toHaveCount(0);
    await expect(page.locator('#material-request-cancel-action')).toHaveCount(0);

    // T5.1.6: "คำขอของฉัน" lists it under จ่ายเสร็จแล้ว, not under จ่ายบางส่วน. The list keeps the last page while the
    // next loads, so the absence is read once it has loaded.
    await page.goto(`${targetBaseUrl}/my-material-requests`);
    await page.locator('#material-request-state-filter').selectOption('issue_complete');
    await expect(page).toHaveURL(/\/my-material-requests\?state=issue_complete$/);
    await expect(page.locator(`[data-testid="material-request-row-${partlyIssuedId}"]`)).toBeVisible();
    await page.locator('#material-request-state-filter').selectOption('partly_issued');
    await expect(page).toHaveURL(/\/my-material-requests\?state=partly_issued$/);
    await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
    await expect(page.locator('#material-request-list-region')).toBeVisible();
    await expect(page.locator(`[data-testid="material-request-row-${partlyIssuedId}"]`)).toHaveCount(0);

    // T5.1.7: the Supply Officer sees the tag and is offered no "จ่ายวัสดุ" and no revise of กระดาษ A4; แฟ้มเอกสาร keeps
    // its revise.
    await switchActor(page, context, officerUserId);
    await page.goto(`${targetBaseUrl}/material-requests/${partlyIssuedId}`);
    await expect(page.getByRole('heading', { level: 1, name: `คำขอเบิก เลขที่คำขอ ${partlyIssuedNumber}` })).toBeVisible();
    await expect(paperTag).toHaveText('ยกเลิกส่วนที่เหลือ');
    await expect(page.locator('#material-request-issue-action')).toHaveCount(0);
    await expect(page.locator('[data-testid="requested-item-revise-0"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="requested-item-revise-1"]')).toHaveAccessibleName('แก้ผลการพิจารณา แฟ้มเอกสาร');
  });

  test('Journey F012-T5.2: "ยกเลิกคำขอเบิก" over a Requested Item that is จ่ายบางส่วน and one Pending counts them apart, cancels the remainder of the first and the second, and the Material Request is จ่ายเสร็จแล้ว with the history marking the remainder (#309 SQ2)', async ({
    page,
    context,
  }) => {
    // SQ2's fixture: ซองจดหมาย ให้จ่าย 2 ซอง with 1 issued, and กระดาษ A4 Pending, both the Requester's.
    const retry = () => ({ retryToken: crypto.randomUUID() });
    const envelope = await new CatalogListService({ db: pool }).add(officerUserId, 'unit', { name: 'ซอง' }, retry());
    const { stock_material_id: envelopeStore } = await new StockMaterialService({ db: pool }).create(
      officerUserId,
      { name: 'ซองจดหมาย (คลัง)', base_unit: { unit_id: envelope.id } },
      retry()
    );
    const { requestable_material_id: envelopes } = await new RequestableMaterialService({ db: pool }).create(officerUserId, { name: 'ซองจดหมาย', request_unit_id: envelope.id }, retry());
    await new RequestableMaterialService({ db: pool }).addCompatibleStockMaterial(officerUserId, envelopes, { stock_material_id: envelopeStore, expected_version: 1 }, retry());
    const balances = new OpeningBalanceService({ db: pool });
    const { opening_balance_id: envelopeBalance } = await balances.create(
      officerUserId,
      { as_of_date: '2026-09-30', source: 'สมุดคุมวัสดุ', lines: [{ stock_material_id: envelopeStore, unit_id: envelope.id, quantity: '10' }] },
      retry()
    );
    await balances.confirm(officerUserId, envelopeBalance, { expected_version: 1 }, retry());
    const { material_request_id: id, request_number: number } = await new MaterialRequestService({ db: pool }).create(
      requesterUserId,
      {
        requested_items: [
          { requestable_material_id: envelopes, requested_quantity: '2' },
          { requestable_material_id: paperId, requested_quantity: '1' },
        ],
      },
      retry()
    );
    const envelopeItemId = (await pool.query('SELECT id FROM requested_items WHERE material_request_id = $1 AND position = 0', [id])).rows[0].id;
    await new MaterialRequestDecisionService({ db: pool }).decide(
      officerUserId,
      id,
      envelopeItemId,
      { expected_version: 1, outcome: 'ALLOWED', planned_allocations: [{ stock_material_id: envelopeStore, quantity: '2' }] },
      { mayCancelAs: null, mayDecide: true, mayViewPlan: true, mayIssue: true },
      retry()
    );
    await new MaterialIssueService({ db: pool }).record(
      officerUserId,
      id,
      { expected_version: 2, issue_date: bangkokToday(), lines: [{ requested_item_id: envelopeItemId, stock_material_id: envelopeStore, quantity: '1' }] },
      retry()
    );

    // SQ2.1: "ยกเลิกส่วนที่เหลือ" on ซองจดหมาย, "ยกเลิก" on กระดาษ A4.
    await switchActor(page, context, requesterUserId);
    await page.goto(`${targetBaseUrl}/material-requests/${id}`);
    await expect(page.getByRole('heading', { level: 1, name: `คำขอเบิก เลขที่คำขอ ${number}` })).toBeVisible();
    await expect(page.locator('[data-testid="requested-item-cancel-0"]')).toHaveText('ยกเลิกส่วนที่เหลือ');
    await expect(page.locator('[data-testid="requested-item-cancel-0"]')).toHaveAccessibleName('ยกเลิกส่วนที่เหลือ ซองจดหมาย');
    await expect(page.locator('[data-testid="requested-item-cancel-1"]')).toHaveText('ยกเลิก');
    await expect(page.locator('[data-testid="requested-item-cancel-1"]')).toHaveAccessibleName('ยกเลิก กระดาษ A4');

    // SQ2.2: "ยกเลิกคำขอเบิก" counts the Pending Requested Item and the remainder apart, and is confirmed with a note.
    await page.locator('#material-request-cancel-action').click();
    await expect(page.locator('[data-testid="material-request-cancel-notice"]')).toHaveText(
      'รายการที่ขอที่รอพิจารณาหรือให้จ่ายทั้ง 1 รายการ และส่วนที่เหลือของรายการที่ขอที่จ่ายบางส่วนทั้ง 1 รายการจะถูกยกเลิก'
    );
    await page.getByLabel('หมายเหตุการยกเลิก (ไม่บังคับ)').fill('ไม่ต้องใช้แล้ว');
    await page.locator('#material-request-cancel-submit').click();
    await expect(page.locator('#material-request-cancel-form')).toHaveCount(0);

    // SQ2.3: the Material Request is จ่ายเสร็จแล้ว, not ยกเลิกแล้ว; the history names the remainder; nothing is
    // offered to Cancel any more.
    await expect(page.locator('#material-request-state')).toHaveText('จ่ายเสร็จแล้ว');
    await expect(page.locator('[data-testid="requested-item-state-0"]')).toHaveText('จ่ายเสร็จแล้ว');
    await expect(page.locator('[data-testid="requested-item-remainder-cancelled-0"]')).toHaveText('ยกเลิกส่วนที่เหลือ');
    await expect(page.locator('[data-testid="requested-item-issued-0"]')).toHaveText('จ่ายแล้ว 1 ซอง\nค้างจ่าย 0 ซอง');
    await expect(page.locator('[data-testid="requested-item-state-1"]')).toHaveText('ยกเลิกแล้ว');
    await expect(page.locator('[data-testid="requested-item-remainder-cancelled-1"]')).toHaveCount(0);
    const entry = page.locator('#material-request-history li').last();
    await expect(entry.locator('div').first()).toHaveText('ยกเลิกคำขอเบิก');
    // The whole line: a marker after กระดาษ A4, Cancelled with nothing issued, would still contain the text before it.
    await expect(entry.locator('div').nth(1)).toHaveText('รายการที่ขอ: ซองจดหมาย (ยกเลิกส่วนที่เหลือ), กระดาษ A4');
    await expect(entry).toContainText('หมายเหตุ: ไม่ต้องใช้แล้ว');
    await expect(page.locator('[data-testid="requested-item-cancel-0"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="requested-item-cancel-1"]')).toHaveCount(0);
    await expect(page.locator('#material-request-cancel-action')).toHaveCount(0);
  });

  test('Journey F012-T3.1: the issue form lists the planned Stock Material first, then the unplanned ones holding stock, an Inactive one as หยุดใช้, none without stock; a row chooses its Unit, the Request Unit first, and says when it does not come out in โหล or is not a whole โหล; the summary and the Material Request page mark the unplanned line alone จ่ายต่างจากแผน (#307 SQ2)', async ({
    page,
    context,
  }) => {
    // Its own fixture (#307 SQ2, its ด้าม named แท่ง here, since T2.4 holds the Unit ด้าม): ปากกาน้ำเงิน, asked for in whole โหล, ให้จ่าย 2 โหล from ปากกาน้ำเงิน (กล่อง); ปากกาน้ำเงิน
    // (แท่ง), counted in แท่ง with โหล at 12, holds 30 แท่ง; (เก่า), Inactive, holds 1 โหล; (ใหม่) and (เลิกผลิต), Inactive,
    // hold nothing. #307 review P1: (ซอง), counted in แท่ง, ให้จ่าย 1 โหล beside (กล่อง)'s 1, then no longer compatible and
    // its โหล made Inactive, so its row has no Request Unit.
    const retry = () => ({ retryToken: crypto.randomUUID() });
    const lists = new CatalogListService({ db: pool });
    const dozen = await lists.add(officerUserId, 'unit', { name: 'โหล' }, retry());
    const pen = await lists.add(officerUserId, 'unit', { name: 'แท่ง' }, retry());
    const stockMaterials = new StockMaterialService({ db: pool });
    const inDozens = async (name: string) => (await stockMaterials.create(officerUserId, { name, base_unit: { unit_id: dozen.id, whole_number_only: true } }, retry())).stock_material_id;
    const box = await inDozens('ปากกาน้ำเงิน (กล่อง)');
    const { stock_material_id: pens } = await stockMaterials.create(
      officerUserId,
      { name: 'ปากกาน้ำเงิน (แท่ง)', base_unit: { unit_id: pen.id, whole_number_only: true }, alternate_units: [{ unit_id: dozen.id, conversion_factor: '12', whole_number_only: false }] },
      retry()
    );
    const old = await inDozens('ปากกาน้ำเงิน (เก่า)');
    const fresh = await inDozens('ปากกาน้ำเงิน (ใหม่)');
    const discontinued = await inDozens('ปากกาน้ำเงิน (เลิกผลิต)');
    const sachetUnits = (isActive: boolean) => ({
      base_unit: { unit_id: pen.id, whole_number_only: true },
      alternate_units: [{ unit_id: dozen.id, conversion_factor: '12', whole_number_only: false, is_active: isActive }],
    });
    const { stock_material_id: sachet } = await stockMaterials.create(
      officerUserId,
      { name: 'ปากกาน้ำเงิน (ซอง)', base_unit: sachetUnits(true).base_unit, alternate_units: [{ unit_id: dozen.id, conversion_factor: '12', whole_number_only: false }] },
      retry()
    );
    const requestables = new RequestableMaterialService({ db: pool });
    const { requestable_material_id: blue } = await requestables.create(officerUserId, { name: 'ปากกาน้ำเงิน', request_unit_id: dozen.id, whole_number_only: true }, retry());
    for (const [index, stockMaterial] of [box, pens, old, fresh, discontinued, sachet].entries()) {
      await requestables.addCompatibleStockMaterial(officerUserId, blue, { stock_material_id: stockMaterial, expected_version: index + 1 }, retry());
    }
    const openingBalances = new OpeningBalanceService({ db: pool });
    const { opening_balance_id: balanceId } = await openingBalances.create(
      officerUserId,
      {
        as_of_date: '2026-09-30',
        source: 'สมุดคุมวัสดุ',
        lines: [
          { stock_material_id: box, unit_id: dozen.id, quantity: '2' },
          { stock_material_id: pens, unit_id: pen.id, quantity: '30' },
          { stock_material_id: old, unit_id: dozen.id, quantity: '1' },
          { stock_material_id: sachet, unit_id: pen.id, quantity: '24' },
        ],
      },
      retry()
    );
    await openingBalances.confirm(officerUserId, balanceId, { expected_version: 1 }, retry());
    await stockMaterials.inactivate(officerUserId, old, { expected_version: 1 }, retry());
    await stockMaterials.inactivate(officerUserId, discontinued, { expected_version: 1 }, retry());
    const { material_request_id: penRequestId } = await new MaterialRequestService({ db: pool }).create(
      requesterUserId,
      { requested_items: [{ requestable_material_id: blue, requested_quantity: '2' }] },
      retry()
    );
    const penItemId = (await pool.query('SELECT id FROM requested_items WHERE material_request_id = $1', [penRequestId])).rows[0].id;
    await new MaterialRequestDecisionService({ db: pool }).decide(
      officerUserId,
      penRequestId,
      penItemId,
      {
        expected_version: 1,
        outcome: 'ALLOWED',
        planned_allocations: [
          { stock_material_id: box, quantity: '1' },
          { stock_material_id: sachet, quantity: '1' },
        ],
      },
      { mayCancelAs: null, mayDecide: true, mayViewPlan: true, mayIssue: true },
      retry()
    );
    await requestables.endCompatibleStockMaterial(officerUserId, blue, sachet, { expected_version: 7 }, retry());
    await stockMaterials.replaceUnits(officerUserId, sachet, { expected_version: 1, ...sachetUnits(false) }, retry());

    await switchActor(page, context, officerUserId);
    await page.goto(`${targetBaseUrl}/material-requests/${penRequestId}`);
    await page.locator('#material-request-issue-action').click();
    await expect(page).toHaveURL(new RegExp(`/material-requests/${penRequestId}/issue$`));
    // The planned rows, then the unplanned ones that hold stock by name; (ใหม่) and (เลิกผลิต) hold none and are not shown.
    const rows = page.locator('[data-testid^="issue-row-0-"]');
    await expect(rows.locator('td:first-child')).toHaveText(['ปากกาน้ำเงิน (กล่อง)', 'ปากกาน้ำเงิน (ซอง) (เลิกแล้ว)', 'ปากกาน้ำเงิน (เก่า) (หยุดใช้)', 'ปากกาน้ำเงิน (แท่ง)']);
    // (ซอง), with no Request Unit left, is shown with no field (#307 review P1).
    await expect(page.locator('[data-testid="issue-row-0-1"] td')).toHaveText(['ปากกาน้ำเงิน (ซอง) (เลิกแล้ว)', '1 โหล', 'คงเหลือ 24 แท่ง', '']);
    await expect(page.locator('[data-testid="issue-row-0-3"] td').nth(1)).toHaveText('-');
    await expect(page.locator('[data-testid="issue-row-0-3"] td').nth(2)).toHaveText('คงเหลือ 30 แท่ง');
    await expect(page.locator('#issue-unit-0-0 option')).toHaveText(['โหล']);
    await expect(page.locator('#issue-unit-0-3 option')).toHaveText(['โหล', 'แท่ง']);
    await expect(page.locator('#issue-unit-0-3 option:checked')).toHaveText('โหล');

    // In แท่ง: 5 แท่ง is not a number of โหล within four places, 6 แท่ง is half a โหล, and 12 แท่ง is 1 โหล.
    await page.locator('#issue-unit-0-3').selectOption({ label: 'แท่ง' });
    const pensQuantity = page.locator('#issue-quantity-0-3');
    const conversion = page.locator('[data-testid="issue-row-conversion-0-3"]');
    const total = page.locator('[data-testid="issue-item-total-0"]');
    // What is not a decimal of at most four places says nothing under its row, and the total says so as in the Request Unit.
    await pensQuantity.fill('abc');
    await expect(total).toHaveText('จำนวนที่กรอกไม่ใช่ตัวเลขทศนิยมไม่เกิน 4 ตำแหน่ง');
    await expect(conversion).toHaveCount(0);
    await pensQuantity.fill('5');
    await expect(conversion).toHaveText('ไม่ลงตัวเป็นโหลในทศนิยม 4 ตำแหน่ง');
    await expect(total).toHaveText('มีแถวที่ไม่ลงตัวเป็นโหลในทศนิยม 4 ตำแหน่ง');
    // Its summary shows what was typed, with no figure in โหล, and goes back to the entry as it was.
    await page.locator('#material-issue-review').click();
    await expect(page.locator('[data-testid="issue-summary-line-0"] td')).toHaveText(['ปากกาน้ำเงิน', 'ปากกาน้ำเงิน (แท่ง) จ่ายต่างจากแผน', '5 แท่ง']);
    await page.locator('#material-issue-cancel').click();
    await expect(page.locator('#issue-unit-0-3 option:checked')).toHaveText('แท่ง');
    await pensQuantity.fill('6');
    await expect(conversion).toHaveText('= 0.5 โหล — ต้องเป็นจำนวนเต็มโหล');
    await expect(total).toHaveText('รวมที่จ่ายครั้งนี้ 0.5 จากค้างจ่าย 2 โหล');
    await pensQuantity.fill('12');
    await expect(conversion).toHaveText('= 1 โหล');
    // A row in the Request Unit says nothing under it, a fraction of a โหล too: the API refuses it (#307 review S2, R13).
    await page.locator('#issue-quantity-0-0').fill('0.5');
    await expect(total).toHaveText('รวมที่จ่ายครั้งนี้ 1.5 จากค้างจ่าย 2 โหล');
    await expect(page.locator('[data-testid="issue-row-conversion-0-0"]')).toHaveCount(0);
    await page.locator('#issue-quantity-0-0').fill('1');
    await expect(total).toHaveText('รวมที่จ่ายครั้งนี้ 2 จากค้างจ่าย 2 โหล');
    await expect(page.locator('[data-testid="issue-row-conversion-0-0"]')).toHaveCount(0);

    await page.locator('#material-issue-review').click();
    await expect(page.locator('[data-testid="issue-summary-line-0"] td')).toHaveText(['ปากกาน้ำเงิน', 'ปากกาน้ำเงิน (กล่อง)', '1 โหล']);
    await expect(page.locator('[data-testid="issue-summary-off-plan-0"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="issue-summary-line-1"] td')).toHaveText(['ปากกาน้ำเงิน', 'ปากกาน้ำเงิน (แท่ง) จ่ายต่างจากแผน', '12 แท่ง (= 1 โหล)']);
    await page.locator('#material-issue-submit').click();

    await expect(page).toHaveURL(new RegExp(`/material-requests/${penRequestId}$`));
    await expect(page.locator('#material-request-state')).toHaveText('จ่ายเสร็จแล้ว');
    await expect(page.locator('[data-testid="requested-item-issued-0"]')).toHaveText('จ่ายแล้ว 2 โหล\nค้างจ่าย 0 โหล');
    const issueNumber = (await pool.query('SELECT issue_number::text FROM material_issues WHERE material_request_id = $1', [penRequestId])).rows[0].issue_number;
    await expect(page.locator(`[data-testid="material-request-issue-line-${issueNumber}-1"] td`)).toHaveText(['ปากกาน้ำเงิน', 'ปากกาน้ำเงิน (แท่ง) จ่ายต่างจากแผน', '12 แท่ง']);
    await expect(page.locator(`[data-testid="material-request-issue-line-${issueNumber}-0"] td`)).toHaveText(['ปากกาน้ำเงิน', 'ปากกาน้ำเงิน (กล่อง)', '1 โหล']);
    await expect(page.locator(`[data-testid="material-request-issue-line-off-plan-${issueNumber}-0"]`)).toHaveCount(0);
  });

  // The fixture of T7.1 and T7.2, built once by whichever runs first, so each journey can run alone: เทปใส (คลัง)
  // received 10 ม้วน on a Material Receipt, and เทปกาว (คลัง), opened at 10 ม้วน beside 1 ม้วน of เทปผ้า (คลัง), each
  // with 4 ม้วน handed over.
  let tapes: Promise<{ clear: string; glue: string; receiptId: string; balanceId: string }> | undefined;
  const tapeFixture = () => (tapes ??= buildTapes());
  const buildTapes = async () => {
    // Through the services, one Material Request handing over both.
    const retry = () => ({ retryToken: crypto.randomUUID() });
    const roll = await new CatalogListService({ db: pool }).add(officerUserId, 'unit', { name: 'ม้วน' }, retry());
    const stockMaterials = new StockMaterialService({ db: pool });
    const tapeStock = async (name: string) => (await stockMaterials.create(officerUserId, { name, base_unit: { unit_id: roll.id } }, retry())).stock_material_id;
    const clear = await tapeStock('เทปใส (คลัง)');
    const glue = await tapeStock('เทปกาว (คลัง)');
    const cloth = await tapeStock('เทปผ้า (คลัง)');
    const receipts = new MaterialReceiptService({ db: pool });
    const { material_receipt_id: receiptId } = await receipts.create(officerUserId, { received_date: '2026-11-01', lines: [{ stock_material_id: clear, unit_id: roll.id, quantity: '10' }] }, retry());
    await receipts.confirm(officerUserId, receiptId, { expected_version: 1 }, retry());
    const openingBalances = new OpeningBalanceService({ db: pool });
    const { opening_balance_id: balanceId } = await openingBalances.create(
      officerUserId,
      {
        as_of_date: '2026-09-30',
        source: 'สมุดคุมวัสดุ',
        lines: [
          { stock_material_id: glue, unit_id: roll.id, quantity: '10' },
          { stock_material_id: cloth, unit_id: roll.id, quantity: '1' },
        ],
      },
      retry()
    );
    await openingBalances.confirm(officerUserId, balanceId, { expected_version: 1 }, retry());
    const requestables = new RequestableMaterialService({ db: pool });
    const tapeRequestable = async (name: string, stockMaterial: string) => {
      const { requestable_material_id: id } = await requestables.create(officerUserId, { name, request_unit_id: roll.id }, retry());
      await requestables.addCompatibleStockMaterial(officerUserId, id, { stock_material_id: stockMaterial, expected_version: 1 }, retry());
      return id;
    };
    const clearTape = await tapeRequestable('เทปใส', clear);
    const glueTape = await tapeRequestable('เทปกาว', glue);
    const { material_request_id: tapeRequestId } = await new MaterialRequestService({ db: pool }).create(
      requesterUserId,
      {
        requested_items: [
          { requestable_material_id: clearTape, requested_quantity: '4' },
          { requestable_material_id: glueTape, requested_quantity: '4' },
        ],
      },
      retry()
    );
    const tapeItems = (await pool.query('SELECT id FROM requested_items WHERE material_request_id = $1 ORDER BY position', [tapeRequestId])).rows.map(({ id }) => id as string);
    for (const [index, stockMaterial] of [clear, glue].entries()) {
      await new MaterialRequestDecisionService({ db: pool }).decide(
        officerUserId,
        tapeRequestId,
        tapeItems[index],
        { expected_version: index + 1, outcome: 'ALLOWED', planned_allocations: [{ stock_material_id: stockMaterial, quantity: '4' }] },
        { mayCancelAs: null, mayDecide: true, mayViewPlan: true, mayIssue: true },
        retry()
      );
    }
    await new MaterialIssueService({ db: pool }).record(
      officerUserId,
      tapeRequestId,
      {
        expected_version: 3,
        issue_date: bangkokToday(),
        lines: [
          { requested_item_id: tapeItems[0], stock_material_id: clear, quantity: '4' },
          { requested_item_id: tapeItems[1], stock_material_id: glue, quantity: '4' },
        ],
      },
      retry()
    );
    return { clear, glue, receiptId, balanceId };
  };

  // F013-T10 (#341 SQ2): the quantity, which the Material Issue refused until then, is corrected.
  test('Journey F012-T8.1 (J3): after a Material Issue, the Supply Officer moves the ยอด ณ วันที่ of the Opening Balance of that Stock Material onto the Issue Date and is refused with a link to the Issue Number, which opens the Material Issue page; a line added for a Stock Material a Material Receipt holds links its Material Receipt alone; the quantity corrected with the ยอด ณ วันที่ as it was is saved and moves คงเหลือ', async ({
    page,
    context,
  }) => {
    const { clear, glue, receiptId: tapeReceiptId, balanceId: tapeBalanceId } = await tapeFixture();
    const glueIssue = (
      await pool.query(
        `SELECT mi.id, mi.issue_number::text AS issue_number FROM material_issues mi JOIN material_issue_lines l ON l.material_issue_id = mi.id WHERE l.stock_material_id = $1`,
        [glue]
      )
    ).rows[0];
    const receiptNumber = (await pool.query('SELECT receipt_number::text FROM material_receipts WHERE id = $1', [tapeReceiptId])).rows[0].receipt_number;

    await switchActor(page, context, officerUserId);
    await page.goto(`${targetBaseUrl}/opening-balances/${tapeBalanceId}/correct`);
    // เทปกาว (คลัง), 4 ม้วน of it handed over today, counted 12 ม้วน as of today; เทปใส (คลัง), which a Material Receipt
    // holds and a Material Issue handed out, added as a third line.
    await page.locator('#opening-balance-as-of-date').fill(bangkokToday());
    await page.locator('#opening-balance-line-0-quantity').fill('12');
    await page.locator('#opening-balance-stock-material-search').fill('เทปใส (คลัง)');
    await page.locator('#opening-balance-stock-material-search-submit').click();
    await page.locator(`[data-testid="opening-balance-choose-${clear}"]`).click();
    await page.locator('#opening-balance-line-2-quantity').fill('1');
    await page.locator('#opening-balance-correction-reason').fill('นับเทปกาวใหม่');
    await page.locator('#opening-balance-correction-submit').click();

    const problems = page.locator('[data-testid="opening-balance-correction-problems"] li');
    await expect(problems).toHaveCount(2);
    await expect(problems.nth(0)).toContainText('รายการที่ 1: ');
    await expect(problems.nth(0).locator('a')).toHaveText([`เลขที่จ่าย ${glueIssue.issue_number}`]);
    // What holds เทปใส (คลัง) is its Material Receipt: no Issue link.
    await expect(problems.nth(1)).toContainText('รายการที่ 3: ');
    await expect(problems.nth(1).locator('a')).toHaveText([`เลขที่รับ ${receiptNumber}`]);

    await problems.nth(0).getByRole('link', { name: `เลขที่จ่าย ${glueIssue.issue_number}` }).click();
    await expect(page.getByRole('heading', { level: 1, name: `การจ่ายวัสดุ เลขที่จ่าย ${glueIssue.issue_number}` })).toBeVisible();
    expect(page.url()).toBe(`${targetBaseUrl}/material-issues/${glueIssue.id}`);

    // Nothing was written: the Opening Balance still counts 10 ม้วน of เทปกาว (คลัง), and only two lines.
    const lines = (await pool.query('SELECT trim_scale(quantity)::text AS quantity FROM opening_balance_lines WHERE opening_balance_id = $1 ORDER BY position', [tapeBalanceId])).rows;
    expect(lines.map(({ quantity }) => quantity)).toEqual(['10', '1']);

    // With the ยอด ณ วันที่ as it was, 12 ม้วน is saved: คงเหลือ is 12 less the 4 handed over.
    await page.goto(`${targetBaseUrl}/opening-balances/${tapeBalanceId}`);
    await page.locator('#opening-balance-correct-action').click();
    await expect(page.locator('#opening-balance-as-of-date')).toHaveValue('2026-09-30');
    await page.locator('#opening-balance-line-0-quantity').fill('12');
    await page.locator('#opening-balance-correction-reason').fill('นับเทปกาวใหม่');
    await page.locator('#opening-balance-correction-submit').click();
    await expect(page).toHaveURL(`${targetBaseUrl}/opening-balances/${tapeBalanceId}`);
    await expect(page.locator('[data-testid="opening-balance-line-0"]')).toContainText('+12 ม้วน (12 ม้วน × 1) ณ 30 กันยายน 2569');
    await page.goto(`${targetBaseUrl}/stock-materials/${glue}`);
    await expect(page.locator('[data-testid="stock-material-current-stock"]')).toHaveText('8 ม้วน');

    // Journey F012-T7.2 reads the fixture with 10 ม้วน, whether it runs after this one or alone.
    await page.goto(`${targetBaseUrl}/opening-balances/${tapeBalanceId}/correct`);
    await page.locator('#opening-balance-line-0-quantity').fill('10');
    await page.locator('#opening-balance-correction-reason').fill('นับเทปกาวถูกแล้วแต่แรก');
    await page.locator('#opening-balance-correction-submit').click();
    await expect(page).toHaveURL(`${targetBaseUrl}/opening-balances/${tapeBalanceId}`);
  });

  test('Journey F012-T7.1 (J3): after a Material Issue, the Supply Officer voids the Material Receipt whose stock was handed out and is refused with each Stock Material\'s คงเหลือ and the shortfall; the Material Receipt stays รับแล้ว', async ({
    page,
    context,
  }) => {
    const { clear, receiptId: tapeReceiptId } = await tapeFixture();

    await switchActor(page, context, officerUserId);
    await page.goto(`${targetBaseUrl}/material-receipts/${tapeReceiptId}`);
    await page.locator('#material-receipt-void-action').click();
    await page.locator('#material-receipt-void-reason').fill('ไม่ได้รับจริง');
    await page.locator('#material-receipt-void-submit').click();
    await expect(page.locator('[data-testid="material-receipt-void-shortfalls"] li')).toHaveText(['เทปใส (คลัง): คงเหลือ 6 ม้วน (ขาดอีก 4 ม้วน)']);

    // Nothing was written: read again, it is still รับแล้ว and offers its void.
    await page.reload();
    await expect(page.locator('#material-receipt-void-action')).toBeVisible();
    await page.goto(`${targetBaseUrl}/stock-materials/${clear}`);
    await expect(page.locator('#stock-movement-table tbody tr')).toHaveCount(2);
  });

  test('Journey F012-T7.2: the Receipt Correction form, the Opening Balance\'s void and its correction form refuse what would take more than คงเหลือ, naming the Stock Material with คงเหลือ and the shortfall', async ({ page, context }) => {
    const { receiptId: tapeReceiptId, balanceId: tapeBalanceId } = await tapeFixture();
    await switchActor(page, context, officerUserId);

    // Any other refusal shows as before, with no list: a correction that changes nothing.
    await page.goto(`${targetBaseUrl}/material-receipts/${tapeReceiptId}/correct`);
    await page.locator('#material-receipt-correction-reason').fill('นับเทปใสผิด');
    await page.locator('#material-receipt-correction-submit').click();
    await expect(page.locator('[data-testid="material-receipt-correction-form-error"]')).toContainText('This Receipt Correction changes nothing');
    await expect(page.locator('[data-testid="material-receipt-correction-shortfalls"]')).toHaveCount(0);

    // A Receipt Correction lowering เทปใส (คลัง) to 3 ม้วน, below the 4 handed over.
    await page.locator('#material-receipt-line-0-quantity').fill('3');
    await page.locator('#material-receipt-correction-submit').click();
    await expect(page.locator('[data-testid="material-receipt-correction-shortfalls"] li')).toHaveText(['เทปใส (คลัง): คงเหลือ 6 ม้วน (ขาดอีก 1 ม้วน)']);

    // The void of the whole Opening Balance: เทปกาว (คลัง) is short, เทปผ้า (คลัง), with nothing handed over, is not.
    await page.goto(`${targetBaseUrl}/opening-balances/${tapeBalanceId}`);
    await page.locator('#opening-balance-void-action').click();
    await page.locator('#opening-balance-void-reason').fill('นับซ้ำ');
    await page.locator('#opening-balance-void-submit').click();
    await expect(page.locator('[data-testid="opening-balance-void-shortfalls"] li')).toHaveText(['เทปกาว (คลัง): คงเหลือ 6 ม้วน (ขาดอีก 4 ม้วน)']);

    // A correction voiding the line of เทปกาว (คลัง) alone (Q14).
    await page.goto(`${targetBaseUrl}/opening-balances/${tapeBalanceId}/correct`);
    await page.locator('#opening-balance-line-0-void').click();
    await page.locator('#opening-balance-correction-reason').fill('เทปกาวนับผิดใบ');
    await page.locator('#opening-balance-correction-submit').click();
    await expect(page.locator('[data-testid="opening-balance-correction-shortfalls"] li')).toHaveText(['เทปกาว (คลัง): คงเหลือ 6 ม้วน (ขาดอีก 4 ม้วน)']);
  });
});
