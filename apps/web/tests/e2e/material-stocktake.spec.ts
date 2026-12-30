import { test, expect, type Page } from '@playwright/test';
import { actorSwitch } from './support/actors.ts';
import { holdRead } from './support/held-read.ts';
import { startJourneyStack, type JourneyStack } from './support/journey-stack.ts';
import { materialRecords } from './support/material-records.ts';
import { expectNoSidewaysScroll, readAgain, twoFrames } from './support/page-state.ts';
import { countPrints } from './support/print.ts';
import { bangkokToday, expectThaiAlone, retry, thai } from './support/refusal-journey.ts';
import { signOutAfterRead } from './support/sign-out.ts';
import { stocktakeRoundsBeside } from './support/stocktake-rounds.ts';
import { CatalogListService } from '../../../api/src/services/catalog-list.service.ts';
import { StockAdjustmentService } from '../../../api/src/services/stock-adjustment.service.ts';
import { StockMaterialService, type CreateStockMaterialInput } from '../../../api/src/services/stock-material.service.ts';
import { StocktakeCountService } from '../../../api/src/services/stocktake-count.service.ts';
import { StocktakeRoundService } from '../../../api/src/services/stocktake-round.service.ts';

// Feature 014 (#392 Q29), Material Stocktake. The journeys share one catalog and run in order: J1 opens the Stocktake Round
// that every later journey uses, and J3.3, the last, closes it.
test.describe.serial('Material Stocktake: Real SPA -> Composed API -> PostgreSQL (Seam B)', () => {
  let stack: JourneyStack | undefined;
  let targetBaseUrl: string;
  let sessionService: JourneyStack['sessionService'];

  let officerUserId: string;
  let staffUserId: string;
  let custodianUserId: string;
  let readerUserId: string;

  // หมวดวัสดุ: paper and stationery hold Stock Materials, kitchen holds one that the first Round leaves out, and lamps, หยุดใช้, none.
  let categories: { paper: string; stationery: string; kitchen: string; lamps: string };
  let units: { piece: string; dozen: string };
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
    readerUserId = await stack.createUser('reader_stocktake', 'READ_ONLY');

    const lists = new CatalogListService({ db });
    const catalog = new StockMaterialService({ db });
    const add = async (kind: 'unit' | 'brand' | 'material-category', name: string) => (await lists.add(officerUserId, kind, { name }, retry())).id;
    const [pieceId, dozenId, brandId] = [await add('unit', 'ชิ้น'), await add('unit', 'โหล'), await add('brand', 'ดับเบิ้ลเอ')];
    units = { piece: pieceId, dozen: dozenId };
    categories = {
      paper: await add('material-category', 'กระดาษ'),
      stationery: await add('material-category', 'เครื่องเขียน'),
      kitchen: await add('material-category', 'ของใช้ในครัว'),
      lamps: await add('material-category', 'หลอดไฟ'),
    };
    await lists.inactivate(officerUserId, 'material-category', categories.lamps, { expected_version: 1 }, retry());
    const { holding } = materialRecords({ pool: db, officerUserId, requesterUserId: officerUserId, reamId: pieceId, packId: pieceId });
    const create = async (name: string, categoryId: string | null, extra: Partial<CreateStockMaterialInput> = {}) =>
      (await catalog.create(officerUserId, { name, material_category_id: categoryId, base_unit: { unit_id: pieceId }, ...extra }, retry())).stock_material_id;

    // 24 with no Stock Movement, so that a Round fills more than one page, also handled by the โหล of 12.
    for (let number = 1; number <= 24; number++) {
      await create(`ดินสอ ${String(number).padStart(2, '0')}`, categories.stationery, { alternate_units: [{ unit_id: dozenId, conversion_factor: '12' }] });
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
  const { closeBeside, reopenBeside } = stocktakeRoundsBeside(() => ({ pool: stack!.pool, actorId: officerUserId }));

  // #392 Q19: the pages are used on a phone.
  test.use({ viewport: { width: 390, height: 844 } });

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

    // Opened for this journey alone, it is voided with a reason, so that the next may open one; it stays shown.
    await page.locator('#stocktake-round-void-action').click();
    await page.getByLabel('เหตุผลที่ยกเลิกรอบ').fill('เปิดผิดหมวด');
    await page.locator('#stocktake-round-void-submit').click();
    await expect(page.locator('#stocktake-round-state')).toHaveText('ยกเลิกแล้ว');
    await expect(page.locator('[data-testid="stocktake-round-history"] li')).toHaveText([/^เปิดรอบ โดย officer_stocktake เมื่อ /, /^ยกเลิกรอบ โดย officer_stocktake เมื่อ .+เหตุผล: เปิดผิดหมวด$/]);
    await expect(itemNames(page)).toHaveText(['กระดาษถ่ายเอกสาร', 'ถุงดำ']);

    // 24 Rounds of earlier years, closed: with this one and that of Journey J1.1, one more than the list's page holds.
    const rounds = new StocktakeRoundService({ db: stack!.pool });
    for (let number = 1; number <= 24; number++) {
      const { stocktake_round_id: id } = await rounds.open(officerUserId, { name: `รอบเก่า ${number}`, fiscal_year: 2560, material_category_ids: [categories.kitchen] }, retry());
      await closeBeside(id);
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
    await expect(paper).toContainText('ยอดตามระบบเมื่อเข้ารอบ: 12 ชิ้น');
    await expect(paper).toContainText('ยังไม่ได้นับ');
    await expect(paper).not.toContainText('หยุดใช้');
    await expect(paper).not.toContainText('ยังไม่มีรายการเคลื่อนไหว');
    await expect(page.locator(`[data-testid="stocktake-item-${materials.glue}"]`)).toContainText('หยุดใช้');
    await expect(page.locator(`[data-testid="stocktake-item-${materials.cups}"]`)).toContainText('ยอดตามระบบเมื่อเข้ารอบ: 0 ชิ้น (ยังไม่มีรายการเคลื่อนไหว)');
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
    // A search of spaces alone is none.
    await page.locator('#stocktake-item-search').fill('  ');
    await page.locator('#stocktake-item-search-submit').click();
    await expect(page).not.toHaveURL(/search=/);
    await expect(page.locator('#stocktake-item-error')).toHaveCount(0);

    // The list shows the Round, and a second opening is refused, linking the open one.
    await page.locator('#back-stocktake-round-list-link').click();
    await expect(page).toHaveURL(/\/stocktake-rounds$/);
    const row = page.locator(`[data-testid="stocktake-round-row-${roundId}"]`);
    await expect(row).toContainText(`ปีงบประมาณ ${fiscalYear} · วันที่เริ่มตรวจนับ ${thai(bangkokToday())} · รายการตรวจนับ 28 · นับแล้ว 0 · ยังไม่ได้นับ 28 · มีผลต่าง 0`);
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

  // A moment as the pages show it, and as Counted At is entered: to the minute in Asia/Bangkok.
  const thaiMoment = (moment: Date) => new Intl.DateTimeFormat('th-TH', { dateStyle: 'long', timeStyle: 'short', timeZone: 'Asia/Bangkok' }).format(moment);
  const minuteOf = (moment: Date) => new Date(moment.getTime() + 7 * 3_600_000).toISOString().slice(0, 16);
  // The open Round, which Journey J1.1 opened, and its Item of the name `name`.
  const openRoundId = async (): Promise<string> => (await stack!.pool.query(`SELECT id FROM stocktake_rounds WHERE state = 'OPEN'`)).rows[0].id;
  const itemNamed = async (roundId: string, name: string): Promise<{ id: string; joined_at: Date }> =>
    (await stack!.pool.query('SELECT id, joined_at FROM stocktake_items WHERE stocktake_round_id = $1 AND name = $2', [roundId, name])).rows[0];

  test('Journey J1.2: Verification Staff count the Items Not Counted one after another on a phone, one that matches, one of nothing and one at a changed Counted At that is carried on, and the Round shows how far the count has come', async ({
    page,
    context,
  }) => {
    test.setTimeout(60_000);
    const roundId = await openRoundId();
    const itemName = page.locator('#stocktake-item-name');
    const quantity = page.locator('#stocktake-count-quantity');
    const expected = page.locator('#stocktake-count-expected');
    const difference = page.locator('#stocktake-count-difference');
    const submit = page.locator('#stocktake-count-submit');
    const justCounted = page.locator('#stocktake-just-counted');
    const figures = page.locator('#stocktake-round-counted-count, #stocktake-round-not-counted-count, #stocktake-round-difference-count');
    await loginAs(context, staffUserId);
    await page.goto(`${targetBaseUrl}/stocktake-rounds/${roundId}`);
    await expect(figures).toHaveText(['0', '28', '0']);
    const resultFilter = page.locator('#stocktake-item-result-filter');
    await expect(resultFilter.locator('option')).toHaveText(['ทั้งหมด', 'ยังไม่ได้นับ', 'นับแล้ว', 'มีผลต่าง', 'ตรง', 'ขาด', 'เกิน']);
    await resultFilter.selectOption({ label: 'ยังไม่ได้นับ' });
    await expect(page).toHaveURL(/\?count_result=not_counted$/);
    await expect(page.locator('#stocktake-item-count')).toHaveText('รายการที่ 1–25 จาก 28');

    // The paper: what it joined with, then the Expected Quantity and the Count Difference as the quantity is typed.
    await itemNames(page).first().click();
    await expect(page).toHaveURL(/\/items\/[0-9a-f-]{36}\?count_result=not_counted$/);
    await expect(itemName).toHaveText('กระดาษถ่ายเอกสาร');
    await expect(page.locator('#stocktake-item-identity')).toHaveText('ยี่ห้อ ดับเบิ้ลเอ · รุ่น เอสี่ · คุณลักษณะ แปดสิบแกรม');
    await expect(page.locator('#stocktake-item-category')).toHaveText('กระดาษ');
    await expect(page.locator('#stocktake-item-snapshot')).toHaveText('12 ชิ้น');
    await expect(page.locator('#stocktake-item-stock-material-link')).toHaveAttribute('href', `/stock-materials/${materials.paper}`);
    await expect(page.locator('#stocktake-item-inactive')).toHaveCount(0);
    await expect(page.locator('#stocktake-not-counted')).toHaveText('ยังไม่ได้นับ');
    await expect(page.locator('#stocktake-count-guidance')).toHaveText('นับเฉพาะของที่ยังจ่ายได้ ของที่ชำรุดหรือหมดอายุไม่ต้องนับรวม ให้เขียนไว้ในหมายเหตุ');
    await expect(quantity).toHaveAttribute('inputmode', 'decimal');
    await expect(page.locator('#stocktake-count-unit option')).toHaveText(['ชิ้น']);
    await expect(page.locator('#stocktake-count-now')).toHaveText('วันเวลาที่นับ: เวลาที่กดบันทึก');
    await expect(expected).toHaveText('12 ชิ้น');
    await expect(difference).toHaveText('–');
    const baseQuantity = page.locator('#stocktake-count-base-quantity');
    await expect(baseQuantity).toHaveText('–');
    for (const [typed, shown] of [['10', 'ขาด 2 ชิ้น'], ['13', 'เกิน 1 ชิ้น'], ['12', 'ตรง']]) {
      await quantity.fill(typed);
      await expect(difference).toHaveText(shown);
      await expect(baseQuantity).toHaveText(`${typed} ชิ้น`);
    }
    await expect(justCounted).toHaveCount(0);
    await expectNoSidewaysScroll(page);
    await submit.click();

    // The next one, told of the one just kept: the cups, none of which are left.
    await expect(itemName).toHaveText('แก้วน้ำ');
    await expect(page).toHaveURL(/\?count_result=not_counted$/);
    await expect(justCounted).toHaveText('บันทึกแล้ว: กระดาษถ่ายเอกสาร 12 ชิ้น · ตรง');
    expect((await justCounted.boundingBox())!.y).toBeLessThan((await itemName.boundingBox())!.y);
    await expect(page.locator('#stocktake-item-snapshot')).toHaveText('0 ชิ้น (ยังไม่มีรายการเคลื่อนไหว)');
    await expect(page.locator('#stocktake-item-identity')).toHaveText('');
    await expect(quantity).toHaveValue('');
    await quantity.fill('0');
    await submit.click();

    // The glue, counted at the minute it joined.
    await expect(itemName).toHaveText('กาวแท่ง');
    await expect(justCounted).toHaveText('บันทึกแล้ว: แก้วน้ำ 0 ชิ้น · ตรง');
    await expect(page.locator('#stocktake-item-inactive')).toContainText('หยุดใช้');
    // Back to the cups by the link, whose page stays though it went on once, and here again.
    await justCounted.getByRole('link').click();
    await expect(page.locator('#stocktake-physical-quantity')).toHaveText('0 ชิ้น');
    await twoFrames(page);
    await expect(itemName).toHaveText('แก้วน้ำ');
    await page.goBack();
    await expect(itemName).toHaveText('กาวแท่ง');
    const { joined_at: joinedAt } = await itemNamed(roundId, 'กาวแท่ง');
    const countedAt = minuteOf(joinedAt);
    await page.locator('#stocktake-count-change-time').click();
    await page.locator('#stocktake-count-counted-at').fill(countedAt);
    const chosenTime = page.locator('#stocktake-count-chosen-time');
    await expect(chosenTime).toHaveText(thaiMoment(joinedAt));
    await expect(expected).toHaveText('3 ชิ้น');
    await quantity.fill('2');
    await expect(difference).toHaveText('ขาด 1 ชิ้น');
    await page.locator('#stocktake-count-note').fill('แห้งแล้วหนึ่งแท่ง');
    await expectNoSidewaysScroll(page);
    await submit.click();

    // Its Counted At is carried on and shown plainly, a reload keeps it, and now is offered again.
    await expect(itemName).toHaveText('ดินสอ 01');
    await expect(page).toHaveURL(
      `${targetBaseUrl}/stocktake-rounds/${roundId}/items/${(await itemNamed(roundId, 'ดินสอ 01')).id}?${new URLSearchParams({ count_result: 'not_counted', counted_at: countedAt })}`
    );
    await expect(justCounted).toHaveText('บันทึกแล้ว: กาวแท่ง 2 ชิ้น · ขาด 1 ชิ้น');
    await expect(chosenTime).toHaveText(`ใช้เวลาเดียวกับรายการก่อนหน้า: ${thaiMoment(joinedAt)}`);
    await page.reload();
    await expect(chosenTime).toHaveText(`ใช้เวลาเดียวกับรายการก่อนหน้า: ${thaiMoment(joinedAt)}`);
    await expect(page.locator('#stocktake-count-counted-at')).toHaveValue(countedAt);
    await expectNoSidewaysScroll(page);
    await page.locator('#stocktake-count-use-now').click();
    await expect(page.locator('#stocktake-count-now')).toBeVisible();

    // The one just kept is a link away: its count as saved, and no form.
    await justCounted.getByRole('link').click();
    await expect(itemName).toHaveText('กาวแท่ง');
    await expect(page.locator('#stocktake-none-left')).toHaveCount(0);
    await expect(page.locator('#stocktake-next-error')).toHaveCount(0);
    await expect(page.locator('#stocktake-physical-quantity')).toHaveText('2 ชิ้น');
    await expect(page.locator('#stocktake-expected-quantity')).toHaveText('3 ชิ้น');
    await expect(page.locator('#stocktake-count-result')).toHaveText('ขาด 1 ชิ้น');
    await expect(page.locator('#stocktake-counted-at')).toHaveText(thaiMoment(joinedAt));
    await expect(page.locator('#stocktake-note')).toHaveText('แห้งแล้วหนึ่งแท่ง');
    await expect(page.locator('#stocktake-recorded-by')).toHaveText(/^staff_stocktake เมื่อ /);
    await expect(page.locator('#stocktake-not-counted')).toHaveCount(0);
    await expect(submit).toHaveCount(0);
    await expectNoSidewaysScroll(page);

    // Back on the Round, under the same filter, ยังไม่ได้นับ has shrunk.
    await page.locator('#back-stocktake-round-link').click();
    await expect(page).toHaveURL(`${targetBaseUrl}/stocktake-rounds/${roundId}?count_result=not_counted`);
    await expect(page.locator('#stocktake-item-count')).toHaveText('รายการที่ 1–25 จาก 25');
    await expect(itemNames(page).first()).toHaveText('ดินสอ 01');
    await expect(figures).toHaveText(['3', '25', '1']);
    await resultFilter.selectOption({ label: 'ตรง' });
    await expect(page).toHaveURL(/\?count_result=match$/);
    await expect(itemNames(page)).toHaveText(['กระดาษถ่ายเอกสาร', 'แก้วน้ำ']);
    await resultFilter.selectOption({ label: 'เกิน' });
    await expect(page).toHaveURL(/\?count_result=over$/);
    await expect(page.locator('#stocktake-item-empty')).toBeVisible();
    await resultFilter.selectOption({ label: 'ขาด' });
    await expect(page).toHaveURL(/\?count_result=short$/);
    await expect(itemNames(page)).toHaveText(['กาวแท่ง']);
    await expect(itemRows(page)).toContainText(['ขาด 1 ชิ้น']);
    await expect(itemRows(page)).toContainText(['ยอดตามระบบเมื่อเข้ารอบ: 3 ชิ้นจำนวนที่นับได้: 2 ชิ้น']);
    await expect(itemRows(page)).not.toContainText(['ยังไม่ได้นับ']);
    await page.reload();
    await expect(itemNames(page)).toHaveText(['กาวแท่ง']);
    await expect(resultFilter).toHaveValue('short');
    await expectNoSidewaysScroll(page);

    // The last one under a search and a Material Category stays on its page and says that none is left there.
    const bags = new URLSearchParams({ search: 'ถุง', material_category_id: 'none' });
    await page.goto(`${targetBaseUrl}/stocktake-rounds/${roundId}?${bags}`);
    await itemNames(page).first().click();
    await expect(itemName).toHaveText('ถุงดำ');
    await expect(page).toHaveURL(`${targetBaseUrl}/stocktake-rounds/${roundId}/items/${(await itemNamed(roundId, 'ถุงดำ')).id}?${bags}`);
    await quantity.fill('1');
    await submit.click();
    await expect(page.locator('#stocktake-none-left')).toHaveText('บันทึกแล้ว ไม่มีรายการที่ยังไม่ได้นับเหลือแล้วในตัวกรองนี้');
    await expect(itemName).toHaveText('ถุงดำ');
    await expect(page.locator('#stocktake-count-result')).toHaveText('เกิน 1 ชิ้น');
    await expect(submit).toHaveCount(0);
    await expect(page.getByText('กำลังหารายการถัดไป...')).toHaveCount(0);

    // The list of Rounds shows the same figures.
    await page.goto(`${targetBaseUrl}/stocktake-rounds`);
    await expect(page.locator(`[data-testid="stocktake-round-row-${roundId}"]`)).toContainText('รายการตรวจนับ 28 · นับแล้ว 4 · ยังไม่ได้นับ 24 · มีผลต่าง 2');
    await expectNoSidewaysScroll(page);
  });

  test("Journey F014-T2.1: a Supply Officer reads in Thai why a count is not saved, the form goes once the Item is counted or the Round is closed meanwhile, and the Item's page says when it is loading and when a read fails", async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    const db = stack!.pool;
    const roundId = await openRoundId();
    const pencil = (number: number) => itemNamed(roundId, `ดินสอ ${String(number).padStart(2, '0')}`);
    const urlOf = (itemId: string) => `${targetBaseUrl}/stocktake-rounds/${roundId}/items/${itemId}`;
    const itemName = page.locator('#stocktake-item-name');
    const quantity = page.locator('#stocktake-count-quantity');
    const unit = page.locator('#stocktake-count-unit');
    const note = page.locator('#stocktake-count-note');
    const expected = page.locator('#stocktake-count-expected');
    const submit = page.locator('#stocktake-count-submit');
    const formError = page.locator('[data-testid="stocktake-count-form-error"]');
    const refused = page.locator('[data-testid="stocktake-count-refused"]');
    const problems = page.locator('[data-testid="stocktake-count-problems"] li');
    const timeProblems = page.locator('[data-testid="stocktake-count-time-problems"]');
    const pageError = page.locator('#stocktake-item-page-error');
    const first = await pencil(1);
    await loginAs(context, officerUserId);

    // The page says it is loading; a read again that fails offers it again and keeps the form with what is typed in it (D2).
    // One refused hides the page.
    const pageUrl = new RegExp(`/items/${first.id}$`);
    const pageRead = await holdRead(page, pageUrl);
    await page.goto(urlOf(first.id));
    const loading = page.getByText('กำลังโหลดรายการตรวจนับ...');
    await expect(loading).toBeVisible();
    await pageRead.release();
    await expect(itemName).toHaveText('ดินสอ 01');
    await expect(loading).toHaveCount(0);
    await expect(pageError).toHaveCount(0);
    await quantity.fill('7');
    await note.fill('ชั้นบน');
    const againPage = await holdRead(page, pageUrl);
    await readAgain(page);
    await againPage.fail(500);
    await expect(pageError).toHaveText('เกิดข้อผิดพลาดในการโหลดรายการตรวจนับ ลองใหม่');
    await expect(itemName).toBeVisible();
    await page.locator('#stocktake-item-page-retry').click();
    await expect(pageError).toHaveCount(0);
    await expect(quantity).toHaveValue('7');
    await expect(note).toHaveValue('ชั้นบน');
    const refusedPage = await holdRead(page, pageUrl);
    await readAgain(page);
    await refusedPage.fail(403);
    await expect(pageError).toHaveText('คุณไม่มีสิทธิ์เข้าถึงรายการตรวจนับ (403 Forbidden)');
    await expect(itemName).toHaveCount(0);

    // So does the Expected Quantity, without which the form still saves.
    const expectedUrl = /\/expected-quantity(\?|$)/;
    const expectedError = page.locator('#stocktake-count-expected-error');
    const expectedRead = await holdRead(page, expectedUrl);
    await page.reload();
    await expect(expected).toHaveText('กำลังโหลด...');
    await expectedRead.fail(500);
    await expect(expectedError).toHaveText('ไม่สามารถโหลดยอดตามระบบ ณ เวลานับได้ ลองใหม่');
    await expect(expected).toHaveText('–');
    await page.locator('#stocktake-count-expected-retry').click();
    await expect(expected).toHaveText('0 ชิ้น');
    await expect(expectedError).toHaveCount(0);
    const expectedAgain = await holdRead(page, expectedUrl);
    await readAgain(page);
    await expectedAgain.fail(500);
    await expect(expectedError).toBeVisible();
    await expect(expected).toHaveText('–');
    await page.locator('#stocktake-count-expected-retry').click();
    await expect(expected).toHaveText('0 ชิ้น');

    // What the form itself refuses.
    await submit.click();
    await expect(formError).toHaveText('กรุณากรอกจำนวนที่นับได้ ถ้าไม่มีของเลยให้กรอก 0');
    await quantity.fill('1');
    await page.locator('#stocktake-count-change-time').click();
    await expect(expected).toHaveText('–');
    await submit.click();
    await expect(formError).toHaveText('กรุณาระบุวันเวลาที่นับ');
    await expect(page.locator('#stocktake-count-chosen-time')).toHaveCount(0);
    await expect(timeProblems).toHaveCount(0);

    // A Counted At before the Item joined or after now is refused as it is entered, and again by the save, with its bound.
    const countedAt = page.locator('#stocktake-count-counted-at');
    const beforeJoining = `วันเวลาที่นับต้องไม่ก่อนเวลาที่รายการนี้เข้ารอบ (${thaiMoment(first.joined_at)})`;
    await countedAt.fill(minuteOf(new Date(first.joined_at.getTime() - 60_000)));
    await expect(timeProblems).toHaveText(beforeJoining);
    await expectThaiAlone(timeProblems);
    await expect(expected).toHaveText('–');
    await submit.click();
    await expect(problems).toHaveText([beforeJoining]);
    await expectThaiAlone(refused);
    await countedAt.fill(minuteOf(new Date(Date.now() + 10 * 60_000)));
    await expect(timeProblems).toHaveText(/^วันเวลาที่นับต้องไม่หลังเวลานี้ \(.+\)$/);
    await expectThaiAlone(timeProblems);
    await page.locator('#stocktake-count-use-now').click();
    await expect(expected).toHaveText('0 ชิ้น');
    await expect(timeProblems).toHaveCount(0);

    // What the server refuses of the quantity, the Unit and the note.
    await expect(unit.locator('option')).toHaveText(['ชิ้น', 'โหล (12 ชิ้น)']);
    for (const [typed, reason] of [
      ['-1', 'จำนวนที่นับได้ต้องไม่น้อยกว่า 0'],
      ['สาม', 'จำนวนที่นับได้ต้องเป็นตัวเลข และไม่ใส่จุลภาค (,)'],
      ['1.5', 'จำนวนที่นับได้ต้องเป็นจำนวนเต็มในหน่วยนับนี้'],
    ]) {
      await quantity.fill(typed);
      await submit.click();
      await expect(problems).toHaveText([reason]);
      await expectThaiAlone(refused);
    }
    await quantity.fill('1');
    await note.fill('ชั้น\u0007บน');
    await submit.click();
    await expect(problems).toHaveText(['หมายเหตุมีอักขระที่ใช้ไม่ได้']);

    // The Supply Officer loses the role while the form is open: nothing is saved, and the page offers no form.
    await note.fill('');
    await db.query(`UPDATE user_roles SET role_id = 'READ_ONLY' WHERE user_id = $1`, [officerUserId]);
    await submit.click();
    await expect(submit).toHaveCount(0);
    await expect(page.locator('#stocktake-not-counted')).toBeVisible();
    await db.query(`UPDATE user_roles SET role_id = 'SUPPLY_OFFICER' WHERE user_id = $1`, [officerUserId]);
    await readAgain(page);
    await expect(submit).toBeVisible();

    // Saved, but the next Item is not found out: the page shows the count, says so and offers it again.
    const nextUrl = /\/next-not-counted\?/;
    const nextRead = await holdRead(page, nextUrl);
    await quantity.fill('1');
    await unit.selectOption({ label: 'โหล (12 ชิ้น)' });
    await expect(page.locator('#stocktake-count-difference')).toHaveText('เกิน 12 ชิ้น');
    await expect(page.locator('#stocktake-count-base-quantity')).toHaveText('12 ชิ้น');
    await submit.click();
    await expect(page.getByText('กำลังหารายการถัดไป...')).toBeVisible();
    await expect(page.locator('#stocktake-physical-quantity')).toHaveText('1 โหล (12 ชิ้น)');
    await expect(submit).toHaveCount(0);
    await nextRead.fail(500);
    await expect(page.locator('#stocktake-next-error')).toHaveText('บันทึกแล้ว แต่ไม่สามารถหารายการถัดไปได้ ลองใหม่');
    await page.locator('#stocktake-next-retry').click();
    await expect(itemName).toHaveText('ดินสอ 02');
    await expect(page.locator('#stocktake-just-counted')).toHaveText('บันทึกแล้ว: ดินสอ 01 1 โหล (12 ชิ้น) · เกิน 12 ชิ้น');

    // Someone else counts it while the form is open: refused with that count, and the form goes once it is read.
    const second = await pencil(2);
    await expect(page).toHaveURL(urlOf(second.id));
    await quantity.fill('5');
    await new StocktakeCountService({ db }).record(staffUserId, roundId, second.id, { quantity: '4', unit_id: units.piece }, retry());
    await submit.click();
    await expect(refused).toHaveText(/^บันทึกไม่ได้ เพราะรายการนี้มีผลการนับแล้ว: 4 ชิ้น บันทึกโดย staff_stocktake เมื่อ .+ โหลดข้อมูลล่าสุด$/);
    await page.locator('#stocktake-count-reload').click();
    await expect(page.locator('#stocktake-physical-quantity')).toHaveText('4 ชิ้น');
    await expect(page.locator('#stocktake-note')).toHaveText('ไม่ระบุ');
    await expect(submit).toHaveCount(0);

    // The Unit chosen is หยุดใช้ meanwhile: refused, and once read again another is to be chosen.
    const third = await pencil(3);
    await page.goto(urlOf(third.id));
    await quantity.fill('2');
    await unit.selectOption({ label: 'โหล (12 ชิ้น)' });
    const { stock_material_id: thirdMaterial } = (await db.query('SELECT stock_material_id FROM stocktake_items WHERE id = $1', [third.id])).rows[0];
    await new StockMaterialService({ db }).replaceUnits(
      officerUserId,
      thirdMaterial,
      { expected_version: 1, base_unit: { unit_id: units.piece, whole_number_only: true }, alternate_units: [{ unit_id: units.dozen, conversion_factor: '12', whole_number_only: true, is_active: false }] },
      retry()
    );
    await submit.click();
    await expect(problems).toHaveText(['หน่วยนับที่เลือกหยุดใช้กับวัสดุนี้แล้ว']);
    await expectThaiAlone(refused);
    await readAgain(page);
    await expect(unit.locator('option')).toHaveText(['เลือกหน่วยนับ', 'ชิ้น']);
    await expect(unit).toHaveValue('');
    await expect(page.locator('#stocktake-count-difference')).toHaveText('–');
    await submit.click();
    await expect(formError).toHaveText('กรุณาเลือกหน่วยนับ');
    await unit.selectOption({ label: 'ชิ้น' });

    // With no search and no Material Category, the last one says that none is left at all (D3). The lookup's answer is
    // given here, as the Round keeps Items Not Counted for the journeys after this one.
    const fourth = await pencil(4);
    await page.goto(`${urlOf(fourth.id)}?count_result=not_counted`);
    await quantity.fill('0');
    await page.route(nextUrl, (route) => route.fulfill({ json: { next_item: null } }));
    await submit.click();
    await expect(page.locator('#stocktake-none-left')).toHaveText('บันทึกแล้ว ไม่มีรายการที่ยังไม่ได้นับเหลือแล้ว');
    await page.unroute(nextUrl);
    await page.goto(urlOf(third.id));
    await quantity.fill('2');
    await expect(unit).toHaveValue(units.piece);

    // The Round is closed while the form is open.
    await closeBeside(roundId);
    await submit.click();
    await expect(refused).toHaveText('บันทึกไม่ได้ เพราะรอบตรวจนับวัสดุนี้ปิดรอบแล้ว โหลดข้อมูลล่าสุด');
    await expectThaiAlone(refused);
    await page.locator('#stocktake-count-reload').click();
    await expect(page.locator('#stocktake-item-round-state')).toHaveText('ปิดรอบแล้ว');
    await expect(submit).toHaveCount(0);
    await reopenBeside(roundId);

    // A Counted At in the URL that is no time is left out; the form's cancel goes back to the Round.
    const pencils = new URLSearchParams({ search: 'ดินสอ' });
    await page.goto(`${urlOf(third.id)}?${pencils}&counted_at=abc`);
    await expect(page.locator('#stocktake-count-now')).toBeVisible();
    await page.locator('#stocktake-count-cancel').click();
    await expect(page).toHaveURL(`${targetBaseUrl}/stocktake-rounds/${roundId}?${pencils}`);

    // No such Item, and an id that is none, are not offered again.
    for (const id of [crypto.randomUUID(), 'not-an-id']) {
      await page.goto(urlOf(id));
      await expect(pageError).toHaveText('ไม่พบรายการตรวจนับ');
    }

    // A Read-only User reads the Item and is offered no form, which also waits for the session's CSRF token.
    await switchActor(page, context, readerUserId);
    await page.goto(urlOf(third.id));
    await expect(page.locator('#stocktake-not-counted')).toBeVisible();
    await twoFrames(page);
    await Promise.all((await page.requests()).map((request) => request.response()));
    await twoFrames(page);
    await expect(submit).toHaveCount(0);

    // The Asset Custodian holds no material:view.
    await switchActor(page, context, custodianUserId);
    await page.goto(urlOf(third.id));
    await expect(pageError).toHaveText('คุณไม่มีสิทธิ์เข้าถึงรายการตรวจนับ (403 Forbidden)');

    // The session goes: a save, the page and the search for the next Item ask for a sign-in.
    await switchActor(page, context, officerUserId);
    await page.goto(urlOf(third.id));
    await quantity.fill('1');
    await expect(expected).toHaveText('0 ชิ้น');
    await signOutAfterRead(expected);
    await submit.click();
    await expect(page).toHaveURL(/\/login$/);
    await page.goto(urlOf(third.id));
    await expect(page).toHaveURL(/\/login$/);
    await switchActor(page, context, officerUserId);
    await page.goto(urlOf(third.id));
    await quantity.fill('1');
    const lastRead = await holdRead(page, nextUrl);
    await submit.click();
    await lastRead.fail(401);
    await expect(page).toHaveURL(/\/login$/);
  });

  test('Journey J3.1: a Supply Officer who counted the wrong Stocktake Item goes back to it from the next one and voids the count with a reason, which leaves it struck through and the Item ยังไม่ได้นับ, to be counted again', async ({
    page,
    context,
  }) => {
    const roundId = await openRoundId();
    const wrong = await itemNamed(roundId, 'ดินสอ 05');
    const roundUrl = `${targetBaseUrl}/stocktake-rounds/${roundId}`;
    const counted = page.locator('#stocktake-round-counted-count');
    await loginAs(context, officerUserId);
    await page.goto(roundUrl);
    const before = Number(await counted.innerText());

    await page.goto(`${roundUrl}/items/${wrong.id}`);
    await page.locator('#stocktake-count-quantity').fill('6');
    await page.locator('#stocktake-count-submit').click();
    await page.locator('#stocktake-just-counted').getByRole('link', { name: 'ดินสอ 05' }).click();
    await expect(page.locator('#stocktake-item-name')).toHaveText('ดินสอ 05');
    await expect(page.locator('#stocktake-physical-quantity')).toHaveText('6 ชิ้น');

    await page.locator('#stocktake-void-action').click();
    await expect(page.getByRole('heading', { level: 3, name: 'แก้ไขรายการที่บันทึกผิด' })).toBeVisible();
    await expectNoSidewaysScroll(page);
    await page.getByLabel('เหตุผลที่ยกเลิก').fill('กรอกผิดรายการ');
    await page.locator('#stocktake-void-submit').click();

    await expect(page.locator('#stocktake-not-counted')).toHaveText('ยังไม่ได้นับ');
    const listed = page.locator('[data-testid="stocktake-count-revision-1"]');
    await expect(listed).toContainText('ครั้งที่ 1');
    await expect(page.locator('[data-testid="stocktake-count-revision-1-voided"]')).toHaveText('ยกเลิกแล้ว');
    await expect(page.locator('[data-testid="stocktake-count-revision-1-facts"]')).toContainText('6 ชิ้น · เกิน 6 ชิ้น');
    await expect(page.locator('[data-testid="stocktake-count-revision-1-facts"]')).toHaveCSS('text-decoration-line', 'line-through');
    const correction = page.locator('[data-testid="stocktake-count-revision-1-correction"]');
    await expect(correction).toHaveText(/^ยกเลิกโดย officer_stocktake เมื่อ .+ เหตุผล: กรอกผิดรายการ$/);
    // Beside what is struck through, not in it.
    await expect(page.locator('[data-testid="stocktake-count-revision-1-facts"]').locator(correction)).toHaveCount(0);
    await expect(correction).not.toHaveCSS('text-decoration-line', 'line-through');
    // The form for a first count is offered again, and the Round counts the Item as ยังไม่ได้นับ.
    await expect(page.getByRole('heading', { level: 3, name: 'บันทึกผลการนับ' })).toBeVisible();
    await expect(page.locator('#stocktake-count-submit')).toHaveText('บันทึกและไปรายการถัดไป');
    await page.goto(roundUrl);
    await expect(counted).toHaveText(String(before));
    // The row of one counted by the โหล gives its quantity in both Units (#414).
    await expect(itemRows(page).filter({ hasText: 'ดินสอ 01' })).toContainText('จำนวนที่นับได้: 1 โหล (12 ชิ้น)');
    // The row of the voided count gives none.
    await expect(itemRows(page).filter({ hasText: 'ดินสอ 05' })).toContainText('ยังไม่ได้นับ');
    await expect(itemRows(page).filter({ hasText: 'ดินสอ 05' })).not.toContainText('จำนวนที่นับได้');
    await expectNoSidewaysScroll(page);
  });

  test('Journey J3.2: a Supply Officer adds a Stock Material found on a shelf to the open Round with a reason, sees it marked เพิ่มเข้ารอบภายหลัง and counts it, and prints the Count Sheet of the filter in use and of the whole Round, which holds no quantity from the system', async ({
    page,
    context,
  }) => {
    test.setTimeout(60_000);
    const printCount = await countPrints(page);
    const roundId = await openRoundId();
    const roundUrl = `${targetBaseUrl}/stocktake-rounds/${roundId}`;
    const refused = page.locator('[data-testid="stocktake-late-refused"]');
    const search = page.getByLabel('วัสดุที่จะเพิ่ม');
    const choices = page.locator('#stocktake-late-choices li');
    await loginAs(context, officerUserId);
    await page.goto(roundUrl);
    await page.locator('#stocktake-round-add-action').click();
    await expect(page.getByRole('heading', { level: 3, name: 'เพิ่มเข้ารอบภายหลัง' })).toBeVisible();
    // It holds counts, so it is not voided (#392 Q2); the actions wait while a form is open.
    await expect(page.locator('#stocktake-round-edit-action')).toHaveCount(0);

    // One the Round holds already is refused, with the way to its Item. The whole catalog is more than the choices show.
    await page.locator('#stocktake-late-search-submit').click();
    await expect(choices).toHaveCount(25);
    const more = page.locator('#stocktake-late-more');
    await expect(more).toHaveText('ยังมีวัสดุอื่นอีก ค้นหาให้แคบลงเพื่อเลือก');
    await search.fill('กระดาษถ่าย');
    await search.press('Enter');
    await expect(choices).toHaveText([/^กระดาษถ่ายเอกสาร/]);
    await expect(more).toHaveCount(0);
    // Enter searched, and saved nothing.
    await expect(page.locator('[data-testid="stocktake-late-form-error"]')).toHaveCount(0);
    await page.getByRole('button', { name: 'เลือก กระดาษถ่ายเอกสาร' }).click();
    await expect(page.locator('#stocktake-late-chosen')).toContainText('ยี่ห้อ ดับเบิ้ลเอ · รุ่น เอสี่ · คุณลักษณะ แปดสิบแกรม · หน่วยนับหลัก ชิ้น');
    await page.getByLabel('เหตุผลที่เพิ่มเข้ารอบ').fill('พบบนชั้นหลังห้อง\nไม่มีในรอบ');
    await page.locator('#stocktake-late-submit').click();
    await expect(refused).toHaveText('เพิ่มไม่ได้ เพราะรอบนี้มีวัสดุนี้อยู่แล้ว: กระดาษถ่ายเอกสาร');
    await expectThaiAlone(refused);
    await expect(refused.getByRole('link')).toHaveAttribute('href', `/stocktake-rounds/${roundId}/items/${(await itemNamed(roundId, 'กระดาษถ่ายเอกสาร')).id}`);

    // The staples are หยุดใช้ and held nothing, so the opening left them out.
    await page.locator('#stocktake-late-change').click();
    await search.fill('ลวดเย็บ');
    await page.locator('#stocktake-late-search-submit').click();
    await expect(choices).toHaveText([/^ลวดเย็บ \(หยุดใช้\)/]);
    await page.getByRole('button', { name: 'เลือก ลวดเย็บ' }).click();
    await expect(page.locator('#stocktake-late-chosen')).toContainText('ลวดเย็บ');
    await expectNoSidewaysScroll(page);
    await page.locator('#stocktake-late-submit').click();
    const added = page.locator('#stocktake-late-added');
    await expect(added).toHaveText('เพิ่มเข้ารอบภายหลังแล้ว: ลวดเย็บ');
    await expect(page.locator('#stocktake-late-form')).toHaveCount(0);
    await expect(page.locator('#stocktake-round-item-count')).toHaveText('29');
    await expect(page.locator('#stocktake-item-count')).toHaveText('รายการที่ 1–25 จาก 29');
    // A Late Addition is none of its history: the opening, and the close and the Reopen of Journey F014-T2.1.
    await expect(page.locator('[data-testid="stocktake-round-history"] li')).toHaveCount(3);
    await expect(page.locator('#stocktake-round-void-action')).toHaveCount(0);
    // The next action takes the notice away.
    await page.locator('#stocktake-round-edit-action').click();
    await expect(added).toHaveCount(0);
    await page.locator('#stocktake-edit-cancel').click();
    await expect(page.locator('#stocktake-round-edit-action')).toBeVisible();

    // The checkbox leaves the Late Additions alone, each marked with who, when and why.
    const lateFilter = page.getByRole('checkbox', { name: 'เพิ่มเข้ารอบภายหลัง' });
    // Clicked, not checked: the box follows the URL.
    await expect(lateFilter).not.toBeChecked();
    await lateFilter.click();
    await expect(page).toHaveURL(/\?late_addition=true$/);
    await expect(lateFilter).toBeChecked();
    await expect(itemNames(page)).toHaveText(['ลวดเย็บ']);
    const mark = /^เพิ่มเข้ารอบภายหลัง โดย officer_stocktake เมื่อ .+เหตุผล: พบบนชั้นหลังห้อง\s*ไม่มีในรอบ$/;
    await expect(page.locator(`[data-testid="stocktake-late-addition-${materials.staples}"]`)).toHaveText(mark);
    await expectNoSidewaysScroll(page);

    // The Count Sheet of that filter: on the paper it is alone, with no quantity from the system.
    const sheet = page.locator('#stocktake-count-sheet');
    const paperRows = sheet.locator('tbody tr');
    const print = page.locator('#stocktake-count-sheet-print');
    await expect(print).toHaveText('พิมพ์ใบตรวจนับ');
    await print.click();
    await expect.poll(printCount).toBe(1);
    await page.emulateMedia({ media: 'print' });
    await expect(sheet.getByRole('heading', { name: 'ใบตรวจนับ' })).toBeVisible();
    await expect(page.locator('#stocktake-round-name')).toBeHidden();
    await expect(page.locator('#stocktake-count-sheet-round')).toHaveText(`ตรวจนับวัสดุประจำปี · ปีงบประมาณ ${fiscalYear} · วันที่เริ่มตรวจนับ ${thai(bangkokToday())}`);
    await expect(page.locator('#stocktake-count-sheet-filters')).toHaveText('ตัวกรอง เพิ่มเข้ารอบภายหลัง · จำนวน 1 รายการ');
    await expect(sheet.locator('th')).toHaveText(['วัสดุ', 'ยี่ห้อ', 'รุ่น', 'คุณลักษณะ', 'หน่วยนับหลัก', 'จำนวนที่นับได้', 'วันเวลาที่นับ']);
    await expect(paperRows.locator('td')).toHaveText(['ลวดเย็บ', '', '', '', 'ชิ้น', '', '']);
    await page.emulateMedia({ media: null });
    await expect(sheet).toBeHidden();

    // Printed again without the button, the paper says to use it.
    await page.evaluate(() => window.dispatchEvent(new Event('afterprint')));
    await page.emulateMedia({ media: 'print' });
    await expect(sheet).toHaveText('กรุณากดปุ่ม “พิมพ์ใบตรวจนับ” ในหน้ารอบ เพื่อพิมพ์รายการสำหรับนับ');
    await expect(sheet).toBeVisible();
    await expect(page.locator('#stocktake-round-name')).toBeHidden();
    await page.emulateMedia({ media: null });

    // "บันทึกและไปรายการถัดไป" keeps to the Late Additions, of which none is left.
    await itemNames(page).click();
    await expect(page.locator('[data-testid="stocktake-late-addition"]')).toHaveText(mark);
    await page.locator('#stocktake-count-quantity').fill('0');
    await page.locator('#stocktake-count-submit').click();
    await expect(page.locator('#stocktake-none-left')).toHaveText('บันทึกแล้ว ไม่มีรายการที่ยังไม่ได้นับเหลือแล้วในตัวกรองนี้');
    await page.locator('#back-stocktake-round-link').click();
    await expect(page).toHaveURL(/\?late_addition=true$/);
    await expect(lateFilter).toBeChecked();
    await lateFilter.click();
    await expect(page).toHaveURL(roundUrl);
    await expect(lateFilter).not.toBeChecked();
    await expect(page.locator('#stocktake-item-count')).toHaveText('รายการที่ 1–25 จาก 29');

    // A reader prints it too, every Item of the Round and not the page shown alone, and is offered no other action.
    await switchActor(page, context, readerUserId);
    await page.goto(roundUrl);
    await expect(page.locator('#stocktake-item-count')).toHaveText('รายการที่ 1–25 จาก 29');
    await print.click();
    await expect.poll(printCount).toBe(1);
    await page.emulateMedia({ media: 'print' });
    await expect(page.locator('#stocktake-count-sheet-filters')).toHaveText('ทุกรายการในรอบ · จำนวน 29 รายการ');
    await expect(paperRows).toHaveCount(29);
    await expect(paperRows.first().locator('td')).toHaveText(['กระดาษถ่ายเอกสาร', 'ดับเบิ้ลเอ', 'เอสี่', 'แปดสิบแกรม', 'ชิ้น', '', '']);
    await expect(paperRows.last().locator('td').first()).toHaveText('ถุงดำ');
    await page.emulateMedia({ media: null });
    await expect(page.locator('#stocktake-round-actions')).toHaveCount(0);
  });

  test('Journey F014-T1.2: the list, the opening form and the Round\'s page say when they are loading and when a read fails, offer it again, and close when the grant or the session is gone', async ({ page, context }) => {
    test.setTimeout(90_000);
    const db = stack!.pool;
    // The Round Journey J1.1 left open.
    const roundId = (await db.query(`SELECT id FROM stocktake_rounds WHERE state = 'OPEN'`)).rows[0].id;
    await loginAs(context, officerUserId);

    // The list, a page at a time, the last opened first: that Round, the 24 of earlier years and the one voided.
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
    await expect(listed).toContainText(['ตรวจนับปลายปี']);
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
    await readAgain(page);
    await againList.fail(500);
    await expect(listError).toHaveText('เกิดข้อผิดพลาดในการโหลดรอบตรวจนับวัสดุ ลองใหม่');
    await expect(page.locator('#stocktake-round-list-region')).toHaveCount(0);
    await expect(page.locator('#stocktake-open-action')).toHaveCount(0);
    await page.locator('#stocktake-round-list-retry').click();
    await expect(listCount).toHaveText('รายการที่ 1–25 จาก 26');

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
    await expect(listed).toHaveCount(25);
    await db.query(`UPDATE user_roles SET role_id = 'SUPPLY_OFFICER' WHERE user_id = $1`, [officerUserId]);

    // The Round's page says it is loading; a read again that fails offers it again and leaves the page, as its forms may
    // hold what is typed in them (#394 D2, #396).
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
    await readAgain(page);
    await againRound.fail(500);
    await expect(roundError).toHaveText('เกิดข้อผิดพลาดในการโหลดรอบตรวจนับวัสดุ ลองใหม่');
    await expect(roundName).toBeVisible();
    await page.locator('#stocktake-round-retry').click();
    await expect(roundError).toHaveCount(0);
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
    // 28 of the opening and the one Journey J3.2 added.
    await expect(itemRows(page)).toHaveCount(4);
    const againItems = await holdRead(page, itemsUrl);
    await readAgain(page);
    await againItems.fail(500);
    await expect(itemError).toBeVisible();
    await expect(page.locator('#stocktake-item-list, #stocktake-item-count')).toHaveCount(0);
    await page.goto(`${targetBaseUrl}/stocktake-rounds/${roundId}?offset=-25`);
    await expect(page.locator('#stocktake-item-count')).toHaveText('รายการที่ 1–25 จาก 29');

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
    // Neither opening that was refused left a Round.
    expect((await db.query(`SELECT name FROM stocktake_rounds WHERE name NOT LIKE 'รอบเก่า %' ORDER BY recorded_at`)).rows).toEqual([{ name: 'ตรวจนับปลายปี' }, { name: 'ตรวจนับวัสดุประจำปี' }]);
  });

  test('Journey J3.3: a Supply Officer closes the Round from its summary with the Late Addition still ยังไม่ได้นับ, after which nothing is counted, opens it again with a reason, voids a count and closes it again, and its history keeps both closings with their figures', async ({
    page,
    context,
  }) => {
    test.setTimeout(90_000);
    const db = stack!.pool;
    const roundId = await openRoundId();
    const roundUrl = `${targetBaseUrl}/stocktake-rounds/${roundId}`;
    // Journey J3.2 counted the Late Addition: its count is voided, so that one is left when the Round is closed.
    const late = await itemNamed(roundId, 'ลวดเย็บ');
    const { rows } = await db.query('SELECT id FROM stocktake_count_revisions WHERE stocktake_item_id = $1 AND NOT is_voided', [late.id]);
    await new StocktakeCountService({ db }).correct(officerUserId, roundId, late.id, { count_revision_id: rows[0].id, reason: 'นับผิดชั้น' }, retry());
    // One Count Difference is adjusted, so that มีผลต่าง and ยังไม่ได้ปรับยอด are two numbers: the bags, เกิน 1.
    const bags = await itemNamed(roundId, 'ถุงดำ');
    const { rows: bagsCount } = await db.query('SELECT id FROM stocktake_count_revisions WHERE stocktake_item_id = $1 AND NOT is_voided', [bags.id]);
    await new StockAdjustmentService({ db }).record(
      officerUserId,
      { adjustment_date: bangkokToday(), reason: 'ปรับตามที่นับ', lines: [{ stock_material_id: materials.bags, unit_id: units.piece, direction: 'INCREASE', quantity: '1', count_revision_id: bagsCount[0].id }] },
      retry()
    );

    const actions = page.locator('#stocktake-round-actions button[id$="-action"]');
    const state = page.locator('#stocktake-round-state');
    const history = page.locator('[data-testid="stocktake-round-history"] li');
    const summary = page.locator('[data-testid="stocktake-round-close-summary"] li');
    const search = page.locator('#stocktake-item-search');
    const listCount = page.locator('#stocktake-item-count');
    await loginAs(context, officerUserId);
    await page.goto(`${roundUrl}?search=${encodeURIComponent('ดินสอ')}`);
    await expect(actions).toHaveText(['แก้ไขข้อมูลรอบ', 'เพิ่มเข้ารอบภายหลัง', 'ปิดรอบ']);
    await expect(search).toHaveValue('ดินสอ');

    // The summary: each figure above 0 leads to its Items, as many as it says, in place of the search, and stays open.
    await page.locator('#stocktake-round-close-action').click();
    await expect(summary).toHaveText([
      'นับแล้ว 8 รายการ ดูรายการ',
      'ยังไม่ได้นับ 21 รายการ ดูรายการ',
      'มีผลต่าง 5 รายการ ดูรายการ',
      'ยังไม่ได้ปรับยอด 4 รายการ ดูรายการ',
      'มีรายการเคลื่อนไหวที่ต้องตรวจสอบ 0 รายการ',
    ]);
    await expect(page.locator('#stocktake-round-close-guidance')).toHaveText(
      'รายการที่ยังไม่ได้นับจะยังเป็น “ยังไม่ได้นับ” ไม่กลายเป็น 0 เมื่อปิดรอบแล้วจะนับ แก้ไขผลการนับ เพิ่มวัสดุ หรือแก้ไขข้อมูลรอบไม่ได้จนกว่าจะเปิดรอบอีกครั้ง แต่ยังปรับยอดวัสดุจากผลการนับได้'
    );
    await expectNoSidewaysScroll(page);
    for (const [index, query, total] of [
      [0, 'count_result=counted', 8],
      [2, 'count_result=difference', 5],
      [3, 'adjustment=awaiting', 4],
      [1, 'count_result=not_counted', 21],
    ] as const) {
      // The way back brings the search it left, and what is typed and not sent goes too.
      if (index === 2) {
        await page.goBack();
        await expect(search).toHaveValue('ดินสอ');
      }
      if (index !== 0) {
        await search.fill('พิมพ์ค้างไว้');
      }
      await summary.nth(index).getByRole('link').click();
      await expect(page).toHaveURL(`${roundUrl}?${query}`);
      await expect(listCount).toHaveText(`รายการที่ 1–${total} จาก ${total}`);
      await expect(search).toHaveValue('');
      await expect(page.locator('#stocktake-item-region')).toBeInViewport();
      await expect(summary).toHaveCount(5);
    }
    await expect(page.locator(`[data-testid="stocktake-item-${materials.staples}"]`)).toContainText('ยังไม่ได้นับ');

    // Closed, with no reason asked: the Late Addition is still ยังไม่ได้นับ, and nothing is counted, added or edited.
    await expect(page.locator('#stocktake-round-close-submit')).toHaveText('ยืนยันปิดรอบ');
    await page.locator('#stocktake-round-close-submit').click();
    await expect(state).toHaveText('ปิดรอบแล้ว');
    await expect(actions).toHaveText(['เปิดรอบอีกครั้ง']);
    await expect(page.locator('#stocktake-round-close-form, #stocktake-count-sheet-print')).toHaveCount(0);
    await expect(page.locator('#stocktake-round-not-counted-count')).toHaveText('21');
    const firstClosing = 'จำนวนรายการ 29 · นับแล้ว 8 · ยังไม่ได้นับ 21 · มีผลต่าง 5 · ยังไม่ได้ปรับยอด 4 · มีรายการเคลื่อนไหวที่ต้องตรวจสอบ 0';
    await expect(history.last()).toHaveText(new RegExp(`^ปิดรอบ โดย officer_stocktake เมื่อ .+${firstClosing}$`));
    await expectNoSidewaysScroll(page);
    await page.locator(`[data-testid="stocktake-item-${materials.staples}"]`).getByRole('link').click();
    await expect(page.locator('#stocktake-item-round-state')).toHaveText('ปิดรอบแล้ว');
    await expect(page.locator('#stocktake-not-counted')).toHaveText('ยังไม่ได้นับ');
    await expect(page.locator('#stocktake-count-submit')).toHaveCount(0);

    // Opened again with a reason, it takes what an open Round takes: a count is voided.
    await page.goto(roundUrl);
    await page.locator('#stocktake-round-reopen-action').click();
    await expect(page.locator('#stocktake-round-reopen-guidance')).toHaveText('รอบนี้จะกลับเป็น “เปิดอยู่” โดยรายการและผลการนับยังเหมือนเดิม แล้วจึงนับหรือแก้ไขได้ตามปกติ และปิดรอบอีกครั้งได้');
    await expectNoSidewaysScroll(page);
    await page.getByLabel('เหตุผลที่เปิดรอบอีกครั้ง').fill('นับผิดหนึ่งรายการ');
    await page.locator('#stocktake-round-reopen-submit').click();
    await expect(state).toHaveText('เปิดอยู่');
    await expect(actions).toHaveText(['แก้ไขข้อมูลรอบ', 'เพิ่มเข้ารอบภายหลัง', 'ปิดรอบ']);
    await page.goto(`${roundUrl}/items/${(await itemNamed(roundId, 'ดินสอ 02')).id}`);
    await page.locator('#stocktake-void-action').click();
    await page.getByLabel('เหตุผลที่ยกเลิก').fill('กรอกผิดรายการ');
    await page.locator('#stocktake-void-submit').click();
    await expect(page.locator('#stocktake-not-counted')).toBeVisible();

    await page.goto(roundUrl);
    await page.locator('#stocktake-round-close-action').click();
    await page.locator('#stocktake-round-close-submit').click();
    await expect(state).toHaveText('ปิดรอบแล้ว');
    // The first two after the opening are of Journey F014-T2.1.
    await expect(history).toHaveText([
      /^เปิดรอบ โดย /,
      /^ปิดรอบ โดย .+จำนวนรายการ 28 · /,
      /^เปิดรอบอีกครั้ง โดย .+เหตุผล: พบว่านับผิด$/,
      new RegExp(`^ปิดรอบ โดย officer_stocktake เมื่อ .+${firstClosing}$`),
      /^เปิดรอบอีกครั้ง โดย officer_stocktake เมื่อ .+เหตุผล: นับผิดหนึ่งรายการ$/,
      /^ปิดรอบ โดย officer_stocktake เมื่อ .+จำนวนรายการ 29 · นับแล้ว 7 · ยังไม่ได้นับ 22 · มีผลต่าง 4 · ยังไม่ได้ปรับยอด 3 · มีรายการเคลื่อนไหวที่ต้องตรวจสอบ 0$/,
    ]);
  });
});
