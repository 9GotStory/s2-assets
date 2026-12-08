import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { lockHelpers } from './support/lock-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialIssueHelpers } from './support/material-issue-helpers.ts';
import { materialReceiptHelpers } from './support/material-receipt-helpers.ts';
import { materialRequestHelpers } from './support/material-request-helpers.ts';
import { openingBalanceHelpers } from './support/opening-balance-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';

const DAY = 86_400_000;

// F012-T7 (#311): the order of each write the negative-stock rule covers against a Material Issue of the same Stock
// Material (Q22; start decision 7486850975, lock plan O1–O4). Each test holds the Stock Material's row lock, queues a
// Material Issue and then the write behind it on independent connections, and expects the write to read the Current
// Stock the Material Issue left: before it, the write would pass. The Material Issue queued behind a Material Receipt
// void is T1's I24 (material-issue-order.test.ts); every other pair is exempt (SQ3).
describe('Negative stock order (Seam A - F012-T7)', () => {
  let api: ApiHarness;
  let requester: Actor;
  let officer: Actor;
  let readonly: Actor;
  let ream: string;
  const clock = () => new Date(Date.now() + 10 * DAY);
  const today = () => bangkokDate(clock());

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const { item, created, requestOf, allow } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
  const { requestableIn, add } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));
  const receipts = materialReceiptHelpers(() => ({ api, officer, reader: readonly }));
  const openingBalances = openingBalanceHelpers(() => ({ api, officer, reader: readonly }));
  const { issue } = materialIssueHelpers(() => ({ api, officer, issueDate: today() }));
  const { whileHolding, untilWaiting } = lockHelpers(() => ({ api }));

  type Answer = { statusCode: number; json: () => any };

  // The Material Issue, not yet sent, of 8 รีม of `stockMaterial` through a Material Request allowed in full from it.
  const issuing = async (stockMaterial: string): Promise<() => Promise<Answer>> => {
    const requestable = await requestableIn(ream);
    expect((await add(requestable, stockMaterial)).statusCode).toBe(200);
    const { material_request_id: id } = await created([item(requestable, '8')]);
    const [requestedItem] = (await requestOf(id)).requested_items.map(({ id: itemId }: any) => itemId) as string[];
    expect((await allow(id, requestedItem, [[stockMaterial, '8']])).statusCode).toBe(200);
    const { version } = await requestOf(id);
    return () => issue(id, [[requestedItem, stockMaterial, '8']], { version });
  };

  // Runs the Material Issue `issued` on `stockMaterial` held locked, then `write` queued behind it: once the hold goes,
  // the Material Issue commits and `write` reads what it left.
  const writeAfterIssue = async (stockMaterial: string, issued: () => Promise<Answer>, write: () => Promise<Answer>) =>
    whileHolding('stock_materials', stockMaterial, () => [issued(), untilWaiting('stock_materials').then(write)], () => untilWaiting('stock_materials', 2));

  const insufficient = (stockMaterial: string, name: string, currentStock: string, taken: string, shortfall: string) => ({
    statusCode: 409,
    code: 'INSUFFICIENT_STOCK',
    error: 'INSUFFICIENT_STOCK',
    message: `The write would leave Current Stock below nothing: ${name} short by ${shortfall} รีม`,
    shortfalls: [{ stock_material_id: stockMaterial, name, current_stock: currentStock, taken, shortfall, base_unit: { unit_id: ream, name: 'รีม' } }],
  });

  const inReams = () => materials.created({ base_unit: { unit_id: ream, whole_number_only: false } });
  const nameOf = async (stockMaterial: string): Promise<string> => (await materials.materialOf(stockMaterial)).name;

  beforeAll(async () => {
    api = await startApiHarness({ clock });
    requester = await api.actor('requester_negative_order', 'REQUESTER');
    officer = await api.actor('officer_negative_order', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_negative_order', 'READ_ONLY');
    ream = await materials.unitNamed('รีม');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  it('O1: a Material Receipt void waits for a Material Issue and then is refused with the stock it left', async () => {
    const stockMaterial = await inReams();
    const receipt = await receipts.received([receipts.line(stockMaterial, ream, '10')]);
    const issued = await issuing(stockMaterial);
    const { version } = await receipts.receiptOf(receipt.id);

    const [first, res] = await writeAfterIssue(stockMaterial, issued, () => receipts.voidReceipt(receipt.id, version));

    expect(first.statusCode).toBe(201);
    expect(res.json()).toEqual(insufficient(stockMaterial, await nameOf(stockMaterial), '2', '10', '8'));
  });

  it('O2: a Receipt Correction waits for a Material Issue and then is refused with the stock it left', async () => {
    const stockMaterial = await inReams();
    const receipt = await receipts.received([receipts.line(stockMaterial, ream, '10')]);
    const issued = await issuing(stockMaterial);
    const correction = receipts.correctionAsRead(await receipts.receiptOf(receipt.id));
    correction.lines[0].quantity = '5';

    const [first, res] = await writeAfterIssue(stockMaterial, issued, () => receipts.correct(receipt.id, correction));

    expect(first.statusCode).toBe(201);
    expect(res.json()).toEqual(insufficient(stockMaterial, await nameOf(stockMaterial), '2', '5', '3'));
  });

  it('O3: an Opening Balance void waits for a Material Issue and then is refused with the stock it left', async () => {
    const stockMaterial = await inReams();
    const openingBalance = await openingBalances.confirmed([openingBalances.line(stockMaterial, ream, '10')]);
    const issued = await issuing(stockMaterial);
    const { version } = await openingBalances.openingBalanceOf(openingBalance.id);

    const [first, res] = await writeAfterIssue(stockMaterial, issued, () => openingBalances.voidOpeningBalance(openingBalance.id, version));

    expect(first.statusCode).toBe(201);
    expect(res.json()).toEqual(insufficient(stockMaterial, await nameOf(stockMaterial), '2', '10', '8'));
  });

  it('O4: an Opening Balance correction voiding a line waits for a Material Issue and then is refused with the stock it left', async () => {
    const stockMaterial = await inReams();
    const other = await inReams();
    const openingBalance = await openingBalances.confirmed([openingBalances.line(stockMaterial, ream, '10'), openingBalances.line(other, ream, '1')]);
    const issued = await issuing(stockMaterial);
    const correction = openingBalances.correctionAsRead(await openingBalances.openingBalanceOf(openingBalance.id));
    const voidingFirst = { ...correction, voided_line_ids: [correction.lines[0].line_id], lines: correction.lines.slice(1) };

    const [first, res] = await writeAfterIssue(stockMaterial, issued, () => openingBalances.correct(openingBalance.id, voidingFirst));

    expect(first.statusCode).toBe(201);
    expect(res.json()).toEqual(insufficient(stockMaterial, await nameOf(stockMaterial), '2', '10', '8'));
  });
});
