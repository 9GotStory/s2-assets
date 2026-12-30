import { test, expect, type Page } from '@playwright/test';
import { actorSwitch } from './support/actors.ts';
import { holdRead } from './support/held-read.ts';
import { startJourneyStack, type JourneyStack } from './support/journey-stack.ts';
import { materialRecords } from './support/material-records.ts';
import { expectNoSidewaysScroll, readAgain, twoFrames } from './support/page-state.ts';
import { countPrints } from './support/print.ts';
import { bangkokToday, daysAgo, expectThaiAlone, retry, thai } from './support/refusal-journey.ts';
import { stocktakeRoundsBeside } from './support/stocktake-rounds.ts';
import type { RefusalProblem } from '../../src/components/refusalText.ts';
import { CatalogListService } from '../../../api/src/services/catalog-list.service.ts';
import { StockAdjustmentService } from '../../../api/src/services/stock-adjustment.service.ts';
import { StocktakeCountService } from '../../../api/src/services/stocktake-count.service.ts';
import { StocktakeRoundService } from '../../../api/src/services/stocktake-round.service.ts';

// F014-T6 (#398 SQ3): Stock Adjustments from the counts of a Round of this file's own, which the services count.
test.describe.serial('Stock Adjustment from a count: Real SPA -> Composed API -> PostgreSQL (Seam B)', () => {
  const ROUND = 'ตรวจนับเพื่อปรับยอด';
  // Listed after the others, 25 a page: with 201 of them, one more than a Stock Adjustment holds.
  const SPARE_COUNT = 201;
  // What a line says of a count with a Movement to Review (#414).
  const TO_REVIEW = 'มีรายการเคลื่อนไหวที่ต้องตรวจสอบ กรุณาตรวจสอบก่อนยืนยัน';

  let stack: JourneyStack | undefined;
  let targetBaseUrl: string;
  let sessionService: JourneyStack['sessionService'];

  let officerUserId: string;
  let adminUserId: string;

  let reamId: string;
  let roundId: string;
  let counts: StocktakeCountService;
  let adjustments: StockAdjustmentService;

  // The Item named `name` of the Round.
  const itemNamed = async (name: string): Promise<{ id: string; stock_material_id: string }> =>
    (await stack!.pool.query('SELECT id, stock_material_id FROM stocktake_items WHERE stocktake_round_id = $1 AND name = $2', [roundId, name])).rows[0];
  // The Item `itemId` counted at `quantity` รีม in place of the count `expected`: the new count's id.
  const counted = async (itemId: string, quantity: string, expected: string | null = null): Promise<string> =>
    (await counts.record(officerUserId, roundId, itemId, { quantity, unit_id: reamId, expected_count_id: expected }, retry())).id;
  // A Stock Adjustment of today taking `quantity` รีม off `material`, for the count `countId`.
  const adjusted = (material: string, quantity: string, countId: string | null) =>
    adjustments.record(
      officerUserId,
      { adjustment_date: bangkokToday(), reason: 'ปรับจากอีกเครื่อง', lines: [{ stock_material_id: material, unit_id: reamId, direction: 'DECREASE', quantity, count_revision_id: countId }] },
      retry()
    );

  test.beforeAll(async () => {
    test.setTimeout(180_000);
    stack = await startJourneyStack();
    const { pool: db } = stack;
    ({ sessionService, baseUrl: targetBaseUrl } = stack);
    officerUserId = await stack.createUser('officer_adjust', 'SUPPLY_OFFICER');
    adminUserId = await stack.createUser('admin_adjust', 'ADMINISTRATOR');
    counts = new StocktakeCountService({ db });
    adjustments = new StockAdjustmentService({ db });

    const lists = new CatalogListService({ db });
    const unitNamed = async (name: string) => (await lists.add(officerUserId, 'unit', { name }, retry())).id;
    reamId = await unitNamed('รีม');
    const records = materialRecords({ pool: db, officerUserId, requesterUserId: officerUserId, reamId, packId: await unitNamed('ห่อ') });
    // Each with 20 รีม, by what it is counted at: null for ยังไม่ได้นับ.
    const papers: Record<string, string | null> = { 'กระดาษ ก': '18', 'กระดาษ ข': '21.5', 'กระดาษ ค': '20', 'กระดาษ ง': null, 'ปากกา ก': '17', 'ปากกา ข': '16', 'ปากกา ค': '15' };
    for (const name of Object.keys(papers)) {
      await records.holding(await records.inReams(name), '20');
    }
    // Never with a Stock Movement, each counted at 1.
    for (let index = 1; index <= SPARE_COUNT; index += 1) {
      await records.inReams(`อะไหล่ ${String(index).padStart(3, '0')}`);
    }
    roundId = (await new StocktakeRoundService({ db }).open(officerUserId, { name: ROUND, fiscal_year: 2570 }, retry())).stocktake_round_id;
    for (const [name, quantity] of Object.entries(papers)) {
      if (quantity !== null) {
        await counted((await itemNamed(name)).id, quantity);
      }
    }
    const spares = await db.query(`SELECT id FROM stocktake_items WHERE stocktake_round_id = $1 AND name LIKE 'อะไหล่ %'`, [roundId]);
    for (const { id } of spares.rows) {
      await counted(id, '1');
    }
  });

  test.afterAll(() => stack?.close());

  const { loginAs, switchActor } = actorSwitch(() => sessionService, () => targetBaseUrl);
  const { closeBeside } = stocktakeRoundsBeside(() => ({ pool: stack!.pool, actorId: officerUserId }));

  // #392 Q19: the pages of a Round are used on a phone.
  test.use({ viewport: { width: 390, height: 844 } });

  const roundUrl = () => `${targetBaseUrl}/stocktake-rounds/${roundId}`;
  const formUrl = () => `${targetBaseUrl}/stock-adjustments/new`;
  const countsRead = /\/counts-to-adjust\?/;

  const partsOf = (page: Page) => ({
    figure: page.locator('#stocktake-round-awaiting-adjustment-count'),
    filter: page.locator('#stocktake-item-adjustment-filter'),
    search: page.locator('#stocktake-item-search'),
    itemNames: page.locator('#stocktake-item-list > li a'),
    boxes: page.locator('#stocktake-item-list input[type="checkbox"]'),
    chosen: page.locator('#stocktake-adjust-chosen-count'),
    choosePage: page.locator('#stocktake-adjust-choose-page'),
    clear: page.locator('#stocktake-adjust-clear'),
    adjust: page.locator('#stocktake-adjust-action'),
    tooMany: page.locator('#stocktake-adjust-too-many'),
    entry: page.locator('#stock-adjustment-entry'),
    lines: page.locator('#stock-adjustment-lines-entry tbody tr[data-testid]'),
    date: page.locator('#stock-adjustment-date'),
    reason: page.locator('#stock-adjustment-reason'),
    leftOut: page.locator('#stock-adjustment-left-out'),
    review: page.locator('#stock-adjustment-review'),
    confirm: page.locator('#stock-adjustment-submit'),
  });
  const line = (page: Page, index: number) => ({
    row: page.locator(`[data-testid="adjustment-line-${index}"]`),
    from: page.locator(`[data-testid="adjustment-line-count-${index}"]`),
    review: page.locator(`[data-testid="adjustment-line-review-${index}"]`),
    direction: page.locator(`#adjustment-line-direction-${index}`),
    quantity: page.locator(`#adjustment-line-quantity-${index}`),
    unit: page.locator(`#adjustment-line-unit-${index} option:checked`),
    problems: page.locator(`[data-testid="adjustment-line-problems-${index}"]`),
  });
  const searchFor = async (page: Page, text: string) => {
    await page.locator('#stocktake-item-search').fill(text);
    await page.locator('#stocktake-item-search-submit').click();
  };

  test('Journey J2.2: a Supply Officer chooses the Items ยังไม่ได้ปรับยอด of a Round, confirms the Stock Adjustment filled in from their counts, and follows its link back to an Item that is ปรับยอดแล้ว', async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    const { figure, filter, itemNames, boxes, chosen, adjust, entry, lines, date, reason, leftOut, review, confirm } = partsOf(page);
    const [short, over] = [await itemNamed('กระดาษ ก'), await itemNamed('กระดาษ ข')];
    // Counted on two days, both before today: the later is the date the form takes.
    await stack!.pool.query(`UPDATE stocktake_items SET joined_at = joined_at - interval '4 days' WHERE id = ANY($1::uuid[])`, [[short.id, over.id]]);
    await stack!.pool.query(
      `UPDATE stocktake_count_revisions SET counted_at = counted_at - CASE WHEN stocktake_item_id = $1 THEN interval '2 days' ELSE interval '3 days' END WHERE stocktake_item_id = ANY($2::uuid[])`,
      [short.id, [short.id, over.id]]
    );

    await loginAs(context, officerUserId);
    await page.goto(roundUrl());
    await expect(figure).toHaveText(String(5 + SPARE_COUNT));
    await expect(page.locator('dt', { hasText: 'ยังไม่ได้ปรับยอด:' })).toBeVisible();
    await searchFor(page, 'กระดาษ');
    await expect(itemNames).toHaveText(['กระดาษ ก', 'กระดาษ ข', 'กระดาษ ค', 'กระดาษ ง']);
    // One that is ตรง and one ยังไม่ได้นับ have nothing to adjust.
    await expect(boxes).toHaveCount(2);
    await expect(page.locator('#stocktake-item-list [data-testid^="stocktake-adjustment-"]')).toHaveCount(2);
    await filter.selectOption({ label: 'ยังไม่ได้ปรับยอด' });
    await expect(itemNames).toHaveText(['กระดาษ ก', 'กระดาษ ข']);
    await expect(page.locator(`[data-testid="stocktake-adjustment-${short.stock_material_id}"]`)).toHaveText('ยังไม่ได้ปรับยอด');
    await expect(chosen).toHaveText('เลือกไว้ 0 รายการ');
    await expect(adjust).toBeDisabled();
    // In the other order than the list's.
    await page.getByLabel('เลือก กระดาษ ข เพื่อปรับยอดวัสดุ').click();
    await page.getByLabel('เลือก กระดาษ ก เพื่อปรับยอดวัสดุ').click();
    await expect(chosen).toHaveText('เลือกไว้ 2 รายการ');
    await expectNoSidewaysScroll(page);
    await adjust.click();

    await expect(page).toHaveURL(formUrl());
    await expect(entry).toBeVisible();
    await expect(page.getByText('กำลังโหลดผลการนับ')).toHaveCount(0);
    await expect(page.locator('#stock-adjustment-from-round')).toHaveText(`จากผลการนับ ${ROUND}`);
    await expect(leftOut).toHaveCount(0);
    await expect(date).toHaveValue(daysAgo(2));
    await expect(reason).toHaveValue(`ผลตรวจนับ ${ROUND}`);
    await expect(lines).toHaveCount(2);
    for (const [index, name, difference, direction, quantity] of [
      [0, 'กระดาษ ก', 'ขาด 2 รีม', 'DECREASE', '2'],
      [1, 'กระดาษ ข', 'เกิน 1.5 รีม', 'INCREASE', '1.5'],
    ] as const) {
      const filled = line(page, index);
      await expect(filled.row).toContainText(name);
      await expect(filled.row).toContainText('คงเหลือ 20 รีม');
      await expect(filled.from).toHaveText(`จากผลการนับ: ${difference}`);
      await expect(filled.direction).toHaveValue(direction);
      await expect(filled.quantity).toHaveValue(quantity);
      await expect(filled.unit).toHaveText('รีม');
      // Its 20 รีม were recorded today, after the day the count now has (#414).
      await expect(filled.review).toHaveText(TO_REVIEW);
    }
    await expectNoSidewaysScroll(page);
    // Nor does the box of the lines, "ลบ" at its end.
    expect(await page.locator('#stock-adjustment-lines-box').evaluate((box) => box.scrollWidth <= box.clientWidth)).toBe(true);

    await review.click();
    await expect(page.locator('#stock-adjustment-summary-date')).toHaveText(thai(daysAgo(2)));
    await expect(entry).toHaveCount(0);
    await expect(page.locator('[data-testid="adjustment-summary-line-0"]')).toContainText('จากผลการนับ: ขาด 2 รีม');
    // Said once more before it is confirmed, which it still may be.
    await expect(page.locator('[data-testid^="adjustment-summary-review-"]')).toHaveText([TO_REVIEW, TO_REVIEW]);
    await expectNoSidewaysScroll(page);
    await confirm.click();
    await expect(page).toHaveURL(/\/stock-adjustments\/[0-9a-f-]{36}$/);
    await expect(page.locator('#stock-adjustment-saved')).toHaveText('บันทึกการปรับยอดวัสดุแล้ว');
    const [cited, other] = [0, 1].map((position) => page.locator(`[data-testid="stock-adjustment-line-${position}-count"]`));
    await expect(cited).toHaveText(`จากผลการนับ ${ROUND}`);
    await expect(other).toHaveText(`จากผลการนับ ${ROUND}`);
    const heading = await page.getByRole('heading', { level: 1 }).innerText();
    const adjustmentUrl = page.url();

    await cited.getByRole('link').click();
    await expect(page).toHaveURL(`${roundUrl()}/items/${short.id}`);
    await expect(page.locator('#stocktake-count-result')).toHaveText('ขาด 2 รีม');
    await expect(page.locator('#stocktake-adjustment-state')).toHaveText('ปรับยอดแล้ว ลด 2 รีม');
    const listed = page.locator('#stocktake-item-adjustments li');
    const numberLine = heading.replace('ปรับยอดวัสดุ ', '');
    await expect(listed).toHaveText([`${numberLine}วันที่ปรับยอด ${thai(daysAgo(2))} · ลด 2 รีม`]);
    await expect(listed.getByRole('link')).toHaveAttribute('href', new URL(adjustmentUrl).pathname);
    await expectNoSidewaysScroll(page);

    await page.locator('#back-stocktake-round-link').click();
    await expect(page).toHaveURL(roundUrl());
    await expect(figure).toHaveText(String(3 + SPARE_COUNT));
    await filter.selectOption({ label: 'ปรับยอดแล้ว' });
    await expect(page).toHaveURL(/\?adjustment=adjusted$/);
    await expect(itemNames).toHaveText(['กระดาษ ก', 'กระดาษ ข']);
    await expect(page.locator(`[data-testid="stocktake-adjustment-${over.stock_material_id}"]`)).toHaveText('ปรับยอดแล้ว เพิ่ม 1.5 รีม');
    // Neither is offered again.
    await expect(boxes).toHaveCount(0);
    await expect(page.locator('#stocktake-adjust-choice')).toHaveCount(0);
    await expectNoSidewaysScroll(page);
    await page.locator('#back-stocktake-round-list-link').click();
    await expect(page).toHaveURL(`${targetBaseUrl}/stocktake-rounds`);
    await expect(page.locator(`[data-testid="stocktake-round-row-${roundId}"]`)).toContainText(`ยังไม่ได้ปรับยอด ${3 + SPARE_COUNT}`);
    await expectNoSidewaysScroll(page);
  });

  test('Journey F014-T6.1: the choice stays from page to page and stops above 200, an Item adjusted elsewhere leaves it or is named on the form, whose counts are read again, a citation refused is told on its line in Thai, and both pages say when the count was replaced or voided', async ({
    page,
    context,
  }) => {
    test.setTimeout(240_000);
    const { figure, filter, itemNames, boxes, chosen, choosePage, clear, adjust, tooMany, entry, lines, date, reason, leftOut, review, confirm } = partsOf(page);
    const next = page.locator('#stocktake-item-next');
    const pens = { a: await itemNamed('ปากกา ก'), b: await itemNamed('ปากกา ข'), c: await itemNamed('ปากกา ค') };
    const countOf = async (itemId: string): Promise<string> =>
      (await stack!.pool.query('SELECT id FROM stocktake_count_revisions WHERE stocktake_item_id = $1 ORDER BY revision_number DESC LIMIT 1', [itemId])).rows[0].id;

    // A holder of material:view alone sees what is adjusted, and no choice.
    await loginAs(context, adminUserId);
    await page.goto(`${roundUrl()}?search=ปากกา`);
    await expect(page.locator(`[data-testid="stocktake-adjustment-${pens.a.stock_material_id}"]`)).toHaveText('ยังไม่ได้ปรับยอด');
    await expect(figure).toHaveText(String(3 + SPARE_COUNT));
    await expect(boxes).toHaveCount(0);
    await expect(page.locator('#stocktake-adjust-choice')).toHaveCount(0);

    // Across pages, searches and filters; 201 are one too many.
    await switchActor(page, context, officerUserId);
    await page.goto(`${roundUrl()}?search=ปากกา`);
    await expect(boxes).toHaveCount(3);
    await choosePage.click();
    await expect(chosen).toHaveText('เลือกไว้ 3 รายการ');
    await boxes.first().click();
    await expect(chosen).toHaveText('เลือกไว้ 2 รายการ');
    // Beside Items with nothing to adjust too.
    await searchFor(page, 'กระดาษ ค');
    await expect(itemNames).toHaveText(['กระดาษ ค']);
    await expect(chosen).toHaveText('เลือกไว้ 2 รายการ');
    await clear.click();
    await expect(page.locator('#stocktake-adjust-choice')).toHaveCount(0);
    await searchFor(page, 'อะไหล่');
    await expect(chosen).toHaveText('เลือกไว้ 0 รายการ');
    await expect(clear).toBeDisabled();
    await expect(itemNames).toHaveCount(25);
    for (let shown = 25; shown <= 200; shown += 25) {
      await expect(itemNames.first()).toHaveText(`อะไหล่ ${String(shown - 24).padStart(3, '0')}`);
      await choosePage.click();
      await expect(chosen).toHaveText(`เลือกไว้ ${shown} รายการ`);
      await next.click();
    }
    await expect(itemNames).toHaveText(['อะไหล่ 201']);
    await expect(adjust).toBeEnabled();
    await expect(tooMany).toHaveCount(0);
    await boxes.click();
    await expect(chosen).toHaveText('เลือกไว้ 201 รายการ');
    await expect(adjust).toBeDisabled();
    await expect(tooMany).toHaveText('เลือกได้ไม่เกิน 200 รายการต่อครั้ง');
    await expectNoSidewaysScroll(page);
    await boxes.click();
    await expect(adjust).toBeEnabled();
    // One of them has a Stock Movement recorded after its count: a Movement to Review (#414).
    await adjustments.record(
      officerUserId,
      { adjustment_date: bangkokToday(), reason: 'พบเพิ่ม', lines: [{ stock_material_id: (await itemNamed('อะไหล่ 200')).stock_material_id, unit_id: reamId, direction: 'INCREASE', quantity: '1', count_revision_id: null }] },
      retry()
    );
    // 200 of them are asked for at once.
    await adjust.click();
    await expect(lines).toHaveCount(200);
    await expect(line(page, 199).row).toContainText('อะไหล่ 200');
    // That line alone says so.
    await expect(line(page, 199).review).toHaveText(TO_REVIEW);
    await expect(page.locator('[data-testid^="adjustment-line-review-"]')).toHaveCount(1);

    // A reload of the Round's page forgets the choice; so does an Item that a read shows ปรับยอดแล้ว.
    await page.goto(`${roundUrl()}?search=ปากกา`);
    await choosePage.click();
    await expect(chosen).toHaveText('เลือกไว้ 3 รายการ');
    await page.reload();
    await expect(chosen).toHaveText('เลือกไว้ 0 รายการ');
    await choosePage.click();
    await adjusted(pens.a.stock_material_id, '3', await countOf(pens.a.id));
    await readAgain(page);
    await expect(chosen).toHaveText('เลือกไว้ 2 รายการ');
    await expect(boxes).toHaveCount(2);

    // One adjusted between the last read and the form: the form waits for the counts, and names it.
    const { stock_adjustment_id: elsewhere } = await adjusted(pens.b.stock_material_id, '1', await countOf(pens.b.id));
    const failing = await holdRead(page, countsRead);
    await adjust.click();
    await expect(page.getByRole('status')).toHaveText('กำลังโหลดผลการนับ...');
    await twoFrames(page);
    await expect(entry).toHaveCount(0);
    await failing.fail(500);
    await expect(page.locator('#stock-adjustment-counts-error')).toContainText('เกิดข้อผิดพลาดในการโหลดผลการนับ');
    await expect(entry).toHaveCount(0);
    await page.locator('#stock-adjustment-counts-retry').click();
    await expect(leftOut).toHaveText('รายการที่เลือกซึ่งไม่มีผลการนับที่ยังไม่ได้ปรับยอดแล้ว จึงไม่ได้กรอกให้: ปากกา ข');
    await expect(lines).toHaveCount(1);
    await expect(line(page, 0).from).toHaveText('จากผลการนับ: ขาด 5 รีม');

    // Everything may be changed and a line of no count added; a reload reads the counts again and drops it all.
    await reason.fill('แก้เหตุผลเอง');
    await line(page, 0).quantity.fill('4');
    await page.locator('#stock-adjustment-stock-material-search').fill('กระดาษ ค');
    await page.locator('#stock-adjustment-stock-material-search-submit').click();
    await page.locator('#stock-adjustment-stock-material-choices button').click();
    await expect(lines).toHaveCount(2);
    await expect(line(page, 1).from).toHaveCount(0);
    const second = await counted(pens.c.id, '14', await countOf(pens.c.id));
    await page.reload();
    await expect(line(page, 0).from).toHaveText('จากผลการนับ: ขาด 6 รีม');
    // Nothing was recorded after this count (#414).
    await expect(line(page, 0).review).toHaveCount(0);
    await expect(line(page, 0).quantity).toHaveValue('6');
    await expect(lines).toHaveCount(1);
    await expect(reason).toHaveValue(`ผลตรวจนับ ${ROUND}`);
    await expect(date).toHaveValue(bangkokToday());

    // So does opening it again for the same Item, without a reload.
    const openAgain = async () => {
      await page.locator('#stock-adjustment-from-round').getByRole('link').click();
      await expect(page).toHaveURL(roundUrl());
      await searchFor(page, 'ปากกา ค');
      await expect(itemNames).toHaveText(['ปากกา ค']);
      await page.getByLabel('เลือก ปากกา ค เพื่อปรับยอดวัสดุ').click();
      await adjust.click();
    };
    await openAgain();
    await expect(line(page, 0).quantity).toHaveValue('6');
    await expect(leftOut).toHaveCount(0);
    const between = await counted(pens.c.id, '13.5', second);
    await openAgain();
    await expect(line(page, 0).quantity).toHaveValue('6.5');

    // Counted again while the form is open: refused on its line, with what the count is now, in the summary and the entry.
    const third = await counted(pens.c.id, '13', between);
    await review.click();
    await confirm.click();
    const REPLACED = 'ผลการนับที่อ้างถึงถูกนับซ้ำแล้ว (ผลการนับขณะนี้: ขาด 7 รีม) ให้ลบรายการนี้ หากยังต้องปรับยอด ให้เลือกใหม่จากรอบตรวจนับวัสดุ';
    const inSummary = page.locator('[data-testid="adjustment-summary-problems-0"]');
    await expect(inSummary).toHaveText(REPLACED);
    await expect(page.locator('[data-testid="adjustment-summary-review-0"]')).toHaveCount(0);
    await expectThaiAlone(inSummary);
    await page.getByRole('button', { name: 'แก้ไข', exact: true }).click();
    await expect(line(page, 0).problems).toHaveText(REPLACED);

    // The other reasons read in Thai too, one that names a Stock Adjustment with its link.
    let problem: RefusalProblem;
    const saves = (url: URL) => url.pathname === '/stock-adjustments';
    await page.route(saves, (route) =>
      route.request().method() === 'POST' ? route.fulfill({ status: 409, json: { statusCode: 409, code: 'NOT_ADJUSTABLE', message: 'refused', problems: [problem] } }) : route.fallback()
    );
    const at = { field: 'lines[0].count_revision_id', message: 'refused' };
    const now = { count_difference: '-7', base_unit: { name: 'รีม' } };
    const again = 'ให้ลบรายการนี้ หากยังต้องปรับยอด ให้เลือกใหม่จากรอบตรวจนับวัสดุ';
    for (const [refusal, text] of [
      [{ ...at, code: 'UNKNOWN_COUNT' }, `ไม่พบผลการนับที่อ้างถึง ${again}`],
      [{ ...at, code: 'COUNT_OF_ANOTHER_STOCK_MATERIAL', stock_material: { name: 'ปากกา ก' } }, `ผลการนับที่อ้างถึงเป็นของ "ปากกา ก" ${again}`],
      [{ ...at, code: 'COUNT_VOIDED', current_count: now }, `ผลการนับที่อ้างถึงยกเลิกแล้ว (ผลการนับขณะนี้: ขาด 7 รีม) ${again}`],
      [{ ...at, code: 'COUNT_VOIDED', current_count: null }, `ผลการนับที่อ้างถึงยกเลิกแล้ว (ผลการนับขณะนี้: ยังไม่ได้นับ) ${again}`],
      [{ ...at, code: 'COUNT_WITHOUT_DIFFERENCE' }, 'ผลการนับที่อ้างถึงตรง ไม่มีผลต่างให้ปรับยอด ให้ลบรายการนี้'],
      [
        { ...at, code: 'COUNT_ALREADY_CITED', in_effect_stock_adjustment: { stock_adjustment_id: elsewhere, adjustment_number: '9' } },
        'ผลการนับที่อ้างถึงปรับยอดแล้ว ให้ลบรายการนี้ (เลขที่ปรับยอด 9)',
      ],
    ] as [RefusalProblem, string][]) {
      problem = refusal;
      await review.click();
      await confirm.click();
      await expect(inSummary).toHaveText(text);
      await page.getByRole('button', { name: 'แก้ไข', exact: true }).click();
    }
    await expect(line(page, 0).problems.getByRole('link')).toHaveAttribute('href', `/stock-adjustments/${elsewhere}`);
    await page.unroute(saves);

    // With none left to adjust the form opens empty, as from the list, and says so.
    const { stock_adjustment_id: citing } = await adjusted(pens.c.stock_material_id, '7', third);
    await page.reload();
    await expect(leftOut).toContainText('จึงไม่ได้กรอกให้: ปากกา ค');
    await expect(lines).toHaveCount(0);
    await expect(reason).toHaveValue('');
    await expect(date).toHaveValue(bangkokToday());
    // A session that ended goes to the sign-in, whichever read says so.
    const ended = await holdRead(page, countsRead);
    await page.reload();
    await ended.fail(401);
    await expect(page).toHaveURL(`${targetBaseUrl}/login`);

    // Both pages say that the count was replaced or voided since; a voided Stock Adjustment stays listed, struck through.
    const fourth = await counted(pens.c.id, '13', third);
    const citedOnPage = page.locator('[data-testid="stock-adjustment-line-0-count"]');
    await page.goto(`${targetBaseUrl}/stock-adjustments/${citing}`);
    await expect(citedOnPage).toHaveText(`จากผลการนับ ${ROUND}ผลการนับที่อ้างถึงถูกนับซ้ำแล้ว`);
    await citedOnPage.getByRole('link').click();
    const listed = page.locator('#stocktake-item-adjustments li');
    await expect(page.locator('#stocktake-count-result')).toHaveText('ตรง');
    await expect(page.locator('#stocktake-adjustment-state')).toHaveCount(0);
    await expect(listed).toContainText('ผลการนับที่อ้างถึงถูกนับซ้ำแล้ว');
    await counts.correct(adminUserId, roundId, pens.c.id, { count_revision_id: fourth, reason: 'กรอกผิดรายการ' }, retry());
    await readAgain(page);
    await expect(page.locator('#stocktake-adjustment-state')).toHaveText('ปรับยอดแล้ว ลด 7 รีม');
    await expect(listed).not.toContainText('ผลการนับที่อ้างถึง');
    await counts.correct(adminUserId, roundId, pens.c.id, { count_revision_id: third, reason: 'กรอกผิดรายการ' }, retry());
    await readAgain(page);
    await expect(page.locator('#stocktake-adjustment-state')).toHaveText('ยังไม่ได้ปรับยอด');
    await expect(listed).toContainText('ผลการนับที่อ้างถึงยกเลิกแล้ว');
    await expect(listed.getByText('ยกเลิกแล้ว', { exact: true })).toHaveCount(0);
    await expect(listed.locator('div').first()).not.toHaveCSS('text-decoration-line', 'line-through');
    await adjustments.void(officerUserId, citing, { expected_version: 1, reason: 'ปรับจากผลที่ผิด' }, retry());
    await readAgain(page);
    await expect(listed.getByText('ยกเลิกแล้ว', { exact: true })).toBeVisible();
    await expect(listed.locator('div').first()).toHaveCSS('text-decoration-line', 'line-through');
    await page.goto(`${targetBaseUrl}/stock-adjustments/${citing}`);
    await expect(citedOnPage).toHaveText(`จากผลการนับ ${ROUND}ผลการนับที่อ้างถึงยกเลิกแล้ว`);

    // A save takes what was said of the count before it away at once, whatever becomes of the read after it.
    await page.goto(`${roundUrl()}/items/${pens.b.id}?adjustment=adjusted`);
    await expect(page.locator('#stocktake-adjustment-state')).toHaveText('ปรับยอดแล้ว ลด 1 รีม');
    await page.locator('#stocktake-recount-action').click();
    await page.locator('#stocktake-count-quantity').fill('12');
    const afterCount = await holdRead(page, new RegExp(`/items/${pens.b.id}$`));
    await page.locator('#stocktake-count-submit').click();
    await expect(page.locator('#stocktake-physical-quantity')).toHaveText('12 รีม');
    await expect(page.locator('#stocktake-adjustment-state')).toHaveCount(0);
    await expect(listed).toHaveCount(0);
    await afterCount.release();
    await expect(page.locator('#stocktake-adjustment-state')).toHaveText('ยังไม่ได้ปรับยอด');
    await expect(listed).toContainText('ผลการนับที่อ้างถึงถูกนับซ้ำแล้ว');

    // The filter stays in the way back, and the Count Sheet names it.
    const printCount = await countPrints(page);
    await page.locator('#back-stocktake-round-link').click();
    await expect(page).toHaveURL(/\?adjustment=adjusted$/);
    await expect(itemNames).toHaveText(['กระดาษ ก', 'กระดาษ ข', 'ปากกา ก']);
    await page.reload();
    await expect(filter).toHaveValue('adjusted');
    await page.locator('#stocktake-count-sheet-print').click();
    await expect.poll(printCount).toBe(1);
    await expect(page.locator('#stocktake-count-sheet-filters')).toHaveText('ตัวกรอง ปรับยอดวัสดุ: ปรับยอดแล้ว · จำนวน 3 รายการ');

    // What is next is not narrowed by it: an Item Not Counted has nothing to adjust, and the last one leaves none.
    await page.goto(`${roundUrl()}/items/${(await itemNamed('กระดาษ ง')).id}?adjustment=adjusted`);
    await page.locator('#stocktake-count-quantity').fill('20');
    await expect(page.locator('#stocktake-item-adjustments')).toHaveCount(0);
    await page.locator('#stocktake-count-submit').click();
    await expect(page.locator('#stocktake-none-left')).toHaveText('บันทึกแล้ว ไม่มีรายการที่ยังไม่ได้นับเหลือแล้ว');

    // A Closed Round's counts are adjusted too.
    await closeBeside(roundId);
    await page.goto(`${roundUrl()}?search=ปากกา`);
    await expect(page.locator('#stocktake-round-state')).toHaveText('ปิดรอบแล้ว');
    await choosePage.click();
    await adjust.click();
    await expect(lines).toHaveCount(2);

    // One who may not record it, at the same address with the same choice, has the form refused and no count read.
    await switchActor(page, context, adminUserId);
    await page.goBack();
    await expect(page).toHaveURL(formUrl());
    const countReads: string[] = [];
    page.on('request', (request) => {
      if (countsRead.test(request.url())) {
        countReads.push(request.url());
      }
    });
    await page.reload();
    await expect(page.locator('#stock-adjustment-forbidden')).toBeVisible();
    await twoFrames(page);
    expect(countReads).toEqual([]);
    // Nor with none chosen: from another page, as going to the same address again keeps the choice.
    await page.goto('about:blank');
    await page.goto(formUrl());
    await expect(page.locator('#stock-adjustment-forbidden')).toBeVisible();
    await expect(entry).toHaveCount(0);

    // Without a count, the form and the page of a Stock Adjustment say nothing of one.
    await switchActor(page, context, officerUserId);
    await page.goto(formUrl());
    await expect(entry).toBeVisible();
    await expect(page.locator('#stock-adjustment-from-round')).toHaveCount(0);
    await expect(page.locator('#stock-adjustment-counts-error')).toHaveCount(0);
    const { stock_adjustment_id: uncited } = await adjusted((await itemNamed('กระดาษ ค')).stock_material_id, '1', null);
    await page.goto(`${targetBaseUrl}/stock-adjustments/${uncited}`);
    await expect(page.locator('[data-testid="stock-adjustment-line-0"]')).toBeVisible();
    await expect(citedOnPage).toHaveCount(0);
  });
});
