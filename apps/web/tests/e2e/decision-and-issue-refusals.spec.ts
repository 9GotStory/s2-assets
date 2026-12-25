import { test, expect, type Page } from '@playwright/test';
import { actorSwitch } from './support/actors.ts';
import { startJourneyStack, type JourneyStack } from './support/journey-stack.ts';
import { bangkokToday, daysAgo, expectThaiAlone, retry, thai } from './support/refusal-journey.ts';
import { CatalogListService } from '../../../api/src/services/catalog-list.service.ts';
import { MaterialIssueService } from '../../../api/src/services/material-issue.service.ts';
import { MaterialRequestDecisionService } from '../../../api/src/services/material-request-decision.service.ts';
import { MaterialRequestService } from '../../../api/src/services/material-request.service.ts';
import { OpeningBalanceService } from '../../../api/src/services/opening-balance.service.ts';
import type { RefusalProblem } from '../../../api/src/services/refusal-reason.ts';
import { RequestableMaterialService } from '../../../api/src/services/requestable-material.service.ts';
import { StockMaterialService } from '../../../api/src/services/stock-material.service.ts';

// #365 T3 (#369, start decision 8073927608, SQ2): the reasons a Decision (ผลการพิจารณา) and a Material Issue
// (การจ่ายวัสดุ) are refused, in Thai: a decide (#369.1), a Decision Revision (#369.2), a Material Issue (#369.3), and the
// reasons no form can cause on its own (#369.4). Each journey makes its own data.
test.describe.serial('Decision and Material Issue refusals in Thai: Real SPA -> Composed API -> PostgreSQL (Seam B)', () => {
  let stack: JourneyStack | undefined;
  let pool: JourneyStack['pool'];
  let targetBaseUrl: string;
  let sessionService: JourneyStack['sessionService'];

  let officerUserId: string;
  let requesterUserId: string;
  let reamId: string;
  let packId: string;
  let sheetId: string;

  // A Stock Material named `name` counted in รีม, and in ห่อ of half a รีม: its id.
  const inReams = async (name: string) =>
    (
      await new StockMaterialService({ db: pool }).create(
        officerUserId,
        { name, base_unit: { unit_id: reamId, whole_number_only: false }, alternate_units: [{ unit_id: packId, conversion_factor: '0.5', whole_number_only: false }] },
        retry()
      )
    ).stock_material_id;

  // The Opening Balance of `asOfDate` holding `quantity` of `material` in `unit`, confirmed: its id and number.
  const holding = async (material: string, quantity: string, asOfDate = daysAgo(10), unit = reamId) => {
    const balances = new OpeningBalanceService({ db: pool });
    const { opening_balance_id: id } = await balances.create(
      officerUserId,
      { as_of_date: asOfDate, source: 'สมุดคุมวัสดุ', lines: [{ stock_material_id: material, unit_id: unit, quantity }] },
      retry()
    );
    const { opening_balance_number: number } = await balances.confirm(officerUserId, id, { expected_version: 1 }, retry());
    return { id, number };
  };

  // A Requestable Material named `name`, counted in รีม, with `materials` as its Compatible Stock Materials: its id, and
  // what ends the last of them.
  const requestable = async (name: string, wholeNumberOnly: boolean, materials: string[]) => {
    const requestables = new RequestableMaterialService({ db: pool });
    const { requestable_material_id: id } = await requestables.create(officerUserId, { name, request_unit_id: reamId, whole_number_only: wholeNumberOnly }, retry());
    for (const [index, material] of materials.entries()) {
      await requestables.addCompatibleStockMaterial(officerUserId, id, { stock_material_id: material, expected_version: index + 1 }, retry());
    }
    const endLast = () => requestables.endCompatibleStockMaterial(officerUserId, id, materials.at(-1)!, { expected_version: materials.length + 1 }, retry());
    return { id, endLast };
  };

  // The Requester's Material Request of 10 รีม of each of `requestables`: its id and its Requested Items' ids.
  const requestOf = async (...requestables: string[]) => {
    const { material_request_id: id } = await new MaterialRequestService({ db: pool }).create(
      requesterUserId,
      { requested_items: requestables.map((requestable_material_id) => ({ requestable_material_id, requested_quantity: '10' })) },
      retry()
    );
    const itemIds = (await pool.query('SELECT id FROM requested_items WHERE material_request_id = $1 ORDER BY position', [id])).rows.map((row) => row.id as string);
    return { id, itemIds };
  };

  // ให้จ่าย on the Requested Item `itemId` at `version`: `plan` gives each Stock Material's quantity in รีม.
  const allow = (requestId: string, itemId: string, version: number, plan: Record<string, string>, reason: string) =>
    new MaterialRequestDecisionService({ db: pool }).decide(
      officerUserId,
      requestId,
      itemId,
      { expected_version: version, outcome: 'ALLOWED', planned_allocations: Object.entries(plan).map(([stock_material_id, quantity]) => ({ stock_material_id, quantity })), reason },
      { mayCancelAs: null, mayDecide: true, mayViewPlan: true, mayIssue: true },
      retry()
    );

  test.beforeAll(async () => {
    test.setTimeout(120_000);
    stack = await startJourneyStack();
    ({ pool, sessionService, baseUrl: targetBaseUrl } = stack);
    officerUserId = await stack.createUser('officer_issue_refusal', 'SUPPLY_OFFICER');
    requesterUserId = await stack.createUser('requester_issue_refusal', 'REQUESTER');
    const lists = new CatalogListService({ db: pool });
    reamId = (await lists.add(officerUserId, 'unit', { name: 'รีม' }, retry())).id;
    packId = (await lists.add(officerUserId, 'unit', { name: 'ห่อ' }, retry())).id;
    sheetId = (await lists.add(officerUserId, 'unit', { name: 'แผ่น' }, retry())).id;
  });

  test.afterAll(() => stack?.close());

  const { loginAs } = actorSwitch(() => sessionService, () => targetBaseUrl);

  // The decide form open on `page`: a Stock Material's quantity and row, and its save, refused with `onRow` on the row of
  // each Stock Material it names, nothing on the others, and `above` above the form.
  const decideForm = (page: Page) => {
    const quantityOf = (material: string) => page.locator(`#requested-item-decide-quantity-${material}`);
    const rowOf = (material: string) => page.locator('[data-testid="requested-item-decide-row"]').filter({ has: quantityOf(material) });
    const submit = page.locator('#requested-item-decide-submit');
    return {
      quantityOf,
      submit,
      reason: page.locator('#requested-item-decide-reason'),
      refusedFor: async (onRow: Record<string, string>, ...above: string[]) => {
        await submit.click();
        await expect(page.locator('[data-testid="requested-item-decide-refused"]')).toContainText('ยังบันทึกผลการพิจารณาไม่ได้ กรุณาแก้ไขตามที่ระบุ');
        await expect(page.locator('[data-testid="requested-item-decide-problems"] li')).toHaveText(above);
        for (const [material, text] of Object.entries(onRow)) {
          await expect(rowOf(material).getByRole('alert')).toHaveText(text);
        }
        await expect(page.locator('[data-testid="requested-item-decide-row"]').getByRole('alert')).toHaveCount(Object.keys(onRow).length);
      },
    };
  };

  // The issue form open on `page`: a Stock Material's row, by its name, and its save, refused with `onRow` on the line of
  // the Stock Material `name` and `above` above the lines, on the summary and back on the entry.
  const issueForm = (page: Page) => {
    const rowOf = (name: string) => page.locator('[data-testid^="issue-row-0-"], [data-testid^="issue-row-1-"]').filter({ hasText: name });
    const summaryLines = page.locator('[data-testid^="issue-summary-line-"]');
    const send = async () => {
      await page.locator('#material-issue-review').click();
      await page.locator('#material-issue-submit').click();
    };
    return {
      rowOf,
      summaryLines,
      send,
      quantityOf: (name: string) => rowOf(name).getByRole('textbox'),
      unitOf: (name: string) => rowOf(name).getByRole('combobox'),
      back: () => page.locator('#material-issue-cancel').click(),
      refusedFor: async (name: string, onRow: string[], above: string[] = []) => {
        await send();
        await expect(page.locator('[data-testid="material-issue-refused"]')).toContainText('ยังบันทึกการจ่ายวัสดุไม่ได้ กรุณากด "แก้ไข" แล้วแก้ตามที่ระบุ');
        await expect(summaryLines.filter({ hasText: name }).getByRole('alert')).toHaveText(onRow);
        await expect(summaryLines.getByRole('alert')).toHaveCount(onRow.length);
        await expect(page.locator('[data-testid="material-issue-problems"] li')).toHaveText(above);
        await expectThaiAlone(page.locator('#material-issue-form'));
        await page.locator('#material-issue-cancel').click();
        await expect(rowOf(name).getByRole('alert')).toHaveText(onRow);
        await expect(page.locator('[data-testid^="issue-row-problems-"]')).toHaveCount(onRow.length === 0 ? 0 : 1);
        await expect(page.locator('[data-testid="material-issue-entry-problems"] li')).toHaveText(above);
        await expectThaiAlone(page.locator('#material-issue-entry'));
      },
    };
  };

  test('Journey #369.1: a Supply Officer deciding a Requested Item reads each reason in Thai on the row it is about, a sum above จำนวนที่ขอ above the form with both figures, and that a Stock Material stopped being usable while the form was open, puts it right and saves', async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    const store = await inReams('กระดาษพิจารณา (คลัง)');
    const spare = await inReams('กระดาษพิจารณา (สำรอง)');
    const paper = await requestable('กระดาษพิจารณา', true, [store, spare]);
    const { id: requestId } = await requestOf(paper.id);
    await loginAs(context, officerUserId);
    await page.goto(`${targetBaseUrl}/material-requests/${requestId}`);
    await page.locator('[data-testid="requested-item-decide-0"]').click();
    const { quantityOf, reason, refusedFor, submit } = decideForm(page);
    const form = page.locator('#requested-item-decide-form');
    await reason.fill('มีในคลังไม่พอ');

    // Refused before any lock (400) and under it (409), each on the row alone, though it is the only one sent.
    for (const [typed, text] of [
      ['สิบ', 'จำนวนที่จะจ่ายต้องเป็นตัวเลข และไม่ใส่จุลภาค (,)'],
      ['0', 'จำนวนที่จะจ่ายต้องมากกว่า 0'],
      ['1.23456', 'จำนวนที่จะจ่ายมีทศนิยมได้ไม่เกิน 4 ตำแหน่ง'],
      ['1.5', 'จำนวนที่จะจ่ายต้องเป็นจำนวนเต็มรีม'],
    ]) {
      await quantityOf(spare).fill(typed);
      await refusedFor({ [spare]: text });
      await expectThaiAlone(form);
    }

    // The sum above จำนวนที่ขอ, alone and beside a row's own reason.
    await quantityOf(store).fill('9');
    await refusedFor({ [spare]: 'จำนวนที่จะจ่ายต้องเป็นจำนวนเต็มรีม' }, 'จำนวนที่ให้จ่าย 10.5 รีม เกินจำนวนที่ขอ 10 รีม');
    await quantityOf(spare).fill('3');
    await refusedFor({}, 'จำนวนที่ให้จ่าย 12 รีม เกินจำนวนที่ขอ 10 รีม');
    await expectThaiAlone(form);

    await quantityOf(spare).fill('1');
    await reason.fill('มีในคลัง\u0007ไม่พอ');
    await refusedFor({}, 'เหตุผล/หมายเหตุมีอักขระที่ใช้ไม่ได้');
    await reason.fill('');

    // Another officer ends กระดาษพิจารณา (สำรอง) as a Compatible Stock Material while the form is open.
    await paper.endLast();
    await refusedFor({ [spare]: 'วัสดุนี้ไม่ใช่วัสดุที่ใช้จ่ายได้ของรายการที่ขอแล้ว' });
    await expectThaiAlone(form);

    await quantityOf(spare).fill('');
    await quantityOf(store).fill('10');
    await submit.click();
    await expect(form).toHaveCount(0);
    await expect(page.locator('[data-testid="requested-item-state-0"]')).toHaveText('ให้จ่าย');
  });

  test('Journey #369.2: a Supply Officer revising a Decision reads in Thai that nothing changed and that จำนวนที่ให้จ่าย is below จ่ายแล้ว, with both figures, for less and for ไม่ให้จ่าย, puts it right and saves', async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    const store = await inReams('กระดาษแก้ผล (คลัง)');
    await holding(store, '20');
    const paper = await requestable('กระดาษแก้ผล', true, [store]);
    const { id: requestId, itemIds } = await requestOf(paper.id);
    await allow(requestId, itemIds[0], 1, { [store]: '10' }, 'ให้ครบตามที่ขอ');
    await new MaterialIssueService({ db: pool }).record(
      officerUserId,
      requestId,
      { expected_version: 2, issue_date: bangkokToday(), lines: [{ requested_item_id: itemIds[0], stock_material_id: store, quantity: '4' }] },
      retry()
    );

    await loginAs(context, officerUserId);
    await page.goto(`${targetBaseUrl}/material-requests/${requestId}`);
    await page.locator('[data-testid="requested-item-revise-0"]').click();
    const { quantityOf, reason, refusedFor, submit } = decideForm(page);
    const form = page.locator('#requested-item-decide-form');
    await expect(reason).toHaveValue('ให้ครบตามที่ขอ');
    await refusedFor({}, 'ยังไม่มีการแก้ไขใดให้บันทึก');
    await expectThaiAlone(form);

    await reason.fill('ผู้ขอ\u0007คืนโควตา');
    await refusedFor({}, 'เหตุผล/หมายเหตุมีอักขระที่ใช้ไม่ได้');
    await reason.fill('ผู้ขอใช้น้อยลง');
    await quantityOf(store).fill('2');
    await refusedFor({}, 'จำนวนที่ให้จ่าย 2 รีม น้อยกว่าที่จ่ายแล้ว 4 รีม');
    await expectThaiAlone(form);
    await page.locator('#requested-item-decide-denied').check();
    await refusedFor({}, 'จำนวนที่ให้จ่าย 0 รีม น้อยกว่าที่จ่ายแล้ว 4 รีม');

    await page.locator('#requested-item-decide-allowed').check();
    await quantityOf(store).fill('6');
    await submit.click();
    await expect(form).toHaveCount(0);
    await expect(page.locator('[data-testid="requested-item-issued-0"]')).toHaveText('จ่ายแล้ว 4 รีม\nค้างจ่าย 2 รีม');
  });

  test('Journey #369.3: a Supply Officer issuing materials reads each reason in Thai on the line it is about, or above the lines for วันที่จ่าย, ผู้รับวัสดุ and หมายเหตุ, on the summary and back on the entry, opens the Opening Balance วันที่จ่าย must come after, reads that a หน่วยนับ and a Stock Material stopped being usable while the form was open, puts it right and saves', async ({
    page,
    context,
  }) => {
    test.setTimeout(180_000);
    const [store, counted, fresh, ended, sheets] = ['กระดาษจ่าย (คลัง)', 'กระดาษจ่าย (นับวันนี้)', 'กระดาษจ่าย (ใหม่)', 'กระดาษจ่าย (เลิก)', 'กระดาษสี (แผ่น)'];
    const [storeId, countedId, freshId, endedId] = [await inReams(store), await inReams(counted), await inReams(fresh), await inReams(ended)];
    // Counted in แผ่น, whole, with รีม of 300 แผ่น: a single แผ่น is no exact รีม.
    const { stock_material_id: sheetsId } = await new StockMaterialService({ db: pool }).create(
      officerUserId,
      { name: sheets, base_unit: { unit_id: sheetId, whole_number_only: true }, alternate_units: [{ unit_id: reamId, conversion_factor: '300', whole_number_only: false }] },
      retry()
    );
    await holding(storeId, '20');
    await holding(endedId, '20');
    await holding(sheetsId, '3000', daysAgo(10), sheetId);
    const today = bangkokToday();
    const balance = await holding(countedId, '20', today);
    const paper = await requestable('กระดาษจ่าย', true, [storeId, countedId, freshId, endedId]);
    const colored = await requestable('กระดาษสี', false, [sheetsId]);
    const { id: requestId, itemIds } = await requestOf(paper.id, colored.id);
    await allow(requestId, itemIds[0], 1, { [storeId]: '7', [countedId]: '1', [freshId]: '1', [endedId]: '1' }, 'ให้ครบ');
    await allow(requestId, itemIds[1], 2, { [sheetsId]: '10' }, 'ให้ครบ');

    await loginAs(context, officerUserId);
    const issueUrl = `${targetBaseUrl}/material-requests/${requestId}/issue`;
    await page.goto(issueUrl);
    const { quantityOf, unitOf, refusedFor, send, summaryLines } = issueForm(page);

    // The quantity of a line in the Request Unit, refused before any lock (400) and under it (409).
    for (const [typed, text] of [
      ['0', 'จำนวนที่จ่ายต้องมากกว่า 0'],
      ['สิบ', 'จำนวนที่จ่ายต้องเป็นตัวเลข และไม่ใส่จุลภาค (,)'],
      ['1.23456', 'จำนวนที่จ่ายมีทศนิยมได้ไม่เกิน 4 ตำแหน่ง'],
      ['1.5', 'จำนวนที่จ่ายต้องเป็นจำนวนเต็มรีม'],
    ]) {
      await quantityOf(store).fill(typed);
      await refusedFor(store, [text]);
    }
    // In another Unit: 3 ห่อ are 1.5 รีม, and the second line alone is wrong.
    await quantityOf(store).fill('3');
    await unitOf(store).selectOption({ label: 'ห่อ' });
    await refusedFor(store, ['จำนวนที่จ่ายคิดเป็น 1.5 รีม ต้องเป็นจำนวนเต็มรีม']);
    await quantityOf(store).fill('2');
    await quantityOf(sheets).fill('1');
    await unitOf(sheets).selectOption({ label: 'แผ่น' });
    await refusedFor(sheets, ['จำนวนที่จ่ายไม่ลงตัวเป็นรีมในทศนิยม 4 ตำแหน่ง']);
    await quantityOf(sheets).fill('1.5');
    await refusedFor(sheets, ['จำนวนที่จ่ายต้องเป็นจำนวนเต็มในหน่วยนับนี้']);
    await quantityOf(sheets).fill('');

    // วันที่จ่าย, ผู้รับวัสดุ and หมายเหตุ, above the lines.
    const date = page.locator('#material-issue-date');
    await date.fill(daysAgo(-1));
    await refusedFor(store, [], [`วันที่จ่ายต้องไม่หลังวันนี้ (${thai(today)})`]);
    await date.fill(daysAgo(1));
    await refusedFor(store, [], [`วันที่จ่ายต้องไม่ก่อนวันที่สร้างคำขอเบิก (${thai(today)})`]);
    await date.fill(today);
    for (const [field, text] of [
      ['#material-issue-recipient', 'ผู้รับวัสดุมีอักขระที่ใช้ไม่ได้'],
      ['#material-issue-note', 'หมายเหตุมีอักขระที่ใช้ไม่ได้'],
    ]) {
      await page.locator(field).fill('ผู้รับ\u0007แทน');
      await refusedFor(store, [], [text]);
      await page.locator(field).fill('ผู้รับแทน');
    }

    // A Stock Material with no Stock Movement, and one ended as a Compatible Stock Material while the form is open.
    await quantityOf(fresh).fill('1');
    await refusedFor(fresh, ['วัสดุนี้ยังไม่มีรายการเคลื่อนไหว']);
    await quantityOf(fresh).fill('');
    await quantityOf(ended).fill('1');
    await paper.endLast();
    await refusedFor(ended, ['วัสดุนี้ไม่ใช่วัสดุที่ใช้จ่ายได้ของรายการที่ขอแล้ว']);
    await quantityOf(ended).fill('');

    // ห่อ made Inactive on กระดาษจ่าย (คลัง) while the form is open.
    await new StockMaterialService({ db: pool }).replaceUnits(
      officerUserId,
      storeId,
      {
        expected_version: 1,
        base_unit: { unit_id: reamId, whole_number_only: false },
        alternate_units: [{ unit_id: packId, conversion_factor: '0.5', whole_number_only: false, is_active: false }],
      },
      retry()
    );
    await refusedFor(store, ['หน่วยนับที่เลือกหยุดใช้กับวัสดุนี้แล้ว']);
    await unitOf(store).selectOption({ label: 'รีม' });

    // A Stock Material counted today: its Opening Balance is linked from the line, on the entry and on the summary.
    await quantityOf(counted).fill('1');
    const dateText = `วันที่จ่ายต้องหลัง ${thai(today)} เพราะ ${counted} มียอดตั้งต้น ณ วันนั้น (เลขที่ยอดตั้งต้น ${balance.number})`;
    await refusedFor(counted, [dateText]);
    const link = page.getByRole('link', { name: `เลขที่ยอดตั้งต้น ${balance.number}` });
    await expect(link).toHaveAttribute('href', `/opening-balances/${balance.id}`);
    await send();
    await summaryLines.filter({ hasText: counted }).getByRole('link').click();
    await expect(page).toHaveURL(`${targetBaseUrl}/opening-balances/${balance.id}`);
    await expect(page.getByRole('heading', { level: 1 })).toContainText(`เลขที่ยอดตั้งต้น ${balance.number}`);

    // Refused again on a new form, then put right in place, it saves.
    await page.goto(issueUrl);
    await quantityOf(store).fill('2');
    await quantityOf(counted).fill('1');
    await refusedFor(counted, [dateText]);
    await quantityOf(counted).fill('');
    await send();
    await expect(page).toHaveURL(`${targetBaseUrl}/material-requests/${requestId}`);
    await expect(page.locator('[data-testid="requested-item-issued-0"]')).toHaveText('จ่ายแล้ว 2 รีม\nค้างจ่าย 8 รีม');
  });

  test('Journey #369.4: the reasons neither form can cause on its own read in Thai too, on the row or line they are about or above it, and one whose code the page does not know shows the API’s message', async ({ page, context }) => {
    test.setTimeout(120_000);
    const store = 'กระดาษจำลอง (คลัง)';
    const storeId = await inReams(store);
    await holding(storeId, '20');
    const paper = await requestable('กระดาษจำลอง', true, [storeId]);
    const { id: requestId, itemIds } = await requestOf(paper.id);
    const request_unit = { unit_id: reamId, name: 'รีม' };
    const unknown = (field: string) => ({ field, message: `${field} breaks a new rule`, code: 'NEW_RULE' }) as unknown as RefusalProblem;
    // Answers each save at `path` with the problems the caller sets.
    let problems: RefusalProblem[] = [];
    const answer = (path: string, code: string) =>
      page.route(
        (url) => url.pathname.endsWith(path),
        (route) => (route.request().method() === 'POST' ? route.fulfill({ status: 409, json: { statusCode: 409, code, message: 'refused', problems } }) : route.fallback())
      );

    await loginAs(context, officerUserId);
    await answer('/decision', 'NOT_DECIDABLE');
    await page.goto(`${targetBaseUrl}/material-requests/${requestId}`);
    await page.locator('[data-testid="requested-item-decide-0"]').click();
    const decide = decideForm(page);
    await decide.quantityOf(storeId).fill('10');
    problems = [
      { field: 'planned_allocations[0].stock_material_id', message: 'refused', code: 'REQUEST_UNIT_NOT_ACTIVE', request_unit },
      { field: 'reason', message: 'refused', code: 'REQUIRED_BELOW_REQUESTED_QUANTITY', allowed_quantity: '6', requested_quantity: '10', request_unit },
      { field: 'reason', message: 'refused', code: 'REQUIRED' },
      { field: 'planned_allocations', message: 'refused', code: 'NO_LINE' },
      { field: 'planned_allocations', message: 'refused', code: 'TOO_MANY_LINES', max_lines: 50 },
    ];
    await decide.refusedFor(
      { [storeId]: 'วัสดุนี้ไม่มีหน่วยที่ขอ (รีม) หรือหยุดใช้หน่วยนี้แล้ว' },
      'ต้องระบุเหตุผล/หมายเหตุ เพราะจำนวนที่ให้จ่าย 6 รีม น้อยกว่าจำนวนที่ขอ 10 รีม',
      'ยังไม่ได้ระบุเหตุผล/หมายเหตุ',
      'ต้องมีอย่างน้อย 1 รายการ',
      'มีรายการได้ไม่เกิน 50 รายการ'
    );
    await expectThaiAlone(page.locator('#requested-item-decide-form'));
    problems = [unknown('planned_allocations[0].quantity'), unknown('reason')];
    await decide.refusedFor({ [storeId]: 'planned_allocations[0].quantity breaks a new rule' }, 'reason breaks a new rule');

    await allow(requestId, itemIds[0], 1, { [storeId]: '10' }, 'ให้ครบ');
    await answer('/material-issues', 'NOT_ISSUABLE');
    await page.goto(`${targetBaseUrl}/material-requests/${requestId}/issue`);
    const issue = issueForm(page);
    await issue.quantityOf(store).fill('1');
    const at = (field: string) => ({ field: `lines[0].${field}`, message: 'refused' });
    problems = [
      { field: 'issue_date', message: 'refused', code: 'NOT_A_DATE' },
      { field: 'recipient_name', message: 'refused', code: 'TOO_LONG', max_length: 200 },
      { field: 'lines', message: 'refused', code: 'NO_LINE' },
      { ...at('requested_item_id'), code: 'UNKNOWN_REQUESTED_ITEM' },
      { ...at('requested_item_id'), code: 'NO_REMAINING_TO_ISSUE', requested_item_state: 'ISSUE_COMPLETE' },
      { ...at('stock_material_id'), code: 'REPEATED_REQUESTED_ITEM_AND_STOCK_MATERIAL', repeated_line: 0 },
      { ...at('stock_material_id'), code: 'REQUEST_UNIT_NOT_ACTIVE', request_unit },
      { ...at('unit_id'), code: 'UNKNOWN_UNIT' },
    ];
    await issue.refusedFor(
      store,
      [
        'รายการที่ขอนี้ไม่อยู่ในคำขอเบิกนี้',
        'รายการที่ขอนี้จ่ายเสร็จแล้ว ไม่มีค้างจ่าย',
        'มีรายการที่ขอและวัสดุนี้มากกว่า 1 รายการ',
        'วัสดุนี้ไม่มีหน่วยที่ขอ (รีม) หรือหยุดใช้หน่วยนี้แล้ว',
        'วัสดุนี้ไม่มีหน่วยนับที่เลือก',
      ],
      ['วันที่จ่ายยังไม่ได้ระบุหรือไม่ใช่วันที่ที่ถูกต้อง', 'ผู้รับวัสดุยาวได้ไม่เกิน 200 ตัวอักษร', 'ต้องมีอย่างน้อย 1 รายการ']
    );
    problems = [unknown('issue_date'), unknown('lines[0].quantity')];
    await issue.send();
    await expect(page.locator('[data-testid="material-issue-problems"] li')).toHaveText(['issue_date breaks a new rule']);
    await expect(page.locator('[data-testid="issue-summary-problems-0"] p')).toHaveText(['lines[0].quantity breaks a new rule']);
    await issue.back();
    await expect(page.locator('[data-testid="material-issue-entry-problems"] li')).toHaveText(['issue_date breaks a new rule']);
    await expect(issue.rowOf(store).getByRole('alert')).toHaveText(['lines[0].quantity breaks a new rule']);

    // A refusal that carries no problems shows its message above the summary, and no list.
    await page.route(
      (url) => url.pathname.endsWith('/material-issues'),
      (route) => route.fulfill({ status: 409, json: { statusCode: 409, code: 'NEW_REFUSAL', message: 'The Material Issue is refused' } })
    );
    await issue.send();
    await expect(page.locator('[data-testid="material-issue-form-error"]')).toHaveText('The Material Issue is refused');
    await expect(page.locator('[data-testid="material-issue-refused"]')).toHaveCount(0);
  });
});
