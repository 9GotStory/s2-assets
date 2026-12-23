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
import { MaterialReturnService } from '../../../api/src/services/material-return.service.ts';
import { MaterialReceiptService } from '../../../api/src/services/material-receipt.service.ts';
import { ReplacementService } from '../../../api/src/services/replacement.service.ts';
import { StockAdjustmentService } from '../../../api/src/services/stock-adjustment.service.ts';
import { holdRead } from './support/held-read.ts';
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
// and F013-T1.4 its read, its token, a lost grant and a lost session. F013-T2 (#334, start decision SQ1): J1 continues
// from the Material Issue's "รับคืนวัสดุ" to the new Material Return's page, the "รับคืนวัสดุ" list and the movement's
// link; the Requester gets no link; Journey F013-T2.1 is the Administrator's and the Read-only User's view, and F013-T2.2
// the list's and the page's own states. F013-T3 (#335, start decision SQ3): Journey J3 starts in F013-T3.1, a Material
// Return without a Material Request from the list to its page, the list row and คงเหลือ; it ends on a Stock Material with
// stock, for T8. F013-T3.2 is the form's own refusals and an Opening Balance confirmation the Material Return holds;
// F013-T2.1 gains the Administrator's view of both. F013-T3.3 walks the form's own states (decision 7577898372). F013-T4
// (#336, start decision SQ3): F013-T4.1 voids a Material Return, refused below nothing, then a line, then the rest, and
// reads ยกเลิกแล้ว on its page, the list and the Material Request page; J2 voids one from T6 on. F013-T5 (#337, start
// decision SQ7): J1 ends in F013-T5.1, a Replacement from the saved notice of a new Material Return; F013-T5.2 replaces
// from Material Return 1 in a Compatible Stock Material, is held from voiding it and voids the Replacement; F013-T5.3
// walks the form's and the page's own states. F013-T8 (#340, start decision SQ3): J3 continues in F013-T8.1, a Stock
// Adjustment ลด from T3.1's Stock Material page to its page, the list row and คงเหลือ; it ends on that Stock Material, for
// T9. F013-T8.2 is the form from the list and its refusals, F013-T8.3 the void, F013-T8.4 the Administrator's and the
// Read-only User's view, and F013-T8.5 the list's, the page's and the form's own states. F013-T9 (#342, start decision
// SQ3): J3 ends in F013-T9.1, a Material Issue of that Stock Material dated yesterday, warned of คงเหลือติดลบย้อนหลัง,
// confirmed, marked on the movement row, its page and the list filter, and cleared by an Issue Date correction; the
// warning's other forms and the Read-only User's view are in negative-running-balance.spec.ts.
test.describe.serial('Material Return journeys: Real SPA -> Composed API -> PostgreSQL (Seam B)', () => {
  let container: StartedPostgreSqlContainer;
  let pool: pg.Pool;
  let fastifyApp: FastifyInstance;
  let viteServer: ViteDevServer;
  let targetBaseUrl: string;
  let sessionService: SessionService;

  let officerUserId: string;
  let requesterUserId: string;
  let adminUserId: string;
  let readonlyUserId: string;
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
    adminUserId = await createUser('admin_return', 'ADMINISTRATOR');
    readonlyUserId = await createUser('readonly_return', 'READ_ONLY');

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
  // Material Returns 1 is J1's (T1.1), 2 is T1.3's, and 3 to 26 ปากกา's (T2.2).
  const returnIdOf = async (returnNumber: string): Promise<string> =>
    (await pool.query('SELECT id FROM material_returns WHERE return_number = $1', [returnNumber])).rows[0].id;
  const THAI_DATE = /^\d{1,2} \S+ \d{4}$/;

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

    // F013-T2 (#334 R7): before any Material Return, "รับคืนวัสดุ" says there is none, with no count.
    await page.goto(`${targetBaseUrl}/material-returns`);
    await expect(page.getByRole('heading', { level: 1, name: 'รับคืนวัสดุ' })).toBeVisible();
    await expect(page.locator('#material-return-list-empty')).toHaveText('ยังไม่มีการรับคืนวัสดุ');
    await expect(page.locator('#material-return-list-table, #material-return-list-count')).toHaveCount(0);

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
    // F013-T2 (#334 R10): its Material Issue's page offers "รับคืนวัสดุ" too, which opens the form of its Material
    // Request (F013-T1.3 opens it from the Material Request page).
    await page.locator('#material-request-issues').getByRole('link', { name: 'เลขที่จ่าย 1' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'การจ่ายวัสดุ เลขที่จ่าย 1' })).toBeVisible();
    await expect(page.locator('#material-issue-return-action')).toHaveText('รับคืนวัสดุ');
    await page.locator('#material-issue-return-action').click();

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

    // F013-T2 (#334 R8, R9): saved, it lands on the new Material Return's page, which offers nothing to change yet.
    await expect(page).toHaveURL(/\/material-returns\/[0-9a-f-]{36}$/);
    expect(writes).toHaveLength(2);
    const returnId = await returnIdOf('1');
    expect(page.url()).toBe(`${targetBaseUrl}/material-returns/${returnId}`);
    await expect(page.getByRole('heading', { level: 1, name: 'รับคืนวัสดุ เลขที่รับคืน 1' })).toBeVisible();
    await expect(page.locator('#material-return-date-fact')).toHaveText(THAI_DATE);
    await expect(page.locator('#material-return-request-link')).toHaveText(`เลขที่คำขอ ${requestNumber}`);
    await expect(page.locator('#material-return-requester')).toHaveText('requester_return');
    await expect(page.locator('#material-return-returned-by-fact')).toHaveText('สมชาย ฝ่ายธุรการ');
    await expect(page.locator('#material-return-note-fact')).toHaveText('-');
    await expect(page.locator('#material-return-recorded')).toContainText('โดย officer_return');
    await expect(page.locator('#material-return-lines tbody tr')).toHaveCount(2);
    await expect(page.locator('[data-testid="material-return-line-0"] td')).toHaveText(['เลขที่จ่าย 1', 'กระดาษ A4 (คลัง)', 'ใช้ต่อได้', '1 รีม', '1 รีม', '1 รีม']);
    await expect(page.locator('[data-testid="material-return-line-1"] td')).toHaveText(['เลขที่จ่าย 1', 'กระดาษ A4 (คลัง)', 'ใช้ต่อไม่ได้', '0.5 รีม', '0.5 รีม', '0.5 รีม']);
    await expect(page.locator('#material-return-history li')).toHaveText([/^รับคืนวัสดุ โดย officer_return เมื่อ .+$/]);
    // A line's Issue Number opens its Material Issue.
    await page.locator('[data-testid="material-return-line-0"]').getByRole('link', { name: 'เลขที่จ่าย 1' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'การจ่ายวัสดุ เลขที่จ่าย 1' })).toBeVisible();
    await page.goBack();

    // Its Material Request, which leads back to "คำขอเบิก": คืนแล้ว apart from an unchanged จ่ายแล้ว and state (MRQ-38,
    // MRQ-39).
    await page.locator('#material-return-request-link').click();
    await expect(page).toHaveURL(new RegExp(`/material-requests/${requestId}\\?from=all$`));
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
    // F013-T2 (#334 R11): the Return Number opens its page, in its section and on the history line.
    await expect(page.locator('#material-request-returns').getByRole('link')).toHaveText(['เลขที่รับคืน 1']);
    await returned.getByRole('link', { name: 'เลขที่รับคืน 1' }).click();
    await expect(page).toHaveURL(new RegExp(`/material-returns/${returnId}$`));
    await page.goBack();
    await page.locator('#material-request-returns').getByRole('link', { name: 'เลขที่รับคืน 1' }).click();
    await expect(page).toHaveURL(new RegExp(`/material-returns/${returnId}$`));

    // F013-T2 (#334 R6, R7): "รับคืนวัสดุ" follows "จ่ายวัสดุ" in the วัสดุ section and lists it.
    await page.goto(`${targetBaseUrl}/dashboard`);
    await expect(page.locator('#nav-material-issue-list + #nav-material-return-list')).toHaveText('รับคืนวัสดุ');
    await page.locator('#nav-material-return-list').click();
    await expect(page).toHaveURL(/\/material-returns$/);
    await expect(page.getByRole('heading', { level: 1, name: 'รับคืนวัสดุ' })).toBeVisible();
    await expect(page.locator(`[data-testid="material-return-row-${returnId}"] td`)).toHaveText([
      '1',
      THAI_DATE,
      requestNumber,
      'requester_return',
      'สมชาย ฝ่ายธุรการ',
      '2',
      'officer_return',
    ]);
    await expect(page.locator('#material-return-list-count')).toHaveText('รายการที่ 1–1 จาก 1');
    await page.locator(`[data-testid="material-return-row-${returnId}"] td`).first().getByRole('link', { name: '1' }).click();
    await expect(page).toHaveURL(new RegExp(`/material-returns/${returnId}$`));
    await page.locator('#back-material-return-list-link').click();
    await expect(page).toHaveURL(/\/material-returns$/);

    // คงเหลือ rose by the ใช้ต่อได้ part alone, and the movement names the Return Number, which opens its page (#334 R4).
    await page.goto(`${targetBaseUrl}/stock-materials/${storeId}`);
    await expect(page.locator('[data-testid="stock-material-current-stock"]')).toContainText('8 รีม');
    const movement = page.locator('#stock-movement-table tbody tr', { hasText: 'เลขที่รับคืน 1' });
    await expect(movement).toContainText('รับคืนวัสดุ');
    await expect(movement).toContainText('1 รีม');
    await expect(page.locator('#stock-movement-table tbody tr', { hasText: 'เลขที่รับคืน' })).toHaveCount(1);
    await movement.getByRole('link', { name: 'เลขที่รับคืน 1' }).click();
    await expect(page).toHaveURL(new RegExp(`/material-returns/${returnId}$`));
    await expect(page.getByRole('heading', { level: 1, name: 'รับคืนวัสดุ เลขที่รับคืน 1' })).toBeVisible();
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
    // F013-T2 (#334 R11): the Return Number links nowhere for the Requester, in its section or on the history line, and
    // the Material Return's page is not theirs to open.
    await expect(page.locator('[data-testid="material-request-return-1"]')).toContainText('เลขที่รับคืน 1');
    await expect(page.locator('#material-request-returns').getByRole('link')).toHaveCount(0);
    await expect(page.locator('#material-request-history li', { hasText: 'เลขที่รับคืน 1' }).getByRole('link')).toHaveCount(0);
    await page.goto(`${targetBaseUrl}/material-returns/${await returnIdOf('1')}`);
    await expect(page.locator('#material-return-page-error')).toHaveText('คุณไม่มีสิทธิ์เข้าถึงข้อมูลรับคืนวัสดุ (403 Forbidden)');
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(0);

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
    // F013-T2 (#334 R8, R9): saved, its page shows the note and no ผู้นำมาคืน; its Material Request leads on.
    await expect(page).toHaveURL(/\/material-returns\/[0-9a-f-]{36}$/);
    expect(page.url()).toBe(`${targetBaseUrl}/material-returns/${await returnIdOf('2')}`);
    await expect(page.getByRole('heading', { level: 1, name: 'รับคืนวัสดุ เลขที่รับคืน 2' })).toBeVisible();
    await expect(page.locator('#material-return-note-fact')).toHaveText('กระดาษเปียกบางส่วน');
    await expect(page.locator('#material-return-returned-by-fact')).toHaveText('-');
    // F013-T5 (#337 SQ5): saved with only ใช้ต่อได้ lines, nothing to replace: no "จ่ายทดแทน".
    await expect(page.locator('#material-return-saved')).toHaveText('บันทึกการรับคืนวัสดุแล้ว');
    await expect(page.locator('#material-return-saved-replace, #material-return-replace-action')).toHaveCount(0);
    // A reload does not say it again: the page drops the state from its history entry.
    await page.reload();
    await expect(page.getByRole('heading', { level: 1, name: 'รับคืนวัสดุ เลขที่รับคืน 2' })).toBeVisible();
    await expect(page.locator('#material-return-saved')).toHaveCount(0);
    await page.locator('#material-return-request-link').click();
    await expect(page).toHaveURL(new RegExp(`/material-requests/${requestId}\\?from=all$`));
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
    await expect(page.locator('[data-testid="requested-item-returned-0"], [data-testid="requested-item-replaced-0"]')).toHaveCount(0);
    await expect(page.locator('#material-request-returns, #material-request-return-action, #material-request-replacements')).toHaveCount(0);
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

  test('Journey F013-T2.1: the Administrator reads "รับคืนวัสดุ" and a Material Return with nothing to change, is offered no "รับคืนวัสดุ" on its Material Issue or its Material Request and no "รับคืนวัสดุที่ไม่มีคำขอ", whose form refuses them; the Read-only User has no "รับคืนวัสดุ", sees the movement\'s Return Number unlinked and cannot open the list or a page', async ({
    page,
    context,
  }) => {
    const isAllMaterialRequests = (res: any) => new URL(res.url()).pathname === '/material-requests';
    const firstReturnId = await returnIdOf('1');

    // The Administrator (#332 Q17, story 95) reads the list and a page. Neither has a button in any state, so no assert
    // looks for one (CODING_STANDARDS.md, a test of absence).
    await loginAs(context, adminUserId);
    await page.goto(`${targetBaseUrl}/dashboard`);
    await page.locator('#nav-material-return-list').click();
    await expect(page).toHaveURL(/\/material-returns$/);
    await expect(page.locator('#material-return-list-table tbody tr td:first-child')).toHaveText(['2', '1']);
    // เลขที่รับคืน 2 names no ผู้นำมาคืน.
    await expect(page.locator(`[data-testid="material-return-row-${await returnIdOf('2')}"] td`).nth(4)).toHaveText('-');
    // F013-T3 (#335 R12, SQ3): the list with its rows offers the Administrator no "รับคืนวัสดุที่ไม่มีคำขอ", which the
    // Supply Officer is offered in F013-T3.1.
    await expect(page.locator('#material-return-without-request-action')).toHaveCount(0);
    await page.locator(`[data-testid="material-return-row-${firstReturnId}"] td`).first().getByRole('link', { name: '1' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'รับคืนวัสดุ เลขที่รับคืน 1' })).toBeVisible();
    await expect(page.locator('[data-testid="material-return-line-1"] td')).toHaveText(['เลขที่จ่าย 1', 'กระดาษ A4 (คลัง)', 'ใช้ต่อไม่ได้', '0.5 รีม', '0.5 รีม', '0.5 รีม']);
    // F013-T3 (#335 R13): a Material Return of a Material Request shows no ที่มา, which T3.1's page shows.
    await expect(page.locator('#material-return-source-fact')).toHaveCount(0);

    // Its Material Issue and its Material Request offer the Administrator no "รับคืนวัสดุ" (#334 R5, R10); the Material
    // Request page links both Material Returns.
    await page.locator('[data-testid="material-return-line-0"]').getByRole('link', { name: 'เลขที่จ่าย 1' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'การจ่ายวัสดุ เลขที่จ่าย 1' })).toBeVisible();
    await expect(page.locator('[data-testid="material-issue-line-0"]')).toBeVisible();
    await expect(page.locator('#material-issue-return-action')).toHaveCount(0);
    await page.locator('#material-issue-request-link').click();
    await expect(page.getByRole('heading', { level: 1, name: `คำขอเบิก เลขที่คำขอ ${requestNumber}` })).toBeVisible();
    await expect(page.locator('#material-request-returns').getByRole('link')).toHaveText(['เลขที่รับคืน 1', 'เลขที่รับคืน 2']);
    await expect(page.locator('#material-request-return-action')).toHaveCount(0);
    // F013-T3 (#335 R14): its form refuses them, once the grant is read.
    await page.goto(`${targetBaseUrl}/material-returns/new`);
    await expect(page.getByRole('heading', { level: 1, name: 'รับคืนวัสดุที่ไม่มีคำขอ' })).toBeVisible();
    await expect(page.locator('#material-return-forbidden')).toHaveText('คุณไม่มีสิทธิ์รับคืนวัสดุที่ไม่มีคำขอ');
    await expect(page.locator('#material-return-entry')).toHaveCount(0);

    // The Read-only User (#334 R4): the วัสดุ section with "รับวัสดุ" and no "รับคืนวัสดุ".
    await switchActor(page, context, readonlyUserId);
    const probed = page.waitForResponse(isAllMaterialRequests);
    await page.goto(`${targetBaseUrl}/dashboard`);
    await probed;
    await expect(page.locator('#nav-material-receipt-list')).toBeVisible();
    await expect(page.locator('#nav-material-return-list')).toHaveCount(0);
    const movement = page.locator('#stock-movement-table tbody tr', { hasText: 'เลขที่รับคืน 1' });
    await page.goto(`${targetBaseUrl}/stock-materials/${storeId}`);
    await expect(movement).toContainText('รับคืนวัสดุ');
    await expect(movement.getByRole('link')).toHaveCount(0);
    await page.goto(`${targetBaseUrl}/material-returns`);
    await expect(page.locator('#material-return-list-error')).toHaveText('คุณไม่มีสิทธิ์เข้าถึงรับคืนวัสดุ (403 Forbidden)');
    await expect(page.locator('#material-return-list-table')).toHaveCount(0);
    await page.goto(`${targetBaseUrl}/material-returns/${firstReturnId}`);
    await expect(page.locator('#material-return-page-error')).toHaveText('คุณไม่มีสิทธิ์เข้าถึงข้อมูลรับคืนวัสดุ (403 Forbidden)');
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(0);
  });

  test('Journey F013-T2.2: "รับคืนวัสดุ" says it is loading, pages 25 at a time keeping the last page while the next loads, and offers a failed read again; a Material Return\'s page says it is loading, shows its note, hides what it showed when a read fails and offers it again, says when there is no such Material Return, and both ask for a sign-in when the session goes', async ({
    page,
    context,
  }) => {
    // ปากกา, asked for in กล่อง of 12 ด้าม: 7 กล่อง handed over in one Material Issue and taken back in ด้าม, 6 then 3 at a
    // time (a quarter กล่อง), makes Material Returns 3 to 26, each line counted in ด้าม apart from the กล่อง it counts in.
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
      { as_of_date: '2026-09-30', source: 'สมุดคุมวัสดุ', lines: [{ stock_material_id: pensStore, unit_id: pen.id, quantity: '100' }] },
      retry()
    );
    await balances.confirm(officerUserId, pensBalance, { expected_version: 1 }, retry());
    const { material_request_id: pensRequestId } = await new MaterialRequestService({ db: pool }).create(
      requesterUserId,
      { requested_items: [{ requestable_material_id: pens, requested_quantity: '7' }] },
      retry()
    );
    const pensItemId = (await pool.query('SELECT id FROM requested_items WHERE material_request_id = $1', [pensRequestId])).rows[0].id;
    await new MaterialRequestDecisionService({ db: pool }).decide(
      officerUserId,
      pensRequestId,
      pensItemId,
      { expected_version: 1, outcome: 'ALLOWED', planned_allocations: [{ stock_material_id: pensStore, quantity: '7' }] },
      { mayCancelAs: null, mayDecide: true, mayViewPlan: true, mayIssue: true },
      retry()
    );
    const { material_issue_id: pensIssueId } = await new MaterialIssueService({ db: pool }).record(
      officerUserId,
      pensRequestId,
      { expected_version: 2, issue_date: bangkokToday(), lines: [{ requested_item_id: pensItemId, stock_material_id: pensStore, quantity: '7' }] },
      retry()
    );
    const pensLineId = (await pool.query('SELECT id FROM material_issue_lines WHERE material_issue_id = $1', [pensIssueId])).rows[0].id;
    const returns = new MaterialReturnService({ db: pool });
    for (let n = 0; n < 24; n++) {
      await returns.record(
        officerUserId,
        pensRequestId,
        {
          expected_version: 3 + n,
          return_date: bangkokToday(),
          ...(n === 0 ? { note: 'คืนจากฝ่ายธุรการ' } : {}),
          lines: [{ material_issue_line_id: pensLineId, is_usable: true, quantity: n === 0 ? '6' : '3', unit_id: pen.id }],
        },
        retry()
      );
    }

    // The list's first read shows the loading line and no list (#241), then 25 rows, เลขที่รับคืน 26 first.
    await loginAs(context, officerUserId);
    const listUrl = /\/material-returns\?/;
    const listLoading = page.getByText('กำลังโหลดรับคืนวัสดุ...');
    const listed = page.locator('#material-return-list-table tbody tr');
    const firstRead = await holdRead(page, listUrl);
    await page.goto(`${targetBaseUrl}/material-returns`);
    await expect(listLoading).toBeVisible();
    await expect(page.locator('#material-return-list-table')).toHaveCount(0);
    await firstRead.release();
    await expect(listed).toHaveCount(25);
    await expect(listLoading).toHaveCount(0);
    await expect(page.locator('#material-return-list-count')).toHaveText('รายการที่ 1–25 จาก 26');
    await expect(listed.first().locator('td').first()).toHaveText('26');
    await expect(page.locator('#material-return-list-previous')).toBeDisabled();

    // While the next page loads, the last one stays beside the loading line.
    const nextRead = await holdRead(page, listUrl);
    await page.locator('#material-return-list-next').click();
    await expect(page).toHaveURL(/\/material-returns\?offset=25$/);
    await expect(listLoading).toBeVisible();
    await expect(page.locator('#material-return-list-count')).toHaveText('รายการที่ 1–25 จาก 26');
    await nextRead.release();
    await expect(page.locator('#material-return-list-count')).toHaveText('รายการที่ 26–26 จาก 26');
    await expect(listed).toHaveCount(1);
    await expect(listed.locator('td').first()).toHaveText('1');
    await expect(page.locator('#material-return-list-next')).toBeDisabled();
    await page.locator('#material-return-list-previous').click();
    await expect(page).toHaveURL(/\/material-returns$/);
    await expect(page.locator('#material-return-list-count')).toHaveText('รายการที่ 1–25 จาก 26');
    // An offset typed into the URL that is no page starts at the first.
    for (const offset of ['abc', '-25']) {
      await page.goto(`${targetBaseUrl}/material-returns?offset=${offset}`);
      await expect(page.locator('#material-return-list-count')).toHaveText('รายการที่ 1–25 จาก 26');
    }

    // A read again of the same page that fails hides what the list showed, as a grant lost meanwhile would, and is
    // offered again.
    const againList = await holdRead(page, listUrl);
    await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
    await againList.fail(500);
    await expect(page.locator('#material-return-list-error')).toContainText('เกิดข้อผิดพลาดในการโหลดรับคืนวัสดุ');
    await expect(page.locator('#material-return-list-table, #material-return-list-count')).toHaveCount(0);
    await page.locator('#material-return-list-retry').click();
    await expect(page.locator('#material-return-list-count')).toHaveText('รายการที่ 1–25 จาก 26');

    // A read that fails hides the page that stood in for it, says so and offers it again.
    const failedRead = await holdRead(page, listUrl);
    await page.locator('#material-return-list-next').click();
    await expect(page).toHaveURL(/\/material-returns\?offset=25$/);
    await expect(listLoading).toBeVisible();
    await failedRead.fail(500);
    await expect(page.locator('#material-return-list-error')).toContainText('เกิดข้อผิดพลาดในการโหลดรับคืนวัสดุ');
    await expect(page.locator('#material-return-list-table, #material-return-list-count')).toHaveCount(0);
    await expect(listLoading).toHaveCount(0);
    await page.locator('#material-return-list-retry').click();
    await expect(page.locator('#material-return-list-count')).toHaveText('รายการที่ 26–26 จาก 26');
    // เลขที่คำขอ opens the Material Request, whose page leads back to "คำขอเบิก".
    await listed.locator('td').nth(2).getByRole('link', { name: requestNumber }).click();
    await expect(page).toHaveURL(new RegExp(`/material-requests/${requestId}\\?from=all$`));
    await expect(page.getByRole('heading', { level: 1, name: `คำขอเบิก เลขที่คำขอ ${requestNumber}` })).toBeVisible();

    // เลขที่รับคืน 3, the first of ปากกา, says it is loading, then shows its note.
    const notedId = await returnIdOf('3');
    const pageUrl = new RegExp(`/material-returns/${notedId}$`);
    const pageLoading = page.getByText('กำลังโหลดข้อมูลรับคืนวัสดุ...');
    const heading = page.getByRole('heading', { level: 1, name: 'รับคืนวัสดุ เลขที่รับคืน 3' });
    const pageRead = await holdRead(page, pageUrl);
    await page.goto(`${targetBaseUrl}/material-returns/${notedId}`);
    await expect(pageLoading).toBeVisible();
    await pageRead.release();
    await expect(heading).toBeVisible();
    await expect(pageLoading).toHaveCount(0);
    await expect(page.locator('#material-return-note-fact')).toHaveText('คืนจากฝ่ายธุรการ');
    await expect(page.locator('[data-testid="material-return-line-0"] td')).toHaveText([/^เลขที่จ่าย \d+$/, 'ปากกา (คลัง)', 'ใช้ต่อได้', '6 ด้าม', '0.5 กล่อง', '6 ด้าม']);

    // A read again that fails hides what the page showed, and is offered again. React Query reads again on the window's
    // visibilitychange, which a page coming back to view sends.
    const againRead = await holdRead(page, pageUrl);
    await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
    await againRead.fail(500);
    await expect(page.locator('#material-return-page-error')).toHaveText('เกิดข้อผิดพลาดในการโหลดข้อมูลรับคืนวัสดุ ลองใหม่');
    await expect(heading).toHaveCount(0);
    await page.locator('#material-return-page-retry').click();
    await expect(heading).toBeVisible();
    await expect(page.locator('#material-return-page-error')).toHaveCount(0);

    // No such Material Return, and an id that is none, are not offered again.
    await page.goto(`${targetBaseUrl}/material-returns/${crypto.randomUUID()}`);
    await expect(page.locator('#material-return-page-error')).toHaveText('ไม่พบรับคืนวัสดุที่ระบุ (404 Not Found)');
    await page.goto(`${targetBaseUrl}/material-returns/not-an-id`);
    await expect(page.locator('#material-return-page-error')).toHaveText('ไม่พบรับคืนวัสดุที่ระบุ');
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(0);

    // The session goes: the list and the page ask for a sign-in. Signed out on the list, which reads no token: a Material
    // Return's page offering "ยกเลิกรายการ" reads it after its heading shows (F013-T4), and that answer brought the cookie
    // back in two runs of three (#337).
    await page.goto(`${targetBaseUrl}/material-returns`);
    await signOutAfterRead(page.locator('#material-return-list-count'));
    for (const url of ['/material-returns', `/material-returns/${notedId}`]) {
      await page.goto(`${targetBaseUrl}${url}`);
      await expect(page).toHaveURL(/\/login$/);
    }
  });
  // F013-T3 (#335): กระดาษ A3 (คลัง), counted 5 รีม by an Opening Balance and then made Inactive, and กระดาษการ์ด (คลัง),
  // Inactive with no Stock Movement: the selector offers the first before any search and finds the second only by one.
  const inactiveFixture = async () => {
    const retry = () => ({ retryToken: crypto.randomUUID() });
    const stockMaterials = new StockMaterialService({ db: pool });
    const created = async (name: string) =>
      (await stockMaterials.create(officerUserId, { name, base_unit: { unit_id: reamId, whole_number_only: false }, alternate_units: [{ unit_id: packId, conversion_factor: '0.5', whole_number_only: false }] }, retry()))
        .stock_material_id;
    const a3 = await created('กระดาษ A3 (คลัง)');
    const card = await created('กระดาษการ์ด (คลัง)');
    const balances = new OpeningBalanceService({ db: pool });
    const { opening_balance_id: balanceId } = await balances.create(
      officerUserId,
      { as_of_date: '2026-09-30', source: 'สมุดคุมวัสดุ', lines: [{ stock_material_id: a3, unit_id: reamId, quantity: '5' }] },
      retry()
    );
    await balances.confirm(officerUserId, balanceId, { expected_version: 1 }, retry());
    for (const id of [a3, card]) {
      const { version } = (await pool.query('SELECT version FROM stock_materials WHERE id = $1', [id])).rows[0];
      await stockMaterials.inactivate(officerUserId, id, { expected_version: version }, retry());
    }
    return { a3, card };
  };

  test('Journey F013-T3.1 (J3): a Supply Officer presses "รับคืนวัสดุที่ไม่มีคำขอ", is offered an Inactive Stock Material with stock before any search and finds one with none by a search, records 2 รีม ใช้ต่อได้ and 1 รีม ใช้ต่อไม่ได้ with its ที่มา, and sees the page with ไม่มีคำขอ, the list row and คงเหลือ rise by the ใช้ต่อได้ part only', async ({
    page,
    context,
  }) => {
    const { a3, card } = await inactiveFixture();
    const writes: string[] = [];
    page.on('request', (req) => {
      if (req.method() === 'POST' && new URL(req.url()).pathname === '/material-returns') {
        writes.push(req.url());
      }
    });

    await switchActor(page, context, officerUserId);
    await page.goto(`${targetBaseUrl}/material-returns`);
    await expect(page.locator('#material-return-list-table tbody tr')).not.toHaveCount(0);
    await page.locator('#material-return-without-request-action').click();
    await expect(page).toHaveURL(/\/material-returns\/new$/);
    await expect(page.getByRole('heading', { level: 1, name: 'รับคืนวัสดุที่ไม่มีคำขอ' })).toBeVisible();
    await expect(page.locator('#material-return-date')).toHaveValue(bangkokToday());

    // Before any search: the Active Stock Materials and กระดาษ A3 (คลัง), Inactive with stock; not กระดาษการ์ด (คลัง) (SQ2).
    const choices = page.locator('#material-return-stock-material-choices li');
    const opening = async () => {
      await expect(choices.filter({ hasText: 'กระดาษ A3 (คลัง) (หยุดใช้)' })).toHaveCount(1);
      await expect(choices.filter({ hasText: 'กระดาษ A4 (คลัง)' })).toHaveCount(1);
      await expect(choices.filter({ hasText: 'กระดาษการ์ด (คลัง)' })).toHaveCount(0);
    };
    await opening();
    // The grant read, the form is offered: no refusal, and no line yet.
    await expect(page.locator('#material-return-forbidden')).toHaveCount(0);
    await expect(page.locator('#material-return-lines-entry')).toHaveCount(0);
    await page.locator(`[data-testid="material-return-choose-${a3}"]`).click();
    await expect(page.locator('[data-testid="return-line-0"] td').first()).toHaveText('กระดาษ A3 (คลัง) (หยุดใช้)');
    await expect(page.locator('#return-line-usable-0')).toHaveValue('usable');
    // Its active Units, the Base Unit first.
    await expect(page.locator('#return-line-unit-0 option')).toHaveText(['รีม', 'ห่อ']);

    // A search looks through every Stock Material; a line comes off with ลบ.
    await page.locator('#material-return-stock-material-search').fill('การ์ด');
    await page.locator('#material-return-stock-material-search-submit').click();
    await expect(choices).toHaveText([/กระดาษการ์ด \(คลัง\) \(หยุดใช้\)/]);
    await page.locator(`[data-testid="material-return-choose-${card}"]`).click();
    await expect(page.locator('[data-testid="return-line-1"] td').first()).toHaveText('กระดาษการ์ด (คลัง) (หยุดใช้)');
    await page.locator('#return-line-remove-1').click();
    await expect(page.locator('#material-return-lines-entry tbody tr')).toHaveCount(1);
    await expect(page.locator('#material-return-lines-entry thead th')).toHaveText(['วัสดุ', 'ใช้ต่อได้/ใช้ต่อไม่ได้', 'จำนวนที่รับคืน', '']);
    // A search that finds nothing says so; a blank one lists the opening choices again.
    await page.locator('#material-return-stock-material-search').fill('ไม่มีวัสดุชื่อนี้');
    await page.locator('#material-return-stock-material-search-submit').click();
    await expect(choices).toHaveText(['ไม่พบวัสดุ']);
    await page.locator('#material-return-stock-material-search').fill('');
    await page.locator('#material-return-stock-material-search-submit').click();
    await opening();

    // กระดาษ A3 (คลัง) again, found with Enter, made ใช้ต่อไม่ได้ beside its ใช้ต่อได้ line.
    await page.locator('#material-return-stock-material-search').fill('A3');
    await page.locator('#material-return-stock-material-search').press('Enter');
    await expect(choices).toHaveText([/กระดาษ A3 \(คลัง\)/]);
    await page.locator(`[data-testid="material-return-choose-${a3}"]`).click();
    await expect(page.locator('#return-line-usable-1')).toHaveValue('usable');
    await page.locator('#return-line-usable-1').selectOption('unusable');
    await expect(page.locator('#return-line-usable-1')).toHaveValue('unusable');
    await page.locator('#return-line-quantity-0').fill('2');
    await page.locator('#return-line-quantity-1').fill('1');
    await page.locator('#material-return-source').fill('คืนจากงานกีฬาสี 2569');
    await page.locator('#material-return-returned-by').fill('สมหญิง ฝ่ายกิจกรรม');

    await page.locator('#material-return-review').click();
    await expect(page.locator('#material-return-summary-source')).toHaveText('คืนจากงานกีฬาสี 2569');
    await expect(page.locator('#material-return-summary-returned-by')).toHaveText('สมหญิง ฝ่ายกิจกรรม');
    await expect(page.locator('#material-return-summary-note')).toHaveText('-');
    await expect(page.locator('#material-return-summary thead th')).toHaveText(['วัสดุ', 'ใช้ต่อได้/ใช้ต่อไม่ได้', 'จำนวนที่รับคืน']);
    await expect(page.locator('[data-testid="return-summary-line-0"] td')).toHaveText(['กระดาษ A3 (คลัง) (หยุดใช้)', 'ใช้ต่อได้', '2 รีม']);
    await expect(page.locator('[data-testid="return-summary-line-1"] td')).toHaveText(['กระดาษ A3 (คลัง) (หยุดใช้)', 'ใช้ต่อไม่ได้', '1 รีม']);
    // Nothing is sent before "ยืนยันการรับคืน" (#332 story 9).
    expect(writes).toEqual([]);
    await page.getByRole('button', { name: 'ยืนยันการรับคืน' }).click();

    // Its page: ไม่มีคำขอ with its ที่มา, no Requester, and lines with no Material Issue or Request Unit (#335 R13).
    await expect(page.getByRole('heading', { level: 1, name: 'รับคืนวัสดุ เลขที่รับคืน 27' })).toBeVisible();
    const returnId = await returnIdOf('27');
    expect(page.url()).toBe(`${targetBaseUrl}/material-returns/${returnId}`);
    expect(writes).toHaveLength(1);
    // Saved with "ยืนยันการรับคืน", it says so; nothing on it can be replaced (#337 decision 7694250851 on SQ5).
    await expect(page.locator('#material-return-saved')).toHaveText('บันทึกการรับคืนวัสดุแล้ว');
    await expect(page.locator('#material-return-saved-replace, #material-return-replace-action')).toHaveCount(0);
    await expect(page.locator('#material-return-no-request')).toHaveText('ไม่มีคำขอ');
    await expect(page.locator('#material-return-source-fact')).toHaveText('คืนจากงานกีฬาสี 2569');
    await expect(page.locator('#material-return-returned-by-fact')).toHaveText('สมหญิง ฝ่ายกิจกรรม');
    await expect(page.locator('#material-return-requester')).toHaveCount(0);
    await expect(page.locator('[data-testid="material-return-line-0"] td')).toHaveText(['-', 'กระดาษ A3 (คลัง)', 'ใช้ต่อได้', '2 รีม', '-', '2 รีม']);
    await expect(page.locator('[data-testid="material-return-line-1"] td')).toHaveText(['-', 'กระดาษ A3 (คลัง)', 'ใช้ต่อไม่ได้', '1 รีม', '-', '1 รีม']);

    // The list row: ไม่มีคำขอ with its ที่มา under it, and no Requester (#335 R12).
    await page.locator('#back-material-return-list-link').click();
    await expect(page).toHaveURL(/\/material-returns$/);
    await expect(page.locator(`[data-testid="material-return-row-${returnId}"] td`)).toHaveText([
      '27',
      THAI_DATE,
      'ไม่มีคำขอที่มา: คืนจากงานกีฬาสี 2569',
      '-',
      'สมหญิง ฝ่ายกิจกรรม',
      '2',
      'officer_return',
    ]);

    // คงเหลือ rose by the ใช้ต่อได้ part alone, 5 to 7 รีม, and the movement opens the Material Return.
    await page.goto(`${targetBaseUrl}/stock-materials/${a3}`);
    await expect(page.locator('[data-testid="stock-material-current-stock"]')).toContainText('7 รีม');
    const movement = page.locator('#stock-movement-table tbody tr', { hasText: 'เลขที่รับคืน 27' });
    await expect(movement).toContainText('2 รีม');
    await expect(page.locator('#stock-movement-table tbody tr', { hasText: 'เลขที่รับคืน' })).toHaveCount(1);
    await movement.getByRole('link', { name: 'เลขที่รับคืน 27' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'รับคืนวัสดุ เลขที่รับคืน 27' })).toBeVisible();

    // J3 ends on a Stock Material with stock, where T8's Stock Adjustment ลด starts (SQ3).
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`/stock-materials/${a3}$`));
    await expect(page.locator('[data-testid="stock-material-current-stock"]')).toContainText('7 รีม');
  });

  test('Journey F013-T3.2: the form stops a blank ที่มา, no line, a blank quantity and a blank วันที่รับคืน, shows a refusal\'s problem on its line, and an Opening Balance confirmation of a Stock Material it took back is refused with a link to its Return Number, which opens the Material Return page', async ({
    page,
    context,
  }) => {
    const retry = () => ({ retryToken: crypto.randomUUID() });
    const { stock_material_id: colored } = await new StockMaterialService({ db: pool }).create(
      officerUserId,
      { name: 'กระดาษสี (คลัง)', base_unit: { unit_id: reamId, whole_number_only: true } },
      retry()
    );

    await switchActor(page, context, officerUserId);
    await page.goto(`${targetBaseUrl}/material-returns/new`);
    await expect(page.locator('#material-return-stock-material-choices li').filter({ hasText: 'กระดาษสี (คลัง)' })).toHaveCount(1);
    await page.locator('#material-return-review').click();
    await expect(page.locator('#material-return-entry-error')).toHaveText('กรุณากรอกที่มา');
    await page.locator('#material-return-source').fill('คืนจากห้องประชุม');
    await page.locator('#material-return-review').click();
    await expect(page.locator('#material-return-entry-error')).toHaveText('กรุณาเพิ่มวัสดุที่รับคืนอย่างน้อยหนึ่งรายการ');

    // A line with no quantity, then no วันที่รับคืน, are stopped too (#335 R14).
    await page.locator(`[data-testid="material-return-choose-${colored}"]`).click();
    await page.locator('#material-return-review').click();
    await expect(page.locator('#material-return-entry-error')).toHaveText('กรุณากรอกจำนวนที่รับคืนทุกรายการ');
    await page.locator('#return-line-quantity-0').fill('0.5');
    await page.locator('#material-return-date').fill('');
    await page.locator('#material-return-review').click();
    await expect(page.locator('#material-return-entry-error')).toHaveText('กรุณากรอกวันที่รับคืน');
    await page.locator('#material-return-date').fill(bangkokToday());
    await page.locator('#material-return-note').fill('นับจากห้องประชุมชั้น 2');
    // A half รีม of a Stock Material counted whole: the server refuses it on its line alone.
    await page.locator('#material-return-review').click();
    await expect(page.locator('#material-return-entry')).toHaveCount(0);
    await expect(page.locator('#material-return-summary-returned-by')).toHaveText('-');
    await expect(page.locator('#material-return-summary-note')).toHaveText('นับจากห้องประชุมชั้น 2');
    await page.getByRole('button', { name: 'ยืนยันการรับคืน' }).click();
    await expect(page.locator('[data-testid="return-summary-problems-0"]')).toHaveText('lines[0].quantity must be a whole number in its Unit');
    await expect(page.locator('[data-testid="material-return-problems"]')).toHaveCount(0);
    await page.getByRole('button', { name: 'แก้ไข' }).click();
    await expect(page.locator('[data-testid="return-line-problems-0"]')).toHaveText('lines[0].quantity must be a whole number in its Unit');
    await expect(page.locator('[data-testid="material-return-entry-problems"]')).toHaveCount(0);
    await expect(page.locator('#material-return-entry-error')).toHaveCount(0);

    // กระดาษ A4 (คลัง) on the As-of Date of its Opening Balance, at 0: refused above the lines and on its own line alone.
    const asOf = (await pool.query(`SELECT opening_balance_number::text AS n FROM opening_balances b JOIN opening_balance_lines l ON l.opening_balance_id = b.id WHERE l.stock_material_id = $1`, [storeId])).rows[0].n;
    const onAsOf = `return_date must be after the As-of Date (2026-09-30) of Opening Balance ${asOf} of กระดาษ A4 (คลัง)`;
    await page.locator('#return-line-quantity-0').fill('3');
    await page.locator('#material-return-stock-material-search').fill('กระดาษ A4');
    await page.locator('#material-return-stock-material-search-submit').click();
    await page.locator(`[data-testid="material-return-choose-${storeId}"]`).click();
    await page.locator('#return-line-quantity-1').fill('0');
    await page.locator('#material-return-date').fill('2026-09-30');
    await page.locator('#material-return-review').click();
    await page.getByRole('button', { name: 'ยืนยันการรับคืน' }).click();
    await expect(page.locator('[data-testid="material-return-problems"]')).toHaveText(onAsOf);
    await expect(page.locator('[data-testid="return-summary-problems-1"]')).toHaveText('lines[1].quantity must be greater than 0');
    await expect(page.locator('[data-testid="return-summary-problems-0"]')).toHaveCount(0);
    await page.getByRole('button', { name: 'แก้ไข' }).click();
    await expect(page.locator('[data-testid="material-return-entry-problems"]')).toHaveText(onAsOf);
    await expect(page.locator('[data-testid="return-line-problems-1"]')).toHaveText('lines[1].quantity must be greater than 0');
    await expect(page.locator('[data-testid="return-line-problems-0"]')).toHaveCount(0);
    await page.locator('#return-line-remove-1').click();
    await page.locator('#material-return-date').fill(bangkokToday());
    await page.locator('#material-return-review').click();
    await page.getByRole('button', { name: 'ยืนยันการรับคืน' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'รับคืนวัสดุ เลขที่รับคืน 28' })).toBeVisible();
    const returnId = await returnIdOf('28');

    // An Opening Balance over กระดาษสี (คลัง) is refused at its confirmation, naming the Material Return (#335 R8, R15).
    const balances = new OpeningBalanceService({ db: pool });
    const { opening_balance_id: balanceId } = await balances.create(
      officerUserId,
      { as_of_date: '2026-09-30', source: 'สมุดคุมวัสดุ', lines: [{ stock_material_id: colored, unit_id: reamId, quantity: '10' }] },
      retry()
    );
    await page.goto(`${targetBaseUrl}/opening-balances/${balanceId}`);
    await page.locator('#opening-balance-confirm-action').click();
    await page.locator('#opening-balance-confirm-submit').click();
    const problems = page.locator('[data-testid="opening-balance-confirm-problems"] li');
    await expect(problems).toHaveCount(1);
    await expect(problems.locator('a')).toHaveText(['เลขที่รับคืน 28']);
    await problems.getByRole('link', { name: 'เลขที่รับคืน 28' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'รับคืนวัสดุ เลขที่รับคืน 28' })).toBeVisible();
    expect(page.url()).toBe(`${targetBaseUrl}/material-returns/${returnId}`);
    expect((await pool.query('SELECT confirmed_at FROM opening_balances WHERE id = $1', [balanceId])).rows[0].confirmed_at).toBeNull();
  });
  test('Journey F013-T3.3: the form says it is loading, says when its read fails, refuses the Read-only User, says when a search fails and when a Stock Material\'s Units cannot be read, shows its summary once the session\'s token is read, fails closed when the grant goes, and asks for a sign-in when the session goes', async ({
    page,
    context,
  }) => {
    const colored = (await pool.query(`SELECT id FROM stock_materials WHERE name = 'กระดาษสี (คลัง)'`)).rows[0].id as string;
    const choices = page.locator('#material-return-stock-material-choices li');
    await switchActor(page, context, officerUserId);

    // Its read of the grant is slow, then fails (#335 decision 7577898372).
    const isGrant = (url: URL) => url.pathname === '/material-returns' && url.searchParams.get('limit') === '1';
    let answer: () => void = () => undefined;
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    await page.route(isGrant, async (route) => {
      await answered;
      await route.fulfill({ status: 500, body: '{}' });
    });
    await page.goto(`${targetBaseUrl}/material-returns/new`);
    await expect(page.getByRole('status')).toHaveText('กำลังโหลด...');
    await expect(page.locator('#material-return-forbidden')).toHaveCount(0);
    answer();
    await expect(page.locator('#material-return-error')).toHaveText('เกิดข้อผิดพลาดในการโหลดข้อมูลรับคืนวัสดุ');
    await expect(page.getByRole('status')).toHaveCount(0);
    await expect(page.locator('#material-return-forbidden')).toHaveCount(0);
    await expect(page.locator('#material-return-entry')).toHaveCount(0);
    await page.unroute(isGrant);

    // A search fails; then the Units of a chosen Stock Material cannot be read, and no line is added.
    await page.goto(`${targetBaseUrl}/material-returns/new`);
    await expect(choices.filter({ hasText: 'กระดาษสี (คลัง)' })).toHaveCount(1);
    await expect(page.locator('#material-return-search-error')).toHaveCount(0);
    const isSearch = (url: URL) => url.pathname === '/stock-materials';
    await page.route(isSearch, (route) => route.fulfill({ status: 500, body: '{}' }));
    await page.locator('#material-return-stock-material-search').fill('กระดาษ');
    await page.locator('#material-return-stock-material-search-submit').click();
    await expect(page.locator('#material-return-search-error')).toHaveText('ไม่สามารถค้นหาวัสดุได้');
    await expect(choices).toHaveCount(0);
    await page.unroute(isSearch);
    await page.locator('#material-return-stock-material-search').fill('กระดาษสี');
    await page.locator('#material-return-stock-material-search-submit').click();
    await expect(choices).toHaveText([/กระดาษสี \(คลัง\)/]);
    const isUnits = (url: URL) => url.pathname === `/stock-materials/${colored}`;
    await page.route(isUnits, (route) => route.fulfill({ status: 500, body: '{}' }));
    await page.locator(`[data-testid="material-return-choose-${colored}"]`).click();
    await expect(page.locator('[data-testid="material-return-add-error"]')).toHaveText('ไม่สามารถโหลดหน่วยนับของวัสดุได้ กรุณาลองใหม่');
    await expect(page.locator('#material-return-lines-entry')).toHaveCount(0);
    await page.unroute(isUnits);
    await page.locator(`[data-testid="material-return-choose-${colored}"]`).click();
    await expect(page.locator('[data-testid="return-line-0"]')).toBeVisible();
    await expect(page.locator('[data-testid="material-return-add-error"]')).toHaveCount(0);

    // The summary waits for the session's token: a save sent without it would be refused as if the grant were gone (#135).
    await delaySessionCheck(page);
    await page.goto(`${targetBaseUrl}/material-returns/new`);
    await page.locator('#material-return-source').fill('คืนจากห้องประชุม');
    await page.locator(`[data-testid="material-return-choose-${colored}"]`).click();
    await page.locator('#return-line-quantity-0').fill('1');
    await page.locator('#material-return-review').click();
    await expect(page.locator('#material-return-entry')).toHaveCount(0);
    await expect(page.locator('#material-return-form')).toHaveCount(0);
    await endSessionDelay(page);
    await expect(page.locator('#material-return-form')).toBeVisible();

    // The grant goes while the summary is open: the save is refused, and the form, read again, fails closed.
    await pool.query(`DELETE FROM user_roles WHERE user_id = $1 AND role_id = 'SUPPLY_OFFICER'`, [officerUserId]);
    try {
      await page.locator('#material-return-submit').click();
      await expect(page.locator('#material-return-error')).toHaveText('คุณไม่มีสิทธิ์รับคืนวัสดุที่ไม่มีคำขอ (403 Forbidden)');
      await expect(page.locator('#material-return-form')).toHaveCount(0);
      await expect(page.locator('#material-return-entry')).toHaveCount(0);
    } finally {
      await pool.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'SUPPLY_OFFICER')`, [officerUserId]);
    }

    // The session goes while the summary is open: the save is refused, and the form, read again, asks for a sign-in.
    await page.goto(`${targetBaseUrl}/material-returns/new`);
    await page.locator('#material-return-source').fill('คืนจากห้องประชุม');
    await page.locator(`[data-testid="material-return-choose-${colored}"]`).click();
    await page.locator('#return-line-quantity-0').fill('1');
    await page.locator('#material-return-review').click();
    await signOutAfterRead(page.locator('#material-return-submit'));
    await page.locator('#material-return-submit').click();
    await expect(page).toHaveURL(/\/login$/);
    expect((await pool.query(`SELECT count(*)::int AS n FROM material_return_lines WHERE stock_material_id = $1`, [colored])).rows[0].n).toBe(1);

    // The Read-only User holds no material-request:view: the form's read is refused.
    await switchActor(page, context, readonlyUserId);
    await page.goto(`${targetBaseUrl}/material-returns/new`);
    await expect(page.locator('#material-return-error')).toHaveText('คุณไม่มีสิทธิ์รับคืนวัสดุที่ไม่มีคำขอ (403 Forbidden)');
    await expect(page.locator('#material-return-entry')).toHaveCount(0);
  });

  test('Journey F013-T4.1: a Supply Officer is refused "ยกเลิกรายการ" of a whole Material Return with คงเหลือ and the shortfall, voids one ใช้ต่อได้ line with a reason, then the rest past a stale save, and sees ยกเลิกแล้ว with the reason, who and when on its page, the list and the Material Request page; the Requester sees the mark alone and the Administrator no "ยกเลิกรายการ"', async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    // ซองเอกสาร (คลัง) holds 6 ซอง; a Material Request of 4 ซอง is handed out in two Material Issues of 2, and 2 ใช้ต่อได้
    // of the first, 1 ใช้ต่อได้ and 1 ใช้ต่อไม่ได้ of the second come back (คงเหลือ 5); another Material Request then takes
    // 4 (คงเหลือ 1), so voiding all 3 ใช้ต่อได้ ซอง is 2 short.
    const retry = () => ({ retryToken: crypto.randomUUID() });
    const envelope = await new CatalogListService({ db: pool }).add(officerUserId, 'unit', { name: 'ซอง' }, retry());
    const { stock_material_id: envelopeStore } = await new StockMaterialService({ db: pool }).create(
      officerUserId,
      { name: 'ซองเอกสาร (คลัง)', base_unit: { unit_id: envelope.id } },
      retry()
    );
    const requestables = new RequestableMaterialService({ db: pool });
    const { requestable_material_id: envelopes } = await requestables.create(officerUserId, { name: 'ซองเอกสาร', request_unit_id: envelope.id }, retry());
    await requestables.addCompatibleStockMaterial(officerUserId, envelopes, { stock_material_id: envelopeStore, expected_version: 1 }, retry());
    const balances = new OpeningBalanceService({ db: pool });
    const { opening_balance_id: balanceId } = await balances.create(
      officerUserId,
      { as_of_date: '2026-09-30', source: 'สมุดคุมวัสดุ', lines: [{ stock_material_id: envelopeStore, unit_id: envelope.id, quantity: '6' }] },
      retry()
    );
    await balances.confirm(officerUserId, balanceId, { expected_version: 1 }, retry());
    const issuedRequest = async (quantity: string, issues: string[]) => {
      const { material_request_id: id } = await new MaterialRequestService({ db: pool }).create(
        requesterUserId,
        { requested_items: [{ requestable_material_id: envelopes, requested_quantity: quantity }] },
        retry()
      );
      const item = (await pool.query('SELECT id FROM requested_items WHERE material_request_id = $1', [id])).rows[0].id as string;
      await new MaterialRequestDecisionService({ db: pool }).decide(
        officerUserId,
        id,
        item,
        { expected_version: 1, outcome: 'ALLOWED', planned_allocations: [{ stock_material_id: envelopeStore, quantity }] },
        { mayCancelAs: null, mayDecide: true, mayViewPlan: true, mayIssue: true },
        retry()
      );
      const lines: string[] = [];
      for (const [index, handed] of issues.entries()) {
        const { material_issue_id: issueId } = await new MaterialIssueService({ db: pool }).record(
          officerUserId,
          id,
          { expected_version: 2 + index, issue_date: bangkokToday(), lines: [{ requested_item_id: item, stock_material_id: envelopeStore, quantity: handed }] },
          retry()
        );
        lines.push((await pool.query('SELECT id FROM material_issue_lines WHERE material_issue_id = $1', [issueId])).rows[0].id);
      }
      return { id, lines, version: 2 + issues.length };
    };
    const voidRequest = await issuedRequest('4', ['2', '2']);
    const { material_return_id: voidReturnId, return_number: voidReturnNumber } = await new MaterialReturnService({ db: pool }).record(
      officerUserId,
      voidRequest.id,
      {
        expected_version: voidRequest.version,
        return_date: bangkokToday(),
        lines: [
          { material_issue_line_id: voidRequest.lines[0], is_usable: true, quantity: '2', unit_id: envelope.id },
          { material_issue_line_id: voidRequest.lines[1], is_usable: true, quantity: '1', unit_id: envelope.id },
          { material_issue_line_id: voidRequest.lines[1], is_usable: false, quantity: '1', unit_id: envelope.id },
        ],
      },
      retry()
    );
    // Another Material Request takes 4, and 1 ใช้ต่อไม่ได้ ซอง of it comes back, a Material Return left in effect.
    const keptRequest = await issuedRequest('4', ['4']);
    const { material_return_id: keptReturnId, return_number: keptReturnNumber } = await new MaterialReturnService({ db: pool }).record(
      officerUserId,
      keptRequest.id,
      { expected_version: keptRequest.version, return_date: bangkokToday(), lines: [{ material_issue_line_id: keptRequest.lines[0], is_usable: false, quantity: '1', unit_id: envelope.id }] },
      retry()
    );
    const row = (position: number) => page.locator(`[data-testid="material-return-line-${position}"]`);
    const voidedTag = (position: number) => page.locator(`[data-testid="material-return-line-${position}-voided"]`);
    const voidFacts = (position: number) => page.locator(`[data-testid="material-return-line-${position}-void-facts"]`);
    const voidAction = page.locator('#material-return-void-action');
    const pageUrl = `${targetBaseUrl}/material-returns/${voidReturnId}`;
    const voidedBy = (reason: string) => new RegExp(`^ยกเลิกแล้ว: ${reason} โดย officer_return เมื่อ \\d{1,2} \\S+ \\d{4} เวลา \\d{2}:\\d{2}$`);

    // The Administrator reads the page with no "ยกเลิกรายการ", where the Supply Officer is offered it.
    await loginAs(context, adminUserId);
    await page.goto(pageUrl);
    await expect(row(2)).toContainText('ใช้ต่อไม่ได้');
    await expect(voidAction).toHaveCount(0);

    // The whole Material Return, refused: คงเหลือ 1 ซอง cannot give back 3, 2 short.
    // The dialog waits for the session's token (#135); "ยกเลิกรายการ" goes while it is open.
    await switchActor(page, context, officerUserId);
    await delaySessionCheck(page);
    await page.goto(pageUrl);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(`รับคืนวัสดุ เลขที่รับคืน ${voidReturnNumber}`);
    await expect(page.locator('[data-testid="material-return-history-1"]')).toContainText('รับคืนวัสดุ โดย officer_return');
    await expect(page.locator('[data-testid="material-return-history-1"]')).not.toContainText('เหตุผล');
    await voidAction.click();
    await expect(voidAction).toHaveCount(0);
    await expect(page.locator('#material-return-void-form')).toHaveCount(0);
    await endSessionDelay(page);
    await expect(page.getByRole('radio', { name: 'ยกเลิกทุกรายการ' })).toBeChecked();
    await expect(page.getByRole('radio', { name: 'เลือกบางรายการ' })).not.toBeChecked();
    await expect(page.locator('#material-return-void-lines')).toHaveCount(0);
    await page.locator('#material-return-void-submit').click();
    await expect(page.locator('[data-testid="material-return-void-form-error"]')).toHaveText('กรุณากรอกเหตุผลที่ยกเลิก');
    await page.locator('#material-return-void-reason').fill('บันทึกซ้ำ');
    await page.locator('#material-return-void-submit').click();
    await expect(page.locator('[data-testid="material-return-void-shortfalls"] li')).toHaveText(['ซองเอกสาร (คลัง): คงเหลือ 1 ซอง (ขาดอีก 2 ซอง)']);
    await expect(voidedTag(0)).toHaveCount(0);

    // The grant goes while the dialog is open: the void is refused, and the page, read again, fails closed.
    await pool.query(`DELETE FROM user_roles WHERE user_id = $1 AND role_id = 'SUPPLY_OFFICER'`, [officerUserId]);
    try {
      await page.locator('#material-return-void-submit').click();
      await expect(page.locator('#material-return-void-form')).toHaveCount(0);
      await expect(voidAction).toHaveCount(0);
      await expect(page.locator('#material-return-page-error')).toHaveText('คุณไม่มีสิทธิ์เข้าถึงข้อมูลรับคืนวัสดุ (403 Forbidden)');
    } finally {
      await pool.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'SUPPLY_OFFICER')`, [officerUserId]);
    }
    await page.reload();
    await voidAction.click();
    await page.locator('#material-return-void-reason').fill('บันทึกซ้ำ');

    // One ใช้ต่อได้ line, the second: its 1 ซอง goes back out, and it stays shown struck through as ยกเลิกแล้ว.
    await page.locator('#material-return-void-some').check();
    await expect(page.locator('#material-return-void-lines li')).toHaveText(['1. ซองเอกสาร (คลัง) ใช้ต่อได้ 2 ซอง', '2. ซองเอกสาร (คลัง) ใช้ต่อได้ 1 ซอง', '3. ซองเอกสาร (คลัง) ใช้ต่อไม่ได้ 1 ซอง']);
    await page.locator('#material-return-void-submit').click();
    await expect(page.locator('[data-testid="material-return-void-form-error"]')).toHaveText('กรุณาเลือกรายการที่จะยกเลิก');
    await page.locator('[data-testid="material-return-void-line-0"]').check();
    await page.locator('[data-testid="material-return-void-line-0"]').uncheck();
    await page.locator('[data-testid="material-return-void-line-1"]').check();
    await page.locator('#material-return-void-submit').click();
    await expect(page.locator('#material-return-void-form')).toHaveCount(0);
    await expect(voidedTag(1)).toHaveText('ยกเลิกแล้ว');
    await expect(row(1)).toHaveCSS('text-decoration-line', 'line-through');
    await expect(voidFacts(1)).toHaveText(voidedBy('บันทึกซ้ำ'));
    await expect(voidedTag(0)).toHaveCount(0);
    await expect(voidFacts(0)).toHaveCount(0);
    await expect(row(0)).toHaveCSS('text-decoration-line', 'none');
    await expect(page.locator('[data-testid="material-return-voided"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="material-return-history-2"]')).toContainText('ยกเลิกรายการ โดย officer_return');
    await expect(page.locator('[data-testid="material-return-history-2"]')).toContainText('เหตุผล: บันทึกซ้ำ');

    // 2 ซอง more come in; the rest is voided as a whole, and "ยกเลิกรายการ" goes.
    const receipts = new MaterialReceiptService({ db: pool });
    const { material_receipt_id: receiptId } = await receipts.create(officerUserId, { received_date: bangkokToday(), lines: [{ stock_material_id: envelopeStore, unit_id: envelope.id, quantity: '2' }] }, retry());
    await receipts.confirm(officerUserId, receiptId, { expected_version: 1 }, retry());
    await voidAction.click();
    await expect(page.locator('#material-return-void-whole')).toBeChecked();
    await page.locator('#material-return-void-some').check();
    await expect(page.locator('#material-return-void-lines li')).toHaveText(['1. ซองเอกสาร (คลัง) ใช้ต่อได้ 2 ซอง', '3. ซองเอกสาร (คลัง) ใช้ต่อไม่ได้ 1 ซอง']);
    // Both lines left are chosen, and the ใช้ต่อไม่ได้ one is voided elsewhere meanwhile: the save is refused as stale
    // until the page is read again, and then sends the line still offered alone, every line in effect (SQ1).
    await page.locator('[data-testid="material-return-void-line-0"]').check();
    await page.locator('[data-testid="material-return-void-line-2"]').check();
    await page.locator('#material-return-void-reason').fill('รับคืนผิดใบ');
    const unusableLineId = (await pool.query('SELECT id FROM material_return_lines WHERE material_return_id = $1 AND position = 2', [voidReturnId])).rows[0].id;
    await new MaterialReturnService({ db: pool }).void(officerUserId, voidReturnId, { expected_version: 2, reason: 'นับซ้ำ', line_ids: [unusableLineId] }, retry());
    await page.locator('#material-return-void-submit').click();
    await expect(page.locator('[data-testid="material-return-void-form-error"]')).toContainText('มีผู้แก้ไขรับคืนวัสดุนี้ไปแล้ว กรุณาโหลดใหม่');
    await page.locator('#material-return-void-reload').click();
    await expect(voidFacts(2)).toHaveText(voidedBy('นับซ้ำ'));
    await expect(page.locator('#material-return-void-lines li')).toHaveText(['1. ซองเอกสาร (คลัง) ใช้ต่อได้ 2 ซอง']);
    await page.locator('#material-return-void-submit').click();
    await expect(page.locator('[data-testid="material-return-voided"]')).toHaveText('ยกเลิกแล้ว');
    await expect(voidAction).toHaveCount(0);
    await expect(voidFacts(0)).toHaveText(voidedBy('รับคืนผิดใบ'));
    await expect(voidFacts(1)).toHaveText(voidedBy('บันทึกซ้ำ'));
    await expect(voidFacts(2)).toHaveText(voidedBy('นับซ้ำ'));
    await expect(page.locator('[data-testid="material-return-history-4"]')).toContainText('เหตุผล: รับคืนผิดใบ');

    // The list marks it, and not the Material Return still in effect.
    await page.goto(`${targetBaseUrl}/material-returns`);
    await expect(page.locator(`[data-testid="material-return-row-voided-${voidReturnId}"]`)).toHaveText('ยกเลิกแล้ว');
    await expect(page.locator(`[data-testid="material-return-row-${keptReturnId}"]`)).toBeVisible();
    await expect(page.locator(`[data-testid="material-return-row-voided-${keptReturnId}"]`)).toHaveCount(0);

    // The Material Request page: the mark, each line's reason, who and when, and both voids in its history.
    await page.goto(`${targetBaseUrl}/material-requests/${voidRequest.id}?from=all`);
    await expect(page.locator(`[data-testid="material-request-return-voided-${voidReturnNumber}"]`)).toHaveText('ยกเลิกแล้ว');
    for (const index of [0, 1, 2]) {
      await expect(page.locator(`[data-testid="material-request-return-line-${voidReturnNumber}-${index}-voided"]`)).toHaveText('ยกเลิกแล้ว');
    }
    await expect(page.locator(`[data-testid="material-request-return-line-${voidReturnNumber}-1-void-facts"]`)).toHaveText(voidedBy('บันทึกซ้ำ'));
    await expect(page.locator(`[data-testid="material-request-return-line-${voidReturnNumber}-1"]`)).toHaveCSS('text-decoration-line', 'line-through');
    await expect(page.locator('#material-request-history li', { hasText: 'ยกเลิกรายการรับคืนวัสดุ' })).toHaveCount(3);

    // The Material Return in effect is not marked.
    await page.goto(`${targetBaseUrl}/material-requests/${keptRequest.id}?from=all`);
    await expect(page.locator(`[data-testid="material-request-return-line-${keptReturnNumber}-0"]`)).toContainText('ใช้ต่อไม่ได้');
    await expect(page.locator(`[data-testid="material-request-return-line-${keptReturnNumber}-0"]`)).toHaveCSS('text-decoration-line', 'none');
    await expect(page.locator(`[data-testid="material-request-return-voided-${keptReturnNumber}"]`)).toHaveCount(0);
    await expect(page.locator(`[data-testid="material-request-return-line-${keptReturnNumber}-0-voided"]`)).toHaveCount(0);
    await expect(page.locator(`[data-testid="material-request-return-line-${keptReturnNumber}-0-void-facts"]`)).toHaveCount(0);

    // The Requester sees the marks with no reason, who or when.
    await switchActor(page, context, requesterUserId);
    await page.goto(`${targetBaseUrl}/material-requests/${voidRequest.id}`);
    await expect(page.locator(`[data-testid="material-request-return-voided-${voidReturnNumber}"]`)).toHaveText('ยกเลิกแล้ว');
    await expect(page.locator(`[data-testid="material-request-return-line-${voidReturnNumber}-1-voided"]`)).toHaveText('ยกเลิกแล้ว');
    await expect(page.locator(`[data-testid^="material-request-return-line-${voidReturnNumber}-"][data-testid$="-void-facts"]`)).toHaveCount(0);
    await expect(page.getByText('บันทึกซ้ำ')).toHaveCount(0);

    // The Material Return in effect is voided elsewhere while its dialog is open: the save is refused as stale, and the
    // reload closes the dialog on it, now ยกเลิกแล้ว.
    await switchActor(page, context, officerUserId);
    await page.goto(`${targetBaseUrl}/material-returns/${keptReturnId}`);
    await voidAction.click();
    await page.locator('#material-return-void-reason').fill('รับคืนผิดใบ');
    await new MaterialReturnService({ db: pool }).void(officerUserId, keptReturnId, { expected_version: 1, reason: 'บันทึกผิด' }, retry());
    await page.locator('#material-return-void-submit').click();
    await expect(page.locator('[data-testid="material-return-void-form-error"]')).toContainText('มีผู้แก้ไขรับคืนวัสดุนี้ไปแล้ว กรุณาโหลดใหม่');
    await page.locator('#material-return-void-reload').click();
    await expect(page.locator('[data-testid="material-return-voided"]')).toHaveText('ยกเลิกแล้ว');
    await expect(page.locator('#material-return-void-form')).toHaveCount(0);
    await expect(voidAction).toHaveCount(0);
  });

  // F013-T5 (#337): คงเหลือ of a Stock Material in its Base Unit, as the database holds it.
  const stockOf = async (stockMaterialId: string): Promise<string> =>
    (await pool.query('SELECT trim_scale(coalesce(sum(base_quantity), 0))::text AS stock FROM stock_movements WHERE stock_material_id = $1', [stockMaterialId])).rows[0].stock;
  const replacementIdOf = async (replacementNumber: string): Promise<string> =>
    (await pool.query('SELECT id FROM replacements WHERE replacement_number = $1', [replacementNumber])).rows[0].id;

  test('Journey F013-T5.1 (J1 ends): a Supply Officer records a Material Return with two ใช้ต่อไม่ได้ lines, presses "จ่ายทดแทน" in its saved notice, is stopped with no line, no date or no reason, is refused above what came back and after today, records both lines, and sees its page, ทดแทนแล้ว, nothing left to replace and the movement "จ่ายทดแทน" with its link', async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    await loginAs(context, officerUserId);
    // What is left of the first Material Issue, 0.5 รีม, and the second's 1 รีม (2 ห่อ, ห่อ now Inactive) come back
    // ใช้ต่อไม่ได้.
    await page.goto(`${targetBaseUrl}/material-requests/${requestId}?from=all`);
    await page.locator('#material-request-return-action').click();
    await expect(page.locator('[data-testid="return-issue-line-1"] h2')).toHaveText('เลขที่จ่าย 2: กระดาษ A4 (คลัง) (หยุดใช้)');
    await page.locator('#return-quantity-0-unusable').fill('0.5');
    await page.locator('#return-quantity-1-unusable').fill('1');
    await page.locator('#material-return-review').click();
    await page.locator('#material-return-submit').click();

    // SQ5: its page says it was saved and offers "จ่ายทดแทน", as the page's own action does.
    await expect(page).toHaveURL(/\/material-returns\/[0-9a-f-]{36}$/);
    const returnId = page.url().split('/').pop()!;
    const returnNumber = (await pool.query('SELECT return_number::text AS n FROM material_returns WHERE id = $1', [returnId])).rows[0].n as string;
    await expect(page.locator('#material-return-saved')).toContainText('บันทึกการรับคืนวัสดุแล้ว');
    await expect(page.locator('#material-return-replace-action')).toHaveText('จ่ายทดแทน');
    await page.locator('#material-return-saved-replace').click();
    await expect(page).toHaveURL(new RegExp(`/material-returns/${returnId}/replacements/new$`));
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(`จ่ายทดแทน เลขที่รับคืน ${returnNumber}`);
    await expect(page.locator('[data-testid="replacement-return-line-0"] h2')).toHaveText('1. กระดาษ A4 (คลัง) (หยุดใช้) ใช้ต่อไม่ได้ 0.5 รีม');
    await expect(page.locator('[data-testid="replacement-return-line-1"] h2')).toHaveText('2. กระดาษ A4 (คลัง) (หยุดใช้) ใช้ต่อไม่ได้ 1 รีม');
    await expect(page.locator('[data-testid="replacement-return-line-facts-1"]')).toHaveText('รายการที่ขอ กระดาษ A4 · คืนมา 1 รีม · ทดแทนได้อีก 1 รีม');
    // The one that came back is offered first, Inactive as it is, with คงเหลือ; no summary before the entry is checked.
    await expect(page.locator('#replacement-stock-material-1 option:checked')).toHaveText('กระดาษ A4 (คลัง) (หยุดใช้)');
    await expect(page.locator('#replacement-unit-1 option:checked')).toHaveText('รีม');
    const stockBefore = await stockOf(storeId);
    await expect(page.locator('[data-testid="replacement-current-stock-1"]')).toHaveText(`คงเหลือ ${stockBefore} รีม`);
    await expect(page.locator('#replacement-date')).toHaveValue(bangkokToday());
    await expect(page.locator('#replacement-return-facts a')).toHaveCount(1);
    await expect(page.locator('#replacement-form, #replacement-none, #replacement-entry-error, [aria-busy="true"]')).toHaveCount(0);

    // No line, then no วันที่จ่ายทดแทน, then no reason: each stops the entry.
    await page.locator('#replacement-review').click();
    await expect(page.locator('#replacement-entry-error')).toHaveText('กรุณากรอกจำนวนที่จ่ายทดแทนอย่างน้อยหนึ่งรายการ');
    await page.locator('#replacement-quantity-1').fill('2');
    await page.locator('#replacement-date').fill('');
    await page.locator('#replacement-review').click();
    await expect(page.locator('#replacement-entry-error')).toHaveText('กรุณากรอกวันที่จ่ายทดแทน');
    await page.locator('#replacement-date').fill(bangkokToday());
    await page.locator('#replacement-review').click();
    await expect(page.locator('#replacement-entry-error')).toHaveText('กรุณากรอกเหตุผล');
    await page.locator('#replacement-reason').fill('กระดาษเปียกใช้ไม่ได้');
    await page.locator('#replacement-recipient').fill('สมชาย ฝ่ายธุรการ');
    await page.locator('#replacement-note').fill('ส่งที่ห้องธุรการ');
    await page.locator('#replacement-review').click();
    // The summary holds only the line with a quantity, with ผู้รับวัสดุ and the note.
    await expect(page.locator('#replacement-entry')).toHaveCount(0);
    await expect(page.locator('[data-testid^="replacement-summary-line-"]')).toHaveCount(1);
    await expect(page.locator('[data-testid="replacement-summary-line-0"] td')).toHaveText(['2. กระดาษ A4 (คลัง)', 'กระดาษ A4 (คลัง) (หยุดใช้)', '2 รีม']);
    await expect(page.locator('#replacement-summary-recipient')).toHaveText('สมชาย ฝ่ายธุรการ');
    await expect(page.locator('#replacement-summary-note')).toHaveText('ส่งที่ห้องธุรการ');
    await expect(page.locator('#replacement-submit')).toHaveText('ยืนยันการจ่ายทดแทน');
    // 2 รีม pass what came back: refused on its line with ทดแทนได้อีก, nothing above it.
    await page.locator('#replacement-submit').click();
    await expect(page.locator('[data-testid="replacement-summary-problems-0"]')).toHaveText('เกินจำนวนที่ทดแทนได้อีก 1 รีม');
    await expect(page.locator('[data-testid="replacement-problems"]')).toHaveCount(0);
    await page.getByRole('button', { name: 'แก้ไข' }).click();
    await expect(page.locator('[data-testid="replacement-row-problems-1"]')).toHaveText('เกินจำนวนที่ทดแทนได้อีก 1 รีม');
    await expect(page.locator('[data-testid="replacement-entry-problems"]')).toHaveCount(0);
    // Refused at once (SQ2): the line again, and a date after today above the lines.
    const tomorrow = new Date(Date.parse(`${bangkokToday()}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    await page.locator('#replacement-date').fill(tomorrow);
    await page.locator('#replacement-review').click();
    await page.locator('#replacement-submit').click();
    const afterToday = `replacement_date must not be after today (${bangkokToday()}, Asia/Bangkok)`;
    await expect(page.locator('[data-testid="replacement-summary-problems-0"]')).toHaveText('เกินจำนวนที่ทดแทนได้อีก 1 รีม');
    await expect(page.locator('[data-testid="replacement-problems"]')).toHaveText(afterToday);
    await page.getByRole('button', { name: 'แก้ไข' }).click();
    await expect(page.locator('[data-testid="replacement-row-problems-1"]')).toHaveText('เกินจำนวนที่ทดแทนได้อีก 1 รีม');
    await expect(page.locator('[data-testid="replacement-row-problems-0"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="replacement-entry-problems"]')).toHaveText(afterToday);
    await page.locator('#replacement-date').fill(bangkokToday());
    await page.locator('#replacement-quantity-0').fill('0.5');
    await page.locator('#replacement-quantity-1').fill('1');
    await page.locator('#replacement-review').click();
    await page.locator('#replacement-submit').click();

    // Saved, its page: วันที่จ่ายทดแทน, the Material Return and the Material Request linked, the reason and the line.
    await expect(page).toHaveURL(/\/replacements\/[0-9a-f-]{36}$/);
    expect(page.url()).toBe(`${targetBaseUrl}/replacements/${await replacementIdOf('1')}`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('จ่ายทดแทน เลขที่จ่ายทดแทน 1');
    await expect(page.locator('#replacement-date-fact')).toHaveText(THAI_DATE);
    await expect(page.locator('#replacement-return-link')).toHaveText(`เลขที่รับคืน ${returnNumber}`);
    await expect(page.locator('#replacement-requester')).toHaveText('requester_return');
    await expect(page.locator('#replacement-recipient-fact')).toHaveText('สมชาย ฝ่ายธุรการ');
    await expect(page.locator('#replacement-reason-fact')).toHaveText('กระดาษเปียกใช้ไม่ได้');
    await expect(page.locator('#replacement-note-fact')).toHaveText('ส่งที่ห้องธุรการ');
    await expect(page.locator('[data-testid="replacement-voided"], [aria-busy="true"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="replacement-line-0"] td')).toHaveText(['1. กระดาษ A4 (คลัง)', 'กระดาษ A4', 'กระดาษ A4 (คลัง)', '0.5 รีม', '0.5 รีม', '0.5 รีม']);
    await expect(page.locator('[data-testid="replacement-line-1"] td')).toHaveText(['2. กระดาษ A4 (คลัง)', 'กระดาษ A4', 'กระดาษ A4 (คลัง)', '1 รีม', '1 รีม', '1 รีม']);
    await expect(page.locator('[data-testid="replacement-line-0-voided"], [data-testid="replacement-line-0-void-facts"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="replacement-line-0"]')).toHaveCSS('text-decoration-line', 'none');
    await expect(page.locator('[data-testid="replacement-history-1"]')).toContainText('จ่ายทดแทน โดย officer_return');
    await expect(page.locator('[data-testid="replacement-history-1"]')).not.toContainText('เหตุผล');
    await expect(page.locator('#back-material-return-link')).toHaveText(`← กลับสู่รับคืนวัสดุ เลขที่รับคืน ${returnNumber}`);

    // Its Material Request: ทดแทนแล้ว apart from คืนแล้ว, its section with the Material Return, the reason and the note,
    // and its history line, each linked.
    await page.locator('#replacement-request-link').click();
    await expect(page).toHaveURL(new RegExp(`/material-requests/${requestId}\\?from=all$`));
    await expect(page.locator('[data-testid="requested-item-replaced-0"]')).toHaveText('ทดแทนแล้ว 1.5 รีม');
    await expect(page.locator('[data-testid="requested-item-returned-0"]')).toHaveText('คืนแล้ว 4 รีม');
    await expect(page.locator('[data-testid="material-request-replacement-voided-1"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="material-request-replacement-facts-1"]')).toHaveText(/^วันที่จ่ายทดแทน \d{1,2} \S+ \d{4} · ผู้รับวัสดุ สมชาย ฝ่ายธุรการ$/);
    await expect(page.locator('[data-testid="material-request-replacement-1"]')).toContainText(`เลขที่รับคืน ${returnNumber} · เหตุผล: กระดาษเปียกใช้ไม่ได้\nหมายเหตุ: ส่งที่ห้องธุรการ`);
    await expect(page.locator('[data-testid="material-request-replacement-line-1-0"] td')).toHaveText(['กระดาษ A4', 'กระดาษ A4 (คลัง)', '0.5 รีม']);
    await expect(page.locator('[data-testid="material-request-replacement-line-1-1"] td')).toHaveText(['กระดาษ A4', 'กระดาษ A4 (คลัง)', '1 รีม']);
    await expect(page.locator('[data-testid="material-request-replacement-line-1-0-voided"], [data-testid="material-request-replacement-line-1-0-void-facts"]')).toHaveCount(0);
    const replaced = page.locator('#material-request-history li', { hasText: 'เลขที่จ่ายทดแทน 1' });
    await expect(replaced.locator('div').first()).toHaveText('จ่ายทดแทน');
    await expect(replaced).toContainText('รายการที่ขอ: กระดาษ A4');
    await replaced.getByRole('link', { name: 'จ่ายทดแทน เลขที่จ่ายทดแทน 1' }).click();
    await expect(page).toHaveURL(new RegExp(`/replacements/${await replacementIdOf('1')}$`));

    // Every ใช้ต่อไม่ได้ line replaced in full: its Material Return offers "ยกเลิกรายการ" alone, and the form nothing.
    await page.locator('#back-material-return-link').click();
    await expect(page).toHaveURL(new RegExp(`/material-returns/${returnId}$`));
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(`รับคืนวัสดุ เลขที่รับคืน ${returnNumber}`);
    await expect(page.locator('#material-return-void-action')).toBeVisible();
    await expect(page.locator('#material-return-replace-action')).toHaveCount(0);
    await page.goto(`${targetBaseUrl}/material-returns/${returnId}/replacements/new`);
    await expect(page.locator('#replacement-none')).toHaveText('ไม่มีรายการใช้ต่อไม่ได้ที่ทดแทนได้อีก');
    await expect(page.locator('#replacement-entry')).toHaveCount(0);

    // คงเหลือ fell by 1.5 รีม, and the movement "จ่ายทดแทน" names the Replacement Number, which opens its page.
    expect(await stockOf(storeId)).toBe(String(Number(stockBefore) - 1.5));
    await page.goto(`${targetBaseUrl}/stock-materials/${storeId}`);
    const movements = page.locator('#stock-movement-table tbody tr', { hasText: 'เลขที่จ่ายทดแทน 1' });
    await expect(movements).toHaveCount(2);
    await expect(movements.first()).toContainText('จ่ายทดแทน');
    await movements.first().getByRole('link', { name: 'เลขที่จ่ายทดแทน 1' }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('จ่ายทดแทน เลขที่จ่ายทดแทน 1');
  });

  test('Journey F013-T5.2: a Supply Officer replaces from Material Return 1 in a Compatible Stock Material, refused above its คงเหลือ with the figures first, the Requester sees ทดแทนแล้ว with no link, a void of Material Return 1 is refused with a link to the Replacement, which is voided; the Administrator is offered neither "จ่ายทดแทน" nor "ยกเลิกรายการ"', async ({
    page,
    context,
  }) => {
    test.setTimeout(150_000);
    // กระดาษ A4 (สำรอง), a Compatible Stock Material of กระดาษ A4 in รีม and ห่อ, with no stock yet.
    const retry = () => ({ retryToken: crypto.randomUUID() });
    const { stock_material_id: spareId } = await new StockMaterialService({ db: pool }).create(
      officerUserId,
      { name: 'กระดาษ A4 (สำรอง)', base_unit: { unit_id: reamId, whole_number_only: false }, alternate_units: [{ unit_id: packId, conversion_factor: '0.5', whole_number_only: false }] },
      retry()
    );
    const { requestable_material_id: paper, version } = (
      await pool.query('SELECT r.id AS requestable_material_id, r.version FROM requested_items i JOIN requestable_materials r ON r.id = i.requestable_material_id WHERE i.id = $1', [itemId])
    ).rows[0];
    await new RequestableMaterialService({ db: pool }).addCompatibleStockMaterial(officerUserId, paper, { stock_material_id: spareId, expected_version: version }, retry());
    const returnOne = `${targetBaseUrl}/material-returns/${await returnIdOf('1')}`;

    // From Material Return 1's own "จ่ายทดแทน": its 0.5 รีม ใช้ต่อไม่ได้, offered in กระดาษ A4 (สำรอง) too.
    await loginAs(context, officerUserId);
    await page.goto(returnOne);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('รับคืนวัสดุ เลขที่รับคืน 1');
    // Opened on its own, it says nothing of a save.
    await expect(page.locator('#material-return-saved')).toHaveCount(0);
    await page.locator('#material-return-replace-action').click();
    await expect(page.locator('#replacement-stock-material-0 option')).toHaveText(['กระดาษ A4 (คลัง) (หยุดใช้)', 'กระดาษ A4 (สำรอง)']);
    await expect(page.locator('#replacement-stock-material-0 option:checked')).toHaveText('กระดาษ A4 (คลัง) (หยุดใช้)');
    await page.locator('#replacement-stock-material-0').selectOption({ label: 'กระดาษ A4 (สำรอง)' });
    await expect(page.locator('#replacement-unit-0 option:checked')).toHaveText('รีม');
    // With no Stock Movement, คงเหลือ 0.
    await expect(page.locator('[data-testid="replacement-current-stock-0"]')).toHaveText('คงเหลือ 0 รีม');

    // 0.25 รีม from an Opening Balance; read again, the Unit chosen stays while its Stock Material offers it.
    const balances = new OpeningBalanceService({ db: pool });
    const { opening_balance_id: spareBalance } = await balances.create(
      officerUserId,
      { as_of_date: '2026-09-30', source: 'สมุดคุมวัสดุ', lines: [{ stock_material_id: spareId, unit_id: reamId, quantity: '0.25' }] },
      retry()
    );
    await balances.confirm(officerUserId, spareBalance, { expected_version: 1 }, retry());
    await page.reload();
    await page.locator('#replacement-stock-material-0').selectOption({ label: 'กระดาษ A4 (สำรอง)' });
    await expect(page.locator('[data-testid="replacement-current-stock-0"]')).toHaveText('คงเหลือ 0.25 รีม');
    await page.locator('#replacement-unit-0').selectOption({ label: 'ห่อ' });
    await page.locator('#replacement-stock-material-0').selectOption({ label: 'กระดาษ A4 (คลัง) (หยุดใช้)' });
    await expect(page.locator('#replacement-unit-0 option:checked')).toHaveText('รีม');
    await page.locator('#replacement-stock-material-0').selectOption({ label: 'กระดาษ A4 (สำรอง)' });
    await expect(page.locator('#replacement-unit-0 option:checked')).toHaveText('ห่อ');
    // 1 ห่อ, 0.5 รีม, is more than คงเหลือ: refused with the figures; 0.5 ห่อ is taken, with no ผู้รับวัสดุ or note.
    await page.locator('#replacement-quantity-0').fill('1');
    await page.locator('#replacement-reason').fill('ชำรุด');
    await page.locator('#replacement-review').click();
    await expect(page.locator('[data-testid="replacement-summary-line-0"] td')).toHaveText(['2. กระดาษ A4 (คลัง)', 'กระดาษ A4 (สำรอง)', '1 ห่อ']);
    await expect(page.locator('#replacement-summary-recipient')).toHaveText('-');
    await expect(page.locator('#replacement-summary-note')).toHaveText('-');
    await page.locator('#replacement-submit').click();
    await expect(page.locator('[data-testid="replacement-shortfalls"] li')).toHaveText(['กระดาษ A4 (สำรอง): คงเหลือ 0.25 รีม (ขาดอีก 0.25 รีม)']);
    await page.getByRole('button', { name: 'แก้ไข' }).click();
    await page.locator('#replacement-quantity-0').fill('0.5');
    await page.locator('#replacement-review').click();
    await page.locator('#replacement-submit').click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('จ่ายทดแทน เลขที่จ่ายทดแทน 2');
    const replacementTwo = page.url();
    await expect(page.locator('#replacement-recipient-fact')).toHaveText('-');
    await expect(page.locator('#replacement-note-fact')).toHaveText('-');
    await expect(page.locator('[data-testid="replacement-line-0"] td')).toHaveText(['2. กระดาษ A4 (คลัง)', 'กระดาษ A4', 'กระดาษ A4 (สำรอง)', '0.5 ห่อ', '0.25 รีม', '0.25 รีม']);
    expect(await stockOf(spareId)).toBe('0');

    // The Requester: ทดแทนแล้ว and what was handed out, with no link, reason or Material Return.
    await switchActor(page, context, requesterUserId);
    await page.goto(`${targetBaseUrl}/material-requests/${requestId}`);
    await expect(page.locator('[data-testid="requested-item-replaced-0"]')).toHaveText('ทดแทนแล้ว 1.75 รีม');
    await expect(page.locator('[data-testid="material-request-replacement-facts-2"]')).toHaveText(/^วันที่จ่ายทดแทน \d{1,2} \S+ \d{4} · ผู้รับวัสดุ -$/);
    await expect(page.locator('[data-testid="material-request-replacement-line-2-0"] td')).toHaveText(['กระดาษ A4', 'กระดาษ A4 (สำรอง)', '0.5 ห่อ']);
    await expect(page.locator('#material-request-replacements').getByRole('link')).toHaveCount(0);
    await expect(page.locator('#material-request-replacements')).not.toContainText('เหตุผล');

    // The Administrator reads both pages with nothing to press.
    await switchActor(page, context, adminUserId);
    await page.goto(returnOne);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('รับคืนวัสดุ เลขที่รับคืน 1');
    await expect(page.locator('#material-return-replace-action')).toHaveCount(0);
    await expect(page.locator('#material-return-void-action')).toHaveCount(0);
    await page.goto(replacementTwo);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('จ่ายทดแทน เลขที่จ่ายทดแทน 2');
    await expect(page.locator('#replacement-void-action')).toHaveCount(0);

    // A correction of the Opening Balance's quantity is refused, naming Replacement 2 with a link to its page (R12).
    await switchActor(page, context, officerUserId);
    await page.goto(`${targetBaseUrl}/opening-balances/${spareBalance}/correct`);
    await page.locator('#opening-balance-line-0-quantity').fill('1');
    await page.locator('#opening-balance-correction-reason').fill('นับใหม่');
    await page.locator('#opening-balance-correction-submit').click();
    const corrected = page.locator('[data-testid="opening-balance-correction-problems"] li');
    await expect(corrected).toHaveCount(1);
    await expect(corrected).toContainText('รายการที่ 1: ');
    await corrected.getByRole('link', { name: 'เลขที่จ่ายทดแทน 2' }).click();
    await expect(page).toHaveURL(replacementTwo);

    // A void of Material Return 1 is held by Replacement 2, linked; voided, Replacement 2 gives its 0.25 รีม back.
    await page.goto(returnOne);
    await page.locator('#material-return-void-action').click();
    await page.locator('#material-return-void-reason').fill('บันทึกผิด');
    await page.locator('#material-return-void-submit').click();
    await expect(page.locator('[data-testid="material-return-void-held-by"] a')).toHaveText(['จ่ายทดแทน เลขที่จ่ายทดแทน 2']);
    await page.locator('[data-testid="material-return-void-held-by"] a').click();
    await expect(page).toHaveURL(replacementTwo);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('จ่ายทดแทน เลขที่จ่ายทดแทน 2');
    await expect(page.locator('#replacement-void-form')).toHaveCount(0);
    await page.locator('#replacement-void-action').click();
    await expect(page.locator('#replacement-void-action')).toHaveCount(0);
    await expect(page.locator('#replacement-void-lines')).toHaveCount(0);
    await page.locator('#replacement-void-submit').click();
    await expect(page.locator('[data-testid="replacement-void-form-error"]')).toHaveText('กรุณากรอกเหตุผลที่ยกเลิก');
    await page.locator('#replacement-void-reason').fill('จ่ายผิดรายการ');
    await page.locator('#replacement-void-submit').click();
    await expect(page.locator('[data-testid="replacement-voided"]')).toHaveText('ยกเลิกแล้ว');
    await expect(page.locator('[data-testid="replacement-line-0"]')).toHaveCSS('text-decoration-line', 'line-through');
    await expect(page.locator('[data-testid="replacement-line-0-void-facts"]')).toHaveText(
      /^ยกเลิกแล้ว: จ่ายผิดรายการ โดย officer_return เมื่อ \d{1,2} \S+ \d{4} เวลา \d{2}:\d{2}$/
    );
    await expect(page.locator('[data-testid="replacement-history-2"]')).toContainText('ยกเลิกรายการ โดย officer_return');
    await expect(page.locator('[data-testid="replacement-history-2"]')).toContainText('เหตุผล: จ่ายผิดรายการ');
    await expect(page.locator('#replacement-void-action')).toHaveCount(0);
    expect(await stockOf(spareId)).toBe('0.25');
    await page.goto(`${targetBaseUrl}/stock-materials/${spareId}`);
    await expect(page.locator('#stock-movement-table tbody tr', { hasText: 'เลขที่จ่ายทดแทน 2' })).toHaveCount(2);
    await expect(page.locator('#stock-movement-table tbody tr', { hasText: 'กลับรายการ' })).toContainText('เลขที่จ่ายทดแทน 2');

    // Its Material Request: ทดแทนแล้ว back to 1.5 รีม, and the void on its history.
    await page.goto(`${targetBaseUrl}/material-requests/${requestId}?from=all`);
    await expect(page.locator('[data-testid="requested-item-replaced-0"]')).toHaveText('ทดแทนแล้ว 1.5 รีม');
    await expect(page.locator('[data-testid="material-request-replacement-voided-2"]')).toHaveText('ยกเลิกแล้ว');
    await expect(page.locator('[data-testid="material-request-replacement-2"]')).toContainText('เหตุผล: ชำรุด');
    await expect(page.locator('[data-testid="material-request-replacement-2"]')).not.toContainText('หมายเหตุ');
    await expect(page.locator('#material-request-history li', { hasText: 'ยกเลิกรายการจ่ายทดแทน' })).toContainText('เลขที่จ่ายทดแทน 2');

    // One line of Replacement 1 voided: a line must be chosen, the one chosen alone is voided, and the rest stays.
    const replacementOne = `${targetBaseUrl}/replacements/${await replacementIdOf('1')}`;
    const storeBefore = await stockOf(storeId);
    await page.goto(replacementOne);
    await page.locator('#replacement-void-action').click();
    await page.locator('#replacement-void-some').check();
    await expect(page.locator('#replacement-void-lines li')).toHaveText(['1. กระดาษ A4 (คลัง) 0.5 รีม', '2. กระดาษ A4 (คลัง) 1 รีม']);
    await page.locator('#replacement-void-reason').fill('จ่ายเกิน');
    await page.locator('#replacement-void-submit').click();
    await expect(page.locator('[data-testid="replacement-void-form-error"]')).toHaveText('กรุณาเลือกรายการที่จะยกเลิก');
    await page.locator('[data-testid="replacement-void-line-1"]').check();
    await page.locator('[data-testid="replacement-void-line-1"]').uncheck();
    await page.locator('#replacement-void-submit').click();
    await expect(page.locator('[data-testid="replacement-void-form-error"]')).toHaveText('กรุณาเลือกรายการที่จะยกเลิก');
    await page.locator('[data-testid="replacement-void-line-1"]').check();
    await page.locator('#replacement-void-submit').click();
    await expect(page.locator('[data-testid="replacement-line-1-voided"]')).toHaveText('ยกเลิกแล้ว');
    await expect(page.locator('[data-testid="replacement-line-1"]')).toHaveCSS('text-decoration-line', 'line-through');
    await expect(page.locator('[data-testid="replacement-line-1-void-facts"]')).toHaveText(/^ยกเลิกแล้ว: จ่ายเกิน โดย officer_return เมื่อ /);
    await expect(page.locator('[data-testid="replacement-line-0"]')).toHaveCSS('text-decoration-line', 'none');
    await expect(page.locator('[data-testid="replacement-line-0-voided"], [data-testid="replacement-line-0-void-facts"], [data-testid="replacement-voided"]')).toHaveCount(0);
    await expect(page.locator('#replacement-void-action')).toBeVisible();
    expect(await stockOf(storeId)).toBe(String(Number(storeBefore) + 1));
    await page.goto(`${targetBaseUrl}/material-requests/${requestId}?from=all`);
    await expect(page.locator('[data-testid="requested-item-replaced-0"]')).toHaveText('ทดแทนแล้ว 0.5 รีม');
    await expect(page.locator('[data-testid="material-request-replacement-line-1-1"]')).toHaveCSS('text-decoration-line', 'line-through');
    await expect(page.locator('[data-testid="material-request-replacement-line-1-1-voided"]')).toHaveText('ยกเลิกแล้ว');
    await expect(page.locator('[data-testid="material-request-replacement-line-1-1-void-facts"]')).toHaveText(/^ยกเลิกแล้ว: จ่ายเกิน โดย officer_return เมื่อ /);
    await expect(page.locator('[data-testid="material-request-replacement-line-1-0"]')).toHaveCSS('text-decoration-line', 'none');
    await expect(page.locator('[data-testid="material-request-replacement-voided-1"]')).toHaveCount(0);
    // The Requester sees the line struck through, with no void facts.
    await switchActor(page, context, requesterUserId);
    await page.goto(`${targetBaseUrl}/material-requests/${requestId}`);
    await expect(page.locator('[data-testid="material-request-replacement-line-1-1"]')).toHaveCSS('text-decoration-line', 'line-through');
    await expect(page.locator('[data-testid="material-request-replacement-line-1-1-voided"]')).toHaveText('ยกเลิกแล้ว');
    await expect(page.locator('[data-testid="material-request-replacement-line-1-1-void-facts"]')).toHaveCount(0);
  });

  test('Journey F013-T5.3: the Replacement form and page say they are loading, say when a read fails, wait for the session\'s token, fail closed when the grant goes, and ask for a sign-in when the session goes', async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    await loginAs(context, officerUserId);
    const returnOneId = await returnIdOf('1');
    const formUrl = `${targetBaseUrl}/material-returns/${returnOneId}/replacements/new`;
    const isContext = (url: URL) => url.pathname.endsWith(`/material-returns/${returnOneId}/replacement-context`);
    const fillEntry = async () => {
      await page.locator('#replacement-quantity-0').fill('0.1');
      await page.locator('#replacement-reason').fill('ชำรุด');
      await page.locator('#replacement-review').click();
    };

    // The form's read is slow, then fails.
    let answer: () => void = () => undefined;
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    await page.route(isContext, async (route) => {
      await answered;
      await route.fulfill({ status: 500, body: '{}' });
    });
    await page.goto(formUrl);
    await expect(page.getByRole('status')).toHaveText('กำลังโหลดข้อมูลรับคืนวัสดุ...');
    answer();
    await expect(page.locator('#replacement-error')).toHaveText('เกิดข้อผิดพลาดในการโหลดข้อมูลรับคืนวัสดุ');
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(0);
    await page.unroute(isContext);

    // The summary waits for the session's token (#135).
    await delaySessionCheck(page);
    await page.goto(formUrl);
    await fillEntry();
    await expect(page.locator('#replacement-form')).toHaveCount(0);
    await endSessionDelay(page);
    await expect(page.locator('#replacement-form')).toBeVisible();

    // The grant goes while the summary is open: the save is refused, and the form, read again, fails closed.
    await page.goto(formUrl);
    await fillEntry();
    await pool.query(`DELETE FROM user_roles WHERE user_id = $1 AND role_id = 'SUPPLY_OFFICER'`, [officerUserId]);
    try {
      await page.locator('#replacement-submit').click();
      await expect(page.locator('#replacement-error')).toHaveText('คุณไม่มีสิทธิ์จ่ายทดแทน (403 Forbidden)');
      await expect(page.locator('#replacement-form')).toHaveCount(0);
      await expect(page.getByRole('heading', { level: 1 })).toHaveCount(0);
    } finally {
      await pool.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'SUPPLY_OFFICER')`, [officerUserId]);
    }

    // The session goes while the summary is open: the save is refused, and the form asks for a sign-in.
    await page.goto(formUrl);
    await fillEntry();
    await signOutAfterRead(page.locator('#replacement-submit'));
    await page.locator('#replacement-submit').click();
    await expect(page).toHaveURL(/\/login$/);
    expect((await pool.query('SELECT count(*)::int AS n FROM replacements')).rows[0].n).toBe(2);

    // The page's read fails, and is offered again.
    await loginAs(context, officerUserId);
    const pageUrl = `${targetBaseUrl}/replacements/${await replacementIdOf('1')}`;
    const isPage = (url: URL) => url.pathname === `/replacements/${pageUrl.split('/').pop()}`;
    let answerPage: () => void = () => undefined;
    const pageAnswered = new Promise<void>((resolve) => {
      answerPage = resolve;
    });
    await page.route(isPage, async (route) => {
      if (route.request().resourceType() === 'document') {
        await route.continue();
        return;
      }
      await pageAnswered;
      await route.fulfill({ status: 500, body: '{}' });
    });
    await page.goto(pageUrl);
    await expect(page.getByRole('status')).toHaveText('กำลังโหลดข้อมูลจ่ายทดแทน...');
    answerPage();
    await expect(page.locator('#replacement-page-error')).toContainText('เกิดข้อผิดพลาดในการโหลดข้อมูลจ่ายทดแทน');
    await expect(page.getByRole('status')).toHaveCount(0);
    await expect(page.locator('#back-material-return-list-link')).toHaveText('← กลับสู่รับคืนวัสดุ');
    await page.unroute(isPage);
    await page.locator('#replacement-page-retry').click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('จ่ายทดแทน เลขที่จ่ายทดแทน 1');

    // No such Replacement, or an id that is none: said, with nothing to try again.
    await page.goto(`${targetBaseUrl}/replacements/${crypto.randomUUID()}`);
    await expect(page.locator('#replacement-page-error')).toHaveText('ไม่พบจ่ายทดแทนที่ระบุ (404 Not Found)');
    await expect(page.locator('#replacement-page-retry')).toHaveCount(0);
    await page.goto(`${targetBaseUrl}/replacements/abc`);
    await expect(page.locator('#replacement-page-error')).toHaveText('ไม่พบจ่ายทดแทนที่ระบุ');
    await expect(page.locator('#replacement-page-retry')).toHaveCount(0);

    // A Material Return without a Material Request: no Material Request named, and nothing to replace.
    await page.goto(`${targetBaseUrl}/material-returns/${await returnIdOf('27')}/replacements/new`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('จ่ายทดแทน เลขที่รับคืน 27');
    await expect(page.locator('#replacement-return-facts')).toHaveText(/^รับคืนวัสดุ \d{1,2} \S+ \d{4}$/);
    await expect(page.locator('#replacement-none')).toBeVisible();

    await page.goto(pageUrl);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('จ่ายทดแทน เลขที่จ่ายทดแทน 1');

    // Its void waits for the token; the grant goes while it is open: refused, and the page, read again, fails closed.
    await delaySessionCheck(page);
    await page.reload();
    await page.locator('#replacement-void-action').click();
    await expect(page.locator('#replacement-void-form')).toHaveCount(0);
    await endSessionDelay(page);
    await page.locator('#replacement-void-reason').fill('บันทึกผิด');
    await pool.query(`DELETE FROM user_roles WHERE user_id = $1 AND role_id = 'SUPPLY_OFFICER'`, [officerUserId]);
    try {
      await page.locator('#replacement-void-submit').click();
      await expect(page.locator('#replacement-void-form')).toHaveCount(0);
      await expect(page.locator('#replacement-page-error')).toHaveText('คุณไม่มีสิทธิ์เข้าถึงข้อมูลจ่ายทดแทน (403 Forbidden)');
      await expect(page.locator('#replacement-page-retry')).toHaveCount(0);
      await expect(page.getByRole('heading', { level: 1 })).toHaveCount(0);
    } finally {
      await pool.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'SUPPLY_OFFICER')`, [officerUserId]);
    }

    // The session goes while the void is open: refused, and the page asks for a sign-in.
    await page.reload();
    await page.locator('#replacement-void-action').click();
    await page.locator('#replacement-void-reason').fill('บันทึกผิด');
    await signOutAfterRead(page.locator('#replacement-void-submit'));
    await page.locator('#replacement-void-submit').click();
    await expect(page).toHaveURL(/\/login$/);
    expect((await pool.query("SELECT count(*)::int AS n FROM replacements WHERE replacement_number = 1 AND NOT is_voided")).rows[0].n).toBe(1);

    // It is voided elsewhere while its void is open: the save is refused as stale, and the reload closes the void on
    // it, now ยกเลิกแล้ว.
    await loginAs(context, officerUserId);
    await page.goto(pageUrl);
    await page.locator('#replacement-void-action').click();
    await page.locator('#replacement-void-reason').fill('บันทึกผิด');
    const { id: replacementOne, version: versionOne } = (await pool.query('SELECT id, version FROM replacements WHERE replacement_number = 1')).rows[0];
    await new ReplacementService({ db: pool }).void(officerUserId, replacementOne, { expected_version: versionOne, reason: 'บันทึกผิด' }, { retryToken: crypto.randomUUID() });
    await page.locator('#replacement-void-submit').click();
    await expect(page.locator('[data-testid="replacement-void-form-error"]')).toContainText('มีผู้แก้ไขจ่ายทดแทนนี้ไปแล้ว กรุณาโหลดใหม่');
    await page.locator('#replacement-void-reload').click();
    await expect(page.locator('[data-testid="replacement-voided"]')).toHaveText('ยกเลิกแล้ว');
    await expect(page.locator('#replacement-void-form, #replacement-void-action')).toHaveCount(0);
  });

  // F013-T6 (#338): แฟ้มเอกสาร in แฟ้ม, with two Compatible Stock Materials holding 10 แฟ้ม each from an Opening Balance,
  // and a Material Request of `asked` แฟ้ม from the Requester, ให้จ่าย in full half from each and handed out in one
  // Material Issue of two lines: the Material Request, the Material Issue, its lines and the Stock Materials.
  const folderUnit = { id: '' };
  const foldersHandedOut = async (asked: string) => {
    const retry = () => ({ retryToken: crypto.randomUUID() });
    if (folderUnit.id === '') {
      folderUnit.id = (await new CatalogListService({ db: pool }).add(officerUserId, 'unit', { name: 'แฟ้ม' }, retry())).id;
    }
    const stockMaterials = new StockMaterialService({ db: pool });
    const suffix = crypto.randomUUID().slice(0, 4);
    const { stock_material_id: store } = await stockMaterials.create(officerUserId, { name: `แฟ้มเอกสาร ${suffix} (คลัง)`, base_unit: { unit_id: folderUnit.id } }, retry());
    const { stock_material_id: spare } = await stockMaterials.create(officerUserId, { name: `แฟ้มเอกสาร ${suffix} (สำรอง)`, base_unit: { unit_id: folderUnit.id } }, retry());
    const requestables = new RequestableMaterialService({ db: pool });
    const { requestable_material_id: folders } = await requestables.create(officerUserId, { name: `แฟ้มเอกสาร ${suffix}`, request_unit_id: folderUnit.id }, retry());
    for (const stockMaterial of [store, spare]) {
      const { version } = (await pool.query('SELECT version FROM requestable_materials WHERE id = $1', [folders])).rows[0];
      await requestables.addCompatibleStockMaterial(officerUserId, folders, { stock_material_id: stockMaterial, expected_version: version }, retry());
    }
    const balances = new OpeningBalanceService({ db: pool });
    const { opening_balance_id: balanceId } = await balances.create(
      officerUserId,
      {
        as_of_date: '2026-09-30',
        source: 'สมุดคุมวัสดุ',
        lines: [
          { stock_material_id: store, unit_id: folderUnit.id, quantity: '10' },
          { stock_material_id: spare, unit_id: folderUnit.id, quantity: '10' },
        ],
      },
      retry()
    );
    await balances.confirm(officerUserId, balanceId, { expected_version: 1 }, retry());
    const { material_request_id: id } = await new MaterialRequestService({ db: pool }).create(
      requesterUserId,
      { requested_items: [{ requestable_material_id: folders, requested_quantity: asked }] },
      retry()
    );
    const item = (await pool.query('SELECT id FROM requested_items WHERE material_request_id = $1', [id])).rows[0].id as string;
    const half = String(Number(asked) / 2);
    await new MaterialRequestDecisionService({ db: pool }).decide(
      officerUserId,
      id,
      item,
      { expected_version: 1, outcome: 'ALLOWED', planned_allocations: [{ stock_material_id: store, quantity: half }, { stock_material_id: spare, quantity: half }] },
      { mayCancelAs: null, mayDecide: true, mayViewPlan: true, mayIssue: true },
      retry()
    );
    const { material_issue_id: issueId, issue_number: issueNumber } = await new MaterialIssueService({ db: pool }).record(
      officerUserId,
      id,
      {
        expected_version: 2,
        issue_date: bangkokToday(),
        lines: [
          { requested_item_id: item, stock_material_id: store, quantity: half },
          { requested_item_id: item, stock_material_id: spare, quantity: half },
        ],
      },
      retry()
    );
    const lines = (await pool.query('SELECT id FROM material_issue_lines WHERE material_issue_id = $1 ORDER BY position', [issueId])).rows.map(({ id: lineId }) => lineId as string);
    return { id, issueId, issueNumber, lines, store, spare, suffix };
  };
  const voidedByOfficer = (reason: string) => new RegExp(`^ยกเลิกแล้ว: ${reason} โดย officer_return เมื่อ \\d{1,2} \\S+ \\d{4} เวลา \\d{2}:\\d{2}$`);

  test('Journey F013-T6.1 (J2): a Supply Officer lowers Issue Line 2 to the 1 แฟ้ม that came back of it with a reason, and sees the correction in its history, ค้างจ่าย 1 แฟ้ม on the Material Request page and "กลับรายการ" among its movements; a void of one Issue Line is then refused with a link to the Material Return naming it, which is voided; the line is then voided with its reason, struck through as ยกเลิกแล้ว, ค้างจ่าย comes back on the Material Request page and "กลับรายการ" among the movements, the other line staying in effect under its Material Return', async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    const retry = () => ({ retryToken: crypto.randomUUID() });
    const { id, issueId, issueNumber, lines, store, spare, suffix } = await foldersHandedOut('4');
    // 1 แฟ้ม of each line comes back ใช้ต่อได้, each in its own Material Return.
    const returns = new MaterialReturnService({ db: pool });
    const first = await returns.record(
      officerUserId,
      id,
      { expected_version: 3, return_date: bangkokToday(), lines: [{ material_issue_line_id: lines[0], is_usable: true, quantity: '1', unit_id: folderUnit.id }] },
      retry()
    );
    const second = await returns.record(
      officerUserId,
      id,
      { expected_version: 4, return_date: bangkokToday(), lines: [{ material_issue_line_id: lines[1], is_usable: true, quantity: '1', unit_id: folderUnit.id }] },
      retry()
    );
    const issuePage = `${targetBaseUrl}/material-issues/${issueId}`;
    const row = (position: number) => page.locator(`[data-testid="material-issue-line-${position}"]`);
    const voidAction = page.locator('#material-issue-void-action');

    await loginAs(context, officerUserId);
    await page.goto(issuePage);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(`การจ่ายวัสดุ เลขที่จ่าย ${issueNumber}`);
    await expect(page.locator('[data-testid="material-issue-history-1"]')).toContainText('จ่ายวัสดุ โดย officer_return');
    await expect(page.locator('[data-testid="material-issue-history-1"]')).not.toContainText('เหตุผล');
    await expect(page.locator('#material-issue-return-action')).toBeVisible();
    await expect(page.locator('#material-issue-corrected')).toHaveCount(0);

    // J2's last step (F013-T7, #339 SQ2): line 2 handed out 2 แฟ้ม where 1 went, the one Material Return `second` took
    // back; the Supply Officer lowers it to 1 แฟ้ม with a reason.
    await page.locator('#material-issue-correct-action').click();
    await expect(page).toHaveURL(`${issuePage}/correct`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(`แก้ไขรายการที่บันทึกผิด การจ่ายวัสดุ เลขที่จ่าย ${issueNumber}`);
    await expect(page.locator('#correct-line-quantity-1')).toHaveValue('2');
    await expect(page.locator('[data-testid="correct-line-returned-1"]')).toHaveText(`รับคืนแล้ว 1 แฟ้ม: เลขที่รับคืน ${second.return_number}`);
    await page.locator('#correct-line-quantity-1').fill('1');
    await page.locator('#material-issue-correct-reason').fill('จ่ายจริง 1 แฟ้ม');
    await page.locator('#material-issue-correct-review').click();
    await expect(page.locator('#material-issue-correct-summary > li')).toHaveText([
      `รายการที่ 2: แฟ้มเอกสาร ${suffix} (สำรอง) 2 แฟ้ม → แฟ้มเอกสาร ${suffix} (สำรอง) 1 แฟ้ม`,
      'เหตุผล: จ่ายจริง 1 แฟ้ม',
    ]);
    await page.locator('#material-issue-correct-submit').click();
    await expect(page).toHaveURL(issuePage);
    await expect(page.locator('#material-issue-corrected')).toHaveText('บันทึกการแก้ไขรายการที่บันทึกผิดแล้ว');
    await expect(row(1)).toContainText('1 แฟ้ม');
    await expect(page.locator('[data-testid="material-issue-history-2"]')).toContainText('แก้ไขรายการที่บันทึกผิด โดย officer_return');
    await expect(page.locator('[data-testid="material-issue-history-2"]')).toContainText('เหตุผล: จ่ายจริง 1 แฟ้ม');
    await expect(page.locator('[data-testid="material-issue-history-2-changes"] li')).toHaveText([
      'รายการที่ 2: จำนวนที่จ่าย 2 → 1, อัตราแปลง 1 → 1, จำนวน (หน่วยนับหลัก) 2 → 1, จำนวน (หน่วยที่ขอ) 2 → 1, อัตราแปลงหน่วยที่ขอ 1 → 1',
    ]);
    // The notice is said once: read again, the page does not say it.
    await page.reload();
    await expect(page.locator('[data-testid="material-issue-history-2"]')).toBeVisible();
    await expect(page.locator('#material-issue-corrected')).toHaveCount(0);
    // ค้างจ่าย 1 แฟ้ม on the Material Request page, with the correction in its history.
    await page.goto(`${targetBaseUrl}/material-requests/${id}?from=all`);
    await expect(page.locator('#material-request-state')).toHaveText('จ่ายบางส่วน');
    await expect(page.locator('[data-testid="requested-item-issued-0"]')).toHaveText('จ่ายแล้ว 3 แฟ้ม\nค้างจ่าย 1 แฟ้ม');
    const correctionEntry = page.locator('#material-request-history li', { hasText: 'แก้ไขรายการจ่ายวัสดุที่บันทึกผิด' });
    await expect(correctionEntry).toHaveCount(1);
    await expect(correctionEntry).toContainText(`เลขที่จ่าย ${issueNumber}`);
    // "กลับรายการ" of the 2 แฟ้ม handed out, and the 1 แฟ้ม as corrected, among the movements of สำรอง: 10 less 2, 1 back,
    // the 2 given back and the 1 handed out again.
    await page.goto(`${targetBaseUrl}/stock-materials/${spare}`);
    const issueCell = page.getByRole('cell', { name: `เลขที่จ่าย ${issueNumber}`, exact: true });
    const correctedReversal = page.locator('#stock-movement-table tbody tr').filter({ hasText: 'กลับรายการ' }).filter({ has: issueCell });
    await expect(correctedReversal).toHaveCount(1);
    await expect(correctedReversal).toContainText('2 แฟ้ม');
    expect(await stockOf(spare)).toBe('10');
    await page.goto(issuePage);

    // The first line, refused: Material Return `first` names it, with a link to its page.
    await voidAction.click();
    await expect(voidAction).toHaveCount(0);
    await expect(page.locator('#material-issue-void-whole')).toBeChecked();
    await expect(page.locator('#material-issue-void-lines')).toHaveCount(0);
    await page.locator('#material-issue-void-some').check();
    await expect(page.locator('#material-issue-void-lines li')).toHaveText([
      `1. แฟ้มเอกสาร ${suffix} แฟ้มเอกสาร ${suffix} (คลัง) 2 แฟ้ม`,
      `2. แฟ้มเอกสาร ${suffix} แฟ้มเอกสาร ${suffix} (สำรอง) 1 แฟ้ม`,
    ]);
    await page.locator('#material-issue-void-reason').fill('จ่ายผิดคลัง');
    await page.locator('#material-issue-void-submit').click();
    await expect(page.locator('[data-testid="material-issue-void-form-error"]')).toHaveText('กรุณาเลือกรายการที่จะยกเลิก');
    // The second line, chosen and then left out, is not sent: only Material Return `first` is named.
    await page.locator('[data-testid="material-issue-void-line-1"]').check();
    await page.locator('[data-testid="material-issue-void-line-1"]').uncheck();
    await page.locator('[data-testid="material-issue-void-line-0"]').check();
    await page.locator('#material-issue-void-submit').click();
    await expect(page.locator('[data-testid="material-issue-void-held-by"] a')).toHaveText([`รับคืนวัสดุ เลขที่รับคืน ${first.return_number}`]);
    // Back to the whole Material Issue, the line chosen is not sent: both Material Returns are named.
    await page.locator('#material-issue-void-whole').check();
    await page.locator('#material-issue-void-submit').click();
    await expect(page.locator('[data-testid="material-issue-void-held-by"] a')).toHaveText([
      `รับคืนวัสดุ เลขที่รับคืน ${first.return_number}`,
      `รับคืนวัสดุ เลขที่รับคืน ${second.return_number}`,
    ]);
    await expect(page.locator('[data-testid="material-issue-line-0-voided"]')).toHaveCount(0);
    await page.locator('[data-testid="material-issue-void-held-by"] a').first().click();
    await expect(page).toHaveURL(`${targetBaseUrl}/material-returns/${first.material_return_id}`);

    // Material Return `first` is voided (F013-T4), and the void of the first line goes through.
    await page.locator('#material-return-void-action').click();
    await page.locator('#material-return-void-reason').fill('รับคืนผิดใบ');
    await page.locator('#material-return-void-submit').click();
    await expect(page.locator('[data-testid="material-return-voided"]')).toHaveText('ยกเลิกแล้ว');
    await page.goto(issuePage);
    await voidAction.click();
    await page.locator('#material-issue-void-some').check();
    await page.locator('[data-testid="material-issue-void-line-0"]').check();
    await page.locator('#material-issue-void-reason').fill('จ่ายผิดคลัง');
    await page.locator('#material-issue-void-submit').click();
    await expect(page.locator('#material-issue-void-form')).toHaveCount(0);
    await expect(page.locator('[data-testid="material-issue-line-0-voided"]')).toHaveText('ยกเลิกแล้ว');
    await expect(row(0)).toHaveCSS('text-decoration-line', 'line-through');
    await expect(page.locator('[data-testid="material-issue-line-0-void-facts"]')).toHaveText(voidedByOfficer('จ่ายผิดคลัง'));
    await expect(row(1)).toHaveCSS('text-decoration-line', 'none');
    await expect(page.locator('[data-testid="material-issue-line-1-voided"], [data-testid="material-issue-line-1-void-facts"], [data-testid="material-issue-voided"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="material-issue-history-3"]')).toContainText('ยกเลิกรายการ โดย officer_return');
    await expect(page.locator('[data-testid="material-issue-history-3"]')).toContainText('เหตุผล: จ่ายผิดคลัง');
    await expect(voidAction).toBeVisible();
    await expect(page.locator('#material-issue-return-action')).toBeVisible();
    // 10 แฟ้ม less 2 handed out, 1 back and its void, and the 2 the void gives back.
    expect(await stockOf(store)).toBe('10');

    // The Material Request page: ค้างจ่าย 3 แฟ้ม, the line struck through with its reason, and the void in its history.
    await page.goto(`${targetBaseUrl}/material-requests/${id}?from=all`);
    await expect(page.locator('#material-request-state')).toHaveText('จ่ายบางส่วน');
    await expect(page.locator('[data-testid="requested-item-issued-0"]')).toHaveText('จ่ายแล้ว 1 แฟ้ม\nค้างจ่าย 3 แฟ้ม');
    await expect(page.locator(`[data-testid="material-request-issue-line-${issueNumber}-0"]`)).toHaveCSS('text-decoration-line', 'line-through');
    await expect(page.locator(`[data-testid="material-request-issue-line-${issueNumber}-0-voided"]`)).toHaveText('ยกเลิกแล้ว');
    await expect(page.locator(`[data-testid="material-request-issue-line-${issueNumber}-0-void-facts"]`)).toHaveText(voidedByOfficer('จ่ายผิดคลัง'));
    await expect(page.locator(`[data-testid="material-request-issue-voided-${issueNumber}"]`)).toHaveCount(0);
    const voidEntry = page.locator('#material-request-history li', { hasText: 'ยกเลิกรายการจ่ายวัสดุ' });
    await expect(voidEntry).toHaveCount(1);
    await expect(voidEntry).toContainText(`เลขที่จ่าย ${issueNumber}`);
    await expect(voidEntry).toContainText(`รายการที่ขอ: แฟ้มเอกสาร ${suffix}`);
    // J2 goes on from here: the second line in effect, named by Material Return `second` in effect.
    await expect(page.locator(`[data-testid="material-request-issue-line-${issueNumber}-1"]`)).toHaveCSS('text-decoration-line', 'none');
    await expect(page.locator(`[data-testid="material-request-issue-line-${issueNumber}-1-voided"], [data-testid="material-request-issue-line-${issueNumber}-1-void-facts"]`)).toHaveCount(0);
    await expect(page.locator(`[data-testid="material-request-return-voided-${second.return_number}"]`)).toHaveCount(0);

    // The list: the Material Issue is in effect, with no mark.
    await page.goto(`${targetBaseUrl}/material-issues`);
    await expect(page.locator(`[data-testid="material-issue-row-${issueId}"]`)).toBeVisible();
    await expect(page.locator(`[data-testid="material-issue-row-voided-${issueId}"]`)).toHaveCount(0);

    // "กลับรายการ" of the Material Issue among the movements of the Stock Material the voided line handed out.
    await page.goto(`${targetBaseUrl}/stock-materials/${store}`);
    const reversed = page
      .locator('#stock-movement-table tbody tr')
      .filter({ hasText: 'กลับรายการ' })
      .filter({ has: page.getByRole('cell', { name: `เลขที่จ่าย ${issueNumber}`, exact: true }) });
    await expect(reversed).toHaveCount(1);
    await expect(reversed).toContainText('2 แฟ้ม');
  });

  test('Journey F013-T6.2: a Supply Officer voids a whole Material Issue past a stale save, and sees ยกเลิกแล้ว on its page, the list and the Material Request page, which reads พิจารณาแล้ว again; the Requester sees the marks alone and the Administrator no "ยกเลิกรายการ"; a void left open on a Material Issue voided elsewhere closes once read again', async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    const retry = () => ({ retryToken: crypto.randomUUID() });
    const { id, issueId, issueNumber, lines } = await foldersHandedOut('2');
    const issuePage = `${targetBaseUrl}/material-issues/${issueId}`;
    const voidAction = page.locator('#material-issue-void-action');

    // The Administrator reads the page with no "ยกเลิกรายการ".
    await loginAs(context, adminUserId);
    await page.goto(issuePage);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(`การจ่ายวัสดุ เลขที่จ่าย ${issueNumber}`);
    await expect(voidAction).toHaveCount(0);

    // The Supply Officer: a reason is asked for; the second line is voided elsewhere meanwhile, so the save is refused as
    // stale until the page is read again, and then voids what is left, the Material Issue as a whole.
    // The void waits for the session's token (#135).
    await switchActor(page, context, officerUserId);
    await delaySessionCheck(page);
    await page.goto(issuePage);
    await voidAction.click();
    await expect(page.locator('#material-issue-void-form')).toHaveCount(0);
    await endSessionDelay(page);
    await page.locator('#material-issue-void-submit').click();
    await expect(page.locator('[data-testid="material-issue-void-form-error"]')).toHaveText('กรุณากรอกเหตุผลที่ยกเลิก');
    await page.locator('#material-issue-void-reason').fill('จ่ายซ้ำ');
    await new MaterialIssueService({ db: pool }).void(officerUserId, issueId, { expected_version: 1, reason: 'นับผิด', line_ids: [lines[1]] }, retry());
    await page.locator('#material-issue-void-submit').click();
    await expect(page.locator('[data-testid="material-issue-void-form-error"]')).toContainText('มีผู้แก้ไขการจ่ายวัสดุนี้ไปแล้ว กรุณาโหลดใหม่');
    await page.locator('#material-issue-void-reload').click();
    await expect(page.locator('[data-testid="material-issue-line-1-void-facts"]')).toHaveText(voidedByOfficer('นับผิด'));
    await expect(page.locator('#material-issue-void-whole')).toBeChecked();
    await page.locator('#material-issue-void-submit').click();
    await expect(page.locator('[data-testid="material-issue-voided"]')).toHaveText('ยกเลิกแล้ว');
    await expect(page.locator('#material-issue-void-form, #material-issue-void-action, #material-issue-return-action')).toHaveCount(0);
    await expect(page.locator('[data-testid="material-issue-line-0-void-facts"]')).toHaveText(voidedByOfficer('จ่ายซ้ำ'));
    await expect(page.locator('[data-testid="material-issue-line-0"]')).toHaveCSS('text-decoration-line', 'line-through');
    await expect(page.locator('[data-testid="material-issue-history-3"]')).toContainText('เหตุผล: จ่ายซ้ำ');

    // The list marks it.
    await page.goto(`${targetBaseUrl}/material-issues`);
    await expect(page.locator(`[data-testid="material-issue-row-voided-${issueId}"]`)).toHaveText('ยกเลิกแล้ว');

    // The Material Request page: nothing handed out in effect, so พิจารณาแล้ว and ค้างจ่าย 2 แฟ้ม.
    await page.goto(`${targetBaseUrl}/material-requests/${id}?from=all`);
    await expect(page.locator('#material-request-state')).toHaveText('พิจารณาแล้ว');
    await expect(page.locator('[data-testid="requested-item-issued-0"]')).toHaveText('จ่ายแล้ว 0 แฟ้ม\nค้างจ่าย 2 แฟ้ม');
    await expect(page.locator(`[data-testid="material-request-issue-voided-${issueNumber}"]`)).toHaveText('ยกเลิกแล้ว');
    for (const index of [0, 1]) {
      await expect(page.locator(`[data-testid="material-request-issue-line-${issueNumber}-${index}-voided"]`)).toHaveText('ยกเลิกแล้ว');
    }
    await expect(page.locator('#material-request-history li', { hasText: 'ยกเลิกรายการจ่ายวัสดุ' })).toHaveCount(2);

    // The Requester sees the marks with no reason, who or when.
    await switchActor(page, context, requesterUserId);
    await page.goto(`${targetBaseUrl}/material-requests/${id}`);
    await expect(page.locator('#material-request-state')).toHaveText('พิจารณาแล้ว');
    await expect(page.locator(`[data-testid="material-request-issue-voided-${issueNumber}"]`)).toHaveText('ยกเลิกแล้ว');
    await expect(page.locator(`[data-testid="material-request-issue-line-${issueNumber}-0-voided"]`)).toHaveText('ยกเลิกแล้ว');
    await expect(page.locator(`[data-testid="material-request-issue-line-${issueNumber}-0"]`)).toHaveCSS('text-decoration-line', 'line-through');
    await expect(page.locator(`[data-testid^="material-request-issue-line-${issueNumber}-"][data-testid$="-void-facts"]`)).toHaveCount(0);
    await expect(page.getByText('จ่ายซ้ำ')).toHaveCount(0);

    // Another Material Issue, voided as a whole elsewhere while its void is open: read again, the form closes.
    const other = await foldersHandedOut('2');
    await switchActor(page, context, officerUserId);
    await page.goto(`${targetBaseUrl}/material-issues/${other.issueId}`);
    await voidAction.click();
    await page.locator('#material-issue-void-reason').fill('จ่ายซ้ำ');
    await new MaterialIssueService({ db: pool }).void(officerUserId, other.issueId, { expected_version: 1, reason: 'นับผิด' }, retry());
    await page.locator('#material-issue-void-submit').click();
    await expect(page.locator('[data-testid="material-issue-void-form-error"]')).toContainText('มีผู้แก้ไขการจ่ายวัสดุนี้ไปแล้ว กรุณาโหลดใหม่');
    await page.locator('#material-issue-void-reload').click();
    await expect(page.locator('[data-testid="material-issue-voided"]')).toHaveText('ยกเลิกแล้ว');
    await expect(page.locator('#material-issue-void-form, #material-issue-void-action, #material-issue-return-action')).toHaveCount(0);
  });

  test('Journey F013-T7.1: a Supply Officer\'s Issue Correction past a stale save is refused on a line below what its Material Return took back, with a link to it, and once that is voided, refused a Stock Material change with a link to it; on a Material Issue with a voided line it is stopped with no date, nothing changed, an added line left unfinished and no reason, refused on its places past the Allowed Quantity and before the Material Request was made, then short of คงเหลือ with a recalculation, and saved moving the Issue Date and a line to a Compatible Stock Material, adding a line and naming ผู้รับวัสดุ and the note; no "แก้ไขรายการที่บันทึกผิด" for the Administrator, while voiding or once voided', async ({
    page,
    context,
  }) => {
    test.setTimeout(180_000);
    const retry = () => ({ retryToken: crypto.randomUUID() });
    // 20 แฟ้ม ให้จ่าย, 10 handed out from each Stock Material, which leaves both with none. The Material Request was
    // made three days ago (planted: no write makes one in the past), so the Issue Date may move back. The second line is
    // voided, giving its 10 back to สำรอง; a later Material Issue hands out 4 of them, and 2 come back: คลัง 0, สำรอง 8.
    const { id, issueId, issueNumber, lines, store, spare, suffix } = await foldersHandedOut('20');
    await pool.query(`UPDATE material_requests SET recorded_at = recorded_at - interval '3 days' WHERE id = $1`, [id]);
    const issues = new MaterialIssueService({ db: pool });
    await issues.void(officerUserId, issueId, { expected_version: 1, reason: 'จ่ายซ้ำ', line_ids: [lines[1]] }, retry());
    const item = (await pool.query('SELECT id FROM requested_items WHERE material_request_id = $1', [id])).rows[0].id as string;
    const versionOf = async () => (await pool.query('SELECT version FROM material_requests WHERE id = $1', [id])).rows[0].version as number;
    const later = await issues.record(
      officerUserId,
      id,
      { expected_version: await versionOf(), issue_date: bangkokToday(), lines: [{ requested_item_id: item, stock_material_id: spare, quantity: '4' }] },
      retry()
    );
    const laterLine = (await pool.query('SELECT id FROM material_issue_lines WHERE material_issue_id = $1', [later.material_issue_id])).rows[0].id as string;
    const back = await new MaterialReturnService({ db: pool }).record(
      officerUserId,
      id,
      { expected_version: await versionOf(), return_date: bangkokToday(), lines: [{ material_issue_line_id: laterLine, is_usable: true, quantity: '2', unit_id: folderUnit.id }] },
      retry()
    );
    const daysAgo = (days: number) => new Date(Date.parse(`${bangkokToday()}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
    const issuePage = `${targetBaseUrl}/material-issues/${issueId}`;
    const correctAction = page.locator('#material-issue-correct-action');
    const review = page.locator('#material-issue-correct-review');
    const submit = page.locator('#material-issue-correct-submit');
    const reason = page.locator('#material-issue-correct-reason');
    const summary = page.locator('#material-issue-correct-summary > li');
    const [storeName, spareName] = [`แฟ้มเอกสาร ${suffix} (คลัง)`, `แฟ้มเอกสาร ${suffix} (สำรอง)`];

    // The Administrator reads the page with no "แก้ไขรายการที่บันทึกผิด".
    await loginAs(context, adminUserId);
    await page.goto(issuePage);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(`การจ่ายวัสดุ เลขที่จ่าย ${issueNumber}`);
    await expect(correctAction).toHaveCount(0);

    // The later Material Issue: a save after a correction made elsewhere is stale until the form is read again, and its
    // line, lowered below the 2 แฟ้ม that came back, is refused with a link to the Material Return.
    await switchActor(page, context, officerUserId);
    await page.goto(`${targetBaseUrl}/material-issues/${later.material_issue_id}`);
    await correctAction.click();
    await expect(page.locator('[data-testid="correct-line-returned-0"]')).toHaveText(`รับคืนแล้ว 2 แฟ้ม: เลขที่รับคืน ${back.return_number}`);
    await page.locator('#correct-line-quantity-0').fill('1');
    await reason.fill('นับผิด');
    await review.click();
    await issues.correct(officerUserId, later.material_issue_id, { expected_version: 1, reason: 'เพิ่มหมายเหตุ', issue_date: bangkokToday(), note: 'ส่งแทน' }, retry());
    await submit.click();
    await expect(page.locator('[data-testid="material-issue-correct-form-error"]')).toContainText('มีผู้แก้ไขการจ่ายวัสดุนี้ไปแล้ว กรุณาโหลดข้อมูลล่าสุดแล้วตรวจสอบอีกครั้ง');
    await page.locator('#material-issue-correct-reload').click();
    await expect(page.locator('#material-issue-correct-note')).toHaveValue('ส่งแทน');
    await expect(page.locator('#correct-line-quantity-0')).toHaveValue('4');
    await page.locator('#correct-line-quantity-0').fill('1');
    await page.locator('#material-issue-correct-note').fill('');
    await review.click();
    await expect(summary).toHaveText(['หมายเหตุ ส่งแทน → -', `รายการที่ 1: ${spareName} 4 แฟ้ม → ${spareName} 1 แฟ้ม`, 'เหตุผล: นับผิด']);
    await submit.click();
    const laterProblems = page.locator('[data-testid="correct-summary-problems-0"]');
    const backLink = `รับคืนวัสดุ เลขที่รับคืน ${back.return_number}`;
    await expect(laterProblems).toHaveText(`lines[0].quantity would take the line below the 2 its Material Returns took back (Material Return ${back.return_number}) ${backLink}`);
    await laterProblems.getByRole('link').click();
    await expect(page).toHaveURL(`${targetBaseUrl}/material-returns/${back.material_return_id}`);
    // Voided, the Material Return still keeps the line in its Stock Material: the change is refused with a link to it.
    await page.locator('#material-return-void-action').click();
    await page.locator('#material-return-void-reason').fill('รับคืนผิดใบ');
    await page.locator('#material-return-void-submit').click();
    await expect(page.locator('[data-testid="material-return-voided"]')).toHaveText('ยกเลิกแล้ว');
    await page.goto(`${targetBaseUrl}/material-issues/${later.material_issue_id}/correct`);
    await page.locator('#correct-line-stock-material-0').selectOption(store);
    await reason.fill('จ่ายผิดคลัง');
    await review.click();
    await submit.click();
    await expect(laterProblems).toHaveText(
      `lines[0].stock_material_id cannot change: Material Return ${back.return_number}, voided, named the line, the only one in effect; void the Material Issue and record it again in the Stock Material instead ${backLink}`
    );

    // The Material Issue with a voided line, which stays shown as ยกเลิกแล้ว with no field. The reason typed is kept
    // only while the form is open.
    await page.goto(issuePage);
    await correctAction.click();
    await expect(page).toHaveURL(`${issuePage}/correct`);
    await expect(page.locator('[data-testid="correct-line-1-voided"]')).toHaveText('ยกเลิกแล้ว');
    await expect(page.locator('[data-testid="correct-line-1"]')).toHaveCSS('text-decoration-line', 'line-through');
    await expect(page.locator('[data-testid="correct-line-1"]').locator('select, input')).toHaveCount(0);
    await expect(page.locator('[data-testid="correct-line-returned-0"]')).toHaveCount(0);
    await expect(page.locator('#correct-line-unit-0 option')).toHaveText(['แฟ้ม']);
    await expect(page.locator('#material-issue-correct-entry-error, #material-issue-correct-form')).toHaveCount(0);
    const issueDate = page.locator('#material-issue-correct-date');
    await expect(issueDate).toHaveValue(bangkokToday());
    // No date, and then nothing changed: nothing is sent.
    await issueDate.fill('');
    await review.click();
    await expect(page.locator('#material-issue-correct-entry-error')).toHaveText('กรุณากรอกวันที่จ่าย');
    await issueDate.fill(bangkokToday());
    await review.click();
    await expect(page.locator('#material-issue-correct-entry-error')).toHaveText('ยังไม่มีสิ่งที่แก้ไข');
    // Each of a recalculation, an Issue Date and an added line is a change, which asks for a reason. The recalculation
    // is offered while the line keeps its Stock Material and Unit; an added line asks for its Stock Material and quantity.
    const recalculate = page.locator('#correct-line-recalculate-0');
    await expect(recalculate).not.toBeChecked();
    await page.locator('#correct-line-stock-material-0').selectOption(spare);
    await expect(recalculate).toHaveCount(0);
    await page.locator('#correct-line-stock-material-0').selectOption(store);
    await recalculate.check();
    await review.click();
    await expect(page.locator('#material-issue-correct-entry-error')).toHaveText('กรุณากรอกเหตุผลที่แก้ไข');
    // Today's factors are the ones recorded: the server says that nothing changes.
    await reason.fill('ตรวจอัตราแปลง');
    await review.click();
    await submit.click();
    await expect(page.locator('[data-testid="material-issue-correct-form-error"]')).toHaveText('This Issue Correction changes nothing');
    await page.locator('#material-issue-correct-cancel').click();
    await reason.fill('');
    await recalculate.uncheck();
    await issueDate.fill(daysAgo(1));
    await review.click();
    await expect(page.locator('#material-issue-correct-entry-error')).toHaveText('กรุณากรอกเหตุผลที่แก้ไข');
    await issueDate.fill(bangkokToday());
    const unfinished = 'กรุณาเลือกวัสดุและกรอกจำนวนที่จ่ายของรายการที่เพิ่ม';
    await page.locator('#correct-add-line').click();
    await expect(page.locator('[data-testid="correct-added-facts-0"]')).toHaveText('จำนวนที่ให้จ่าย 20 · จ่ายแล้ว 14 แฟ้ม');
    await page.locator('#correct-added-quantity-0').fill('7');
    await review.click();
    await expect(page.locator('#material-issue-correct-entry-error')).toHaveText(unfinished);
    await page.locator('#correct-added-stock-material-0').selectOption(spare);
    await page.locator('#correct-added-quantity-0').fill(' ');
    await review.click();
    await expect(page.locator('#material-issue-correct-entry-error')).toHaveText(unfinished);
    await page.locator('#correct-added-quantity-0').fill('7');
    // A second added line is its own, and goes when taken out.
    await page.locator('#correct-add-line').click();
    await page.locator('#correct-added-quantity-1').fill('1');
    await expect(page.locator('#correct-added-quantity-0')).toHaveValue('7');
    await page.locator('#correct-added-remove-1').click();
    await expect(page.locator('[data-testid="correct-added-1"]')).toHaveCount(0);
    await review.click();
    await expect(page.locator('#material-issue-correct-entry-error')).toHaveText('กรุณากรอกเหตุผลที่แก้ไข');

    // The added line past the Allowed Quantity and an Issue Date before the Material Request was made: refused at once,
    // each on its place, in the summary and back on the entry.
    await issueDate.fill(daysAgo(4));
    await reason.fill('บันทึกตกหล่น');
    await review.click();
    await expect(summary).toHaveText([/^วันที่จ่าย \d{1,2} \S+ \d{4} → \d{1,2} \S+ \d{4}$/, `เพิ่มรายการ (รายการที่ขอที่ 1): ${spareName} 7 แฟ้ม`, 'เหตุผล: บันทึกตกหล่น']);
    await expect(page.locator('#material-issue-correct-entry')).toHaveCount(0);
    await submit.click();
    const dateProblem = `issue_date must not be before the day the Material Request was made (${daysAgo(3)}, Asia/Bangkok)`;
    await expect(page.locator('[data-testid="correct-summary-added-problems-0"]')).toHaveText('ทำให้จ่ายแล้ว 21 แฟ้ม เกินจำนวนที่ให้จ่าย 20 แฟ้ม');
    await expect(page.locator('[data-testid="material-issue-correct-problems"]')).toHaveText(dateProblem);
    await page.locator('#material-issue-correct-cancel').click();
    await expect(page.locator('[data-testid="correct-added-problems-0"]')).toHaveText('ทำให้จ่ายแล้ว 21 แฟ้ม เกินจำนวนที่ให้จ่าย 20 แฟ้ม');
    await expect(page.locator('[data-testid="material-issue-correct-entry-problems"]')).toHaveText(dateProblem);

    // Within it, the first line raised to 12 แฟ้ม and recalculated takes คลัง below nothing.
    await issueDate.fill(daysAgo(1));
    await page.locator('#correct-added-quantity-0').fill('4');
    await page.locator('#correct-line-quantity-0').fill('12');
    await recalculate.check();
    await review.click();
    await expect(summary).toHaveText([
      /^วันที่จ่าย /,
      `รายการที่ 1: ${storeName} 10 แฟ้ม → ${storeName} 12 แฟ้ม — คำนวณใหม่ด้วยอัตราแปลงปัจจุบัน`,
      `เพิ่มรายการ (รายการที่ขอที่ 1): ${spareName} 4 แฟ้ม`,
      'เหตุผล: บันทึกตกหล่น',
    ]);
    await submit.click();
    await expect(page.locator('[data-testid="material-issue-correct-shortfalls"] li')).toHaveText([`${storeName}: คงเหลือ 0 แฟ้ม (ขาดอีก 2 แฟ้ม)`]);
    await expect(page.locator('[data-testid="correct-summary-problems-0"], [data-testid="correct-summary-added-problems-0"]')).toHaveCount(0);

    // Saved: the Issue Date a day back, the first line moved to สำรอง at 4 แฟ้ม, คลัง added at 6 แฟ้ม, and ผู้รับวัสดุ
    // and the note named.
    await page.locator('#material-issue-correct-cancel').click();
    await page.locator('#correct-line-stock-material-0').selectOption(spare);
    await page.locator('#correct-line-quantity-0').fill('4');
    await page.locator('#correct-added-stock-material-0').selectOption(store);
    await page.locator('#correct-added-quantity-0').fill('6');
    await page.locator('#material-issue-correct-recipient').fill('คุณสมศรี');
    await page.locator('#material-issue-correct-note').fill('ส่งที่ห้องประชุม');
    await review.click();
    await expect(summary).toHaveText([
      /^วันที่จ่าย /,
      'ผู้รับวัสดุ - → คุณสมศรี',
      'หมายเหตุ - → ส่งที่ห้องประชุม',
      `รายการที่ 1: ${storeName} 10 แฟ้ม → ${spareName} 4 แฟ้ม`,
      `เพิ่มรายการ (รายการที่ขอที่ 1): ${storeName} 6 แฟ้ม`,
      'เหตุผล: บันทึกตกหล่น',
    ]);
    await submit.click();
    await expect(page).toHaveURL(issuePage);
    await expect(page.locator('#material-issue-corrected')).toHaveText('บันทึกการแก้ไขรายการที่บันทึกผิดแล้ว');
    await expect(page.locator('[data-testid="material-issue-line-0"] td')).toHaveText([`แฟ้มเอกสาร ${suffix}`, spareName, '4 แฟ้ม', '4 แฟ้ม', '4 แฟ้ม']);
    await expect(page.locator('[data-testid="material-issue-line-2"] td')).toHaveText([`แฟ้มเอกสาร ${suffix}`, storeName, '6 แฟ้ม', '6 แฟ้ม', '6 แฟ้ม']);
    await expect(page.locator('[data-testid="material-issue-history-3"]')).toContainText('แก้ไขรายการที่บันทึกผิด โดย officer_return');
    await expect(page.locator('[data-testid="material-issue-history-3-changes"] li')).toHaveText([
      /^วันที่จ่าย \d{1,2} \S+ \d{4} → \d{1,2} \S+ \d{4}$/,
      'ผู้รับวัสดุ - → คุณสมศรี',
      'หมายเหตุ - → ส่งที่ห้องประชุม',
      `รายการที่ 1: วัสดุ ${storeName} → ${spareName}, จำนวนที่จ่าย 10 → 4, อัตราแปลง 1 → 1, จำนวน (หน่วยนับหลัก) 10 → 4, จำนวน (หน่วยที่ขอ) 10 → 4, อัตราแปลงหน่วยที่ขอ 1 → 1`,
      `เพิ่มรายการที่ 3: ${storeName} 6 แฟ้ม`,
    ]);
    expect(await stockOf(store)).toBe('4');
    expect(await stockOf(spare)).toBe('2');

    // While its void is open, and once it is voided, no "แก้ไขรายการที่บันทึกผิด"; the form says it cannot be corrected.
    await page.locator('#material-issue-void-action').click();
    await expect(page.locator('#material-issue-void-reason')).toBeVisible();
    await expect(correctAction).toHaveCount(0);
    await issues.void(officerUserId, issueId, { expected_version: 3, reason: 'จ่ายซ้ำ' }, retry());
    await page.goto(issuePage);
    await expect(page.locator('[data-testid="material-issue-voided"]')).toHaveText('ยกเลิกแล้ว');
    await expect(correctAction).toHaveCount(0);
    await page.goto(`${issuePage}/correct`);
    await expect(page.locator('#material-issue-correct-error')).toHaveText('การจ่ายวัสดุนี้ถูกยกเลิกแล้ว จึงแก้ไขรายการที่บันทึกผิดไม่ได้');
  });

  test('Journey F013-T7.2: the Issue Correction form says it is loading, says when its read fails, waits for the session\'s token, fails closed when the grant goes and asks for a sign-in when the session goes; a line handed over in a Unit made Inactive keeps it beside the active Units, a Unit change takes away คำนวณใหม่, and the change of Unit is saved', async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    const retry = () => ({ retryToken: crypto.randomUUID() });
    // 4 แฟ้ม handed out, 2 from each Stock Material; the second line is voided, and a later Material Issue hands out
    // 1 กล่อง of 2 แฟ้ม from สำรอง, whose กล่อง then goes Inactive.
    const { id, issueId, lines, store, spare, suffix } = await foldersHandedOut('4');
    const issues = new MaterialIssueService({ db: pool });
    await issues.void(officerUserId, issueId, { expected_version: 1, reason: 'จ่ายซ้ำ', line_ids: [lines[1]] }, retry());
    const box = await new CatalogListService({ db: pool }).add(officerUserId, 'unit', { name: `กล่อง ${suffix}` }, retry());
    const stockMaterials = new StockMaterialService({ db: pool });
    const spareUnits = async (isActive: boolean) =>
      stockMaterials.replaceUnits(
        officerUserId,
        spare,
        {
          expected_version: (await pool.query('SELECT version FROM stock_materials WHERE id = $1', [spare])).rows[0].version,
          base_unit: { unit_id: folderUnit.id },
          alternate_units: [{ unit_id: box.id, conversion_factor: '2', whole_number_only: false, is_active: isActive }],
        },
        retry()
      );
    await spareUnits(true);
    const item = (await pool.query('SELECT id FROM requested_items WHERE material_request_id = $1', [id])).rows[0].id as string;
    const later = await issues.record(
      officerUserId,
      id,
      {
        expected_version: (await pool.query('SELECT version FROM material_requests WHERE id = $1', [id])).rows[0].version,
        issue_date: bangkokToday(),
        lines: [{ requested_item_id: item, stock_material_id: spare, quantity: '1', unit_id: box.id }],
      },
      retry()
    );
    await spareUnits(false);
    const spareName = `แฟ้มเอกสาร ${suffix} (สำรอง)`;
    const formUrl = `${targetBaseUrl}/material-issues/${later.material_issue_id}/correct`;
    const isContext = (url: URL) => url.pathname.endsWith(`/material-issues/${later.material_issue_id}/correction-context`);
    const saveForm = page.locator('#material-issue-correct-form');
    const fillEntry = async () => {
      await page.locator('#correct-line-quantity-0').fill('2');
      await page.locator('#material-issue-correct-reason').fill('นับผิด');
      await page.locator('#material-issue-correct-review').click();
    };
    await loginAs(context, officerUserId);

    // The form's read is slow, then fails.
    let answer: () => void = () => undefined;
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    await page.route(isContext, async (route) => {
      await answered;
      await route.fulfill({ status: 500, body: '{}' });
    });
    await page.goto(formUrl);
    await expect(page.getByRole('status')).toHaveText('กำลังโหลดข้อมูลการจ่ายวัสดุ...');
    answer();
    await expect(page.locator('#material-issue-correct-error')).toHaveText('เกิดข้อผิดพลาดในการโหลดข้อมูลการจ่ายวัสดุ');
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(0);
    await page.unroute(isContext);

    // The summary waits for the session's token (#135).
    await delaySessionCheck(page);
    await page.goto(formUrl);
    await expect(page.locator('#correct-line-quantity-0')).toBeVisible();
    await expect(page.getByRole('status')).toHaveCount(0);
    await fillEntry();
    await expect(saveForm).toHaveCount(0);
    await endSessionDelay(page);
    await expect(saveForm).toBeVisible();

    // The grant goes while the summary is open: the save is refused, and the form, read again, fails closed.
    await page.goto(formUrl);
    await fillEntry();
    await pool.query(`DELETE FROM user_roles WHERE user_id = $1 AND role_id = 'SUPPLY_OFFICER'`, [officerUserId]);
    try {
      await page.locator('#material-issue-correct-submit').click();
      await expect(page.locator('#material-issue-correct-error')).toHaveText('คุณไม่มีสิทธิ์แก้ไขรายการที่บันทึกผิด (403 Forbidden)');
      await expect(saveForm).toHaveCount(0);
      await expect(page.getByRole('heading', { level: 1 })).toHaveCount(0);
    } finally {
      await pool.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'SUPPLY_OFFICER')`, [officerUserId]);
    }

    // The session goes while the summary is open: the save is refused, and the form asks for a sign-in.
    await page.goto(formUrl);
    await fillEntry();
    await signOutAfterRead(page.locator('#material-issue-correct-submit'));
    await page.locator('#material-issue-correct-submit').click();
    await expect(page).toHaveURL(/\/login$/);

    // The line in กล่อง, now Inactive, keeps it beside แฟ้ม, and may be recalculated while it keeps both; another
    // Stock Material offers its own active Units alone. Each Stock Material shows its state and what it holds: คลัง, now
    // Inactive, gave 2 of its 10 แฟ้ม and got 1 back; สำรอง, no longer a Compatible Stock Material, gave 2, got them back
    // and gave 1 กล่อง of 2. An added line is offered คลัง alone.
    await new MaterialReturnService({ db: pool }).record(
      officerUserId,
      id,
      {
        expected_version: (await pool.query('SELECT version FROM material_requests WHERE id = $1', [id])).rows[0].version,
        return_date: bangkokToday(),
        lines: [{ material_issue_line_id: lines[0], is_usable: true, quantity: '1', unit_id: folderUnit.id }],
      },
      retry()
    );
    await stockMaterials.inactivate(officerUserId, store, { expected_version: 1 }, retry());
    const folders = (await pool.query('SELECT r.id, r.version FROM requestable_materials r JOIN requested_items i ON i.requestable_material_id = r.id WHERE i.id = $1', [item])).rows[0];
    await new RequestableMaterialService({ db: pool }).endCompatibleStockMaterial(officerUserId, folders.id, spare, { expected_version: folders.version }, retry());
    await loginAs(context, officerUserId);
    await page.goto(formUrl);
    const storeChoice = `แฟ้มเอกสาร ${suffix} (คลัง) (หยุดใช้) · คงเหลือ 9 แฟ้ม`;
    await expect(page.locator('#correct-line-stock-material-0 option')).toHaveText([storeChoice, `${spareName} (เลิกแล้ว) · คงเหลือ 8 แฟ้ม`]);
    await page.locator('#correct-add-line').click();
    await expect(page.locator('#correct-added-stock-material-0 option')).toHaveText(['เลือกวัสดุ', storeChoice]);
    await page.goto(formUrl);
    const unit = page.locator('#correct-line-unit-0');
    const recalculate = page.locator('#correct-line-recalculate-0');
    await expect(unit.locator('option')).toHaveText([`กล่อง ${suffix}`, 'แฟ้ม']);
    await expect(unit).toHaveValue(box.id);
    await expect(recalculate).toBeVisible();
    await unit.selectOption(folderUnit.id);
    await expect(recalculate).toHaveCount(0);
    await page.locator('#correct-line-stock-material-0').selectOption(store);
    await expect(unit.locator('option')).toHaveText(['แฟ้ม']);
    await fillEntry();
    await expect(page.locator('#material-issue-correct-summary > li')).toHaveText([`รายการที่ 1: ${spareName} 1 กล่อง ${suffix} → แฟ้มเอกสาร ${suffix} (คลัง) 2 แฟ้ม`, 'เหตุผล: นับผิด']);
    await saveForm.getByRole('button', { name: 'แก้ไข', exact: true }).click();
    await page.locator('#correct-line-stock-material-0').selectOption(spare);
    await expect(unit.locator('option')).toHaveText([`กล่อง ${suffix}`, 'แฟ้ม']);
    // Back on its own Stock Material, the line is as recorded again.
    await expect(unit).toHaveValue(box.id);
    await expect(recalculate).toBeVisible();
    await unit.selectOption(folderUnit.id);
    await fillEntry();
    await expect(page.locator('#material-issue-correct-summary > li')).toHaveText([`รายการที่ 1: ${spareName} 1 กล่อง ${suffix} → ${spareName} 2 แฟ้ม`, 'เหตุผล: นับผิด']);
    await page.locator('#material-issue-correct-submit').click();
    await expect(page.locator('#material-issue-corrected')).toHaveText('บันทึกการแก้ไขรายการที่บันทึกผิดแล้ว');
    await expect(page.locator('[data-testid="material-issue-history-2-changes"] li')).toHaveText([
      `รายการที่ 1: หน่วยนับ กล่อง ${suffix} → แฟ้ม, จำนวนที่จ่าย 1 → 2, อัตราแปลง 2 → 1, จำนวน (หน่วยนับหลัก) 2 → 2, จำนวน (หน่วยที่ขอ) 2 → 2, อัตราแปลงหน่วยที่ขอ 1 → 1`,
    ]);
  });

  // F013-T8 (#340): Stock Adjustment 1 is J3's (T8.1), 2 is T8.2's, 3 and 4 are T8.3's, and 5 to 26 กระดาษการ์ด's (T8.5).
  const adjustmentIdOf = async (adjustmentNumber: string): Promise<string> =>
    (await pool.query('SELECT id FROM stock_adjustments WHERE adjustment_number = $1', [adjustmentNumber])).rows[0].id;
  const stockMaterialIdOf = async (name: string): Promise<string> => (await pool.query('SELECT id FROM stock_materials WHERE name = $1', [name])).rows[0].id;
  const adjustmentWrites = (page: import('@playwright/test').Page): string[] => {
    const writes: string[] = [];
    page.on('request', (req) => {
      if (req.method() === 'POST' && new URL(req.url()).pathname === '/stock-adjustments') {
        writes.push(req.url());
      }
    });
    return writes;
  };

  test('Journey F013-T8.1 (J3 continues): a Supply Officer presses "ปรับยอดวัสดุ" on the Inactive Stock Material\'s page, reads the guidance, records a ลด of 1 รีม with a reason from a summary, and sees its page, the list row, คงเหลือ fall by 1 รีม and the row "ปรับยอดวัสดุ" open the Stock Adjustment', async ({
    page,
    context,
  }) => {
    const a3 = await stockMaterialIdOf('กระดาษ A3 (คลัง)');
    const writes = adjustmentWrites(page);

    // No Stock Adjustment yet: the list says so, with no table and no count.
    await switchActor(page, context, officerUserId);
    await page.goto(`${targetBaseUrl}/stock-adjustments`);
    await expect(page.locator('#stock-adjustment-list-empty')).toHaveText('ยังไม่มีการปรับยอดวัสดุ');
    await expect(page.locator('#stock-adjustment-list-table, #stock-adjustment-list-count')).toHaveCount(0);

    // T3.1 left กระดาษ A3 (คลัง), Inactive, at 7 รีม.
    await page.goto(`${targetBaseUrl}/stock-materials/${a3}`);
    await expect(page.locator('[data-testid="stock-material-current-stock"]')).toContainText('7 รีม');
    await page.locator('#stock-material-adjust').click();
    await expect(page).toHaveURL(new RegExp(`/stock-adjustments/new\\?stock_material_id=${a3}$`));
    await expect(page.getByRole('heading', { level: 1, name: 'เพิ่มรายการปรับยอดวัสดุ' })).toBeVisible();
    // #332 story 76: Correct or Return before Adjust.
    await expect(page.locator('#stock-adjustment-guidance p')).toHaveText(['ถ้ารู้ว่ารายการใดบันทึกผิด ให้แก้รายการนั้น', 'ถ้าเป็นของที่ผู้ใช้นำมาคืน ให้รับคืนวัสดุ']);
    await expect(page.locator('#stock-adjustment-date')).toHaveValue(bangkokToday());

    // It opens with that Stock Material as its first line, เพิ่ม or ลด not yet chosen, and does not offer it again.
    await expect(page.locator('#stock-adjustment-lines-entry thead th')).toHaveText(['วัสดุ', 'เพิ่ม/ลด', 'จำนวน', '']);
    await expect(page.locator('[data-testid="adjustment-line-0"] td').first()).toContainText('กระดาษ A3 (คลัง) (หยุดใช้)');
    await expect(page.locator('[data-testid="adjustment-line-stock-0"]')).toHaveText('คงเหลือ 7 รีม');
    await expect(page.locator('#adjustment-line-direction-0')).toHaveValue('');
    await expect(page.locator('#adjustment-line-direction-0 option')).toHaveText(['เลือก', 'เพิ่ม', 'ลด']);
    await expect(page.locator('#adjustment-line-unit-0 option')).toHaveText(['รีม', 'ห่อ']);
    const choices = page.locator('#stock-adjustment-stock-material-choices li');
    await expect(choices.filter({ hasText: 'กระดาษ A4 (คลัง)' })).toHaveCount(1);
    await expect(choices.filter({ hasText: 'กระดาษ A3 (คลัง)' })).toHaveCount(0);

    await page.locator('#adjustment-line-direction-0').selectOption('DECREASE');
    await page.locator('#adjustment-line-quantity-0').fill('1');
    await page.locator('#stock-adjustment-reason').fill('นับของจริงได้น้อยกว่าบัญชี');
    await expect(page.locator('label[for="stock-adjustment-evidence-note"]')).toHaveText('หมายเหตุหลักฐาน (ไม่บังคับ)');
    await page.locator('#stock-adjustment-evidence-note').fill('แฟ้มตรวจนับ ธ.ค. 2569');
    await page.locator('#stock-adjustment-review').click();
    await expect(page.locator('#stock-adjustment-entry')).toHaveCount(0);
    await expect(page.locator('#stock-adjustment-summary-date')).toHaveText(THAI_DATE);
    await expect(page.locator('#stock-adjustment-summary-reason')).toHaveText('นับของจริงได้น้อยกว่าบัญชี');
    await expect(page.locator('#stock-adjustment-summary-evidence-note')).toHaveText('แฟ้มตรวจนับ ธ.ค. 2569');
    await expect(page.locator('#stock-adjustment-summary thead th')).toHaveText(['วัสดุ', 'เพิ่ม/ลด', 'จำนวน']);
    await expect(page.locator('[data-testid="adjustment-summary-line-0"] td')).toHaveText(['กระดาษ A3 (คลัง) (หยุดใช้)', 'ลด', '1 รีม']);
    // Nothing is sent before "ยืนยันการปรับยอด": a Stock Adjustment has no Draft.
    expect(writes).toEqual([]);
    await page.getByRole('button', { name: 'ยืนยันการปรับยอด' }).click();

    // Its page, with a notice that it was saved, which a reload does not say again.
    await expect(page.getByRole('heading', { level: 1, name: 'ปรับยอดวัสดุ เลขที่ปรับยอด 1' })).toBeVisible();
    const adjustmentId = await adjustmentIdOf('1');
    expect(page.url()).toBe(`${targetBaseUrl}/stock-adjustments/${adjustmentId}`);
    expect(writes).toHaveLength(1);
    await expect(page.locator('#stock-adjustment-saved')).toHaveText('บันทึกการปรับยอดวัสดุแล้ว');
    await expect(page.locator('#stock-adjustment-date-fact')).toHaveText(THAI_DATE);
    await expect(page.locator('#stock-adjustment-reason-fact')).toHaveText('นับของจริงได้น้อยกว่าบัญชี');
    await expect(page.locator('dt:has(+ #stock-adjustment-evidence-note-fact)')).toHaveText('หมายเหตุหลักฐาน');
    await expect(page.locator('#stock-adjustment-evidence-note-fact')).toHaveText('แฟ้มตรวจนับ ธ.ค. 2569');
    await expect(page.locator('#stock-adjustment-recorded')).toContainText('โดย officer_return');
    await expect(page.locator('#stock-adjustment-lines thead th')).toHaveText(['วัสดุ', 'เพิ่ม/ลด', 'จำนวน', 'จำนวน (หน่วยนับหลัก)']);
    await expect(page.locator('[data-testid="stock-adjustment-line-0"] td')).toHaveText(['กระดาษ A3 (คลัง) (หยุดใช้)', 'ลด', '1 รีม', '-1 รีม']);
    // A line in effect is not struck through.
    await expect(page.locator('[data-testid="stock-adjustment-line-0"]')).toHaveCSS('text-decoration-line', 'none');
    await expect(page.locator('[data-testid="stock-adjustment-history-1"]')).toContainText('ปรับยอดวัสดุ โดย officer_return');
    await expect(page.locator('[data-testid="stock-adjustment-history-1"]')).not.toContainText('เหตุผล');
    await expect(page.locator('[data-testid="stock-adjustment-voided"]')).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole('heading', { level: 1, name: 'ปรับยอดวัสดุ เลขที่ปรับยอด 1' })).toBeVisible();
    await expect(page.locator('#stock-adjustment-saved')).toHaveCount(0);

    // The list row, under its headings in their order.
    await page.locator('#back-stock-adjustment-list-link').click();
    await expect(page).toHaveURL(/\/stock-adjustments$/);
    await expect(page.locator('#stock-adjustment-list-table thead th')).toHaveText(['เลขที่ปรับยอด', 'วันที่ปรับยอด', 'เหตุผล', 'จำนวนรายการ', 'บันทึกโดย']);
    await expect(page.locator(`[data-testid="stock-adjustment-row-${adjustmentId}"] td`)).toHaveText(['1', THAI_DATE, 'นับของจริงได้น้อยกว่าบัญชี', '1', 'officer_return']);

    // คงเหลือ fell by 1 รีม, 7 to 6, and the movement "ปรับยอดวัสดุ" opens the Stock Adjustment.
    await page.goto(`${targetBaseUrl}/stock-materials/${a3}`);
    await expect(page.locator('[data-testid="stock-material-current-stock"]')).toContainText('6 รีม');
    const movement = page.locator('#stock-movement-table tbody tr', { hasText: 'เลขที่ปรับยอด 1' });
    await expect(movement.locator('td').nth(1)).toHaveText('ปรับยอดวัสดุ');
    await expect(movement).toContainText('-1 รีม');
    await movement.getByRole('link', { name: 'เลขที่ปรับยอด 1' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'ปรับยอดวัสดุ เลขที่ปรับยอด 1' })).toBeVisible();

    // J3 goes on from that Stock Material in F013-T9.1, which ends it (SQ3).
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`/stock-materials/${a3}$`));
    await expect(page.locator('[data-testid="stock-material-current-stock"]')).toContainText('6 รีม');
  });

  test('Journey F013-T8.2: from the list, the form stops a blank เหตุผล, no line, no เพิ่ม or ลด, a blank quantity and a blank วันที่ปรับยอด, offers an Inactive Stock Material with stock before any search and one with none by a search, each with คงเหลือ and never one already on a line, is refused a ลด beyond คงเหลือ with the figures and a date on the As-of Date with a link to the Opening Balance, and records a ลด in ห่อ and a เพิ่ม', async ({
    page,
    context,
  }) => {
    // กระดาษโน้ต (คลัง), counted 10 รีม on 2026-09-30 by an Opening Balance in effect.
    const retry = () => ({ retryToken: crypto.randomUUID() });
    const { stock_material_id: note } = await new StockMaterialService({ db: pool }).create(
      officerUserId,
      { name: 'กระดาษโน้ต (คลัง)', base_unit: { unit_id: reamId, whole_number_only: false }, alternate_units: [{ unit_id: packId, conversion_factor: '0.5', whole_number_only: false }] },
      retry()
    );
    const balances = new OpeningBalanceService({ db: pool });
    const { opening_balance_id: balanceId } = await balances.create(
      officerUserId,
      { as_of_date: '2026-09-30', source: 'สมุดคุมวัสดุ', lines: [{ stock_material_id: note, unit_id: reamId, quantity: '10' }] },
      retry()
    );
    await balances.confirm(officerUserId, balanceId, { expected_version: 1 }, retry());
    const balanceNumber = (await pool.query('SELECT opening_balance_number::text AS n FROM opening_balances WHERE id = $1', [balanceId])).rows[0].n;
    const card = await stockMaterialIdOf('กระดาษการ์ด (คลัง)');
    // Twenty-five more Active Stock Materials, each named after every กระดาษ: the selector's read of 25 leaves some out.
    for (let n = 1; n <= 25; n += 1) {
      await new StockMaterialService({ db: pool }).create(officerUserId, { name: `ลวดเย็บ (คลัง) ${String(n).padStart(2, '0')}`, base_unit: { unit_id: reamId, whole_number_only: false } }, retry());
    }
    const writes = adjustmentWrites(page);
    const unitReads: string[] = [];
    page.on('request', (req) => {
      if (/^\/stock-materials\/[^/]+$/.test(new URL(req.url()).pathname)) {
        unitReads.push(req.url());
      }
    });

    await switchActor(page, context, officerUserId);
    await page.goto(`${targetBaseUrl}/dashboard`);
    await page.locator('#nav-stock-adjustment-list').click();
    await expect(page).toHaveURL(/\/stock-adjustments$/);
    await expect(page.getByRole('heading', { level: 1, name: 'ปรับยอดวัสดุ' })).toBeVisible();
    await page.locator('#stock-adjustment-add-action').click();
    await expect(page).toHaveURL(/\/stock-adjustments\/new$/);
    await expect(page.getByRole('heading', { level: 1, name: 'เพิ่มรายการปรับยอดวัสดุ' })).toBeVisible();

    // Before any search: the Active Stock Materials and กระดาษ A3 (คลัง), Inactive with stock, each with คงเหลือ; not
    // กระดาษการ์ด (คลัง), Inactive with none. The read brings 25 of them, and says that others exist (decision 7955817930).
    const choices = page.locator('#stock-adjustment-stock-material-choices li');
    const more = page.locator('#stock-adjustment-stock-material-more');
    const opening = async () => {
      await expect(choices).toHaveCount(25);
      await expect(more).toHaveText('ยังมีวัสดุอื่นอีก ค้นหาเพื่อเลือก');
      await expect(choices.filter({ hasText: 'กระดาษโน้ต (คลัง)' })).toHaveText([/^กระดาษโน้ต \(คลัง\) \(คงเหลือ 10 รีม\)/]);
      await expect(choices.filter({ hasText: 'กระดาษ A3 (คลัง)' })).toHaveText([/^กระดาษ A3 \(คลัง\) \(หยุดใช้\) \(คงเหลือ 6 รีม\)/]);
      await expect(choices.filter({ hasText: 'กระดาษการ์ด (คลัง)' })).toHaveCount(0);
    };
    await opening();
    await expect(page.locator('#stock-adjustment-forbidden')).toHaveCount(0);
    await expect(page.locator('#stock-adjustment-lines-entry')).toHaveCount(0);
    // Opened from the list, it starts with no line and reads no Stock Material until one is chosen.
    expect(unitReads).toEqual([]);

    // A blank เหตุผล, then no line, are stopped.
    await page.locator('#stock-adjustment-review').click();
    await expect(page.locator('#stock-adjustment-entry-error')).toHaveText('กรุณากรอกเหตุผล');
    await page.locator('#stock-adjustment-reason').fill('ตรวจนับประจำเดือน');
    await page.locator('#stock-adjustment-review').click();
    await expect(page.locator('#stock-adjustment-entry-error')).toHaveText('กรุณาเพิ่มวัสดุที่จะปรับยอดอย่างน้อยหนึ่งรายการ');

    // A Stock Material on a line is not offered again; taken off with ลบ, it is.
    await page.locator(`[data-testid="stock-adjustment-choose-${note}"]`).click();
    await expect(page.locator('[data-testid="adjustment-line-0"] td').first()).toContainText('กระดาษโน้ต (คลัง)');
    await expect(page.locator('[data-testid="adjustment-line-stock-0"]')).toHaveText('คงเหลือ 10 รีม');
    await expect(choices.filter({ hasText: 'กระดาษ A4 (คลัง)' })).toHaveCount(1);
    await expect(choices.filter({ hasText: 'กระดาษโน้ต (คลัง)' })).toHaveCount(0);
    await page.locator('#adjustment-line-remove-0').click();
    await expect(page.locator('#stock-adjustment-lines-entry')).toHaveCount(0);
    await opening();
    await page.locator(`[data-testid="stock-adjustment-choose-${note}"]`).click();
    // The line shows once its Stock Material's Units are read.
    await expect(page.locator('[data-testid="adjustment-line-0"]')).toBeVisible();

    // No เพิ่ม or ลด, a blank quantity, then a blank วันที่ปรับยอด, are stopped too.
    await page.locator('#stock-adjustment-review').click();
    await expect(page.locator('#stock-adjustment-entry-error')).toHaveText('กรุณาเลือกเพิ่มหรือลดทุกรายการ');
    await page.locator('#adjustment-line-direction-0').selectOption('DECREASE');
    await page.locator('#stock-adjustment-review').click();
    await expect(page.locator('#stock-adjustment-entry-error')).toHaveText('กรุณากรอกจำนวนทุกรายการ');
    await page.locator('#adjustment-line-quantity-0').fill('11');
    await page.locator('#stock-adjustment-date').fill('');
    await page.locator('#stock-adjustment-review').click();
    await expect(page.locator('#stock-adjustment-entry-error')).toHaveText('กรุณากรอกวันที่ปรับยอด');
    await page.locator('#stock-adjustment-date').fill(bangkokToday());

    // A search looks through every Stock Material, with Enter too; one that finds nothing says so; one whose matches
    // all came says nothing of others; a blank one lists the opening choices again.
    await page.locator('#stock-adjustment-stock-material-search').fill('ไม่มีวัสดุชื่อนี้');
    await page.locator('#stock-adjustment-stock-material-search-submit').click();
    await expect(choices).toHaveText(['ไม่พบวัสดุ']);
    await page.locator('#stock-adjustment-stock-material-search').fill('การ์ด');
    await page.locator('#stock-adjustment-stock-material-search-submit').click();
    await expect(choices).toHaveText([/^กระดาษการ์ด \(คลัง\) \(หยุดใช้\) \(คงเหลือ 0 รีม\)/]);
    await expect(more).toHaveCount(0);
    await page.locator('#stock-adjustment-stock-material-search').fill('');
    await page.locator('#stock-adjustment-stock-material-search').press('Enter');
    await expect(more).toBeVisible();
    await expect(choices.filter({ hasText: 'กระดาษ A4 (คลัง)' })).toHaveCount(1);
    await expect(choices.filter({ hasText: 'กระดาษการ์ด (คลัง)' })).toHaveCount(0);
    await expect(choices.filter({ hasText: 'กระดาษโน้ต (คลัง)' })).toHaveCount(0);
    await page.locator('#stock-adjustment-stock-material-search').fill('การ์ด');
    await page.locator('#stock-adjustment-stock-material-search').press('Enter');
    await expect(choices).toHaveText([/^กระดาษการ์ด \(คลัง\) \(หยุดใช้\) \(คงเหลือ 0 รีม\)/]);
    // The choice's button reads "เพิ่ม" (#340 decision 7938464929).
    await expect(page.locator(`[data-testid="stock-adjustment-choose-${card}"]`)).toHaveText('เพิ่ม');
    await page.locator(`[data-testid="stock-adjustment-choose-${card}"]`).click();
    await expect(page.locator('[data-testid="adjustment-line-1"] td').first()).toContainText('กระดาษการ์ด (คลัง) (หยุดใช้)');
    // The one it found is on a line now: nothing is offered, and nothing says none was found.
    await expect(page.locator('#stock-adjustment-stock-material-choices')).toBeAttached();
    await expect(choices).toHaveCount(0);
    await expect(more).toHaveCount(0);
    await page.locator('#adjustment-line-direction-1').selectOption('INCREASE');
    await page.locator('#adjustment-line-quantity-1').fill('2');

    // A ลด of 11 รีม from คงเหลือ 10: refused with the figures, and nothing is recorded.
    await page.locator('#stock-adjustment-review').click();
    await expect(page.locator('#stock-adjustment-summary-evidence-note')).toHaveText('-');
    await expect(page.locator('[data-testid="adjustment-summary-line-0"] td')).toHaveText(['กระดาษโน้ต (คลัง)', 'ลด', '11 รีม']);
    await expect(page.locator('[data-testid="adjustment-summary-line-1"] td')).toHaveText(['กระดาษการ์ด (คลัง) (หยุดใช้)', 'เพิ่ม', '2 รีม']);
    await page.getByRole('button', { name: 'ยืนยันการปรับยอด' }).click();
    await expect(page.locator('[data-testid="stock-adjustment-shortfalls"] li')).toHaveText(['กระดาษโน้ต (คลัง): คงเหลือ 10 รีม (ขาดอีก 1 รีม)']);
    await expect(page.locator('[data-testid="stock-adjustment-problems"]')).toHaveCount(0);
    expect(await stockOf(note)).toBe('10');

    // "แก้ไข" goes back to the entry, which shows no summary. A quantity of 0: its problem on its own line alone, on the
    // summary and back on the entry, and none above them.
    await page.getByRole('button', { name: 'แก้ไข' }).click();
    await expect(page.locator('#stock-adjustment-entry')).toBeVisible();
    await expect(page.locator('#stock-adjustment-form')).toHaveCount(0);
    await page.locator('#adjustment-line-quantity-0').fill('0');
    await page.locator('#stock-adjustment-review').click();
    await page.getByRole('button', { name: 'ยืนยันการปรับยอด' }).click();
    await expect(page.locator('[data-testid="adjustment-summary-problems-0"]')).toHaveText('lines[0].quantity must be greater than 0');
    await expect(page.locator('[data-testid="adjustment-summary-problems-1"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="stock-adjustment-problems"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="stock-adjustment-shortfalls"]')).toHaveCount(0);
    await page.getByRole('button', { name: 'แก้ไข' }).click();
    await expect(page.locator('[data-testid="adjustment-line-problems-0"]')).toHaveText('lines[0].quantity must be greater than 0');
    await expect(page.locator('[data-testid="adjustment-line-problems-1"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="stock-adjustment-entry-problems"]')).toHaveCount(0);
    await expect(page.locator('#stock-adjustment-entry-error')).toHaveCount(0);

    // A ลด of 1 ห่อ, half a รีม, on the As-of Date of กระดาษโน้ต (คลัง)'s Opening Balance: the date's problem above the
    // lines with a link to that Opening Balance, on the summary and back on the entry, and none on a line.
    const onAsOf = `adjustment_date must be after the As-of Date (2026-09-30) of Opening Balance ${balanceNumber} of กระดาษโน้ต (คลัง) (เลขที่ยอดตั้งต้น ${balanceNumber})`;
    await page.locator('#adjustment-line-quantity-0').fill('1');
    await page.locator('#adjustment-line-unit-0').selectOption(packId);
    await page.locator('#stock-adjustment-date').fill('2026-09-30');
    await page.locator('#stock-adjustment-review').click();
    await page.getByRole('button', { name: 'ยืนยันการปรับยอด' }).click();
    await expect(page.locator('[data-testid="stock-adjustment-problems"]')).toHaveText(onAsOf);
    await expect(page.locator('[data-testid="stock-adjustment-problems"]').getByRole('link', { name: `เลขที่ยอดตั้งต้น ${balanceNumber}` })).toHaveAttribute('href', `/opening-balances/${balanceId}`);
    await expect(page.locator('[data-testid="adjustment-summary-problems-0"]')).toHaveCount(0);
    await page.getByRole('button', { name: 'แก้ไข' }).click();
    await expect(page.locator('[data-testid="stock-adjustment-entry-problems"]')).toHaveText(onAsOf);
    await expect(page.locator('[data-testid="stock-adjustment-entry-problems"]').getByRole('link', { name: `เลขที่ยอดตั้งต้น ${balanceNumber}` })).toHaveAttribute('href', `/opening-balances/${balanceId}`);
    await expect(page.locator('[data-testid="adjustment-line-problems-0"]')).toHaveCount(0);
    expect(writes).toHaveLength(3);

    // That ลด and a เพิ่ม of 2 รีม, today.
    await page.locator('#stock-adjustment-date').fill(bangkokToday());
    await page.locator('#stock-adjustment-review').click();
    await page.getByRole('button', { name: 'ยืนยันการปรับยอด' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'ปรับยอดวัสดุ เลขที่ปรับยอด 2' })).toBeVisible();
    await expect(page.locator('#stock-adjustment-saved')).toHaveText('บันทึกการปรับยอดวัสดุแล้ว');
    await expect(page.locator('#stock-adjustment-evidence-note-fact')).toHaveText('-');
    await expect(page.locator('[data-testid="stock-adjustment-line-0"] td')).toHaveText(['กระดาษโน้ต (คลัง)', 'ลด', '1 ห่อ', '-0.5 รีม']);
    await expect(page.locator('[data-testid="stock-adjustment-line-1"] td')).toHaveText(['กระดาษการ์ด (คลัง) (หยุดใช้)', 'เพิ่ม', '2 รีม', '2 รีม']);
    await page.goto(`${targetBaseUrl}/stock-materials/${note}`);
    await expect(page.locator('[data-testid="stock-material-current-stock"]')).toContainText('9.5 รีม');
    // An Active Stock Material's page offers "ปรับยอดวัสดุ" too, with that Stock Material in its address.
    await expect(page.locator('#stock-material-adjust')).toHaveAttribute('href', `/stock-adjustments/new?stock_material_id=${note}`);
    await page.goto(`${targetBaseUrl}/stock-materials/${card}`);
    await expect(page.locator('[data-testid="stock-material-current-stock"]')).toContainText('2 รีม');

    // "ยกเลิก" on the form leaves for the list with nothing recorded.
    await page.goto(`${targetBaseUrl}/stock-adjustments/new`);
    await page.locator('#stock-adjustment-leave').click();
    await expect(page).toHaveURL(/\/stock-adjustments$/);
    await expect(page.locator('#stock-adjustment-list-table tbody tr')).toHaveCount(2);
  });

  test('Journey F013-T8.3: a Supply Officer is refused "ยกเลิกรายการ" of a whole Stock Adjustment whose เพิ่ม has since gone out, with คงเหลือ and the shortfall, sees an Opening Balance confirmation refused with a link to its Adjustment Number, voids one line with a reason, then the rest past a stale save, and sees ยกเลิกแล้ว with the reason, who and when on its page, the list and the movements', async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    // Stock Adjustment 3 finds 5 รีม more of กระดาษคาร์บอน (คลัง), 3 more of กระดาษไข (คลัง) and 1 less of กระดาษโน้ต
    // (คลัง); Stock Adjustment 4 then takes 4 รีม of กระดาษคาร์บอน (คลัง) (คงเหลือ 1), so voiding its เพิ่ม of 5 is 4 short.
    const retry = () => ({ retryToken: crypto.randomUUID() });
    const created = async (name: string) =>
      (await new StockMaterialService({ db: pool }).create(officerUserId, { name, base_unit: { unit_id: reamId, whole_number_only: false } }, retry())).stock_material_id;
    const carbon = await created('กระดาษคาร์บอน (คลัง)');
    const wax = await created('กระดาษไข (คลัง)');
    const note = await stockMaterialIdOf('กระดาษโน้ต (คลัง)');
    const adjustments = new StockAdjustmentService({ db: pool });
    const { stock_adjustment_id: voidId, adjustment_number: voidNumber } = await adjustments.record(
      officerUserId,
      {
        adjustment_date: bangkokToday(),
        reason: 'ตรวจนับปลายปี',
        lines: [
          { stock_material_id: carbon, direction: 'INCREASE', quantity: '5', unit_id: reamId },
          { stock_material_id: wax, direction: 'INCREASE', quantity: '3', unit_id: reamId },
          { stock_material_id: note, direction: 'DECREASE', quantity: '1', unit_id: reamId },
        ],
      },
      retry()
    );
    const { stock_adjustment_id: takenId } = await adjustments.record(
      officerUserId,
      { adjustment_date: bangkokToday(), reason: 'ชำรุดจากน้ำรั่ว', lines: [{ stock_material_id: carbon, direction: 'DECREASE', quantity: '4', unit_id: reamId }] },
      retry()
    );
    const row = (position: number) => page.locator(`[data-testid="stock-adjustment-line-${position}"]`);
    const voidedTag = (position: number) => page.locator(`[data-testid="stock-adjustment-line-${position}-voided"]`);
    const voidFacts = (position: number) => page.locator(`[data-testid="stock-adjustment-line-${position}-void-facts"]`);
    const voidAction = page.locator('#stock-adjustment-void-action');
    const heading = page.getByRole('heading', { level: 1, name: `ปรับยอดวัสดุ เลขที่ปรับยอด ${voidNumber}` });
    const pageUrl = `${targetBaseUrl}/stock-adjustments/${voidId}`;
    const voidedBy = (reason: string) => new RegExp(`^ยกเลิกแล้ว: ${reason} โดย officer_return เมื่อ \\d{1,2} \\S+ \\d{4} เวลา \\d{2}:\\d{2}$`);

    // The whole Stock Adjustment, refused: คงเหลือ 1 รีม cannot give back 5, 4 short.
    // The dialog waits for the session's token (#135); "ยกเลิกรายการ" goes while it is open.
    await switchActor(page, context, officerUserId);
    await delaySessionCheck(page);
    await page.goto(pageUrl);
    await expect(heading).toBeVisible();
    await voidAction.click();
    await expect(voidAction).toHaveCount(0);
    await expect(page.locator('#stock-adjustment-void-form')).toHaveCount(0);
    await endSessionDelay(page);
    await expect(page.getByRole('radio', { name: 'ยกเลิกทุกรายการ' })).toBeChecked();
    await expect(page.getByRole('radio', { name: 'เลือกบางรายการ' })).not.toBeChecked();
    await expect(page.locator('#stock-adjustment-void-lines')).toHaveCount(0);
    await page.locator('#stock-adjustment-void-submit').click();
    await expect(page.locator('[data-testid="stock-adjustment-void-form-error"]')).toHaveText('กรุณากรอกเหตุผลที่ยกเลิก');
    await page.locator('#stock-adjustment-void-reason').fill('นับซ้ำ');
    // "เลือกบางรายการ" with the ลด chosen, then back to the whole: the line chosen is not sent, and the whole is refused.
    await page.locator('#stock-adjustment-void-some').check();
    await page.locator('[data-testid="stock-adjustment-void-line-2"]').check();
    await page.locator('#stock-adjustment-void-whole').check();
    await page.locator('#stock-adjustment-void-submit').click();
    await expect(page.locator('[data-testid="stock-adjustment-void-shortfalls"] li')).toHaveText(['กระดาษคาร์บอน (คลัง): คงเหลือ 1 รีม (ขาดอีก 4 รีม)']);
    await expect(voidedTag(0)).toHaveCount(0);

    // The grant goes while the dialog is open: the void is refused, and the page, read again, fails closed.
    await pool.query(`DELETE FROM user_roles WHERE user_id = $1 AND role_id = 'SUPPLY_OFFICER'`, [officerUserId]);
    try {
      await page.locator('#stock-adjustment-void-submit').click();
      await expect(page.locator('#stock-adjustment-void-form')).toHaveCount(0);
      await expect(voidAction).toHaveCount(0);
      await expect(page.locator('#stock-adjustment-page-error')).toHaveText('คุณไม่มีสิทธิ์เข้าถึงข้อมูลปรับยอดวัสดุ (403 Forbidden)');
    } finally {
      await pool.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'SUPPLY_OFFICER')`, [officerUserId]);
    }

    // An Opening Balance over กระดาษคาร์บอน (คลัง) is refused at its confirmation, naming the Stock Adjustment of the
    // lowest Adjustment Number that holds it, whose link opens its page (#340 R13).
    const balances = new OpeningBalanceService({ db: pool });
    const { opening_balance_id: balanceId } = await balances.create(
      officerUserId,
      { as_of_date: '2026-09-30', source: 'สมุดคุมวัสดุ', lines: [{ stock_material_id: carbon, unit_id: reamId, quantity: '10' }] },
      retry()
    );
    await page.goto(`${targetBaseUrl}/opening-balances/${balanceId}`);
    await page.locator('#opening-balance-confirm-action').click();
    await page.locator('#opening-balance-confirm-submit').click();
    const problems = page.locator('[data-testid="opening-balance-confirm-problems"] li');
    await expect(problems).toHaveCount(1);
    await expect(problems.locator('a')).toHaveText([`เลขที่ปรับยอด ${voidNumber}`]);
    await problems.getByRole('link', { name: `เลขที่ปรับยอด ${voidNumber}` }).click();
    await expect(heading).toBeVisible();
    expect(page.url()).toBe(pageUrl);
    expect((await pool.query('SELECT confirmed_at FROM opening_balances WHERE id = $1', [balanceId])).rows[0].confirmed_at).toBeNull();

    // One line, the second: its 3 รีม go back out, and it stays shown struck through as ยกเลิกแล้ว.
    await voidAction.click();
    await page.locator('#stock-adjustment-void-reason').fill('นับซ้ำ');
    await page.locator('#stock-adjustment-void-some').check();
    await expect(page.locator('#stock-adjustment-void-lines li')).toHaveText(['1. กระดาษคาร์บอน (คลัง) เพิ่ม 5 รีม', '2. กระดาษไข (คลัง) เพิ่ม 3 รีม', '3. กระดาษโน้ต (คลัง) ลด 1 รีม']);
    await page.locator('#stock-adjustment-void-submit').click();
    await expect(page.locator('[data-testid="stock-adjustment-void-form-error"]')).toHaveText('กรุณาเลือกรายการที่จะยกเลิก');
    await page.locator('[data-testid="stock-adjustment-void-line-0"]').check();
    await page.locator('[data-testid="stock-adjustment-void-line-0"]').uncheck();
    await page.locator('[data-testid="stock-adjustment-void-line-1"]').check();
    await page.locator('#stock-adjustment-void-submit').click();
    await expect(page.locator('#stock-adjustment-void-form')).toHaveCount(0);
    await expect(voidedTag(1)).toHaveText('ยกเลิกแล้ว');
    await expect(row(1)).toHaveCSS('text-decoration-line', 'line-through');
    await expect(voidFacts(1)).toHaveText(voidedBy('นับซ้ำ'));
    await expect(voidedTag(0)).toHaveCount(0);
    await expect(voidFacts(0)).toHaveCount(0);
    await expect(row(0)).toHaveCSS('text-decoration-line', 'none');
    await expect(page.locator('[data-testid="stock-adjustment-voided"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="stock-adjustment-history-2"]')).toContainText('ยกเลิกรายการ โดย officer_return');
    await expect(page.locator('[data-testid="stock-adjustment-history-2"]')).toContainText('เหตุผล: นับซ้ำ');
    expect(await stockOf(wax)).toBe('0');

    // Stock Adjustment 4 is voided elsewhere while its dialog is open: the save is refused as stale, and the page, read
    // again, closes the dialog and offers "ยกเลิกรายการ" no more. Its 4 รีม are back in กระดาษคาร์บอน (คลัง).
    await page.goto(`${targetBaseUrl}/stock-adjustments/${takenId}`);
    await voidAction.click();
    await page.locator('#stock-adjustment-void-reason').fill('บันทึกซ้ำ');
    await adjustments.void(officerUserId, takenId, { expected_version: 1, reason: 'บันทึกซ้ำ' }, retry());
    await page.locator('#stock-adjustment-void-submit').click();
    await expect(page.locator('[data-testid="stock-adjustment-void-form-error"]')).toContainText('มีผู้แก้ไขปรับยอดวัสดุนี้ไปแล้ว กรุณาโหลดใหม่');
    await page.locator('#stock-adjustment-void-reload').click();
    await expect(page.locator('[data-testid="stock-adjustment-voided"]')).toHaveText('ยกเลิกแล้ว');
    await expect(page.locator('#stock-adjustment-void-form')).toHaveCount(0);
    await expect(voidAction).toHaveCount(0);

    // Both lines left of Stock Adjustment 3 are chosen, and the ลด one is voided elsewhere meanwhile: the save is refused
    // as stale until the page is read again, and then sends the line still offered alone, every line in effect.
    await page.goto(pageUrl);
    await voidAction.click();
    await expect(page.locator('#stock-adjustment-void-whole')).toBeChecked();
    await page.locator('#stock-adjustment-void-some').check();
    await expect(page.locator('#stock-adjustment-void-lines li')).toHaveText(['1. กระดาษคาร์บอน (คลัง) เพิ่ม 5 รีม', '3. กระดาษโน้ต (คลัง) ลด 1 รีม']);
    await page.locator('[data-testid="stock-adjustment-void-line-0"]').check();
    await page.locator('[data-testid="stock-adjustment-void-line-2"]').check();
    await page.locator('#stock-adjustment-void-reason').fill('บันทึกผิดวัน');
    const noteLineId = (await pool.query('SELECT id FROM stock_adjustment_lines WHERE stock_adjustment_id = $1 AND position = 2', [voidId])).rows[0].id;
    await adjustments.void(officerUserId, voidId, { expected_version: 2, reason: 'นับผิดกอง', line_ids: [noteLineId] }, retry());
    await page.locator('#stock-adjustment-void-submit').click();
    await expect(page.locator('[data-testid="stock-adjustment-void-form-error"]')).toContainText('มีผู้แก้ไขปรับยอดวัสดุนี้ไปแล้ว กรุณาโหลดใหม่');
    await page.locator('#stock-adjustment-void-reload').click();
    await expect(voidFacts(2)).toHaveText(voidedBy('นับผิดกอง'));
    await expect(page.locator('#stock-adjustment-void-lines li')).toHaveText(['1. กระดาษคาร์บอน (คลัง) เพิ่ม 5 รีม']);
    await page.locator('#stock-adjustment-void-submit').click();
    await expect(page.locator('[data-testid="stock-adjustment-voided"]')).toHaveText('ยกเลิกแล้ว');
    await expect(voidAction).toHaveCount(0);
    await expect(voidFacts(0)).toHaveText(voidedBy('บันทึกผิดวัน'));
    await expect(voidFacts(1)).toHaveText(voidedBy('นับซ้ำ'));
    await expect(voidFacts(2)).toHaveText(voidedBy('นับผิดกอง'));
    await expect(page.locator('[data-testid="stock-adjustment-history-4"]')).toContainText('เหตุผล: บันทึกผิดวัน');

    // The list marks it, and not Stock Adjustment 1, still in effect.
    const firstId = await adjustmentIdOf('1');
    await page.goto(`${targetBaseUrl}/stock-adjustments`);
    await expect(page.locator(`[data-testid="stock-adjustment-row-voided-${voidId}"]`)).toHaveText('ยกเลิกแล้ว');
    await expect(page.locator(`[data-testid="stock-adjustment-row-${firstId}"]`)).toBeVisible();
    await expect(page.locator(`[data-testid="stock-adjustment-row-voided-${firstId}"]`)).toHaveCount(0);

    // กระดาษคาร์บอน (คลัง) is back at nothing, and the "กลับรายการ" of its เพิ่ม opens the Stock Adjustment too (#340 R12).
    await page.goto(`${targetBaseUrl}/stock-materials/${carbon}`);
    await expect(page.locator('[data-testid="stock-material-current-stock"]')).toContainText('0 รีม');
    const movements = page.locator('#stock-movement-table tbody tr', { hasText: `เลขที่ปรับยอด ${voidNumber}` });
    await expect(movements).toHaveCount(2);
    const reversal = movements.filter({ hasText: 'กลับรายการ' });
    await expect(reversal).toContainText('-5 รีม');
    await reversal.getByRole('link', { name: `เลขที่ปรับยอด ${voidNumber}` }).click();
    await expect(heading).toBeVisible();
  });

  test('Journey F013-T8.4: the Administrator and the Read-only User reach "ปรับยอดวัสดุ" from the dashboard and read the list and a Stock Adjustment\'s page with nothing to change, are offered no "ปรับยอดวัสดุ" on a Stock Material\'s page, whose movement opens the Stock Adjustment, and the form refuses them; the Requester\'s dashboard offers no "ปรับยอดวัสดุ"', async ({
    page,
    context,
  }) => {
    const a3 = await stockMaterialIdOf('กระดาษ A3 (คลัง)');
    const firstId = await adjustmentIdOf('1');

    for (const userId of [adminUserId, readonlyUserId]) {
      await switchActor(page, context, userId);
      await page.goto(`${targetBaseUrl}/dashboard`);
      await page.locator('#nav-stock-adjustment-list').click();
      await expect(page).toHaveURL(/\/stock-adjustments$/);
      // Stock Adjustments 4 and 3 are voided (T8.3). The list with its rows offers no "เพิ่มรายการปรับยอดวัสดุ", which
      // the Supply Officer is offered in F013-T8.2.
      await expect(page.locator('#stock-adjustment-list-table tbody tr td:first-child')).toHaveText(['4ยกเลิกแล้ว', '3ยกเลิกแล้ว', '2', '1']);
      await expect(page.locator('#stock-adjustment-add-action')).toHaveCount(0);

      // A Stock Adjustment in effect: its page offers no "ยกเลิกรายการ", which the Supply Officer is offered in T8.3.
      await page.locator(`[data-testid="stock-adjustment-row-${firstId}"] td`).first().getByRole('link', { name: '1' }).click();
      await expect(page.getByRole('heading', { level: 1, name: 'ปรับยอดวัสดุ เลขที่ปรับยอด 1' })).toBeVisible();
      await expect(page.locator('[data-testid="stock-adjustment-line-0"] td')).toHaveText(['กระดาษ A3 (คลัง) (หยุดใช้)', 'ลด', '1 รีม', '-1 รีม']);
      await expect(page.locator('#stock-adjustment-void-action')).toHaveCount(0);

      // The Stock Material's page offers no "ปรับยอดวัสดุ", and its movement opens the Stock Adjustment.
      await page.goto(`${targetBaseUrl}/stock-materials/${a3}`);
      const movement = page.locator('#stock-movement-table tbody tr', { hasText: 'เลขที่ปรับยอด 1' });
      await expect(movement.locator('td').nth(1)).toHaveText('ปรับยอดวัสดุ');
      await expect(page.locator('#stock-material-adjust')).toHaveCount(0);
      await movement.getByRole('link', { name: 'เลขที่ปรับยอด 1' }).click();
      await expect(page).toHaveURL(new RegExp(`/stock-adjustments/${firstId}$`));

      // The form refuses them, once the grant is read.
      await page.goto(`${targetBaseUrl}/stock-adjustments/new?stock_material_id=${a3}`);
      await expect(page.getByRole('heading', { level: 1, name: 'เพิ่มรายการปรับยอดวัสดุ' })).toBeVisible();
      await expect(page.locator('#stock-adjustment-forbidden')).toHaveText('คุณไม่มีสิทธิ์ปรับยอดวัสดุ');
      await expect(page.locator('#stock-adjustment-entry')).toHaveCount(0);
    }

    // The Requester holds no material:view: once the dashboard's read of the list is refused, it offers no "ปรับยอดวัสดุ".
    await switchActor(page, context, requesterUserId);
    const probed = page.waitForResponse((res) => new URL(res.url()).pathname === '/stock-adjustments');
    await page.goto(`${targetBaseUrl}/dashboard`);
    expect((await probed).status()).toBe(403);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.locator('#nav-stock-adjustment-list')).toHaveCount(0);
  });

  test('Journey F013-T8.5: "ปรับยอดวัสดุ" says it is loading, pages 25 at a time keeping the last page while the next loads, and offers a failed read again; a Stock Adjustment\'s page says it is loading, hides what it showed when a read again fails and says when there is none; the form says it is loading, says when its read, a search or a Stock Material\'s Units fail, shows its summary once the session\'s token is read, fails closed when the grant goes, and all three ask for a sign-in when the session goes', async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    // Stock Adjustments 5 to 26: กระดาษการ์ด (คลัง) found 1 รีม more, 22 times.
    const retry = () => ({ retryToken: crypto.randomUUID() });
    const card = await stockMaterialIdOf('กระดาษการ์ด (คลัง)');
    const adjustments = new StockAdjustmentService({ db: pool });
    for (let n = 5; n <= 26; n++) {
      await adjustments.record(
        officerUserId,
        { adjustment_date: bangkokToday(), reason: `ตรวจนับรอบที่ ${n}`, lines: [{ stock_material_id: card, direction: 'INCREASE', quantity: '1', unit_id: reamId }] },
        retry()
      );
    }

    // The list's first read shows the loading line and no list (#241), then 25 rows, เลขที่ปรับยอด 26 first.
    await switchActor(page, context, officerUserId);
    const listUrl = /\/stock-adjustments\?/;
    const listLoading = page.getByText('กำลังโหลดปรับยอดวัสดุ...');
    const listed = page.locator('#stock-adjustment-list-table tbody tr');
    const count = page.locator('#stock-adjustment-list-count');
    // The dashboard offers "ปรับยอดวัสดุ" to whoever's read of the list answers: when that read fails, the other links
    // of the materials show and "ปรับยอดวัสดุ" does not.
    const probeRead = await holdRead(page, listUrl);
    await page.goto(`${targetBaseUrl}/dashboard`);
    await probeRead.fail(500);
    await expect(page.locator('#nav-stock-material-list')).toBeVisible();
    await expect(page.locator('#nav-stock-adjustment-list')).toHaveCount(0);
    const firstRead = await holdRead(page, listUrl);
    await page.goto(`${targetBaseUrl}/stock-adjustments`);
    await expect(listLoading).toBeVisible();
    await expect(page.locator('#stock-adjustment-list-table')).toHaveCount(0);
    await firstRead.release();
    await expect(listed).toHaveCount(25);
    await expect(listLoading).toHaveCount(0);
    await expect(count).toHaveText('รายการที่ 1–25 จาก 26');
    await expect(listed.first().locator('td')).toHaveText(['26', THAI_DATE, 'ตรวจนับรอบที่ 26', '1', 'officer_return']);
    await expect(page.locator('#stock-adjustment-list-previous')).toBeDisabled();

    // While the next page loads, the last one stays beside the loading line.
    const nextRead = await holdRead(page, listUrl);
    await page.locator('#stock-adjustment-list-next').click();
    await expect(page).toHaveURL(/\/stock-adjustments\?offset=25$/);
    await expect(listLoading).toBeVisible();
    await expect(count).toHaveText('รายการที่ 1–25 จาก 26');
    await nextRead.release();
    await expect(count).toHaveText('รายการที่ 26–26 จาก 26');
    await expect(listed).toHaveCount(1);
    await expect(listed.locator('td').first()).toHaveText('1');
    await expect(page.locator('#stock-adjustment-list-next')).toBeDisabled();
    await page.locator('#stock-adjustment-list-previous').click();
    await expect(page).toHaveURL(/\/stock-adjustments$/);
    await expect(count).toHaveText('รายการที่ 1–25 จาก 26');
    // An offset typed into the URL that is no page starts at the first.
    for (const offset of ['abc', '-25']) {
      await page.goto(`${targetBaseUrl}/stock-adjustments?offset=${offset}`);
      await expect(count).toHaveText('รายการที่ 1–25 จาก 26');
    }

    // A read again of the same page that fails hides what the list showed, as a grant lost meanwhile would, and is
    // offered again.
    const againList = await holdRead(page, listUrl);
    await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
    await againList.fail(500);
    await expect(page.locator('#stock-adjustment-list-error')).toContainText('เกิดข้อผิดพลาดในการโหลดปรับยอดวัสดุ');
    await expect(page.locator('#stock-adjustment-list-table, #stock-adjustment-list-count')).toHaveCount(0);
    await page.locator('#stock-adjustment-list-retry').click();
    await expect(count).toHaveText('รายการที่ 1–25 จาก 26');

    // A read that fails hides the page that stood in for it, says so and offers it again.
    const failedRead = await holdRead(page, listUrl);
    await page.locator('#stock-adjustment-list-next').click();
    await expect(page).toHaveURL(/\/stock-adjustments\?offset=25$/);
    await expect(listLoading).toBeVisible();
    await failedRead.fail(500);
    await expect(page.locator('#stock-adjustment-list-error')).toContainText('เกิดข้อผิดพลาดในการโหลดปรับยอดวัสดุ');
    await expect(page.locator('#stock-adjustment-list-table, #stock-adjustment-list-count')).toHaveCount(0);
    await expect(listLoading).toHaveCount(0);
    await page.locator('#stock-adjustment-list-retry').click();
    await expect(count).toHaveText('รายการที่ 26–26 จาก 26');

    // เลขที่ปรับยอด 26 says it is loading, then shows its line.
    const lastId = await adjustmentIdOf('26');
    const pageUrl = new RegExp(`/stock-adjustments/${lastId}$`);
    const pageLoading = page.getByText('กำลังโหลดข้อมูลปรับยอดวัสดุ...');
    const heading = page.getByRole('heading', { level: 1, name: 'ปรับยอดวัสดุ เลขที่ปรับยอด 26' });
    const pageRead = await holdRead(page, pageUrl);
    await page.goto(`${targetBaseUrl}/stock-adjustments/${lastId}`);
    await expect(pageLoading).toBeVisible();
    await pageRead.release();
    await expect(heading).toBeVisible();
    await expect(pageLoading).toHaveCount(0);
    await expect(page.locator('[data-testid="stock-adjustment-line-0"] td')).toHaveText(['กระดาษการ์ด (คลัง) (หยุดใช้)', 'เพิ่ม', '1 รีม', '1 รีม']);
    // Opened from a link, it says nothing of a save.
    await expect(page.locator('#stock-adjustment-saved')).toHaveCount(0);

    // A read again that fails hides what the page showed, and is offered again.
    const againRead = await holdRead(page, pageUrl);
    await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
    await againRead.fail(500);
    await expect(page.locator('#stock-adjustment-page-error')).toHaveText('เกิดข้อผิดพลาดในการโหลดข้อมูลปรับยอดวัสดุ ลองใหม่');
    await expect(heading).toHaveCount(0);
    await page.locator('#stock-adjustment-page-retry').click();
    await expect(heading).toBeVisible();
    await expect(page.locator('#stock-adjustment-page-error')).toHaveCount(0);

    // No such Stock Adjustment, and an id that is none, are not offered again.
    await page.goto(`${targetBaseUrl}/stock-adjustments/${crypto.randomUUID()}`);
    await expect(page.locator('#stock-adjustment-page-error')).toHaveText('ไม่พบปรับยอดวัสดุที่ระบุ (404 Not Found)');
    await page.goto(`${targetBaseUrl}/stock-adjustments/not-an-id`);
    await expect(page.locator('#stock-adjustment-page-error')).toHaveText('ไม่พบปรับยอดวัสดุที่ระบุ');
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(0);

    // The form's read of the grant is slow, then fails.
    const choices = page.locator('#stock-adjustment-stock-material-choices li');
    const isGrant = (url: URL) => url.pathname === '/stock-adjustments' && url.searchParams.get('limit') === '1';
    let answer: () => void = () => undefined;
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    await page.route(isGrant, async (route) => {
      await answered;
      await route.fulfill({ status: 500, body: '{}' });
    });
    await page.goto(`${targetBaseUrl}/stock-adjustments/new`);
    await expect(page.getByRole('status')).toHaveText('กำลังโหลด...');
    await expect(page.locator('#stock-adjustment-forbidden')).toHaveCount(0);
    answer();
    await expect(page.locator('#stock-adjustment-error')).toHaveText('เกิดข้อผิดพลาดในการโหลดข้อมูลปรับยอดวัสดุ');
    await expect(page.getByRole('status')).toHaveCount(0);
    await expect(page.locator('#stock-adjustment-forbidden')).toHaveCount(0);
    await expect(page.locator('#stock-adjustment-entry')).toHaveCount(0);
    await page.unroute(isGrant);

    // A search fails; then the Units of a chosen Stock Material cannot be read, and no line is added.
    await page.goto(`${targetBaseUrl}/stock-adjustments/new`);
    await expect(choices.filter({ hasText: 'กระดาษการ์ด (คลัง)' })).toHaveCount(1);
    await expect(page.locator('#stock-adjustment-search-error')).toHaveCount(0);
    const isSearch = (url: URL) => url.pathname === '/stock-materials';
    await page.route(isSearch, (route) => route.fulfill({ status: 500, body: '{}' }));
    await page.locator('#stock-adjustment-stock-material-search').fill('กระดาษ');
    await page.locator('#stock-adjustment-stock-material-search-submit').click();
    await expect(page.locator('#stock-adjustment-search-error')).toHaveText('ไม่สามารถค้นหาวัสดุได้');
    await expect(choices).toHaveCount(0);
    await page.unroute(isSearch);
    await page.locator('#stock-adjustment-stock-material-search').fill('การ์ด');
    await page.locator('#stock-adjustment-stock-material-search-submit').click();
    await expect(choices).toHaveText([/^กระดาษการ์ด \(คลัง\) \(หยุดใช้\) \(คงเหลือ 24 รีม\)/]);
    const isUnits = (url: URL) => url.pathname === `/stock-materials/${card}`;
    await page.route(isUnits, (route) => route.fulfill({ status: 500, body: '{}' }));
    await page.locator(`[data-testid="stock-adjustment-choose-${card}"]`).click();
    await expect(page.locator('[data-testid="stock-adjustment-add-error"]')).toHaveText('ไม่สามารถโหลดหน่วยนับของวัสดุได้ กรุณาลองใหม่');
    await expect(page.locator('#stock-adjustment-lines-entry')).toHaveCount(0);
    await page.unroute(isUnits);
    await page.locator(`[data-testid="stock-adjustment-choose-${card}"]`).click();
    await expect(page.locator('[data-testid="adjustment-line-0"]')).toBeVisible();
    await expect(page.locator('[data-testid="stock-adjustment-add-error"]')).toHaveCount(0);
    // Opened for a Stock Material that is none, it says so and starts with no line.
    await page.goto(`${targetBaseUrl}/stock-adjustments/new?stock_material_id=${crypto.randomUUID()}`);
    await expect(page.locator('[data-testid="stock-adjustment-add-error"]')).toHaveText('ไม่สามารถโหลดหน่วยนับของวัสดุได้ กรุณาลองใหม่');
    await expect(page.locator('#stock-adjustment-lines-entry')).toHaveCount(0);

    // The summary waits for the session's token: a save sent without it would be refused as if the grant were gone (#135).
    const toSummary = async () => {
      await page.goto(`${targetBaseUrl}/stock-adjustments/new?stock_material_id=${card}`);
      await page.locator('#stock-adjustment-reason').fill('ตรวจนับซ้ำ');
      await page.locator('#adjustment-line-direction-0').selectOption('INCREASE');
      await page.locator('#adjustment-line-quantity-0').fill('1');
      await page.locator('#stock-adjustment-review').click();
    };
    await delaySessionCheck(page);
    await toSummary();
    await expect(page.locator('#stock-adjustment-entry')).toHaveCount(0);
    await expect(page.locator('#stock-adjustment-form')).toHaveCount(0);
    await endSessionDelay(page);
    await expect(page.locator('#stock-adjustment-form')).toBeVisible();

    // The grant goes while the summary is open: the save is refused, and the form, read again, fails closed, as the list
    // does, with no read offered again.
    await pool.query(`DELETE FROM user_roles WHERE user_id = $1 AND role_id = 'SUPPLY_OFFICER'`, [officerUserId]);
    try {
      await page.locator('#stock-adjustment-submit').click();
      await expect(page.locator('#stock-adjustment-error')).toHaveText('คุณไม่มีสิทธิ์ปรับยอดวัสดุ (403 Forbidden)');
      await expect(page.locator('#stock-adjustment-form')).toHaveCount(0);
      await expect(page.locator('#stock-adjustment-entry')).toHaveCount(0);
      await page.goto(`${targetBaseUrl}/stock-adjustments`);
      await expect(page.locator('#stock-adjustment-list-error')).toHaveText('คุณไม่มีสิทธิ์เข้าถึงปรับยอดวัสดุ (403 Forbidden)');
      await expect(page.locator('#stock-adjustment-list-table, #stock-adjustment-list-retry')).toHaveCount(0);
    } finally {
      await pool.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'SUPPLY_OFFICER')`, [officerUserId]);
    }

    // The session goes while the summary is open: the save is refused and asks for a sign-in, as the list, a Stock
    // Adjustment's page and the form then do.
    await toSummary();
    await signOutAfterRead(page.locator('#stock-adjustment-submit'));
    await page.locator('#stock-adjustment-submit').click();
    await expect(page).toHaveURL(/\/login$/);
    expect((await pool.query('SELECT count(*)::int AS n FROM stock_adjustments')).rows[0].n).toBe(26);
    for (const url of ['/stock-adjustments', `/stock-adjustments/${lastId}`, '/stock-adjustments/new']) {
      await page.goto(`${targetBaseUrl}${url}`);
      await expect(page).toHaveURL(/\/login$/);
    }
  });

  test('Journey F013-T9.1 (J3 ends): a Supply Officer hands over 6 รีม of the Inactive Stock Material dated yesterday, is warned of คงเหลือติดลบย้อนหลัง on the summary with the Stock Material and the date, goes back with nothing saved, confirms again, sees the mark on the movement row, on the Stock Material\'s page with the first date and through the list filter, and all three gone once the Issue Date is corrected to today', async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    const retry = () => ({ retryToken: crypto.randomUUID() });
    const a3 = await stockMaterialIdOf('กระดาษ A3 (คลัง)');
    const yesterday = new Date(Date.parse(`${bangkokToday()}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    const thai = (date: string) => new Intl.DateTimeFormat('th-TH', { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(`${date}T00:00:00Z`));
    // กระดาษ A3 (คลัง) holds the 6 รีม J3 left: 5 as of 30 September, 2 come back and 1 taken off today. A Material Request
    // of 6 รีม ให้จ่าย from it: an Inactive Stock Material cannot become a Compatible Stock Material, so it is reactivated
    // for that and made Inactive again. The Material Request was made three days ago (planted: no write makes one in the
    // past, as in F013-T7.1), so the Issue Date may be yesterday.
    const stockMaterials = new StockMaterialService({ db: pool });
    const versionOfA3 = async () => (await pool.query('SELECT version FROM stock_materials WHERE id = $1', [a3])).rows[0].version as number;
    await stockMaterials.reactivate(officerUserId, a3, { expected_version: await versionOfA3() }, retry());
    const requestables = new RequestableMaterialService({ db: pool });
    const { requestable_material_id: a3Paper } = await requestables.create(officerUserId, { name: 'กระดาษ A3', request_unit_id: reamId, whole_number_only: false }, retry());
    await requestables.addCompatibleStockMaterial(officerUserId, a3Paper, { stock_material_id: a3, expected_version: 1 }, retry());
    const { material_request_id: id } = await new MaterialRequestService({ db: pool }).create(
      requesterUserId,
      { requested_items: [{ requestable_material_id: a3Paper, requested_quantity: '6' }] },
      retry()
    );
    const item = (await pool.query('SELECT id FROM requested_items WHERE material_request_id = $1', [id])).rows[0].id as string;
    await new MaterialRequestDecisionService({ db: pool }).decide(
      officerUserId,
      id,
      item,
      { expected_version: 1, outcome: 'ALLOWED', planned_allocations: [{ stock_material_id: a3, quantity: '6' }] },
      { mayCancelAs: null, mayDecide: true, mayViewPlan: true, mayIssue: true },
      retry()
    );
    await stockMaterials.inactivate(officerUserId, a3, { expected_version: await versionOfA3() }, retry());
    await pool.query(`UPDATE material_requests SET recorded_at = recorded_at - interval '3 days' WHERE id = $1`, [id]);
    const issuesOf = async () => (await pool.query('SELECT id, issue_number::text AS number FROM material_issues WHERE material_request_id = $1', [id])).rows as { id: string; number: string }[];
    // What the issue form sends.
    const sent: Record<string, unknown>[] = [];
    page.on('request', (req) => {
      if (req.method() === 'POST' && new URL(req.url()).pathname === `/material-requests/${id}/material-issues`) {
        sent.push(req.postDataJSON());
      }
    });

    const currentStock = page.locator('[data-testid="stock-material-current-stock"]');
    const notice = page.locator('[data-testid="stock-material-negative-running-balance"]');
    const rowMarks = page.locator('[data-testid^="stock-movement-negative-balance-"]');
    const movements = page.locator('#stock-movement-table tbody tr');
    const listRow = page.locator(`[data-testid="stock-material-row-${a3}"]`);
    const listMark = page.locator(`[data-testid="stock-material-negative-running-balance-${a3}"]`);
    const filter = page.locator('#stock-material-negative-running-balance-filter');

    // J3 left it with every date at or above nothing: no notice, no mark on a row, none on the list.
    await loginAs(context, officerUserId);
    await page.goto(`${targetBaseUrl}/stock-materials/${a3}`);
    await expect(currentStock).toContainText('6 รีม');
    await expect(movements.filter({ hasText: 'เลขที่ปรับยอด 1' })).toHaveCount(1);
    await expect(notice).toHaveCount(0);
    await expect(rowMarks).toHaveCount(0);
    await page.goto(`${targetBaseUrl}/stock-materials?status=all`);
    await expect(listRow).toBeVisible();
    await expect(listMark).toHaveCount(0);

    // 6 รีม dated yesterday, when it held 5: the summary's save is answered with the warning, naming the Stock Material
    // and that date, and saves nothing; the summary is locked while the warning stands.
    await page.goto(`${targetBaseUrl}/material-requests/${id}?from=all`);
    await page.locator('#material-request-issue-action').click();
    await expect(page).toHaveURL(new RegExp(`/material-requests/${id}/issue\\?from=all$`));
    await page.locator('#issue-quantity-0-0').fill('6');
    await page.locator('#material-issue-date').fill(yesterday);
    await page.locator('#material-issue-review').click();
    await expect(page.locator('#material-issue-summary-date')).toHaveText(thai(yesterday));
    const submit = page.locator('#material-issue-submit');
    await submit.click();
    const warning = page.locator('[data-testid="negative-running-balance-warning"]');
    await expect(warning.locator('> div').first()).toHaveText('การบันทึกนี้จะทำให้คงเหลือติดลบย้อนหลัง');
    // Under the summary's save button (#342 R6).
    await expect(page.locator(':has(> #material-issue-submit) ~ [data-testid="negative-running-balance-warning"]')).toHaveCount(1);
    await expect(warning.locator('li')).toHaveText([`กระดาษ A3 (คลัง) ตั้งแต่วันที่ ${thai(yesterday)}`]);
    await expect(warning.locator('> div').nth(1)).toHaveText('ตรวจวันที่และจำนวนให้ตรงกับที่เกิดขึ้นจริง ถ้าถูกต้องแล้วให้ยืนยันอีกครั้ง');
    await expect(warning.getByRole('button')).toHaveText(['ยืนยันอีกครั้ง', 'กลับไปแก้ไข']);
    await expect(submit).toBeDisabled();
    expect(await issuesOf()).toEqual([]);

    // "กลับไปแก้ไข" drops the warning with nothing saved, and the summary can be sent again.
    await page.locator('#negative-running-balance-back').click();
    await expect(warning).toHaveCount(0);
    await expect(submit).toBeEnabled();
    expect(await issuesOf()).toEqual([]);

    // Sent again it is warned about again; "ยืนยันอีกครั้ง" saves it: the same request under the same retry token with
    // the acknowledgement, where going back started a new one (#342 R5).
    await submit.click();
    await expect(warning).toBeVisible();
    await page.locator('#negative-running-balance-confirm').click();
    await expect(page).toHaveURL(new RegExp(`/material-requests/${id}\\?from=all$`));
    await expect(page.locator('[data-testid="requested-item-issued-0"]')).toContainText('จ่ายแล้ว 6 รีม');
    expect(sent).toHaveLength(3);
    expect(sent[0].acknowledge_negative_running_balance).toBeUndefined();
    expect(sent[1].retry_token).not.toBe(sent[0].retry_token);
    expect(sent[2]).toEqual({ ...sent[1], acknowledge_negative_running_balance: true });
    const issues = await issuesOf();
    expect(issues).toHaveLength(1);
    const [issue] = issues;

    // Its page: คงเหลือ 0 today, the notice with the first date and what to check, and the mark on yesterday's row alone,
    // whose Running Balance is -1 รีม.
    await page.goto(`${targetBaseUrl}/stock-materials/${a3}`);
    await expect(currentStock).toContainText('0 รีม');
    await expect(notice.locator('div')).toHaveText([
      `คงเหลือติดลบย้อนหลัง ตั้งแต่วันที่ ${thai(yesterday)}`,
      'ตรวจรายการเคลื่อนไหวว่ารายการใดลงวันที่หรือจำนวนผิด หรือยังไม่ได้บันทึกรายการใด',
    ]);
    const issueRow = movements.filter({ hasText: `เลขที่จ่าย ${issue.number}` });
    await expect(issueRow.locator('td').nth(5)).toHaveText('-1 รีมคงเหลือติดลบย้อนหลัง');
    await expect(rowMarks).toHaveText(['คงเหลือติดลบย้อนหลัง']);

    // The list: its row carries the mark, and the filter keeps the marked rows alone, beside the status filter:
    // กระดาษ A4 (คลัง), which has none, goes.
    await page.goto(`${targetBaseUrl}/stock-materials?status=all`);
    await expect(listMark).toHaveText('คงเหลือติดลบย้อนหลัง');
    await expect(page.locator(`[data-testid="stock-material-row-${storeId}"]`)).toBeVisible();
    await expect(page.locator('label[for="stock-material-negative-running-balance-filter"]')).toHaveText('คงเหลือติดลบย้อนหลัง');
    // A click, not check(): the URL renders in a transition, so the box reads unchecked right after the click.
    await filter.click();
    await expect(page).toHaveURL(/[?&]status=all&negative_running_balance=true$/);
    await expect(filter).toBeChecked();
    await expect(page.locator(`[data-testid="stock-material-row-${storeId}"]`)).toHaveCount(0);
    await expect(listRow).toBeVisible();
    expect(await page.locator('#stock-material-list-table tbody tr').count()).toBe(await page.locator('[data-testid^="stock-material-negative-running-balance-"]').count());

    // The Issue Date corrected to today, when it holds 6, is saved with no warning.
    await page.goto(`${targetBaseUrl}/material-issues/${issue.id}`);
    await page.locator('#material-issue-correct-action').click();
    await expect(page).toHaveURL(`${targetBaseUrl}/material-issues/${issue.id}/correct`);
    await page.locator('#material-issue-correct-date').fill(bangkokToday());
    await page.locator('#material-issue-correct-reason').fill('ลงวันที่จ่ายผิด');
    await page.locator('#material-issue-correct-review').click();
    await page.locator('#material-issue-correct-submit').click();
    await expect(page.locator('#material-issue-corrected')).toHaveText('บันทึกการแก้ไขรายการที่บันทึกผิดแล้ว');

    // All three are gone: yesterday ends at 5 รีม again after the กลับรายการ, and today at 0.
    await page.goto(`${targetBaseUrl}/stock-materials/${a3}`);
    await expect(currentStock).toContainText('0 รีม');
    await expect(movements.filter({ hasText: `เลขที่จ่าย ${issue.number}` }).locator('td:nth-child(2)')).toHaveText(['จ่ายวัสดุ', 'กลับรายการ', 'จ่ายวัสดุ']);
    await expect(notice).toHaveCount(0);
    await expect(rowMarks).toHaveCount(0);
    await page.goto(`${targetBaseUrl}/stock-materials?status=all&negative_running_balance=true`);
    await expect(filter).toBeChecked();
    await expect(page.locator('#stock-material-list-empty, #stock-material-list-table')).toHaveCount(1);
    await expect(listRow).toHaveCount(0);
    await filter.click();
    await expect(page).toHaveURL(/\?status=all$/);
    await expect(filter).not.toBeChecked();
    await expect(listRow).toBeVisible();
    await expect(listMark).toHaveCount(0);
  });
});
