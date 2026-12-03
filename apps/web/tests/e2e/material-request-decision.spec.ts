import { test, expect } from '@playwright/test';
import { actorSwitch } from './support/actors.ts';
import { signOutAfterRead } from './support/sign-out.ts';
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
import { MaterialRequestDecisionService, type DecideInput } from '../../../api/src/services/material-request-decision.service.ts';
import { OpeningBalanceService } from '../../../api/src/services/opening-balance.service.ts';
import { StockMaterialService } from '../../../api/src/services/stock-material.service.ts';
import { repositoryProxyConfig } from '../../vite.config.ts';

const { Pool } = pg;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const webRoot = path.resolve(__dirname, '../..');
const migrationFolder = path.resolve(__dirname, '../../../../packages/db/src/migrations');

// Feature 011 (#270, Seam B). F011-T1 (#271): Journey J1 starts: a Supply Officer finds a Requester's Material Request
// under รอพิจารณา in "คำขอเบิก" and decides its second Requested Item as ไม่ให้จ่าย with a reason. Journey J2 starts: the
// Requester sees ไม่ให้จ่าย with the reason, who decided and when, and no Cancel on it. F011-T2 (#272): J1 continues: the
// first Requested Item is decided ให้จ่ายบางส่วน over two Compatible Stock Materials, and J2 completes: the Requester
// sees the Allowed Quantity and no Stock Material, and Cancels it. Journey F011-T2.3: the decide form's own read when
// it fails, when the grant goes and when the session goes. F011-T6 (#276): Journey F011-T6.1 closes J3 with the counts,
// "เลิกแล้ว", "หยุดใช้" and the warning of a catalog change.
test.describe.serial('Material Request decision journeys: Real SPA -> Composed API -> PostgreSQL (Seam B)', () => {
  let container: StartedPostgreSqlContainer;
  let pool: pg.Pool;
  let fastifyApp: FastifyInstance;
  let viteServer: ViteDevServer;
  let targetBaseUrl: string;
  let sessionService: SessionService;

  let officerUserId: string;
  let requesterUserId: string;
  // F011-T4: the Administrator, who reads every Decision and is offered no write.
  let adminUserId: string;
  // J1's and J2's Material Request of two Requested Items, and another whose one Requested Item is already ไม่ให้จ่าย.
  let pendingId: string;
  let pendingNumber: string;
  let deniedId: string;
  let deniedNumber: string;
  // F011-T2: one asking for 1 รีม of แฟ้มเอกสาร, and one for ซองเอกสาร, whose only Compatible Stock Material has ended.
  let fullId: string;
  let noCompatibleId: string;
  let envelopeId: string;
  // F011-T3: J1's Stock Materials, and a Material Request whose one Compatible Stock Material no longer counts its
  // Request Unit.
  let paperStockId: string;
  let folderStockId: string;
  let copierId: string;
  let noRequestUnitId: string;
  // F011-T4: a Material Request of แฟ้มเอกสาร ไม่ให้จ่าย and กระดาษ A4 ให้จ่าย from the Inactive กระดาษ A4 (สำรอง) with a
  // reason, and one of กระดาษ A4 ให้จ่าย in full from กระดาษ A4 (คลัง) with no reason.
  let reviseRequestId: string;
  let paperAllowedId: string;
  // F011-T5: a Material Request whose one Requested Item, of แฟ้มเอกสาร, stays Pending: J3 reads รอจ่าย on its form.
  let folderPendingId: string;
  // F011-T6: the Requestable Materials กระดาษ A4 and แฟ้มเอกสาร, whose Compatible Stock Materials J3 ends.
  let paperRequestableId: string;
  let folderRequestableId: string;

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
    adminUserId = await createUser('admin_decision', 'ADMINISTRATOR');

    // "กระดาษ A4" and "แฟ้มเอกสาร", each in รีม with a Compatible Stock Material, so a Requester may ask for them.
    const retry = () => ({ retryToken: crypto.randomUUID() });
    const ream = await new CatalogListService({ db: pool }).add(officerUserId, 'unit', { name: 'รีม' }, retry());
    const requestables = new RequestableMaterialService({ db: pool });
    const stockMaterials = new StockMaterialService({ db: pool });
    const offered = async (name: string) => {
      const { stock_material_id: stockMaterialId } = await stockMaterials.create(officerUserId, { name: `${name} (คลัง)`, base_unit: { unit_id: ream.id } }, retry());
      const { requestable_material_id: requestableId } = await requestables.create(officerUserId, { name, request_unit_id: ream.id }, retry());
      await requestables.addCompatibleStockMaterial(officerUserId, requestableId, { stock_material_id: stockMaterialId, expected_version: 1 }, retry());
      return { requestableId, stockMaterialId };
    };
    const { requestableId: paper, stockMaterialId: paperStock } = await offered('กระดาษ A4');
    const { requestableId: folder, stockMaterialId: folderStock } = await offered('แฟ้มเอกสาร');
    paperStockId = paperStock;
    folderStockId = folderStock;
    paperRequestableId = paper;
    folderRequestableId = folder;
    const envelope = await offered('ซองเอกสาร');
    envelopeId = envelope.requestableId;
    // F011-T2: กระดาษ A4 is also kept as copier paper counted in แผ่น, 500 to the รีม, and as a spare now Inactive.
    const sheet = await new CatalogListService({ db: pool }).add(officerUserId, 'unit', { name: 'แผ่น' }, retry());
    const copier = await stockMaterials.create(
      officerUserId,
      { name: 'กระดาษถ่ายเอกสาร A4', base_unit: { unit_id: sheet.id }, alternate_units: [{ unit_id: ream.id, conversion_factor: '500' }], minimum_stock: '1000' },
      retry()
    );
    await requestables.addCompatibleStockMaterial(officerUserId, paper, { stock_material_id: copier.stock_material_id, expected_version: 2 }, retry());
    const spare = await stockMaterials.create(officerUserId, { name: 'กระดาษ A4 (สำรอง)', base_unit: { unit_id: ream.id } }, retry());
    await requestables.addCompatibleStockMaterial(officerUserId, paper, { stock_material_id: spare.stock_material_id, expected_version: 3 }, retry());
    await stockMaterials.inactivate(officerUserId, spare.stock_material_id, { expected_version: 1 }, retry());
    copierId = copier.stock_material_id;
    // F011-T3: กระดาษต่อเนื่อง, asked for in รีม, kept as กระดาษต่อเนื่อง (ไม่มีรีม), counted in แผ่น with รีม at 500.
    const { requestable_material_id: continuous } = await requestables.create(officerUserId, { name: 'กระดาษต่อเนื่อง', request_unit_id: ream.id }, retry());
    const continuousStock = await stockMaterials.create(
      officerUserId,
      { name: 'กระดาษต่อเนื่อง (ไม่มีรีม)', base_unit: { unit_id: sheet.id }, alternate_units: [{ unit_id: ream.id, conversion_factor: '500' }] },
      retry()
    );
    await requestables.addCompatibleStockMaterial(officerUserId, continuous, { stock_material_id: continuousStock.stock_material_id, expected_version: 1 }, retry());
    // F011-T3: กระดาษ A4 (คลัง) holds 10 รีม; the copier paper 300 แผ่น, below its Minimum Stock of 1000 แผ่น; กระดาษต่อเนื่อง
    // (ไม่มีรีม) 100 แผ่น. แฟ้มเอกสาร (คลัง) and the spare have no Stock Movement.
    const openingBalances = new OpeningBalanceService({ db: pool });
    const { opening_balance_id: openingBalanceId } = await openingBalances.create(
      officerUserId,
      {
        as_of_date: '2026-09-30',
        source: 'สมุดคุมวัสดุ',
        lines: [
          { stock_material_id: paperStock, unit_id: ream.id, quantity: '10' },
          { stock_material_id: copierId, unit_id: sheet.id, quantity: '300' },
          { stock_material_id: continuousStock.stock_material_id, unit_id: sheet.id, quantity: '100' },
        ],
      },
      retry()
    );
    await openingBalances.confirm(officerUserId, openingBalanceId, { expected_version: 1 }, retry());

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
    ({ material_request_id: fullId } = await requests.create(requesterUserId, { requested_items: [{ requestable_material_id: folder, requested_quantity: '1' }] }, retry()));
    ({ material_request_id: noCompatibleId } = await requests.create(requesterUserId, { requested_items: [{ requestable_material_id: envelopeId, requested_quantity: '1' }] }, retry()));
    await requestables.endCompatibleStockMaterial(officerUserId, envelopeId, envelope.stockMaterialId, { expected_version: 2 }, retry());
    // F011-T3 (#273 SQ3): once asked for, กระดาษต่อเนื่อง (ไม่มีรีม) loses รีม through a change no API makes (#272 SQ4).
    ({ material_request_id: noRequestUnitId } = await requests.create(requesterUserId, { requested_items: [{ requestable_material_id: continuous, requested_quantity: '1' }] }, retry()));
    await pool.query('DELETE FROM stock_material_units WHERE stock_material_id = $1 AND unit_id = $2', [continuousStock.stock_material_id, ream.id]);
    // F011-T4: decided Material Requests to revise; an Inactive Stock Material is still planned (#270 Q5).
    const decided = async (items: { requestable_material_id: string; requested_quantity: string }[], decisions: Omit<DecideInput, 'expected_version'>[]) => {
      const { material_request_id: id } = await requests.create(requesterUserId, { requested_items: items }, retry());
      const itemIds = (await pool.query('SELECT id FROM requested_items WHERE material_request_id = $1 ORDER BY position', [id])).rows.map(({ id: itemId }) => itemId);
      for (const [index, decision] of decisions.entries()) {
        await new MaterialRequestDecisionService({ db: pool }).decide(
          officerUserId,
          id,
          itemIds[index],
          { expected_version: index + 1, ...decision },
          { mayCancelAs: null, mayDecide: true, mayViewPlan: true },
          retry()
        );
      }
      return id;
    };
    reviseRequestId = await decided(
      [
        { requestable_material_id: folder, requested_quantity: '1' },
        { requestable_material_id: paper, requested_quantity: '2' },
      ],
      [
        { outcome: 'DENIED', reason: 'ยังมีแฟ้มเหลือที่หน่วยงาน' },
        { outcome: 'DENIED', reason: 'รอตรวจกระดาษสำรอง' },
      ]
    );
    // กระดาษ A4 is revised once already, so the journey's revise leaves two earlier Decisions, newest first (#274 R13).
    const paperItemId = (await pool.query('SELECT id FROM requested_items WHERE material_request_id = $1 ORDER BY position OFFSET 1 LIMIT 1', [reviseRequestId])).rows[0].id;
    await new MaterialRequestDecisionService({ db: pool }).revise(
      officerUserId,
      reviseRequestId,
      paperItemId,
      { expected_version: 3, outcome: 'ALLOWED', planned_allocations: [{ stock_material_id: spare.stock_material_id, quantity: '2' }], reason: 'ใช้กระดาษสำรองที่เหลือ' },
      { mayCancelAs: null, mayDecide: true, mayViewPlan: true },
      retry()
    );
    paperAllowedId = await decided([{ requestable_material_id: paper, requested_quantity: '1' }], [{ outcome: 'ALLOWED', planned_allocations: [{ stock_material_id: paperStock, quantity: '1' }] }]);
    ({ material_request_id: folderPendingId } = await requests.create(requesterUserId, { requested_items: [{ requestable_material_id: folder, requested_quantity: '1' }] }, retry()));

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
  // F011-T3 (#273): what a row of the decide form shows of its stock, its quantity in the Base Unit, and its warning.
  const CURRENT_STOCK = '[data-testid="requested-item-decide-current-stock"]';
  const LOW_STOCK = '[data-testid="requested-item-decide-low-stock"]';
  const CONVERSION = '[data-testid="requested-item-decide-conversion"]';
  const BASE_QUANTITY = '[data-testid="requested-item-decide-base-quantity"]';
  const WARNING = '[data-testid="requested-item-decide-warning"]';
  // F011-T5 (#275): its รอจ่าย, beside คงเหลือ.
  const AWAITING_ISSUE = '[data-testid="requested-item-decide-awaiting-issue"]';
  const ABOVE_CURRENT_STOCK = 'มากกว่าคงเหลือ — บันทึกได้ จะตรวจคงเหลืออีกครั้งตอนจ่ายจริง';
  const NO_STOCK_MOVEMENT = 'ยังไม่มีรายการเคลื่อนไหว — บันทึกได้ จะตรวจคงเหลืออีกครั้งตอนจ่ายจริง';
  // F011-T3: the Stock Material list shows J1's คงเหลือ as beforeAll confirmed it (#270 J1).
  const expectJ1Stock = async (page: any) => {
    await openDashboard(page, isAllMaterialRequests);
    await page.locator('#nav-stock-material-list').click();
    await expect(page).toHaveURL(/\/stock-materials$/);
    await expect(page.getByRole('heading', { level: 1, name: 'วัสดุ' })).toBeVisible();
    const cell = (id: string) => page.locator(`[data-testid="stock-material-current-stock-${id}"]`);
    await expect(cell(paperStockId)).toHaveText('10 รีม');
    await expect(cell(copierId)).toHaveText('300 แผ่นต่ำกว่าขั้นต่ำ');
    await expect(cell(folderStockId)).toHaveText('ยังไม่มีรายการเคลื่อนไหว');
  };
  // F011-T2 adds พิจารณาแล้ว (#270 Q12).
  const STATE_FILTER_LABELS = ['ทั้งหมด', 'รอพิจารณา', 'พิจารณาแล้ว', 'ไม่ให้จ่าย', 'ยกเลิกแล้ว'];

  test('Journey F011-T1.1: a Supply Officer reads คงเหลือ in the Stock Material list, finds a Material Request under รอพิจารณา in "คำขอเบิก", opens it and decides its second Requested Item as ไม่ให้จ่าย, giving the reason it asks for, and finds it under ไม่ให้จ่าย once nothing is Pending', async ({ page, context }) => {
    await loginAs(context, officerUserId);
    // F011-T3: J1 starts from the คงเหลือ the Stock Material list shows before any Decision.
    await expectJ1Stock(page);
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

    // "พิจารณา" on แฟ้มเอกสาร: ไม่ให้จ่าย needs a reason, which the form asks for before sending anything (Q8). From
    // F011-T2 the form offers ให้จ่าย first, so the Supply Officer picks ไม่ให้จ่าย.
    const decisions: string[] = [];
    page.on('request', (req: any) => {
      if (isDecision(req)) decisions.push(req.url());
    });
    await page.locator('[data-testid="requested-item-decide-1"]').click();
    await expect(page.locator('#requested-item-decide-form h3')).toHaveText('พิจารณา แฟ้มเอกสาร');
    await expect(page.locator('[data-testid="requested-item-decide-notice"]')).toHaveText('จำนวนที่ขอ 2 รีม');
    await expect(page.locator('#requested-item-decide-allowed')).toBeChecked();
    await page.locator('#requested-item-decide-denied').check();
    await expect(page.locator('#requested-item-decide-denied')).toBeChecked();
    await expect(page.locator('#requested-item-decide-plan')).toHaveCount(0);
    await expect(page.getByLabel('เหตุผล/หมายเหตุ (จำเป็น)')).toHaveValue('');
    // The form hides the other actions while it is open.
    await expect(page.locator('[data-testid="requested-item-decide-0"]')).toHaveCount(0);
    await page.locator('#requested-item-decide-reason').fill('   ');
    await page.locator('#requested-item-decide-submit').click();
    await expect(page.locator('[data-testid="requested-item-decide-form-error"]')).toContainText('กรุณากรอกเหตุผล/หมายเหตุเมื่อไม่ให้จ่าย');
    expect(decisions).toEqual([]);

    // A quantity typed under ให้จ่าย is not sent once ไม่ให้จ่าย is chosen again (F011-T2, R13).
    await page.locator('#requested-item-decide-allowed').check();
    await page.getByLabel('แฟ้มเอกสาร (คลัง)', { exact: true }).fill('2');
    await page.locator('#requested-item-decide-denied').check();
    // ไม่ให้จ่าย still needs its reason, though what was typed adds up to the Requested Quantity.
    await expect(page.locator('label[for="requested-item-decide-reason"]')).toHaveText('เหตุผล/หมายเหตุ (จำเป็น)');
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
    await expect(page.locator('[data-testid="material-request-cancel-notice"]')).toHaveText('รายการที่ขอที่รอพิจารณาหรือให้จ่ายทั้ง 1 รายการจะถูกยกเลิก');
    await page.locator('#material-request-cancel-cancel').click();
    await expect(page.locator('#material-request-cancel-form')).toHaveCount(0);
    await expect(page.locator('[data-testid="requested-item-state-0"]')).toHaveText('รอพิจารณา');
  });

  // Opens the Material Request `id` from "คำขอเบิก" and waits for the session, and with it the CSRF token.
  const openFromAll = async (page: any, id: string) => {
    const sessionChecked = page.waitForResponse((res: any) => res.url().includes('/auth/session-check'));
    await page.goto(`${targetBaseUrl}/material-requests/${id}?from=all`);
    await sessionChecked;
  };

  test('Journey F011-T2.1: the Supply Officer decides a Requested Item ให้จ่าย in full with no reason, finds only ไม่ให้จ่าย where no Compatible Stock Material is left, then decides กระดาษ A4 ให้จ่ายบางส่วน over two Stock Materials, an Inactive third behind its box, seeing each one\'s คงเหลือ, its รอจ่าย and its quantity in the Base Unit, saving past the warning on a row above คงเหลือ, fixing the row the server refuses, finds the Material Request under พิจารณาแล้ว, and the Stock Material list shows the same คงเหลือ', async ({ page, context }) => {
    await switchActor(page, context, officerUserId);
    const decisions: string[] = [];
    page.on('request', (req: any) => {
      if (isDecision(req)) decisions.push(req.url());
    });
    const rows = page.locator('[data-testid="requested-item-decide-row"]');
    const sum = page.locator('[data-testid="requested-item-decide-sum"]');
    const reasonLabel = page.locator('label[for="requested-item-decide-reason"]');

    // ให้จ่าย in full asks no reason; the page shows the Allowed Quantity and the plan, and no reason (Q8, P6).
    await openFromAll(page, fullId);
    await page.locator('[data-testid="requested-item-decide-0"]').click();
    await expect(page.locator('#requested-item-decide-allowed')).toBeChecked();
    await expect(rows).toHaveCount(1);
    await expect(page.locator('[data-testid="requested-item-decide-no-compatible"]')).toHaveCount(0);
    // F011-T3: แฟ้มเอกสาร (คลัง) has no Stock Movement, so no คงเหลือ to show, never 0 (Q6); it counts in รีม, so no
    // อัตราแปลง (SQ2); with nothing typed it shows no quantity in the Base Unit and no warning (SQ1).
    const folderRow = rows.filter({ hasText: 'แฟ้มเอกสาร (คลัง)' });
    await expect(folderRow.locator(CURRENT_STOCK)).toHaveText('คงเหลือ ยังไม่มีรายการเคลื่อนไหว');
    // F011-T5: no other ให้จ่าย Requested Item plans it yet, so 0 awaits, shown as 0 (#275 SQ3).
    await expect(folderRow.locator(AWAITING_ISSUE)).toHaveText('รอจ่าย 0 รีม');
    await expect(folderRow.locator(LOW_STOCK)).toHaveCount(0);
    await expect(folderRow.locator(CONVERSION)).toHaveCount(0);
    await expect(folderRow.locator(BASE_QUANTITY)).toHaveCount(0);
    await expect(folderRow.locator(WARNING)).toHaveCount(0);
    await expect(page.getByLabel('รวมรายการที่หยุดใช้')).toHaveCount(0);
    // Nothing typed is no plan yet, so not ให้จ่ายบางส่วน; ให้จ่าย needs one quantity, asked before sending (R13).
    await expect(sum).toHaveText('จำนวนที่ให้จ่าย 0 รีม');
    await expect(reasonLabel).toHaveText('เหตุผล/หมายเหตุ');
    await page.locator('#requested-item-decide-submit').click();
    await expect(page.locator('[data-testid="requested-item-decide-form-error"]')).toContainText('กรุณากรอกวัสดุที่จะจ่ายอย่างน้อยหนึ่งรายการ');
    expect(decisions).toEqual([]);
    // F011-T3: spaces alone are nothing typed, as for the plan: no quantity in the Base Unit and no warning (SQ1).
    await page.getByLabel('แฟ้มเอกสาร (คลัง)', { exact: true }).fill('  ');
    await expect(page.getByLabel('แฟ้มเอกสาร (คลัง)', { exact: true })).toHaveValue('  ');
    await expect(sum).toHaveText('จำนวนที่ให้จ่าย 0 รีม');
    await expect(folderRow.locator(BASE_QUANTITY)).toHaveCount(0);
    await expect(folderRow.locator(WARNING)).toHaveCount(0);
    await page.getByLabel('แฟ้มเอกสาร (คลัง)', { exact: true }).fill('1');
    await expect(sum).toHaveText('จำนวนที่ให้จ่าย 1 รีม');
    // Typed, it shows in the Base Unit and warns that its Stock Material has no Stock Movement; it still saves (Q7).
    await expect(folderRow.locator(BASE_QUANTITY)).toHaveText('จำนวน (หน่วยนับหลัก) 1 รีม');
    await expect(folderRow.locator(WARNING)).toHaveText(NO_STOCK_MOVEMENT);
    await expect(reasonLabel).toHaveText('เหตุผล/หมายเหตุ');
    let saved = page.waitForResponse((res: any) => isDecision(res.request()));
    await page.locator('#requested-item-decide-submit').click();
    expect((await saved).status()).toBe(200);
    await expect(page.locator('#requested-item-decide-form')).toHaveCount(0);
    await expect(page.locator('[data-testid="requested-item-state-0"]')).toHaveText('ให้จ่าย');
    const fullDecision = page.locator('[data-testid="requested-item-decision-0"]');
    await expect(fullDecision).toContainText('จำนวนที่ให้จ่าย 1 รีม');
    await expect(fullDecision).toContainText('โดย officer_decision เมื่อ');
    await expect(fullDecision).not.toContainText('ให้จ่ายบางส่วน');
    await expect(fullDecision).not.toContainText('เหตุผล/หมายเหตุ');
    await expect(page.locator('[data-testid="requested-item-plan-0"] tbody td')).toHaveText(['แฟ้มเอกสาร (คลัง)', '1 รีม', '-', '1 รีม']);
    await expect(page.locator('#material-request-state')).toHaveText('พิจารณาแล้ว');

    // With no current Compatible Stock Material only ไม่ให้จ่าย is offered, beside a link to the Requestable Material (R5).
    await openFromAll(page, noCompatibleId);
    await page.locator('[data-testid="requested-item-decide-0"]').click();
    await expect(page.locator('#requested-item-decide-denied')).toBeChecked();
    await expect(page.locator('#requested-item-decide-allowed')).toHaveCount(0);
    const noCompatible = page.locator('[data-testid="requested-item-decide-no-compatible"]');
    await expect(noCompatible).toContainText('ยังไม่มีวัสดุที่ใช้จ่าย');
    await expect(noCompatible.getByRole('link', { name: 'วัสดุสำหรับขอเบิก ซองเอกสาร' })).toHaveAttribute('href', `/requestable-materials/${envelopeId}`);
    await page.locator('#requested-item-decide-cancel').click();
    await expect(page.locator('#requested-item-decide-form')).toHaveCount(0);

    // กระดาษ A4: its two active Compatible Stock Materials, one counted in แผ่น; the Inactive one only behind the box.
    await openFromAll(page, pendingId);
    await page.locator('[data-testid="requested-item-decide-0"]').click();
    await expect(page.locator('#requested-item-decide-form h3')).toHaveText('พิจารณา กระดาษ A4');
    await expect(page.locator('[data-testid="requested-item-decide-notice"]')).toHaveText('จำนวนที่ขอ 5 รีม');
    await expect(rows).toHaveCount(2);
    const stock = rows.filter({ hasText: 'กระดาษ A4 (คลัง)' });
    const copier = rows.filter({ hasText: 'กระดาษถ่ายเอกสาร A4' });
    // F011-T3: คงเหลือ in each Base Unit, ต่ำกว่าขั้นต่ำ on the copier paper alone, and อัตราแปลง only where the Base Unit is
    // not รีม (Q20, SQ2).
    await expect(stock.locator(CURRENT_STOCK)).toHaveText('คงเหลือ 10 รีม');
    await expect(stock.locator(LOW_STOCK)).toHaveCount(0);
    await expect(stock.locator(CONVERSION)).toHaveCount(0);
    await expect(copier.locator(CURRENT_STOCK)).toHaveText('คงเหลือ 300 แผ่น');
    await expect(copier.locator(LOW_STOCK)).toHaveText('ต่ำกว่าขั้นต่ำ');
    await expect(copier.locator(CONVERSION)).toHaveText('อัตราแปลง 1 รีม = 500 แผ่น');
    // F011-T5 (#275 SQ1, #270 J1): beside each คงเหลือ its รอจ่าย in its Base Unit: 1 รีม of กระดาษ A4 (คลัง) that another
    // Material Request was given, none of the copier paper, and 2 รีม of the Inactive spare that a revise planned.
    await expect(stock.locator(AWAITING_ISSUE)).toHaveText('รอจ่าย 1 รีม');
    await expect(copier.locator(AWAITING_ISSUE)).toHaveText('รอจ่าย 0 แผ่น');
    await page.getByLabel('รวมรายการที่หยุดใช้').check();
    await expect(rows).toHaveCount(3);
    const spareRow = rows.filter({ hasText: 'กระดาษ A4 (สำรอง)' });
    await expect(spareRow.locator(CURRENT_STOCK)).toHaveText('คงเหลือ ยังไม่มีรายการเคลื่อนไหว');
    await expect(spareRow.locator(AWAITING_ISSUE)).toHaveText('รอจ่าย 2 รีม');
    await page.getByLabel('กระดาษ A4 (สำรอง) (หยุดใช้)', { exact: true }).fill('2');
    await expect(spareRow.locator(WARNING)).toHaveText(NO_STOCK_MOVEMENT);
    await page.getByLabel('รวมรายการที่หยุดใช้').uncheck();
    await expect(rows).toHaveCount(2);

    // F011-T3: at its คงเหลือ a row does not warn; above it, it does (SQ1). F011-T5: the 1 รีม รอจ่าย is never taken off
    // คงเหลือ, so 10 still does not warn (#270 Q15).
    await page.getByLabel('กระดาษ A4 (คลัง)', { exact: true }).fill('10');
    await expect(stock.locator(BASE_QUANTITY)).toHaveText('จำนวน (หน่วยนับหลัก) 10 รีม');
    await expect(stock.locator(WARNING)).toHaveCount(0);
    await page.getByLabel('กระดาษ A4 (คลัง)', { exact: true }).fill('11');
    await expect(stock.locator(WARNING)).toHaveText(ABOVE_CURRENT_STOCK);

    // Below the Requested Quantity it is ให้จ่ายบางส่วน and needs a reason; an empty row and the hidden one count for
    // nothing (R13).
    await page.getByLabel('กระดาษ A4 (คลัง)', { exact: true }).fill('1.5');
    await expect(stock.locator(BASE_QUANTITY)).toHaveText('จำนวน (หน่วยนับหลัก) 1.5 รีม');
    await expect(stock.locator(WARNING)).toHaveCount(0);
    await expect(page.getByLabel('กระดาษถ่ายเอกสาร A4', { exact: true })).toHaveValue('');
    await expect(sum).toHaveText('จำนวนที่ให้จ่าย 1.5 รีม (ให้จ่ายบางส่วน)');
    await expect(reasonLabel).toHaveText('เหตุผล/หมายเหตุ (จำเป็น)');

    // A quantity that is not a number leaves the sum unknown and asks no reason; the server refuses it on its row.
    await page.getByLabel('กระดาษถ่ายเอกสาร A4', { exact: true }).fill('หนึ่ง');
    await expect(sum).toHaveText('จำนวนที่ให้จ่าย - รีม');
    await expect(copier.locator(BASE_QUANTITY)).toHaveText('จำนวน (หน่วยนับหลัก) - แผ่น');
    await expect(copier.locator(WARNING)).toHaveCount(0);
    await expect(reasonLabel).toHaveText('เหตุผล/หมายเหตุ');
    let refused = page.waitForResponse((res: any) => isDecision(res.request()));
    await page.locator('#requested-item-decide-submit').click();
    expect((await refused).status()).toBe(400);
    await expect(page.locator('[data-testid="requested-item-decide-refused"]')).toContainText('ยังบันทึกผลการพิจารณาไม่ได้');
    await expect(copier.getByRole('alert')).toHaveText(/^planned_allocations\[\d\]\.quantity must be a decimal number$/);
    await expect(stock.getByRole('alert')).toHaveCount(0);
    expect(decisions).toHaveLength(2);

    // ให้จ่ายบางส่วน asks its reason before sending (SQ1).
    await page.getByLabel('กระดาษถ่ายเอกสาร A4', { exact: true }).fill('1');
    await expect(sum).toHaveText('จำนวนที่ให้จ่าย 2.5 รีม (ให้จ่ายบางส่วน)');
    // F011-T3: 1 รีม is 500 แผ่น, above its คงเหลือ of 300 แผ่น (SQ1).
    await expect(copier.locator(BASE_QUANTITY)).toHaveText('จำนวน (หน่วยนับหลัก) 500 แผ่น');
    await expect(copier.locator(WARNING)).toHaveText(ABOVE_CURRENT_STOCK);
    await page.locator('#requested-item-decide-submit').click();
    await expect(page.locator('[data-testid="requested-item-decide-form-error"]')).toContainText('กรุณากรอกเหตุผล/หมายเหตุเมื่อให้จ่ายบางส่วน');
    expect(decisions).toHaveLength(2);

    // The server refuses a fraction of กระดาษ A4, which counts in whole numbers, on its row only (#270 P5).
    await page.locator('#requested-item-decide-reason').fill('มีในคลังไม่พอ');
    refused = page.waitForResponse((res: any) => isDecision(res.request()));
    await page.locator('#requested-item-decide-submit').click();
    expect((await refused).status()).toBe(409);
    await expect(page.locator('[data-testid="requested-item-decide-refused"]')).toContainText('ยังบันทึกผลการพิจารณาไม่ได้');
    const fraction = /^planned_allocations\[\d\]\.quantity must be a whole number, as its Requestable Material counts in whole numbers$/;
    await expect(stock.getByRole('alert')).toHaveText(fraction);
    await expect(copier.getByRole('alert')).toHaveCount(0);
    const others = page.locator('[data-testid="requested-item-decide-problems"]');
    await expect(others).toHaveCount(0);
    expect(decisions).toHaveLength(3);

    // F011-T3: the quantity in the Base Unit is worked out exactly, never in floating point (Q20, P14).
    await page.getByLabel('กระดาษถ่ายเอกสาร A4', { exact: true }).fill('2.0003');
    await expect(copier.locator(BASE_QUANTITY)).toHaveText('จำนวน (หน่วยนับหลัก) 1000.15 แผ่น');

    // Above the Requested Quantity it needs no reason, and the server refuses the sum above the form, beside the row.
    await page.getByLabel('กระดาษถ่ายเอกสาร A4', { exact: true }).fill('4');
    await expect(sum).toHaveText('จำนวนที่ให้จ่าย 5.5 รีม');
    await expect(reasonLabel).toHaveText('เหตุผล/หมายเหตุ');
    refused = page.waitForResponse((res: any) => isDecision(res.request()));
    await page.locator('#requested-item-decide-submit').click();
    expect((await refused).status()).toBe(409);
    await expect(others).toHaveText('planned_allocations add up to 5.5, above the Requested Quantity 5');
    await expect(stock.getByRole('alert')).toHaveText(fraction);
    await expect(copier.getByRole('alert')).toHaveCount(0);
    expect(decisions).toHaveLength(4);

    // Fixed, the plan saves as ให้จ่ายบางส่วน with its reason, each Stock Material in the Request Unit, past the warning on
    // the copier paper above its คงเหลือ (Q7, MRQ-22).
    await page.getByLabel('กระดาษ A4 (คลัง)', { exact: true }).fill('2');
    await page.getByLabel('กระดาษถ่ายเอกสาร A4', { exact: true }).fill('1');
    await expect(sum).toHaveText('จำนวนที่ให้จ่าย 3 รีม (ให้จ่ายบางส่วน)');
    await expect(stock.locator(WARNING)).toHaveCount(0);
    await expect(copier.locator(WARNING)).toHaveText(ABOVE_CURRENT_STOCK);
    saved = page.waitForResponse((res: any) => isDecision(res.request()));
    await page.locator('#requested-item-decide-submit').click();
    expect((await saved).status()).toBe(200);
    await expect(page.locator('#requested-item-decide-form')).toHaveCount(0);
    await expect(page.locator('[data-testid="requested-item-state-0"]')).toHaveText('ให้จ่าย');
    const decision = page.locator('[data-testid="requested-item-decision-0"]');
    await expect(decision).toContainText('จำนวนที่ให้จ่าย 3 รีม (ให้จ่ายบางส่วน)');
    await expect(decision).toContainText('เหตุผล/หมายเหตุ: มีในคลังไม่พอ');
    const plan = page.locator('[data-testid="requested-item-plan-0"] tbody tr');
    await expect(plan).toHaveCount(2);
    await expect(plan.filter({ hasText: 'กระดาษ A4 (คลัง)' }).locator('td')).toHaveText(['กระดาษ A4 (คลัง)', '2 รีม', '-', '2 รีม']);
    await expect(plan.filter({ hasText: 'กระดาษถ่ายเอกสาร A4' }).locator('td')).toHaveText(['กระดาษถ่ายเอกสาร A4', '1 รีม', '1 รีม = 500 แผ่น', '500 แผ่น']);
    // ไม่ให้จ่าย has no plan to show.
    await expect(page.locator('[data-testid="requested-item-plan-1"]')).toHaveCount(0);
    await expect(page.locator('#material-request-state')).toHaveText('พิจารณาแล้ว');
    expect(decisions).toHaveLength(5);

    // "คำขอเบิก": พิจารณาแล้ว lists both decided Material Requests; รอพิจารณา keeps only the one still Pending.
    await page.locator('#back-material-request-list-link').click();
    await expect(page).toHaveURL(/\/material-requests$/);
    const filter = page.locator('#material-request-state-filter');
    await filter.selectOption('decided');
    await expect(page).toHaveURL(/\/material-requests\?state=decided$/);
    const pendingRow = page.locator(`[data-testid="material-request-row-${pendingId}"]`);
    await expect(pendingRow.locator('td')).toHaveText([pendingNumber, 'requester_decision', /\S/, 'พิจารณาแล้ว', '2 รายการ']);
    await expect(page.locator(`[data-testid="material-request-row-${fullId}"] td`).nth(3)).toHaveText('พิจารณาแล้ว');
    await expect(page.locator(`[data-testid="material-request-row-${noCompatibleId}"]`)).toHaveCount(0);
    await filter.selectOption('pending');
    await expect(page.locator(`[data-testid="material-request-row-${noCompatibleId}"]`)).toBeVisible();
    await expect(pendingRow).toHaveCount(0);

    // F011-T3: after both Decisions of J1 the Stock Material list shows the same คงเหลือ (MRQ-07, Q7).
    await expectJ1Stock(page);
  });

  test('Journey F011-T2.2: the Requester sees พิจารณาแล้ว, the Allowed Quantity ให้จ่ายบางส่วน with its reason and no Stock Material, Cancels the Requested Item that is ให้จ่าย, and the Material Request is then ไม่ให้จ่าย', async ({ page, context }) => {
    await switchActor(page, context, requesterUserId);
    await openDashboard(page, isMyMaterialRequests);
    await page.locator('#nav-my-material-request-list').click();
    const pendingRow = page.locator(`[data-testid="material-request-row-${pendingId}"]`);
    await expect(pendingRow.locator('td')).toHaveText([pendingNumber, /\S/, 'พิจารณาแล้ว', '2 รายการ']);

    const sessionChecked = page.waitForResponse((res: any) => res.url().includes('/auth/session-check'));
    await pendingRow.getByRole('link', { name: pendingNumber }).click();
    await expect(page).toHaveURL(new RegExp(`/material-requests/${pendingId}$`));
    await sessionChecked;
    await expect(page.locator('[data-testid="requested-item-state-0"]')).toHaveText('ให้จ่าย');
    const decision = page.locator('[data-testid="requested-item-decision-0"]');
    await expect(decision).toContainText('จำนวนที่ให้จ่าย 3 รีม (ให้จ่ายบางส่วน)');
    await expect(decision).toContainText('เหตุผล/หมายเหตุ: มีในคลังไม่พอ');
    await expect(page.locator('[data-testid="requested-item-decision-1"]')).not.toContainText('จำนวนที่ให้จ่าย');
    // The Requester is sent no Planned Allocation, so the page names no Stock Material (P6).
    await expect(page.locator('[data-testid^="requested-item-plan-"]')).toHaveCount(0);
    await expect(page.locator('#material-request-items')).not.toContainText('กระดาษถ่ายเอกสาร');
    await expect(page.locator('#material-request-items')).not.toContainText('(คลัง)');

    // A Requested Item that is ให้จ่าย offers its Cancel, and keeps its Decision once Cancelled (P11).
    await page.locator('[data-testid="requested-item-cancel-0"]').click();
    await page.locator('#requested-item-cancel-note').fill('ได้รับจากหน่วยงานอื่นแล้ว');
    const cancelled = page.waitForResponse((res: any) => res.request().method() === 'POST' && res.url().endsWith('/cancel'));
    await page.locator('#requested-item-cancel-submit').click();
    expect((await cancelled).status()).toBe(200);
    await expect(page.locator('#requested-item-cancel-form')).toHaveCount(0);
    await expect(page.locator('[data-testid="requested-item-state-0"]')).toHaveText('ยกเลิกแล้ว');
    await expect(decision).toContainText('จำนวนที่ให้จ่าย 3 รีม (ให้จ่ายบางส่วน)');
    await expect(page.locator('[data-testid="requested-item-cancelled-0"]')).toContainText('หมายเหตุ: ได้รับจากหน่วยงานอื่นแล้ว');
    // Nothing is Pending and nothing ให้จ่าย is left: one Cancelled and one ไม่ให้จ่าย (Q12).
    await expect(page.locator('#material-request-state')).toHaveText('ไม่ให้จ่าย');
    await expect(page.locator('#material-request-cancel-action')).toHaveCount(0);
  });

  test('Journey F011-T2.3: a decide form whose read fails offers to read it again, and a refusal naming no field shows its message, and a row whose Stock Material no longer counts the Request Unit shows no อัตราแปลง and no quantity in the Base Unit but its รอจ่าย; once the Supply Officer\'s grant goes, opening it fails the page closed, and once the session goes it asks for a sign-in', async ({ page, context }) => {
    await switchActor(page, context, officerUserId);
    await openFromAll(page, noCompatibleId);
    const isContext = (url: URL) => url.pathname.endsWith('/decision-context');

    // A failed read offers ลองใหม่, which reads it again.
    await page.route(isContext, (route: any) => route.fulfill({ status: 500, body: '{}' }));
    await page.locator('[data-testid="requested-item-decide-0"]').click();
    const loadError = page.locator('[data-testid="requested-item-decide-load-error"]');
    await expect(loadError).toContainText('ไม่สามารถโหลดข้อมูลสำหรับพิจารณาได้');
    await page.unroute(isContext);
    await loadError.getByRole('button', { name: 'ลองใหม่' }).click();
    await expect(page.locator('#requested-item-decide-denied')).toBeChecked();

    // A refusal that names no field, such as NOT_PENDING, shows its message above the form. The version is checked first,
    // so no page reaches it on its own: the route answers it as the server does.
    const isDecide = (url: URL) => url.pathname.endsWith('/decision');
    await page.route(isDecide, (route: any) =>
      route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ statusCode: 409, code: 'NOT_PENDING', message: 'The Requested Item is not Pending' }) }),
    );
    await page.locator('#requested-item-decide-reason').fill('ไม่มีวัสดุที่ใช้แทนได้');
    await page.locator('#requested-item-decide-submit').click();
    await expect(page.locator('[data-testid="requested-item-decide-form-error"]')).toContainText('The Requested Item is not Pending');
    await expect(page.locator('[data-testid="requested-item-decide-refused"]')).toHaveCount(0);
    await page.unroute(isDecide);
    await page.locator('#requested-item-decide-cancel').click();
    await expect(page.locator('#requested-item-decide-form')).toHaveCount(0);

    // F011-T3 (#273 SQ3): a Compatible Stock Material that no longer counts the Request Unit, which only a change in the
    // database reaches (#272 SQ4), shows its คงเหลือ but no อัตราแปลง, and what is typed has no quantity in the Base Unit,
    // so no warning above its คงเหลือ.
    await openFromAll(page, noRequestUnitId);
    await page.locator('[data-testid="requested-item-decide-0"]').click();
    const noRequestUnitRow = page.locator('[data-testid="requested-item-decide-row"]');
    await expect(noRequestUnitRow.locator(CURRENT_STOCK)).toHaveText('คงเหลือ 100 แผ่น');
    // F011-T5: its รอจ่าย counts in its Base Unit, whatever the Request Unit (#275 SQ3).
    await expect(noRequestUnitRow.locator(AWAITING_ISSUE)).toHaveText('รอจ่าย 0 แผ่น');
    await expect(noRequestUnitRow.locator(CONVERSION)).toHaveCount(0);
    await page.getByLabel('กระดาษต่อเนื่อง (ไม่มีรีม)', { exact: true }).fill('1');
    await expect(noRequestUnitRow.locator(BASE_QUANTITY)).toHaveText('จำนวน (หน่วยนับหลัก) - แผ่น');
    await expect(noRequestUnitRow.locator(WARNING)).toHaveCount(0);
    await page.locator('#requested-item-decide-cancel').click();
    await expect(page.locator('#requested-item-decide-form')).toHaveCount(0);

    // The grant goes while the page is open: the form's read is refused, and the page, read again, fails closed (P6).
    await pool.query(`DELETE FROM user_roles WHERE user_id = $1 AND role_id = 'SUPPLY_OFFICER'`, [officerUserId]);
    try {
      await page.locator('[data-testid="requested-item-decide-0"]').click();
      await expect(page.locator('#material-request-error')).toContainText('คุณไม่มีสิทธิ์เข้าถึงข้อมูลคำขอเบิก (403 Forbidden)');
      await expect(loadError).toHaveCount(0);
    } finally {
      await pool.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'SUPPLY_OFFICER')`, [officerUserId]);
    }

    // The session goes: the form's read is refused, and the page, read again, asks for a sign-in.
    await openFromAll(page, noCompatibleId);
    await signOutAfterRead(page.locator('[data-testid="requested-item-decide-0"]'));
    await page.locator('[data-testid="requested-item-decide-0"]').click();
    await expect(page).toHaveURL(/\/login$/);
  });

  test('Journey F011-T4.1: the Supply Officer revises J1\'s แฟ้มเอกสาร from ไม่ให้จ่าย to ให้จ่าย, the form opening with the current Decision and stopping a revise with no reason, sees ให้จ่าย with the earlier ไม่ให้จ่าย under it and the Material Request พิจารณาแล้ว, and the form opens again with what was saved, leaving its own plan out of รอจ่าย, while another Pending แฟ้มเอกสาร\'s form shows รอจ่าย grow by it; an Administrator reads both Decisions and is offered no write; a revise of ให้จ่าย in full with no reason is stopped without one; a revise whose read fails is read again, opens with the box of its Inactive Stock Material ticked, is refused saved unchanged and saves with less, the earlier ให้จ่าย and its plan under it; once the grant goes, its save is refused and the form closes', async ({ page, context }) => {
    await switchActor(page, context, officerUserId);
    const revisions: string[] = [];
    page.on('request', (req: any) => {
      if (req.method() === 'POST' && req.url().endsWith('/decision-revision')) revisions.push(req.url());
    });
    const isRevision = (res: any) => res.request().method() === 'POST' && res.url().endsWith('/decision-revision');
    const reason = page.locator('#requested-item-decide-reason');
    const reasonLabel = page.locator('label[for="requested-item-decide-reason"]');
    const folder = page.getByLabel('แฟ้มเอกสาร (คลัง)', { exact: true });
    const folderRow = page.locator('[data-testid="requested-item-decide-row"]').filter({ hasText: 'แฟ้มเอกสาร (คลัง)' });
    // F011-T5 (#270 J3): the รอจ่าย of แฟ้มเอกสาร (คลัง) on the form of another Material Request's Pending แฟ้มเอกสาร.
    const awaitingOnPendingFolder = async (expected: string) => {
      await openFromAll(page, folderPendingId);
      await page.locator('[data-testid="requested-item-decide-0"]').click();
      await expect(page.locator('#requested-item-decide-form h3')).toHaveText('พิจารณา แฟ้มเอกสาร');
      await expect(folderRow.locator(AWAITING_ISSUE)).toHaveText(expected);
      await page.locator('#requested-item-decide-cancel').click();
      await expect(page.locator('#requested-item-decide-form')).toHaveCount(0);
    };

    // F011-T5: before the revise, only the 1 รีม given in full in Journey F011-T2.1 awaits.
    await awaitingOnPendingFolder('รอจ่าย 1 รีม');

    // J1 after T1 and T2: กระดาษ A4 Cancelled, แฟ้มเอกสาร ไม่ให้จ่าย; only the decided one is offered "แก้ผลการพิจารณา" (#270 J3).
    await openFromAll(page, pendingId);
    await expect(page.locator('#material-request-state')).toHaveText('ไม่ให้จ่าย');
    await expect(page.locator('[data-testid="requested-item-state-0"]')).toHaveText('ยกเลิกแล้ว');
    await expect(page.locator('[data-testid="requested-item-state-1"]')).toHaveText('ไม่ให้จ่าย');
    const revise = page.locator('[data-testid="requested-item-revise-1"]');
    await expect(revise).toHaveText('แก้ผลการพิจารณา');
    await expect(revise).toHaveAccessibleName('แก้ผลการพิจารณา แฟ้มเอกสาร');
    await expect(page.locator('[data-testid="requested-item-revise-0"]')).toHaveCount(0);
    await expect(page.locator('[data-testid^="requested-item-decide-"]')).toHaveCount(0);
    await expect(page.locator('[data-testid^="requested-item-earlier-decisions-"]')).toHaveCount(0);

    // The form opens with the current Decision: ไม่ให้จ่าย and its reason, which a revise always needs (Q13, R12).
    await revise.click();
    await expect(page.locator('#requested-item-decide-form h3')).toHaveText('แก้ผลการพิจารณา แฟ้มเอกสาร');
    await expect(page.locator('#requested-item-decide-denied')).toBeChecked();
    await expect(page.locator('#requested-item-decide-plan')).toHaveCount(0);
    await expect(reason).toHaveValue('ไม่อยู่ในแผนจัดซื้อปีนี้\nขอให้ใช้แฟ้มเดิม');
    await expect(revise).toHaveCount(0);
    await page.locator('#requested-item-decide-allowed').check();
    await expect(folder).toHaveValue('');
    await folder.fill('2');
    await expect(page.locator('[data-testid="requested-item-decide-sum"]')).toHaveText('จำนวนที่ให้จ่าย 2 รีม');
    // ให้จ่าย in full still needs a reason on a revise.
    await expect(reasonLabel).toHaveText('เหตุผล/หมายเหตุ (จำเป็น)');
    await reason.fill('  ');
    await page.locator('#requested-item-decide-submit').click();
    await expect(page.locator('[data-testid="requested-item-decide-form-error"]')).toContainText('กรุณากรอกเหตุผล/หมายเหตุเมื่อแก้ผลการพิจารณา');
    expect(revisions).toEqual([]);
    await reason.fill('ได้งบประมาณเพิ่มแล้ว');
    const saved = page.waitForResponse(isRevision);
    await page.locator('#requested-item-decide-submit').click();
    expect((await saved).status()).toBe(200);
    await expect(page.locator('#requested-item-decide-form')).toHaveCount(0);

    // ให้จ่าย with its plan and reason, the earlier ไม่ให้จ่าย under it with who made it, when and why, and the Material
    // Request พิจารณาแล้ว; the history names the revise and not its reason (R13, P9).
    await expect(page.locator('[data-testid="requested-item-state-1"]')).toHaveText('ให้จ่าย');
    const decision = page.locator('[data-testid="requested-item-decision-1"]');
    await expect(decision).toContainText('จำนวนที่ให้จ่าย 2 รีม');
    await expect(decision).not.toContainText('ให้จ่ายบางส่วน');
    await expect(decision).toContainText('เหตุผล/หมายเหตุ: ได้งบประมาณเพิ่มแล้ว');
    // The Requested Item's state names the current Decision's outcome.
    await expect(decision).not.toContainText('ผลการพิจารณา:');
    const plan = page.getByRole('table', { name: 'วัสดุที่จะจ่าย แฟ้มเอกสาร', exact: true });
    await expect(plan).toHaveAttribute('data-testid', 'requested-item-plan-1');
    await expect(plan.locator('tbody tr td')).toHaveText(['แฟ้มเอกสาร (คลัง)', '2 รีม', '-', '2 รีม']);
    const earlier = page.locator('[data-testid="requested-item-earlier-decisions-1"]');
    await expect(earlier).toContainText('ผลการพิจารณาก่อนหน้า');
    const denied = page.locator('[data-testid="requested-item-earlier-decision-1-0"]');
    await expect(denied).toContainText('ผลการพิจารณา: ไม่ให้จ่าย');
    await expect(denied).not.toContainText('จำนวนที่ให้จ่าย');
    await expect(denied).toContainText('โดย officer_decision เมื่อ');
    await expect(denied).toContainText('เหตุผล/หมายเหตุ: ไม่อยู่ในแผนจัดซื้อปีนี้\nขอให้ใช้แฟ้มเดิม');
    await expect(page.locator('[data-testid^="requested-item-earlier-plan-"]')).toHaveCount(0);
    await expect(page.locator('#material-request-state')).toHaveText('พิจารณาแล้ว');
    const revised = page.locator('#material-request-history > li').last();
    await expect(revised).toContainText('แก้ผลการพิจารณา');
    await expect(revised).toContainText('รายการที่ขอ: แฟ้มเอกสาร');
    await expect(revised).toContainText('โดย officer_decision');
    await expect(revised).not.toContainText('ได้งบประมาณเพิ่มแล้ว');

    // Opened again, the form starts from what was just saved.
    await revise.click();
    await expect(page.locator('#requested-item-decide-allowed')).toBeChecked();
    await expect(folder).toHaveValue('2');
    await expect(reason).toHaveValue('ได้งบประมาณเพิ่มแล้ว');
    // F011-T5: its own form leaves its plan out, so the 1 รีม of Journey F011-T2.1 alone awaits (#275 R4).
    await expect(folderRow.locator(AWAITING_ISSUE)).toHaveText('รอจ่าย 1 รีม');
    await page.locator('#requested-item-decide-cancel').click();
    await expect(page.locator('#requested-item-decide-form')).toHaveCount(0);
    expect(revisions).toHaveLength(1);

    // F011-T5 (#270 J3): on the other Pending แฟ้มเอกสาร's form, รอจ่าย now includes the 2 รีม the revise planned.
    await awaitingOnPendingFolder('รอจ่าย 3 รีม');

    // The Administrator reads both Decisions and the plan, and is offered neither "พิจารณา" nor "แก้ผลการพิจารณา" (Q2, P6).
    await switchActor(page, context, adminUserId);
    await openFromAll(page, pendingId);
    await expect(page.locator('[data-testid="requested-item-decision-1"]')).toContainText('เหตุผล/หมายเหตุ: ได้งบประมาณเพิ่มแล้ว');
    await expect(page.locator('[data-testid="requested-item-plan-1"]')).toContainText('แฟ้มเอกสาร (คลัง)');
    await expect(page.locator('[data-testid="requested-item-earlier-decision-1-0"]')).toContainText('ผลการพิจารณา: ไม่ให้จ่าย');
    await expect(page.locator('[data-testid^="requested-item-decide-"]')).toHaveCount(0);
    await expect(page.locator('[data-testid^="requested-item-revise-"]')).toHaveCount(0);
    await expect(page.locator('[data-testid^="requested-item-cancel-"]')).toHaveCount(0);

    // A plan of กระดาษ A4 (คลัง) alone keeps the Inactive กระดาษ A4 (สำรอง) behind its box; ให้จ่าย in full with no reason
    // opens with none and is stopped without one.
    await switchActor(page, context, officerUserId);
    await openFromAll(page, paperAllowedId);
    await page.locator('[data-testid="requested-item-revise-0"]').click();
    await expect(page.locator('#requested-item-decide-allowed')).toBeChecked();
    await expect(page.locator('#requested-item-decide-include-inactive')).not.toBeChecked();
    await expect(page.getByLabel('กระดาษ A4 (สำรอง) (หยุดใช้)', { exact: true })).toHaveCount(0);
    await expect(page.getByLabel('กระดาษ A4 (คลัง)', { exact: true })).toHaveValue('1');
    await expect(reason).toHaveValue('');
    await page.locator('#requested-item-decide-submit').click();
    await expect(page.locator('[data-testid="requested-item-decide-form-error"]')).toContainText('กรุณากรอกเหตุผล/หมายเหตุเมื่อแก้ผลการพิจารณา');
    await page.locator('#requested-item-decide-cancel').click();
    expect(revisions).toHaveLength(1);

    // Its read failing, the form offers to read it again. A plan holding the Inactive กระดาษ A4 (สำรอง) then opens with
    // its box ticked and its quantity; saved unchanged, it is refused as changing nothing (#274 SQ3); with less, it saves
    // as ให้จ่ายบางส่วน, the earlier ให้จ่าย with its plan under it.
    await openFromAll(page, reviseRequestId);
    await expect(page.locator('[data-testid="requested-item-plan-1"]')).toContainText('กระดาษ A4 (สำรอง)');
    const isContext = (url: URL) => url.pathname.endsWith('/decision-context');
    await page.route(isContext, (route: any) => route.fulfill({ status: 500, body: '{}' }));
    await page.locator('[data-testid="requested-item-revise-1"]').click();
    await expect(page.getByRole('heading', { level: 3 })).toHaveText('แก้ผลการพิจารณา กระดาษ A4');
    const loadError = page.locator('[data-testid="requested-item-decide-load-error"]');
    await expect(loadError).toContainText('ไม่สามารถโหลดข้อมูลสำหรับแก้ผลการพิจารณาได้');
    await page.unroute(isContext);
    await loadError.getByRole('button', { name: 'ลองใหม่' }).click();
    await expect(page.locator('#requested-item-decide-form h3')).toHaveText('แก้ผลการพิจารณา กระดาษ A4');
    await expect(page.locator('#requested-item-decide-allowed')).toBeChecked();
    await expect(page.locator('#requested-item-decide-include-inactive')).toBeChecked();
    const spare = page.getByLabel('กระดาษ A4 (สำรอง) (หยุดใช้)', { exact: true });
    await expect(spare).toHaveValue('2');
    await expect(page.getByLabel('กระดาษ A4 (คลัง)', { exact: true })).toHaveValue('');
    await expect(reason).toHaveValue('ใช้กระดาษสำรองที่เหลือ');
    const refused = page.waitForResponse(isRevision);
    await page.locator('#requested-item-decide-submit').click();
    expect((await refused).status()).toBe(409);
    await expect(page.locator('[data-testid="requested-item-decide-refused"]')).toContainText('ยังบันทึกผลการพิจารณาไม่ได้');
    await expect(page.locator('[data-testid="requested-item-decide-problems"]')).toHaveText(
      'reason and planned_allocations are those of the current Decision: a Decision Revision changes one of them'
    );
    await expect(page.locator('[data-testid^="requested-item-earlier-decision-1-"]')).toHaveCount(1);
    await spare.fill('1');
    const lessSaved = page.waitForResponse(isRevision);
    await page.locator('#requested-item-decide-submit').click();
    expect((await lessSaved).status()).toBe(200);
    await expect(page.locator('#requested-item-decide-form')).toHaveCount(0);
    await expect(page.locator('[data-testid="requested-item-decision-1"]')).toContainText('จำนวนที่ให้จ่าย 1 รีม (ให้จ่ายบางส่วน)');
    const allowed = page.locator('[data-testid="requested-item-earlier-decision-1-0"]');
    await expect(allowed).toContainText('ผลการพิจารณา: ให้จ่าย\nจำนวนที่ให้จ่าย 2 รีม');
    await expect(allowed).toContainText('เหตุผล/หมายเหตุ: ใช้กระดาษสำรองที่เหลือ');
    const earlierPlan = page.getByRole('table', { name: 'วัสดุที่จะจ่าย กระดาษ A4 (ผลการพิจารณาก่อนหน้า 2)', exact: true });
    await expect(earlierPlan).toHaveAttribute('data-testid', 'requested-item-earlier-plan-1-0');
    // F011-T6 (#276 R12): the spare, Inactive since beforeAll, is marked so.
    await expect(earlierPlan.locator('tbody tr td')).toHaveText(['กระดาษ A4 (สำรอง) (หยุดใช้)', '2 รีม', '-', '2 รีม']);
    // The first Decision comes after it, newest first (R13).
    const first = page.locator('[data-testid="requested-item-earlier-decision-1-1"]');
    await expect(first).toContainText('ผลการพิจารณา: ไม่ให้จ่าย');
    await expect(first).toContainText('เหตุผล/หมายเหตุ: รอตรวจกระดาษสำรอง');
    await expect(page.locator('[data-testid="requested-item-earlier-plan-1-1"]')).toHaveCount(0);
    // The other Requested Item, ไม่ให้จ่าย, is left as it was.
    await expect(page.locator('[data-testid="requested-item-state-0"]')).toHaveText('ไม่ให้จ่าย');
    await expect(page.locator('[data-testid="requested-item-earlier-decisions-0"]')).toHaveCount(0);
    expect(revisions).toHaveLength(3);

    // The grant goes while its form is open: the save is refused, and the page, read again by one who may still read it,
    // offers no "แก้ผลการพิจารณา" and closes the form (P6).
    await pool.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'ADMINISTRATOR') ON CONFLICT DO NOTHING`, [officerUserId]);
    try {
      await page.locator('[data-testid="requested-item-revise-0"]').click();
      await expect(page.locator('#requested-item-decide-form h3')).toHaveText('แก้ผลการพิจารณา แฟ้มเอกสาร');
      await expect(reason).toHaveValue('ยังมีแฟ้มเหลือที่หน่วยงาน');
      await pool.query(`DELETE FROM user_roles WHERE user_id = $1 AND role_id = 'SUPPLY_OFFICER'`, [officerUserId]);
      await reason.fill('ยังมีแฟ้มเหลือ');
      const forbidden = page.waitForResponse(isRevision);
      await page.locator('#requested-item-decide-submit').click();
      expect((await forbidden).status()).toBe(403);
      await expect(page.locator('#requested-item-decide-form')).toHaveCount(0);
      await expect(page.locator('[data-testid^="requested-item-revise-"]')).toHaveCount(0);
      await expect(page.locator('[data-testid="requested-item-earlier-decision-1-0"]')).toContainText('ผลการพิจารณา: ให้จ่าย');
      await expect(page.locator('[data-testid="requested-item-state-0"]')).toHaveText('ไม่ให้จ่าย');
    } finally {
      await pool.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'SUPPLY_OFFICER') ON CONFLICT DO NOTHING`, [officerUserId]);
      await pool.query(`DELETE FROM user_roles WHERE user_id = $1 AND role_id = 'ADMINISTRATOR'`, [officerUserId]);
    }
    expect(revisions).toHaveLength(4);
  });

  test('Journey F011-T6.1: the Supply Officer ends a Compatible Stock Material that is not the last, reading how many ให้จ่าย Requested Items plan it and no Pending notice, reads the count again on its Stock Material\'s "หยุดใช้" form, and ends แฟ้มเอกสาร (คลัง), the last one, beside the Pending notice; J1\'s แฟ้มเอกสาร then shows its row เลิกแล้ว with the warning, and its revise form lists that row and offers only ไม่ให้จ่าย; a revise of another Requested Item saves without its ended row and the warning goes; T4.1\'s กระดาษ A4 shows its Inactive Stock Material หยุดใช้ with the warning; the Requester sees none of it', async ({ page, context }) => {
    // F011-T6 (#276 SQ3, #270 Q30): J3's last part. A ให้จ่าย กระดาษ A4 planning กระดาษ A4 (คลัง) and the copier paper is
    // made here, so that the journeys before it read the figures they did.
    const retry = () => ({ retryToken: crypto.randomUUID() });
    const { material_request_id: splitId } = await new MaterialRequestService({ db: pool }).create(
      requesterUserId,
      { requested_items: [{ requestable_material_id: paperRequestableId, requested_quantity: '2' }] },
      retry()
    );
    const splitItemId = (await pool.query('SELECT id FROM requested_items WHERE material_request_id = $1', [splitId])).rows[0].id;
    await new MaterialRequestDecisionService({ db: pool }).decide(
      officerUserId,
      splitId,
      splitItemId,
      {
        expected_version: 1,
        outcome: 'ALLOWED',
        planned_allocations: [
          { stock_material_id: paperStockId, quantity: '1' },
          { stock_material_id: copierId, quantity: '1' },
        ],
      },
      { mayCancelAs: null, mayDecide: true, mayViewPlan: true },
      retry()
    );
    const allowedCount = (count: number) => `มีรายการที่ขอ ${count} รายการที่ให้จ่ายโดยมีวัสดุนี้ในวัสดุที่จะจ่าย ซึ่งผลการพิจารณาจะไม่เปลี่ยน`;
    const PLAN_WARNING = 'วัสดุที่จะจ่ายบางรายการเลิกแล้วหรือหยุดใช้ — ตรวจสอบแล้วแก้ผลการพิจารณาหากต้องเปลี่ยน';
    const endCount = page.locator('[data-testid="compatible-stock-material-end-allowed-count"]');
    const endPending = page.locator('[data-testid="compatible-stock-material-end-pending-count"]');
    const isEnd = (res: any) => res.request().method() === 'POST' && res.url().endsWith('/end');
    await switchActor(page, context, officerUserId);

    // The copier paper, one of กระดาษ A4's three: only that new Requested Item plans it, J1's being Cancelled (R4, R11).
    await page.goto(`${targetBaseUrl}/requestable-materials/${paperRequestableId}`);
    await page.locator(`[data-testid="compatible-stock-material-end-${copierId}"]`).click();
    await expect(endCount).toHaveText(allowedCount(1));
    await expect(endPending).toHaveCount(0);
    const copierEnded = page.waitForResponse(isEnd);
    await page.locator('#compatible-stock-material-end-submit').click();
    expect((await copierEnded).status()).toBe(200);
    await expect(page.locator('#compatible-stock-material-end-form')).toHaveCount(0);

    // กระดาษ A4 (คลัง) is planned by T4's ให้จ่าย in full and by the new one; its "หยุดใช้" form says so, and is closed.
    await page.goto(`${targetBaseUrl}/stock-materials/${paperStockId}`);
    await page.locator('#stock-material-inactivate').click();
    await expect(page.locator('[data-testid="stock-material-status-allowed-count"]')).toHaveText(allowedCount(2));
    await page.locator('#stock-material-status-cancel').click();
    await expect(page.locator('#stock-material-status-form')).toHaveCount(0);

    // แฟ้มเอกสาร (คลัง), the last current one: one Pending Requested Item asks for แฟ้มเอกสาร, and J1's revised one and
    // T2.1's ให้จ่าย in full plan it (Q30).
    await page.goto(`${targetBaseUrl}/requestable-materials/${folderRequestableId}`);
    await page.locator(`[data-testid="compatible-stock-material-end-${folderStockId}"]`).click();
    await expect(endPending).toHaveText('มีรายการที่ขอ 1 รายการที่ยังรอพิจารณา ซึ่งจะยังรอพิจารณาต่อไป');
    await expect(endCount).toHaveText(allowedCount(2));
    const folderEnded = page.waitForResponse(isEnd);
    await page.locator('#compatible-stock-material-end-submit').click();
    expect((await folderEnded).status()).toBe(200);
    await expect(page.locator('#compatible-stock-material-end-form')).toHaveCount(0);

    // J1's แฟ้มเอกสาร shows its row เลิกแล้ว and warns; its Decision is as it was. The Cancelled กระดาษ A4 marks its
    // copier row too, and does not warn (SQ1).
    await openFromAll(page, pendingId);
    await expect(page.locator('[data-testid="requested-item-plan-1"] tbody tr td')).toHaveText(['แฟ้มเอกสาร (คลัง) (เลิกแล้ว)', '2 รีม', '-', '2 รีม']);
    await expect(page.locator('[data-testid="requested-item-decision-1"]')).toContainText('จำนวนที่ให้จ่าย 2 รีม');
    await expect(page.locator('[data-testid="requested-item-plan-warning-1"]')).toHaveText(PLAN_WARNING);
    await expect(page.locator('[data-testid="requested-item-plan-0"] tbody tr').filter({ hasText: 'กระดาษถ่ายเอกสาร A4' }).locator('td').first()).toHaveText(
      'กระดาษถ่ายเอกสาร A4 (เลิกแล้ว)'
    );
    await expect(page.locator('[data-testid="requested-item-plan-warning-0"]')).toHaveCount(0);
    // Its revise form lists the ended row; with no current Compatible Stock Material left, only ไม่ให้จ่าย is offered (SQ2).
    await page.locator('[data-testid="requested-item-revise-1"]').click();
    await expect(page.locator('#requested-item-decide-form h3')).toHaveText('แก้ผลการพิจารณา แฟ้มเอกสาร');
    const endedRows = page.locator('[data-testid="requested-item-decide-ended"]');
    await expect(endedRows.locator('p')).toHaveText('วัสดุที่เลิกแล้ว ใช้ในผลการพิจารณาใหม่ไม่ได้');
    await expect(endedRows.locator('li')).toHaveText(['แฟ้มเอกสาร (คลัง) 2 รีม (เลิกแล้ว)']);
    await expect(page.locator('#requested-item-decide-allowed')).toHaveCount(0);
    await expect(page.locator('#requested-item-decide-denied')).toBeChecked();
    await expect(page.locator('[data-testid="requested-item-decide-no-compatible"]')).toBeVisible();
    await page.locator('#requested-item-decide-cancel').click();
    await expect(page.locator('#requested-item-decide-form')).toHaveCount(0);

    // The new กระดาษ A4 warns of its copier row; its revise opens with กระดาษ A4 (คลัง) alone to fill, sends it alone, and
    // the warning goes, the ended row staying in the earlier Decision.
    await openFromAll(page, splitId);
    const splitPlan = page.locator('[data-testid="requested-item-plan-0"] tbody tr');
    await expect(splitPlan.filter({ hasText: 'กระดาษถ่ายเอกสาร A4' }).locator('td')).toHaveText(['กระดาษถ่ายเอกสาร A4 (เลิกแล้ว)', '1 รีม', '1 รีม = 500 แผ่น', '500 แผ่น']);
    await expect(splitPlan.filter({ hasText: 'กระดาษ A4 (คลัง)' }).locator('td')).toHaveText(['กระดาษ A4 (คลัง)', '1 รีม', '-', '1 รีม']);
    await expect(page.locator('[data-testid="requested-item-plan-warning-0"]')).toHaveText(PLAN_WARNING);
    await page.locator('[data-testid="requested-item-revise-0"]').click();
    await expect(page.locator('#requested-item-decide-form h3')).toHaveText('แก้ผลการพิจารณา กระดาษ A4');
    await expect(endedRows.locator('li')).toHaveText(['กระดาษถ่ายเอกสาร A4 1 รีม (เลิกแล้ว)']);
    await expect(page.locator('#requested-item-decide-allowed')).toBeChecked();
    await expect(page.getByLabel('กระดาษ A4 (คลัง)', { exact: true })).toHaveValue('1');
    await expect(page.getByLabel('กระดาษถ่ายเอกสาร A4', { exact: true })).toHaveCount(0);
    await expect(page.locator('[data-testid="requested-item-decide-sum"]')).toHaveText('จำนวนที่ให้จ่าย 1 รีม (ให้จ่ายบางส่วน)');
    await page.locator('#requested-item-decide-reason').fill('เลิกใช้กระดาษถ่ายเอกสาร');
    const posted = page.waitForRequest((req: any) => req.method() === 'POST' && req.url().endsWith('/decision-revision'));
    const revised = page.waitForResponse((res: any) => res.request().method() === 'POST' && res.url().endsWith('/decision-revision'));
    await page.locator('#requested-item-decide-submit').click();
    expect((await posted).postDataJSON().planned_allocations).toEqual([{ stock_material_id: paperStockId, quantity: '1' }]);
    expect((await revised).status()).toBe(200);
    await expect(page.locator('#requested-item-decide-form')).toHaveCount(0);
    await expect(page.locator('[data-testid="requested-item-plan-0"] tbody tr td')).toHaveText(['กระดาษ A4 (คลัง)', '1 รีม', '-', '1 รีม']);
    await expect(page.locator('[data-testid="requested-item-plan-warning-0"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="requested-item-earlier-plan-0-0"]')).toContainText('กระดาษถ่ายเอกสาร A4 (เลิกแล้ว)');

    // T4.1's กระดาษ A4, planned from the Inactive spare, shows it หยุดใช้ and warns; its revise form keeps the row to fill.
    await openFromAll(page, reviseRequestId);
    await expect(page.locator('[data-testid="requested-item-plan-1"] tbody tr td')).toHaveText(['กระดาษ A4 (สำรอง) (หยุดใช้)', '1 รีม', '-', '1 รีม']);
    await expect(page.locator('[data-testid="requested-item-plan-warning-1"]')).toHaveText(PLAN_WARNING);
    await expect(page.locator('[data-testid="requested-item-plan-warning-0"]')).toHaveCount(0);
    await page.locator('[data-testid="requested-item-revise-1"]').click();
    await expect(page.getByLabel('กระดาษ A4 (สำรอง) (หยุดใช้)', { exact: true })).toHaveValue('1');
    await expect(endedRows).toHaveCount(0);
    await page.locator('#requested-item-decide-cancel').click();

    // The Requester reads neither the marks nor the warning (P6, SQ1).
    await switchActor(page, context, requesterUserId);
    for (const id of [pendingId, reviseRequestId]) {
      const sessionChecked = page.waitForResponse((res: any) => res.url().includes('/auth/session-check'));
      await page.goto(`${targetBaseUrl}/material-requests/${id}`);
      await sessionChecked;
      await expect(page.locator('[data-testid="requested-item-state-1"]')).toBeVisible();
      // A Cancelled Requested Item reads "ยกเลิกแล้ว", so the marks are looked for with their brackets.
      await expect(page.locator('#material-request-items')).not.toContainText('(เลิกแล้ว)');
      await expect(page.locator('#material-request-items')).not.toContainText('(หยุดใช้)');
      await expect(page.locator('[data-testid^="requested-item-plan-warning-"]')).toHaveCount(0);
    }
  });
});
