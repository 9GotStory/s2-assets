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
import { StockMaterialService } from '../../../api/src/services/stock-material.service.ts';
import { repositoryProxyConfig } from '../../vite.config.ts';

const { Pool } = pg;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const webRoot = path.resolve(__dirname, '../..');
const migrationFolder = path.resolve(__dirname, '../../../../packages/db/src/migrations');

// Feature 011 (#270, Seam B). F011-T1 (#271): Journey J1 starts: a Supply Officer finds a Requester's Material Request
// under รอพิจารณา in "คำขอเบิก" and decides its second Requested Item as ไม่ให้จ่าย with a reason. Journey J2 starts: the
// Requester sees ไม่ให้จ่าย with the reason, who decided and when, and no Cancel on it. The first Requested Item stays
// Pending: F011-T2 decides it as ให้จ่าย.
test.describe.serial('Material Request decision journeys: Real SPA -> Composed API -> PostgreSQL (Seam B)', () => {
  let container: StartedPostgreSqlContainer;
  let pool: pg.Pool;
  let fastifyApp: FastifyInstance;
  let viteServer: ViteDevServer;
  let targetBaseUrl: string;
  let sessionService: SessionService;

  let officerUserId: string;
  let requesterUserId: string;
  // J1's and J2's Material Request of two Requested Items, and another whose one Requested Item is already ไม่ให้จ่าย.
  let pendingId: string;
  let pendingNumber: string;
  let deniedId: string;
  let deniedNumber: string;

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
      cookieSecret: 'test-secret-at-least-32-chars-long-material-request-decision-e2e',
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
    officerUserId = await createUser('officer_decision', 'SUPPLY_OFFICER');
    requesterUserId = await createUser('requester_decision', 'REQUESTER');

    // "กระดาษ A4" and "แฟ้มเอกสาร", each in รีม with a Compatible Stock Material, so a Requester may ask for them.
    const retry = () => ({ retryToken: crypto.randomUUID() });
    const ream = await new CatalogListService({ db: pool }).add(officerUserId, 'unit', { name: 'รีม' }, retry());
    const requestables = new RequestableMaterialService({ db: pool });
    const offered = async (name: string) => {
      const { stock_material_id: stockMaterialId } = await new StockMaterialService({ db: pool }).create(officerUserId, { name: `${name} (คลัง)`, base_unit: { unit_id: ream.id } }, retry());
      const { requestable_material_id: requestableId } = await requestables.create(officerUserId, { name, request_unit_id: ream.id }, retry());
      await requestables.addCompatibleStockMaterial(officerUserId, requestableId, { stock_material_id: stockMaterialId, expected_version: 1 }, retry());
      return requestableId;
    };
    const paper = await offered('กระดาษ A4');
    const folder = await offered('แฟ้มเอกสาร');

    const requests = new MaterialRequestService({ db: pool });
    const denied = await requests.create(requesterUserId, { requested_items: [{ requestable_material_id: folder, requested_quantity: '1' }] }, retry());
    ({ material_request_id: deniedId, request_number: deniedNumber } = denied);
    const deniedItem = (await pool.query('SELECT id FROM requested_items WHERE material_request_id = $1', [deniedId])).rows[0].id;
    await new MaterialRequestDecisionService({ db: pool }).decide(
      officerUserId,
      deniedId,
      deniedItem,
      { expected_version: 1, outcome: 'DENIED', reason: 'ยังมีแฟ้มเหลือที่หน่วยงาน' },
      { mayCancelAs: null, mayDecide: true, mayViewPlan: true },
      retry()
    );
    const pending = await requests.create(
      requesterUserId,
      { note: 'ใช้ในงานอบรม', requested_items: [{ requestable_material_id: paper, requested_quantity: '5' }, { requestable_material_id: folder, requested_quantity: '2' }] },
      retry()
    );
    ({ material_request_id: pendingId, request_number: pendingNumber } = pending);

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

  // Opens the Dashboard and waits until it has asked whether the viewer may read the catalog and "คำขอเบิก".
  const openDashboard = async (page: any, probe: (res: any) => boolean) => {
    const probed = Promise.all([page.waitForResponse((res: any) => res.url().includes('/stock-materials?limit=1')), page.waitForResponse(probe)]);
    await page.goto(`${targetBaseUrl}/dashboard`);
    await expect(page.getByRole('heading', { level: 1, name: 'แดชบอร์ด' })).toBeVisible();
    await probed;
  };
  // "คำขอเบิก" is read at /material-requests; "คำขอของฉัน" at /my-material-requests.
  const isAllMaterialRequests = (res: any) => new URL(res.url()).pathname === '/material-requests';
  const isMyMaterialRequests = (res: any) => new URL(res.url()).pathname === '/my-material-requests';
  const isDecision = (req: any) => req.method() === 'POST' && req.url().endsWith('/decision');
  const STATE_FILTER_LABELS = ['ทั้งหมด', 'รอพิจารณา', 'ไม่ให้จ่าย', 'ยกเลิกแล้ว'];

  test('Journey F011-T1.1: a Supply Officer finds a Material Request under รอพิจารณา in "คำขอเบิก", opens it and decides its second Requested Item as ไม่ให้จ่าย, giving the reason it asks for, and finds it under ไม่ให้จ่าย once nothing is Pending', async ({ page, context }) => {
    await loginAs(context, officerUserId);
    await openDashboard(page, isAllMaterialRequests);
    await page.locator('#nav-all-material-request-list').click();

    // "คำขอเบิก" opens on รอพิจารณา, with no state in the URL (#270 Q20, P7).
    await expect(page).toHaveURL(/\/material-requests$/);
    await expect(page.getByRole('heading', { level: 1, name: 'คำขอเบิก' })).toBeVisible();
    const filter = page.locator('#material-request-state-filter');
    await expect(filter).toHaveValue('pending');
    await expect(filter.locator('option')).toHaveText(STATE_FILTER_LABELS);
    const pendingRow = page.locator(`[data-testid="material-request-row-${pendingId}"]`);
    const deniedRow = page.locator(`[data-testid="material-request-row-${deniedId}"]`);
    await expect(pendingRow.locator('td')).toHaveText([pendingNumber, 'requester_decision', /\S/, 'รอพิจารณา', '2 รายการ']);
    await expect(deniedRow).toHaveCount(0);
    // ทั้งหมด shows it too, beside the one already ไม่ให้จ่าย, and keeps its choice in the URL.
    await filter.selectOption('all');
    await expect(page).toHaveURL(/\/material-requests\?state=all$/);
    await expect(deniedRow.locator('td')).toHaveText([deniedNumber, 'requester_decision', /\S/, 'ไม่ให้จ่าย', '1 รายการ']);
    await expect(pendingRow).toBeVisible();
    await filter.selectOption('pending');
    await expect(page).toHaveURL(/\/material-requests$/);
    await expect(deniedRow).toHaveCount(0);

    // The page offers "พิจารณา" on each Pending Requested Item once the session, and with it the CSRF token, has
    // arrived, and no Cancel: the Material Request is not the Supply Officer's (#270 P6).
    const sessionChecked = page.waitForResponse((res: any) => res.url().includes('/auth/session-check'));
    await pendingRow.getByRole('link', { name: pendingNumber }).click();
    await expect(page).toHaveURL(new RegExp(`/material-requests/${pendingId}\\?from=all$`));
    await sessionChecked;
    await expect(page.locator('[data-testid="requested-item-decide-0"]')).toBeVisible();
    await expect(page.locator('[data-testid="requested-item-decide-1"]')).toHaveText('พิจารณา');
    await expect(page.locator('[data-testid^="requested-item-cancel-"]')).toHaveCount(0);
    await expect(page.locator('#material-request-cancel-action')).toHaveCount(0);
    await expect(page.locator('[data-testid="requested-item-state-1"]')).toHaveText('รอพิจารณา');

    // "พิจารณา" on แฟ้มเอกสาร: ไม่ให้จ่าย needs a reason, which the form asks for before sending anything (Q8).
    const decisions: string[] = [];
    page.on('request', (req: any) => {
      if (isDecision(req)) decisions.push(req.url());
    });
    await page.locator('[data-testid="requested-item-decide-1"]').click();
    await expect(page.locator('#requested-item-decide-form h3')).toHaveText('พิจารณา แฟ้มเอกสาร');
    await expect(page.locator('[data-testid="requested-item-decide-notice"]')).toHaveText('จำนวนที่ขอ 2 รีม');
    await expect(page.locator('#requested-item-decide-denied')).toBeChecked();
    await expect(page.getByLabel('เหตุผล/หมายเหตุ (จำเป็น)')).toHaveValue('');
    // The form hides the other actions while it is open.
    await expect(page.locator('[data-testid="requested-item-decide-0"]')).toHaveCount(0);
    await page.locator('#requested-item-decide-reason').fill('   ');
    await page.locator('#requested-item-decide-submit').click();
    await expect(page.locator('[data-testid="requested-item-decide-form-error"]')).toContainText('กรุณากรอกเหตุผล/หมายเหตุเมื่อไม่ให้จ่าย');
    expect(decisions).toEqual([]);

    await page.locator('#requested-item-decide-reason').fill('ไม่อยู่ในแผนจัดซื้อปีนี้\nขอให้ใช้แฟ้มเดิม');
    const saved = page.waitForResponse((res: any) => isDecision(res.request()));
    await page.locator('#requested-item-decide-submit').click();
    expect((await saved).status()).toBe(200);
    await expect(page.locator('#requested-item-decide-form')).toHaveCount(0);

    // The Requested Item is ไม่ให้จ่าย with who decided, when and why (Q19); the other stays Pending, and with it the
    // Material Request; the history names what was decided and by whom (P9).
    await expect(page.locator('[data-testid="requested-item-state-1"]')).toHaveText('ไม่ให้จ่าย');
    const decision = page.locator('[data-testid="requested-item-decision-1"]');
    await expect(decision).toContainText('โดย officer_decision เมื่อ');
    await expect(decision).toContainText('เหตุผล/หมายเหตุ: ไม่อยู่ในแผนจัดซื้อปีนี้\nขอให้ใช้แฟ้มเดิม');
    await expect(decision.locator('time')).toHaveAttribute('datetime', /^\d{4}-\d{2}-\d{2}T/);
    await expect(page.locator('[data-testid="requested-item-decide-0"]')).toBeVisible();
    await expect(page.locator('[data-testid="requested-item-decide-1"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="requested-item-state-0"]')).toHaveText('รอพิจารณา');
    await expect(page.locator('#material-request-state')).toHaveText('รอพิจารณา');
    const decided = page.locator('[data-testid="material-request-history-2"]');
    await expect(decided).toContainText('พิจารณา');
    await expect(decided).toContainText('รายการที่ขอ: แฟ้มเอกสาร');
    await expect(decided).toContainText('โดย officer_decision');
    await expect(decided).not.toContainText('ไม่อยู่ในแผนจัดซื้อปีนี้');

    // Back in "คำขอเบิก" it is still รอพิจารณา; ไม่ให้จ่าย lists only the Material Request with nothing Pending left.
    await page.locator('#back-material-request-list-link').click();
    await expect(page).toHaveURL(/\/material-requests$/);
    await expect(pendingRow.locator('td').nth(3)).toHaveText('รอพิจารณา');
    await filter.selectOption('denied');
    await expect(page).toHaveURL(/\/material-requests\?state=denied$/);
    await expect(deniedRow.locator('td').nth(3)).toHaveText('ไม่ให้จ่าย');
    await expect(pendingRow).toHaveCount(0);
  });

  test('Journey F011-T1.2: the Requester opens "คำขอของฉัน" on ทั้งหมด and sees ไม่ให้จ่าย with its reason, who decided and when, no Cancel on that Requested Item, and a whole Cancel that counts only the Pending one', async ({ page, context }) => {
    await switchActor(page, context, requesterUserId);
    await openDashboard(page, isMyMaterialRequests);
    await page.locator('#nav-my-material-request-list').click();

    // "คำขอของฉัน" still opens on ทั้งหมด, and its filter gains ไม่ให้จ่าย (#270 P7).
    await expect(page).toHaveURL(/\/my-material-requests$/);
    const filter = page.locator('#material-request-state-filter');
    await expect(filter).toHaveValue('all');
    await expect(filter.locator('option')).toHaveText(STATE_FILTER_LABELS);
    const pendingRow = page.locator(`[data-testid="material-request-row-${pendingId}"]`);
    // "คำขอของฉัน" has no Requester column.
    await expect(pendingRow.locator('td')).toHaveText([pendingNumber, /\S/, 'รอพิจารณา', '2 รายการ']);
    await expect(page.locator(`[data-testid="material-request-row-${deniedId}"] td`)).toHaveText([deniedNumber, /\S/, 'ไม่ให้จ่าย', '1 รายการ']);

    const sessionChecked = page.waitForResponse((res: any) => res.url().includes('/auth/session-check'));
    await pendingRow.getByRole('link', { name: pendingNumber }).click();
    await expect(page).toHaveURL(new RegExp(`/material-requests/${pendingId}$`));
    await sessionChecked;

    // The Pending Requested Item offers its Cancel; the one ไม่ให้จ่าย none, and neither offers "พิจารณา" (Q14, P6).
    await expect(page.locator('[data-testid="requested-item-cancel-0"]')).toBeVisible();
    await expect(page.locator('[data-testid="requested-item-cancel-1"]')).toHaveCount(0);
    await expect(page.locator('[data-testid^="requested-item-decide-"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="requested-item-state-1"]')).toHaveText('ไม่ให้จ่าย');
    const decision = page.locator('[data-testid="requested-item-decision-1"]');
    await expect(decision).toContainText('โดย officer_decision เมื่อ');
    await expect(decision).toContainText('เหตุผล/หมายเหตุ: ไม่อยู่ในแผนจัดซื้อปีนี้\nขอให้ใช้แฟ้มเดิม');
    await expect(page.locator('[data-testid="requested-item-decision-0"]')).toHaveCount(0);

    // "ยกเลิกคำขอเบิก" would Cancel only the Pending Requested Item; the Requester closes it without saving (P11).
    await page.locator('#material-request-cancel-action').click();
    await expect(page.locator('[data-testid="material-request-cancel-notice"]')).toHaveText('รายการที่ขอที่รอพิจารณาทั้ง 1 รายการจะถูกยกเลิก');
    await page.locator('#material-request-cancel-cancel').click();
    await expect(page.locator('#material-request-cancel-form')).toHaveCount(0);
    await expect(page.locator('[data-testid="requested-item-state-0"]')).toHaveText('รอพิจารณา');
  });
});
