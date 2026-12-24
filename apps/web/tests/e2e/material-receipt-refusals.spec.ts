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
import { MaterialReceiptService } from '../../../api/src/services/material-receipt.service.ts';
import { OpeningBalanceService } from '../../../api/src/services/opening-balance.service.ts';
import { StockMaterialService } from '../../../api/src/services/stock-material.service.ts';
import { repositoryProxyConfig } from '../../vite.config.ts';

const { Pool } = pg;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const webRoot = path.resolve(__dirname, '../..');
const migrationFolder = path.resolve(__dirname, '../../../../packages/db/src/migrations');

// #365 T2 (#368, start decision 8031607808, SQ3): the reasons a Material Receipt (รายการรับวัสดุ) is refused, in Thai: a
// Draft's save (#368.1), its confirm (#368.2) and a Receipt Correction and void (#368.3). Each journey makes its own data.
test.describe.serial('Material Receipt refusals in Thai: Real SPA -> Composed API -> PostgreSQL (Seam B)', () => {
  let container: StartedPostgreSqlContainer;
  let pool: pg.Pool;
  let fastifyApp: FastifyInstance;
  let viteServer: ViteDevServer;
  let targetBaseUrl: string;
  let sessionService: SessionService;

  let officerUserId: string;
  let otherOfficerUserId: string;
  let reamId: string;
  let boxId: string;

  const retry = () => ({ retryToken: crypto.randomUUID() });
  const bangkokToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok' }).format(new Date());
  const daysAgo = (days: number) => new Date(Date.parse(`${bangkokToday()}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
  const thai = (date: string) => new Intl.DateTimeFormat('th-TH', { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(`${date}T00:00:00Z`));

  // A Stock Material named `name`, counted in รีม, in whole numbers alone when `wholeNumberOnly`, and in กล่อง of 5 รีม:
  // its id.
  const stockMaterial = async (name: string, wholeNumberOnly = false) => {
    const { stock_material_id: id } = await new StockMaterialService({ db: pool }).create(
      officerUserId,
      {
        name,
        base_unit: { unit_id: reamId, whole_number_only: wholeNumberOnly },
        alternate_units: [{ unit_id: boxId, conversion_factor: '5', whole_number_only: false }],
      },
      retry()
    );
    return id;
  };

  // The Opening Balance of `asOfDate` holding 5 รีม of `material`, confirmed: its id and number.
  const confirmedBalance = async (material: string, asOfDate: string) => {
    const balances = new OpeningBalanceService({ db: pool });
    const { opening_balance_id: id } = await balances.create(
      officerUserId,
      { as_of_date: asOfDate, source: 'สมุดคุมวัสดุ', lines: [{ stock_material_id: material, unit_id: reamId, quantity: '5' }] },
      retry()
    );
    const { opening_balance_number: number } = await balances.confirm(officerUserId, id, { expected_version: 1 }, retry());
    return { id, number };
  };

  // An active Source Party and Source Type named `party` and `type`: their ids, and what makes both Inactive.
  const sources = async (party: string, type: string) => {
    const lists = new CatalogListService({ db: pool });
    const { id: partyId } = await lists.add(officerUserId, 'source-party', { name: party }, retry());
    const { id: typeId } = await lists.add(officerUserId, 'source-type', { name: type }, retry());
    const inactivate = async () => {
      await lists.inactivate(officerUserId, 'source-party', partyId, { expected_version: 1 }, retry());
      await lists.inactivate(officerUserId, 'source-type', typeId, { expected_version: 1 }, retry());
    };
    return { partyId, typeId, inactivate };
  };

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
      cookieSecret: 'test-secret-at-least-32-chars-long-receipt-refusals-e2e',
      logger: false,
    });
    const fastifyAddr = await fastifyApp.listen({ port: 0, host: '127.0.0.1' });
    const match = fastifyAddr.match(/:(\d+)$/);
    const fastifyPort = match ? parseInt(match[1], 10) : 3000;

    const passwordHash = await UserService.hashPassword('Password123!');
    const supplyOfficer = async (username: string) => {
      const res = await pool.query('INSERT INTO users (username, password_hash, is_active) VALUES ($1, $2, true) RETURNING id', [username, passwordHash]);
      await pool.query('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)', [res.rows[0].id, 'SUPPLY_OFFICER']);
      return res.rows[0].id as string;
    };
    officerUserId = await supplyOfficer('officer_receipt_refusal');
    otherOfficerUserId = await supplyOfficer('officer_receipt_other');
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

  // Finds the Stock Material `name` with the form's search and chooses it, as the line `index`.
  const choose = async (page: Page, id: string, name: string, index: number) => {
    await page.locator('#material-receipt-stock-material-search').fill(name);
    await page.locator('#material-receipt-stock-material-search-submit').click();
    await page.locator(`[data-testid="material-receipt-choose-${id}"]`).click();
    await expect(page.locator(`[data-testid="material-receipt-line-${index}"]`)).toContainText(name);
  };

  test('Journey #368.1: a Supply Officer saving a Draft reads each reason it is refused in Thai with the field’s name, a line by its Stock Material and its Unit when that repeats, puts it right and saves; a Draft another officer removed is said to be gone, on the form and on its page', async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    const paper = 'กระดาษร่าง (คลัง)';
    const pencils = 'ดินสอร่าง (คลัง)';
    const paperId = await stockMaterial(paper);
    const pencilsId = await stockMaterial(pencils);
    const submit = page.locator('#material-receipt-draft-submit');
    const refused = page.locator('[data-testid="material-receipt-draft-refused"]');
    const problems = page.locator('[data-testid="material-receipt-draft-problems"] li');
    const refusedFor = async (text: string) => {
      await submit.click();
      await expect(problems).toHaveText([text]);
      await expectThaiAlone(refused);
    };

    await loginAs(context, officerUserId);
    await page.goto(`${targetBaseUrl}/material-receipts/new`);
    await choose(page, paperId, paper, 0);
    const quantity = page.locator('#material-receipt-line-0-quantity');
    const unitPrice = page.locator('#material-receipt-line-0-unit-price');

    // A Draft form numbers no line, so a line's reason names its Stock Material.
    for (const [typed, reason] of [
      ['0', 'จำนวนต้องมากกว่า 0'],
      ['สิบ', 'จำนวนต้องเป็นตัวเลข และไม่ใส่จุลภาค (,)'],
      ['1.23456', 'จำนวนมีทศนิยมได้ไม่เกิน 4 ตำแหน่ง'],
      ['100000000000000', 'จำนวนมากเกินไป'],
    ]) {
      await quantity.fill(typed);
      await refusedFor(`${paper}: ${reason}`);
    }
    await expect(refused).toContainText('ยังบันทึกร่างไม่ได้ กรุณาแก้ตามรายการนี้');
    await quantity.fill('5');
    for (const [typed, reason] of [
      ['-0.5', 'ราคาต่อหน่วยต้องไม่น้อยกว่า 0'],
      ['สิบบาท', 'ราคาต่อหน่วยต้องเป็นตัวเลข และไม่ใส่จุลภาค (,)'],
      ['1,500.00', 'ราคาต่อหน่วยต้องเป็นตัวเลข และไม่ใส่จุลภาค (,)'],
      ['1.23456', 'ราคาต่อหน่วยมีทศนิยมได้ไม่เกิน 4 ตำแหน่ง'],
      ['100000000000000', 'ราคาต่อหน่วยมากเกินไป'],
    ]) {
      await unitPrice.fill(typed);
      await refusedFor(`${paper}: ${reason}`);
    }
    await unitPrice.fill('0');

    // A text pasted with a control character, in each text field.
    for (const [field, reason] of [
      ['#material-receipt-reference', 'เอกสารอ้างอิงมีอักขระที่ใช้ไม่ได้'],
      ['#material-receipt-note', 'หมายเหตุมีอักขระที่ใช้ไม่ได้'],
      ['#material-receipt-line-0-note', `${paper}: หมายเหตุมีอักขระที่ใช้ไม่ได้`],
    ]) {
      await page.locator(field).fill('ใบส่งของ\u0007เล่ม 1');
      await refusedFor(reason);
      await page.locator(field).fill('ใบส่งของ เล่ม 1');
    }

    // The same Stock Material again, in กล่อง: each of its two lines is named with its Unit, another Stock Material's is
    // not, and one with no Unit chosen has none to name.
    await choose(page, pencilsId, pencils, 1);
    await choose(page, paperId, paper, 2);
    const secondUnit = page.locator('#material-receipt-line-2-unit');
    const secondQuantity = page.locator('#material-receipt-line-2-quantity');
    await expect(secondUnit.locator('option:checked')).toHaveText('กล่อง');
    await secondQuantity.fill('0');
    await refusedFor(`${paper} (กล่อง): จำนวนต้องมากกว่า 0`);
    await secondUnit.selectOption('');
    await refusedFor(`${paper}: จำนวนต้องมากกว่า 0`);
    await secondQuantity.fill('2');
    await quantity.fill('0');
    await refusedFor(`${paper} (รีม): จำนวนต้องมากกว่า 0`);
    await quantity.fill('5');
    await page.locator('#material-receipt-line-1-quantity').fill('0');
    await refusedFor(`${pencils}: จำนวนต้องมากกว่า 0`);
    await page.locator('#material-receipt-line-1-quantity').fill('3');
    await secondUnit.selectOption({ label: 'รีม' });
    await refusedFor(`${paper} (รีม): มีวัสดุและหน่วยนับนี้มากกว่า 1 รายการ`);

    // Put right, it saves.
    await secondUnit.selectOption({ label: 'กล่อง' });
    await submit.click();
    await expect(page.getByRole('heading', { level: 1, name: 'รายการรับวัสดุ ร่าง' })).toBeVisible();

    // Another officer removes the Draft while its edit form and its confirm are open.
    const draftUrl = page.url();
    const draftId = draftUrl.split('/').pop()!;
    const editing = await context.newPage();
    await editing.goto(`${draftUrl}/edit`);
    await expect(editing.locator('#material-receipt-line-0-quantity')).toHaveValue('5');
    await page.locator('#material-receipt-confirm-action').click();
    await new MaterialReceiptService({ db: pool }).remove(otherOfficerUserId, draftId, { expected_version: 1 }, retry());
    const gone = 'ไม่พบรายการรับวัสดุนี้แล้ว อาจมีผู้ลบร่างไปแล้ว';
    await page.locator('#material-receipt-confirm-submit').click();
    await expect(page.locator('[data-testid="material-receipt-confirm-refused"]')).toHaveText(gone);
    await editing.locator('#material-receipt-draft-submit').click();
    await expect(editing.locator('[data-testid="material-receipt-draft-refused"]')).toHaveText(gone);
    await editing.close();
  });

  test('Journey #368.2: a Supply Officer confirming a Draft reads every reason it is refused in Thai, a line’s by its number, a แหล่งที่มา and a วิธีได้มา no longer used by name, opens the Opening Balance the วันที่รับ must come after, and confirms once it does', async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    const receipts = new MaterialReceiptService({ db: pool });
    const refused = page.locator('[data-testid="material-receipt-confirm-refused"]');
    const problems = page.locator('[data-testid="material-receipt-confirm-problems"] li');
    const draft = async (input: Parameters<MaterialReceiptService['create']>[1]) => (await receipts.create(officerUserId, input, retry())).material_receipt_id;
    const confirm = async (id: string) => {
      await page.goto(`${targetBaseUrl}/material-receipts/${id}`);
      await page.locator('#material-receipt-confirm-action').click();
      await page.locator('#material-receipt-confirm-submit').click();
    };

    // Every line wrong in its own way, with a แหล่งที่มา and a วิธีได้มา made Inactive since the Draft was saved.
    const folders = await stockMaterial('แฟ้มนับเต็ม (คลัง)', true);
    const glue = await stockMaterial('กาว (คลัง)');
    const { partyId, typeId, inactivate } = await sources('ร้านเลิกขาย', 'วิธีเลิกใช้');
    const wrong = await draft({
      source_party_id: partyId,
      source_type_id: typeId,
      lines: [
        { stock_material_id: glue, unit_id: reamId, quantity: '1' },
        { stock_material_id: glue, quantity: '1' },
        { stock_material_id: glue, unit_id: boxId },
        { stock_material_id: folders, unit_id: reamId, quantity: '1.5' },
        { stock_material_id: folders, unit_id: boxId, quantity: '0.5' },
      ],
    });
    await inactivate();
    await loginAs(context, officerUserId);
    await confirm(wrong);
    await expect(problems).toHaveText([
      'ยังไม่ได้ระบุวันที่รับ',
      'แหล่งที่มา "ร้านเลิกขาย" หยุดใช้แล้ว',
      'วิธีได้มา "วิธีเลิกใช้" หยุดใช้แล้ว',
      'รายการที่ 2: ยังไม่ได้ระบุหน่วยนับ',
      'รายการที่ 3: ยังไม่ได้ระบุจำนวน',
      'รายการที่ 4: จำนวนต้องเป็นจำนวนเต็มในหน่วยนับนี้',
      'รายการที่ 5: จำนวนเมื่อแปลงเป็นหน่วยนับหลักต้องเป็นจำนวนเต็ม',
    ]);
    await expect(refused).toContainText('ยังยืนยันไม่ได้ กรุณาแก้ไขร่างตามรายการนี้');
    await expectThaiAlone(refused);

    // Nothing in it but a วันที่รับ to come.
    await confirm(await draft({ received_date: daysAgo(-1), lines: [] }));
    await expect(problems).toHaveText([`วันที่รับต้องไม่หลังวันนี้ (${thai(bangkokToday())})`, 'ต้องมีอย่างน้อย 1 รายการ']);
    await expectThaiAlone(refused);

    // A วันที่รับ on the day of an Opening Balance, whose link opens it; the day after is confirmed.
    const counted = 'ซองนับแล้ว (คลัง)';
    const countedId = await stockMaterial(counted);
    const asOfDate = daysAgo(10);
    const balance = await confirmedBalance(countedId, asOfDate);
    const early = await draft({
      received_date: asOfDate,
      lines: [
        { stock_material_id: glue, unit_id: reamId, quantity: '1' },
        { stock_material_id: countedId, unit_id: reamId, quantity: '2' },
      ],
    });
    await confirm(early);
    await expect(problems).toHaveText([`รายการที่ 2: วันที่รับต้องหลัง ${thai(asOfDate)} เพราะ ${counted} มียอดตั้งต้น ณ วันนั้น (เลขที่ยอดตั้งต้น ${balance.number})`]);
    await expectThaiAlone(refused);
    await refused.getByRole('link').click();
    await expect(page).toHaveURL(`${targetBaseUrl}/opening-balances/${balance.id}`);
    await expect(page.getByRole('heading', { level: 1 })).toContainText(`เลขที่ยอดตั้งต้น ${balance.number}`);
    await page.goto(`${targetBaseUrl}/material-receipts/${early}/edit`);
    await page.locator('#material-receipt-received-date').fill(daysAgo(9));
    await page.locator('#material-receipt-draft-submit').click();
    await expect(page.locator('[data-testid="material-receipt-received-date"]')).toHaveText(thai(daysAgo(9)));
    await confirm(early);
    await expect(page.locator('[data-testid="material-receipt-state"]')).toHaveText('รับแล้ว');
  });

  test('Journey #368.3: a Supply Officer correcting a Material Receipt with a voided line reads each reason in Thai by the number the page shows, is told to void the whole one instead of every line and does so', async ({ page, context }) => {
    test.setTimeout(120_000);
    const [paper, tape, counted] = ['กระดาษแก้ (คลัง)', 'เทปแก้ (คลัง)', 'ซองแก้ (คลัง)'];
    const [paperId, tapeId, countedId] = [await stockMaterial(paper), await stockMaterial(tape), await stockMaterial(counted)];
    const asOfDate = daysAgo(20);
    const balance = await confirmedBalance(countedId, asOfDate);
    const { inactivate } = await sources('ร้านปิดกิจการ', 'วิธีที่ยกเลิก');
    const receipts = new MaterialReceiptService({ db: pool });
    const receivedDate = daysAgo(5);
    const line = (material: string, unit: string) => ({ stock_material_id: material, unit_id: unit, quantity: '5' });
    const lines = [line(paperId, reamId), line(paperId, boxId), line(tapeId, reamId), line(countedId, reamId)];
    const { material_receipt_id: receiptId } = await receipts.create(officerUserId, { received_date: receivedDate, lines }, retry());
    const { receipt_number: number } = await receipts.confirm(officerUserId, receiptId, { expected_version: 1 }, retry());
    const recorded = (await pool.query('SELECT id FROM material_receipt_lines WHERE material_receipt_id = $1 ORDER BY position', [receiptId])).rows.map(({ id }) => id as string);
    // Line 1 is voided before the correction, so the form sends lines 2 to 4 as its first three.
    await receipts.correct(
      officerUserId,
      receiptId,
      {
        expected_version: 2,
        received_date: receivedDate,
        lines: [1, 2, 3].map((at) => ({ line_id: recorded[at], ...lines[at] })),
        voided_line_ids: [recorded[0]],
        reason: 'รับซ้ำ',
      },
      retry()
    );

    const submit = page.locator('#material-receipt-correction-submit');
    const refused = page.locator('[data-testid="material-receipt-correction-refused"]');
    const problems = page.locator('[data-testid="material-receipt-correction-problems"] li');
    const date = page.locator('#material-receipt-received-date');
    const reason = page.locator('#material-receipt-correction-reason');
    const refusedFor = async (...texts: string[]) => {
      await submit.click();
      await expect(problems).toHaveText(texts);
      await expectThaiAlone(refused);
    };
    await loginAs(context, officerUserId);
    await page.goto(`${targetBaseUrl}/material-receipts/${receiptId}`);
    await page.locator('#material-receipt-correct-action').click();
    await expect(page.locator('[data-testid="material-receipt-line-2"]')).toContainText(`4. ${counted}`);

    await reason.fill('นับใหม่');
    await refusedFor('ยังไม่มีการแก้ไขใดให้บันทึก');
    await expect(refused).toContainText('ยังบันทึกการแก้ไขไม่ได้ กรุณาแก้ตามรายการนี้');
    await reason.fill('นับ\u0007ใหม่');
    await refusedFor('เหตุผลที่แก้ไขมีอักขระที่ใช้ไม่ได้');
    await reason.fill('นับใหม่');

    // The วันที่รับ left empty, then after today, then on the day of line 4's Opening Balance.
    await date.fill('');
    await refusedFor('วันที่รับยังไม่ได้ระบุหรือไม่ใช่วันที่ที่ถูกต้อง');
    await date.fill(daysAgo(-1));
    await refusedFor(`วันที่รับต้องไม่หลังวันนี้ (${thai(bangkokToday())})`);
    await date.fill(asOfDate);
    await refusedFor(`รายการที่ 4: วันที่รับต้องหลัง ${thai(asOfDate)} เพราะ ${counted} มียอดตั้งต้น ณ วันนั้น (เลขที่ยอดตั้งต้น ${balance.number})`);
    await expect(refused.getByRole('link')).toHaveAttribute('href', `/opening-balances/${balance.id}`);
    await date.fill(receivedDate);

    // What was typed on line 2, and on a line added, which takes the number after every line.
    await page.locator('#material-receipt-line-0-unit-price').fill('-1');
    await refusedFor('รายการที่ 2: ราคาต่อหน่วยต้องไม่น้อยกว่า 0');
    await page.locator('#material-receipt-line-0-unit-price').fill('');
    await choose(page, tapeId, tape, 3);
    await page.locator('#material-receipt-line-3-quantity').fill('0');
    await refusedFor('รายการที่ 5: จำนวนต้องมากกว่า 0');
    await page.locator('#material-receipt-line-3-remove').click();

    // Line 2 takes the วัสดุ and หน่วยนับ of line 1, voided before; line 4 those of line 3, which this correction voids,
    // then keeps.
    await page.locator('#material-receipt-line-0-unit').selectOption({ label: 'รีม' });
    await page.locator('#material-receipt-line-1-void').click();
    await page.locator('#material-receipt-line-2-change-material').click();
    await choose(page, tapeId, tape, 2);
    await page.locator('#material-receipt-line-2-unit').selectOption({ label: 'รีม' });
    await refusedFor('รายการที่ 2: ใช้วัสดุและหน่วยนับเดียวกับรายการที่ 1 ที่ยกเลิก', 'รายการที่ 4: ใช้วัสดุและหน่วยนับเดียวกับรายการที่ 3 ที่ยกเลิก');
    await page.locator('#material-receipt-line-1-void').click();
    await refusedFor('รายการที่ 4: ใช้วัสดุและหน่วยนับเดียวกับรายการที่ 3');
    await page.locator('#material-receipt-line-0-unit').selectOption({ label: 'กล่อง' });
    await page.locator('#material-receipt-line-2-unit').selectOption({ label: 'กล่อง' });

    // A แหล่งที่มา and a วิธีได้มา the form still offers, made Inactive since it was opened.
    await inactivate();
    await page.locator('#material-receipt-source-party').selectOption({ label: 'ร้านปิดกิจการ' });
    await page.locator('#material-receipt-source-type').selectOption({ label: 'วิธีที่ยกเลิก' });
    await refusedFor('แหล่งที่มา "ร้านปิดกิจการ" หยุดใช้แล้ว', 'วิธีได้มา "วิธีที่ยกเลิก" หยุดใช้แล้ว');

    // Every line left voided: the refusal says to void the whole Material Receipt on its page, and the officer does.
    for (const index of [0, 1, 2]) {
      await page.locator(`#material-receipt-line-${index}-void`).click();
    }
    await refusedFor('ต้องเหลืออย่างน้อย 1 รายการที่ไม่ยกเลิก หากต้องการยกเลิกทั้งหมด ให้กด "ยกเลิกรายการ" ในหน้ารายการรับวัสดุนี้แทน');
    await page.locator('#material-receipt-correction-cancel').click();
    await expect(page.getByRole('heading', { level: 1 })).toContainText(`เลขที่รับ ${number}`);
    await page.locator('#material-receipt-void-action').click();
    const voidReason = page.locator('#material-receipt-void-reason');
    await voidReason.fill('รับซ้ำ\u0007ทั้งใบ');
    await page.locator('#material-receipt-void-submit').click();
    await expect(page.locator('[data-testid="material-receipt-void-problems"] li')).toHaveText(['เหตุผลที่ยกเลิกมีอักขระที่ใช้ไม่ได้']);
    await expect(page.locator('[data-testid="material-receipt-void-refused"]')).toContainText('ยังยกเลิกรายการไม่ได้ กรุณาแก้ตามรายการนี้');
    await expectThaiAlone(page.locator('[data-testid="material-receipt-void-refused"]'));
    await voidReason.fill('รับซ้ำทั้งใบ');
    await page.locator('#material-receipt-void-submit').click();
    await expect(page.locator('[data-testid="material-receipt-state"]')).toHaveText('ยกเลิกแล้ว');
  });
});
