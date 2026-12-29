import { test, expect, type Page } from '@playwright/test';
import { actorSwitch } from './support/actors.ts';
import { holdRead } from './support/held-read.ts';
import { startJourneyStack, type JourneyStack } from './support/journey-stack.ts';
import { countPrints } from './support/print.ts';
import { expectThaiAlone, retry } from './support/refusal-journey.ts';
import { signOutAfterRead } from './support/sign-out.ts';
import { CatalogListService } from '../../../api/src/services/catalog-list.service.ts';
import { StockMaterialService } from '../../../api/src/services/stock-material.service.ts';
import { StocktakeCountService } from '../../../api/src/services/stocktake-count.service.ts';
import { StocktakeRoundService } from '../../../api/src/services/stocktake-round.service.ts';

// Feature 014 T4 (#396 SQ4): what an edit, a void and a Late Addition of a Stocktake Round, and its Count Sheet, say when
// they are refused or a read fails. Each journey opens Rounds of its own and voids the last, so that none needs another run
// first.
test.describe.serial("A Stocktake Round's edit, void and Late Additions: Real SPA -> Composed API -> PostgreSQL (Seam B)", () => {
  let stack: JourneyStack | undefined;
  let targetBaseUrl: string;
  let sessionService: JourneyStack['sessionService'];
  let rounds: StocktakeRoundService;
  let counts: StocktakeCountService;

  let officerUserId: string;
  let otherOfficerUserId: string;
  let administratorUserId: string;

  let categoryId: string;
  let pieceId: string;
  // What each Round opens with, and one it leaves out.
  let materials: { pencil: string; bulb: string };

  test.beforeAll(async () => {
    test.setTimeout(120_000);
    stack = await startJourneyStack();
    const { pool: db } = stack;
    ({ sessionService, baseUrl: targetBaseUrl } = stack);
    officerUserId = await stack.createUser('officer_round', 'SUPPLY_OFFICER');
    otherOfficerUserId = await stack.createUser('other_officer_round', 'SUPPLY_OFFICER');
    administratorUserId = await stack.createUser('administrator_round', 'ADMINISTRATOR');
    rounds = new StocktakeRoundService({ db });
    counts = new StocktakeCountService({ db });
    const lists = new CatalogListService({ db });
    const catalog = new StockMaterialService({ db });
    pieceId = (await lists.add(officerUserId, 'unit', { name: 'ชิ้น' }, retry())).id;
    categoryId = (await lists.add(officerUserId, 'material-category', { name: 'เครื่องเขียน' }, retry())).id;
    const create = async (name: string, category: string | null) =>
      (await catalog.create(officerUserId, { name, material_category_id: category, base_unit: { unit_id: pieceId } }, retry())).stock_material_id;
    materials = { pencil: await create('ดินสอ', categoryId), bulb: await create('หลอดไฟ', null) };
  });

  test.afterAll(() => stack?.close());

  const { loginAs, switchActor } = actorSwitch(() => sessionService, () => targetBaseUrl);

  test.use({ viewport: { width: 390, height: 844 } });

  // An open Round over the one Material Category, and its Item.
  const openRound = async (name: string) => {
    const { stocktake_round_id: id } = await rounds.open(officerUserId, { name, fiscal_year: 2569, notes: 'สองคน', material_category_ids: [categoryId] }, retry());
    const { rows } = await stack!.pool.query('SELECT id FROM stocktake_items WHERE stocktake_round_id = $1', [id]);
    return { id, itemId: rows[0].id as string, url: `${targetBaseUrl}/stocktake-rounds/${id}` };
  };
  const versionOf = async (id: string): Promise<number> => (await stack!.pool.query('SELECT version FROM stocktake_rounds WHERE id = $1', [id])).rows[0].version;
  const voidRound = async (id: string) => rounds.void(otherOfficerUserId, id, { expected_version: await versionOf(id), reason: 'จบการทดสอบ' }, retry());
  const setRole = (role: string) => stack!.pool.query('UPDATE user_roles SET role_id = $2 WHERE user_id = $1', [officerUserId, role]);
  // A moment as the pages show it.
  const thaiMoment = (moment: Date) => new Intl.DateTimeFormat('th-TH', { dateStyle: 'long', timeStyle: 'short', timeZone: 'Asia/Bangkok' }).format(moment);
  const readAgain = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));

  test('Journey F014-T4.1: a Supply Officer edits a Round and voids one opened by mistake, reads in Thai why either is not saved, and each form goes once the Round is changed, counted or voided meanwhile or the grant is gone', async ({ page, context }) => {
    test.setTimeout(120_000);
    const round = await openRound('ตรวจนับกลางปี');
    const editAction = page.locator('#stocktake-round-edit-action');
    const voidAction = page.locator('#stocktake-round-void-action');
    const addAction = page.locator('#stocktake-round-add-action');
    const history = page.locator('[data-testid="stocktake-round-history"] li');
    const state = page.locator('#stocktake-round-state');
    const itemRow = page.locator('[data-testid^="stocktake-item-"]');
    await loginAs(context, officerUserId);
    await page.goto(round.url);

    // The edit: what the form refuses, what the server does, and one saved, with the history of each field.
    await expect(page.locator('#stocktake-round-actions button')).toHaveText(['แก้ไขข้อมูลรอบ', 'เพิ่มเข้ารอบภายหลัง', 'ยกเลิกรอบ']);
    await editAction.click();
    const name = page.getByLabel('ชื่อรอบ');
    const year = page.locator('#stocktake-edit-fiscal_year');
    const notes = page.locator('#stocktake-edit-notes');
    const save = page.locator('#stocktake-edit-submit');
    const editError = page.locator('[data-testid="stocktake-edit-form-error"]');
    await expect(name).toHaveValue('ตรวจนับกลางปี');
    await expect(year).toHaveValue('2569');
    await expect(notes).toHaveValue('สองคน');
    await expect(page.locator('#stocktake-round-actions button[id$="-action"]')).toHaveCount(0);
    await save.click();
    await expect(editError).toHaveText('ไม่มีข้อมูลที่เปลี่ยนแปลง');
    // As the server stores them, these are the same.
    await name.fill(' ตรวจนับกลางปี ');
    await notes.fill('สองคน\n');
    await save.click();
    await expect(editError).toHaveText('ไม่มีข้อมูลที่เปลี่ยนแปลง');
    await name.fill('  ');
    await save.click();
    await expect(editError).toHaveText('กรุณากรอกชื่อรอบ');
    await name.fill('ตรวจนับ\u0007ปลายปี');
    await year.fill('69');
    await save.click();
    await expect(editError).toHaveText('กรุณากรอกปีงบประมาณเป็นปี พ.ศ. 4 หลัก');
    await year.fill('2570');
    await save.click();
    const editRefused = page.locator('[data-testid="stocktake-edit-refused"]');
    await expect(editRefused).toHaveText('ยังแก้ไขไม่ได้ กรุณาแก้ตามรายการนี้ชื่อรอบมีอักขระที่ใช้ไม่ได้');
    await expectThaiAlone(editRefused);
    await name.fill('ตรวจนับปลายปี');
    await notes.fill('');
    await save.click();
    await expect(page.locator('#stocktake-round-name')).toHaveText('ตรวจนับปลายปี');
    await expect(page.locator('#stocktake-round-fiscal-year')).toHaveText('2570');
    await expect(page.locator('#stocktake-round-notes')).toHaveText('ไม่ระบุ');
    await expect(page.locator('#stocktake-edit-form')).toHaveCount(0);
    await expect(history).toHaveText([
      /^เปิดรอบ โดย officer_round เมื่อ /,
      /^แก้ไขข้อมูลรอบ โดย officer_round เมื่อ .+ชื่อรอบ: ตรวจนับกลางปี → ตรวจนับปลายปีปีงบประมาณ: 2569 → 2570หมายเหตุ: สองคน → ไม่ระบุ$/,
    ]);
    // Each at its own moment, and a void alone has a reason.
    const { rows: events } = await stack!.pool.query('SELECT recorded_at FROM stocktake_round_events WHERE stocktake_round_id = $1 ORDER BY recorded_at', [round.id]);
    for (const [index, { recorded_at: recordedAt }] of events.entries()) {
      await expect(history.nth(index).locator('time')).toHaveText(thaiMoment(recordedAt));
      await expect(history.nth(index).locator('time')).toHaveAttribute('datetime', recordedAt.toISOString());
    }
    await expect(history.first()).not.toContainText('เหตุผล');

    // Another Supply Officer edits it while the form is open: the save is refused as stale, whatever the page has read
    // since, and the reload keeps what is typed and brings the rest, which is then not put back.
    await editAction.click();
    await save.click();
    await expect(editError).toHaveText('ไม่มีข้อมูลที่เปลี่ยนแปลง');
    await notes.fill('สามคน');
    // Typed and put back, the name is not changed here, and follows the reload below.
    await name.fill('ชื่อที่เปลี่ยนใจ');
    await name.fill('ตรวจนับปลายปี');
    // A check of the session that fails takes no form away.
    const session = await holdRead(page, /\/auth\/session-check$/);
    await readAgain(page);
    await session.fail(500);
    await expect(page.locator('#stocktake-round-actions button').first()).toBeVisible();
    await expect(notes).toHaveValue('สามคน');
    await rounds.edit(otherOfficerUserId, round.id, { expected_version: 2, name: 'ชื่อจากอีกคน' }, retry());
    await readAgain(page);
    await expect(page.locator('#stocktake-round-name')).toHaveText('ชื่อจากอีกคน');
    await expect(name).toHaveValue('ตรวจนับปลายปี');
    await save.click();
    await expect(editError).toContainText('มีการแก้ไขรอบตรวจนับวัสดุนี้หลังจากเปิดฟอร์ม กรุณาโหลดข้อมูลล่าสุดแล้วตรวจสอบอีกครั้ง');
    // A reload that fails says so, and is offered again.
    const reloadRead = await holdRead(page, new RegExp(`/stocktake-rounds/${round.id}$`));
    await page.locator('#stocktake-edit-reload').click();
    await reloadRead.fail(500);
    await expect(page.locator('#stocktake-round-error')).toHaveText('เกิดข้อผิดพลาดในการโหลดรอบตรวจนับวัสดุ ลองใหม่');
    await expect(editError).toContainText('ไม่สามารถดึงข้อมูลล่าสุดได้ กรุณาลองใหม่อีกครั้ง');
    await expect(name).toHaveValue('ตรวจนับปลายปี');
    await page.locator('#stocktake-edit-reload').click();
    await expect(name).toHaveValue('ชื่อจากอีกคน');
    await expect(notes).toHaveValue('สามคน');
    await save.click();
    await expect(page.locator('#stocktake-round-notes')).toHaveText('สามคน');
    await expect(page.locator('#stocktake-round-name')).toHaveText('ชื่อจากอีกคน');

    // The void: a reason is asked, and a count recorded meanwhile refuses it, after which the action is not offered.
    await voidAction.click();
    const reason = page.getByLabel('เหตุผลที่ยกเลิกรอบ');
    const voidSubmit = page.locator('#stocktake-round-void-submit');
    const voidRefused = page.locator('[data-testid="stocktake-round-void-refused"]');
    const voidForm = page.locator('#stocktake-round-void-form');
    await expect(page.locator('#stocktake-round-void-guidance')).toContainText('รอบนี้จะยังแสดงเป็น “ยกเลิกแล้ว”');
    await voidSubmit.click();
    await expect(page.locator('[data-testid="stocktake-round-void-form-error"]')).toHaveText('กรุณาระบุเหตุผลที่ยกเลิกรอบ');
    await reason.fill('เปิดผิด\u0007');
    await voidSubmit.click();
    await expect(voidRefused).toHaveText('ยังยกเลิกรอบไม่ได้ กรุณาแก้ตามรายการนี้เหตุผลที่ยกเลิกรอบมีอักขระที่ใช้ไม่ได้');
    await reason.fill('เปิดผิด');
    const count = await counts.record(officerUserId, round.id, round.itemId, { quantity: '1', unit_id: pieceId }, retry());
    await voidSubmit.click();
    await expect(voidRefused).toHaveText('ยกเลิกรอบไม่ได้ เพราะมีรายการตรวจนับที่นับแล้ว 1 รายการ โหลดข้อมูลล่าสุด');
    await expectThaiAlone(voidRefused);
    await page.locator('#stocktake-round-void-reload').click();
    await expect(voidForm).toHaveCount(0);
    await expect(page.locator('#stocktake-round-counted-count')).toHaveText('1');
    await expect(itemRow).toContainText('เกิน 1 ชิ้น');
    await expect(editAction).toBeVisible();
    await expect(voidAction).toHaveCount(0);

    // Once the count is voided the action is back, and the form that closed is not. A Round edited meanwhile is stale.
    await counts.correct(officerUserId, round.id, round.itemId, { count_revision_id: count.id, reason: 'นับผิดรอบ' }, retry());
    await readAgain(page);
    await expect(voidAction).toBeVisible();
    await expect(voidForm).toHaveCount(0);
    await voidAction.click();
    await reason.fill('เปิดผิด');
    await rounds.edit(otherOfficerUserId, round.id, { expected_version: 4, name: 'แก้อีกครั้ง' }, retry());
    await voidSubmit.click();
    await expect(page.locator('[data-testid="stocktake-round-void-form-error"]')).toContainText('มีการแก้ไขรอบตรวจนับวัสดุนี้หลังจากเปิดฟอร์ม');
    await page.locator('#stocktake-round-void-reload').click();
    await expect(page.locator('#stocktake-round-name')).toHaveText('แก้อีกครั้ง');
    await expect(reason).toHaveValue('เปิดผิด');
    await voidSubmit.click();
    await expect(state).toHaveText('ยกเลิกแล้ว');
    await expect(history.last()).toHaveText(/^ยกเลิกรอบ โดย officer_round เมื่อ .+เหตุผล: เปิดผิด$/);
    await expect(page.locator('#stocktake-round-actions, #stocktake-count-sheet-print')).toHaveCount(0);
    // It is counted no more, so its page prints as it is shown (#396 D3).
    await page.emulateMedia({ media: 'print' });
    await expect(page.locator('#stocktake-round-name')).toBeVisible();
    await page.emulateMedia({ media: null });
    await page.locator('#back-stocktake-round-list-link').click();
    await expect(page).toHaveURL(/\/stocktake-rounds$/);
    await expect(page.locator(`[data-testid="stocktake-round-state-${round.id}"]`)).toHaveText('ยกเลิกแล้ว');

    // Another may be opened. Voided by another person while a form is open, it refuses each form with its state, and the
    // reload takes the forms away.
    for (const [action, fill, prefix, refusal] of [
      [editAction, () => name.fill('ชื่อที่ไม่ได้ใช้'), 'stocktake-edit', 'แก้ไขไม่ได้ เพราะรอบตรวจนับวัสดุนี้ยกเลิกแล้ว โหลดข้อมูลล่าสุด'],
      [voidAction, () => reason.fill('ช้าไป'), 'stocktake-round-void', 'ยกเลิกรอบไม่ได้ เพราะรอบตรวจนับวัสดุนี้ยกเลิกแล้ว โหลดข้อมูลล่าสุด'],
    ] as const) {
      const next = await openRound('รอบถัดไป');
      await page.goto(next.url);
      await action.click();
      await fill();
      await voidRound(next.id);
      await page.locator(`#${prefix}-submit`).click();
      const refused = page.locator(`[data-testid="${prefix}-refused"]`);
      await expect(refused).toHaveText(refusal);
      await expectThaiAlone(refused);
      await page.locator(`#${prefix}-reload`).click();
      await expect(state).toHaveText('ยกเลิกแล้ว');
      await expect(page.locator('#stocktake-round-actions')).toHaveCount(0);
    }

    // The Administrator corrects and does not manage: the void alone is offered.
    const last = await openRound('รอบสุดท้าย');
    await switchActor(page, context, administratorUserId);
    await page.goto(last.url);
    await expect(voidAction).toBeVisible();
    await expect(editAction).toHaveCount(0);
    await expect(addAction).toHaveCount(0);
    // And nothing while an Item is counted.
    const lastCount = await counts.record(officerUserId, last.id, last.itemId, { quantity: '1', unit_id: pieceId }, retry());
    await readAgain(page);
    await expect(page.locator('#stocktake-round-counted-count')).toHaveText('1');
    await expect(page.locator('#stocktake-round-actions')).toHaveCount(0);
    await counts.correct(officerUserId, last.id, last.itemId, { count_revision_id: lastCount.id, reason: 'นับผิดรอบ' }, retry());

    // The Supply Officer loses the role with a form open: the save changes nothing and the form goes, and does not come back
    // with the role.
    await switchActor(page, context, officerUserId);
    await page.goto(last.url);
    await editAction.click();
    await name.fill('ไม่มีสิทธิ์แก้');
    await setRole('READ_ONLY');
    await save.click();
    await expect(page.locator('#stocktake-round-actions')).toHaveCount(0);
    await expect(page.locator('#stocktake-round-name')).toHaveText('รอบสุดท้าย');
    await setRole('SUPPLY_OFFICER');
    await readAgain(page);
    await expect(editAction).toBeVisible();
    await expect(page.locator('#stocktake-edit-form')).toHaveCount(0);

    // The session goes: the save asks for a sign-in.
    await editAction.click();
    await name.fill('หมดเซสชัน');
    await signOutAfterRead(name);
    await save.click();
    await expect(page).toHaveURL(/\/login$/);
    await voidRound(last.id);
  });

  test('Journey F014-T4.2: a Supply Officer reads in Thai why a Stock Material is not added to a Round and why no Count Sheet is printed, and the page says when it is searching and when a read fails', async ({ page, context }) => {
    test.setTimeout(90_000);
    const printCount = await countPrints(page);
    const round = await openRound('รอบเพิ่มวัสดุ');
    const addAction = page.locator('#stocktake-round-add-action');
    const search = page.getByLabel('วัสดุที่จะเพิ่ม');
    const searchSubmit = page.locator('#stocktake-late-search-submit');
    const searchError = page.locator('#stocktake-late-search-error');
    const choices = page.locator('#stocktake-late-choices li');
    const submit = page.locator('#stocktake-late-submit');
    const formError = page.locator('[data-testid="stocktake-late-form-error"]');
    const refused = page.locator('[data-testid="stocktake-late-refused"]');
    const reason = page.getByLabel('เหตุผลที่เพิ่มเข้ารอบ');
    const choicesUrl = /\/stock-materials\?/;
    await loginAs(context, officerUserId);
    await page.goto(round.url);

    // Nothing is chosen, nothing is found, and a search that fails is offered again.
    await addAction.click();
    await expect(page.locator('#stocktake-late-guidance')).toContainText('นำออกจากรอบไม่ได้');
    await submit.click();
    await expect(formError).toHaveText('กรุณาเลือกวัสดุที่จะเพิ่ม');
    await search.fill('ไม่มีวัสดุชื่อนี้');
    await search.press('2');
    await expect(search).toHaveValue('ไม่มีวัสดุชื่อนี้2');
    await searchSubmit.click();
    await expect(choices).toHaveText(['ไม่พบวัสดุ']);
    const searching = await holdRead(page, choicesUrl);
    await search.fill('หลอดไฟ');
    await searchSubmit.click();
    await expect(page.getByText('กำลังค้นหาวัสดุ...')).toBeVisible();
    await searching.fail(500);
    await expect(searchError).toHaveText('ไม่สามารถค้นหาวัสดุได้ ลองใหม่');
    await page.locator('#stocktake-late-search-retry').click();
    await expect(choices).toHaveText([/^หลอดไฟหน่วยนับหลัก ชิ้น/]);
    await expect(searchError).toHaveCount(0);
    await expect(page.getByText('กำลังค้นหาวัสดุ...')).toHaveCount(0);
    // A search of nothing lists them all.
    await search.fill('  ');
    await searchSubmit.click();
    await expect(choices).toHaveCount(2);
    await page.getByRole('button', { name: 'เลือก หลอดไฟ' }).click();
    await expect(page.locator('#stocktake-late-chosen')).toContainText('หลอดไฟ');
    await submit.click();
    await expect(formError).toHaveText('กรุณาระบุเหตุผลที่เพิ่มเข้ารอบ');
    await reason.fill('พบในตู้\u0007');
    await submit.click();
    await expect(refused).toHaveText('ยังเพิ่มไม่ได้ กรุณาแก้ตามรายการนี้เหตุผลที่เพิ่มเข้ารอบมีอักขระที่ใช้ไม่ได้');
    await expectThaiAlone(refused);
    await reason.fill('พบในตู้');

    // A weak signal leaves the page, with what is typed in its form.
    const roundRead = await holdRead(page, new RegExp(`/stocktake-rounds/${round.id}$`));
    await readAgain(page);
    await roundRead.fail(500);
    await expect(page.locator('#stocktake-round-error')).toHaveText('เกิดข้อผิดพลาดในการโหลดรอบตรวจนับวัสดุ ลองใหม่');
    await expect(reason).toHaveValue('พบในตู้');

    // Added by another person meanwhile, it is refused with the way to its Item.
    const { stocktake_item_id: bulbItemId } = await rounds.addLate(otherOfficerUserId, round.id, { stock_material_id: materials.bulb, reason: 'อีกคนเพิ่มก่อน' }, retry());
    await submit.click();
    await expect(refused).toHaveText('เพิ่มไม่ได้ เพราะรอบนี้มีวัสดุนี้อยู่แล้ว: หลอดไฟ');
    await refused.getByRole('link').click();
    await expect(page).toHaveURL(new RegExp(`/stocktake-rounds/${round.id}/items/${bulbItemId}$`));
    const { joined_at: joinedAt } = (await stack!.pool.query('SELECT joined_at FROM stocktake_items WHERE id = $1', [bulbItemId])).rows[0];
    const mark = page.locator('[data-testid="stocktake-late-addition"]');
    await expect(mark).toHaveText(`เพิ่มเข้ารอบภายหลัง โดย other_officer_round เมื่อ ${thaiMoment(joinedAt)}เหตุผล: อีกคนเพิ่มก่อน`);
    await expect(mark.locator('time')).toHaveAttribute('datetime', joinedAt.toISOString());

    // The Count Sheet: a read that fails and a filter that holds no Item open no print window.
    const print = page.locator('#stocktake-count-sheet-print');
    const sheetError = page.locator('#stocktake-count-sheet-error');
    await page.goto(round.url);
    const sheetRead = await holdRead(page, /\/count-sheet\?/);
    await print.click();
    await expect(print).toHaveText('กำลังโหลดใบตรวจนับ...');
    await expect(print).toBeDisabled();
    await sheetRead.fail(500);
    await expect(sheetError).toHaveText('ไม่สามารถโหลดใบตรวจนับได้ กรุณาลองใหม่');
    await page.locator('#stocktake-item-result-filter').selectOption({ label: 'เกิน' });
    await expect(page).toHaveURL(/\?count_result=over$/);
    await print.click();
    await expect(sheetError).toHaveText('ไม่มีรายการในตัวกรองนี้ให้พิมพ์');
    expect(await printCount()).toBe(0);
    // It is said of that filter alone.
    await page.locator('#stocktake-item-result-filter').selectOption('');
    await expect(page).toHaveURL(round.url);
    await expect(sheetError).toHaveCount(0);
    // Each filter in use is said on the paper.
    await page.goto(`${round.url}?search=${encodeURIComponent('ดินสอ')}&material_category_id=${categoryId}&count_result=not_counted`);
    await print.click();
    await expect.poll(printCount).toBe(1);
    await expect(sheetError).toHaveCount(0);
    await expect(page.locator('#stocktake-count-sheet-filters')).toHaveText('ตัวกรอง ค้นหา “ดินสอ” · หมวดวัสดุ: เครื่องเขียน · ผลการนับ: ยังไม่ได้นับ · จำนวน 1 รายการ');
    await page.goto(`${round.url}?material_category_id=none`);
    await print.click();
    await expect.poll(printCount).toBe(1);
    await expect(page.locator('#stocktake-count-sheet-filters')).toHaveText('ตัวกรอง หมวดวัสดุ: ไม่มีหมวด · จำนวน 1 รายการ');

    // Left before it is read, the page prints nothing over the next one.
    await page.goto(round.url);
    const leftRead = await holdRead(page, /\/count-sheet\?/);
    await print.click();
    await expect(print).toBeDisabled();
    await page.locator('#back-stocktake-round-list-link').click();
    await expect(page).toHaveURL(/\/stocktake-rounds$/);
    await leftRead.release();
    await page.locator(`[data-testid="stocktake-round-row-${round.id}"]`).getByRole('link').click();
    await expect(page).toHaveURL(round.url);
    await expect(addAction).toBeVisible();
    await expect(page.locator('#stocktake-item-count')).toHaveText('รายการที่ 1–2 จาก 2');
    expect(await printCount()).toBe(0);

    // Voided by another person while the form is open, the Round takes no more, and is not printed for a count.
    await page.goto(round.url);
    await addAction.click();
    await search.fill('ดินสอ');
    await searchSubmit.click();
    await page.getByRole('button', { name: 'เลือก ดินสอ' }).click();
    await expect(page.locator('#stocktake-late-chosen')).toContainText('ดินสอ');
    await reason.fill('ช้าไป');
    await voidRound(round.id);
    await submit.click();
    await expect(refused).toHaveText('เพิ่มไม่ได้ เพราะรอบตรวจนับวัสดุนี้ยกเลิกแล้ว โหลดข้อมูลล่าสุด');
    await page.locator('#stocktake-late-reload').click();
    await expect(page.locator('#stocktake-round-state')).toHaveText('ยกเลิกแล้ว');
    await expect(page.locator('#stocktake-late-form, #stocktake-count-sheet-print')).toHaveCount(0);

    // The grant to read goes: a search and the Count Sheet hide the page.
    const last = await openRound('รอบหมดเซสชัน');
    const pageError = page.locator('#stocktake-round-error');
    for (const press of [() => searchSubmit.click(), () => print.click()]) {
      await setRole('SUPPLY_OFFICER');
      await page.goto(last.url);
      await addAction.click();
      await expect(search).toBeVisible();
      await setRole('REQUESTER');
      await press();
      await expect(pageError).toHaveText('คุณไม่มีสิทธิ์เข้าถึงรอบตรวจนับวัสดุ (403 Forbidden)');
      await expect(page.locator('#stocktake-round-name')).toHaveCount(0);
    }
    await setRole('SUPPLY_OFFICER');

    // The session goes: both ask for a sign-in.
    await page.goto(last.url);
    await addAction.click();
    await signOutAfterRead(search);
    await searchSubmit.click();
    await expect(page).toHaveURL(/\/login$/);
    await switchActor(page, context, officerUserId);
    await page.goto(last.url);
    await signOutAfterRead(print);
    await print.click();
    await expect(page).toHaveURL(/\/login$/);
    await voidRound(last.id);
  });
});
