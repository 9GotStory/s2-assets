import { test, expect, type Page } from '@playwright/test';
import { actorSwitch } from './support/actors.ts';
import { holdRead } from './support/held-read.ts';
import { startJourneyStack, type JourneyStack } from './support/journey-stack.ts';
import { materialRecords } from './support/material-records.ts';
import { bangkokToday, expectThaiAlone, retry, thai } from './support/refusal-journey.ts';
import { signOutAfterRead } from './support/sign-out.ts';
import { CatalogListService } from '../../../api/src/services/catalog-list.service.ts';
import { StockMaterialService } from '../../../api/src/services/stock-material.service.ts';

// Feature 014 (#392 Q29), Material Stocktake. The journeys share one catalog and run in order: J1 opens the Stocktake Round
// that every later journey uses, so the Round is still open when this file's last journey of a ticket ends.
test.describe.serial('Material Stocktake: Real SPA -> Composed API -> PostgreSQL (Seam B)', () => {
  let stack: JourneyStack | undefined;
  let targetBaseUrl: string;
  let sessionService: JourneyStack['sessionService'];

  let officerUserId: string;
  let staffUserId: string;
  let custodianUserId: string;

  // หมวดวัสดุ: paper and stationery hold Stock Materials, kitchen holds one that the first Round leaves out, and lamps, หยุดใช้, none.
  let categories: { paper: string; stationery: string; kitchen: string; lamps: string };
  // The Stock Materials the journeys name, by id.
  let materials: { paper: string; glue: string; staples: string; bags: string; cups: string };

  // Today's Fiscal Year, from 1 October, in the Buddhist era.
  const [thisYear, thisMonth] = bangkokToday().split('-').map(Number);
  const fiscalYear = String(thisYear + 543 + (thisMonth >= 10 ? 1 : 0));

  test.beforeAll(async () => {
    test.setTimeout(120_000);
    stack = await startJourneyStack();
    const { pool: db } = stack;
    ({ sessionService, baseUrl: targetBaseUrl } = stack);
    officerUserId = await stack.createUser('officer_stocktake', 'SUPPLY_OFFICER');
    staffUserId = await stack.createUser('staff_stocktake', 'VERIFICATION_STAFF');
    custodianUserId = await stack.createUser('custodian_stocktake', 'ASSET_CUSTODIAN');

    const lists = new CatalogListService({ db });
    const catalog = new StockMaterialService({ db });
    const add = async (kind: 'unit' | 'brand' | 'material-category', name: string) => (await lists.add(officerUserId, kind, { name }, retry())).id;
    const [pieceId, brandId] = [await add('unit', 'ชิ้น'), await add('brand', 'ดับเบิ้ลเอ')];
    categories = {
      paper: await add('material-category', 'กระดาษ'),
      stationery: await add('material-category', 'เครื่องเขียน'),
      kitchen: await add('material-category', 'ของใช้ในครัว'),
      lamps: await add('material-category', 'หลอดไฟ'),
    };
    await lists.inactivate(officerUserId, 'material-category', categories.lamps, { expected_version: 1 }, retry());
    const { holding } = materialRecords({ pool: db, officerUserId, requesterUserId: officerUserId, reamId: pieceId, packId: pieceId });
    const create = async (name: string, categoryId: string | null, extra: { brand_id?: string; model?: string; specification?: string } = {}) =>
      (await catalog.create(officerUserId, { name, material_category_id: categoryId, base_unit: { unit_id: pieceId }, ...extra }, retry())).stock_material_id;

    // 24 with no Stock Movement, so that a Round fills more than one page.
    for (let number = 1; number <= 24; number++) {
      await create(`ดินสอ ${String(number).padStart(2, '0')}`, categories.stationery);
    }
    materials = {
      paper: await create('กระดาษถ่ายเอกสาร', categories.paper, { brand_id: brandId, model: 'เอสี่', specification: 'แปดสิบแกรม' }),
      glue: await create('กาวแท่ง', categories.stationery),
      staples: await create('ลวดเย็บ', categories.stationery),
      bags: await create('ถุงดำ', null),
      cups: await create('แก้วน้ำ', categories.kitchen),
    };
    await holding(materials.paper, '12');
    await holding(materials.glue, '3');
    // Both หยุดใช้: the glue still holds stock, the staples hold none.
    for (const id of [materials.glue, materials.staples]) {
      await catalog.inactivate(officerUserId, id, { expected_version: 1 }, retry());
    }
  });

  test.afterAll(() => stack?.close());

  const { loginAs, switchActor } = actorSwitch(() => sessionService, () => targetBaseUrl);

  // #392 Q19: the pages are used on a phone.
  test.use({ viewport: { width: 390, height: 844 } });

  // The page fits the viewport's width: nothing scrolls sideways.
  const expectNoSidewaysScroll = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  const twoFrames = (page: Page) => page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

  const itemRows = (page: Page) => page.locator('[data-testid^="stocktake-item-"]');
  const itemNames = (page: Page) => itemRows(page).getByRole('link');

  test('Journey F014-T1.1: a Supply Officer reads in Thai why a Stocktake Round is not opened, puts it right, and opens one over chosen Material Categories, ไม่มีหมวด among them', async ({ page, context }) => {
    await loginAs(context, officerUserId);
    await page.goto(`${targetBaseUrl}/dashboard`);
    await page.locator('#nav-stocktake-round-list').click();
    await expect(page.getByRole('heading', { level: 1, name: 'รอบตรวจนับวัสดุ' })).toBeVisible();
    await expect(page.locator('#stocktake-round-list-empty')).toHaveText('ยังไม่มีรอบตรวจนับวัสดุ');
    await expect(page.locator('#stocktake-round-list-count')).toHaveCount(0);

    await page.locator('#stocktake-open-action').click();
    const name = page.locator('#stocktake-open-name');
    const year = page.locator('#stocktake-open-fiscal_year');
    const submit = page.locator('#stocktake-open-submit');
    await expect(year).toHaveValue(fiscalYear);
    await expect(page.locator('#stocktake-open-scope-note')).toContainText('ไม่เลือกหมวดวัสดุใดเลย หมายถึงวัสดุทุกหมวด');
    await expectNoSidewaysScroll(page);

    // What the form itself refuses.
    await submit.click();
    await expect(page.locator('[data-testid="stocktake-open-form-error"]')).toHaveText('กรุณากรอกชื่อรอบ');
    await name.fill('ตรวจนับ\u0007ปลายปี');
    await year.fill('69');
    await submit.click();
    await expect(page.locator('[data-testid="stocktake-open-form-error"]')).toHaveText('กรุณากรอกปีงบประมาณเป็นปี พ.ศ. 4 หลัก');

    // What the server refuses: a control character, then a scope with nothing in it.
    await year.fill('2568');
    await submit.click();
    await expect(page.locator('[data-testid="stocktake-open-problems"] li')).toHaveText(['ชื่อรอบมีอักขระที่ใช้ไม่ได้']);
    await expectThaiAlone(page.locator('[data-testid="stocktake-open-refused"]'));
    await name.fill('ตรวจนับปลายปี');
    await page.locator(`#stocktake-open-category-${categories.lamps}`).check();
    await submit.click();
    await expect(page.locator('[data-testid="stocktake-open-refused"]')).toHaveText('เปิดรอบตรวจนับไม่ได้ เพราะไม่มีวัสดุให้ตรวจนับในขอบเขตที่เลือก');

    await page.locator(`#stocktake-open-category-${categories.lamps}`).uncheck();
    await page.locator(`#stocktake-open-category-${categories.paper}`).check();
    await page.locator('#stocktake-open-category-none').check();
    await submit.click();

    // The Supply Officer lands on the Round's page.
    await expect(page.locator('#stocktake-round-name')).toHaveText('ตรวจนับปลายปี');
    await expect(page).toHaveURL(/\/stocktake-rounds\/[0-9a-f-]{36}$/);
    await expect(page.locator('#stocktake-round-fiscal-year')).toHaveText('2568');
    await expect(page.locator('#stocktake-round-scope')).toHaveText('หมวดวัสดุ: กระดาษ, ไม่มีหมวด');
    await expect(page.locator('#stocktake-round-notes')).toHaveText('ไม่ระบุ');
    await expect(itemNames(page)).toHaveText(['กระดาษถ่ายเอกสาร', 'ถุงดำ']);
    await expect(page.locator('#stocktake-item-category-filter option')).toHaveText(['ทั้งหมด', 'กระดาษ', 'ไม่มีหมวด']);

    // No page voids a Round until T4 (#396), so this journey takes its own away with SQL before the next opens one.
    for (const table of ['stocktake_round_events', 'stocktake_items', 'stocktake_round_categories', 'stocktake_rounds']) {
      await stack!.pool.query(`DELETE FROM ${table}`);
    }
  });

  test('Journey J1.1: a Supply Officer opens a Stocktake Round over the whole catalog, finds its Items by page, Material Category and search, and may open no second one; Verification Staff read it and are offered no opening', async ({
    page,
    context,
  }) => {
    await loginAs(context, officerUserId);
    await page.goto(`${targetBaseUrl}/stocktake-rounds`);
    await page.locator('#stocktake-open-action').click();
    await page.locator('#stocktake-open-name').fill('ตรวจนับวัสดุประจำปี');
    await page.locator('#stocktake-open-notes').fill('กรรมการสามคน\nเริ่มที่ห้องเก็บของ');
    await page.locator('#stocktake-open-submit').click();

    await expect(page.locator('#stocktake-round-name')).toHaveText('ตรวจนับวัสดุประจำปี');
    const roundUrl = page.url();
    const roundId = new URL(roundUrl).pathname.split('/').at(-1)!;
    await expect(page.locator('#stocktake-round-fiscal-year')).toHaveText(fiscalYear);
    await expect(page.locator('#stocktake-round-start-date')).toHaveText(thai(bangkokToday()));
    await expect(page.locator('#stocktake-round-state')).toHaveText('เปิดอยู่');
    await expect(page.locator('#stocktake-round-scope')).toHaveText('วัสดุทุกหมวด');
    await expect(page.locator('#stocktake-round-notes')).toHaveText('กรรมการสามคน\nเริ่มที่ห้องเก็บของ');
    // 24 pencils, the paper, the glue, the cups and the bags; not the staples, หยุดใช้ and holding nothing.
    await expect(page.locator('#stocktake-round-item-count')).toHaveText('28');
    await expect(page.locator('[data-testid="stocktake-round-history"] li')).toHaveText([/^เปิดรอบ โดย officer_stocktake เมื่อ /]);

    // By Material Category then name, a page at a time, ไม่มีหมวด last.
    await expect(itemRows(page)).toHaveCount(25);
    await expect(page.locator('#stocktake-item-count')).toHaveText('รายการที่ 1–25 จาก 28');
    expect((await itemNames(page).allInnerTexts()).slice(0, 4)).toEqual(['กระดาษถ่ายเอกสาร', 'แก้วน้ำ', 'กาวแท่ง', 'ดินสอ 01']);
    const paper = page.locator(`[data-testid="stocktake-item-${materials.paper}"]`);
    await expect(paper).toContainText('ยี่ห้อ ดับเบิ้ลเอ · รุ่น เอสี่ · คุณลักษณะ แปดสิบแกรม');
    await expect(paper).toContainText('หมวดวัสดุ: กระดาษ');
    await expect(paper).toContainText('ยอดตามระบบเมื่อเปิดรอบ: 12 ชิ้น');
    await expect(paper).toContainText('ยังไม่ได้นับ');
    await expect(paper).not.toContainText('หยุดใช้');
    await expect(paper).not.toContainText('ยังไม่มีรายการเคลื่อนไหว');
    await expect(page.locator(`[data-testid="stocktake-item-${materials.glue}"]`)).toContainText('หยุดใช้');
    await expect(page.locator(`[data-testid="stocktake-item-${materials.cups}"]`)).toContainText('ยอดตามระบบเมื่อเปิดรอบ: 0 ชิ้น (ยังไม่มีรายการเคลื่อนไหว)');
    await expectNoSidewaysScroll(page);

    await page.locator('#stocktake-item-next').click();
    await expect(page).toHaveURL(/\?offset=25$/);
    await expect(itemNames(page)).toHaveText(['ดินสอ 23', 'ดินสอ 24', 'ถุงดำ']);
    await expect(page.locator('#stocktake-item-next')).toBeDisabled();
    await page.locator('#stocktake-item-previous').click();
    await expect(page).toHaveURL(roundUrl);
    await expect(itemRows(page)).toHaveCount(25);

    // The Material Category filter and the search work together and stay after a reload.
    await page.locator('#stocktake-item-category-filter').selectOption({ label: 'ไม่มีหมวด' });
    await expect(page).toHaveURL(/\?material_category_id=none$/);
    await expect(itemNames(page)).toHaveText(['ถุงดำ']);
    await page.locator('#stocktake-item-search').fill('ดับเบิ้ลเอ');
    await page.locator('#stocktake-item-search-submit').click();
    await expect(page).toHaveURL(/\?search=[^&]+&material_category_id=none$/);
    await expect(page.locator('#stocktake-item-empty')).toHaveText('ไม่พบรายการตรวจนับที่ค้นหา');
    await expect(page.locator('#stocktake-item-count')).toHaveCount(0);
    await page.locator('#stocktake-item-category-filter').selectOption({ label: 'กระดาษ' });
    await expect(page).toHaveURL(new RegExp(`material_category_id=${categories.paper}$`));
    await expect(itemNames(page)).toHaveText(['กระดาษถ่ายเอกสาร']);
    await page.reload();
    await expect(itemNames(page)).toHaveText(['กระดาษถ่ายเอกสาร']);
    await expect(page.locator('#stocktake-item-search')).toHaveValue('ดับเบิ้ลเอ');

    // The list shows the Round, and a second opening is refused, linking the open one.
    await page.locator('#back-stocktake-round-list-link').click();
    await expect(page).toHaveURL(/\/stocktake-rounds$/);
    const row = page.locator(`[data-testid="stocktake-round-row-${roundId}"]`);
    await expect(row).toContainText(`ปีงบประมาณ ${fiscalYear} · วันที่เริ่มตรวจนับ ${thai(bangkokToday())} · รายการตรวจนับ 28`);
    await expect(page.locator(`[data-testid="stocktake-round-state-${roundId}"]`)).toHaveText('เปิดอยู่');
    await expectNoSidewaysScroll(page);
    await page.locator('#stocktake-open-action').click();
    await page.locator('#stocktake-open-name').fill('รอบที่สอง');
    await page.locator('#stocktake-open-submit').click();
    const refused = page.locator('[data-testid="stocktake-open-refused"]');
    await expect(refused).toHaveText(`เปิดรอบตรวจนับไม่ได้ เพราะมีรอบที่เปิดอยู่แล้ว: ตรวจนับวัสดุประจำปี (ปีงบประมาณ ${fiscalYear}) เริ่ม ${thai(bangkokToday())}`);
    await expectThaiAlone(refused);
    await refused.getByRole('link').click();
    await expect(page).toHaveURL(roundUrl);

    // Verification Staff reach the Round from the Dashboard and are offered no opening.
    await switchActor(page, context, staffUserId);
    await page.goto(`${targetBaseUrl}/dashboard`);
    await page.locator('#nav-stocktake-round-list').click();
    await expect(row).toBeVisible();
    // The action also waits for the session's CSRF token, so its absence is read once every request the list led to is
    // answered and the page has drawn the answers.
    await twoFrames(page);
    await Promise.all((await page.requests()).map((request) => request.response()));
    await twoFrames(page);
    await expect(page.locator('#stocktake-open-action')).toHaveCount(0);
    await row.getByRole('link').click();
    await expect(itemRows(page)).toHaveCount(25);
  });

  test('Journey F014-T1.2: the list, the opening form and the Round\'s page say when they are loading and when a read fails, offer it again, and close when the grant or the session is gone', async ({ page, context }) => {
    test.setTimeout(90_000);
    const db = stack!.pool;
    // The Round Journey J1.1 left open.
    const roundId = (await db.query(`SELECT id FROM stocktake_rounds WHERE state = 'OPEN'`)).rows[0].id;
    // Until T7 (#399): no page closes a Round, so the 25 that fill the list's first page with it are planted with SQL
    // (#393 SQ2), and taken away once the list has been read.
    await db.query(
      // eslint-disable-next-line no-restricted-syntax -- closed Rounds for the list alone, until T7 closes them (#393 SQ2)
      `INSERT INTO stocktake_rounds (name, fiscal_year, start_date, state, opened_by, recorded_at)
       SELECT 'รอบเก่า ' || n, 2560, '2017-01-01', 'CLOSED', $1, '2017-01-01T00:00:00Z'::timestamptz + n * interval '1 day' FROM generate_series(1, 25) n`,
      [officerUserId]
    );
    const readAgain = () => page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
    await loginAs(context, officerUserId);

    // The list, a page at a time.
    const listUrl = /\/stocktake-rounds\?limit=/;
    const listed = page.locator('[data-testid^="stocktake-round-row-"]');
    const listCount = page.locator('#stocktake-round-list-count');
    const listError = page.locator('#stocktake-round-list-error');
    const listLoading = page.getByText('กำลังโหลดรอบตรวจนับวัสดุ...');
    const firstRead = await holdRead(page, listUrl);
    await page.goto(`${targetBaseUrl}/stocktake-rounds`);
    await expect(listLoading).toBeVisible();
    await firstRead.release();
    await expect(listCount).toHaveText('รายการที่ 1–25 จาก 26');
    await expect(listLoading).toHaveCount(0);
    await expect(listError).toHaveCount(0);
    await expect(page.locator('#stocktake-round-list-previous')).toBeDisabled();
    const nextRead = await holdRead(page, listUrl);
    await page.locator('#stocktake-round-list-next').click();
    await expect(page).toHaveURL(/\/stocktake-rounds\?offset=25$/);
    await expect(listLoading).toBeVisible();
    await expect(listed).toHaveCount(25);
    await nextRead.release();
    await expect(listCount).toHaveText('รายการที่ 26–26 จาก 26');
    await expect(listed).toContainText(['รอบเก่า 1']);
    await expect(page.locator('#stocktake-round-list-next')).toBeDisabled();
    await page.locator('#stocktake-round-list-previous').click();
    await expect(page).toHaveURL(/\/stocktake-rounds$/);
    // An offset typed into the URL that is no page starts at the first.
    for (const offset of ['abc', '-25']) {
      await page.goto(`${targetBaseUrl}/stocktake-rounds?offset=${offset}`);
      await expect(listCount).toHaveText('รายการที่ 1–25 จาก 26');
    }

    // A read again that fails hides what the list showed, says so and offers it again.
    const againList = await holdRead(page, listUrl);
    await readAgain();
    await againList.fail(500);
    await expect(listError).toHaveText('เกิดข้อผิดพลาดในการโหลดรอบตรวจนับวัสดุ ลองใหม่');
    await expect(page.locator('#stocktake-round-list-region')).toHaveCount(0);
    await expect(page.locator('#stocktake-open-action')).toHaveCount(0);
    await db.query(`DELETE FROM stocktake_rounds WHERE state = 'CLOSED'`);
    await page.locator('#stocktake-round-list-retry').click();
    await expect(listCount).toHaveText('รายการที่ 1–1 จาก 1');

    // The form with no Material Category to choose from offers that read again, and names one that is หยุดใช้.
    const categoryRead = await holdRead(page, /\/material-categories$/);
    await page.locator('#stocktake-open-action').click();
    const categoriesRetry = page.locator('#stocktake-open-categories-retry');
    await categoryRead.fail(500);
    await expect(page.getByRole('alert')).toHaveText('ไม่สามารถโหลดหมวดวัสดุได้ ลองใหม่');
    await categoriesRetry.click();
    const boxOf = (id: string) => page.locator('label', { has: page.locator(`#stocktake-open-category-${id}`) });
    await expect(boxOf(categories.lamps)).toHaveText('หลอดไฟ (หยุดใช้)');
    await expect(boxOf(categories.paper)).toHaveText('กระดาษ');
    await expect(categoriesRetry).toHaveCount(0);

    // The Supply Officer loses the role while the form is open: nothing is opened, and the list offers no opening.
    await page.locator('#stocktake-open-name').fill('รอบที่ไม่มีสิทธิ์เปิด');
    await db.query(`UPDATE user_roles SET role_id = 'READ_ONLY' WHERE user_id = $1`, [officerUserId]);
    await page.locator('#stocktake-open-submit').click();
    await expect(page.locator('#stocktake-open-name')).toHaveCount(0);
    await expect(page.locator('#stocktake-open-action')).toHaveCount(0);
    await expect(listed).toHaveCount(1);
    await db.query(`UPDATE user_roles SET role_id = 'SUPPLY_OFFICER' WHERE user_id = $1`, [officerUserId]);

    // The Round's page says it is loading, and a read again that fails hides it.
    const roundUrl = new RegExp(`/stocktake-rounds/${roundId}$`);
    const roundName = page.locator('#stocktake-round-name');
    const roundError = page.locator('#stocktake-round-error');
    const roundLoading = page.getByText('กำลังโหลดรอบตรวจนับวัสดุ...');
    const pageRead = await holdRead(page, roundUrl);
    await page.goto(`${targetBaseUrl}/stocktake-rounds/${roundId}`);
    await expect(roundLoading).toBeVisible();
    await pageRead.release();
    await expect(roundName).toHaveText('ตรวจนับวัสดุประจำปี');
    await expect(roundLoading).toHaveCount(0);
    await expect(roundError).toHaveCount(0);
    const againRound = await holdRead(page, roundUrl);
    await readAgain();
    await againRound.fail(500);
    await expect(roundError).toHaveText('เกิดข้อผิดพลาดในการโหลดรอบตรวจนับวัสดุ ลองใหม่');
    await expect(roundName).toHaveCount(0);
    await page.locator('#stocktake-round-retry').click();
    await expect(roundName).toBeVisible();

    // So do its Items: the last page stays until the next arrives, and goes when that read fails.
    const itemsUrl = new RegExp(`/stocktake-rounds/${roundId}/items\\?`);
    const itemError = page.locator('#stocktake-item-error');
    const itemLoading = page.getByText('กำลังโหลดรายการตรวจนับ...');
    await expect(itemRows(page)).toHaveCount(25);
    await expect(itemLoading).toHaveCount(0);
    await expect(itemError).toHaveCount(0);
    await expect(page.locator('#stocktake-item-empty')).toHaveCount(0);
    const nextItems = await holdRead(page, itemsUrl);
    await page.locator('#stocktake-item-next').click();
    await expect(page).toHaveURL(/\?offset=25$/);
    await expect(itemLoading).toBeVisible();
    await expect(itemRows(page)).toHaveCount(25);
    await nextItems.fail(500);
    await expect(itemError).toHaveText('เกิดข้อผิดพลาดในการโหลดรายการตรวจนับ ลองใหม่');
    await expect(page.locator('#stocktake-item-list, #stocktake-item-count')).toHaveCount(0);
    await page.locator('#stocktake-item-retry').click();
    await expect(itemRows(page)).toHaveCount(3);
    const againItems = await holdRead(page, itemsUrl);
    await readAgain();
    await againItems.fail(500);
    await expect(itemError).toBeVisible();
    await expect(page.locator('#stocktake-item-list, #stocktake-item-count')).toHaveCount(0);
    await page.goto(`${targetBaseUrl}/stocktake-rounds/${roundId}?offset=-25`);
    await expect(page.locator('#stocktake-item-count')).toHaveText('รายการที่ 1–25 จาก 28');

    // No such Round, and an id that is none, are not offered again.
    for (const id of [crypto.randomUUID(), 'not-an-id']) {
      await page.goto(`${targetBaseUrl}/stocktake-rounds/${id}`);
      await expect(roundError).toHaveText('ไม่พบรอบตรวจนับวัสดุ');
    }

    // The Asset Custodian holds no material:view: both pages refuse, with nothing to try again.
    await switchActor(page, context, custodianUserId);
    await page.goto(`${targetBaseUrl}/stocktake-rounds`);
    await expect(listError).toHaveText('คุณไม่มีสิทธิ์เข้าถึงรอบตรวจนับวัสดุ (403 Forbidden)');
    await page.goto(`${targetBaseUrl}/stocktake-rounds/${roundId}`);
    await expect(roundError).toHaveText('คุณไม่มีสิทธิ์เข้าถึงรอบตรวจนับวัสดุ (403 Forbidden)');

    // The session goes: a save, a read of the Items alone, and each page's own read ask for a sign-in.
    await switchActor(page, context, officerUserId);
    await page.goto(`${targetBaseUrl}/stocktake-rounds`);
    await page.locator('#stocktake-open-action').click();
    await page.locator('#stocktake-open-name').fill('รอบที่หมดเซสชัน');
    await signOutAfterRead(boxOf(categories.paper));
    await page.locator('#stocktake-open-submit').click();
    await expect(page).toHaveURL(/\/login$/);
    await switchActor(page, context, officerUserId);
    await page.goto(`${targetBaseUrl}/stocktake-rounds/${roundId}`);
    await signOutAfterRead(page.locator('#stocktake-item-count'));
    await page.locator('#stocktake-item-next').click();
    await expect(page).toHaveURL(/\/login$/);
    for (const path of ['/stocktake-rounds', `/stocktake-rounds/${roundId}`]) {
      await page.goto(`${targetBaseUrl}${path}`);
      await expect(page).toHaveURL(/\/login$/);
    }
    expect((await db.query('SELECT name FROM stocktake_rounds')).rows).toEqual([{ name: 'ตรวจนับวัสดุประจำปี' }]);
  });
});
