import { test, expect, type Page } from '@playwright/test';
import { actorSwitch } from './support/actors.ts';
import { holdRead } from './support/held-read.ts';
import { startJourneyStack, type JourneyStack } from './support/journey-stack.ts';
import { materialRecords } from './support/material-records.ts';
import { expectThaiAlone, retry } from './support/refusal-journey.ts';
import { signOutAfterRead } from './support/sign-out.ts';
import { CatalogListService } from '../../../api/src/services/catalog-list.service.ts';
import { StockMaterialService } from '../../../api/src/services/stock-material.service.ts';
import { StocktakeCountService } from '../../../api/src/services/stocktake-count.service.ts';
import { StocktakeRoundService } from '../../../api/src/services/stocktake-round.service.ts';

// F014-T3 (#395 SQ3): the Recounts, the Count Corrections and the Base Unit of a counted Stock Material, in a Round of
// this file's own. J3.1, in material-stocktake.spec.ts, is the way that goes well.
test.describe.serial('Recount and Count Correction: Real SPA -> Composed API -> PostgreSQL (Seam B)', () => {
  let stack: JourneyStack | undefined;
  let targetBaseUrl: string;
  let sessionService: JourneyStack['sessionService'];

  let officerUserId: string;
  let staffUserId: string;
  let adminUserId: string;
  let readerUserId: string;

  let units: { ream: string; box: string };
  let roundId: string;
  let counts: StocktakeCountService;

  test.beforeAll(async () => {
    test.setTimeout(120_000);
    stack = await startJourneyStack();
    const { pool: db } = stack;
    ({ sessionService, baseUrl: targetBaseUrl } = stack);
    officerUserId = await stack.createUser('officer_recount', 'SUPPLY_OFFICER');
    staffUserId = await stack.createUser('staff_recount', 'VERIFICATION_STAFF');
    adminUserId = await stack.createUser('admin_recount', 'ADMINISTRATOR');
    readerUserId = await stack.createUser('reader_recount', 'READ_ONLY');
    counts = new StocktakeCountService({ db });

    const lists = new CatalogListService({ db });
    const catalog = new StockMaterialService({ db });
    const unitNamed = async (name: string) => (await lists.add(officerUserId, 'unit', { name }, retry())).id;
    units = { ream: await unitNamed('รีม'), box: await unitNamed('กล่อง') };
    for (const name of ['กระดาษ ก', 'กระดาษ ข', 'กระดาษ ค', 'กระดาษ ง']) {
      await catalog.create(officerUserId, { name, base_unit: { unit_id: units.ream }, alternate_units: [{ unit_id: units.box, conversion_factor: '12' }] }, retry());
    }
    // 17 รีม of the first, so that its Expected Quantity is no other figure of a count.
    const { rows } = await db.query(`SELECT id FROM stock_materials WHERE name = 'กระดาษ ก'`);
    await materialRecords({ pool: db, officerUserId, requesterUserId: officerUserId, reamId: units.ream, packId: units.box }).holding(rows[0].id, '17');
    roundId = (await new StocktakeRoundService({ db }).open(officerUserId, { name: 'รอบนับซ้ำ', fiscal_year: 2570 }, retry())).stocktake_round_id;
  });

  test.afterAll(() => stack?.close());

  const { loginAs, switchActor } = actorSwitch(() => sessionService, () => targetBaseUrl);

  // #392 Q19: the pages are used on a phone.
  test.use({ viewport: { width: 390, height: 844 } });

  const itemNamed = async (name: string): Promise<{ id: string; stock_material_id: string }> =>
    (await stack!.pool.query('SELECT id, stock_material_id FROM stocktake_items WHERE stocktake_round_id = $1 AND name = $2', [roundId, name])).rows[0];
  const urlOf = (itemId: string) => `${targetBaseUrl}/stocktake-rounds/${roundId}/items/${itemId}`;
  // Another person's write, beside the page: a count that saw `seen`, and a void of the count `id`.
  const countBeside = (itemId: string, quantity: string, seen: string | null) =>
    counts.record(staffUserId, roundId, itemId, { quantity, unit_id: units.ream, expected_count_id: seen }, retry());
  const voidBeside = (itemId: string, id: string) => counts.correct(adminUserId, roundId, itemId, { count_revision_id: id, reason: 'กรอกผิดรายการ' }, retry());
  const setState = (state: string) => stack!.pool.query('UPDATE stocktake_rounds SET state = $2 WHERE id = $1', [roundId, state]);
  const setRole = (role: string) => stack!.pool.query('UPDATE user_roles SET role_id = $2 WHERE user_id = $1', [officerUserId, role]);

  const readAgain = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
  const twoFrames = (page: Page) => page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const expectNoSidewaysScroll = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  const partsOf = (page: Page) => ({
    recount: page.locator('#stocktake-recount-action'),
    correct: page.locator('#stocktake-void-action'),
    quantity: page.locator('#stocktake-count-quantity'),
    submit: page.locator('#stocktake-count-submit'),
    refused: page.locator('[data-testid="stocktake-count-refused"]'),
    reason: page.locator('#stocktake-void-reason'),
    voidSubmit: page.locator('#stocktake-void-submit'),
    voidRefused: page.locator('[data-testid="stocktake-void-refused"]'),
    physical: page.locator('#stocktake-physical-quantity'),
    notCounted: page.locator('#stocktake-not-counted'),
    revisions: page.locator('#stocktake-count-revisions > li'),
  });

  test('Journey F014-T3.1: a Supply Officer counts an Item again and stays on it, reads in Thai why a Recount or a void is not saved, the form goes once the count it is for is no longer the current one, and each action is offered to its holders alone', async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    const { recount, correct, quantity, submit, refused, reason, voidSubmit, voidRefused, physical, notCounted, revisions } = partsOf(page);
    const { id: item } = await itemNamed('กระดาษ ก');
    // Counted at the moment it joined the Round, and recorded later.
    const { joined_at: joinedAt } = (await stack!.pool.query('SELECT joined_at FROM stocktake_items WHERE id = $1', [item])).rows[0];
    const joiningMinute = new Date(joinedAt.getTime() + 7 * 3_600_000).toISOString().slice(0, 16);
    const first = await counts.record(staffUserId, roundId, item, { quantity: '1', unit_id: units.box, counted_at: joiningMinute, note: 'ชั้นบน' }, retry());
    await loginAs(context, officerUserId);

    // The actions wait for the session's CSRF token. A Counted At carried on in the URL is for a first count alone: the
    // form for a Recount starts empty, in the Base Unit, now.
    const session = await holdRead(page, /\/auth\/session-check$/);
    await page.goto(`${urlOf(item)}?counted_at=2026-01-01T09:00`);
    await expect(physical).toHaveText('1 กล่อง (12 รีม)');
    await twoFrames(page);
    await expect(recount).toHaveCount(0);
    await expect(correct).toHaveCount(0);
    await session.release();
    await recount.click();
    await expect(voidSubmit).toHaveCount(0);
    await expect(page.getByRole('heading', { level: 3, name: 'นับซ้ำ' })).toBeVisible();
    await expect(recount).toHaveCount(0);
    await expect(correct).toHaveCount(0);
    await expect(quantity).toHaveValue('');
    await expect(page.locator('#stocktake-count-unit')).toHaveValue(units.ream);
    await expect(page.locator('#stocktake-count-note')).toHaveValue('');
    await expect(page.locator('#stocktake-count-now')).toBeVisible();
    await expect(submit).toHaveText('บันทึก');
    await expectNoSidewaysScroll(page);
    // Its cancel closes it and stays.
    await page.locator('#stocktake-count-cancel').click();
    await expect(submit).toHaveCount(0);
    await expect(physical).toHaveText('1 กล่อง (12 รีม)');
    await expect(correct).toBeVisible();

    await recount.click();
    await quantity.fill('10');
    await submit.click();
    await expect(physical).toHaveText('10 รีม');
    await expect(submit).toHaveCount(0);
    await expect(recount).toBeVisible();
    await expect(page.locator('#stocktake-item-name')).toHaveText('กระดาษ ก');
    await expect(page).toHaveURL(/counted_at=/);
    await expect(page.getByRole('heading', { level: 2, name: 'ประวัติการนับ' })).toBeVisible();
    const shown = (moment: string) => new Intl.DateTimeFormat('th-TH', { dateStyle: 'long', timeStyle: 'short', timeZone: 'Asia/Bangkok' }).format(new Date(moment));
    await expect(revisions).toHaveText([
      /^ครั้งที่ 210 รีม · ขาด 7 รีมยอดตามระบบ ณ เวลานับ: 17 รีมวันเวลาที่นับ: .+บันทึกโดย officer_recount เมื่อ /,
      `ครั้งที่ 11 กล่อง (12 รีม) · ขาด 5 รีมยอดตามระบบ ณ เวลานับ: 17 รีมวันเวลาที่นับ: ${shown(first.counted_at)}หมายเหตุ: ชั้นบนบันทึกโดย staff_recount เมื่อ ${shown(first.recorded_at)}`,
    ]);
    // To the millisecond, as the two may fall in one minute.
    const moments = page.locator('[data-testid="stocktake-count-revision-1-facts"] time');
    expect(first.counted_at).not.toBe(first.recorded_at);
    await expect(moments.nth(0)).toHaveAttribute('datetime', first.counted_at);
    await expect(moments.nth(1)).toHaveAttribute('datetime', first.recorded_at);
    await expect(page.locator('[data-testid="stocktake-count-revision-1-facts"]')).not.toHaveCSS('text-decoration-line', 'line-through');
    await expect(revisions.first()).not.toContainText('หมายเหตุ');

    // Someone else counts it again while the form is open: refused with that count, and the form goes once it is read.
    const currentId = async () => (await stack!.pool.query('SELECT id FROM stocktake_count_revisions WHERE stocktake_item_id = $1 AND NOT is_voided ORDER BY revision_number DESC LIMIT 1', [item])).rows[0].id as string;
    const second = await currentId();
    await recount.click();
    await quantity.fill('9');
    const third = await countBeside(item, '8', second);
    await submit.click();
    await expect(refused).toHaveText(/^บันทึกไม่ได้ เพราะผลการนับของรายการนี้เปลี่ยนไปแล้ว: 8 รีม บันทึกโดย staff_recount เมื่อ .+ โหลดข้อมูลล่าสุด$/);
    await page.locator('#stocktake-count-reload').click();
    await expect(physical).toHaveText('8 รีม');
    await expect(submit).toHaveCount(0);

    // What the form of a void refuses itself, and what the server does.
    await correct.click();
    await expect(recount).toHaveCount(0);
    await expect(submit).toHaveCount(0);
    await expect(page.locator('#stocktake-void-guidance')).toContainText('ผลการนับ 8 รีม นี้จะยังแสดงแบบขีดฆ่าเป็น “ยกเลิกแล้ว”');
    await reason.fill('  ');
    await voidSubmit.click();
    await expect(page.locator('[data-testid="stocktake-void-form-error"]')).toHaveText('กรุณาระบุเหตุผลที่ยกเลิก');
    await reason.fill('กรอก\u0007ผิด');
    await voidSubmit.click();
    await expect(page.locator('[data-testid="stocktake-void-problems"] li')).toHaveText(['เหตุผลที่ยกเลิกมีอักขระที่ใช้ไม่ได้']);
    await expectThaiAlone(voidRefused);
    await page.locator('#stocktake-void-cancel').click();
    await expect(voidSubmit).toHaveCount(0);

    // Someone else voids it while the form of a void is open, which leaves the count before it.
    await correct.click();
    await reason.fill('กรอกผิดรายการ');
    await voidBeside(item, third.id);
    await voidSubmit.click();
    await expect(voidRefused).toHaveText(/^ยกเลิกไม่ได้ เพราะผลการนับของรายการนี้เปลี่ยนไปแล้ว: 10 รีม บันทึกโดย officer_recount เมื่อ .+ โหลดข้อมูลล่าสุด$/);
    await page.locator('#stocktake-void-reload').click();
    await expect(physical).toHaveText('10 รีม');
    await expect(voidSubmit).toHaveCount(0);

    // Or leaves none.
    await recount.click();
    await quantity.fill('7');
    await voidBeside(item, second);
    await voidBeside(item, first.id);
    await submit.click();
    await expect(refused).toHaveText('บันทึกไม่ได้ เพราะผลการนับของรายการนี้ถูกยกเลิกไปแล้ว รายการนี้ยังไม่ได้นับ โหลดข้อมูลล่าสุด');
    await expectThaiAlone(refused);
    await page.locator('#stocktake-count-reload').click();
    await expect(notCounted).toBeVisible();
    await expect(submit).toHaveText('บันทึกและไปรายการถัดไป');
    await expect(recount).toHaveCount(0);
    await expect(correct).toHaveCount(0);
    await expect(revisions).toHaveCount(3);

    // The Round is closed while the form is open. Until T7 (#399) closes one, SQL does.
    await countBeside(item, '5', null);
    await page.reload();
    await correct.click();
    await reason.fill('กรอกผิดรายการ');
    await setState('CLOSED');
    await voidSubmit.click();
    await expect(voidRefused).toHaveText('ยกเลิกไม่ได้ เพราะรอบตรวจนับวัสดุนี้ปิดรอบแล้ว โหลดข้อมูลล่าสุด');
    await expectThaiAlone(voidRefused);
    await page.locator('#stocktake-void-reload').click();
    await expect(page.locator('#stocktake-item-round-state')).toHaveText('ปิดรอบแล้ว');
    await expect(voidSubmit).toHaveCount(0);
    await expect(recount).toHaveCount(0);
    await expect(correct).toHaveCount(0);
    await setState('OPEN');

    // The Supply Officer loses the role while the form is open: nothing is voided, and the page offers neither action.
    await page.reload();
    await correct.click();
    await reason.fill('กรอกผิดรายการ');
    await setRole('READ_ONLY');
    await voidSubmit.click();
    await expect(voidSubmit).toHaveCount(0);
    await expect(physical).toHaveText('5 รีม');
    await expect(recount).toHaveCount(0);
    await expect(correct).toHaveCount(0);

    // Changed to a role that holds the other action, the page offers that one in the form's place.
    for (const [role, action, form, other] of [
      ['VERIFICATION_STAFF', correct, voidSubmit, recount],
      ['ADMINISTRATOR', recount, submit, correct],
    ] as const) {
      await setRole('SUPPLY_OFFICER');
      await page.reload();
      await action.click();
      await expect(form).toBeVisible();
      await setRole(role);
      await readAgain(page);
      await expect(form).toHaveCount(0);
      await expect(other).toBeVisible();
      await expect(action).toHaveCount(0);
    }
    await setRole('SUPPLY_OFFICER');

    // Verification Staff count again and void nothing, the Administrator the other way round, a Read-only User neither.
    for (const [userId, recounts, corrects] of [
      [staffUserId, 1, 0],
      [adminUserId, 0, 1],
      [readerUserId, 0, 0],
    ] as const) {
      await switchActor(page, context, userId);
      await page.goto(urlOf(item));
      await expect(revisions).toHaveCount(4);
      // The actions also wait for the session's CSRF token.
      await twoFrames(page);
      await Promise.all((await page.requests()).map((request) => request.response()));
      await twoFrames(page);
      await expect(recount).toHaveCount(recounts);
      await expect(correct).toHaveCount(corrects);
    }

    // The session goes while the form is open.
    await switchActor(page, context, officerUserId);
    await page.goto(urlOf(item));
    await correct.click();
    await reason.fill('กรอกผิดรายการ');
    await signOutAfterRead(physical);
    await voidSubmit.click();
    await expect(page).toHaveURL(/\/login$/);
  });

  test('Journey F014-T3.2: a Supply Officer voids the count just saved as the last one left, counts the Item again and goes on to what is next; a void whose page cannot be read again shows it all the same', async ({ page, context }) => {
    const { recount, correct, quantity, submit, reason, voidSubmit, physical, notCounted, revisions } = partsOf(page);
    const { id: item } = await itemNamed('กระดาษ ข');
    await loginAs(context, officerUserId);
    await page.goto(urlOf(item));
    await expect(notCounted).toBeVisible();
    await expect(page.getByRole('heading', { level: 2, name: 'ประวัติการนับ' })).toHaveCount(0);
    const nextUrl = /\/next-not-counted\?/;
    await page.route(nextUrl, (route) => route.fulfill({ json: { next_item: null } }));
    await quantity.fill('3');
    await submit.click();
    const noneLeft = page.locator('#stocktake-none-left');
    await expect(noneLeft).toBeVisible();
    await expect(revisions).toHaveCount(1);
    await page.unroute(nextUrl);

    await correct.click();
    await reason.fill('กรอกผิดรายการ');
    const pageRead = await holdRead(page, new RegExp(`/items/${item}$`));
    await voidSubmit.click();
    await expect(notCounted).toBeVisible();
    await expect(noneLeft).toHaveCount(0);
    await expect(voidSubmit).toHaveCount(0);
    await expect(correct).toHaveCount(0);
    await pageRead.fail(500);
    await expect(page.locator('#stocktake-item-page-error')).toHaveText('เกิดข้อผิดพลาดในการโหลดรายการตรวจนับ ลองใหม่');
    await expect(notCounted).toBeVisible();
    await page.locator('#stocktake-item-page-retry').click();
    await expect(page.locator('[data-testid="stocktake-count-revision-1-voided"]')).toBeVisible();

    await quantity.fill('4');
    await submit.click();
    await expect(page.locator('#stocktake-item-name')).toHaveText('กระดาษ ค');
    await page.locator('#stocktake-just-counted').getByRole('link').click();
    await expect(physical).toHaveText('4 รีม');
    await expect(recount).toBeVisible();

    // One open on a count that is no longer the current one goes at the next read, saved or not.
    await recount.click();
    await quantity.fill('6');
    const { rows } = await stack!.pool.query('SELECT id FROM stocktake_count_revisions WHERE stocktake_item_id = $1 AND NOT is_voided', [item]);
    const beside = await countBeside(item, '2', rows[0].id);
    await readAgain(page);
    await expect(physical).toHaveText('2 รีม');
    await expect(submit).toHaveCount(0);
    await expect(recount).toBeVisible();
    // It stays closed when the count it was for is the current one again.
    await voidBeside(item, beside.id);
    await readAgain(page);
    await expect(physical).toHaveText('4 รีม');
    await expect(recount).toBeVisible();
    await expect(submit).toHaveCount(0);

    // So does one open while the Round is closed, and once it is open again. Until T7 (#399) closes one, SQL does.
    await recount.click();
    await expect(submit).toBeVisible();
    await setState('CLOSED');
    await readAgain(page);
    await expect(submit).toHaveCount(0);
    await setState('OPEN');
    await readAgain(page);
    await expect(recount).toBeVisible();
    await expect(submit).toHaveCount(0);
  });

  test('Journey F014-T3.4: what the page says of a count just saved, and the way to the next Item, go once someone else voids the count or the Supply Officer opens a form on it', async ({ page, context }) => {
    const { recount, quantity, submit, physical, notCounted } = partsOf(page);
    const { id: item } = await itemNamed('กระดาษ ค');
    const nextUrl = /\/next-not-counted\?/;
    const noneLeft = page.locator('#stocktake-none-left');
    const currentId = async () => (await stack!.pool.query('SELECT id FROM stocktake_count_revisions WHERE stocktake_item_id = $1 AND NOT is_voided', [item])).rows[0].id as string;
    await loginAs(context, officerUserId);
    await page.goto(urlOf(item));
    await page.route(nextUrl, (route) => route.fulfill({ json: { next_item: null } }));
    await quantity.fill('3');
    await submit.click();
    await expect(noneLeft).toBeVisible();
    await voidBeside(item, await currentId());
    await readAgain(page);
    await expect(notCounted).toBeVisible();
    await expect(noneLeft).toHaveCount(0);
    await page.unroute(nextUrl);

    // The next Item is found only after "นับซ้ำ" is opened: the page stays with what is typed.
    const nextRead = await holdRead(page, nextUrl);
    await quantity.fill('4');
    await submit.click();
    await expect(physical).toHaveText('4 รีม');
    const looking = page.getByText('กำลังหารายการถัดไป...');
    await expect(looking).toBeVisible();
    await recount.click();
    await quantity.fill('5');
    await expect(looking).toHaveCount(0);
    await nextRead.release();
    await twoFrames(page);
    await submit.click();
    await expect(physical).toHaveText('5 รีม');
    await expect(page.locator('#stocktake-item-name')).toHaveText('กระดาษ ค');
    await expect(noneLeft).toHaveCount(0);
  });

  test('Journey F014-T3.3: a Supply Officer reads in Thai that a counted Stock Material keeps its Base Unit, by the name of the Round, on opening the Units form and on a save refused, and changes it once the count is voided', async ({ page, context }) => {
    const { id: item, stock_material_id: material } = await itemNamed('กระดาษ ง');
    const baseUnit = page.locator('#stock-material-units-base-unit');
    const frozen = page.locator('#stock-material-units-base-unit-frozen-reason');
    const why = 'เปลี่ยนหน่วยนับหลักไม่ได้ เพราะวัสดุนี้มีผลการนับแล้วในรอบตรวจนับวัสดุ: รอบนับซ้ำ';
    const chooseBox = async () => {
      await baseUnit.selectOption({ label: 'กล่อง' });
      await page.locator('#stock-material-units-alternate-0-factor').fill('2');
      await page.locator('#stock-material-units-submit').click();
    };
    await loginAs(context, officerUserId);
    await page.goto(`${targetBaseUrl}/stock-materials/${material}`);

    // Counted after the form was opened: the server refuses it.
    await page.locator('#stock-material-edit-units').click();
    await expect(baseUnit).toBeEnabled();
    await expect(frozen).toHaveCount(0);
    const count = await countBeside(item, '3', null);
    await chooseBox();
    const refused = page.locator('[data-testid="stock-material-units-refused"]');
    await expect(refused).toHaveText(why);
    await expectThaiAlone(refused);

    // Counted before: the form says so.
    await page.reload();
    await page.locator('#stock-material-edit-units').click();
    await expect(frozen).toHaveText(why);
    await expect(baseUnit).toBeDisabled();
    await expect(baseUnit).toHaveAccessibleDescription(why);
    await expectNoSidewaysScroll(page);

    // Counted in a later Round too: both are named. Until T7 (#399) closes and reopens a Round, SQL does.
    const { pool: db } = stack!;
    await setState('CLOSED');
    const { stocktake_round_id: laterId } = await new StocktakeRoundService({ db }).open(officerUserId, { name: 'รอบถัดมา', fiscal_year: 2570 }, retry());
    const { rows } = await db.query('SELECT id FROM stocktake_items WHERE stocktake_round_id = $1 AND stock_material_id = $2', [laterId, material]);
    const later = await counts.record(staffUserId, laterId, rows[0].id, { quantity: '3', unit_id: units.ream }, retry());
    await page.reload();
    await page.locator('#stock-material-edit-units').click();
    await expect(frozen).toHaveText('เปลี่ยนหน่วยนับหลักไม่ได้ เพราะวัสดุนี้มีผลการนับแล้วในรอบตรวจนับวัสดุ: รอบถัดมา, รอบนับซ้ำ');
    await counts.correct(adminUserId, laterId, rows[0].id, { count_revision_id: later.id, reason: 'กรอกผิดรายการ' }, retry());
    await db.query(`UPDATE stocktake_rounds SET state = 'CLOSED' WHERE id = $1`, [laterId]);
    await setState('OPEN');

    await voidBeside(item, count.id);
    await page.reload();
    await page.locator('#stock-material-edit-units').click();
    await expect(frozen).toHaveCount(0);
    await chooseBox();
    await expect(baseUnit).toHaveCount(0);
    await page.locator('#stock-material-edit-units').click();
    await expect(baseUnit.locator('option:checked')).toHaveText('กล่อง');
  });
});
