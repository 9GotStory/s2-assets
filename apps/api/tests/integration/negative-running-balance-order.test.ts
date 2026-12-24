import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { lockHelpers } from './support/lock-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialIssueHelpers } from './support/material-issue-helpers.ts';
import { materialReceiptHelpers } from './support/material-receipt-helpers.ts';
import { materialRequestHelpers } from './support/material-request-helpers.ts';
import { materialReturnHelpers } from './support/material-return-helpers.ts';
import { openingBalanceHelpers } from './support/opening-balance-helpers.ts';
import { replacementHelpers } from './support/replacement-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';
import { stockAdjustmentHelpers } from './support/stock-adjustment-helpers.ts';

const DAY = 86_400_000;

// F013-T9 (#342): the order of each write the Negative Running Balance warning can refuse against a Stock Adjustment ลด
// of the same Stock Material dated in the past (#332 P5; start decision 7975462297, SQ4, lock plan L1–L10). Each test
// starts with every date at or above nothing, holds the Stock Material's row lock, queues one write and then the other
// behind it on independent connections, and expects the second to read the Stock Movements the first left: alone, either
// keeps every date at or above nothing; together they make one below it. A void of a Material Issue and a void of a
// Replacement only give stock back and have no order test.
describe('Negative Running Balance order (Seam A - F013-T9)', () => {
  let api: ApiHarness;
  let requester: Actor;
  let officer: Actor;
  let readonly: Actor;
  let ream: string;
  // The application's today runs ten days after the real one, so dates fit before it.
  const clock = () => new Date(Date.now() + 10 * DAY);
  const today = () => bangkokDate(clock());
  const daysAgo = (days: number) => new Date(Date.parse(`${today()}T00:00:00Z`) - days * DAY).toISOString().slice(0, 10);

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const receipts = materialReceiptHelpers(() => ({ api, officer, reader: readonly }));
  const openingBalances = openingBalanceHelpers(() => ({ api, officer, reader: readonly }));
  const { adjust, adjusted, voidAdjustment } = stockAdjustmentHelpers(() => ({ api, officer, adjustmentDate: today() }));
  const { item, created, requestOf, allow } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
  const { requestableIn, add } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));
  const { issue, issued, materialIssueOf, correctIssue } = materialIssueHelpers(() => ({ api, officer, issueDate: today() }));
  const { givenBack, takenBack, returnContextOf, voidReturn } = materialReturnHelpers(() => ({ api, officer, returnDate: today() }));
  const { replace } = replacementHelpers(() => ({ api, officer, replacementDate: today() }));
  const { whileHolding, untilWaiting } = lockHelpers(() => ({ api }));

  type Answer = { statusCode: number; json: () => any };

  // A Stock Material counted in รีม: its id and name.
  const stockMaterial = async () => {
    const name = `กระดาษ ${crypto.randomUUID().slice(0, 8)}`;
    return { id: await materials.created({ name, base_unit: { unit_id: ream, whole_number_only: false } }), name };
  };

  // `quantity` รีม of the Stock Material `id` received `days` days ago: the Material Receipt's id.
  const received = async (id: string, quantity: string, days: number) => (await receipts.received([receipts.line(id, ream, quantity)], { received_date: daysAgo(days) })).id;

  // A Stock Material that a Requestable Material asked for in รีม offers, with a Material Request of `asked` รีม ให้จ่าย
  // from it, made ten days before the application's today.
  const offeredAndAllowed = async (asked: string, stock: [quantity: string, days: number][]) => {
    const material = await stockMaterial();
    const requestable = await requestableIn(ream);
    expect((await add(requestable, material.id)).statusCode).toBe(200);
    for (const [quantity, days] of stock) {
      await received(material.id, quantity, days);
    }
    const { material_request_id: requestId } = await created([item(requestable, asked)]);
    const itemId = (await requestOf(requestId)).requested_items[0].id as string;
    expect((await allow(requestId, itemId, [[material.id, asked]])).statusCode).toBe(200);
    return { ...material, requestId, itemId };
  };

  // The Stock Adjustment, not yet sent, of a ลด of `quantity` รีม of the Stock Material `id` dated `days` days ago.
  const lowering = (id: string, quantity: string, days: number) => () => adjust([[id, 'DECREASE', quantity, ream]], { date: daysAgo(days) });

  // Runs `first` on the Stock Material `id` held locked, then `second` queued behind it: once the hold goes, `first`
  // commits and `second` reads what it left.
  const inTurn = (id: string, first: () => Promise<Answer>, second: () => Promise<Answer>) =>
    whileHolding('stock_materials', id, () => [first(), untilWaiting('stock_materials').then(second)], () => untilWaiting('stock_materials', 2));

  const warned = ({ id, name }: { id: string; name: string }, date: string) => ({
    statusCode: 409,
    code: 'NEGATIVE_RUNNING_BALANCE',
    error: 'NEGATIVE_RUNNING_BALANCE',
    message: `The write would make the Running Balance go below nothing at an earlier date: ${name} from ${date}`,
    negative_running_balances: [{ stock_material_id: id, name, first_date: date }],
  });

  beforeAll(async () => {
    api = await startApiHarness({ clock });
    requester = await api.actor('requester_negative_balance_order', 'REQUESTER');
    officer = await api.actor('officer_negative_balance_order', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_negative_balance_order', 'READ_ONLY');
    ream = await materials.unitNamed('รีม');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  it('L1: a Material Issue dated in the past waits for a Stock Adjustment ลด of that date and then is warned about the date the two make below nothing', async () => {
    const material = await offeredAndAllowed('6', [['10', 5], ['10', 1]]);
    const { version } = await requestOf(material.requestId, officer);

    const [first, res] = await inTurn(material.id, lowering(material.id, '6', 3), () =>
      issue(material.requestId, [[material.itemId, material.id, '6']], { issueDate: daysAgo(3), version })
    );

    expect(first.statusCode).toBe(201);
    expect(res.json()).toEqual(warned(material, daysAgo(3)));
  });

  it('L2: a Stock Adjustment ลด dated in the past waits for a Material Issue of that date and then is warned about the date the two make below nothing', async () => {
    const material = await offeredAndAllowed('6', [['10', 5], ['10', 1]]);
    const { version } = await requestOf(material.requestId, officer);

    const [first, res] = await inTurn(
      material.id,
      () => issue(material.requestId, [[material.itemId, material.id, '6']], { issueDate: daysAgo(3), version }),
      lowering(material.id, '6', 3)
    );

    expect(first.statusCode).toBe(201);
    expect(res.json()).toEqual(warned(material, daysAgo(3)));
  });

  it('L3: an Issue Correction waits for a Stock Adjustment ลด and then is warned about the date its larger quantity makes below nothing', async () => {
    const material = await offeredAndAllowed('6', [['10', 5], ['10', 1]]);
    const { material_issue_id: issueId } = await issued(material.requestId, [[material.itemId, material.id, '2']], { issueDate: daysAgo(3) });
    const lineId = (await materialIssueOf(issueId)).lines[0].id as string;

    const [first, res] = await inTurn(material.id, lowering(material.id, '6', 3), () => correctIssue(issueId, { lines: [[lineId, material.id, ream, '6']], version: 1 }));

    expect(first.statusCode).toBe(201);
    expect(res.json()).toEqual(warned(material, daysAgo(3)));
  });

  it('L4: a Replacement dated in the past waits for a Stock Adjustment ลด and then is warned about the date the two make below nothing', async () => {
    // 6 รีม received nine days ago, 4 handed over eight days ago, 2 of them come back ใช้ต่อไม่ได้ seven days ago, and 10
    // more received yesterday: 2 รีม from eight days ago to yesterday.
    const material = await offeredAndAllowed('4', [['6', 9]]);
    const { material_issue_id: issueId } = await issued(material.requestId, [[material.itemId, material.id, '4']], { issueDate: daysAgo(8) });
    const issueLine = (await returnContextOf(material.requestId)).issue_lines.find(({ material_issue_id: found }: any) => found === issueId).id as string;
    const { material_return_id: returned } = await givenBack(material.requestId, [[issueLine, false, '2', ream]], { returnDate: daysAgo(7) });
    const returnLine = (await api.get(officer, `/material-returns/${returned}`)).json().lines[0].id as string;
    await received(material.id, '10', 1);
    const { version } = await requestOf(material.requestId, officer);

    const [first, res] = await inTurn(material.id, lowering(material.id, '2', 5), () =>
      replace(returned, [[returnLine, material.id, '1', ream]], { replacementDate: daysAgo(5), version })
    );

    expect(first.statusCode).toBe(201);
    expect(res.json()).toEqual(warned(material, daysAgo(5)));
  });

  it('L5: a Receipt Correction waits for a Stock Adjustment ลด and then is warned about the date its lower quantity makes below nothing', async () => {
    const material = await stockMaterial();
    const receipt = await received(material.id, '10', 5);
    await received(material.id, '10', 1);
    const asRead = receipts.correctionAsRead(await receipts.receiptOf(receipt));

    const [first, res] = await inTurn(material.id, lowering(material.id, '6', 3), () => receipts.correct(receipt, { ...asRead, lines: [{ ...asRead.lines[0], quantity: '5' }] }));

    expect(first.statusCode).toBe(201);
    expect(res.json()).toEqual(warned(material, daysAgo(3)));
  });

  it('L6: a Material Receipt void waits for a Stock Adjustment ลด and then is warned about the date left below nothing without it', async () => {
    const material = await stockMaterial();
    await received(material.id, '4', 6);
    const receipt = await received(material.id, '10', 5);
    await received(material.id, '10', 1);

    const [first, res] = await inTurn(material.id, lowering(material.id, '6', 3), () => receipts.voidReceipt(receipt, 2));

    expect(first.statusCode).toBe(201);
    expect(res.json()).toEqual(warned(material, daysAgo(3)));
  });

  // A Stock Material that started with 10 รีม five days ago in the Opening Balance `openingBalance`, which also holds 1
  // รีม of another, and received 10 more yesterday.
  const opened = async () => {
    const [material, other] = [await stockMaterial(), await stockMaterial()];
    const { id: openingBalance } = await openingBalances.confirmed([openingBalances.line(material.id, ream, '10'), openingBalances.line(other.id, ream, '1')], {
      as_of_date: daysAgo(5),
    });
    await received(material.id, '10', 1);
    return { ...material, openingBalance };
  };

  it('L7: an Opening Balance correction that voids a line waits for a Stock Adjustment ลด and then is warned about the date left below nothing without it', async () => {
    const material = await opened();
    const asRead = openingBalances.correctionAsRead(await openingBalances.openingBalanceOf(material.openingBalance));

    const [first, res] = await inTurn(material.id, lowering(material.id, '6', 3), () =>
      openingBalances.correct(material.openingBalance, { ...asRead, voided_line_ids: [asRead.lines[0].line_id], lines: asRead.lines.slice(1) })
    );

    expect(first.statusCode).toBe(201);
    expect(res.json()).toEqual(warned(material, daysAgo(3)));
  });

  it('L8: an Opening Balance void waits for a Stock Adjustment ลด and then is warned about the date left below nothing without it', async () => {
    const material = await opened();

    const [first, res] = await inTurn(material.id, lowering(material.id, '6', 3), () => openingBalances.voidOpeningBalance(material.openingBalance, 2));

    expect(first.statusCode).toBe(201);
    expect(res.json()).toEqual(warned(material, daysAgo(3)));
  });

  it('L9: a Material Return void waits for a Stock Adjustment ลด and then is warned about the date left below nothing without what came back', async () => {
    const material = await stockMaterial();
    const { material_return_id: returned } = await takenBack('ห้องประชุม', [[material.id, true, '10', ream]], { returnDate: daysAgo(5) });
    await received(material.id, '10', 1);

    const [first, res] = await inTurn(material.id, lowering(material.id, '6', 3), () => voidReturn(returned, { version: 1 }));

    expect(first.statusCode).toBe(201);
    expect(res.json()).toEqual(warned(material, daysAgo(3)));
  });

  it('L10: a Stock Adjustment void waits for a Stock Adjustment ลด and then is warned about the date left below nothing without its เพิ่ม', async () => {
    const material = await stockMaterial();
    const { stock_adjustment_id: raised } = await adjusted([[material.id, 'INCREASE', '10', ream]], { date: daysAgo(5) });
    await received(material.id, '10', 1);

    const [first, res] = await inTurn(material.id, lowering(material.id, '6', 3), () => voidAdjustment(raised, { version: 1 }));

    expect(first.statusCode).toBe(201);
    expect(res.json()).toEqual(warned(material, daysAgo(3)));
  });
});
