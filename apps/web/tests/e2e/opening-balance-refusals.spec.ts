import { test, expect, type Locator, type Page } from '@playwright/test';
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
import { MaterialIssueService } from '../../../api/src/services/material-issue.service.ts';
import { MaterialReceiptService } from '../../../api/src/services/material-receipt.service.ts';
import { MaterialRequestDecisionService } from '../../../api/src/services/material-request-decision.service.ts';
import { MaterialRequestService } from '../../../api/src/services/material-request.service.ts';
import { MaterialReturnService } from '../../../api/src/services/material-return.service.ts';
import { OpeningBalanceService } from '../../../api/src/services/opening-balance.service.ts';
import { ReplacementService } from '../../../api/src/services/replacement.service.ts';
import { RequestableMaterialService } from '../../../api/src/services/requestable-material.service.ts';
import { StockAdjustmentService } from '../../../api/src/services/stock-adjustment.service.ts';
import { StockMaterialService } from '../../../api/src/services/stock-material.service.ts';
import { repositoryProxyConfig } from '../../vite.config.ts';

const { Pool } = pg;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const webRoot = path.resolve(__dirname, '../..');
const migrationFolder = path.resolve(__dirname, '../../../../packages/db/src/migrations');

// #365 T1 (#367, start decision 8018123373, SQ1): the reasons an Opening Balance (ยอดตั้งต้น) is refused, in Thai: a
// Draft's save (#367.1), its confirm (#367.2) and a correction and void (#367.3). Each journey makes its own data.
test.describe.serial('Opening Balance refusals in Thai: Real SPA -> Composed API -> PostgreSQL (Seam B)', () => {
  let container: StartedPostgreSqlContainer;
  let pool: pg.Pool;
  let fastifyApp: FastifyInstance;
  let viteServer: ViteDevServer;
  let targetBaseUrl: string;
  let sessionService: SessionService;

  let officerUserId: string;
  let requesterUserId: string;
  let reamId: string;
  let boxId: string;

  const retry = () => ({ retryToken: crypto.randomUUID() });
  const bangkokToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok' }).format(new Date());
  const daysAgo = (days: number) => new Date(Date.parse(`${bangkokToday()}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
  const thai = (date: string) => new Intl.DateTimeFormat('th-TH', { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(`${date}T00:00:00Z`));

  // A Stock Material named `name`, counted in รีม with fractions unless `wholeNumberOnly`, and in กล่อง of `boxFactor`
  // รีม when one is given: its id.
  const stockMaterial = async (name: string, { wholeNumberOnly = false, boxFactor }: { wholeNumberOnly?: boolean; boxFactor?: string } = {}) => {
    const { stock_material_id: id } = await new StockMaterialService({ db: pool }).create(
      officerUserId,
      {
        name,
        base_unit: { unit_id: reamId, whole_number_only: wholeNumberOnly },
        ...(boxFactor !== undefined && { alternate_units: [{ unit_id: boxId, conversion_factor: boxFactor, whole_number_only: false }] }),
      },
      retry()
    );
    return id;
  };

  // The Opening Balance of `asOfDate` holding `quantity` รีม of each of `materials`, confirmed: its id and number.
  const confirmedBalance = async (materials: string[], quantity: string, asOfDate: string) => {
    const balances = new OpeningBalanceService({ db: pool });
    const { opening_balance_id: id } = await balances.create(
      officerUserId,
      { as_of_date: asOfDate, source: 'สมุดคุมวัสดุ', lines: materials.map((material) => ({ stock_material_id: material, unit_id: reamId, quantity })) },
      retry()
    );
    const { opening_balance_number: number } = await balances.confirm(officerUserId, id, { expected_version: 1 }, retry());
    return { id, number };
  };

  // A Material Receipt of 5 รีม of `material` on `receivedDate`, confirmed: its id and number.
  const received = async (material: string, receivedDate: string) => {
    const receipts = new MaterialReceiptService({ db: pool });
    const { material_receipt_id: id } = await receipts.create(
      officerUserId,
      { received_date: receivedDate, lines: [{ stock_material_id: material, unit_id: reamId, quantity: '5' }] },
      retry()
    );
    const { receipt_number: number } = await receipts.confirm(officerUserId, id, { expected_version: 1 }, retry());
    return { id, number };
  };

  // A Stock Adjustment that finds 5 รีม more of `material` today.
  const foundMore = (material: string) =>
    new StockAdjustmentService({ db: pool }).record(
      officerUserId,
      { adjustment_date: bangkokToday(), reason: 'นับของจริงได้มากกว่าบัญชี', lines: [{ stock_material_id: material, direction: 'INCREASE', quantity: '5', unit_id: reamId }] },
      retry()
    );

  // No refusal on these pages holds an English word or a field's name from the API; the data here is all in Thai.
  const expectThaiAlone = async (refusal: Locator) => expect(await refusal.innerText()).not.toMatch(/[A-Za-z[\]_]/);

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
      cookieSecret: 'test-secret-at-least-32-chars-long-balance-refusals-e2e',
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
    officerUserId = await createUser('officer_refusal', 'SUPPLY_OFFICER');
    requesterUserId = await createUser('requester_refusal', 'REQUESTER');
    reamId = (await new CatalogListService({ db: pool }).add(officerUserId, 'unit', { name: 'รีม' }, retry())).id;
    boxId = (await new CatalogListService({ db: pool }).add(officerUserId, 'unit', { name: 'กล่อง' }, retry())).id;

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

  const { loginAs } = actorSwitch(() => sessionService, () => targetBaseUrl);

  // Finds `name` with the form's search.
  const search = async (page: Page, name: string) => {
    await page.locator('#opening-balance-stock-material-search').fill(name);
    await page.locator('#opening-balance-stock-material-search-submit').click();
  };

  test('Journey #367.1: a Supply Officer saving a Draft reads each reason it is refused in Thai with the field’s name, puts it right and saves; a Draft another officer removed is said to be gone, on the form and on its page', async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    const name = 'กระดาษร่าง (คลัง)';
    const materialId = await stockMaterial(name);
    const submit = page.locator('#opening-balance-draft-submit');
    const refused = page.locator('[data-testid="opening-balance-draft-refused"]');
    const problems = page.locator('[data-testid="opening-balance-draft-problems"] li');
    const quantity = page.locator('#opening-balance-line-0-quantity');
    const source = page.locator('#opening-balance-source');

    await loginAs(context, officerUserId);
    await page.goto(`${targetBaseUrl}/opening-balances/new`);
    await search(page, name);

    // Two clicks before the Stock Material's Units arrive add it twice.
    const unitsRead = new RegExp(`/stock-materials/${materialId}$`);
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route(unitsRead, async (route) => {
      await held;
      await route.continue();
    });
    const choose = page.locator(`[data-testid="opening-balance-choose-${materialId}"]`);
    await choose.click();
    await choose.click();
    release();
    await expect(page.locator('[data-testid="opening-balance-line-1"]')).toBeVisible();
    await page.unroute(unitsRead);
    await submit.click();
    await expect(problems).toHaveText([`${name}: มีวัสดุนี้มากกว่า 1 รายการ`]);
    await expect(refused).toContainText('ยังบันทึกร่างไม่ได้ กรุณาแก้ตามรายการนี้');
    await expectThaiAlone(refused);
    await page.locator('#opening-balance-line-1-remove').click();

    // A Draft form numbers no line, so a line's reason names its Stock Material.
    for (const [typed, reason] of [
      ['0', 'จำนวนต้องมากกว่า 0'],
      ['สิบ', 'จำนวนต้องเป็นตัวเลข และไม่ใส่จุลภาค (,)'],
      ['1.23456', 'จำนวนมีทศนิยมได้ไม่เกิน 4 ตำแหน่ง'],
      ['100000000000000', 'จำนวนมากเกินไป'],
    ]) {
      await quantity.fill(typed);
      await submit.click();
      await expect(problems).toHaveText([`${name}: ${reason}`]);
      await expectThaiAlone(refused);
    }
    await quantity.fill('5');

    // A text pasted with a control character, in each text field.
    await source.fill('สมุดคุม\u0007วัสดุ');
    await submit.click();
    await expect(problems).toHaveText(['ที่มาของยอดมีอักขระที่ใช้ไม่ได้']);
    await expectThaiAlone(refused);
    await source.fill('สมุดคุมวัสดุ');
    await page.locator('#opening-balance-note').fill('นับ\u0007แล้ว');
    await submit.click();
    await expect(problems).toHaveText(['หมายเหตุมีอักขระที่ใช้ไม่ได้']);
    await page.locator('#opening-balance-note').fill('');
    await page.locator('#opening-balance-line-0-note').fill('ชั้น\u0007บน');
    await submit.click();
    await expect(problems).toHaveText([`${name}: หมายเหตุมีอักขระที่ใช้ไม่ได้`]);
    // Put right, it saves, though its Unit is not chosen yet: a Draft may lack it.
    await page.locator('#opening-balance-line-0-note').fill('ชั้นบน');
    await page.locator('#opening-balance-line-0-unit').selectOption('');
    await submit.click();
    await expect(page.getByRole('heading', { level: 1, name: 'ยอดตั้งต้น ร่าง' })).toBeVisible();

    // Another officer removes the Draft while its edit form and its confirm are open.
    const draftUrl = page.url();
    const draftId = draftUrl.split('/').pop()!;
    const editing = await context.newPage();
    await editing.goto(`${draftUrl}/edit`);
    await expect(editing.locator('#opening-balance-line-0-quantity')).toHaveValue('5');
    await page.locator('#opening-balance-confirm-action').click();
    await new OpeningBalanceService({ db: pool }).remove(officerUserId, draftId, { expected_version: 1 }, retry());
    const gone = 'ไม่พบยอดตั้งต้นนี้แล้ว อาจมีผู้ลบร่างไปแล้ว';
    await page.locator('#opening-balance-confirm-submit').click();
    await expect(page.locator('[data-testid="opening-balance-confirm-refused"]')).toHaveText(gone);
    await editing.locator('#opening-balance-draft-submit').click();
    await expect(editing.locator('[data-testid="opening-balance-draft-refused"]')).toHaveText(gone);
    await editing.close();
  });

  test('Journey #367.2: a Supply Officer confirming a Draft reads every reason it is refused in Thai, a line’s by its number, and opens each of the six kinds of record that hold its Stock Materials', async ({ page, context }) => {
    test.setTimeout(180_000);
    const today = bangkokToday();
    const tomorrow = daysAgo(-1);

    // One Stock Material held by each kind of record.
    const byBalance = await stockMaterial('กระดาษยอด (คลัง)');
    const byReceipt = await stockMaterial('กระดาษรับ (คลัง)');
    const byIssue = await stockMaterial('กระดาษจ่าย (คลัง)');
    const byReturn = await stockMaterial('กระดาษคืน (คลัง)');
    const byReplacement = await stockMaterial('กระดาษทดแทน (คลัง)');
    const byAdjustment = await stockMaterial('กระดาษปรับ (คลัง)');
    const balance = await confirmedBalance([byBalance], '5', daysAgo(10));
    const receipt = await received(byReceipt, daysAgo(5));
    const { material_return_id: returnId, return_number: returnNumber } = await new MaterialReturnService({ db: pool }).recordWithoutRequest(
      officerUserId,
      { source_note: 'คืนจากงานก่อนใช้ระบบ', return_date: today, lines: [{ stock_material_id: byReturn, is_usable: true, quantity: '1', unit_id: reamId }] },
      retry()
    );
    const { stock_adjustment_id: adjustmentId, adjustment_number: adjustmentNumber } = await foundMore(byAdjustment);

    // One Material Issue hands out กระดาษจ่าย and กระดาษชำรุด. กระดาษจ่าย comes back ใช้ต่อได้ and its Opening Balance is
    // voided, so that Material Issue alone holds it; กระดาษชำรุด comes back unusable and is replaced with กระดาษทดแทน, whose
    // stock a Stock Adjustment found: a Replacement is named before a Stock Adjustment.
    const broken = await stockMaterial('กระดาษชำรุด (คลัง)');
    const issuedBalance = await confirmedBalance([byIssue], '1', daysAgo(10));
    await received(broken, daysAgo(5));
    await foundMore(byReplacement);
    const requestables = new RequestableMaterialService({ db: pool });
    const { requestable_material_id: paper } = await requestables.create(officerUserId, { name: 'กระดาษเบิก', request_unit_id: reamId }, retry());
    for (const [index, material] of [byIssue, broken, byReplacement].entries()) {
      await requestables.addCompatibleStockMaterial(officerUserId, paper, { stock_material_id: material, expected_version: index + 1 }, retry());
    }
    const { material_request_id: requestId } = await new MaterialRequestService({ db: pool }).create(
      requesterUserId,
      { requested_items: [{ requestable_material_id: paper, requested_quantity: '2' }] },
      retry()
    );
    const item = (await pool.query('SELECT id FROM requested_items WHERE material_request_id = $1', [requestId])).rows[0].id as string;
    const handedOut = [byIssue, broken].map((material) => ({ stock_material_id: material, quantity: '1' }));
    await new MaterialRequestDecisionService({ db: pool }).decide(
      officerUserId,
      requestId,
      item,
      { expected_version: 1, outcome: 'ALLOWED', planned_allocations: handedOut },
      { mayCancelAs: null, mayDecide: true, mayViewPlan: true, mayIssue: true },
      retry()
    );
    const { material_issue_id: issueId, issue_number: issueNumber } = await new MaterialIssueService({ db: pool }).record(
      officerUserId,
      requestId,
      { expected_version: 2, issue_date: today, lines: handedOut.map((line) => ({ requested_item_id: item, ...line })) },
      retry()
    );
    const [usableLine, brokenLine] = (await pool.query('SELECT id FROM material_issue_lines WHERE material_issue_id = $1 ORDER BY position', [issueId])).rows.map(({ id }) => id as string);
    const { material_return_id: brokenReturnId } = await new MaterialReturnService({ db: pool }).record(
      officerUserId,
      requestId,
      {
        expected_version: 3,
        return_date: today,
        lines: [
          { material_issue_line_id: usableLine, is_usable: true, quantity: '1', unit_id: reamId },
          { material_issue_line_id: brokenLine, is_usable: false, quantity: '1', unit_id: reamId },
        ],
      },
      retry()
    );
    const brokenReturnLine = (await pool.query('SELECT id FROM material_return_lines WHERE material_return_id = $1 AND NOT is_usable', [brokenReturnId])).rows[0].id as string;
    const { replacement_id: replacementId, replacement_number: replacementNumber } = await new ReplacementService({ db: pool }).record(
      officerUserId,
      brokenReturnId,
      {
        expected_version: 4,
        replacement_date: today,
        reason: 'ชำรุดจากการใช้งาน',
        lines: [{ material_return_line_id: brokenReturnLine, stock_material_id: byReplacement, quantity: '1', unit_id: reamId }],
      },
      retry()
    );
    const balances = new OpeningBalanceService({ db: pool });
    await balances.void(officerUserId, issuedBalance.id, { expected_version: 2, reason: 'บันทึกผิด' }, retry());

    // Lines with something missing or a quantity their Units do not take: the Draft keeps them, the confirm refuses them.
    const plain = await stockMaterial('กระดาษเปล่า (คลัง)');
    const unitless = await stockMaterial('กระดาษไร้หน่วย (คลัง)');
    const stopped = await stockMaterial('กระดาษเลิกใช้หน่วย (คลัง)', { boxFactor: '5' });
    const whole = await stockMaterial('กระดาษเต็มรีม (คลัง)', { wholeNumberOnly: true });
    const half = await stockMaterial('กระดาษครึ่งรีม (คลัง)', { wholeNumberOnly: true, boxFactor: '5' });
    const fine = await stockMaterial('กระดาษเศษ (คลัง)', { boxFactor: '0.001' });
    const huge = await stockMaterial('กระดาษมาก (คลัง)', { boxFactor: '100000' });
    const { opening_balance_id: draftId } = await balances.create(
      officerUserId,
      {
        as_of_date: tomorrow,
        lines: [
          ...[byBalance, byReceipt, byIssue, byReturn, byReplacement, byAdjustment].map((material) => ({ stock_material_id: material, unit_id: reamId, quantity: '1' })),
          { stock_material_id: plain, unit_id: reamId, quantity: null },
          { stock_material_id: unitless, unit_id: null, quantity: '1' },
          { stock_material_id: stopped, unit_id: boxId, quantity: '1' },
          { stock_material_id: whole, unit_id: reamId, quantity: '1.5' },
          { stock_material_id: half, unit_id: boxId, quantity: '0.5' },
          { stock_material_id: fine, unit_id: boxId, quantity: '0.01' },
          { stock_material_id: huge, unit_id: boxId, quantity: '10000000000' },
        ],
      },
      retry()
    );
    await new StockMaterialService({ db: pool }).replaceUnits(
      officerUserId,
      stopped,
      {
        expected_version: 1,
        base_unit: { unit_id: reamId, whole_number_only: false },
        alternate_units: [{ unit_id: boxId, conversion_factor: '5', whole_number_only: false, is_active: false }],
      },
      retry()
    );

    await loginAs(context, officerUserId);
    const refused = page.locator('[data-testid="opening-balance-confirm-refused"]');
    const problems = page.locator('[data-testid="opening-balance-confirm-problems"] li');
    const confirm = async (id: string) => {
      await page.goto(`${targetBaseUrl}/opening-balances/${id}`);
      await page.locator('#opening-balance-confirm-action').click();
      await page.locator('#opening-balance-confirm-submit').click();
    };
    await confirm(draftId);
    await expect(problems).toHaveText([
      `ยอด ณ วันที่ต้องไม่หลังวันนี้ (${thai(today)})`,
      'ยังไม่ได้ระบุที่มาของยอด',
      `รายการที่ 1: กระดาษยอด (คลัง) มีรายการที่มีผลอยู่แล้วจากยอดตั้งต้น (เลขที่ยอดตั้งต้น ${balance.number})`,
      `รายการที่ 2: กระดาษรับ (คลัง) มีรายการที่มีผลอยู่แล้วจากรายการรับวัสดุ (เลขที่รับ ${receipt.number})`,
      `รายการที่ 3: กระดาษจ่าย (คลัง) มีรายการที่มีผลอยู่แล้วจากการจ่ายวัสดุ (เลขที่จ่าย ${issueNumber})`,
      `รายการที่ 4: กระดาษคืน (คลัง) มีรายการที่มีผลอยู่แล้วจากรับคืนวัสดุ (เลขที่รับคืน ${returnNumber})`,
      `รายการที่ 5: กระดาษทดแทน (คลัง) มีรายการที่มีผลอยู่แล้วจากจ่ายทดแทน (เลขที่จ่ายทดแทน ${replacementNumber})`,
      `รายการที่ 6: กระดาษปรับ (คลัง) มีรายการที่มีผลอยู่แล้วจากปรับยอดวัสดุ (เลขที่ปรับยอด ${adjustmentNumber})`,
      'รายการที่ 7: ยังไม่ได้ระบุจำนวน',
      'รายการที่ 8: ยังไม่ได้ระบุหน่วยนับ',
      'รายการที่ 9: หน่วยนับที่เลือกหยุดใช้กับวัสดุนี้แล้ว',
      'รายการที่ 10: จำนวนต้องเป็นจำนวนเต็มในหน่วยนับนี้',
      'รายการที่ 11: จำนวนเมื่อแปลงเป็นหน่วยนับหลักต้องเป็นจำนวนเต็ม',
      'รายการที่ 12: จำนวนเมื่อแปลงเป็นหน่วยนับหลักมีทศนิยมได้ไม่เกิน 4 ตำแหน่ง',
      'รายการที่ 13: จำนวนเมื่อแปลงเป็นหน่วยนับหลักมากเกินไป',
    ]);
    await expectThaiAlone(refused);

    // Each holder's link opens its record.
    const holders = [
      [`/opening-balances/${balance.id}`, `เลขที่ยอดตั้งต้น ${balance.number}`],
      [`/material-receipts/${receipt.id}`, `เลขที่รับ ${receipt.number}`],
      [`/material-issues/${issueId}`, `เลขที่จ่าย ${issueNumber}`],
      [`/material-returns/${returnId}`, `เลขที่รับคืน ${returnNumber}`],
      [`/replacements/${replacementId}`, `เลขที่จ่ายทดแทน ${replacementNumber}`],
      [`/stock-adjustments/${adjustmentId}`, `เลขที่ปรับยอด ${adjustmentNumber}`],
    ];
    await expect(refused.getByRole('link')).toHaveCount(holders.length);
    for (const [index, [recordPath, number]] of holders.entries()) {
      if (index > 0) {
        await confirm(draftId);
      }
      await refused.getByRole('link').nth(index).click();
      await expect(page).toHaveURL(`${targetBaseUrl}${recordPath}`);
      await expect(page.getByRole('heading', { level: 1 })).toContainText(number);
    }

    // A Draft with nothing in it names its header and its lines.
    const { opening_balance_id: emptyId } = await balances.create(officerUserId, { lines: [] }, retry());
    await confirm(emptyId);
    await expect(problems).toHaveText(['ยังไม่ได้ระบุยอด ณ วันที่', 'ยังไม่ได้ระบุที่มาของยอด', 'ต้องมีอย่างน้อย 1 รายการ']);
    await expectThaiAlone(refused);
  });

  test('Journey #367.3: a Supply Officer correcting an Opening Balance with a voided line reads each reason in Thai by the number the page shows, is told to void the whole one instead of every line and does so; a reason the web app does not know shows as the API words it', async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    const names = ['แฟ้มยกเลิก (คลัง)', 'แฟ้มหนีบ (คลัง)', 'แฟ้มห่วง (คลัง)', 'แฟ้มรับ (คลัง)'];
    const materials: string[] = [];
    for (const name of names) {
      materials.push(await stockMaterial(name));
    }
    const spareName = 'แฟ้มสำรอง (คลัง)';
    const spare = await stockMaterial(spareName);
    const { id: balanceId, number } = await confirmedBalance(materials, '5', daysAgo(20));
    const receiptDate = daysAgo(5);
    const receipt = await received(materials[3], receiptDate);
    const recorded = (await pool.query('SELECT id FROM opening_balance_lines WHERE opening_balance_id = $1 ORDER BY position', [balanceId])).rows.map(({ id }) => id as string);
    // Line 1 is voided before the correction, so the form sends lines 2 to 4 as its first three.
    await new OpeningBalanceService({ db: pool }).correct(
      officerUserId,
      balanceId,
      {
        expected_version: 2,
        as_of_date: daysAgo(20),
        source: 'สมุดคุมวัสดุ',
        lines: [1, 2, 3].map((at) => ({ line_id: recorded[at], stock_material_id: materials[at], unit_id: reamId, quantity: '5' })),
        voided_line_ids: [recorded[0]],
        reason: 'นับซ้ำ',
      },
      retry()
    );

    const submit = page.locator('#opening-balance-correction-submit');
    const refused = page.locator('[data-testid="opening-balance-correction-refused"]');
    const problems = page.locator('[data-testid="opening-balance-correction-problems"] li');
    const asOfDate = page.locator('#opening-balance-as-of-date');
    await loginAs(context, officerUserId);
    await page.goto(`${targetBaseUrl}/opening-balances/${balanceId}`);
    await page.locator('#opening-balance-correct-action').click();
    await expect(page.locator('[data-testid="opening-balance-line-2"]')).toContainText(`4. ${names[3]}`);
    await page.locator('#opening-balance-correction-reason').fill('นับใหม่');

    await submit.click();
    await expect(problems).toHaveText(['ยังไม่มีการแก้ไขใดให้บันทึก']);
    await expect(refused).toContainText('ยังบันทึกการแก้ไขไม่ได้ กรุณาแก้ตามรายการนี้');
    await expectThaiAlone(refused);

    // The As-of Date left empty, then on the day of the Material Receipt that holds line 4, then after today with the
    // source blank.
    await asOfDate.fill('');
    await submit.click();
    await expect(problems).toHaveText(['ยอด ณ วันที่ยังไม่ได้ระบุหรือไม่ใช่วันที่ที่ถูกต้อง']);
    await asOfDate.fill(receiptDate);
    await submit.click();
    const dateReason = `รายการที่ 4: ยอด ณ วันที่ต้องก่อน ${thai(receiptDate)} เพราะ ${names[3]} มีรายการจากรายการรับวัสดุในวันนั้น (เลขที่รับ ${receipt.number})`;
    await expect(problems).toHaveText([dateReason]);
    await expect(refused.getByRole('link')).toHaveAttribute('href', `/material-receipts/${receipt.id}`);
    await expectThaiAlone(refused);
    await asOfDate.fill(daysAgo(-1));
    await page.locator('#opening-balance-source').fill(' ');
    await submit.click();
    await expect(problems).toHaveText(['ยังไม่ได้ระบุที่มาของยอด', `ยอด ณ วันที่ต้องไม่หลังวันนี้ (${thai(bangkokToday())})`, dateReason]);
    await expectThaiAlone(refused);
    await asOfDate.fill(daysAgo(20));
    await page.locator('#opening-balance-source').fill('สมุดคุมวัสดุ');

    // Line 4's quantity is held by its Material Receipt; line 2 gives its Stock Material up to line 3, which the record
    // of line 2 still holds.
    const change = async (index: number, material: string, name: string) => {
      await page.locator(`#opening-balance-line-${index}-change-material`).click();
      await search(page, name);
      await page.locator(`[data-testid="opening-balance-choose-${material}"]`).click();
      await expect(page.locator(`[data-testid="opening-balance-line-${index}"]`)).toContainText(name);
    };
    await change(0, spare, spareName);
    await change(1, materials[1], names[1]);
    await page.locator('#opening-balance-line-2-quantity').fill('6');
    await submit.click();
    await expect(problems).toHaveText([
      'รายการที่ 3: รายการที่ 2 ที่บันทึกไว้ใช้วัสดุนี้อยู่',
      `รายการที่ 4: ${names[3]} มีรายการที่มีผลอยู่แล้วจากรายการรับวัสดุ (เลขที่รับ ${receipt.number})`,
    ]);
    await expectThaiAlone(refused);

    // A reason, or a kind of record, with no Thai text here shows as the API words it, beside others the form words. The
    // others need Units changed since, or what the form stops (one Stock Material on two lines, which only two quick clicks
    // get past it), so this answer is made here.
    const correctUrl = `${targetBaseUrl}/opening-balances/${balanceId}/correct`;
    const unknown = 'lines[0].quantity is refused for a reason added later';
    const unknownHolder = 'lines[0].stock_material_id names a Stock Material held by a kind of record added later';
    await page.route(correctUrl, (route) =>
      route.request().method() === 'POST'
        ? route.fulfill({
            status: 409,
            json: {
              statusCode: 409,
              code: 'NOT_CORRECTABLE',
              message: unknown,
              problems: [
                { field: 'lines[0].quantity', code: 'ADDED_LATER', message: unknown },
                {
                  field: 'lines[0].stock_material_id',
                  code: 'STOCK_MATERIAL_HELD',
                  stock_material: { id: spare, name: spareName },
                  message: unknownHolder,
                  in_effect_added_later: { added_later_id: spare },
                },
                {
                  field: 'as_of_date',
                  code: 'AS_OF_DATE_NOT_BEFORE_RECORD',
                  stock_material: { id: spare, name: spareName },
                  record_date: receiptDate,
                  message: unknownHolder,
                  in_effect_added_later: { added_later_id: spare },
                },
                { field: 'source', code: 'TOO_LONG', max_length: 500, message: 'source must be at most 500 characters' },
                { field: 'lines', code: 'TOO_MANY_LINES', max_lines: 50, message: 'lines must hold at most 50 lines' },
                { field: 'lines[2].stock_material_id', code: 'REPEATED_STOCK_MATERIAL', repeated_line: 0, message: 'lines[2].stock_material_id repeats the Stock Material of lines[0]' },
                { field: 'lines[1].quantity', code: 'UNKNOWN_UNIT', message: 'lines[1].quantity names a Unit its Stock Material does not have' },
                { field: 'lines[2].quantity', code: 'UNKNOWN_CONVERSION_FACTOR', message: 'lines[2].quantity names a Unit without a Conversion Factor' },
              ],
            },
          })
        : route.continue()
    );
    await submit.click();
    await expect(problems).toHaveText([
      unknown,
      unknownHolder,
      unknownHolder,
      'ที่มาของยอดยาวได้ไม่เกิน 500 ตัวอักษร',
      'มีรายการได้ไม่เกิน 50 รายการ',
      'รายการที่ 4: ใช้วัสดุเดียวกับรายการที่ 2',
      'รายการที่ 3: วัสดุนี้ไม่มีหน่วยนับที่เลือก',
      'รายการที่ 4: หน่วยนับที่เลือกยังไม่มีอัตราแปลง',
    ]);
    await page.unroute(correctUrl);

    // Every line left voided: the refusal says to void the whole Opening Balance on its page, and the officer does.
    for (const index of [0, 1, 2]) {
      await page.locator(`#opening-balance-line-${index}-void`).click();
    }
    await submit.click();
    await expect(problems).toHaveText(['ต้องเหลืออย่างน้อย 1 รายการที่ไม่ยกเลิก หากต้องการยกเลิกทั้งหมด ให้กด "ยกเลิกรายการ" ในหน้ายอดตั้งต้นแทน']);
    await expectThaiAlone(refused);
    await page.locator('#opening-balance-correction-cancel').click();
    await expect(page.getByRole('heading', { level: 1 })).toContainText(`เลขที่ยอดตั้งต้น ${number}`);
    await page.locator('#opening-balance-void-action').click();
    const reason = page.locator('#opening-balance-void-reason');
    await reason.fill('นับซ้ำ\u0007ทั้งหมด');
    await page.locator('#opening-balance-void-submit').click();
    await expect(page.locator('[data-testid="opening-balance-void-problems"] li')).toHaveText(['เหตุผลที่ยกเลิกมีอักขระที่ใช้ไม่ได้']);
    await expectThaiAlone(page.locator('[data-testid="opening-balance-void-refused"]'));
    await reason.fill('นับซ้ำทั้งหมด');
    await page.locator('#opening-balance-void-submit').click();
    await expect(page.locator('[data-testid="opening-balance-state"]')).toHaveText('ยกเลิกแล้ว');
  });
});
