import { test, expect, type Route } from '@playwright/test';
import { actorSwitch } from './support/actors.ts';
import { holdRead } from './support/held-read.ts';
import { startJourneyStack, type JourneyStack } from './support/journey-stack.ts';
import { expectNoSidewaysScroll, readAgain } from './support/page-state.ts';
import { retry, thai } from './support/refusal-journey.ts';
import { signOutAfterRead } from './support/sign-out.ts';
import { AcquisitionService } from '../../../api/src/services/acquisition.service.ts';
import { AssetService } from '../../../api/src/services/asset.service.ts';

// #420 (Product Owner decisions 8237468224): a saved Acquisition is found again on "รายการการได้มา", and chosen by a search
// when an Asset is registered, alone or several at once. The first journey starts with no Acquisition; each later one finds
// its own by a word no other holds.
test.describe.serial('Finding a saved Acquisition: Real SPA -> Composed API -> PostgreSQL (Seam B - #420)', () => {
  let stack: JourneyStack | undefined;
  let targetBaseUrl: string;
  let sessionService: JourneyStack['sessionService'];
  let custodianUserId: string;
  let otherCustodianUserId: string;
  let officerUserId: string;

  test.beforeAll(async () => {
    test.setTimeout(120_000);
    stack = await startJourneyStack();
    ({ sessionService, baseUrl: targetBaseUrl } = stack);
    custodianUserId = await stack.createUser('custodian_acquisitions', 'ASSET_CUSTODIAN');
    otherCustodianUserId = await stack.createUser('other_custodian_acquisitions', 'ASSET_CUSTODIAN');
    officerUserId = await stack.createUser('officer_acquisitions', 'SUPPLY_OFFICER');
  });

  test.afterAll(() => stack?.close());

  const { loginAs, switchActor } = actorSwitch(() => sessionService, () => targetBaseUrl);

  test.use({ viewport: { width: 390, height: 844 } });

  const recordAcquisition = async (facts: Record<string, string>): Promise<string> =>
    (await new AcquisitionService({ db: stack!.pool }).createAcquisition(custodianUserId, facts, retry())).id;
  const linkedAcquisitionOf = async (assetName: string): Promise<(string | null)[]> =>
    (await stack!.pool.query('SELECT acquisition_id FROM assets WHERE name = $1', [assetName])).rows.map(({ acquisition_id: id }) => id);
  const answerWith = (status: number) => (route: Route) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ code: 'TEST' }) });

  test('Journey 420.1: an Asset Custodian opens the list from the Dashboard, pages through it, finds one by text and by having no Asset, and opens it', async ({ page, context }) => {
    test.setTimeout(120_000);
    const table = page.locator('#acquisition-list-table');
    const rows = table.locator('tbody tr');
    const count = page.locator('#acquisition-list-count');
    const withoutAsset = page.locator('#acquisition-without-asset');
    await loginAs(context, custodianUserId);

    await page.goto(`${targetBaseUrl}/dashboard`);
    await page.locator('#nav-acquisition-list').click();
    await expect(page).toHaveURL(`${targetBaseUrl}/acquisitions`);
    const empty = page.locator('#acquisition-list-empty');
    await expect(empty).toHaveText('ยังไม่มีการได้มาที่บันทึกไว้');
    await expect(count).toHaveCount(0);
    for (const query of ['without_asset=true', 'search=x']) {
      await page.goto(`${targetBaseUrl}/acquisitions?${query}`);
      await expect(empty).toHaveText('ไม่พบการได้มาที่ค้นหา');
    }

    // The first recorded is linked to an Asset; 25 more, the last with its notes alone, push it to a second page.
    const donated = await recordAcquisition({ acquisition_type: 'รับบริจาค', acquisition_date: '2026-03-20', total_amount: '1250000.50', currency: 'THB', source_reference: 'หนังสือบริจาค ๑๒', notes: 'โต๊ะประชุม\nพร้อมเก้าอี้' });
    await new AssetService({ db: stack!.pool }).registerAsset(custodianUserId, { name: 'โต๊ะประชุม', acquisition_id: donated } as any);
    for (let n = 1; n <= 24; n++) {
      await recordAcquisition({ acquisition_type: 'จัดซื้อ', source_reference: `ใบสั่งซื้อที่ ${n}` });
    }
    const notesOnly = await recordAcquisition({ notes: 'ของเดิมก่อนมีระบบ' });
    // An address with a page that is none opens the first.
    for (const offset of ['abc', '-5']) {
      await page.goto(`${targetBaseUrl}/acquisitions?offset=${offset}`);
      await expect(count).toHaveText('รายการที่ 1–25 จาก 26');
    }
    // One past the last says so, and leads back.
    await page.goto(`${targetBaseUrl}/acquisitions?offset=50`);
    await expect(empty).toHaveText('หน้านี้ไม่มีรายการแล้ว');
    await expect(count).toHaveText('ทั้งหมด 26 รายการ');
    await page.locator('#acquisition-list-previous').click();
    await expect(page).toHaveURL(`${targetBaseUrl}/acquisitions?offset=25`);
    await expect(count).toHaveText('รายการที่ 26–26 จาก 26');
    await page.goto(`${targetBaseUrl}/acquisitions?offset=5`);
    await expect(count).toHaveText('รายการที่ 6–26 จาก 26');
    await page.locator('#acquisition-list-previous').click();
    await expect(page).toHaveURL(`${targetBaseUrl}/acquisitions`);

    await expect(table.locator('thead th')).toHaveText(['วันที่ได้มา', 'ประเภท', 'เอกสาร / สัญญาอ้างอิง', 'มูลค่ารวมทั้งชุด', 'หมายเหตุ', 'จำนวนครุภัณฑ์ที่เชื่อม']);
    await expect(rows).toHaveCount(25);
    await expect(rows.first().locator('td')).toHaveText(['ไม่ระบุวันที่', '-', '-', '-', 'ของเดิมก่อนมีระบบ', '0']);
    await expect(rows.nth(1).locator('td')).toHaveText(['ไม่ระบุวันที่', 'จัดซื้อ', 'ใบสั่งซื้อที่ 24', '-', '-', '0']);
    await expect(count).toHaveText('รายการที่ 1–25 จาก 26');
    await expect(page.locator('#acquisition-list-error')).toHaveCount(0);
    await expect(page.locator('#acquisition-list-previous')).toBeDisabled();
    await expectNoSidewaysScroll(page);

    // The page shown stays until the next one is read.
    const loading = page.getByText('กำลังโหลดรายการการได้มา...');
    await expect(loading).toHaveCount(0);
    const nextPage = await holdRead(page, /\/acquisitions\?.*offset=25/);
    await page.locator('#acquisition-list-next').click();
    await expect(page).toHaveURL(`${targetBaseUrl}/acquisitions?offset=25`);
    await expect(loading).toBeVisible();
    await expect(rows).toHaveCount(25);
    await nextPage.release();
    await expect(count).toHaveText('รายการที่ 26–26 จาก 26');
    await expect(rows.locator('td')).toHaveText([thai('2026-03-20'), 'รับบริจาค', 'หนังสือบริจาค ๑๒', '1,250,000.50 THB', 'โต๊ะประชุม พร้อมเก้าอี้', '1']);
    await expect(page.locator('#acquisition-list-next')).toBeDisabled();
    await page.locator('#acquisition-list-previous').click();
    await expect(page).toHaveURL(`${targetBaseUrl}/acquisitions`);
    await expect(count).toHaveText('รายการที่ 1–25 จาก 26');

    // Those with no Asset leave out the donated one; the filter stays with a search, and a search with the filter off.
    await withoutAsset.click();
    await expect(page).toHaveURL(`${targetBaseUrl}/acquisitions?without_asset=true`);
    await expect(count).toHaveText('รายการที่ 1–25 จาก 25');
    await page.locator('#acquisition-search').fill('โต๊ะประชุม');
    await page.locator('#acquisition-search-submit').click();
    await expect(page).toHaveURL(`${targetBaseUrl}/acquisitions?${new URLSearchParams({ search: 'โต๊ะประชุม', without_asset: 'true' })}`);
    await expect(empty).toHaveText('ไม่พบการได้มาที่ค้นหา');
    await withoutAsset.click();
    await expect(page).toHaveURL(`${targetBaseUrl}/acquisitions?${new URLSearchParams({ search: 'โต๊ะประชุม' })}`);
    await expect(rows).toHaveCount(1);
    await expect(page.getByTestId(`acquisition-row-${donated}`)).toBeVisible();
    await expect(page.getByTestId(`acquisition-row-${notesOnly}`)).toHaveCount(0);

    // A failed read hides the rows, and "ลองใหม่" brings them back.
    await page.route('**/acquisitions?*', answerWith(500));
    await readAgain(page);
    await expect(page.locator('#acquisition-list-error')).toContainText('เกิดข้อผิดพลาดในการโหลดรายการการได้มา');
    await expect(table).toHaveCount(0);
    await page.unroute('**/acquisitions?*');
    await page.locator('#acquisition-list-retry').click();
    await expect(rows).toHaveCount(1);

    await rows.locator('a').click();
    await expect(page).toHaveURL(`${targetBaseUrl}/acquisitions/${donated}`);
    await expect(page.locator('#fact-reference')).toContainText('หนังสือบริจาค ๑๒');

    // The session gone, the next page asks for a sign-in; a Supply Officer, who reads no Acquisition, is told so.
    await page.goto(`${targetBaseUrl}/acquisitions`);
    await expect(count).toHaveText('รายการที่ 1–25 จาก 26');
    await signOutAfterRead(table);
    await page.locator('#acquisition-list-next').click();
    await expect(page).toHaveURL(`${targetBaseUrl}/login`);
    await switchActor(page, context, officerUserId);
    await page.goto(`${targetBaseUrl}/acquisitions`);
    await expect(page.locator('#acquisition-list-error')).toHaveText('คุณไม่มีสิทธิ์ดูข้อมูลการได้มา (403 Forbidden)');
  });

  test('Journey 420.2: an Asset Custodian finds an Acquisition with no Asset from the register form, takes it out, chooses another and registers; with none chosen the Asset has none', async ({ page, context }) => {
    test.setTimeout(120_000);
    // One that no search below finds.
    await recordAcquisition({ notes: 'เก้าอี้พับ' });
    const wanted = await recordAcquisition({ acquisition_type: 'จ้างทำ', acquisition_date: '2026-04-02', total_amount: '9800.00', currency: 'THB', source_reference: 'สัญญาตู้เหล็ก ๑' });
    const other = await recordAcquisition({ notes: 'ตู้เหล็กรุ่นเก่า' });
    for (let n = 1; n <= 9; n++) {
      await recordAcquisition({ acquisition_type: 'จัดซื้อ', notes: `ตู้เหล็กล็อตที่ ${n}` });
    }
    const recorded: number = (await stack!.pool.query('SELECT count(*)::int AS count FROM acquisitions')).rows[0].count;
    const search = page.locator('#acquisition-search');
    const choices = page.locator('#acquisition-choices li');
    const chosen = page.locator('#acquisition-chosen');
    const count = page.locator('#acquisition-choices-count');
    const [previous, next] = [page.locator('#acquisition-choices-previous'), page.locator('#acquisition-choices-next')];
    const searching = page.getByText('กำลังค้นหาการได้มา...');
    const empty = page.locator('#acquisition-choices-empty');
    const loadingChosen = page.getByText('กำลังโหลดการได้มาที่เลือก...');
    await loginAs(context, custodianUserId);

    // The searches the page has asked for.
    const searches: string[] = [];
    page.on('request', (request) => {
      if (/\/acquisitions\?/.test(request.url())) {
        searches.push(request.url());
      }
    });
    await page.goto(`${targetBaseUrl}/assets/register`);
    await page.locator('input#name').fill('ตู้เหล็กสี่ลิ้นชัก');
    await expect(page.locator('#acquisition-choice legend')).toHaveText('การได้มาที่เชื่อมโยง');
    await expect(chosen).toHaveCount(0);
    expect(searches).toEqual([]);
    await expect(page.locator('#acquisition-choices-error')).toHaveCount(0);

    // With no text, the ten last recorded of all show, told apart by their notes too.
    const firstSearch = await holdRead(page, /\/acquisitions\?/);
    await page.locator('#acquisition-search-submit').click();
    await expect(searching).toBeVisible();
    await firstSearch.release();
    await expect(count).toHaveText(`รายการที่ 1–10 จาก ${recorded}`);
    await expect(choices.first()).toHaveText('จัดซื้อ · ตู้เหล็กล็อตที่ 9');
    await expect(searching).toHaveCount(0);
    await expect(empty).toHaveCount(0);

    // Enter searches and does not save; the ten last recorded that match show, then the next page, the last one staying
    // until it is read.
    await search.fill('ตู้เหล็กๆ');
    await search.press('Backspace');
    await expect(search).toHaveValue('ตู้เหล็ก');
    await search.press('Enter');
    await expect(count).toHaveText('รายการที่ 1–10 จาก 11');
    await expect(choices).toHaveCount(10);
    await expect(page).toHaveURL(`${targetBaseUrl}/assets/register`);
    await expect(previous).toBeDisabled();
    const secondPage = await holdRead(page, /\/acquisitions\?.*offset=10/);
    await next.click();
    await expect(searching).toBeVisible();
    await expect(choices).toHaveCount(10);
    await secondPage.release();
    await expect(count).toHaveText('รายการที่ 11–11 จาก 11');
    await expect(choices).toHaveText([`จ้างทำ · ${thai('2026-04-02')} · สัญญาตู้เหล็ก ๑ · 9,800.00 THB`]);
    await expect(next).toBeDisabled();
    await previous.click();
    await expect(count).toHaveText('รายการที่ 1–10 จาก 11');
    // The same search from another page starts at the first again.
    await next.click();
    await expect(count).toHaveText('รายการที่ 11–11 จาก 11');
    await search.press('Enter');
    await expect(count).toHaveText('รายการที่ 1–10 จาก 11');
    const chosenRead = await holdRead(page, new RegExp(`/acquisitions/${other}`));
    await page.getByTestId(`acquisition-choice-${other}`).getByRole('radio').check();
    await expect(loadingChosen).toBeVisible();
    await chosenRead.release();
    await expect(chosen).toContainText('เลือกแล้ว: ตู้เหล็กรุ่นเก่า');
    await expect(loadingChosen).toHaveCount(0);
    await expect(page.locator('#acquisition-chosen-error')).toHaveCount(0);

    // A failed read again hides what the first ones showed, and a read that works brings it back.
    await page.route('**/acquisitions**', (route) => (route.request().resourceType() === 'fetch' ? answerWith(500)(route) : route.fallback()));
    await readAgain(page);
    await expect(page.locator('#acquisition-chosen-error')).toHaveText('โหลดข้อมูลการได้มาที่เลือกไว้ไม่ได้');
    await expect(page.locator('#acquisition-choices-error')).toBeVisible();
    await expect(page.locator('#acquisition-chosen-line')).toHaveCount(0);
    await expect(choices).toHaveCount(0);
    await page.unroute('**/acquisitions**');
    await readAgain(page);
    await expect(page.locator('#acquisition-chosen-line')).toHaveText('เลือกแล้ว: ตู้เหล็กรุ่นเก่า');
    await expect(choices).toHaveCount(10);
    await expect(page.locator('#acquisition-choices-error')).toHaveCount(0);

    await search.fill('ไม่มีคำนี้');
    await page.locator('#acquisition-search-submit').click();
    await expect(empty).toHaveText('ไม่พบการได้มาที่ค้นหา');
    await expect(count).toHaveCount(0);
    await expect(chosen).toContainText('ตู้เหล็กรุ่นเก่า');
    await page.locator('#acquisition-clear').click();
    await expect(chosen).toHaveCount(0);
    await expect(search).toBeFocused();

    // A failed search says so, and the same search again reads again.
    await page.route('**/acquisitions?*', answerWith(500));
    await search.fill('สัญญาตู้เหล็ก');
    await page.locator('#acquisition-search-submit').click();
    await expect(page.locator('#acquisition-choices-error')).toHaveText('เกิดข้อผิดพลาดในการค้นหาการได้มา');
    await page.unroute('**/acquisitions?*');
    await page.locator('#acquisition-search-submit').click();
    await expect(choices).toHaveText([`จ้างทำ · ${thai('2026-04-02')} · สัญญาตู้เหล็ก ๑ · 9,800.00 THB`]);
    await choices.getByRole('radio').check();
    await expect(page.locator('#acquisition-chosen-line')).toHaveText(`เลือกแล้ว: จ้างทำ · ${thai('2026-04-02')} · สัญญาตู้เหล็ก ๑ · 9,800.00 THB`);
    await expect(chosen.locator('a')).toHaveAttribute('href', `/acquisitions/${wanted}`);
    await expectNoSidewaysScroll(page);
    await page.locator('#submit-register-btn').click();
    await expect(page).toHaveURL(new RegExp(`${targetBaseUrl}/assets/[0-9a-f-]{36}$`));
    expect(await linkedAcquisitionOf('ตู้เหล็กสี่ลิ้นชัก')).toEqual([wanted]);

    // Taken out again, the Asset is registered with none (ACQ-06).
    await page.goto(`${targetBaseUrl}/assets/register?acquisition_id=${other}`);
    await expect(chosen).toContainText('ตู้เหล็กรุ่นเก่า');
    await page.locator('#acquisition-clear').click();
    await expect(chosen).toHaveCount(0);
    await page.locator('input#name').fill('ชั้นวางของ');
    await page.locator('#submit-register-btn').click();
    await expect(page).toHaveURL(new RegExp(`${targetBaseUrl}/assets/[0-9a-f-]{36}$`));
    expect(await linkedAcquisitionOf('ชั้นวางของ')).toEqual([null]);

    // An address that names no Acquisition says so, whether the id is unknown or none at all; a failed read says that instead.
    for (const id of [crypto.randomUUID(), 'abc']) {
      await page.goto(`${targetBaseUrl}/assets/register?acquisition_id=${id}`);
      await expect(page.locator('#acquisition-chosen-error')).toHaveText('ไม่พบการได้มาที่เลือกไว้ กรุณาเอาออกแล้วค้นหาใหม่');
    }
    await page.route(`**/acquisitions/${wanted}?*`, answerWith(500));
    await page.goto(`${targetBaseUrl}/assets/register?acquisition_id=${wanted}`);
    await expect(page.locator('#acquisition-chosen-error')).toHaveText('โหลดข้อมูลการได้มาที่เลือกไว้ไม่ได้');
  });

  test('Journey 420.3: an Asset Custodian chooses one Acquisition for several Assets, and the next Asset Custodian on the page starts with no search and none chosen', async ({ page, context }) => {
    test.setTimeout(120_000);
    const shared = await recordAcquisition({ source_reference: 'ใบส่งของจอภาพ ๗' });
    const choices = page.locator('#shared-acquisition-choices li');
    const chosen = page.locator('#shared-acquisition-chosen');
    const chooseShared = async () => {
      await page.locator('#shared-acquisition-search').fill('จอภาพ');
      await page.locator('#shared-acquisition-search-submit').click();
      await expect(choices).toHaveText(['ใบส่งของจอภาพ ๗']);
      await choices.getByRole('radio').check();
      await expect(chosen).toContainText('ใบส่งของจอภาพ ๗');
    };
    await loginAs(context, custodianUserId);

    await page.goto(`${targetBaseUrl}/assets/bulk-register`);
    await chooseShared();
    await page.locator('#item-name-0').fill('จอภาพ ก');
    await page.locator('#add-row-btn').click();
    await page.locator('#item-name-1').fill('จอภาพ ข');
    // While the page does not know whether the Assets were saved, the choice is locked with the rest of the form.
    await page.route('**/assets/bulk-register', (route) => (route.request().method() === 'POST' ? route.abort() : route.fallback()));
    await page.locator('#submit-bulk-register-btn').click();
    await expect(page.locator('#uncertain-state-alert')).toBeVisible();
    await expect(page.locator('#shared-acquisition-clear')).toBeDisabled();
    await expect(page.locator('#shared-acquisition-search')).toBeDisabled();
    await expect(choices.getByRole('radio')).toBeDisabled();
    await page.unroute('**/assets/bulk-register');
    await page.locator('#retry-uncertain-btn').click();
    await expect(page.locator('#total-registered-count')).toHaveText('2');
    expect([...(await linkedAcquisitionOf('จอภาพ ก')), ...(await linkedAcquisitionOf('จอภาพ ข'))]).toEqual([shared, shared]);

    // An address whose id is no id is refused before it is sent.
    await page.goto(`${targetBaseUrl}/assets/bulk-register?acquisition_id=abc`);
    await expect(page.locator('#shared-acquisition-chosen-error')).toBeVisible();
    await page.locator('#item-name-0').fill('จอภาพ ค');
    await page.locator('#submit-bulk-register-btn').click();
    await expect(page.getByText('ไม่พบการได้มาที่เลือกไว้ กรุณาเอาออกแล้วค้นหาใหม่')).toHaveCount(2);
    await page.locator('#shared-acquisition-clear').click();
    await expect(chosen).toHaveCount(0);

    await chooseShared();
    await loginAs(context, otherCustodianUserId);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(page.locator('#item-name-0')).toHaveValue('');
    await expect(chosen).toHaveCount(0);
    await expect(choices).toHaveCount(0);
    await expect(page.locator('#shared-acquisition-search')).toHaveValue('');
  });
});
