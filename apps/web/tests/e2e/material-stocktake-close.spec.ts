import { test, expect } from '@playwright/test';
import { actorSwitch } from './support/actors.ts';
import { holdRead } from './support/held-read.ts';
import { startJourneyStack, type JourneyStack } from './support/journey-stack.ts';
import { materialRecords } from './support/material-records.ts';
import { readAgain, twoFrames } from './support/page-state.ts';
import { countPrints } from './support/print.ts';
import { bangkokToday, expectThaiAlone, retry, thai } from './support/refusal-journey.ts';
import { signOutAfterRead } from './support/sign-out.ts';
import { stocktakeRoundsBeside } from './support/stocktake-rounds.ts';
import { CatalogListService } from '../../../api/src/services/catalog-list.service.ts';
import { StockAdjustmentService } from '../../../api/src/services/stock-adjustment.service.ts';
import { StocktakeCountService } from '../../../api/src/services/stocktake-count.service.ts';
import { StocktakeRoundService } from '../../../api/src/services/stocktake-round.service.ts';

// F014-T7 (#399 SQ4): what the close and the Reopen of a Stocktake Round say when they are refused, and when their forms go,
// in Rounds of this file's own. J3.3, in material-stocktake.spec.ts, is the way that goes well.
test.describe.serial('Close and Reopen of a Stocktake Round: Real SPA -> Composed API -> PostgreSQL (Seam B)', () => {
  let stack: JourneyStack | undefined;
  let targetBaseUrl: string;
  let sessionService: JourneyStack['sessionService'];

  let officerUserId: string;
  let otherOfficerUserId: string;
  let adminUserId: string;
  let readerUserId: string;

  let reamId: string;
  let materials: { short: string; match: string };

  test.beforeAll(async () => {
    test.setTimeout(120_000);
    stack = await startJourneyStack();
    const { pool: db } = stack;
    ({ sessionService, baseUrl: targetBaseUrl } = stack);
    officerUserId = await stack.createUser('officer_close', 'SUPPLY_OFFICER');
    otherOfficerUserId = await stack.createUser('other_officer_close', 'SUPPLY_OFFICER');
    adminUserId = await stack.createUser('admin_close', 'ADMINISTRATOR');
    readerUserId = await stack.createUser('reader_close', 'READ_ONLY');
    const lists = new CatalogListService({ db });
    const unitNamed = async (name: string) => (await lists.add(officerUserId, 'unit', { name }, retry())).id;
    reamId = await unitNamed('รีม');
    // Three Stock Materials of 20 รีม.
    const records = materialRecords({ pool: db, officerUserId, requesterUserId: officerUserId, reamId, packId: await unitNamed('ห่อ') });
    const holding = async (name: string) => {
      const id = await records.inReams(name);
      await records.holding(id, '20');
      return id;
    };
    materials = { short: await holding('กระดาษ ก'), match: await holding('กระดาษ ข') };
    await holding('กระดาษ ค');
  });

  test.afterAll(() => stack?.close());

  const { loginAs, switchActor } = actorSwitch(() => sessionService, () => targetBaseUrl);
  const { closeBeside, reopenBeside, voidBeside, renameBeside } = stocktakeRoundsBeside(() => ({ pool: stack!.pool, actorId: otherOfficerUserId }));

  // #392 Q19: the pages are used on a phone.
  test.use({ viewport: { width: 390, height: 844 } });

  // An open Round of the three: its id.
  const openRound = async (name: string): Promise<string> => (await new StocktakeRoundService({ db: stack!.pool }).open(otherOfficerUserId, { name, fiscal_year: 2570 }, retry())).stocktake_round_id;
  // A count of `quantity` รีม beside the page, of the Item of the Stock Material `material`.
  const countBeside = async (roundId: string, material: string, quantity: string) => {
    const { rows } = await stack!.pool.query('SELECT id FROM stocktake_items WHERE stocktake_round_id = $1 AND stock_material_id = $2', [roundId, material]);
    await new StocktakeCountService({ db: stack!.pool }).record(otherOfficerUserId, roundId, rows[0].id, { quantity, unit_id: reamId }, retry());
  };
  const setRole = (role: string) => stack!.pool.query('UPDATE user_roles SET role_id = $2 WHERE user_id = $1', [officerUserId, role]);

  test('Journey F014-T7.1: a Supply Officer reads in Thai why a Round is not closed or opened again, each form goes for good once the Round no longer takes it or the grant is gone, and each action is offered to its holders alone', async ({ page, context }) => {
    test.setTimeout(150_000);
    const round = await openRound('รอบปิดเปิด');
    const roundUrl = `${targetBaseUrl}/stocktake-rounds/${round}`;
    const roundRead = new RegExp(`/stocktake-rounds/${round}$`);
    const state = page.locator('#stocktake-round-state');
    const actions = page.locator('#stocktake-round-actions button[id$="-action"]');
    const closeAction = page.locator('#stocktake-round-close-action');
    const summary = page.locator('[data-testid="stocktake-round-close-summary"] li');
    const closeSubmit = page.locator('#stocktake-round-close-submit');
    const closeError = page.locator('[data-testid="stocktake-round-close-form-error"]');
    const closeRefused = page.locator('[data-testid="stocktake-round-close-refused"]');
    const reopenAction = page.locator('#stocktake-round-reopen-action');
    const reason = page.getByLabel('เหตุผลที่เปิดรอบอีกครั้ง');
    const reopenSubmit = page.locator('#stocktake-round-reopen-submit');
    const reopenError = page.locator('[data-testid="stocktake-round-reopen-form-error"]');
    const reopenRefused = page.locator('[data-testid="stocktake-round-reopen-refused"]');
    await loginAs(context, officerUserId);
    await page.goto(roundUrl);
    await expect(actions).toHaveText(['แก้ไขข้อมูลรอบ', 'เพิ่มเข้ารอบภายหลัง', 'ปิดรอบ', 'ยกเลิกรอบ']);

    // Counted elsewhere since the page was read, and one with a Movement to Review: opening the form reads the figures again.
    await countBeside(round, materials.short, '18');
    await countBeside(round, materials.match, '20');
    await new StockAdjustmentService({ db: stack!.pool }).record(
      otherOfficerUserId,
      { adjustment_date: bangkokToday(), reason: 'พบเพิ่ม', lines: [{ stock_material_id: materials.match, unit_id: reamId, direction: 'INCREASE', quantity: '1' }] },
      retry()
    );
    const figuresRead = await holdRead(page, roundRead);
    await closeAction.click();
    const noneCounted = ['นับแล้ว 0 รายการ', 'ยังไม่ได้นับ 3 รายการ ดูรายการ', 'มีผลต่าง 0 รายการ', 'ยังไม่ได้ปรับยอด 0 รายการ', 'มีรายการเคลื่อนไหวที่ต้องตรวจสอบ 0 รายการ'];
    await expect(summary).toHaveText(noneCounted);
    // A read that fails leaves the form, and is offered again.
    await figuresRead.fail(500);
    await expect(page.locator('#stocktake-round-error')).toHaveText('เกิดข้อผิดพลาดในการโหลดรอบตรวจนับวัสดุ ลองใหม่');
    await expect(summary).toHaveText(noneCounted);
    await page.locator('#stocktake-round-close-cancel').click();
    await closeAction.click();
    await expect(summary).toHaveText([
      'นับแล้ว 2 รายการ ดูรายการ',
      'ยังไม่ได้นับ 1 รายการ ดูรายการ',
      'มีผลต่าง 1 รายการ ดูรายการ',
      'ยังไม่ได้ปรับยอด 1 รายการ ดูรายการ',
      'มีรายการเคลื่อนไหวที่ต้องตรวจสอบ 1 รายการ ดูรายการ',
    ]);
    await summary.last().getByRole('link').click();
    await expect(page).toHaveURL(`${roundUrl}?movement_to_review=true`);
    await expect(page.locator('#stocktake-item-list > li a')).toHaveText(['กระดาษ ข']);

    // The filters of the summary are those of the list, and the Count Sheet takes them.
    const printCount = await countPrints(page);
    await page.goto(roundUrl);
    for (const [label, result, total] of [['นับแล้ว', 'counted', 2], ['มีผลต่าง', 'difference', 1]] as const) {
      await page.goto(`${roundUrl}?count_result=${result}`);
      await expect(page.locator('#stocktake-item-result-filter option:checked')).toHaveText(label);
      await page.locator('#stocktake-count-sheet-print').click();
      await expect.poll(printCount).toBe(1);
      await expect(page.locator('#stocktake-count-sheet-filters')).toHaveText(`ตัวกรอง ผลการนับ: ${label} · จำนวน ${total} รายการ`);
    }

    // Edited by another person while the form is open: stale, until it is read again.
    await page.goto(roundUrl);
    await closeAction.click();
    await expect(summary).toHaveCount(5);
    await twoFrames(page);
    await Promise.all((await page.requests()).map((request) => request.response()));
    await renameBeside(round, 'รอบเปลี่ยนชื่อ');
    await closeSubmit.click();
    await expect(closeError).toContainText('มีการแก้ไขรอบตรวจนับวัสดุนี้หลังจากเปิดฟอร์ม กรุณาโหลดข้อมูลล่าสุดแล้วตรวจสอบอีกครั้ง');
    await page.locator('#stocktake-round-close-reload').click();
    await expect(page.locator('#stocktake-round-name')).toHaveText('รอบเปลี่ยนชื่อ');
    await expect(closeError).toHaveCount(0);

    // Closed by another person: refused with its state, and the reload takes the form away for the Reopen.
    await closeBeside(round);
    await closeSubmit.click();
    await expect(closeRefused).toHaveText('ปิดรอบไม่ได้ เพราะรอบตรวจนับวัสดุนี้ปิดรอบแล้ว โหลดข้อมูลล่าสุด');
    await expectThaiAlone(closeRefused);
    await page.locator('#stocktake-round-close-reload').click();
    await expect(state).toHaveText('ปิดรอบแล้ว');
    await expect(closeSubmit).toHaveCount(0);
    await expect(actions).toHaveText(['เปิดรอบอีกครั้ง']);

    // The Reopen: what the form refuses, and what the server does of the reason.
    await reopenAction.click();
    await reason.fill('  ');
    await reopenSubmit.click();
    await expect(reopenError).toHaveText('กรุณาระบุเหตุผลที่เปิดรอบอีกครั้ง');
    await reason.fill('นับ\u0007ผิด');
    await reopenSubmit.click();
    await expect(reopenRefused).toHaveText('ยังเปิดรอบอีกครั้งไม่ได้ กรุณาแก้ตามรายการนี้เหตุผลที่เปิดรอบอีกครั้งมีอักขระที่ใช้ไม่ได้');
    await expectThaiAlone(reopenRefused);
    await reason.fill('นับผิด');

    // Opened again and closed again by another person: stale, and the reload keeps the reason.
    await reopenBeside(round);
    await closeBeside(round);
    await reopenSubmit.click();
    await expect(reopenError).toContainText('มีการแก้ไขรอบตรวจนับวัสดุนี้หลังจากเปิดฟอร์ม');
    await page.locator('#stocktake-round-reopen-reload').click();
    await expect(reopenError).toHaveCount(0);
    await expect(reason).toHaveValue('นับผิด');

    // Another Round is open: refused, with the way to it.
    const other = await openRound('รอบอื่น');
    await reopenSubmit.click();
    await expect(reopenRefused).toHaveText(`เปิดรอบอีกครั้งไม่ได้ เพราะมีรอบที่เปิดอยู่แล้ว: รอบอื่น (ปีงบประมาณ 2570) เริ่ม ${thai(bangkokToday())}`);
    await expectThaiAlone(reopenRefused);
    await reopenRefused.getByRole('link').click();
    await expect(page).toHaveURL(`${targetBaseUrl}/stocktake-rounds/${other}`);
    await expect(page.locator('#stocktake-round-name')).toHaveText('รอบอื่น');
    await expect(actions).toHaveCount(4);

    // Closed by another person, the close goes at the next read; opened again, it does not come back.
    await closeAction.click();
    await expect(closeSubmit).toBeVisible();
    await closeBeside(other);
    await readAgain(page);
    await expect(actions).toHaveText(['เปิดรอบอีกครั้ง']);
    await expect(closeSubmit).toHaveCount(0);
    // So does the Reopen, refused first with the state the Round is in: open, then voided.
    for (const [change, shown, refusal] of [
      [() => reopenBeside(other), 'เปิดอยู่', 'เปิดรอบอีกครั้งไม่ได้ เพราะรอบตรวจนับวัสดุนี้เปิดอยู่ โหลดข้อมูลล่าสุด'],
      [() => reopenBeside(other).then(() => voidBeside(other)), 'ยกเลิกแล้ว', 'เปิดรอบอีกครั้งไม่ได้ เพราะรอบตรวจนับวัสดุนี้ยกเลิกแล้ว โหลดข้อมูลล่าสุด'],
    ] as const) {
      await reopenAction.click();
      await reason.fill('ช้าไป');
      await change();
      await reopenSubmit.click();
      await expect(reopenRefused).toHaveText(refusal);
      await expectThaiAlone(reopenRefused);
      await page.locator('#stocktake-round-reopen-reload').click();
      await expect(state).toHaveText(shown);
      await expect(reopenSubmit).toHaveCount(0);
      if (shown === 'เปิดอยู่') {
        await expect(actions).toHaveCount(4);
        await expect(closeSubmit).toHaveCount(0);
        await closeBeside(other);
        await readAgain(page);
        await expect(reopenAction).toBeVisible();
        await expect(reopenSubmit).toHaveCount(0);
      }
    }
    await expect(page.locator('#stocktake-round-actions')).toHaveCount(0);

    // The Administrator corrects and does not manage: a Closed Round is opened again, and an open one with a count is not closed.
    // The action waits for the session's CSRF token.
    await switchActor(page, context, adminUserId);
    const session = await holdRead(page, /\/auth\/session-check$/);
    await page.goto(roundUrl);
    await expect(state).toHaveText('ปิดรอบแล้ว');
    await twoFrames(page);
    await expect(page.locator('#stocktake-round-actions')).toHaveCount(0);
    await session.release();
    await expect(actions).toHaveText(['เปิดรอบอีกครั้ง']);
    await reopenAction.click();
    await reason.fill('ผู้ดูแลเปิดให้');
    await reopenSubmit.click();
    await expect(state).toHaveText('เปิดอยู่');
    await expect(page.locator('#stocktake-round-actions')).toHaveCount(0);
    await expect(page.locator('[data-testid="stocktake-round-history"] li').last()).toHaveText(/^เปิดรอบอีกครั้ง โดย admin_close เมื่อ .+เหตุผล: ผู้ดูแลเปิดให้$/);
    // A Read-only User is offered neither, the actions waiting for the session's CSRF token too.
    await closeBeside(round);
    await switchActor(page, context, readerUserId);
    await page.goto(roundUrl);
    await expect(state).toHaveText('ปิดรอบแล้ว');
    await twoFrames(page);
    await Promise.all((await page.requests()).map((request) => request.response()));
    await twoFrames(page);
    await expect(page.locator('#stocktake-round-actions')).toHaveCount(0);

    // The Supply Officer loses the role with each form open: nothing changes and the form goes, and does not come back with it.
    await switchActor(page, context, officerUserId);
    await page.goto(roundUrl);
    await reopenAction.click();
    await reason.fill('ไม่มีสิทธิ์');
    await setRole('READ_ONLY');
    await reopenSubmit.click();
    await expect(page.locator('#stocktake-round-actions')).toHaveCount(0);
    await expect(state).toHaveText('ปิดรอบแล้ว');
    await setRole('SUPPLY_OFFICER');
    await readAgain(page);
    await expect(reopenAction).toBeVisible();
    await expect(reopenSubmit).toHaveCount(0);
    await reopenBeside(round);
    await page.goto(roundUrl);
    await closeAction.click();
    await expect(closeSubmit).toBeVisible();
    await setRole('READ_ONLY');
    await closeSubmit.click();
    await expect(page.locator('#stocktake-round-actions')).toHaveCount(0);
    await expect(state).toHaveText('เปิดอยู่');
    await setRole('SUPPLY_OFFICER');
    await readAgain(page);
    await expect(closeAction).toBeVisible();
    await expect(closeSubmit).toHaveCount(0);

    // The session goes: the save asks for a sign-in.
    await closeAction.click();
    await signOutAfterRead(summary.first());
    await closeSubmit.click();
    await expect(page).toHaveURL(/\/login$/);
  });
});
