import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialReceiptHelpers } from './support/material-receipt-helpers.ts';
import { openingBalanceHelpers } from './support/opening-balance-helpers.ts';
import { stockAdjustmentHelpers, type AdjustmentLine } from './support/stock-adjustment-helpers.ts';

const DAY = 86_400_000;

// F013-T9 (#342): the Negative Running Balance warning (#332 Q10, Q18, P6, P7; ADR 0006) on the writes that take stock
// out or take back what added it, through the composed application with real PostgreSQL (Seam A; start decision
// 7975462297, SQ1, SQ2, R2–R5, R7). A write that makes a date below nothing that was not before is refused with
// NEGATIVE_RUNNING_BALANCE and each Stock Material with that first date, and writes nothing; the same request with the
// acknowledgement is saved.
describe('Negative Running Balance, warning (Seam A - F013-T9)', () => {
  let api: ApiHarness;
  let officer: Actor;
  let readonly: Actor;
  let ream: string;
  // The application's today runs ten days after the real one, so dates fit before it.
  const clock = () => new Date(Date.now() + 10 * DAY);
  const today = () => bangkokDate(clock());
  const daysAgo = (days: number) => new Date(Date.parse(`${today()}T00:00:00Z`) - days * DAY).toISOString().slice(0, 10);
  // What a request carries to be saved although it makes a date below nothing (R3).
  const ACKNOWLEDGED = { acknowledge_negative_running_balance: true };

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const receipts = materialReceiptHelpers(() => ({ api, officer, reader: readonly }));
  const openingBalances = openingBalanceHelpers(() => ({ api, officer, reader: readonly }));
  const { adjust, adjusted, voidAdjustment } = stockAdjustmentHelpers(() => ({ api, officer, adjustmentDate: today() }));

  // A Stock Material counted in รีม: its id and name.
  const stockMaterial = async (name = `กระดาษ ${crypto.randomUUID().slice(0, 8)}`) => ({
    id: await materials.created({ name, base_unit: { unit_id: ream, whole_number_only: false } }),
    name,
  });

  // `quantity` รีม of the Stock Material `id` received `days` days ago.
  const received = (id: string, quantity: string, days: number) => receipts.received([receipts.line(id, ream, quantity)], { received_date: daysAgo(days) });

  // The Stock Material's page and its Stock Movements, as a holder of material:view reads them: what a refused write
  // must leave as it was.
  const stockOf = async (id: string) => ({
    material: await materials.materialOf(id),
    movements: (await api.get(readonly, `/stock-materials/${id}/stock-movements?limit=100`)).json().items,
  });

  // The refusal of R2: each Stock Material with the first date the write would make below nothing.
  const warned = (balances: { id: string; name: string; date: string }[]) => ({
    statusCode: 409,
    code: 'NEGATIVE_RUNNING_BALANCE',
    error: 'NEGATIVE_RUNNING_BALANCE',
    message: `The write would make the Running Balance go below nothing at an earlier date: ${balances.map(({ name, date }) => `${name} from ${date}`).join('; ')}`,
    negative_running_balances: balances.map(({ id, name, date }) => ({ stock_material_id: id, name, first_date: date })),
  });

  type Answer = { statusCode: number; body: string; json: () => any };

  // The four requests of one write under one retry token (R2, R3, R5): refused without the acknowledgement for
  // `balances`, with `stockMaterial` left as it was; saved with it, answering `status`; the saved answer again to a
  // replay; and the token refused without the acknowledgement. `send` sends the write with `extra` in its body.
  const warnedThenSaved = async (
    send: (extra: Record<string, unknown>, token: string) => Promise<Answer>,
    { stockMaterial: id, balances, status }: { stockMaterial: string; balances: { id: string; name: string; date: string }[]; status: number }
  ) => {
    const token = crypto.randomUUID();
    const before = await stockOf(id);

    const refused = await send({}, token);
    expect(refused.json()).toEqual(warned(balances));
    expect(await stockOf(id)).toEqual(before);

    const saved = await send(ACKNOWLEDGED, token);
    expect(saved.statusCode, saved.body).toBe(status);
    const replay = await send(ACKNOWLEDGED, token);
    expect([replay.statusCode, replay.json()]).toEqual([status, saved.json()]);
    expect((await send({}, token)).json()).toMatchObject({
      statusCode: 409,
      code: 'RETRY_TOKEN_PAYLOAD_MISMATCH',
      message: 'Retry token reused with different payload is rejected without writes',
    });
    return saved.json();
  };

  beforeAll(async () => {
    api = await startApiHarness({ clock });
    officer = await api.actor('officer_negative_balance', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_negative_balance', 'READ_ONLY');
    ream = await materials.unitNamed('รีม');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  describe('a Stock Adjustment', () => {
    it('is refused for a ลด that makes an earlier date below nothing, writes nothing and uses up no Adjustment Number, and is saved once the same request carries the acknowledgement', async () => {
      const { id, name } = await stockMaterial();
      await received(id, '10', 1);
      const { adjustment_number: last } = await adjusted([[id, 'INCREASE', '1', ream]]);
      const before = await stockOf(id);
      const token = crypto.randomUUID();

      const res = await adjust([[id, 'DECREASE', '6', ream]], { date: daysAgo(3), token });

      expect(res.json()).toEqual(warned([{ id, name, date: daysAgo(3) }]));
      expect(await stockOf(id)).toEqual(before);

      const saved = await adjust([[id, 'DECREASE', '6', ream]], { date: daysAgo(3), token, extra: ACKNOWLEDGED });

      expect(saved.statusCode, saved.body).toBe(201);
      expect(saved.json().adjustment_number).toBe(String(Number(last) + 1));
      expect((await stockOf(id)).material).toMatchObject({ current_stock: '5', negative_running_balance_date: daysAgo(3) });
    });

    it('answers the saved Stock Adjustment to a replay of the acknowledged request, and refuses its token without the acknowledgement (R5)', async () => {
      const { id } = await stockMaterial();
      await received(id, '10', 1);
      const token = crypto.randomUUID();
      const lines: AdjustmentLine[] = [[id, 'DECREASE', '6', ream]];
      expect((await adjust(lines, { date: daysAgo(3), token })).statusCode).toBe(409);
      const saved = await adjust(lines, { date: daysAgo(3), token, extra: ACKNOWLEDGED });
      expect(saved.statusCode, saved.body).toBe(201);

      const replay = await adjust(lines, { date: daysAgo(3), token, extra: ACKNOWLEDGED });
      const unacknowledged = await adjust(lines, { date: daysAgo(3), token });

      expect([replay.statusCode, replay.json()]).toEqual([201, saved.json()]);
      expect(unacknowledged.json()).toMatchObject({
        statusCode: 409,
        code: 'RETRY_TOKEN_PAYLOAD_MISMATCH',
        message: 'Retry token reused with different payload is rejected without writes',
      });
      expect((await stockOf(id)).movements).toHaveLength(2);
    });

    it('is saved without the acknowledgement when every date stays at or above nothing, exactly nothing included, and for a เพิ่ม', async () => {
      const { id } = await stockMaterial();
      await received(id, '10', 3);
      await received(id, '10', 1);

      const lowered = await adjust([[id, 'DECREASE', '10', ream]], { date: daysAgo(2) });
      const raised = await adjust([[id, 'INCREASE', '3', ream]], { date: daysAgo(5) });

      expect([lowered.statusCode, raised.statusCode]).toEqual([201, 201]);
      expect((await stockOf(id)).material).toMatchObject({ current_stock: '13', negative_running_balance_date: null });
    });

    it('is saved without the acknowledgement on a date already below nothing, one with a Stock Movement and one that the balance is carried into', async () => {
      const { id } = await stockMaterial();
      await received(id, '10', 1);
      await adjusted([[id, 'DECREASE', '2', ream]], { date: daysAgo(5), extra: ACKNOWLEDGED });

      const sameDate = await adjust([[id, 'DECREASE', '1', ream]], { date: daysAgo(5) });
      const carried = await adjust([[id, 'DECREASE', '1', ream]], { date: daysAgo(3) });

      expect([sameDate.statusCode, carried.statusCode]).toEqual([201, 201]);
      expect((await stockOf(id)).material).toMatchObject({ current_stock: '6', negative_running_balance_date: daysAgo(5) });
    });

    it('names the first date it makes below nothing, later than a date already so', async () => {
      const { id, name } = await stockMaterial();
      await received(id, '5', 3);
      await received(id, '10', 1);
      await adjusted([[id, 'DECREASE', '2', ream]], { date: daysAgo(5), extra: ACKNOWLEDGED });

      // Four days ago the balance carried is already below nothing; three days ago it was 3 and would be -1.
      const res = await adjust([[id, 'DECREASE', '4', ream]], { date: daysAgo(4) });

      expect(res.json()).toEqual(warned([{ id, name, date: daysAgo(3) }]));
    });

    it('lists each Stock Material it would put below nothing once, by name, and leaves out one it would not', async () => {
      const tag = crypto.randomUUID().slice(0, 6);
      const second = await stockMaterial(`ข ${tag}`);
      const first = await stockMaterial(`ก ${tag}`);
      const spared = await stockMaterial(`ค ${tag}`);
      for (const { id } of [second, first]) {
        await received(id, '10', 1);
      }
      await received(spared.id, '10', 6);

      const res = await adjust(
        [
          [second.id, 'DECREASE', '1', ream],
          [spared.id, 'DECREASE', '1', ream],
          [first.id, 'DECREASE', '1', ream],
        ],
        { date: daysAgo(4) }
      );

      expect(res.json()).toEqual(
        warned([
          { id: first.id, name: first.name, date: daysAgo(4) },
          { id: second.id, name: second.name, date: daysAgo(4) },
        ])
      );
    });

    it('is refused with INSUFFICIENT_STOCK, with the acknowledgement or without, when it would also leave today\'s Current Stock below nothing (R4)', async () => {
      const { id, name } = await stockMaterial();
      await received(id, '10', 1);

      const plain = await adjust([[id, 'DECREASE', '11', ream]], { date: daysAgo(3) });
      const acknowledged = await adjust([[id, 'DECREASE', '11', ream]], { date: daysAgo(3), extra: ACKNOWLEDGED });

      const short = { code: 'INSUFFICIENT_STOCK', message: `The write would leave Current Stock below nothing: ${name} short by 1 รีม` };
      expect(plain.json()).toMatchObject(short);
      expect(acknowledged.json()).toMatchObject(short);
      expect((await stockOf(id)).material.current_stock).toBe('10');
    });

    it('is refused for its own rules first: a blank reason on a ลด that would also be warned about answers NOT_ADJUSTABLE (R4)', async () => {
      const { id } = await stockMaterial();
      await received(id, '10', 1);

      const res = await adjust([[id, 'DECREASE', '6', ream]], { date: daysAgo(3), reason: ' ' });

      expect(res.json()).toMatchObject({ code: 'NOT_ADJUSTABLE', message: 'The Stock Adjustment cannot be saved: reason is required' });
    });

    it('takes the acknowledgement as true alone: false is as left out, a ลด that needs none is saved with it, and another value is a 400 (R3)', async () => {
      const { id, name } = await stockMaterial();
      await received(id, '10', 1);

      const denied = await adjust([[id, 'DECREASE', '6', ream]], { date: daysAgo(3), extra: { acknowledge_negative_running_balance: false } });
      const malformed = await adjust([[id, 'DECREASE', '6', ream]], { date: daysAgo(3), extra: { acknowledge_negative_running_balance: 'true' } });
      const needless = await adjust([[id, 'DECREASE', '6', ream]], { extra: ACKNOWLEDGED });

      expect(denied.json()).toEqual(warned([{ id, name, date: daysAgo(3) }]));
      expect([malformed.statusCode, needless.statusCode]).toEqual([400, 201]);
    });
  });

  describe('a void of a Stock Adjustment', () => {
    it('is refused when taking back a เพิ่ม makes a later date below nothing, and saved with the acknowledgement', async () => {
      const { id, name } = await stockMaterial();
      const { stock_adjustment_id: raised } = await adjusted([[id, 'INCREASE', '5', ream]], { date: daysAgo(5) });
      await adjusted([[id, 'DECREASE', '4', ream]], { date: daysAgo(3) });
      await received(id, '10', 1);

      await warnedThenSaved((extra, token) => voidAdjustment(raised, { version: 1, token, extra }), {
        stockMaterial: id,
        balances: [{ id, name, date: daysAgo(3) }],
        status: 200,
      });

      expect((await stockOf(id)).material).toMatchObject({ current_stock: '6', negative_running_balance_date: daysAgo(3) });
    });

    it('is saved without the acknowledgement when it takes back a ลด', async () => {
      const { id } = await stockMaterial();
      await received(id, '10', 1);
      const { stock_adjustment_id: lowered } = await adjusted([[id, 'DECREASE', '6', ream]], { date: daysAgo(3), extra: ACKNOWLEDGED });

      const res = await voidAdjustment(lowered);

      expect(res.statusCode, res.body).toBe(200);
      expect((await stockOf(id)).material).toMatchObject({ current_stock: '10', negative_running_balance_date: null });
    });
  });

  // A Stock Material that received 10 รีม five days ago in the Material Receipt `receipt`, had 4 taken three days ago
  // and received 10 more yesterday: that first Material Receipt alone holds three days ago above nothing.
  const heldUpByReceipt = async (name?: string) => {
    const material = await stockMaterial(name);
    const { id: receipt } = await received(material.id, '10', 5);
    await adjusted([[material.id, 'DECREASE', '4', ream]], { date: daysAgo(3) });
    await received(material.id, '10', 1);
    return { ...material, receipt };
  };

  describe('a Receipt Correction', () => {
    it('is refused when a lower quantity makes a later date below nothing, and saved with the acknowledgement', async () => {
      const { id, name, receipt } = await heldUpByReceipt();
      const asRead = receipts.correctionAsRead(await receipts.receiptOf(receipt));
      const payload = { ...asRead, lines: [{ ...asRead.lines[0], quantity: '2' }] };

      await warnedThenSaved((extra, token) => receipts.correct(receipt, { ...payload, ...extra }, token), {
        stockMaterial: id,
        balances: [{ id, name, date: daysAgo(3) }],
        status: 200,
      });

      expect((await stockOf(id)).material).toMatchObject({ current_stock: '8', negative_running_balance_date: daysAgo(3) });
    });

    it('is refused when a later Received Date leaves a date between below nothing', async () => {
      const { id, name, receipt } = await heldUpByReceipt();
      const asRead = receipts.correctionAsRead(await receipts.receiptOf(receipt));

      const res = await receipts.correct(receipt, { ...asRead, received_date: daysAgo(2) });

      expect(res.json()).toEqual(warned([{ id, name, date: daysAgo(3) }]));
    });

    it('is refused for the Stock Material of a line it voids and of a line that names another, and names no Stock Material it gives to', async () => {
      const tag = crypto.randomUUID().slice(0, 6);
      const [renamed, voided, given] = [await stockMaterial(`ก ${tag}`), await stockMaterial(`ข ${tag}`), await stockMaterial(`ค ${tag}`)];
      const { id: receipt } = await receipts.received([receipts.line(voided.id, ream, '10'), receipts.line(renamed.id, ream, '10')], { received_date: daysAgo(5) });
      for (const { id } of [renamed, voided]) {
        await adjusted([[id, 'DECREASE', '4', ream]], { date: daysAgo(3) });
        await received(id, '10', 1);
      }
      const asRead = receipts.correctionAsRead(await receipts.receiptOf(receipt));
      const [voidedLine, renamedLine] = asRead.lines;

      const res = await receipts.correct(receipt, { ...asRead, lines: [{ ...renamedLine, stock_material_id: given.id }], voided_line_ids: [voidedLine.line_id] });

      expect(res.json()).toEqual(
        warned([
          { id: renamed.id, name: renamed.name, date: daysAgo(3) },
          { id: voided.id, name: voided.name, date: daysAgo(3) },
        ])
      );
    });

    it('is saved without the acknowledgement when it raises a quantity and adds a line', async () => {
      const { id, receipt } = await heldUpByReceipt();
      const added = await stockMaterial();
      const asRead = receipts.correctionAsRead(await receipts.receiptOf(receipt));

      const res = await receipts.correct(receipt, { ...asRead, lines: [{ ...asRead.lines[0], quantity: '12' }, receipts.line(added.id, ream, '1')] });

      expect(res.statusCode, res.body).toBe(200);
      expect((await stockOf(id)).material).toMatchObject({ current_stock: '18', negative_running_balance_date: null });
      expect((await stockOf(added.id)).material).toMatchObject({ current_stock: '1', negative_running_balance_date: null });
    });
  });

  describe('a void of a Material Receipt', () => {
    // The void of the Material Receipt `id`, as read at version 2, with `extra` in its body.
    const voidReceipt = (id: string, extra: Record<string, unknown>, token: string = crypto.randomUUID()) =>
      api.post(officer, `/material-receipts/${id}/void`, { expected_version: 2, reason: 'ไม่ได้รับจริง', ...extra }, { 'x-retry-token': token });

    it('is refused when a later date would go below nothing without it, and saved with the acknowledgement', async () => {
      const { id, name, receipt } = await heldUpByReceipt();

      await warnedThenSaved((extra, token) => voidReceipt(receipt, extra, token), { stockMaterial: id, balances: [{ id, name, date: daysAgo(3) }], status: 200 });

      expect((await stockOf(id)).material).toMatchObject({ current_stock: '6', negative_running_balance_date: daysAgo(3) });
    });

    it('is saved without the acknowledgement when every date stays at or above nothing', async () => {
      const { id } = await stockMaterial();
      await received(id, '4', 6);
      const { id: receipt } = await received(id, '10', 5);
      await adjusted([[id, 'DECREASE', '4', ream]], { date: daysAgo(3) });

      const res = await voidReceipt(receipt, {});

      expect(res.statusCode, res.body).toBe(200);
      expect((await stockOf(id)).material).toMatchObject({ current_stock: '0', negative_running_balance_date: null });
    });
  });

  // A Stock Material that started with 10 รีม five days ago in the Opening Balance `openingBalance`, which also holds 1
  // รีม of `other`, had 4 taken three days ago and received 10 more yesterday: the Opening Balance alone holds three
  // days ago above nothing.
  const heldUpByOpeningBalance = async () => {
    const [material, other] = [await stockMaterial(), await stockMaterial()];
    const { id: openingBalance } = await openingBalances.confirmed([openingBalances.line(material.id, ream, '10'), openingBalances.line(other.id, ream, '1')], {
      as_of_date: daysAgo(5),
    });
    await adjusted([[material.id, 'DECREASE', '4', ream]], { date: daysAgo(3) });
    await received(material.id, '10', 1);
    return { ...material, other: other.id, openingBalance };
  };

  describe('an Opening Balance correction', () => {
    it('is refused when voiding a line makes a later date below nothing, and saved with the acknowledgement', async () => {
      const { id, name, openingBalance } = await heldUpByOpeningBalance();
      const asRead = openingBalances.correctionAsRead(await openingBalances.openingBalanceOf(openingBalance));
      const payload = { ...asRead, voided_line_ids: [asRead.lines[0].line_id], lines: asRead.lines.slice(1) };

      await warnedThenSaved((extra, token) => openingBalances.correct(openingBalance, { ...payload, ...extra }, token), {
        stockMaterial: id,
        balances: [{ id, name, date: daysAgo(3) }],
        status: 200,
      });

      expect((await stockOf(id)).material).toMatchObject({ current_stock: '6', negative_running_balance_date: daysAgo(3) });
    });

    it('is saved without the acknowledgement when the line it voids holds no date above nothing', async () => {
      const { id, other, openingBalance } = await heldUpByOpeningBalance();
      const asRead = openingBalances.correctionAsRead(await openingBalances.openingBalanceOf(openingBalance));

      const res = await openingBalances.correct(openingBalance, { ...asRead, voided_line_ids: [asRead.lines[1].line_id], lines: asRead.lines.slice(0, 1) });

      expect(res.statusCode, res.body).toBe(200);
      expect((await stockOf(other)).material).toMatchObject({ current_stock: '0', negative_running_balance_date: null });
      expect((await stockOf(id)).material).toMatchObject({ current_stock: '16', negative_running_balance_date: null });
    });
  });

  describe('a void of an Opening Balance', () => {
    // The void of the Opening Balance `id`, as read at version 2, with `extra` in its body.
    const voidOpeningBalance = (id: string, extra: Record<string, unknown>, token: string = crypto.randomUUID()) =>
      api.post(officer, `/opening-balances/${id}/void`, { expected_version: 2, reason: 'บันทึกผิดทั้งใบ', ...extra }, { 'x-retry-token': token });

    it('is refused when a later date would go below nothing without it, naming that Stock Material alone, and saved with the acknowledgement', async () => {
      const { id, name, other, openingBalance } = await heldUpByOpeningBalance();

      await warnedThenSaved((extra, token) => voidOpeningBalance(openingBalance, extra, token), { stockMaterial: id, balances: [{ id, name, date: daysAgo(3) }], status: 200 });

      expect((await stockOf(id)).material).toMatchObject({ current_stock: '6', negative_running_balance_date: daysAgo(3) });
      expect((await stockOf(other)).material).toMatchObject({ current_stock: '0', negative_running_balance_date: null });
    });

    it('is saved without the acknowledgement when every date stays at or above nothing', async () => {
      const { id } = await stockMaterial();
      const { id: openingBalance } = await openingBalances.confirmed([openingBalances.line(id, ream, '10')], { as_of_date: daysAgo(5) });
      await received(id, '10', 1);

      const res = await voidOpeningBalance(openingBalance, {});

      expect(res.statusCode, res.body).toBe(200);
      expect((await stockOf(id)).material).toMatchObject({ current_stock: '10', negative_running_balance_date: null });
    });
  });
});
