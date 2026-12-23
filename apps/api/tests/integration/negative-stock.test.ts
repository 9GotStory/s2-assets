import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialIssueHelpers } from './support/material-issue-helpers.ts';
import { materialReceiptHelpers } from './support/material-receipt-helpers.ts';
import { materialRequestHelpers } from './support/material-request-helpers.ts';
import { openingBalanceHelpers } from './support/opening-balance-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';

const DAY = 86_400_000;

// F012-T7 (#311): the negative-stock rule (#231 P11, MRQ-25) on the four writes of Feature 010 that take stock back:
// voiding a Material Receipt, a Receipt Correction, voiding an Opening Balance and an Opening Balance correction (start
// decision 7486850975, R1–R9). Each is refused with INSUFFICIENT_STOCK when the Current Stock of a Stock Material it
// touches would end below nothing, and writes nothing.
describe('Negative stock (Seam A - F012-T7)', () => {
  let api: ApiHarness;
  let requester: Actor;
  let officer: Actor;
  let readonly: Actor;
  let ream: string;
  let pack: string;
  // The application's today runs ten days after the real one, the day every Material Request here is made (Q4).
  const clock = () => new Date(Date.now() + 10 * DAY);
  const today = () => bangkokDate(clock());

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const { item, created, requestOf, allow } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
  const { requestableIn, add } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));
  const receipts = materialReceiptHelpers(() => ({ api, officer, reader: readonly }));
  const openingBalances = openingBalanceHelpers(() => ({ api, officer, reader: readonly }));
  const { issued } = materialIssueHelpers(() => ({ api, officer, issueDate: today() }));

  // A Stock Material counted in รีม: its id.
  const inReams = () => materials.created({ base_unit: { unit_id: ream, whole_number_only: false } });

  // Hands over `quantity` รีม of the Stock Material `stockMaterial` through a Material Request allowed in full from it.
  const handedOver = async (stockMaterial: string, quantity: string, issueDate = today()) => {
    const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
    expect((await add(requestable, stockMaterial)).statusCode).toBe(200);
    const { material_request_id: id } = await created([item(requestable, quantity)]);
    const [requestedItem] = (await requestOf(id)).requested_items.map(({ id: itemId }: any) => itemId) as string[];
    expect((await allow(id, requestedItem, [[stockMaterial, quantity]])).statusCode).toBe(200);
    await issued(id, [[requestedItem, stockMaterial, quantity]], { issueDate });
  };

  // The refusal of R2, its entries `shortfalls`.
  const insufficient = (shortfalls: { id: string; name: string; currentStock: string; taken: string; shortfall: string }[]) => ({
    statusCode: 409,
    code: 'INSUFFICIENT_STOCK',
    error: 'INSUFFICIENT_STOCK',
    message: `The write would leave Current Stock below nothing: ${shortfalls.map(({ name, shortfall }) => `${name} short by ${shortfall} รีม`).join('; ')}`,
    shortfalls: shortfalls.map(({ id, name, currentStock, taken, shortfall }) => ({
      stock_material_id: id,
      name,
      current_stock: currentStock,
      taken,
      shortfall,
      base_unit: { unit_id: ream, name: 'รีม' },
    })),
  });
  const nameOf = async (stockMaterial: string): Promise<string> => (await materials.materialOf(stockMaterial)).name;

  beforeAll(async () => {
    api = await startApiHarness({ clock });
    requester = await api.actor('requester_negative_stock', 'REQUESTER');
    officer = await api.actor('officer_negative_stock', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_negative_stock', 'READ_ONLY');
    ream = await materials.unitNamed('รีม');
    pack = await materials.unitNamed('ห่อ');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  describe('voiding a Material Receipt', () => {
    it('is refused with Current Stock, what it takes away and the shortfall, and writes nothing', async () => {
      const stockMaterial = await inReams();
      const receipt = await receipts.received([receipts.line(stockMaterial, ream, '10')]);
      await handedOver(stockMaterial, '4');
      const before = await receipts.receiptOf(receipt.id);

      const res = await receipts.voidReceipt(receipt.id, before.version);

      expect(res.json()).toEqual(insufficient([{ id: stockMaterial, name: await nameOf(stockMaterial), currentStock: '6', taken: '10', shortfall: '4' }]));
      expect(await receipts.receiptOf(receipt.id)).toEqual(before);
      expect((await materials.materialOf(stockMaterial)).current_stock).toBe('6');
    });

    it('is accepted when it leaves exactly nothing', async () => {
      const stockMaterial = await inReams();
      const receipt = await receipts.received([receipts.line(stockMaterial, ream, '4')]);
      await receipts.received([receipts.line(stockMaterial, ream, '6')]);
      await handedOver(stockMaterial, '6');

      const res = await receipts.voidReceipt(receipt.id, (await receipts.receiptOf(receipt.id)).version);

      expect(res.statusCode, res.body).toBe(200);
      expect((await materials.materialOf(stockMaterial)).current_stock).toBe('0');
    });

    it('is accepted when it leaves stock above nothing', async () => {
      const stockMaterial = await inReams();
      const receipt = await receipts.received([receipts.line(stockMaterial, ream, '4')]);
      await receipts.received([receipts.line(stockMaterial, ream, '6')]);
      await handedOver(stockMaterial, '5.5');

      const res = await receipts.voidReceipt(receipt.id, (await receipts.receiptOf(receipt.id)).version);

      expect(res.statusCode, res.body).toBe(200);
      expect((await materials.materialOf(stockMaterial)).current_stock).toBe('0.5');
    });

    it('is unchanged for a Stock Material with no Material Issue', async () => {
      const stockMaterial = await inReams();
      const receipt = await receipts.received([receipts.line(stockMaterial, ream, '10')]);

      const res = await receipts.voidReceipt(receipt.id, (await receipts.receiptOf(receipt.id)).version);

      expect(res.json()).toEqual({ material_receipt_id: receipt.id, version: 3 });
      expect((await receipts.receiptOf(receipt.id)).state).toBe('VOIDED');
      expect((await materials.materialOf(stockMaterial)).current_stock).toBe('0');
    });

    it('checks only today\'s Current Stock, not the running balance at an earlier date, which the Negative Running Balance warning asks about (R7, Q4; F013-T9 #342 R8)', async () => {
      const stockMaterial = await inReams();
      const { name } = await materials.materialOf(stockMaterial);
      const receipt = await receipts.received([receipts.line(stockMaterial, ream, '10')]);
      // Handed over on the day the Material Request was made, before a later Material Receipt of 10 รีม.
      const issueDate = bangkokDate(new Date());
      await handedOver(stockMaterial, '6', issueDate);
      await receipts.received([receipts.line(stockMaterial, ream, '10')], { received_date: today() });
      const { version } = await receipts.receiptOf(receipt.id);

      const warned = await receipts.voidReceipt(receipt.id, version);
      const res = await api.post(
        officer,
        `/material-receipts/${receipt.id}/void`,
        { expected_version: version, reason: 'ไม่ได้รับจริง', acknowledge_negative_running_balance: true },
        { 'x-retry-token': crypto.randomUUID() }
      );

      // Not INSUFFICIENT_STOCK: today's Current Stock stays at 4.
      expect(warned.json()).toMatchObject({
        statusCode: 409,
        code: 'NEGATIVE_RUNNING_BALANCE',
        message: `The write would make the Running Balance go below nothing at an earlier date: ${name} from ${issueDate}`,
      });
      expect(res.statusCode, res.body).toBe(200);
      expect((await materials.materialOf(stockMaterial)).current_stock).toBe('4');
      // The running balance right after the Material Issue is now below nothing, and its row is marked.
      const movements = await api.get(readonly, `/stock-materials/${stockMaterial}/stock-movements`);
      expect(movements.json().items.find(({ kind }: { kind: string }) => kind === 'MATERIAL_ISSUE')).toMatchObject({ balance: '-6', negative_running_balance: true });
    });

    it('lists every Stock Material short, by name', async () => {
      const second = await materials.created({ name: `ข ${crypto.randomUUID().slice(0, 8)}`, base_unit: { unit_id: ream, whole_number_only: false } });
      const first = await materials.created({ name: `ก ${crypto.randomUUID().slice(0, 8)}`, base_unit: { unit_id: ream, whole_number_only: false } });
      const receipt = await receipts.received([receipts.line(second, ream, '10'), receipts.line(first, ream, '8')]);
      await handedOver(second, '3');
      await handedOver(first, '2.25');

      const res = await receipts.voidReceipt(receipt.id, (await receipts.receiptOf(receipt.id)).version);

      expect(res.json()).toEqual(
        insufficient([
          { id: first, name: await nameOf(first), currentStock: '5.75', taken: '8', shortfall: '2.25' },
          { id: second, name: await nameOf(second), currentStock: '7', taken: '10', shortfall: '3' },
        ])
      );
    });
  });

  describe('a Receipt Correction, on its net effect per Stock Material (R4)', () => {
    // The Material Receipt of 10 รีม of a new Stock Material, 4 รีม of it handed over: both ids and the correction as read.
    const receivedAndIssued = async (issuedQuantity = '4') => {
      const stockMaterial = await inReams();
      const receipt = await receipts.received([receipts.line(stockMaterial, ream, '10')]);
      await handedOver(stockMaterial, issuedQuantity);
      return { stockMaterial, receipt, correction: receipts.correctionAsRead(await receipts.receiptOf(receipt.id)) };
    };

    it('refuses a line lowered below what was handed over, and writes nothing', async () => {
      const { stockMaterial, receipt, correction } = await receivedAndIssued();
      const before = await receipts.receiptOf(receipt.id);
      correction.lines[0].quantity = '3';

      const res = await receipts.correct(receipt.id, correction);

      expect(res.json()).toEqual(insufficient([{ id: stockMaterial, name: await nameOf(stockMaterial), currentStock: '6', taken: '7', shortfall: '1' }]));
      expect(await receipts.receiptOf(receipt.id)).toEqual(before);
      expect((await materials.materialOf(stockMaterial)).current_stock).toBe('6');
    });

    it('accepts a line lowered to exactly what was handed over', async () => {
      const { stockMaterial, receipt, correction } = await receivedAndIssued();
      correction.lines[0].quantity = '4';

      const res = await receipts.correct(receipt.id, correction);

      expect(res.statusCode, res.body).toBe(200);
      expect((await materials.materialOf(stockMaterial)).current_stock).toBe('0');
    });

    it('accepts a line lowered above what was handed over', async () => {
      const { stockMaterial, receipt, correction } = await receivedAndIssued();
      correction.lines[0].quantity = '5';

      const res = await receipts.correct(receipt.id, correction);

      expect(res.statusCode, res.body).toBe(200);
      expect((await materials.materialOf(stockMaterial)).current_stock).toBe('1');
    });

    it('refuses a line voided', async () => {
      const stockMaterial = await inReams();
      const other = await inReams();
      const receipt = await receipts.received([receipts.line(stockMaterial, ream, '10'), receipts.line(other, ream, '1')]);
      await handedOver(stockMaterial, '4');
      const correction = receipts.correctionAsRead(await receipts.receiptOf(receipt.id));
      correction.voided_line_ids = [correction.lines[0].line_id];
      correction.lines = correction.lines.slice(1);

      const res = await receipts.correct(receipt.id, correction);

      expect(res.json()).toEqual(insufficient([{ id: stockMaterial, name: await nameOf(stockMaterial), currentStock: '6', taken: '10', shortfall: '4' }]));
    });

    it('refuses a Unit changed to one that counts less', async () => {
      const stockMaterial = await materials.created({
        base_unit: { unit_id: ream, whole_number_only: false },
        alternate_units: [{ unit_id: pack, conversion_factor: '2', whole_number_only: false }],
      });
      const receipt = await receipts.received([receipts.line(stockMaterial, pack, '5')]);
      await handedOver(stockMaterial, '6');
      const correction = receipts.correctionAsRead(await receipts.receiptOf(receipt.id));
      correction.lines[0].unit_id = ream;

      const res = await receipts.correct(receipt.id, correction);

      expect(res.json()).toEqual(insufficient([{ id: stockMaterial, name: await nameOf(stockMaterial), currentStock: '4', taken: '5', shortfall: '1' }]));
    });

    it('refuses a line moved to another Stock Material, short on the first alone', async () => {
      const { stockMaterial, receipt, correction } = await receivedAndIssued();
      const other = await inReams();
      correction.lines[0].stock_material_id = other;

      const res = await receipts.correct(receipt.id, correction);

      expect(res.json()).toEqual(insufficient([{ id: stockMaterial, name: await nameOf(stockMaterial), currentStock: '6', taken: '10', shortfall: '4' }]));
      expect((await materials.materialOf(other)).current_stock).toBeNull();
    });

    it('accepts a line lowered when a line added on the same Stock Material makes up for it', async () => {
      const stockMaterial = await materials.created({
        base_unit: { unit_id: ream, whole_number_only: false },
        alternate_units: [{ unit_id: pack, conversion_factor: '2', whole_number_only: false }],
      });
      const receipt = await receipts.received([receipts.line(stockMaterial, ream, '10')]);
      await handedOver(stockMaterial, '4');
      const correction = receipts.correctionAsRead(await receipts.receiptOf(receipt.id));
      // Lowered by 7 รีม, 1 short of the 6 left, and 1 ห่อ of 2 รีม added.
      correction.lines[0].quantity = '3';
      correction.lines.push({ line_id: null, stock_material_id: stockMaterial, unit_id: pack, quantity: '1', unit_price: null, note: null } as any);

      const res = await receipts.correct(receipt.id, correction);

      expect(res.statusCode, res.body).toBe(200);
      expect((await materials.materialOf(stockMaterial)).current_stock).toBe('1');
    });

    it('takes nothing for a line kept as it was', async () => {
      const stockMaterial = await inReams();
      const kept = await inReams();
      const receipt = await receipts.received([receipts.line(stockMaterial, ream, '10'), receipts.line(kept, ream, '2')]);
      await handedOver(kept, '1');
      const correction = receipts.correctionAsRead(await receipts.receiptOf(receipt.id));
      correction.lines[0].quantity = '9';

      const res = await receipts.correct(receipt.id, correction);

      expect(res.statusCode, res.body).toBe(200);
      expect((await materials.materialOf(kept)).current_stock).toBe('1');
    });

    it('accepts a Received Date changed alone, which takes nothing', async () => {
      const { stockMaterial, receipt, correction } = await receivedAndIssued('10');
      correction.received_date = '2026-11-02';

      const res = await receipts.correct(receipt.id, correction);

      expect(res.statusCode, res.body).toBe(200);
      expect((await materials.materialOf(stockMaterial)).current_stock).toBe('0');
    });

    it('keeps no retry token for a refusal: the same token makes the correction once stock covers it (R2)', async () => {
      const { stockMaterial, receipt, correction } = await receivedAndIssued();
      correction.lines[0].quantity = '3';
      const token = crypto.randomUUID();
      expect((await receipts.correct(receipt.id, correction, token)).json()).toEqual(
        insufficient([{ id: stockMaterial, name: await nameOf(stockMaterial), currentStock: '6', taken: '7', shortfall: '1' }])
      );
      await receipts.received([receipts.line(stockMaterial, ream, '1')]);

      const res = await receipts.correct(receipt.id, correction, token);

      expect(res.json()).toEqual({ material_receipt_id: receipt.id, version: 3 });
      expect((await materials.materialOf(stockMaterial)).current_stock).toBe('0');
    });

    // No write through the API can now leave Current Stock below nothing, so this test puts it into the database
    // directly, as a Material Receipt voided before this rule would have (review decision 7499896466 RD1), and says so.
    it('accepts a correction that gives to, or leaves as it was, a Stock Material already below nothing (RD1)', async () => {
      const { stockMaterial: below } = await receivedAndIssued('6');
      await api.pool.query(
        `INSERT INTO stock_movements (stock_material_id, kind, material_receipt_line_id, reverses_stock_movement_id, effective_date,
                                      original_quantity, original_unit_id, base_unit_id, conversion_factor, base_quantity, recorded_by)
         SELECT stock_material_id, 'REVERSAL', material_receipt_line_id, id, effective_date,
                original_quantity, original_unit_id, base_unit_id, conversion_factor, -base_quantity, recorded_by
         FROM stock_movements WHERE stock_material_id = $1 AND material_receipt_line_id IS NOT NULL`,
        [below]
      );
      expect((await materials.materialOf(below)).current_stock).toBe('-6');
      const other = await inReams();
      const receipt = await receipts.received([receipts.line(other, ream, '2')]);
      const correction = receipts.correctionAsRead(await receipts.receiptOf(receipt.id));
      correction.lines[0].stock_material_id = below;

      const moved = await receipts.correct(receipt.id, correction);

      expect(moved.statusCode, moved.body).toBe(200);
      expect((await materials.materialOf(below)).current_stock).toBe('-4');
      const dated = receipts.correctionAsRead(await receipts.receiptOf(receipt.id));
      dated.received_date = '2026-11-02';

      const res = await receipts.correct(receipt.id, dated);

      expect(res.statusCode, res.body).toBe(200);
      expect((await materials.materialOf(below)).current_stock).toBe('-4');
    });

    it('lists two Stock Materials short at once', async () => {
      const second = await materials.created({ name: `ข ${crypto.randomUUID().slice(0, 8)}`, base_unit: { unit_id: ream, whole_number_only: false } });
      const first = await materials.created({ name: `ก ${crypto.randomUUID().slice(0, 8)}`, base_unit: { unit_id: ream, whole_number_only: false } });
      const receipt = await receipts.received([receipts.line(second, ream, '10'), receipts.line(first, ream, '8')]);
      await handedOver(second, '3');
      await handedOver(first, '2');
      const correction = receipts.correctionAsRead(await receipts.receiptOf(receipt.id));
      correction.lines[0].quantity = '2';
      correction.lines[1].quantity = '1';

      const res = await receipts.correct(receipt.id, correction);

      expect(res.json()).toEqual(
        insufficient([
          { id: first, name: await nameOf(first), currentStock: '6', taken: '7', shortfall: '1' },
          { id: second, name: await nameOf(second), currentStock: '7', taken: '8', shortfall: '1' },
        ])
      );
    });

    it('answers NOT_CORRECTABLE first when the correction also breaks its own rule (SQ1)', async () => {
      const { receipt, correction } = await receivedAndIssued();
      correction.lines[0].quantity = '3';
      correction.received_date = '2099-01-01';

      const res = await receipts.correct(receipt.id, correction);

      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({
        code: 'NOT_CORRECTABLE',
        message: `The Material Receipt cannot be corrected: received_date must not be after today (${today()}, Asia/Bangkok)`,
      });
    });

    it('is unchanged for a Stock Material with no Material Issue', async () => {
      const stockMaterial = await inReams();
      const receipt = await receipts.received([receipts.line(stockMaterial, ream, '10')]);
      const correction = receipts.correctionAsRead(await receipts.receiptOf(receipt.id));
      correction.lines[0].quantity = '0.5';

      const res = await receipts.correct(receipt.id, correction);

      expect(res.json()).toEqual({ material_receipt_id: receipt.id, version: 3 });
      expect((await materials.materialOf(stockMaterial)).current_stock).toBe('0.5');
    });
  });

  // R6 (Q14): an Opening Balance of a Stock Material with a Material Issue in effect goes to this rule.
  describe('voiding an Opening Balance', () => {
    it('is refused with the figures, and writes nothing', async () => {
      const stockMaterial = await inReams();
      const openingBalance = await openingBalances.confirmed([openingBalances.line(stockMaterial, ream, '10')]);
      await handedOver(stockMaterial, '4');
      const before = await openingBalances.openingBalanceOf(openingBalance.id);

      const res = await openingBalances.voidOpeningBalance(openingBalance.id, before.version);

      expect(res.json()).toEqual(insufficient([{ id: stockMaterial, name: await nameOf(stockMaterial), currentStock: '6', taken: '10', shortfall: '4' }]));
      expect(await openingBalances.openingBalanceOf(openingBalance.id)).toEqual(before);
      expect((await materials.materialOf(stockMaterial)).current_stock).toBe('6');
    });

    it('is accepted when a later Material Receipt still covers what was handed over, to exactly nothing', async () => {
      const stockMaterial = await inReams();
      const openingBalance = await openingBalances.confirmed([openingBalances.line(stockMaterial, ream, '4')]);
      await receipts.received([receipts.line(stockMaterial, ream, '6')]);
      await handedOver(stockMaterial, '6');

      const res = await openingBalances.voidOpeningBalance(openingBalance.id, (await openingBalances.openingBalanceOf(openingBalance.id)).version);

      expect(res.statusCode, res.body).toBe(200);
      expect((await materials.materialOf(stockMaterial)).current_stock).toBe('0');
    });

    it('is accepted when it leaves stock above nothing', async () => {
      const stockMaterial = await inReams();
      const openingBalance = await openingBalances.confirmed([openingBalances.line(stockMaterial, ream, '4')]);
      await receipts.received([receipts.line(stockMaterial, ream, '6')]);
      await handedOver(stockMaterial, '5');

      const res = await openingBalances.voidOpeningBalance(openingBalance.id, (await openingBalances.openingBalanceOf(openingBalance.id)).version);

      expect(res.statusCode, res.body).toBe(200);
      expect((await materials.materialOf(stockMaterial)).current_stock).toBe('1');
    });

    it('lists two Stock Materials short at once', async () => {
      const second = await materials.created({ name: `ข ${crypto.randomUUID().slice(0, 8)}`, base_unit: { unit_id: ream, whole_number_only: false } });
      const first = await materials.created({ name: `ก ${crypto.randomUUID().slice(0, 8)}`, base_unit: { unit_id: ream, whole_number_only: false } });
      const openingBalance = await openingBalances.confirmed([openingBalances.line(second, ream, '10'), openingBalances.line(first, ream, '8')]);
      await handedOver(second, '3');
      await handedOver(first, '1');

      const res = await openingBalances.voidOpeningBalance(openingBalance.id, (await openingBalances.openingBalanceOf(openingBalance.id)).version);

      expect(res.json()).toEqual(
        insufficient([
          { id: first, name: await nameOf(first), currentStock: '7', taken: '8', shortfall: '1' },
          { id: second, name: await nameOf(second), currentStock: '7', taken: '10', shortfall: '3' },
        ])
      );
    });

    it('is unchanged for a Stock Material with no Material Issue', async () => {
      const stockMaterial = await inReams();
      const openingBalance = await openingBalances.confirmed([openingBalances.line(stockMaterial, ream, '10')]);

      const res = await openingBalances.voidOpeningBalance(openingBalance.id, (await openingBalances.openingBalanceOf(openingBalance.id)).version);

      expect(res.json()).toEqual({ opening_balance_id: openingBalance.id, version: 3 });
      expect((await materials.materialOf(stockMaterial)).current_stock).toBe('0');
    });
  });

  describe('an Opening Balance correction, on its net effect per Stock Material (SQ2)', () => {
    // An Opening Balance of 10 รีม of a Stock Material and 1 รีม of another, `issuedQuantity` of the first handed over
    // after a later Material Receipt of `received` รีม when given: both Stock Materials, the Opening Balance and its
    // correction as read.
    const openedAndIssued = async (issuedQuantity: string, received: string | null = null) => {
      const stockMaterial = await inReams();
      const other = await inReams();
      const openingBalance = await openingBalances.confirmed([openingBalances.line(stockMaterial, ream, '10'), openingBalances.line(other, ream, '1')]);
      if (received !== null) {
        await receipts.received([receipts.line(stockMaterial, ream, received)]);
      }
      await handedOver(stockMaterial, issuedQuantity);
      return { stockMaterial, openingBalance, correction: openingBalances.correctionAsRead(await openingBalances.openingBalanceOf(openingBalance.id)) };
    };
    // The correction `correction` voiding its first line.
    const voidingFirst = (correction: any) => ({ ...correction, voided_line_ids: [correction.lines[0].line_id], lines: correction.lines.slice(1) });

    it('refuses voiding a line of a Stock Material with a Material Issue in effect (Q14), and writes nothing', async () => {
      const { stockMaterial, openingBalance, correction } = await openedAndIssued('4');
      const before = await openingBalances.openingBalanceOf(openingBalance.id);

      const res = await openingBalances.correct(openingBalance.id, voidingFirst(correction));

      expect(res.json()).toEqual(insufficient([{ id: stockMaterial, name: await nameOf(stockMaterial), currentStock: '6', taken: '10', shortfall: '4' }]));
      expect(await openingBalances.openingBalanceOf(openingBalance.id)).toEqual(before);
    });

    it('accepts voiding a line when a later Material Receipt covers it to exactly nothing', async () => {
      const { stockMaterial, openingBalance, correction } = await openedAndIssued('5', '5');

      const res = await openingBalances.correct(openingBalance.id, voidingFirst(correction));

      expect(res.statusCode, res.body).toBe(200);
      expect((await materials.materialOf(stockMaterial)).current_stock).toBe('0');
    });

    it('accepts voiding a line when it leaves stock above nothing', async () => {
      const { stockMaterial, openingBalance, correction } = await openedAndIssued('4', '5');

      const res = await openingBalances.correct(openingBalance.id, voidingFirst(correction));

      expect(res.statusCode, res.body).toBe(200);
      expect((await materials.materialOf(stockMaterial)).current_stock).toBe('1');
    });

    // F012-T8 (#312): a lowered line no longer reaches this rule. The Material Issue holds the line where it is, and
    // NOT_CORRECTABLE comes first (SQ1, SQ2; #312 start decision 7503732674 R3, R6).
    it('answers a line lowered below what was handed over with NOT_CORRECTABLE, naming the Material Issue (SQ2, #312)', async () => {
      const { stockMaterial, openingBalance, correction } = await openedAndIssued('4');
      correction.lines[0].quantity = '3.5';

      const res = await openingBalances.correct(openingBalance.id, correction);

      expect(res.statusCode).toBe(409);
      const named = `lines[0].stock_material_id names ${await nameOf(stockMaterial)}, a Stock Material with a Stock Movement in effect, from Material Issue `.replace(/[[\]().]/g, '\\$&');
      expect(res.json()).toMatchObject({
        code: 'NOT_CORRECTABLE',
        message: expect.stringMatching(new RegExp(`^The Opening Balance cannot be corrected: ${named}\\d+$`)),
        problems: [{ field: 'lines[0].stock_material_id', message: expect.stringMatching(new RegExp(`^${named}\\d+$`)) }],
      });
    });

    it('answers NOT_CORRECTABLE first when the correction also breaks its own rule (SQ1)', async () => {
      const { openingBalance, correction } = await openedAndIssued('4');
      const res = await openingBalances.correct(openingBalance.id, { ...voidingFirst(correction), source: null });

      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'NOT_CORRECTABLE', message: 'The Opening Balance cannot be corrected: source is required' });
    });

    it('is unchanged for a Stock Material with no Material Issue', async () => {
      const stockMaterial = await inReams();
      const other = await inReams();
      const openingBalance = await openingBalances.confirmed([openingBalances.line(stockMaterial, ream, '10'), openingBalances.line(other, ream, '1')]);

      const res = await openingBalances.correct(openingBalance.id, voidingFirst(openingBalances.correctionAsRead(await openingBalances.openingBalanceOf(openingBalance.id))));

      expect(res.json()).toEqual({ opening_balance_id: openingBalance.id, version: 3 });
      expect((await materials.materialOf(stockMaterial)).current_stock).toBe('0');
    });
  });
});
