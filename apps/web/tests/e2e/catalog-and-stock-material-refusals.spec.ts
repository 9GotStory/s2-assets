import { test, expect, type Page } from '@playwright/test';
import { actorSwitch } from './support/actors.ts';
import { startJourneyStack, type JourneyStack } from './support/journey-stack.ts';
import { expectThaiAlone, retry } from './support/refusal-journey.ts';
import { CatalogListService } from '../../../api/src/services/catalog-list.service.ts';
import { StockMaterialService } from '../../../api/src/services/stock-material.service.ts';

// #366 T1 (#382, start decision 8100326333, SQ2): the reasons a write of the shared catalog lists or of a Stock Material
// is refused, in Thai: the lists page (#382.1), "เพิ่มวัสดุ" (#382.2), the three forms of a Stock Material's page (#382.3)
// and an entry added from inside the Material Receipt form (#382.4). Each journey makes its own data.
test.describe.serial('Catalog list and Stock Material refusals in Thai: Real SPA -> Composed API -> PostgreSQL (Seam B)', () => {
  let stack: JourneyStack | undefined;
  let pool: JourneyStack['pool'];
  let targetBaseUrl: string;
  let sessionService: JourneyStack['sessionService'];
  let lists: CatalogListService;

  let officerUserId: string;
  let reamId: string;

  test.beforeAll(async () => {
    test.setTimeout(120_000);
    stack = await startJourneyStack();
    ({ pool, sessionService, baseUrl: targetBaseUrl } = stack);
    officerUserId = await stack.createUser('officer_catalog_refusal', 'SUPPLY_OFFICER');
    lists = new CatalogListService({ db: pool });
    reamId = (await lists.add(officerUserId, 'unit', { name: 'รีม' }, retry())).id;
  });

  test.afterAll(() => stack?.close());

  const { loginAs } = actorSwitch(() => sessionService, () => targetBaseUrl);

  // A text pasted with a control character.
  const PASTED = 'ข้อความ\u0007ที่วาง';

  // What an amount of the Base Unit, called `label`, is refused for while the Base Unit is whole-number-only.
  const amounts = (label: string) => [
    ['0', `${label}ต้องมากกว่า 0`],
    ['สิบ', `${label}ต้องเป็นตัวเลข และไม่ใส่จุลภาค (,)`],
    ['1.23456', `${label}มีทศนิยมได้ไม่เกิน 4 ตำแหน่ง`],
    ['100000000000000', `${label}มากเกินไป`],
    ['2.5', `${label}ต้องเป็นจำนวนเต็ม เพราะหน่วยนับหลักนับเป็นจำนวนเต็มเท่านั้น`],
  ];

  // Saves the form `prefix` and reads the one reason it is refused, in Thai alone.
  const refusalOf = (page: Page, prefix: string) => async (text: string) => {
    await page.locator(`#${prefix}-submit`).click();
    await expect(page.locator(`[data-testid="${prefix}-problems"] li`)).toHaveText([text]);
    await expectThaiAlone(page.locator(`[data-testid="${prefix}-refused"]`));
  };

  // Adds an entry called `concept` with the field `id` inside a form: a name with a control character is refused in Thai,
  // and `name` is added.
  const addsInside = async (page: Page, id: string, concept: string, name: string) => {
    const message = page.locator(`[data-testid="${id}-message"]`);
    await page.locator(`#${id}`).fill(PASTED);
    await page.locator(`#${id}-add`).click();
    await expect(message).toHaveText(`ชื่อ${concept}มีอักขระที่ใช้ไม่ได้`);
    await expect(message).toHaveAttribute('role', 'alert');
    await page.locator(`#${id}`).fill(name);
    await page.locator(`#${id}-add`).click();
    await expect(message).toHaveText(`เพิ่ม${concept} "${name}" แล้ว`);
  };

  test('Journey #382.1: a Supply Officer adding, renaming or noting an entry of each shared list reads in Thai, in the list’s own word, that a text holds a character it cannot, puts it right and saves', async ({
    page,
    context,
  }) => {
    await loginAs(context, officerUserId);
    await page.goto(`${targetBaseUrl}/stock-materials/lists`);

    for (const [kind, concept] of [
      ['brand', 'ยี่ห้อ'],
      ['material-category', 'หมวดวัสดุ'],
      ['unit', 'หน่วยนับ'],
      ['source-party', 'แหล่งที่มา'],
      ['source-type', 'วิธีได้มา'],
    ]) {
      const name = page.locator(`#${kind}-name`);
      const saved = page.locator(`[data-testid="catalog-list-${kind}-saved"]`);
      await page.locator(`#${kind}-add`).click();
      await name.fill(PASTED);
      await refusalOf(page, `${kind}-add`)(`ชื่อ${concept}มีอักขระที่ใช้ไม่ได้`);
      await expect(page.locator(`[data-testid="${kind}-add-refused"]`)).toContainText(`ยังเพิ่ม${concept}ไม่ได้ กรุณาแก้ตามรายการนี้`);
      await name.fill(`${concept}ก่อนแก้`);
      if (kind === 'source-party') {
        await page.locator('#source-party-note').fill(PASTED);
        await refusalOf(page, 'source-party-add')('หมายเหตุมีอักขระที่ใช้ไม่ได้');
        await page.locator('#source-party-note').fill('โทรก่อนไป');
      }
      await page.locator(`#${kind}-add-submit`).click();
      await expect(saved).toHaveText(`เพิ่ม${concept} "${concept}ก่อนแก้" แล้ว`);

      const row = page.locator(`#catalog-list-${kind} tbody tr`, { hasText: `${concept}ก่อนแก้` });
      await row.getByRole('button', { name: 'เปลี่ยนชื่อ' }).click();
      await name.fill(PASTED);
      await refusalOf(page, `${kind}-rename`)(`ชื่อ${concept}มีอักขระที่ใช้ไม่ได้`);
      await expect(page.locator(`[data-testid="${kind}-rename-refused"]`)).toContainText(`ยังเปลี่ยนชื่อ${concept}ไม่ได้ กรุณาแก้ตามรายการนี้`);
      await name.fill(`${concept}หลังแก้`);
      await page.locator(`#${kind}-rename-submit`).click();
      await expect(saved).toHaveText(`เปลี่ยนชื่อเป็น "${concept}หลังแก้" แล้ว`);
    }

    await page.locator('#catalog-list-source-party').getByRole('button', { name: 'แก้ไขหมายเหตุ' }).click();
    await page.locator('#source-party-note').fill(PASTED);
    await refusalOf(page, 'source-party-note')('หมายเหตุมีอักขระที่ใช้ไม่ได้');
    await expect(page.locator('[data-testid="source-party-note-refused"]')).toContainText('ยังแก้ไขหมายเหตุไม่ได้ กรุณาแก้ตามรายการนี้');
    await page.locator('#source-party-note').fill('โทรหลังเที่ยง');
    await page.locator('#source-party-note-submit').click();
    await expect(page.locator('[data-testid="catalog-list-source-party-saved"]')).toHaveText('แก้ไขหมายเหตุแหล่งที่มา "แหล่งที่มาหลังแก้" แล้ว');
  });

  test('Journey #382.2: a Supply Officer adding a Stock Material reads each reason it is refused in Thai, an Alternate Unit’s under its Unit’s name and an entry no longer used by name, puts it right and saves', async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    const { id: brandId } = await lists.add(officerUserId, 'brand', { name: 'ตราช้าง' }, retry());
    const { id: categoryId } = await lists.add(officerUserId, 'material-category', { name: 'กระดาษ' }, retry());
    const { id: packId } = await lists.add(officerUserId, 'unit', { name: 'แพ็ก' }, retry());
    const { id: boxId } = await lists.add(officerUserId, 'unit', { name: 'กล่อง' }, retry());
    const { id: crateId } = await lists.add(officerUserId, 'unit', { name: 'ลัง' }, retry());
    const refusedFor = refusalOf(page, 'stock-material');

    await loginAs(context, officerUserId);
    await page.goto(`${targetBaseUrl}/stock-materials/new`);
    await addsInside(page, 'stock-material-new-brand', 'ยี่ห้อ', 'ตราม้า');
    await addsInside(page, 'stock-material-new-material-category', 'หมวดวัสดุ', 'เครื่องเขียน');
    await addsInside(page, 'stock-material-new-unit', 'หน่วยนับ', 'โหล');

    await page.locator('#stock-material-name').fill('กระดาษถ่ายเอกสาร');
    await page.locator('#stock-material-brand').selectOption(brandId);
    await page.locator('#stock-material-material-category').selectOption(categoryId);
    await page.locator('#stock-material-base-unit').selectOption(packId);
    await page.locator('#stock-material-add-alternate').click();
    await page.locator('#stock-material-alternate-0-unit').selectOption(boxId);
    await page.locator('#stock-material-alternate-0-factor').fill('5');
    await page.locator('#stock-material-add-alternate').click();
    await page.locator('#stock-material-alternate-1-unit').selectOption(crateId);
    const factor = page.locator('#stock-material-alternate-1-factor');
    await factor.fill('50');

    for (const [field, label, right] of [
      ['name', 'ชื่อวัสดุ', 'กระดาษถ่ายเอกสาร'],
      ['model', 'รุ่น', 'หนา 80 แกรม'],
      ['specification', 'คุณลักษณะ', 'สีขาว'],
      ['note', 'หมายเหตุ', 'เก็บให้พ้นความชื้น'],
    ]) {
      await page.locator(`#stock-material-${field}`).fill(PASTED);
      await refusedFor(`${label}มีอักขระที่ใช้ไม่ได้`);
      await page.locator(`#stock-material-${field}`).fill(right);
    }
    await expect(page.locator('[data-testid="stock-material-refused"]')).toContainText('ยังเพิ่มวัสดุไม่ได้ กรุณาแก้ตามรายการนี้');

    for (const [typed, reason] of amounts('จำนวนขั้นต่ำ')) {
      await page.locator('#stock-material-minimum-stock').fill(typed);
      await refusedFor(reason);
    }
    await page.locator('#stock-material-minimum-stock').fill('10');
    for (const [typed, reason] of amounts('อัตราแปลง')) {
      await factor.fill(typed);
      await refusedFor(`ลัง: ${reason}`);
    }
    await factor.fill('50');

    // Over 100 Alternate Units, answered as the API answers them: choosing 101 Units one by one says nothing more.
    const message = 'Invalid request payload: alternate_units: Too big: expected array to have <=100 items';
    const saveUrl = (url: URL) => url.pathname === '/stock-materials';
    await page.route(saveUrl, (route) =>
      route.request().method() === 'POST'
        ? route.fulfill({
            status: 400,
            json: { statusCode: 400, code: 'VALIDATION_FAILED', message, problems: [{ field: 'alternate_units', message, code: 'TOO_MANY_LINES', max_lines: 100 }] },
          })
        : route.fallback()
    );
    await refusedFor('มีหน่วยนับอื่นได้ไม่เกิน 100 รายการ');
    await page.unroute(saveUrl);

    // Another Supply Officer makes each entry chosen Inactive while the form is open.
    await lists.inactivate(officerUserId, 'unit', packId, { expected_version: 1 }, retry());
    await refusedFor('หน่วยนับหลัก "แพ็ก" หยุดใช้แล้ว');
    await page.locator('#stock-material-base-unit').selectOption(reamId);
    await page.locator('#stock-material-alternate-0-factor').fill('5');
    await factor.fill('50');
    await lists.inactivate(officerUserId, 'unit', crateId, { expected_version: 1 }, retry());
    await refusedFor('ลัง: หน่วยนับนี้หยุดใช้แล้ว');
    // Renamed as well, it is named as the form shows it and as it is now.
    await lists.rename(officerUserId, 'unit', crateId, { expected_version: 2, name: 'ลังใหญ่' }, retry());
    await refusedFor('ลัง: หน่วยนับ "ลังใหญ่" หยุดใช้แล้ว');
    await page.locator('#stock-material-alternate-1-remove').click();
    await lists.inactivate(officerUserId, 'brand', brandId, { expected_version: 1 }, retry());
    await refusedFor('ยี่ห้อ "ตราช้าง" หยุดใช้แล้ว');
    await page.locator('#stock-material-brand').selectOption({ label: 'ตราม้า' });
    await lists.inactivate(officerUserId, 'material-category', categoryId, { expected_version: 1 }, retry());
    await refusedFor('หมวดวัสดุ "กระดาษ" หยุดใช้แล้ว');
    await page.locator('#stock-material-material-category').selectOption({ label: 'เครื่องเขียน' });

    await page.locator('#stock-material-submit').click();
    await expect(page).toHaveURL(/\/stock-materials\/[0-9a-f-]{36}$/);
    await expect(page.locator('[data-testid="stock-material-brand"]')).toHaveText('ตราม้า');
    await expect(page.locator('[data-testid="stock-material-minimum-stock"]')).toHaveText('10 รีม');
  });

  test('Journey #382.3: a Supply Officer changing a Stock Material’s other details, correcting it and making it Inactive reads each reason it is refused in Thai with the field’s name, puts it right and saves', async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    const { stock_material_id: id } = await new StockMaterialService({ db: pool }).create(officerUserId, { name: 'ปากกาลูกลื่น', base_unit: { unit_id: reamId } }, retry());
    const { id: categoryId } = await lists.add(officerUserId, 'material-category', { name: 'งานพิมพ์' }, retry());
    const { id: brandId } = await lists.add(officerUserId, 'brand', { name: 'ตราเสือ' }, retry());

    await loginAs(context, officerUserId);
    await page.goto(`${targetBaseUrl}/stock-materials/${id}`);

    await page.locator('#stock-material-edit-details').click();
    const detailsRefusedFor = refusalOf(page, 'stock-material-details');
    await addsInside(page, 'stock-material-details-new-material-category', 'หมวดวัสดุ', 'เครื่องใช้');
    await page.locator('#stock-material-details-note').fill(PASTED);
    await detailsRefusedFor('หมายเหตุมีอักขระที่ใช้ไม่ได้');
    await expect(page.locator('[data-testid="stock-material-details-refused"]')).toContainText('ยังแก้ไขข้อมูลอื่นไม่ได้ กรุณาแก้ตามรายการนี้');
    await page.locator('#stock-material-details-note').fill('แจกปีละครั้ง');
    for (const [typed, reason] of amounts('จำนวนขั้นต่ำ')) {
      await page.locator('#stock-material-details-minimum-stock').fill(typed);
      await detailsRefusedFor(reason);
    }
    await page.locator('#stock-material-details-minimum-stock').fill('3');
    await page.locator('#stock-material-details-material-category').selectOption(categoryId);
    await lists.inactivate(officerUserId, 'material-category', categoryId, { expected_version: 1 }, retry());
    await detailsRefusedFor('หมวดวัสดุ "งานพิมพ์" หยุดใช้แล้ว');
    await page.locator('#stock-material-details-material-category').selectOption({ label: 'เครื่องใช้' });
    await page.locator('#stock-material-details-submit').click();
    await expect(page.locator('#stock-material-details-form')).toHaveCount(0);
    await expect(page.locator('[data-testid="stock-material-minimum-stock"]')).toHaveText('3 รีม');

    await page.locator('#stock-material-correct').click();
    const correctionRefusedFor = refusalOf(page, 'stock-material-correction');
    await page.locator('#stock-material-correction-reason').fill('พิมพ์ผิด');
    for (const [field, label, right] of [
      ['name', 'ชื่อวัสดุ', 'ปากกาหมึกเจล'],
      ['model', 'รุ่น', 'หัวเล็ก'],
      ['specification', 'คุณลักษณะ', 'สีน้ำเงิน'],
      ['reason', 'เหตุผลที่แก้ไข', 'พิมพ์ผิด'],
    ]) {
      await page.locator(`#stock-material-correction-${field}`).fill(PASTED);
      await correctionRefusedFor(`${label}มีอักขระที่ใช้ไม่ได้`);
      await page.locator(`#stock-material-correction-${field}`).fill(right);
    }
    await expect(page.locator('[data-testid="stock-material-correction-refused"]')).toContainText('ยังบันทึกการแก้ไขไม่ได้ กรุณาแก้ตามรายการนี้');
    await page.locator('#stock-material-correction-brand').selectOption(brandId);
    await lists.inactivate(officerUserId, 'brand', brandId, { expected_version: 1 }, retry());
    await correctionRefusedFor('ยี่ห้อ "ตราเสือ" หยุดใช้แล้ว');
    await page.locator('#stock-material-correction-brand').selectOption('');
    await page.locator('#stock-material-correction-submit').click();
    await expect(page.locator('#stock-material-correction-form')).toHaveCount(0);
    await expect(page.locator('h1')).toContainText('ปากกาหมึกเจล');

    await page.locator('#stock-material-inactivate').click();
    await page.locator('#stock-material-status-note').fill(PASTED);
    await refusalOf(page, 'stock-material-status')('หมายเหตุมีอักขระที่ใช้ไม่ได้');
    await expect(page.locator('[data-testid="stock-material-status-refused"]')).toContainText('ยังหยุดใช้ไม่ได้ กรุณาแก้ตามรายการนี้');
    await page.locator('#stock-material-status-note').fill('เลิกแจก');
    await page.locator('#stock-material-status-submit').click();
    await expect(page.locator('[data-testid="stock-material-status"]')).toHaveText('หยุดใช้');
  });

  test('Journey #382.4: a Supply Officer adding a แหล่งที่มา and a วิธีได้มา from inside the Material Receipt form reads in Thai why each is refused; an answer that gives no reason of its own shows its message', async ({
    page,
    context,
  }) => {
    await loginAs(context, officerUserId);
    await page.goto(`${targetBaseUrl}/material-receipts/new`);
    await addsInside(page, 'material-receipt-new-source-party', 'แหล่งที่มา', 'ร้านเครื่องเขียน');
    await addsInside(page, 'material-receipt-new-source-type', 'วิธีได้มา', 'ซื้อ');
    await expect(page.locator('#material-receipt-source-party option:checked')).toHaveText('ร้านเครื่องเขียน');

    let answer: { status: number; json: object };
    await page.route(
      (url) => url.pathname === '/source-types',
      (route) => (route.request().method() === 'POST' ? route.fulfill(answer) : route.fallback())
    );
    await page.locator('#material-receipt-new-source-type').fill('รับบริจาค');
    for (const [given, shown] of [
      [{ status: 400, json: { statusCode: 400, code: 'VALIDATION_FAILED', message: 'name is refused' } }, 'name is refused'],
      // The error handler's answer, with no message of its own to show.
      [{ status: 403, json: { error: { code: 'FORBIDDEN', message: 'Forbidden' } } }, 'ไม่สามารถเพิ่มวิธีได้มาได้'],
    ] as const) {
      answer = given;
      await page.locator('#material-receipt-new-source-type-add').click();
      await expect(page.locator('[data-testid="material-receipt-new-source-type-message"]')).toHaveText(shown);
    }
  });
});
