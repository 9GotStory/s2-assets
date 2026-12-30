import { test, expect, type Page } from '@playwright/test';
import { actorSwitch } from './support/actors.ts';
import { holdRead } from './support/held-read.ts';
import { startJourneyStack, type JourneyStack } from './support/journey-stack.ts';
import { materialRecords, materialsHandedOut } from './support/material-records.ts';
import { expectNoSidewaysScroll, readAgain, twoFrames } from './support/page-state.ts';
import { countPrints } from './support/print.ts';
import { bangkokToday, daysAgo, retry, thai } from './support/refusal-journey.ts';
import { CatalogListService } from '../../../api/src/services/catalog-list.service.ts';
import { StockAdjustmentService } from '../../../api/src/services/stock-adjustment.service.ts';
import { StocktakeCountService } from '../../../api/src/services/stocktake-count.service.ts';
import { StocktakeRoundService } from '../../../api/src/services/stocktake-round.service.ts';

// F014-T5 (#397 SQ2): the Movements to Review of a count, in a Round of this file's own.
test.describe.serial('Movements to Review: Real SPA -> Composed API -> PostgreSQL (Seam B)', () => {
  let stack: JourneyStack | undefined;
  let targetBaseUrl: string;
  let sessionService: JourneyStack['sessionService'];

  let officerUserId: string;
  let adminUserId: string;
  let readerUserId: string;

  let units: { ream: string; pack: string };
  let roundId: string;
  let counts: StocktakeCountService;
  let adjustments: StockAdjustmentService;
  let records: ReturnType<typeof materialRecords>;

  test.beforeAll(async () => {
    test.setTimeout(120_000);
    stack = await startJourneyStack();
    const { pool: db } = stack;
    ({ sessionService, baseUrl: targetBaseUrl } = stack);
    officerUserId = await stack.createUser('officer_review', 'SUPPLY_OFFICER');
    adminUserId = await stack.createUser('admin_review', 'ADMINISTRATOR');
    readerUserId = await stack.createUser('reader_review', 'READ_ONLY');
    counts = new StocktakeCountService({ db });
    adjustments = new StockAdjustmentService({ db });

    const lists = new CatalogListService({ db });
    const unitNamed = async (name: string) => (await lists.add(officerUserId, 'unit', { name }, retry())).id;
    units = { ream: await unitNamed('รีม'), pack: await unitNamed('ห่อ') };
    records = materialRecords({ pool: db, officerUserId, requesterUserId: officerUserId, reamId: units.ream, packId: units.pack });
    for (const name of ['กระดาษ ก', 'กระดาษ ข', 'กระดาษ ค', 'กระดาษ ง']) {
      await records.holding(await records.inReams(name), '20');
    }
    roundId = (await new StocktakeRoundService({ db }).open(officerUserId, { name: 'รอบที่มีรายการมาทีหลัง', fiscal_year: 2570 }, retry())).stocktake_round_id;
  });

  test.afterAll(() => stack?.close());

  const { loginAs, switchActor } = actorSwitch(() => sessionService, () => targetBaseUrl);

  // #392 Q19: the pages are used on a phone.
  test.use({ viewport: { width: 390, height: 844 } });

  const itemNamed = async (name: string): Promise<{ id: string; stock_material_id: string }> =>
    (await stack!.pool.query('SELECT id, stock_material_id FROM stocktake_items WHERE stocktake_round_id = $1 AND name = $2', [roundId, name])).rows[0];
  const roundUrl = () => `${targetBaseUrl}/stocktake-rounds/${roundId}`;
  const urlOf = (itemId: string) => `${roundUrl()}/items/${itemId}`;
  // `quantity` รีม of `material` handed out today to a Material Request.
  const handedOut = async (material: string, quantity: string) => {
    const { id: requestable } = await records.requestable(`เบิก ${quantity} รีม`, false, [material]);
    return materialsHandedOut({ pool: stack!.pool, officerUserId, records })(requestable, quantity, [[material, quantity]], bangkokToday());
  };
  // A Stock Adjustment of `date` taking `quantity` รีม off `material`.
  const adjusted = (material: string, quantity: string, date: string) =>
    adjustments.record(officerUserId, { adjustment_date: date, reason: 'ปรับตามใบเบิกเก่า', lines: [{ stock_material_id: material, unit_id: units.ream, direction: 'DECREASE', quantity }] }, retry());

  const partsOf = (page: Page) => ({
    recount: page.locator('#stocktake-recount-action'),
    quantity: page.locator('#stocktake-count-quantity'),
    submit: page.locator('#stocktake-count-submit'),
    physical: page.locator('#stocktake-physical-quantity'),
    expected: page.locator('#stocktake-expected-quantity'),
    result: page.locator('#stocktake-count-result'),
    review: page.locator('#stocktake-movements-to-review'),
    movements: page.locator('#stocktake-movements-to-review li'),
    sum: page.locator('#stocktake-movements-to-review-sum'),
    figure: page.locator('#stocktake-round-movement-to-review-count'),
    toReviewFilter: page.locator('#stocktake-item-review-filter'),
    itemNames: page.locator('#stocktake-item-list > li a'),
  });
  const MARK = 'รายการเคลื่อนไหวที่ต้องตรวจสอบ';

  test('Journey J2.1: a Supply Officer counts an Item ขาด, a Material Issue recorded after the count is shown with it to review, and a Recount, whose form outlives a failed check of the session, ends the mark and leaves the Item ขาด', async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    const { recount, quantity, submit, physical, expected, result, review, movements, sum, figure } = partsOf(page);
    const { id: item, stock_material_id: material } = await itemNamed('กระดาษ ก');
    const row = page.locator(`[data-testid="stocktake-item-${material}"]`);
    await loginAs(context, officerUserId);
    await page.goto(urlOf(item));
    await quantity.fill('18');
    await submit.click();
    // On to the next one by name, whose page is left for that of the Item counted.
    await expect(page.locator('#stocktake-item-name')).toHaveText('กระดาษ ข');
    await page.locator('#stocktake-just-counted a').click();
    await expect(result).toHaveText('ขาด 2 รีม');
    await expect(review).toHaveCount(0);

    const { issueNumber, issueId } = await handedOut(material, '5');
    await readAgain(page);
    await expect(review.getByRole('heading', { level: 2, name: MARK })).toBeVisible();
    await expect(movements).toHaveText([new RegExp(`^จ่ายวัสดุวันเดียวกับที่นับเลขที่จ่าย ${issueNumber}วันที่มีผล: ${thai(bangkokToday())}วันที่บันทึก: .+ \\d\\d:\\d\\dจำนวน: -5 รีม$`)]);
    await expect(sum).toHaveText('รวม: -5 รีม');
    // Under the current count, the sum last.
    await expect(page.locator('#stocktake-current-count + #stocktake-movements-to-review > ul + #stocktake-movements-to-review-sum')).toBeVisible();
    const { rows } = await stack!.pool.query('SELECT recorded_at FROM material_issues WHERE id = $1', [issueId]);
    await expect(movements.locator('time').last()).toHaveAttribute('datetime', rows[0].recorded_at.toISOString());
    // The count itself is as it was.
    await expect(physical).toHaveText('18 รีม');
    await expect(expected).toHaveText('20 รีม');
    await expect(result).toHaveText('ขาด 2 รีม');
    await expectNoSidewaysScroll(page);

    // The Round and the Round list say so.
    await page.locator('#back-stocktake-round-link').click();
    await expect(page).toHaveURL(roundUrl());
    await expect(row).toContainText(MARK);
    await expect(page.locator('#stocktake-item-list > li', { hasText: MARK })).toHaveCount(1);
    await expect(figure).toHaveText('1');
    await expect(page.locator('dt', { hasText: 'มีรายการเคลื่อนไหวที่ต้องตรวจสอบ:' })).toBeVisible();
    await expectNoSidewaysScroll(page);
    await page.locator('#back-stocktake-round-list-link').click();
    await expect(page).toHaveURL(`${targetBaseUrl}/stocktake-rounds`);
    const listed = page.locator(`[data-testid="stocktake-round-row-${roundId}"]`);
    await expect(listed).toContainText('มีผลต่าง 1 · มีรายการเคลื่อนไหวที่ต้องตรวจสอบ 1');
    await expectNoSidewaysScroll(page);

    // The Recount: a check of the session that fails takes no form away with what is typed in it.
    await page.goto(urlOf(item));
    await recount.click();
    await quantity.fill('12');
    const session = await holdRead(page, /\/auth\/session-check$/);
    await readAgain(page);
    await session.fail(500);
    await twoFrames(page);
    await expect(quantity).toHaveValue('12');
    await submit.click();
    await expect(physical).toHaveText('12 รีม');
    await expect(expected).toHaveText('15 รีม');
    await expect(result).toHaveText('ขาด 3 รีม');
    await expect(review).toHaveCount(0);

    await page.locator('#back-stocktake-round-link').click();
    await expect(page).toHaveURL(roundUrl());
    await expect(row).toContainText('ขาด 3 รีม');
    await expect(row).not.toContainText(MARK);
    await expect(figure).toHaveText('0');
    await page.locator('#back-stocktake-round-list-link').click();
    await expect(page).toHaveURL(`${targetBaseUrl}/stocktake-rounds`);
    await expect(listed).toContainText('มีผลต่าง 1 · มีรายการเคลื่อนไหวที่ต้องตรวจสอบ 0');
  });

  test('Journey F014-T5.1: a reader reaches the records behind the Movements to Review their grants allow, a count or a void saved takes the list away before the page is read again, and the filter keeps the Items to review alone', async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    const { recount, quantity, submit, physical, review, movements, sum, figure, toReviewFilter, itemNames } = partsOf(page);
    const { id: item, stock_material_id: material } = await itemNamed('กระดาษ ข');
    const { id: other } = await itemNamed('กระดาษ ค');
    await counts.record(officerUserId, roundId, item, { quantity: '20', unit_id: units.ream, expected_count_id: null }, retry());
    await counts.record(officerUserId, roundId, other, { quantity: '20', unit_id: units.ream, expected_count_id: null }, retry());
    const { issueId, issueNumber } = await handedOut(material, '4');
    const backdated = await adjusted(material, '1.5', daysAgo(3));
    const { version } = (await stack!.pool.query('SELECT version FROM stock_adjustments WHERE id = $1', [backdated.stock_adjustment_id])).rows[0];
    await adjustments.void(adminUserId, backdated.stock_adjustment_id, { expected_version: version, reason: 'ปรับผิดรายการ' }, retry());

    // Oldest first, a Reversal under the record it takes back; a Material Issue is linked for a holder of
    // material-request:view alone.
    const adjustmentLine = `เลขที่ปรับยอด ${backdated.adjustment_number}`;
    const rows = [
      new RegExp(`^ปรับยอดวัสดุย้อนหลัง${adjustmentLine}วันที่มีผล: ${thai(daysAgo(3))}วันที่บันทึก: .+จำนวน: -1.5 รีม$`),
      new RegExp(`^กลับรายการย้อนหลัง${adjustmentLine}วันที่มีผล: ${thai(daysAgo(3))}วันที่บันทึก: .+จำนวน: 1.5 รีม$`),
      new RegExp(`^จ่ายวัสดุวันเดียวกับที่นับเลขที่จ่าย ${issueNumber}วันที่มีผล: ${thai(bangkokToday())}วันที่บันทึก: .+จำนวน: -4 รีม$`),
    ];
    await loginAs(context, readerUserId);
    await page.goto(urlOf(item));
    await expect(movements).toHaveText(rows);
    await expect(sum).toHaveText('รวม: -4 รีม');
    await expect(movements.locator('a')).toHaveText([adjustmentLine, adjustmentLine]);
    await movements.locator('a').first().click();
    await expect(page).toHaveURL(`${targetBaseUrl}/stock-adjustments/${backdated.stock_adjustment_id}`);

    await switchActor(page, context, officerUserId);
    await page.goto(urlOf(item));
    await expect(movements.locator('a')).toHaveText([adjustmentLine, adjustmentLine, `เลขที่จ่าย ${issueNumber}`]);
    await expect(movements.locator('a').last()).toHaveAttribute('href', `/material-issues/${issueId}`);

    // A read refused takes them away with the rest of the page; one that fails otherwise leaves them.
    const itemRead = new RegExp(`/items/${item}$`);
    const failing = await holdRead(page, itemRead);
    await readAgain(page);
    await failing.fail(500);
    await expect(page.locator('#stocktake-item-page-error')).toContainText('เกิดข้อผิดพลาดในการโหลดรายการตรวจนับ');
    await expect(movements).toHaveCount(3);
    const refusing = await holdRead(page, itemRead);
    await readAgain(page);
    await refusing.fail(403);
    await expect(page.locator('#stocktake-item-page-error')).toContainText('403 Forbidden');
    await expect(review).toHaveCount(0);

    // The filter, which the Item's page and the way back keep, and which the Count Sheet names.
    const printCount = await countPrints(page);
    const session = await holdRead(page, /\/auth\/session-check$/);
    await page.goto(roundUrl());
    await expect(itemNames).toHaveCount(4);
    // The Round's actions wait for the session's CSRF token.
    await twoFrames(page);
    await expect(page.locator('#stocktake-round-actions')).toHaveCount(0);
    await session.release();
    await expect(page.locator('#stocktake-round-actions')).toBeVisible();
    await expect(toReviewFilter).not.toBeChecked();
    await expect(figure).toHaveText('1');
    await page.getByLabel(MARK, { exact: true }).click();
    await expect(page).toHaveURL(/\?movement_to_review=true$/);
    await expect(itemNames).toHaveText(['กระดาษ ข']);
    await page.locator('#stocktake-count-sheet-print').click();
    await expect.poll(printCount).toBe(1);
    await expect(page.locator('#stocktake-count-sheet-filters')).toHaveText(`ตัวกรอง ${MARK} · จำนวน 1 รายการ`);
    await page.reload();
    await expect(toReviewFilter).toBeChecked();
    await itemNames.click();
    await expect(movements).toHaveCount(3);

    // A Recount takes the list away at once, whatever becomes of the read after it.
    await recount.click();
    await quantity.fill('14');
    const afterCount = await holdRead(page, itemRead);
    await submit.click();
    await expect(physical).toHaveText('14 รีม');
    await expect(review).toHaveCount(0);
    await afterCount.release();
    await expect(page.locator('#stocktake-count-revisions > li')).toHaveCount(2);
    await expect(review).toHaveCount(0);

    // One recorded after it is of that count alone, and the void of it leaves the earlier count, with its own once read.
    await adjusted(material, '2', bangkokToday());
    await readAgain(page);
    await expect(sum).toHaveText('รวม: -2 รีม');
    await switchActor(page, context, adminUserId);
    await page.goto(`${urlOf(item)}?movement_to_review=true`);
    await expect(movements).toHaveCount(1);
    await page.locator('#stocktake-void-action').click();
    await page.locator('#stocktake-void-reason').fill('กรอกผิดรายการ');
    const afterVoid = await holdRead(page, itemRead);
    await page.locator('#stocktake-void-submit').click();
    await expect(physical).toHaveText('20 รีม');
    await expect(review).toHaveCount(0);
    await afterVoid.release();
    await expect(movements).toHaveCount(4);
    await expect(sum).toHaveText('รวม: -6 รีม');

    await page.locator('#back-stocktake-round-link').click();
    await expect(page).toHaveURL(/\?movement_to_review=true$/);
    await toReviewFilter.click();
    await expect(page).toHaveURL(roundUrl());
    await expect(itemNames).toHaveCount(4);

    // What is next is not narrowed by it, as no Item Not Counted has one: there is none left once the last is counted.
    await switchActor(page, context, officerUserId);
    const { id: last } = await itemNamed('กระดาษ ง');
    await page.goto(`${urlOf(last)}?movement_to_review=true`);
    await quantity.fill('20');
    await submit.click();
    await expect(page.locator('#stocktake-none-left')).toHaveText('บันทึกแล้ว ไม่มีรายการที่ยังไม่ได้นับเหลือแล้ว');

    // Each quantity is in the Unit under its name now, as the count above them, and not the one the Item joined with.
    await new CatalogListService({ db: stack!.pool }).rename(officerUserId, 'unit', units.ream, { expected_version: 1, name: 'รีมใหญ่' }, retry());
    await page.goto(urlOf(item));
    await expect(physical).toHaveText('20 รีมใหญ่');
    await expect(movements.last()).toContainText('จำนวน: -2 รีมใหญ่');
    await expect(sum).toHaveText('รวม: -6 รีมใหญ่');
  });
});
