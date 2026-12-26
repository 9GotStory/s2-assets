import { test, expect, type Page } from '@playwright/test';
import { actorSwitch } from './support/actors.ts';
import { startJourneyStack, type JourneyStack } from './support/journey-stack.ts';
import { materialRecords, materialsHandedOut } from './support/material-records.ts';
import { bangkokToday, daysAgo, expectThaiAlone, retry, thai } from './support/refusal-journey.ts';
import { CatalogListService } from '../../../api/src/services/catalog-list.service.ts';
import type { RefusalProblem } from '../../../api/src/services/refusal-reason.ts';
import { StockMaterialService } from '../../../api/src/services/stock-material.service.ts';

// #365 T5 (#371, start decision 8092509992, SQ2): the reasons a Material Return of a Material Request (#371.1), one
// without a Material Request (#371.2) and a Stock Adjustment (#371.3) are refused, in Thai, and the reasons no form can
// cause on its own (#371.4). Each journey makes its own data.
test.describe.serial('Material Return and Stock Adjustment refusals in Thai: Real SPA -> Composed API -> PostgreSQL (Seam B)', () => {
  let stack: JourneyStack | undefined;
  let pool: JourneyStack['pool'];
  let targetBaseUrl: string;
  let sessionService: JourneyStack['sessionService'];

  let officerUserId: string;
  let reamId: string;
  let packId: string;
  let sheetId: string;
  let records: ReturnType<typeof materialRecords>;
  let handedOut: ReturnType<typeof materialsHandedOut>;

  test.beforeAll(async () => {
    test.setTimeout(120_000);
    stack = await startJourneyStack();
    ({ pool, sessionService, baseUrl: targetBaseUrl } = stack);
    officerUserId = await stack.createUser('officer_return_refusal', 'SUPPLY_OFFICER');
    const requesterUserId = await stack.createUser('requester_return_refusal', 'REQUESTER');
    const lists = new CatalogListService({ db: pool });
    reamId = (await lists.add(officerUserId, 'unit', { name: 'รีม' }, retry())).id;
    packId = (await lists.add(officerUserId, 'unit', { name: 'ห่อ' }, retry())).id;
    sheetId = (await lists.add(officerUserId, 'unit', { name: 'แผ่น' }, retry())).id;
    records = materialRecords({ pool, officerUserId, requesterUserId, reamId, packId });
    handedOut = materialsHandedOut({ pool, officerUserId, records });
  });

  test.afterAll(() => stack?.close());

  const { loginAs } = actorSwitch(() => sessionService, () => targetBaseUrl);

  // A Stock Material named `name` counted in แผ่น, whole, with รีม of 300 แผ่น and ห่อ of 150, holding 3000 แผ่น: its id, and
  // what makes ห่อ Inactive.
  const inSheets = async (name: string) => {
    const units = { base_unit: { unit_id: sheetId, whole_number_only: true }, alternate_units: [{ unit_id: reamId, conversion_factor: '300', whole_number_only: false }, { unit_id: packId, conversion_factor: '150', whole_number_only: false }] };
    const materials = new StockMaterialService({ db: pool });
    const { stock_material_id: id } = await materials.create(officerUserId, { name, ...units }, retry());
    await records.holding(id, '3000', daysAgo(10), sheetId);
    const endPack = () =>
      materials.replaceUnits(
        officerUserId,
        id,
        { expected_version: 1, base_unit: units.base_unit, alternate_units: units.alternate_units.map((alternate) => ({ ...alternate, is_active: alternate.unit_id !== packId })) },
        retry()
      );
    return { id, endPack };
  };

  // The form whose ids start with `prefix`, open on `page`, and its save, refused with `onLines` on its lines, by their
  // place in the summary, and `above` above them, in the summary and back on the entry. `summaryLine` and `entryLines`
  // are the test ids of a line's problems.
  const refusedForm = (page: Page, prefix: 'material-return' | 'stock-adjustment', summaryLine: string, entryLines: string[]) => {
    const heading = prefix === 'material-return' ? 'รับคืนวัสดุ' : 'ปรับยอดวัสดุ';
    const send = async () => {
      await page.locator(`#${prefix}-review`).click();
      await page.locator(`#${prefix}-submit`).click();
    };
    const shows = async (place: 'summary' | 'entry', onLines: Record<number, string[]>, above: string[]) => {
      for (const [index, entryLine] of entryLines.entries()) {
        await expect(page.locator(`[data-testid="${place === 'summary' ? `${summaryLine}-${index}` : entryLine}"] p[role="alert"]`)).toHaveText(onLines[index] ?? []);
      }
      await expect(page.locator(`[data-testid="${prefix}-${place === 'summary' ? 'problems' : 'entry-problems'}"]`).locator('li, p')).toHaveText(above);
    };
    const back = () => page.locator(`#${prefix}-cancel`).click();
    return {
      send,
      shows,
      back,
      date: page.locator(`#${prefix}-date`),
      above: page.locator(`[data-testid="${prefix}-entry-problems"]`),
      refusedFor: async (onLines: Record<number, string[]>, above: string[] = []) => {
        await send();
        await expect(page.locator(`[data-testid="${prefix}-refused"]`)).toContainText(`ยังบันทึกการ${heading}ไม่ได้ กรุณากด "แก้ไข" แล้วแก้ตามที่ระบุ`);
        await shows('summary', onLines, above);
        await expectThaiAlone(page.locator(`#${prefix}-form`));
        await back();
        await shows('entry', onLines, above);
        await expectThaiAlone(page.locator(`#${prefix}-entry`));
      },
    };
  };

  // Adds the Stock Material `id` named `name` to a form that searches for it.
  const adding = (page: Page, prefix: 'material-return' | 'stock-adjustment') => async (name: string, id: string) => {
    await page.locator(`#${prefix}-stock-material-search`).fill(name);
    await page.locator(`#${prefix}-stock-material-search-submit`).click();
    await page.locator(`[data-testid="${prefix}-choose-${id}"]`).click();
  };

  // Fills each of `fields` with a control character, refused above the lines by what the form calls it.
  const refusedTexts = async (page: Page, fields: [string, string][], refusedFor: (onLines: Record<number, string[]>, above: string[]) => Promise<void>) => {
    for (const [field, label] of fields) {
      await page.locator(field).fill('นับ\u0007ใหม่');
      await refusedFor({}, [`${label}มีอักขระที่ใช้ไม่ได้`]);
      await page.locator(field).fill('นับใหม่');
    }
  };

  test('Journey #371.1: a Supply Officer taking back what a Material Request was issued reads each reason in Thai: a quantity or a หน่วยนับ on its own line, also one that stopped being usable while the form was open, and วันที่รับคืน with a link to the การจ่ายวัสดุ, ผู้นำมาคืน and หมายเหตุ above the lines, in the summary and back on the entry, puts it right and saves', async ({
    page,
    context,
  }) => {
    test.setTimeout(180_000);
    const sheets = await inSheets('กระดาษรับคืน (แผ่น)');
    const paper = await records.requestable('กระดาษรับคืน', false, [sheets.id]);
    const { requestId, issueId, issueNumber } = await handedOut(paper.id, '5', [[sheets.id, '5']], daysAgo(5));

    await loginAs(context, officerUserId);
    await page.goto(`${targetBaseUrl}/material-requests/${requestId}/return`);
    const { date, above, refusedFor, send } = refusedForm(page, 'material-return', 'return-summary-problems', ['return-row-problems-0-usable', 'return-row-problems-0-unusable']);
    const quantity = page.locator('#return-quantity-0-unusable');
    const unit = page.locator('#return-unit-0-unusable');
    // A right line before it: each reason is on the second alone.
    await page.locator('#return-quantity-0-usable').fill('300');
    await page.locator('#return-unit-0-usable').selectOption({ label: 'แผ่น' });

    for (const [typed, unitName, text] of [
      ['0', 'แผ่น', 'จำนวนที่รับคืนต้องมากกว่า 0'],
      ['สิบ', 'แผ่น', 'จำนวนที่รับคืนต้องเป็นตัวเลข และไม่ใส่จุลภาค (,)'],
      ['1.5', 'แผ่น', 'จำนวนที่รับคืนต้องเป็นจำนวนเต็มในหน่วยนับนี้'],
      ['1', 'แผ่น', 'จำนวนที่รับคืนไม่ลงตัวเป็นรีมในทศนิยม 4 ตำแหน่ง'],
      ['0.12345', 'รีม', 'จำนวนที่รับคืนมีทศนิยมได้ไม่เกิน 4 ตำแหน่ง'],
      ['0.001', 'รีม', 'จำนวนที่รับคืนเมื่อแปลงเป็นหน่วยนับหลักต้องเป็นจำนวนเต็ม'],
    ]) {
      await quantity.fill(typed);
      await unit.selectOption({ label: unitName });
      await refusedFor({ 1: [text] });
    }
    // Both lines together past what may still come back: each says so.
    await quantity.fill('5');
    const beyond = ['เกินจำนวนที่คืนได้ 1500 แผ่น'];
    await refusedFor({ 0: beyond, 1: beyond });

    // ห่อ made Inactive while the form is open.
    await quantity.fill('2');
    await unit.selectOption({ label: 'ห่อ' });
    await sheets.endPack();
    await refusedFor({ 1: ['หน่วยนับที่เลือกหยุดใช้กับวัสดุนี้แล้ว'] });
    await expect(unit.locator('option')).toHaveText(['แผ่น', 'รีม']);
    await unit.selectOption({ label: 'รีม' });

    await date.fill(daysAgo(-1));
    await refusedFor({}, [`วันที่รับคืนต้องไม่หลังวันนี้ (${thai(bangkokToday())})`]);
    await date.fill(daysAgo(6));
    await refusedFor({}, [`วันที่รับคืนต้องไม่ก่อนวันที่จ่าย (${thai(daysAgo(5))}) (เลขที่จ่าย ${issueNumber})`]);
    await expect(above.getByRole('link')).toHaveAttribute('href', `/material-issues/${issueId}`);
    await date.fill(bangkokToday());
    await refusedTexts(page, [['#material-return-returned-by', 'ผู้นำมาคืน'], ['#material-return-note', 'หมายเหตุ']], refusedFor);

    // Put right in place, it saves.
    await send();
    await expect(page).toHaveURL(/\/material-returns\/[0-9a-f-]{36}$/);
    await expect(page.getByRole('heading', { level: 1 })).toContainText('รับคืนวัสดุ');
  });

  test('Journey #371.2: a Supply Officer taking back material with no Material Request reads each reason in Thai: a quantity, a repeated วัสดุ by its name and ใช้ต่อได้ or ใช้ต่อไม่ได้, or a หน่วยนับ on its own line, and วันที่รับคืน with a link to the ยอดตั้งต้น, ที่มา, ผู้นำมาคืน and หมายเหตุ above the lines, in the summary and back on the entry, puts it right and saves', async ({
    page,
    context,
  }) => {
    test.setTimeout(180_000);
    const [sheetsName, countedName] = ['กระดาษไม่มีคำขอ (แผ่น)', 'กระดาษไม่มีคำขอ (นับใหม่)'];
    const sheets = await inSheets(sheetsName);
    const counted = await records.inReams(countedName);
    const balance = await records.holding(counted, '20', daysAgo(3));

    await loginAs(context, officerUserId);
    await page.goto(`${targetBaseUrl}/material-returns/new`);
    const { date, above, refusedFor, send } = refusedForm(page, 'material-return', 'return-summary-problems', ['return-line-problems-0', 'return-line-problems-1', 'return-line-problems-2']);
    const add = adding(page, 'material-return');
    await page.locator('#material-return-source').fill('คืนจากห้องประชุม');
    await add(countedName, counted);
    await page.locator('#return-line-quantity-0').fill('1');
    await add(sheetsName, sheets.id);
    const quantity = page.locator('#return-line-quantity-1');
    const unit = page.locator('#return-line-unit-1');

    for (const [typed, unitName, text] of [
      ['0', 'แผ่น', 'จำนวนที่รับคืนต้องมากกว่า 0'],
      ['สิบ', 'แผ่น', 'จำนวนที่รับคืนต้องเป็นตัวเลข และไม่ใส่จุลภาค (,)'],
      ['1.5', 'แผ่น', 'จำนวนที่รับคืนต้องเป็นจำนวนเต็มในหน่วยนับนี้'],
      ['0.12345', 'รีม', 'จำนวนที่รับคืนมีทศนิยมได้ไม่เกิน 4 ตำแหน่ง'],
      ['0.001', 'รีม', 'จำนวนที่รับคืนเมื่อแปลงเป็นหน่วยนับหลักต้องเป็นจำนวนเต็ม'],
    ]) {
      await quantity.fill(typed);
      await unit.selectOption({ label: unitName });
      await refusedFor({ 1: [text] });
    }

    // The second line again, both ใช้ต่อได้, then both ใช้ต่อไม่ได้: the วัสดุ is named, and no line's number.
    await quantity.fill('2');
    await add(sheetsName, sheets.id);
    await page.locator('#return-line-quantity-2').fill('3');
    await refusedFor({ 2: [`มี ${sheetsName} ใช้ต่อได้ มากกว่า 1 รายการ`] });
    await page.locator('#return-line-usable-1').selectOption('unusable');
    await page.locator('#return-line-usable-2').selectOption('unusable');
    await refusedFor({ 2: [`มี ${sheetsName} ใช้ต่อไม่ได้ มากกว่า 1 รายการ`] });
    await page.locator('#return-line-remove-2').click();

    // ห่อ made Inactive while the form is open.
    await unit.selectOption({ label: 'ห่อ' });
    await sheets.endPack();
    await refusedFor({ 1: ['หน่วยนับที่เลือกหยุดใช้กับวัสดุนี้แล้ว'] });
    await unit.selectOption({ label: 'รีม' });

    await date.fill(daysAgo(-1));
    await refusedFor({}, [`วันที่รับคืนต้องไม่หลังวันนี้ (${thai(bangkokToday())})`]);
    await date.fill(daysAgo(3));
    await refusedFor({}, [`วันที่รับคืนต้องหลัง ${thai(daysAgo(3))} เพราะ ${countedName} มียอดตั้งต้น ณ วันนั้น (เลขที่ยอดตั้งต้น ${balance.number})`]);
    await expect(above.getByRole('link')).toHaveAttribute('href', `/opening-balances/${balance.id}`);
    await date.fill(bangkokToday());
    await refusedTexts(page, [['#material-return-source', 'ที่มา'], ['#material-return-returned-by', 'ผู้นำมาคืน'], ['#material-return-note', 'หมายเหตุ']], refusedFor);

    // Put right in place, it saves.
    await send();
    await expect(page).toHaveURL(/\/material-returns\/[0-9a-f-]{36}$/);
    await expect(page.getByRole('heading', { level: 1 })).toContainText('รับคืนวัสดุ');
  });

  test('Journey #371.3: a Supply Officer adjusting stock reads each reason in Thai: a quantity or a หน่วยนับ on its own line, วันที่ปรับยอด with the วัสดุ and a link to its ยอดตั้งต้น, เหตุผล and หมายเหตุหลักฐาน above the lines, in the summary and back on the entry, and a ลด below nothing with คงเหลือ, puts it right and saves', async ({
    page,
    context,
  }) => {
    test.setTimeout(180_000);
    const [sheetsName, countedName] = ['กระดาษปรับยอด (แผ่น)', 'กระดาษปรับยอด (นับใหม่)'];
    const sheets = await inSheets(sheetsName);
    const counted = await records.inReams(countedName);
    const balance = await records.holding(counted, '20', daysAgo(3));

    await loginAs(context, officerUserId);
    await page.goto(`${targetBaseUrl}/stock-adjustments/new`);
    const { date, above, back, refusedFor, send } = refusedForm(page, 'stock-adjustment', 'adjustment-summary-problems', ['adjustment-line-problems-0', 'adjustment-line-problems-1']);
    const add = adding(page, 'stock-adjustment');
    await page.locator('#stock-adjustment-reason').fill('ตรวจนับประจำเดือน');
    await add(countedName, counted);
    await page.locator('#adjustment-line-direction-0').selectOption('DECREASE');
    await page.locator('#adjustment-line-quantity-0').fill('1');
    await add(sheetsName, sheets.id);
    await page.locator('#adjustment-line-direction-1').selectOption('INCREASE');
    const quantity = page.locator('#adjustment-line-quantity-1');
    const unit = page.locator('#adjustment-line-unit-1');

    for (const [typed, unitName, text] of [
      ['0', 'แผ่น', 'จำนวนต้องมากกว่า 0'],
      ['สิบ', 'แผ่น', 'จำนวนต้องเป็นตัวเลข และไม่ใส่จุลภาค (,)'],
      ['1.5', 'แผ่น', 'จำนวนต้องเป็นจำนวนเต็มในหน่วยนับนี้'],
      ['0.12345', 'รีม', 'จำนวนมีทศนิยมได้ไม่เกิน 4 ตำแหน่ง'],
      ['0.001', 'รีม', 'จำนวนเมื่อแปลงเป็นหน่วยนับหลักต้องเป็นจำนวนเต็ม'],
    ]) {
      await quantity.fill(typed);
      await unit.selectOption({ label: unitName });
      await refusedFor({ 1: [text] });
    }

    // ห่อ made Inactive while the form is open.
    await quantity.fill('2');
    await unit.selectOption({ label: 'ห่อ' });
    await sheets.endPack();
    await refusedFor({ 1: ['หน่วยนับที่เลือกหยุดใช้กับวัสดุนี้แล้ว'] });
    await unit.selectOption({ label: 'รีม' });

    await date.fill(daysAgo(-1));
    await refusedFor({}, [`วันที่ปรับยอดต้องไม่หลังวันนี้ (${thai(bangkokToday())})`]);
    await date.fill(daysAgo(3));
    await refusedFor({}, [`วันที่ปรับยอดต้องหลัง ${thai(daysAgo(3))} เพราะ ${countedName} มียอดตั้งต้น ณ วันนั้น (เลขที่ยอดตั้งต้น ${balance.number})`]);
    await expect(above.getByRole('link')).toHaveAttribute('href', `/opening-balances/${balance.id}`);
    await date.fill(bangkokToday());
    await refusedTexts(page, [['#stock-adjustment-reason', 'เหตุผล'], ['#stock-adjustment-evidence-note', 'หมายเหตุหลักฐาน']], refusedFor);

    // A ลด of more than there is: คงเหลือ and the shortfall, as before.
    await page.locator('#adjustment-line-quantity-0').fill('21');
    await send();
    await expect(page.locator('[data-testid="stock-adjustment-shortfalls"] li')).toHaveText([`${countedName}: คงเหลือ 20 รีม (ขาดอีก 1 รีม)`]);
    await expectThaiAlone(page.locator('#stock-adjustment-form'));
    await back();

    // Put right in place, it saves.
    await page.locator('#adjustment-line-quantity-0').fill('1');
    await send();
    await expect(page).toHaveURL(/\/stock-adjustments\/[0-9a-f-]{36}$/);
    await expect(page.locator('#stock-adjustment-saved')).toHaveText('บันทึกการปรับยอดวัสดุแล้ว');
  });

  test('Journey #371.4: the reasons none of the three forms can cause on its own read in Thai too, on the line they are about or above the lines, and one whose code the page does not know shows the API’s message', async ({ page, context }) => {
    test.setTimeout(120_000);
    const [storeName, spareName] = ['กระดาษตอบจำลอง (คลัง)', 'กระดาษตอบจำลอง (สำรอง)'];
    const [store, spare] = [await records.inReams(storeName), await records.inReams(spareName)];
    await records.holding(store, '20');
    const paper = await records.requestable('กระดาษตอบจำลอง', true, [store]);
    const { requestId, issueNumber } = await handedOut(paper.id, '5', [[store, '5']], daysAgo(5));
    const at = (field: string) => ({ field, message: 'refused' });
    const unknown = (field: string | null) => ({ field, message: `${field} breaks a new rule`, code: 'NEW_RULE' }) as unknown as RefusalProblem;
    // Answers each save of the three forms with `problems`.
    let problems: RefusalProblem[] | undefined = [];
    await page.route(
      (url) => /\/(material-returns|stock-adjustments)$/.test(url.pathname),
      (route) => (route.request().method() === 'POST' ? route.fulfill({ status: 409, json: { statusCode: 409, code: 'NEW_REFUSAL', message: 'The write is refused', problems } }) : route.fallback())
    );
    // A code the page does not know shows the message, on its line or above the lines; a refusal with no problems shows its
    // message above the summary, and no list.
    const showsWhatItDoesNotKnow = async (prefix: string, { send, shows, back }: ReturnType<typeof refusedForm>) => {
      problems = [unknown(null), unknown('lines[1].quantity')];
      const [onLines, above] = [{ 1: ['lines[1].quantity breaks a new rule'] }, ['null breaks a new rule']];
      await send();
      await shows('summary', onLines, above);
      await back();
      await shows('entry', onLines, above);
      problems = undefined;
      await send();
      await expect(page.locator(`[data-testid="${prefix}-form-error"]`)).toHaveText('The write is refused');
      await expect(page.locator(`[data-testid="${prefix}-refused"]`)).toHaveCount(0);
    };

    await loginAs(context, officerUserId);
    await page.goto(`${targetBaseUrl}/material-requests/${requestId}/return`);
    const returned = refusedForm(page, 'material-return', 'return-summary-problems', ['return-row-problems-0-usable', 'return-row-problems-0-unusable']);
    await page.locator('#return-quantity-0-usable').fill('1');
    await page.locator('#return-quantity-0-unusable').fill('1');
    const stock_material = { id: store, name: storeName };
    problems = [
      { ...at('lines'), code: 'NO_LINE' },
      { ...at('lines'), code: 'TOO_MANY_LINES', max_lines: 200 },
      { ...at('return_date'), code: 'NOT_A_DATE' },
      { ...at('returned_by_name'), code: 'TOO_LONG', max_length: 200 },
      { ...at('lines[0].material_issue_line_id'), code: 'UNKNOWN_ISSUE_LINE' },
      { ...at('lines[0].unit_id'), code: 'UNKNOWN_UNIT' },
      { ...at('lines[1].is_usable'), code: 'REPEATED_ISSUE_LINE', repeated_line: 0, stock_material, issue_number: issueNumber, is_usable: false },
    ];
    await returned.refusedFor(
      {
        0: ['รายการนี้ไม่มีผลแล้ว หรือไม่ได้จ่ายตามคำขอเบิกนี้', 'วัสดุนี้ไม่มีหน่วยนับที่เลือก'],
        1: [`มี ${storeName} ใช้ต่อไม่ได้ จากการจ่ายวัสดุ เลขที่จ่าย ${issueNumber} มากกว่า 1 รายการ`],
      },
      ['ต้องมีอย่างน้อย 1 รายการ', 'มีรายการได้ไม่เกิน 200 รายการ', 'วันที่รับคืนยังไม่ได้ระบุหรือไม่ใช่วันที่ที่ถูกต้อง', 'ผู้นำมาคืนยาวได้ไม่เกิน 200 ตัวอักษร']
    );
    await showsWhatItDoesNotKnow('material-return', returned);

    await page.goto(`${targetBaseUrl}/material-returns/new`);
    const loose = refusedForm(page, 'material-return', 'return-summary-problems', ['return-line-problems-0', 'return-line-problems-1']);
    await page.locator('#material-return-source').fill('คืนจากห้องประชุม');
    for (const [index, [name, id]] of [[storeName, store], [spareName, spare]].entries()) {
      await adding(page, 'material-return')(name, id);
      await page.locator(`#return-line-quantity-${index}`).fill('1');
    }
    problems = [
      { ...at('source_note'), code: 'REQUIRED' },
      { ...at('lines'), code: 'NO_LINE' },
      { ...at('lines'), code: 'TOO_MANY_LINES', max_lines: 200 },
      { ...at('return_date'), code: 'NOT_A_DATE' },
      { ...at('note'), code: 'TOO_LONG', max_length: 2000 },
      { ...at('lines[0].stock_material_id'), code: 'UNKNOWN_STOCK_MATERIAL' },
      { ...at('lines[1].unit_id'), code: 'UNKNOWN_UNIT' },
    ];
    await loose.refusedFor({ 0: ['ไม่พบวัสดุนี้'], 1: ['วัสดุนี้ไม่มีหน่วยนับที่เลือก'] }, [
      'ยังไม่ได้ระบุที่มา',
      'ต้องมีอย่างน้อย 1 รายการ',
      'มีรายการได้ไม่เกิน 200 รายการ',
      'วันที่รับคืนยังไม่ได้ระบุหรือไม่ใช่วันที่ที่ถูกต้อง',
      'หมายเหตุยาวได้ไม่เกิน 2000 ตัวอักษร',
    ]);
    await showsWhatItDoesNotKnow('material-return', loose);

    await page.goto(`${targetBaseUrl}/stock-adjustments/new`);
    const adjustment = refusedForm(page, 'stock-adjustment', 'adjustment-summary-problems', ['adjustment-line-problems-0', 'adjustment-line-problems-1']);
    await page.locator('#stock-adjustment-reason').fill('ตรวจนับประจำเดือน');
    for (const [index, [name, id]] of [[storeName, store], [spareName, spare]].entries()) {
      await adding(page, 'stock-adjustment')(name, id);
      await page.locator(`#adjustment-line-direction-${index}`).selectOption('INCREASE');
      await page.locator(`#adjustment-line-quantity-${index}`).fill('1');
    }
    problems = [
      { ...at('reason'), code: 'REQUIRED' },
      { ...at('lines'), code: 'NO_LINE' },
      { ...at('lines'), code: 'TOO_MANY_LINES', max_lines: 200 },
      { ...at('adjustment_date'), code: 'NOT_A_DATE' },
      { ...at('evidence_note'), code: 'TOO_LONG', max_length: 1000 },
      { ...at('lines[0].stock_material_id'), code: 'UNKNOWN_STOCK_MATERIAL' },
      { ...at('lines[1].stock_material_id'), code: 'REPEATED_ADJUSTED_STOCK_MATERIAL', repeated_line: 0, stock_material },
    ];
    await adjustment.refusedFor({ 0: ['ไม่พบวัสดุนี้'], 1: [`มี ${storeName} มากกว่า 1 รายการ`] }, [
      'ยังไม่ได้ระบุเหตุผล',
      'ต้องมีอย่างน้อย 1 รายการ',
      'มีรายการได้ไม่เกิน 200 รายการ',
      'วันที่ปรับยอดยังไม่ได้ระบุหรือไม่ใช่วันที่ที่ถูกต้อง',
      'หมายเหตุหลักฐานยาวได้ไม่เกิน 1000 ตัวอักษร',
    ]);
    await showsWhatItDoesNotKnow('stock-adjustment', adjustment);
  });
});
