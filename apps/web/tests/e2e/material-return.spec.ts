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
import { signOutAfterRead } from './support/sign-out.ts';
import { delaySessionCheck, endSessionDelay } from './support/session-check.ts';
import { repositoryProxyConfig } from '../../vite.config.ts';

const { Pool } = pg;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const webRoot = path.resolve(__dirname, '../..');
const migrationFolder = path.resolve(__dirname, '../../../../packages/db/src/migrations');

// Feature 013 (#332, Seam B). F013-T1 (#333 R12): Journey J1 starts: a Supply Officer issues material, opens
// "รับคืนวัสดุ", is refused a Material Return beyond what may still come back on its lines, records one with a ใช้ต่อได้
// and a ใช้ต่อไม่ได้ line, sees คืนแล้ว beside an unchanged จ่ายแล้ว and คงเหลือ rise by the ใช้ต่อได้ part only, with
// "รับคืนวัสดุ" among the movements; the Requester sees คืนแล้ว and what came back, and no "รับคืนวัสดุ". It ends with an
// Unusable line not yet replaced, for T5 (#332 breakdown). Journey F013-T1.3 walks the form's and the page's own states,
// and F013-T1.4 its read, its token, a lost grant and a lost session.
test.describe.serial('Material Return journeys: Real SPA -> Composed API -> PostgreSQL (Seam B)', () => {
  let container: StartedPostgreSqlContainer;
  let pool: pg.Pool;
  let fastifyApp: FastifyInstance;
  let viteServer: ViteDevServer;
  let targetBaseUrl: string;
  let sessionService: SessionService;

  let officerUserId: string;
  let requesterUserId: string;
  // The Requester's Material Request of 4 รีม of กระดาษ A4, ให้จ่าย in full from กระดาษ A4 (คลัง), which holds 10 รีม.
  let requestId: string;
  let requestNumber: string;
  let storeId: string;
  let reamId: string;
  let packId: string;
  let itemId: string;
  // A Material Request of กระดาษ A4 still Pending, with nothing handed out.
  let pendingId: string;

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
      cookieSecret: 'test-secret-at-least-32-chars-long-material-return-e2e',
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
    officerUserId = await createUser('officer_return', 'SUPPLY_OFFICER');
    requesterUserId = await createUser('requester_return', 'REQUESTER');

    const retry = () => ({ retryToken: crypto.randomUUID() });
    const ream = await new CatalogListService({ db: pool }).add(officerUserId, 'unit', { name: 'รีม' }, retry());
    const requestables = new RequestableMaterialService({ db: pool });
    const stockMaterials = new StockMaterialService({ db: pool });
    // ห่อ is half a รีม, so that a row in it may not come out in รีม within four places.
    const pack = await new CatalogListService({ db: pool }).add(officerUserId, 'unit', { name: 'ห่อ' }, retry());
    reamId = ream.id;
    packId = pack.id;
    ({ stock_material_id: storeId } = await stockMaterials.create(
      officerUserId,
      { name: 'กระดาษ A4 (คลัง)', base_unit: { unit_id: ream.id, whole_number_only: false }, alternate_units: [{ unit_id: pack.id, conversion_factor: '0.5', whole_number_only: false }] },
      retry()
    ));
    // Counted in fractions of a รีม, so that half of one may come back.
    const { requestable_material_id: paper } = await requestables.create(officerUserId, { name: 'กระดาษ A4', request_unit_id: ream.id, whole_number_only: false }, retry());
    await requestables.addCompatibleStockMaterial(officerUserId, paper, { stock_material_id: storeId, expected_version: 1 }, retry());

    const openingBalances = new OpeningBalanceService({ db: pool });
    const { opening_balance_id: openingBalanceId } = await openingBalances.create(
      officerUserId,
      { as_of_date: '2026-09-30', source: 'สมุดคุมวัสดุ', lines: [{ stock_material_id: storeId, unit_id: ream.id, quantity: '10' }] },
      retry()
    );
    await openingBalances.confirm(officerUserId, openingBalanceId, { expected_version: 1 }, retry());

    ({ material_request_id: requestId, request_number: requestNumber } = await new MaterialRequestService({ db: pool }).create(
      requesterUserId,
      { requested_items: [{ requestable_material_id: paper, requested_quantity: '4' }] },
      retry()
    ));
    ({ material_request_id: pendingId } = await new MaterialRequestService({ db: pool }).create(
      requesterUserId,
      { requested_items: [{ requestable_material_id: paper, requested_quantity: '1' }] },
      retry()
    ));
    itemId = (await pool.query('SELECT id FROM requested_items WHERE material_request_id = $1', [requestId])).rows[0].id;
    await new MaterialRequestDecisionService({ db: pool }).decide(
      officerUserId,
      requestId,
      itemId,
      { expected_version: 1, outcome: 'ALLOWED', planned_allocations: [{ stock_material_id: storeId, quantity: '4' }] },
      { mayCancelAs: null, mayDecide: true, mayViewPlan: true, mayIssue: true },
      retry()
    );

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
  // The Thai calendar day now, which the form fills in as วันที่รับคืน (#332 Q6).
  const bangkokToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok' }).format(new Date());

  test('Journey F013-T1.1 (J1): a Supply Officer issues 3 รีม, is refused a Material Return beyond what may still come back on its lines, records 1 รีม ใช้ต่อได้ and 0.5 รีม ใช้ต่อไม่ได้, and sees คืนแล้ว 1.5 รีม beside an unchanged จ่ายแล้ว and คงเหลือ rise by 1 รีม with "รับคืนวัสดุ" among the movements', async ({
    page,
    context,
  }) => {
    await loginAs(context, officerUserId);
    // Nothing is sent before "ยืนยันการรับคืน" (#332 story 9).
    const writes: string[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && request.url().includes('/material-returns')) {
        writes.push(request.url());
      }
    });

    // Nothing handed out yet: คืนแล้ว 0 and no "รับคืนวัสดุ".
    await page.goto(`${targetBaseUrl}/material-requests/${requestId}?from=all`);
    await expect(page.getByRole('heading', { level: 1, name: `คำขอเบิก เลขที่คำขอ ${requestNumber}` })).toBeVisible();
    await expect(page.locator('[data-testid="requested-item-returned-0"]')).toHaveText('คืนแล้ว 0 รีม');
    await expect(page.locator('#material-request-return-action')).toHaveCount(0);
    await expect(page.locator('#material-request-returns')).toHaveCount(0);

    // The Supply Officer issues 3 of the 4 รีม.
    await page.locator('#material-request-issue-action').click();
    await page.locator('#issue-quantity-0-0').fill('3');
    await page.locator('#material-issue-review').click();
    await page.locator('#material-issue-submit').click();
    await expect(page).toHaveURL(new RegExp(`/material-requests/${requestId}\\?from=all$`));
    await expect(page.locator('[data-testid="requested-item-issued-0"]')).toHaveText('จ่ายแล้ว 3 รีม\nค้างจ่าย 1 รีม');
    await expect(page.locator('#material-request-return-action')).toHaveText('รับคืนวัสดุ');
    await page.locator('#material-request-return-action').click();

    await expect(page).toHaveURL(new RegExp(`/material-requests/${requestId}/return\\?from=all$`));
    await expect(page.getByRole('heading', { level: 1, name: `รับคืนวัสดุ เลขที่คำขอ ${requestNumber}` })).toBeVisible();
    await expect(page.locator('[data-testid="return-issue-line-0"] h2')).toHaveText('เลขที่จ่าย 1: กระดาษ A4 (คลัง)');
    const facts = page.locator('[data-testid="return-issue-line-facts-0"]');
    await expect(facts).toContainText('รายการที่ขอ กระดาษ A4');
    await expect(facts).toContainText('จ่ายไป 3 รีม (3 รีม)');
    await expect(facts).toContainText('คืนได้อีก 3 รีม');
    await expect(page.locator('[data-testid="return-row-0-usable"] td').first()).toHaveText('ใช้ต่อได้');
    await expect(page.locator('[data-testid="return-row-0-unusable"] td').first()).toHaveText('ใช้ต่อไม่ได้');
    await expect(page.locator('#return-unit-0-usable option:checked')).toHaveText('รีม');
    await expect(page.locator('#material-return-date')).toHaveValue(bangkokToday());
    await expect(page.locator('#material-return-none, #material-return-entry-error, [data-testid="material-return-entry-problems"], #material-return-form')).toHaveCount(0);

    // The running total counts both rows against what may still come back.
    await page.locator('#return-quantity-0-usable').fill('3');
    await page.locator('#return-quantity-0-unusable').fill('1');
    await expect(page.locator('[data-testid="return-issue-line-total-0"]')).toHaveText('รวมรับคืนครั้งนี้ 4 จากที่คืนได้ 3 รีม — เกินจำนวนที่คืนได้');
    await page.locator('#material-return-review').click();
    await expect(page.locator('#material-return-entry')).toHaveCount(0);
    await expect(page.locator('[data-testid="return-summary-line-0"] td')).toHaveText(['เลขที่จ่าย 1', 'กระดาษ A4 (คลัง)', 'ใช้ต่อได้', '3 รีม']);
    await expect(page.locator('[data-testid="return-summary-line-1"] td')).toHaveText(['เลขที่จ่าย 1', 'กระดาษ A4 (คลัง)', 'ใช้ต่อไม่ได้', '1 รีม']);
    expect(writes).toEqual([]);
    await page.locator('#material-return-submit').click();
    // The server refuses it on both lines, naming what may still come back (#333 SQ2).
    await expect(page.locator('[data-testid="return-summary-problems-0"]')).toHaveText('เกินจำนวนที่คืนได้ 3 รีม');
    await expect(page.locator('[data-testid="return-summary-problems-1"]')).toHaveText('เกินจำนวนที่คืนได้ 3 รีม');
    await expect(page.locator('[data-testid="material-return-problems"]')).toHaveCount(0);
    expect(writes).toHaveLength(1);
    await page.getByRole('button', { name: 'แก้ไข' }).click();
    await expect(page.locator('[data-testid="return-row-problems-0-usable"]')).toHaveText('เกินจำนวนที่คืนได้ 3 รีม');
    await expect(page.locator('[data-testid="material-return-entry-problems"]')).toHaveCount(0);

    await page.locator('#return-quantity-0-usable').fill('1');
    await page.locator('#return-quantity-0-unusable').fill('0.5');
    await expect(page.locator('[data-testid="return-issue-line-total-0"]')).toHaveText('รวมรับคืนครั้งนี้ 1.5 จากที่คืนได้ 3 รีม');
    await page.locator('#material-return-returned-by').fill('สมชาย ฝ่ายธุรการ');
    await page.locator('#material-return-review').click();
    await expect(page.locator('#material-return-summary-returned-by')).toHaveText('สมชาย ฝ่ายธุรการ');
    await expect(page.locator('#material-return-summary tbody tr')).toHaveCount(2);
    await page.locator('#material-return-submit').click();

    // Saved, it returns to the Material Request page: คืนแล้ว apart from an unchanged จ่ายแล้ว and state (MRQ-38, MRQ-39).
    await expect(page).toHaveURL(new RegExp(`/material-requests/${requestId}\\?from=all$`));
    expect(writes).toHaveLength(2);
    await expect(page.locator('#material-request-state')).toHaveText('จ่ายบางส่วน');
    await expect(page.locator('[data-testid="requested-item-issued-0"]')).toHaveText('จ่ายแล้ว 3 รีม\nค้างจ่าย 1 รีม');
    await expect(page.locator('[data-testid="requested-item-returned-0"]')).toHaveText('คืนแล้ว 1.5 รีม');
    await expect(page.locator('[data-testid="material-request-return-facts-1"]')).toContainText('ผู้นำมาคืน สมชาย ฝ่ายธุรการ');
    await expect(page.locator('[data-testid="material-request-return-line-1-0"] td')).toHaveText(['กระดาษ A4', 'กระดาษ A4 (คลัง)', 'ใช้ต่อได้', '1 รีม']);
    await expect(page.locator('[data-testid="material-request-return-line-1-1"] td')).toHaveText(['กระดาษ A4', 'กระดาษ A4 (คลัง)', 'ใช้ต่อไม่ได้', '0.5 รีม']);
    const returned = page.locator('#material-request-history li', { hasText: 'เลขที่รับคืน 1' });
    await expect(returned).toContainText('รับคืนวัสดุ');
    await expect(returned).toContainText('รายการที่ขอ: กระดาษ A4');
    // Only a Material Return's entry names a Return Number, and this one has no note.
    await expect(page.locator('#material-request-history li', { hasText: 'เลขที่รับคืน' })).toHaveCount(1);
    await expect(page.locator('[data-testid="material-request-return-1"]')).not.toContainText('หมายเหตุ');

    // คงเหลือ rose by the ใช้ต่อได้ part alone, and the movement names the Return Number with no link until T2 (#332 Q30).
    await page.goto(`${targetBaseUrl}/stock-materials/${storeId}`);
    await expect(page.locator('[data-testid="stock-material-current-stock"]')).toContainText('8 รีม');
    const movement = page.locator('#stock-movement-table tbody tr', { hasText: 'เลขที่รับคืน 1' });
    await expect(movement).toContainText('รับคืนวัสดุ');
    await expect(movement).toContainText('1 รีม');
    await expect(movement.getByRole('link')).toHaveCount(0);
    await expect(page.locator('#stock-movement-table tbody tr', { hasText: 'เลขที่รับคืน' })).toHaveCount(1);
  });

  test('Journey F013-T1.2 (J1): the Requester sees คืนแล้ว and what came back, ใช้ต่อได้ or not, with no stock figure, and no "รับคืนวัสดุ"; the return form fails closed', async ({ page, context }) => {
    await loginAs(context, requesterUserId);
    await page.goto(`${targetBaseUrl}/my-material-requests`);
    await page.locator(`[data-testid="material-request-row-${requestId}"]`).getByRole('link', { name: requestNumber }).click();

    await expect(page.getByRole('heading', { level: 1, name: `คำขอเบิก เลขที่คำขอ ${requestNumber}` })).toBeVisible();
    await expect(page.locator('[data-testid="requested-item-issued-0"]')).toHaveText('จ่ายแล้ว 3 รีม\nค้างจ่าย 1 รีม');
    await expect(page.locator('[data-testid="requested-item-returned-0"]')).toHaveText('คืนแล้ว 1.5 รีม');
    await expect(page.locator('[data-testid="material-request-return-line-1-0"] td')).toHaveText(['กระดาษ A4', 'กระดาษ A4 (คลัง)', 'ใช้ต่อได้', '1 รีม']);
    await expect(page.locator('[data-testid="material-request-return-line-1-1"] td')).toHaveText(['กระดาษ A4', 'กระดาษ A4 (คลัง)', 'ใช้ต่อไม่ได้', '0.5 รีม']);
    await expect(page.locator('#material-request-history li', { hasText: 'เลขที่รับคืน 1' })).toContainText('รับคืนวัสดุ');
    await expect(page.locator('main')).not.toContainText('คงเหลือ');
    await expect(page.locator('#material-request-return-action')).toHaveCount(0);

    await page.goto(`${targetBaseUrl}/material-requests/${requestId}/return`);
    await expect(page.locator('#material-return-error')).toHaveText('คุณไม่มีสิทธิ์รับคืนวัสดุ (403 Forbidden)');
    await expect(page.locator('#material-return-entry')).toHaveCount(0);
  });

  test('Journey F013-T1.3: the return form stops an empty entry and an empty วันที่รับคืน, says when a row is no decimal or does not come out in รีม, takes a row in ห่อ and, refused it once ห่อ goes Inactive, reads the form again on แก้ไข, shows a refused date above the lines, and returns to the page it came from; the page shows the note to the office alone, a Stock Material gone Inactive as หยุดใช้, and a Material Request with nothing handed out offers nothing to take back', async ({
    page,
    context,
  }) => {
    // The last 1 รีม handed over as 2 ห่อ: its row takes ห่อ first.
    const { version: requestVersion } = (await pool.query('SELECT version FROM material_requests WHERE id = $1', [requestId])).rows[0];
    await new MaterialIssueService({ db: pool }).record(
      officerUserId,
      requestId,
      { expected_version: requestVersion, issue_date: bangkokToday(), lines: [{ requested_item_id: itemId, stock_material_id: storeId, quantity: '2', unit_id: packId }] },
      { retryToken: crypto.randomUUID() }
    );
    await loginAs(context, officerUserId);
    // Opened without ?from=all, it leads back without it.
    await page.goto(`${targetBaseUrl}/material-requests/${requestId}`);
    await page.locator('#material-request-return-action').click();
    await expect(page).toHaveURL(new RegExp(`/material-requests/${requestId}/return$`));
    await expect(page.locator('[data-testid="return-issue-line-facts-0"]')).toContainText('คืนได้อีก 1.5 รีม');
    await expect(page.locator('[data-testid="return-issue-line-1"] h2')).toHaveText('เลขที่จ่าย 2: กระดาษ A4 (คลัง)');
    await expect(page.locator('#return-unit-1-usable option:checked')).toHaveText('ห่อ');

    await page.locator('#material-return-review').click();
    await expect(page.locator('#material-return-entry-error')).toHaveText('กรุณากรอกจำนวนที่รับคืนอย่างน้อยหนึ่งรายการ');
    await page.locator('#return-quantity-0-usable').fill('สอง');
    await expect(page.locator('[data-testid="return-issue-line-total-0"]')).toHaveText('จำนวนที่กรอกไม่ใช่ตัวเลขทศนิยมไม่เกิน 4 ตำแหน่ง');
    await page.locator('#return-unit-0-usable').selectOption({ label: 'ห่อ' });
    await page.locator('#return-quantity-0-usable').fill('0.0001');
    await expect(page.locator('[data-testid="return-issue-line-total-0"]')).toHaveText('มีแถวที่ไม่ลงตัวเป็นรีมในทศนิยม 4 ตำแหน่ง');
    await page.locator('#return-quantity-0-usable').fill('2');
    await expect(page.locator('[data-testid="return-issue-line-total-0"]')).toHaveText('รวมรับคืนครั้งนี้ 1 จากที่คืนได้ 1.5 รีม');
    await expect(page.locator('#return-unit-0-unusable option:checked')).toHaveText('รีม');
    await page.locator('#material-return-date').fill('');
    await page.locator('#material-return-review').click();
    await expect(page.locator('#material-return-entry-error')).toHaveText('กรุณากรอกวันที่รับคืน');

    // A date after today is the server's to refuse: shown above the lines, not on one. A quantity of five places is
    // sent as typed, and refused on its own line, the second sent, with the server's words.
    const tomorrow = new Date(Date.parse(`${bangkokToday()}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    await page.locator('#material-return-date').fill(tomorrow);
    await page.locator('#return-quantity-0-unusable').fill('0.00001');
    await page.locator('#material-return-review').click();
    await expect(page.locator('#material-return-summary-returned-by')).toHaveText('-');
    await expect(page.locator('#material-return-summary-note')).toHaveText('-');
    await expect(page.locator('[data-testid="return-summary-line-0"] td')).toHaveText(['เลขที่จ่าย 1', 'กระดาษ A4 (คลัง)', 'ใช้ต่อได้', '2 ห่อ']);
    await page.locator('#material-return-submit').click();
    await expect(page.locator('[data-testid="material-return-problems"]')).toHaveText(`return_date must not be after today (${bangkokToday()}, Asia/Bangkok)`);
    await expect(page.locator('[data-testid="return-summary-problems-0"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="return-summary-problems-1"]')).toHaveText('lines[1].quantity must have at most four decimal places');
    await page.getByRole('button', { name: 'แก้ไข' }).click();
    await expect(page.locator('[data-testid="material-return-entry-problems"]')).toHaveText(`return_date must not be after today (${bangkokToday()}, Asia/Bangkok)`);
    await expect(page.locator('[data-testid="return-row-problems-0-usable"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="return-row-problems-0-unusable"]')).toHaveText('lines[1].quantity must have at most four decimal places');

    await page.locator('#return-quantity-0-unusable').fill('');
    await page.locator('#material-return-date').fill(bangkokToday());
    await page.locator('#material-return-note').fill('กระดาษเปียกบางส่วน');
    await page.locator('#material-return-review').click();
    await expect(page.locator('#material-return-summary-note')).toHaveText('กระดาษเปียกบางส่วน');

    // ห่อ goes Inactive while the summary is open, which moves no version of the Material Request: the save is refused
    // on its line, and แก้ไข reads the form again, so that ห่อ is no longer offered and the rows take รีม.
    const stockMaterials = new StockMaterialService({ db: pool });
    const versionOf = async () => (await pool.query('SELECT version FROM stock_materials WHERE id = $1', [storeId])).rows[0].version;
    await stockMaterials.replaceUnits(
      officerUserId,
      storeId,
      {
        expected_version: await versionOf(),
        base_unit: { unit_id: reamId, whole_number_only: false },
        alternate_units: [{ unit_id: packId, conversion_factor: '0.5', whole_number_only: false, is_active: false }],
      },
      { retryToken: crypto.randomUUID() }
    );
    await page.locator('#material-return-submit').click();
    await expect(page.locator('[data-testid="return-summary-problems-0"]')).toHaveText('lines[0].unit_id names a Unit that is not active on its Stock Material');
    await page.getByRole('button', { name: 'แก้ไข' }).click();
    await expect(page.locator('#return-unit-0-usable option')).toHaveText(['รีม']);
    await expect(page.locator('#return-unit-0-usable option:checked')).toHaveText('รีม');
    await page.locator('#return-quantity-0-usable').fill('1');
    await page.locator('#material-return-review').click();
    await page.locator('#material-return-submit').click();
    await expect(page).toHaveURL(new RegExp(`/material-requests/${requestId}$`));
    await expect(page.locator('[data-testid="requested-item-returned-0"]')).toHaveText('คืนแล้ว 2.5 รีม');
    await expect(page.locator('[data-testid="material-request-return-2"]')).toContainText('หมายเหตุ: กระดาษเปียกบางส่วน');
    await expect(page.locator('[data-testid="material-request-return-facts-2"]')).toContainText('ผู้นำมาคืน -');
    await expect(page.locator('[data-testid="material-request-return-line-2-0"] td')).toHaveText(['กระดาษ A4', 'กระดาษ A4 (คลัง)', 'ใช้ต่อได้', '1 รีม']);

    // The row handed over in ห่อ takes the Base Unit too. A Stock Material gone Inactive is still taken back, marked
    // หยุดใช้ (Q12).
    await stockMaterials.inactivate(officerUserId, storeId, { expected_version: await versionOf() }, { retryToken: crypto.randomUUID() });
    await page.locator('#material-request-return-action').click();
    await expect(page.locator('[data-testid="return-issue-line-0"] h2')).toHaveText('เลขที่จ่าย 1: กระดาษ A4 (คลัง) (หยุดใช้)');
    await expect(page.locator('#return-unit-1-usable option')).toHaveText(['รีม']);
    await expect(page.locator('#return-unit-1-usable option:checked')).toHaveText('รีม');

    // Nothing handed out: no คืนแล้ว while Pending, no Material Returns, and the form offers nothing.
    await page.goto(`${targetBaseUrl}/material-requests/${pendingId}`);
    await expect(page.locator('[data-testid="requested-item-state-0"]')).toHaveText('รอพิจารณา');
    await expect(page.locator('[data-testid="requested-item-returned-0"]')).toHaveCount(0);
    await expect(page.locator('#material-request-returns, #material-request-return-action')).toHaveCount(0);
    await page.goto(`${targetBaseUrl}/material-requests/${pendingId}/return`);
    await expect(page.locator('#material-return-none')).toHaveText('ยังไม่มีวัสดุที่จ่ายไปให้รับคืน');
    await expect(page.locator('#material-return-entry')).toHaveCount(0);
    // No such Material Request.
    await page.goto(`${targetBaseUrl}/material-requests/${crypto.randomUUID()}/return`);
    await expect(page.locator('#material-return-error')).toHaveText('ไม่พบคำขอเบิกที่ระบุ (404 Not Found)');
    await page.goto(`${targetBaseUrl}/material-requests/abc/return`);
    await expect(page.locator('#material-return-error')).toHaveText('ไม่พบคำขอเบิกที่ระบุ');

    // The Requester reads what came back, without the note.
    await switchActor(page, context, requesterUserId);
    await page.goto(`${targetBaseUrl}/material-requests/${requestId}`);
    await expect(page.locator('[data-testid="material-request-return-line-2-0"] td')).toHaveText(['กระดาษ A4', 'กระดาษ A4 (คลัง)', 'ใช้ต่อได้', '1 รีม']);
    await expect(page.locator('main')).not.toContainText('กระดาษเปียกบางส่วน');
    await expect(page.locator('#material-request-returns')).not.toContainText('หมายเหตุ');
  });

  test('Journey F013-T1.4: the return form says it is loading, says when its read fails, shows its summary once the session\'s token is read, fails closed when the grant goes, and asks for a sign-in when the session goes', async ({
    page,
    context,
  }) => {
    await loginAs(context, officerUserId);
    const isContext = (url: URL) => url.pathname.endsWith(`/material-requests/${requestId}/return-context`);

    // Its read is slow, then fails.
    let answer: () => void = () => undefined;
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    await page.route(isContext, async (route) => {
      await answered;
      await route.fulfill({ status: 500, body: '{}' });
    });
    await page.goto(`${targetBaseUrl}/material-requests/${requestId}/return`);
    await expect(page.getByRole('status')).toHaveText('กำลังโหลดข้อมูลคำขอเบิก...');
    answer();
    await expect(page.locator('#material-return-error')).toHaveText('เกิดข้อผิดพลาดในการโหลดข้อมูลคำขอเบิก');
    await expect(page.getByRole('status')).toHaveCount(0);
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(0);
    await page.unroute(isContext);

    // The summary waits for the session's token: a save sent without it would be refused as if the grant were gone (#135).
    await delaySessionCheck(page);
    await page.goto(`${targetBaseUrl}/material-requests/${requestId}/return`);
    await page.locator('#return-quantity-0-usable').fill('0.1');
    await page.locator('#material-return-review').click();
    await expect(page.locator('#material-return-form')).toHaveCount(0);
    await endSessionDelay(page);
    await expect(page.locator('#material-return-form')).toBeVisible();

    // The grant goes while the summary is open: the save is refused, and the form, read again, fails closed.
    await page.goto(`${targetBaseUrl}/material-requests/${requestId}/return`);
    await page.locator('#return-quantity-0-usable').fill('0.1');
    await page.locator('#material-return-review').click();
    await pool.query(`DELETE FROM user_roles WHERE user_id = $1 AND role_id = 'SUPPLY_OFFICER'`, [officerUserId]);
    try {
      await page.locator('#material-return-submit').click();
      await expect(page.locator('#material-return-error')).toHaveText('คุณไม่มีสิทธิ์รับคืนวัสดุ (403 Forbidden)');
      await expect(page.locator('#material-return-form')).toHaveCount(0);
      await expect(page.getByRole('heading', { level: 1 })).toHaveCount(0);
    } finally {
      await pool.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'SUPPLY_OFFICER')`, [officerUserId]);
    }

    // The session goes while the summary is open: the save is refused, and the form, read again, asks for a sign-in.
    await page.goto(`${targetBaseUrl}/material-requests/${requestId}/return`);
    await page.locator('#return-quantity-0-usable').fill('0.1');
    await page.locator('#material-return-review').click();
    await signOutAfterRead(page.locator('#material-return-submit'));
    await page.locator('#material-return-submit').click();
    await expect(page).toHaveURL(/\/login$/);
  });
});
