import { test, expect, type Page } from '@playwright/test';
import { actorSwitch } from './support/actors.ts';
import { startJourneyStack, type JourneyStack } from './support/journey-stack.ts';
import { materialRecords } from './support/material-records.ts';
import { bangkokToday, daysAgo, expectThaiAlone, retry, thai } from './support/refusal-journey.ts';
import { CatalogListService } from '../../../api/src/services/catalog-list.service.ts';
import { MaterialIssueService } from '../../../api/src/services/material-issue.service.ts';
import { MaterialReturnService } from '../../../api/src/services/material-return.service.ts';
import type { RefusalProblem } from '../../../api/src/services/refusal-reason.ts';
import { StockMaterialService } from '../../../api/src/services/stock-material.service.ts';

// #365 T4 (#370, start decision 8085776987, SQ3): the reasons an Issue Correction (แก้ไขรายการที่บันทึกผิด of a
// การจ่ายวัสดุ) and a Replacement (จ่ายทดแทน) are refused, in Thai: an Issue Correction held by Material Returns (#370.1)
// and one kept by a voided Material Return, whose advice is followed (#370.2), a Replacement (#370.3), one whose Material
// Return is voided while its form is open (#370.4), and the reasons no form can cause on its own (#370.5). Each journey
// makes its own data.
test.describe.serial('Issue Correction and Replacement refusals in Thai: Real SPA -> Composed API -> PostgreSQL (Seam B)', () => {
  let stack: JourneyStack | undefined;
  let pool: JourneyStack['pool'];
  let targetBaseUrl: string;
  let sessionService: JourneyStack['sessionService'];

  let officerUserId: string;
  let requesterUserId: string;
  let reamId: string;
  let packId: string;
  let sheetId: string;
  let records: ReturnType<typeof materialRecords>;

  test.beforeAll(async () => {
    test.setTimeout(120_000);
    stack = await startJourneyStack();
    ({ pool, sessionService, baseUrl: targetBaseUrl } = stack);
    officerUserId = await stack.createUser('officer_fix_refusal', 'SUPPLY_OFFICER');
    requesterUserId = await stack.createUser('requester_fix_refusal', 'REQUESTER');
    const lists = new CatalogListService({ db: pool });
    reamId = (await lists.add(officerUserId, 'unit', { name: 'รีม' }, retry())).id;
    packId = (await lists.add(officerUserId, 'unit', { name: 'ห่อ' }, retry())).id;
    sheetId = (await lists.add(officerUserId, 'unit', { name: 'แผ่น' }, retry())).id;
    records = materialRecords({ pool, officerUserId, requesterUserId, reamId, packId });
  });

  test.afterAll(() => stack?.close());

  const { loginAs } = actorSwitch(() => sessionService, () => targetBaseUrl);

  const versionOf = async (requestId: string) => (await pool.query('SELECT version FROM material_requests WHERE id = $1', [requestId])).rows[0].version as number;

  // A Material Issue of `date` handing out `quantities` in รีม, by Stock Material, on a Material Request made 7 days ago
  // and allowed `allowed` of the first of them: its id, its lines' ids and its Material Request's.
  const handedOut = async (requestableId: string, allowed: string, quantities: [string, string][], date: string) => {
    const { id: requestId, itemIds } = await records.requestOf(requestableId);
    await pool.query(`UPDATE material_requests SET recorded_at = recorded_at - interval '7 days' WHERE id = $1`, [requestId]);
    await records.allow(requestId, itemIds[0], 1, { [quantities[0][0]]: allowed }, 'ให้ตามที่มี');
    const { material_issue_id: issueId } = await new MaterialIssueService({ db: pool }).record(
      officerUserId,
      requestId,
      { expected_version: 2, issue_date: date, lines: quantities.map(([material, quantity]) => ({ requested_item_id: itemIds[0], stock_material_id: material, quantity })) },
      retry()
    );
    const lineIds = (await pool.query('SELECT id FROM material_issue_lines WHERE material_issue_id = $1 ORDER BY position', [issueId])).rows.map((row) => row.id as string);
    return { requestId, issueId, lineIds };
  };

  // A Material Return of `date` taking back `quantity` รีม of an Issue Line.
  const givenBack = async (requestId: string, lineId: string, quantity: string, date: string, isUsable: boolean) =>
    new MaterialReturnService({ db: pool }).record(
      officerUserId,
      requestId,
      { expected_version: await versionOf(requestId), return_date: date, lines: [{ material_issue_line_id: lineId, is_usable: isUsable, quantity, unit_id: reamId }] },
      retry()
    );

  // The Issue Correction form open on `page`, and its save, refused with `onLines` on the recorded line `line-<position>`
  // or the added line `added-<index>` and `above` above the lines, in the summary and back on the entry.
  const correctionForm = (page: Page) => {
    const send = async () => {
      await page.locator('#material-issue-correct-review').click();
      await page.locator('#material-issue-correct-submit').click();
    };
    const shows = async (place: 'summary' | 'entry', onLines: Record<string, string[]>, above: string[]) => {
      const testIdOf = (line: string) => {
        const [kind, number] = line.split('-');
        if (kind === 'line') {
          return place === 'summary' ? `correct-summary-problems-${number}` : `correct-line-problems-${number}`;
        }
        return place === 'summary' ? `correct-summary-added-problems-${number}` : `correct-added-problems-${number}`;
      };
      for (const [line, texts] of Object.entries(onLines)) {
        await expect(page.locator(`[data-testid="${testIdOf(line)}"] p`)).toHaveText(texts);
      }
      await expect(page.locator('[data-testid^="correct-"][data-testid*="problems-"]')).toHaveCount(Object.keys(onLines).length);
      await expect(page.locator(`[data-testid="material-issue-correct-${place === 'summary' ? 'problems' : 'entry-problems'}"] p`)).toHaveText(above);
    };
    return {
      send,
      shows,
      back: () => page.locator('#material-issue-correct-cancel').click(),
      quantity: page.locator('#correct-line-quantity-0'),
      unit: page.locator('#correct-line-unit-0'),
      stockMaterial: page.locator('#correct-line-stock-material-0'),
      date: page.locator('#material-issue-correct-date'),
      note: page.locator('#material-issue-correct-note'),
      reason: page.locator('#material-issue-correct-reason'),
      // Fills the added line at `index`, added first.
      add: async (index: number, material: string, quantity: string) => {
        await page.locator('#correct-add-line').click();
        await page.locator(`#correct-added-stock-material-${index}`).selectOption(material);
        await page.locator(`#correct-added-quantity-${index}`).fill(quantity);
      },
      refusedFor: async (onLines: Record<string, string[]>, above: string[] = []) => {
        await send();
        await expect(page.locator('[data-testid="material-issue-correct-refused"]')).toContainText('ยังบันทึกการแก้ไขรายการที่บันทึกผิดไม่ได้ กรุณากด "แก้ไข" แล้วแก้ตามที่ระบุ');
        await shows('summary', onLines, above);
        await expectThaiAlone(page.locator('#material-issue-correct-form'));
        await page.locator('#material-issue-correct-cancel').click();
        await shows('entry', onLines, above);
        await expectThaiAlone(page.locator('#material-issue-correct-entry'));
      },
    };
  };

  // The Replacement form open on `page` with one Return Line, and its save, refused with `onLine` on that line and `above`
  // above it, in the summary and back on the entry.
  const replacementForm = (page: Page) => {
    const send = async () => {
      await page.locator('#replacement-review').click();
      await page.locator('#replacement-submit').click();
    };
    return {
      send,
      back: () => page.locator('#replacement-cancel').click(),
      quantity: page.locator('#replacement-quantity-0'),
      unit: page.locator('#replacement-unit-0'),
      stockMaterial: page.locator('#replacement-stock-material-0'),
      date: page.locator('#replacement-date'),
      reason: page.locator('#replacement-reason'),
      refusedFor: async (onLine: string[], above: string[] = []) => {
        await send();
        await expect(page.locator('[data-testid="replacement-refused"]')).toContainText('ยังบันทึกการจ่ายทดแทนไม่ได้ กรุณากด "แก้ไข" แล้วแก้ตามที่ระบุ');
        await expect(page.locator('[data-testid="replacement-summary-problems-0"] p')).toHaveText(onLine);
        await expect(page.locator('[data-testid="replacement-problems"] p')).toHaveText(above);
        await expectThaiAlone(page.locator('#replacement-form'));
        await page.locator('#replacement-cancel').click();
        await expect(page.locator('[data-testid="replacement-row-problems-0"] p')).toHaveText(onLine);
        await expect(page.locator('[role="alert"][data-testid="replacement-entry-problems"] li')).toHaveText(above);
        await expectThaiAlone(page.locator('#replacement-entry'));
      },
    };
  };

  test('Journey #370.1: a Supply Officer correcting a Material Issue reads each reason in Thai: a quantity on its line, one below what came back with the figure and a link to each Material Return, a วัสดุ those hold, and วันที่จ่าย, หมายเหตุ and เหตุผลที่แก้ไข above the lines, in the summary and back on the entry, puts it right and saves', async ({
    page,
    context,
  }) => {
    test.setTimeout(180_000);
    const [store, spare, other] = [await records.inReams('กระดาษแก้ไข (คลัง)'), await records.inReams('กระดาษแก้ไข (สำรอง)'), await records.inReams('กระดาษแก้ไข (อื่น)')];
    for (const material of [store, spare, other]) {
      await records.holding(material, '20');
    }
    const paper = await records.requestable('กระดาษแก้ไข', true, [store, spare, other]);
    const { requestId, issueId, lineIds } = await handedOut(paper.id, '8', [[store, '4'], [spare, '2']], daysAgo(5));
    const first = await givenBack(requestId, lineIds[0], '2', daysAgo(2), true);
    const second = await givenBack(requestId, lineIds[0], '1', daysAgo(1), true);
    const links = `รับคืนวัสดุ เลขที่รับคืน ${first.return_number} รับคืนวัสดุ เลขที่รับคืน ${second.return_number}`;

    await loginAs(context, officerUserId);
    await page.goto(`${targetBaseUrl}/material-issues/${issueId}/correct`);
    const { quantity, unit, stockMaterial, date, note, reason, refusedFor, send } = correctionForm(page);
    // Each recorded line shows its number.
    await expect(page.locator('[data-testid="correct-line-0"]').getByText('รายการที่ 1', { exact: true })).toBeVisible();
    await expect(page.locator('[data-testid="correct-line-1"]').getByText('รายการที่ 2', { exact: true })).toBeVisible();
    await reason.fill('นับผิด');

    for (const [typed, text] of [
      ['0', 'จำนวนที่จ่ายต้องมากกว่า 0'],
      ['สี่', 'จำนวนที่จ่ายต้องเป็นตัวเลข และไม่ใส่จุลภาค (,)'],
      ['1.23456', 'จำนวนที่จ่ายมีทศนิยมได้ไม่เกิน 4 ตำแหน่ง'],
      ['3.5', 'จำนวนที่จ่ายต้องเป็นจำนวนเต็มรีม'],
      ['7', 'ทำให้จ่ายแล้ว 9 รีม เกินจำนวนที่ให้จ่าย 8 รีม'],
      ['2', `จำนวนที่จ่ายต้องไม่น้อยกว่าที่รับคืนแล้ว 3 รีม ${links}`],
    ]) {
      await quantity.fill(typed);
      await refusedFor({ 'line-0': [text] });
    }
    const returnLinks = page.locator('[data-testid="correct-line-problems-0"]').getByRole('link');
    await expect(returnLinks).toHaveCount(2);
    await expect(returnLinks.nth(0)).toHaveAttribute('href', `/material-returns/${first.material_return_id}`);
    await expect(returnLinks.nth(1)).toHaveAttribute('href', `/material-returns/${second.material_return_id}`);
    // 7 ห่อ are 3.5 รีม.
    await quantity.fill('7');
    await unit.selectOption({ label: 'ห่อ' });
    await refusedFor({ 'line-0': ['จำนวนที่จ่ายคิดเป็น 3.5 รีม ต้องเป็นจำนวนเต็มรีม'] });
    await unit.selectOption({ label: 'รีม' });

    // Another วัสดุ on a line that Material Returns in effect hold.
    await quantity.fill('4');
    await stockMaterial.selectOption(other);
    await refusedFor({ 'line-0': [`เปลี่ยนวัสดุไม่ได้ เพราะรับคืนวัสดุของรายการนี้แล้ว ${links}`] });
    await stockMaterial.selectOption(store);

    // วันที่จ่าย, หมายเหตุ and เหตุผลที่แก้ไข, above the lines: after the earliest of two Material Returns both hold it.
    const dateField = 'วันที่จ่ายต้องไม่';
    await date.fill(daysAgo(-1));
    await refusedFor({}, [`${dateField}หลังวันนี้ (${thai(bangkokToday())})`]);
    await date.fill(daysAgo(8));
    await refusedFor({}, [`${dateField}ก่อนวันที่สร้างคำขอเบิก (${thai(daysAgo(7))})`]);
    await date.fill(bangkokToday());
    await refusedFor({}, [`${dateField}หลังวันที่รับคืน (${thai(daysAgo(2))}) ${links}`]);
    await expect(page.locator('[data-testid="material-issue-correct-entry-problems"]').getByRole('link').nth(1)).toHaveAttribute('href', `/material-returns/${second.material_return_id}`);
    await date.fill(daysAgo(5));
    await note.fill('ส่ง\u0007แทน');
    await refusedFor({}, ['หมายเหตุมีอักขระที่ใช้ไม่ได้']);
    await note.fill('ส่งแทน');
    await reason.fill('นับ\u0007ผิด');
    await refusedFor({}, ['เหตุผลที่แก้ไขมีอักขระที่ใช้ไม่ได้']);

    // Put right in place, down to exactly what came back, it saves.
    await reason.fill('นับผิด');
    await quantity.fill('3');
    await send();
    await expect(page.locator('#material-issue-corrected')).toHaveText('บันทึกการแก้ไขรายการที่บันทึกผิดแล้ว');
  });

  test('Journey #370.2: a Supply Officer reads in Thai that nothing changed, that an added line repeats รายการที่ 1 or รายการที่เพิ่ม 2 by the numbers the page shows, that วันที่จ่าย is not after an Opening Balance with a link to it, and that a voided Material Return keeps a line in its วัสดุ and what to do instead, does that and saves', async ({
    page,
    context,
  }) => {
    test.setTimeout(180_000);
    const storeName = 'กระดาษคืนยกเลิก (คลัง)';
    const store = await records.inReams(storeName);
    const [spare, other] = [await records.inReams('กระดาษคืนยกเลิก (สำรอง)'), await records.inReams('กระดาษคืนยกเลิก (อื่น)')];
    const countedName = 'กระดาษคืนยกเลิก (นับใหม่)';
    const counted = await records.inReams(countedName);
    const storeBalance = await records.holding(store, '20', daysAgo(6));
    await records.holding(spare, '20');
    await records.holding(other, '20');
    const countedBalance = await records.holding(counted, '20', daysAgo(3));
    const paper = await records.requestable('กระดาษคืนยกเลิก', true, [store, spare, other, counted]);
    const { requestId, issueId, lineIds } = await handedOut(paper.id, '10', [[store, '4'], [spare, '2']], daysAgo(5));
    const back = await givenBack(requestId, lineIds[0], '1', daysAgo(2), true);
    await new MaterialReturnService({ db: pool }).void(officerUserId, back.material_return_id, { expected_version: 1, reason: 'รับคืนผิดใบ' }, retry());

    await loginAs(context, officerUserId);
    const correctUrl = `${targetBaseUrl}/material-issues/${issueId}/correct`;
    await page.goto(correctUrl);
    const { stockMaterial, date, reason, add, back: toEntry, refusedFor, send, shows } = correctionForm(page);
    await reason.fill('บันทึกผิดวัสดุ');

    // Today's factors are the ones recorded: nothing changes.
    await page.locator('#correct-line-recalculate-0').check();
    await refusedFor({}, ['ยังไม่มีการแก้ไขใดให้บันทึก']);
    await page.locator('#correct-line-recalculate-0').uncheck();

    // The first added line repeats a recorded line the request leaves out, the third the second; each shows its number.
    await add(0, store, '1');
    await add(1, other, '1');
    await add(2, other, '1');
    await expect(page.locator('[data-testid="correct-added-2"]').getByText('รายการที่เพิ่ม 3', { exact: true })).toBeVisible();
    const repeats = 'ใช้รายการที่ขอและวัสดุเดียวกับ';
    await refusedFor({ 'added-0': [`${repeats}รายการที่ 1`], 'added-2': [`${repeats}รายการที่เพิ่ม 2`] });
    // The first taken out, the reason names the line by its new number; that line taken out too, it repeats nothing.
    await page.locator('#correct-added-remove-0').click();
    await shows('entry', { 'added-1': [`${repeats}รายการที่เพิ่ม 1`] }, []);
    await page.locator('#correct-added-remove-0').click();
    await shows('entry', {}, []);
    await page.locator('#correct-added-remove-0').click();

    // วันที่จ่าย on the As-of Date of a recorded line's Opening Balance, above the lines, and before an added line's, on it.
    await add(0, counted, '1');
    await date.fill(daysAgo(6));
    const mustFollow = (days: number, name: string, number: string) => `วันที่จ่ายต้องหลัง ${thai(daysAgo(days))} เพราะ ${name} มียอดตั้งต้น ณ วันนั้น (เลขที่ยอดตั้งต้น ${number})`;
    await refusedFor({ 'added-0': [mustFollow(3, countedName, countedBalance.number)] }, [mustFollow(6, storeName, storeBalance.number)]);
    await expect(page.locator('[data-testid="material-issue-correct-entry-problems"]').getByRole('link')).toHaveAttribute('href', `/opening-balances/${storeBalance.id}`);
    await expect(page.locator('[data-testid="correct-added-problems-0"]').getByRole('link')).toHaveAttribute('href', `/opening-balances/${countedBalance.id}`);
    await date.fill(daysAgo(5));
    await page.locator('#correct-added-remove-0').click();

    // The voided Material Return keeps รายการที่ 1 in its วัสดุ, and says what to do instead.
    await stockMaterial.selectOption(other);
    const kept = `เปลี่ยนวัสดุไม่ได้ เพราะเคยรับคืนวัสดุของรายการนี้ แม้ยกเลิกการรับคืนแล้ว ให้ยกเลิกรายการนี้ในหน้าการจ่ายวัสดุ แล้วเพิ่มรายการด้วยวัสดุที่ถูกต้องแทน รับคืนวัสดุ เลขที่รับคืน ${back.return_number}`;
    await refusedFor({ 'line-0': [kept] });
    await expect(page.locator('[data-testid="correct-line-problems-0"]').getByRole('link')).toHaveAttribute('href', `/material-returns/${back.material_return_id}`);
    await send();
    await shows('summary', { 'line-0': [kept] }, []);
    await toEntry();

    await page.goto(`${targetBaseUrl}/material-issues/${issueId}`);
    await page.locator('#material-issue-void-action').click();
    await page.locator('#material-issue-void-some').check();
    await page.locator('[data-testid="material-issue-void-line-0"]').check();
    await page.locator('#material-issue-void-reason').fill('จ่ายผิดวัสดุ');
    await page.locator('#material-issue-void-submit').click();
    await expect(page.locator('#material-issue-void-form')).toHaveCount(0);
    await page.goto(correctUrl);
    // Voided, it keeps its number.
    await expect(page.locator('[data-testid="correct-line-0"]').getByText('รายการที่ 1', { exact: true })).toBeVisible();
    await add(0, other, '4');
    await reason.fill('บันทึกผิดวัสดุ');
    await page.locator('#material-issue-correct-review').click();
    await expect(page.locator('[data-testid="correct-summary-added-0"]')).toHaveText('รายการที่เพิ่ม 1 (รายการที่ขอที่ 1): กระดาษคืนยกเลิก (อื่น) 4 รีม');
    await page.locator('#material-issue-correct-submit').click();
    await expect(page.locator('#material-issue-corrected')).toHaveText('บันทึกการแก้ไขรายการที่บันทึกผิดแล้ว');
  });

  test('Journey #370.3: a Supply Officer replacing what came back ใช้ต่อไม่ได้ reads each reason in Thai: a quantity, a หน่วยนับ or a วัสดุ on its line, also one that stopped being usable while the form was open, and วันที่จ่ายทดแทน, เหตุผล, ผู้รับวัสดุ and หมายเหตุ above it, in the summary and back on the entry, puts it right and saves', async ({
    page,
    context,
  }) => {
    test.setTimeout(180_000);
    // Counted in แผ่น, whole, with รีม of 300 แผ่น and ห่อ of 150: a single แผ่น is no exact รีม.
    const units = { base_unit: { unit_id: sheetId, whole_number_only: true }, alternate_units: [{ unit_id: reamId, conversion_factor: '300', whole_number_only: false }, { unit_id: packId, conversion_factor: '150', whole_number_only: false }] };
    const { stock_material_id: sheets } = await new StockMaterialService({ db: pool }).create(officerUserId, { name: 'กระดาษทดแทน (แผ่น)', ...units }, retry());
    const countedName = 'กระดาษทดแทน (นับวันนี้)';
    const [counted, ended] = [await records.inReams(countedName), await records.inReams('กระดาษทดแทน (เลิก)')];
    await records.holding(sheets, '3000', daysAgo(10), sheetId);
    await records.holding(ended, '20');
    const balance = await records.holding(counted, '20', bangkokToday());
    const paper = await records.requestable('กระดาษทดแทน', false, [sheets, counted, ended]);
    const { requestId, lineIds } = await handedOut(paper.id, '5', [[sheets, '5']], daysAgo(5));
    const back = await givenBack(requestId, lineIds[0], '2', daysAgo(2), false);

    await loginAs(context, officerUserId);
    await page.goto(`${targetBaseUrl}/material-returns/${back.material_return_id}/replacements/new`);
    const { quantity, unit, stockMaterial, date, reason, refusedFor, send } = replacementForm(page);
    await reason.fill('กระดาษเปียก');

    for (const [typed, unitName, text] of [
      ['0', 'แผ่น', 'จำนวนที่จ่ายทดแทนต้องมากกว่า 0'],
      ['สิบ', 'แผ่น', 'จำนวนที่จ่ายทดแทนต้องเป็นตัวเลข และไม่ใส่จุลภาค (,)'],
      ['1.5', 'แผ่น', 'จำนวนที่จ่ายทดแทนต้องเป็นจำนวนเต็มในหน่วยนับนี้'],
      ['1', 'แผ่น', 'จำนวนที่จ่ายทดแทนไม่ลงตัวเป็นรีมในทศนิยม 4 ตำแหน่ง'],
      ['0.12345', 'รีม', 'จำนวนที่จ่ายทดแทนมีทศนิยมได้ไม่เกิน 4 ตำแหน่ง'],
      ['0.001', 'รีม', 'จำนวนที่จ่ายทดแทนเมื่อแปลงเป็นหน่วยนับหลักต้องเป็นจำนวนเต็ม'],
      ['3', 'รีม', 'เกินจำนวนที่ทดแทนได้อีก 2 รีม'],
    ]) {
      await quantity.fill(typed);
      await unit.selectOption({ label: unitName });
      await refusedFor([text]);
    }

    // ห่อ made Inactive, and a Compatible Stock Material ended, while the form is open.
    await quantity.fill('2');
    await unit.selectOption({ label: 'ห่อ' });
    await new StockMaterialService({ db: pool }).replaceUnits(
      officerUserId,
      sheets,
      { expected_version: 1, base_unit: units.base_unit, alternate_units: units.alternate_units.map((alternate) => ({ ...alternate, is_active: alternate.unit_id !== packId })) },
      retry()
    );
    await refusedFor(['หน่วยนับที่เลือกหยุดใช้กับวัสดุนี้แล้ว']);
    await quantity.fill('1');
    await stockMaterial.selectOption(ended);
    await paper.endLast();
    await refusedFor(['วัสดุนี้ไม่ใช่วัสดุที่คืนมา และไม่ใช่วัสดุที่ใช้จ่ายได้ของรายการที่ขอแล้ว']);

    // A Stock Material counted today: its Opening Balance is linked from the line.
    await stockMaterial.selectOption(counted);
    await refusedFor([`วันที่จ่ายทดแทนต้องหลัง ${thai(bangkokToday())} เพราะ ${countedName} มียอดตั้งต้น ณ วันนั้น (เลขที่ยอดตั้งต้น ${balance.number})`]);
    await expect(page.locator('[data-testid="replacement-row-problems-0"]').getByRole('link')).toHaveAttribute('href', `/opening-balances/${balance.id}`);
    await stockMaterial.selectOption(sheets);
    await unit.selectOption({ label: 'รีม' });

    // วันที่จ่ายทดแทน, เหตุผล, ผู้รับวัสดุ and หมายเหตุ, above the line.
    await date.fill(daysAgo(-1));
    await refusedFor([], [`วันที่จ่ายทดแทนต้องไม่หลังวันนี้ (${thai(bangkokToday())})`]);
    await date.fill(daysAgo(3));
    await refusedFor([], [`วันที่จ่ายทดแทนต้องไม่ก่อนวันที่รับคืน (${thai(daysAgo(2))})`]);
    await date.fill(bangkokToday());
    for (const [field, text] of [
      ['#replacement-reason', 'เหตุผลมีอักขระที่ใช้ไม่ได้'],
      ['#replacement-recipient', 'ผู้รับวัสดุมีอักขระที่ใช้ไม่ได้'],
      ['#replacement-note', 'หมายเหตุมีอักขระที่ใช้ไม่ได้'],
    ]) {
      await page.locator(field).fill('ผู้รับ\u0007แทน');
      await refusedFor([], [text]);
      await page.locator(field).fill('ผู้รับแทน');
    }

    // Put right in place, it saves, and nothing is left to replace of a Material Return in effect.
    await quantity.fill('2');
    await send();
    await expect(page).toHaveURL(/\/replacements\/[0-9a-f-]{36}$/);
    await expect(page.getByRole('heading', { level: 1 })).toContainText('จ่ายทดแทน');
    await page.goto(`${targetBaseUrl}/material-returns/${back.material_return_id}/replacements/new`);
    await expect(page.locator('#replacement-none')).toHaveText('ไม่มีรายการใช้ต่อไม่ได้ที่ทดแทนได้อีก');
  });

  test('Journey #370.4: a Material Return voided while its Replacement form is open refuses the save as stale, and the form read again says in Thai that it is voided and nothing is replaced from it', async ({ page, context }) => {
    test.setTimeout(120_000);
    const store = await records.inReams('กระดาษยกเลิกคืน (คลัง)');
    await records.holding(store, '20');
    const paper = await records.requestable('กระดาษยกเลิกคืน', true, [store]);
    const { requestId, lineIds } = await handedOut(paper.id, '5', [[store, '5']], daysAgo(5));
    const back = await givenBack(requestId, lineIds[0], '2', daysAgo(2), false);

    await loginAs(context, officerUserId);
    await page.goto(`${targetBaseUrl}/material-returns/${back.material_return_id}/replacements/new`);
    const { quantity, reason, send } = replacementForm(page);
    await quantity.fill('1');
    await reason.fill('กระดาษเปียก');
    await new MaterialReturnService({ db: pool }).void(officerUserId, back.material_return_id, { expected_version: 1, reason: 'รับคืนผิดใบ' }, retry());
    await send();
    await expect(page.locator('[data-testid="replacement-form-error"]')).toContainText('คำขอเบิกนี้เปลี่ยนไปหลังจากเปิดฟอร์ม กรุณาโหลดข้อมูลล่าสุดแล้วตรวจสอบอีกครั้ง');
    await page.locator('#replacement-reload').click();
    await expect(page.locator('#replacement-none')).toHaveText('รับคืนวัสดุนี้ยกเลิกแล้ว จึงจ่ายทดแทนไม่ได้');
    await expect(page.locator('#replacement-entry, #replacement-form')).toHaveCount(0);
    expect((await pool.query('SELECT count(*)::int AS n FROM replacements WHERE material_return_id = $1', [back.material_return_id])).rows[0].n).toBe(0);
  });

  test('Journey #370.5: the reasons neither form can cause on its own read in Thai too, on the line they are about or above it, and one whose code the page does not know shows the API’s message with its links', async ({ page, context }) => {
    test.setTimeout(120_000);
    const store = await records.inReams('กระดาษตอบจำลอง (คลัง)');
    await records.holding(store, '20');
    const paper = await records.requestable('กระดาษตอบจำลอง', true, [store]);
    const { requestId, issueId, lineIds } = await handedOut(paper.id, '9', [[store, '5']], daysAgo(5));
    const back = await givenBack(requestId, lineIds[0], '2', daysAgo(2), false);
    const request_unit = { unit_id: reamId, name: 'รีม' };
    const unknown = (field: string | null, figures: Record<string, unknown> = {}) => ({ field, message: `${field} breaks a new rule`, code: 'NEW_RULE', ...figures }) as unknown as RefusalProblem;
    // Answers each save at `path` with the body the caller sets.
    let problems: RefusalProblem[] | undefined = [];
    const answer = (path: string) =>
      page.route(
        (url) => url.pathname.endsWith(path),
        (route) => (route.request().method() === 'POST' ? route.fulfill({ status: 409, json: { statusCode: 409, code: 'NEW_REFUSAL', message: 'The write is refused', problems } }) : route.fallback())
      );
    const at = (field: string) => ({ field, message: 'refused' });

    await loginAs(context, officerUserId);
    await answer('/correct');
    await page.goto(`${targetBaseUrl}/material-issues/${issueId}`);
    await page.locator('#material-issue-correct-action').click();
    const correction = correctionForm(page);
    await correction.quantity.fill('4');
    await correction.add(0, store, '1');
    await correction.reason.fill('นับผิด');
    problems = [
      { ...at('reason'), code: 'REQUIRED' },
      { ...at('issue_date'), code: 'NOT_A_DATE' },
      { ...at('recipient_name'), code: 'TOO_LONG', max_length: 200 },
      { ...at('added_lines'), code: 'TOO_MANY_LINES', max_lines: 200 },
      { ...at('lines[0].stock_material_id'), code: 'NOT_COMPATIBLE_STOCK_MATERIAL' },
      { ...at('lines[0].stock_material_id'), code: 'REQUEST_UNIT_NOT_ACTIVE', request_unit },
      { ...at('added_lines[0].requested_item_id'), code: 'UNKNOWN_REQUESTED_ITEM' },
      { ...at('added_lines[0].requested_item_id'), code: 'NO_ALLOWED_QUANTITY', requested_item_state: 'DENIED' },
      { ...at('added_lines[0].quantity'), code: 'NOT_EXACT_IN_REQUEST_UNIT', request_unit },
    ];
    await correction.refusedFor(
      {
        'line-0': ['วัสดุนี้ไม่ใช่วัสดุที่ใช้จ่ายได้ของรายการที่ขอแล้ว', 'วัสดุนี้ไม่มีหน่วยที่ขอ (รีม) หรือหยุดใช้หน่วยนี้แล้ว'],
        'added-0': ['รายการที่ขอนี้ไม่อยู่ในคำขอเบิกนี้', 'รายการที่ขอนี้ไม่ให้จ่าย ไม่มีจำนวนที่ให้จ่าย', 'จำนวนที่จ่ายไม่ลงตัวเป็นรีมในทศนิยม 4 ตำแหน่ง'],
      },
      ['ยังไม่ได้ระบุเหตุผลที่แก้ไข', 'วันที่จ่ายยังไม่ได้ระบุหรือไม่ใช่วันที่ที่ถูกต้อง', 'ผู้รับวัสดุยาวได้ไม่เกิน 200 ตัวอักษร', 'มีรายการได้ไม่เกิน 200 รายการ']
    );
    const named = { material_return_id: back.material_return_id, return_number: back.return_number };
    problems = [unknown(null), unknown('lines[0].quantity', { held_by: [named] })];
    await correction.send();
    const unknownOnLine = [`lines[0].quantity breaks a new rule รับคืนวัสดุ เลขที่รับคืน ${back.return_number}`];
    await correction.shows('summary', { 'line-0': unknownOnLine }, ['null breaks a new rule']);
    await correction.back();
    await correction.shows('entry', { 'line-0': unknownOnLine }, ['null breaks a new rule']);
    // A refusal that carries no problems shows its message above the summary, and no list.
    problems = undefined;
    await correction.send();
    await expect(page.locator('[data-testid="material-issue-correct-form-error"]')).toHaveText('The write is refused');
    await expect(page.locator('[data-testid="material-issue-correct-refused"]')).toHaveCount(0);

    await answer('/replacements');
    await page.goto(`${targetBaseUrl}/material-returns/${back.material_return_id}/replacements/new`);
    const replacement = replacementForm(page);
    await replacement.quantity.fill('1');
    await replacement.reason.fill('กระดาษเปียก');
    problems = [
      { ...at('material_return_id'), code: 'MATERIAL_RETURN_VOIDED' },
      { ...at('material_return_id'), code: 'MATERIAL_RETURN_WITHOUT_REQUEST' },
      { ...at('lines'), code: 'NO_LINE' },
      { ...at('reason'), code: 'REQUIRED' },
      { ...at('replacement_date'), code: 'NOT_A_DATE' },
      { ...at('note'), code: 'TOO_LONG', max_length: 2000 },
      { ...at('lines[0].material_return_line_id'), code: 'UNKNOWN_RETURN_LINE' },
      { ...at('lines[0].material_return_line_id'), code: 'USABLE_RETURN_LINE' },
      { ...at('lines[0].material_return_line_id'), code: 'VOIDED_RETURN_LINE' },
      { ...at('lines[0].stock_material_id'), code: 'REQUEST_UNIT_NOT_ACTIVE', request_unit },
      { ...at('lines[0].unit_id'), code: 'UNKNOWN_UNIT' },
    ];
    await replacement.refusedFor(
      [
        'รายการนี้ไม่อยู่ในการรับคืนวัสดุนี้',
        'รายการที่คืนมานี้ใช้ต่อได้ จึงจ่ายทดแทนไม่ได้',
        'รายการที่คืนมานี้ยกเลิกแล้ว จึงจ่ายทดแทนไม่ได้',
        'วัสดุนี้ไม่มีหน่วยที่ขอ (รีม) หรือหยุดใช้หน่วยนี้แล้ว',
        'วัสดุนี้ไม่มีหน่วยนับที่เลือก',
      ],
      [
        'รับคืนวัสดุนี้ยกเลิกแล้ว จึงจ่ายทดแทนไม่ได้',
        'รับคืนวัสดุนี้ไม่มีคำขอเบิก จึงจ่ายทดแทนไม่ได้',
        'ต้องมีอย่างน้อย 1 รายการ',
        'ยังไม่ได้ระบุเหตุผล',
        'วันที่จ่ายทดแทนยังไม่ได้ระบุหรือไม่ใช่วันที่ที่ถูกต้อง',
        'หมายเหตุยาวได้ไม่เกิน 2000 ตัวอักษร',
      ]
    );
    problems = [unknown(null), unknown('lines[0].quantity')];
    await replacement.send();
    await expect(page.locator('[data-testid="replacement-problems"] p')).toHaveText(['null breaks a new rule']);
    await expect(page.locator('[data-testid="replacement-summary-problems-0"] p')).toHaveText(['lines[0].quantity breaks a new rule']);
    await replacement.back();
    problems = undefined;
    await replacement.send();
    await expect(page.locator('[data-testid="replacement-form-error"]')).toHaveText('The write is refused');
    await expect(page.locator('[data-testid="replacement-refused"]')).toHaveCount(0);
  });
});
