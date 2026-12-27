import { test, expect, type Page } from '@playwright/test';
import { actorSwitch } from './support/actors.ts';
import { startJourneyStack, type JourneyStack } from './support/journey-stack.ts';
import { expectThaiAlone, retry } from './support/refusal-journey.ts';
import { CatalogListService } from '../../../api/src/services/catalog-list.service.ts';
import { MaterialRequestService } from '../../../api/src/services/material-request.service.ts';
import { RequestableMaterialService } from '../../../api/src/services/requestable-material.service.ts';
import { StockMaterialService } from '../../../api/src/services/stock-material.service.ts';

// #366 T3 (#384, start decision 8112438002, SQ2): the reasons a write of a Requestable Material or of a Material Request is
// refused, in Thai: "เพิ่มวัสดุสำหรับขอเบิก", "เปลี่ยนชื่อ" and "แก้ไขข้อมูลอื่น" (#384.1), "เพิ่มวัสดุที่ใช้จ่ายได้" (#384.2),
// and "สร้างคำขอเบิก" with its two Cancels (#384.3); and that a form whose action another Supply Officer took closes
// (#384.4, review decision 8114719573). Each journey makes its own data.
test.describe.serial('Requestable Material and Material Request refusals in Thai: Real SPA -> Composed API -> PostgreSQL (Seam B)', () => {
  let stack: JourneyStack | undefined;
  let targetBaseUrl: string;
  let sessionService: JourneyStack['sessionService'];
  let lists: CatalogListService;
  let materials: StockMaterialService;
  let requestables: RequestableMaterialService;
  let requests: MaterialRequestService;

  let officerUserId: string;
  let requesterUserId: string;

  test.beforeAll(async () => {
    test.setTimeout(120_000);
    stack = await startJourneyStack();
    const { pool: db } = stack;
    ({ sessionService, baseUrl: targetBaseUrl } = stack);
    officerUserId = await stack.createUser('officer_request_refusal', 'SUPPLY_OFFICER');
    requesterUserId = await stack.createUser('requester_request_refusal', 'REQUESTER');
    lists = new CatalogListService({ db });
    materials = new StockMaterialService({ db });
    requestables = new RequestableMaterialService({ db });
    requests = new MaterialRequestService({ db });
  });

  test.afterAll(() => stack?.close());

  const { loginAs } = actorSwitch(() => sessionService, () => targetBaseUrl);

  // A text pasted with a control character.
  const PASTED = 'ข้อความ\u0007ที่วาง';

  // Saves the form `prefix` and reads the one reason it is refused, in Thai alone, under a heading that says that `action`
  // is not done.
  const refusalOf = (page: Page, prefix: string, action: string) => async (text: string) => {
    await page.locator(`#${prefix}-submit`).click();
    await expect(page.locator(`[data-testid="${prefix}-problems"] li`)).toHaveText([text]);
    await expect(page.locator(`[data-testid="${prefix}-refused"] > p`)).toHaveText(`ยัง${action}ไม่ได้ กรุณาแก้ตามรายการนี้`);
    await expectThaiAlone(page.locator(`[data-testid="${prefix}-refused"]`));
  };

  const addUnit = async (name: string): Promise<string> => (await lists.add(officerUserId, 'unit', { name }, retry())).id;
  const stopUnit = (id: string) => lists.inactivate(officerUserId, 'unit', id, { expected_version: 1 }, retry());

  // A Stock Material counted in the Unit `unitId`, and its id.
  const addStockMaterial = async (name: string, unitId: string): Promise<string> =>
    (await materials.create(officerUserId, { name, base_unit: { unit_id: unitId } }, retry())).stock_material_id;

  // A Requestable Material asked for in the Unit `unitId`, with the Compatible Stock Materials `compatible`, and its id.
  const addRequestable = async (name: string, unitId: string, compatible: string[] = []): Promise<string> => {
    const { requestable_material_id: id } = await requestables.create(officerUserId, { name, request_unit_id: unitId }, retry());
    for (const [index, stockMaterialId] of compatible.entries()) {
      await requestables.addCompatibleStockMaterial(officerUserId, id, { stock_material_id: stockMaterialId, expected_version: index + 1 }, retry());
    }
    return id;
  };

  test('Journey #384.1: a Supply Officer adding, renaming and changing the other details of a Requestable Material reads each reason it is refused in Thai, the Unit and the Compatible Stock Materials by name, puts it right and saves', async ({
    page,
    context,
  }) => {
    const [reamId, boxId, chestId, packId] = await Promise.all(['รีม', 'กล่อง', 'หีบ', 'ห่อ'].map(addUnit));

    await loginAs(context, officerUserId);
    await page.goto(`${targetBaseUrl}/requestable-materials/new`);
    const name = page.locator('#requestable-material-name');
    const description = page.locator('#requestable-material-description');
    const createRefusedFor = refusalOf(page, 'requestable-material', 'เพิ่มวัสดุสำหรับขอเบิก');
    await name.fill(PASTED);
    await page.locator('#requestable-material-request-unit').selectOption({ label: 'หีบ' });
    await createRefusedFor('ชื่อมีอักขระที่ใช้ไม่ได้');
    await name.fill('กระดาษขอเบิก');
    await description.fill(PASTED);
    await createRefusedFor('รายละเอียดมีอักขระที่ใช้ไม่ได้');
    await description.fill('ขนาดเอสี่');
    // Made Inactive in the Unit list while the form is open.
    await stopUnit(chestId);
    await createRefusedFor('หน่วยที่ขอ "หีบ" หยุดใช้แล้ว');
    await page.locator('#requestable-material-request-unit').selectOption({ label: 'รีม' });
    await page.locator('#requestable-material-submit').click();
    await expect(page.getByRole('heading', { level: 1, name: 'กระดาษขอเบิก' })).toBeVisible();
    const id = new URL(page.url()).pathname.split('/').at(-1)!;

    const newName = page.locator('#requestable-material-rename-name');
    await page.locator('#requestable-material-rename-action').click();
    await newName.fill(PASTED);
    await refusalOf(page, 'requestable-material-rename', 'เปลี่ยนชื่อ')('ชื่อใหม่มีอักขระที่ใช้ไม่ได้');
    await newName.fill('กระดาษถ่ายเอกสารขอเบิก');
    await page.locator('#requestable-material-rename-submit').click();
    await expect(page.getByRole('heading', { level: 1, name: 'กระดาษถ่ายเอกสารขอเบิก' })).toBeVisible();

    // Two current Compatible Stock Materials, neither with กล่อง among its Units.
    const [thin, thick] = [await addStockMaterial('กระดาษเจ็ดสิบแกรม', reamId), await addStockMaterial('กระดาษแปดสิบแกรม', reamId)];
    await requestables.addCompatibleStockMaterial(officerUserId, id, { stock_material_id: thick, expected_version: 2 }, retry());
    await requestables.addCompatibleStockMaterial(officerUserId, id, { stock_material_id: thin, expected_version: 3 }, retry());
    await page.reload();
    await page.locator('#requestable-material-details-action').click();
    const detailsUnit = page.locator('#requestable-material-details-request-unit');
    const detailsDescription = page.locator('#requestable-material-details-description');
    const detailsRefusedFor = refusalOf(page, 'requestable-material-details', 'แก้ไขข้อมูลอื่น');
    await detailsDescription.fill(PASTED);
    await detailsRefusedFor('รายละเอียดมีอักขระที่ใช้ไม่ได้');
    await detailsDescription.fill('ขนาดเอสี่ สีขาว');
    await detailsUnit.selectOption({ label: 'กล่อง' });
    await detailsRefusedFor(
      'เปลี่ยนหน่วยที่ขอเป็น "กล่อง" ไม่ได้ เพราะวัสดุที่ใช้จ่ายได้ "กระดาษเจ็ดสิบแกรม", "กระดาษแปดสิบแกรม" ไม่มีหน่วยนี้หรือหยุดใช้หน่วยนี้แล้ว ต้องเพิ่มหรือเปิดใช้หน่วยนี้ในวัสดุเหล่านั้น หรือเลิกวัสดุเหล่านั้นก่อน'
    );
    await detailsUnit.selectOption({ label: 'ห่อ' });
    await stopUnit(packId);
    await detailsRefusedFor('หน่วยที่ขอ "ห่อ" หยุดใช้แล้ว');
    // A Requester asks for it while the form is open, which leaves its version as it is.
    await requests.create(requesterUserId, { requested_items: [{ requestable_material_id: id, requested_quantity: '1' }] }, retry());
    await detailsUnit.selectOption(boxId);
    await detailsRefusedFor('เปลี่ยนหน่วยที่ขอไม่ได้ เพราะมีรายการที่ขอใช้วัสดุนี้แล้ว');
    await detailsUnit.selectOption({ label: 'รีม' });
    await page.locator('#requestable-material-details-submit').click();
    await expect(page.locator('[data-testid="requestable-material-description"]')).toHaveText('ขนาดเอสี่ สีขาว');
    await expect(page.locator('#requestable-material-details-form')).toHaveCount(0);
  });

  test('Journey #384.2: a Supply Officer adding a Compatible Stock Material that was made Inactive, or lost the Request Unit, after the form was opened reads why in Thai, and adds another', async ({
    page,
    context,
  }) => {
    const [bagId, sackId] = await Promise.all(['ถุง', 'กระสอบ'].map(addUnit));
    const stopped = await addStockMaterial('ปูนเลิกซื้อ', bagId);
    const lost = await addStockMaterial('ปูนเปลี่ยนหน่วย', bagId);
    const kept = await addStockMaterial('ปูนใช้อยู่', bagId);
    const id = await addRequestable('ปูนขอเบิก', bagId);

    await loginAs(context, officerUserId);
    await page.goto(`${targetBaseUrl}/requestable-materials/${id}`);
    await page.locator('#compatible-stock-material-add-action').click();
    const choose = (stockMaterialId: string) => page.locator(`[data-testid="stock-material-choice-${stockMaterialId}"] input`).check();
    const refusedFor = refusalOf(page, 'compatible-stock-material-add', 'เพิ่มวัสดุนี้');

    await choose(stopped);
    await materials.inactivate(officerUserId, stopped, { expected_version: 1 }, retry());
    await refusedFor('วัสดุ "ปูนเลิกซื้อ" หยุดใช้แล้ว');
    await choose(lost);
    const bag = { unit_id: bagId, conversion_factor: '2', whole_number_only: true, is_active: false };
    await materials.replaceUnits(officerUserId, lost, { expected_version: 1, base_unit: { unit_id: sackId }, alternate_units: [bag] }, retry());
    await refusedFor('วัสดุนี้ไม่มีหน่วยที่ขอ (ถุง) หรือหยุดใช้หน่วยนี้แล้ว');
    await choose(kept);
    await page.locator('#compatible-stock-material-add-submit').click();
    await expect(page.locator('#compatible-stock-material-table')).toContainText('ปูนใช้อยู่');
    await expect(page.locator('#compatible-stock-material-add-form')).toHaveCount(0);
  });

  test('Journey #384.3: a Requester reads in Thai each reason a Requested Quantity or a note of a Material Request is refused, under the Requested Item it is of, and why the note of each Cancel is, puts it right and saves', async ({
    page,
    context,
  }) => {
    const dozenId = await addUnit('โหล');
    const stockMaterialId = await addStockMaterial('ปากกาในคลัง', dozenId);
    await addRequestable('ปากกาขอเบิก', dozenId, [stockMaterialId]);
    await addRequestable('ดินสอขอเบิก', dozenId, [stockMaterialId]);

    await loginAs(context, requesterUserId);
    await page.goto(`${targetBaseUrl}/my-material-requests/new`);
    await page.getByRole('button', { name: 'เลือก ปากกาขอเบิก' }).click();
    await page.getByRole('button', { name: 'เลือก ดินสอขอเบิก' }).click();
    const quantity = page.getByRole('textbox', { name: 'จำนวนที่ขอ ดินสอขอเบิก' });
    const refusedFor = refusalOf(page, 'material-request', 'สร้างคำขอเบิก');
    await page.getByRole('textbox', { name: 'จำนวนที่ขอ ปากกาขอเบิก' }).fill('1');
    for (const [typed, text] of [
      ['0', 'จำนวนที่ขอต้องมากกว่า 0'],
      ['สิบ', 'จำนวนที่ขอต้องเป็นตัวเลข และไม่ใส่จุลภาค (,)'],
      ['1.23456', 'จำนวนที่ขอมีทศนิยมได้ไม่เกิน 4 ตำแหน่ง'],
      ['100000000000000', 'จำนวนที่ขอมากเกินไป'],
      ['2.5', 'จำนวนที่ขอต้องเป็นจำนวนเต็มโหล'],
    ]) {
      await quantity.fill(typed);
      await refusedFor(`รายการที่ขอที่ 2: ${text}`);
    }
    await quantity.fill('2');
    const itemNote = page.getByRole('textbox', { name: 'หมายเหตุ ดินสอขอเบิก' });
    await itemNote.fill(PASTED);
    await refusedFor('รายการที่ขอที่ 2: หมายเหตุมีอักขระที่ใช้ไม่ได้');
    await itemNote.fill('ดินสอดำ');
    await page.locator('#material-request-note').fill(PASTED);
    await refusedFor('หมายเหตุคำขอเบิกมีอักขระที่ใช้ไม่ได้');
    await page.locator('#material-request-note').fill('ใช้ในงานอบรม');
    await page.locator('#material-request-submit').click();
    await expect(page.locator('#material-request-state')).toHaveText('รอพิจารณา');

    await page.locator('[data-testid="requested-item-cancel-1"]').click();
    await page.locator('#requested-item-cancel-note').fill(PASTED);
    await refusalOf(page, 'requested-item-cancel', 'ยกเลิกรายการที่ขอนี้')('หมายเหตุการยกเลิกมีอักขระที่ใช้ไม่ได้');
    await page.locator('#requested-item-cancel-note').fill('มีดินสออยู่แล้ว');
    await page.locator('#requested-item-cancel-submit').click();
    await expect(page.locator('[data-testid="requested-item-state-1"]')).toHaveText('ยกเลิกแล้ว');

    await page.locator('#material-request-cancel-action').click();
    await page.locator('#material-request-cancel-note').fill(PASTED);
    await refusalOf(page, 'material-request-cancel', 'ยกเลิกคำขอเบิกนี้')('หมายเหตุการยกเลิกมีอักขระที่ใช้ไม่ได้');
    await page.locator('#material-request-cancel-note').fill('เลื่อนงานอบรม');
    await page.locator('#material-request-cancel-submit').click();
    await expect(page.locator('#material-request-state')).toHaveText('ยกเลิกแล้ว');
  });

  test('Journey #384.4: a Supply Officer whose "เลิก", "หยุดใช้" or "เปิดใช้อีกครั้ง" another Supply Officer took first reads a stale save, and the latest read closes the form and offers what can be done now', async ({
    page,
    context,
  }) => {
    const rollId = await addUnit('ม้วน');
    const tape = await addStockMaterial('เทปใส 1 นิ้ว', rollId);
    const id = await addRequestable('เทปใสขอเบิก', rollId, [tape]);

    await loginAs(context, officerUserId);
    await page.goto(`${targetBaseUrl}/requestable-materials/${id}`);
    const statusAction = page.locator('#requestable-material-status-action');
    // Saves the form `prefix`, reads that it is stale, and loads the latest.
    const staleThenReload = async (prefix: string) => {
      await page.locator(`#${prefix}-submit`).click();
      await expect(page.locator(`[data-testid="${prefix}-form-error"]`)).toContainText('มีผู้แก้ไขรายการนี้ไปแล้ว กรุณาโหลดใหม่');
      await page.locator(`#${prefix}-reload`).click();
    };

    await page.locator(`[data-testid="compatible-stock-material-end-${tape}"]`).click();
    // One form at a time: the page offers no other action while it is open.
    await expect(page.locator('#compatible-stock-material-end-form')).toBeVisible();
    await expect(page.locator('#compatible-stock-material-add-action')).toHaveCount(0);
    await requestables.endCompatibleStockMaterial(officerUserId, id, tape, { expected_version: 2 }, retry());
    await staleThenReload('compatible-stock-material-end');
    await expect(page.locator('#compatible-stock-material-end-form')).toHaveCount(0);
    await expect(page.locator('#compatible-stock-material-add-action')).toBeVisible();

    await statusAction.click();
    await requestables.inactivate(officerUserId, id, { expected_version: 3 }, retry());
    await staleThenReload('requestable-material-status');
    await expect(page.locator('#requestable-material-status-form')).toHaveCount(0);
    await expect(statusAction).toHaveText('เปิดใช้อีกครั้ง');

    // The offer of "เพิ่มวัสดุสำหรับขอเบิก", followed after another Supply Officer took it, opens no form.
    await page.goto(`${targetBaseUrl}/requestable-materials/new`);
    await page.locator('#requestable-material-name').fill('เทปใสขอเบิก');
    await page.locator('#requestable-material-request-unit').selectOption({ label: 'ม้วน' });
    await page.locator('#requestable-material-submit').click();
    await expect(page.locator('#requestable-material-offer-reactivate')).toBeVisible();
    await requestables.reactivate(officerUserId, id, { expected_version: 4 }, retry());
    await page.locator('#requestable-material-offer-reactivate').click();
    await expect(statusAction).toHaveText('หยุดใช้');
    await expect(page.locator('#requestable-material-status-form')).toHaveCount(0);
  });
});
