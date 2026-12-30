import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialIssueHelpers } from './support/material-issue-helpers.ts';
import { materialReceiptHelpers } from './support/material-receipt-helpers.ts';
import { materialRequestHelpers } from './support/material-request-helpers.ts';
import { materialReturnHelpers } from './support/material-return-helpers.ts';
import { openingBalanceHelpers } from './support/opening-balance-helpers.ts';
import { replacementHelpers, type ReplacementLine } from './support/replacement-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';
import { stockAdjustmentHelpers, type AdjustmentLine } from './support/stock-adjustment-helpers.ts';

const DAY = 86_400_000;

// F013-T9 (#342): the Negative Running Balance warning (#332 Q10, Q18, P6, P7; ADR 0006) on the writes that take stock
// out or take back what added it, through the composed application with real PostgreSQL (Seam A; start decision
// 7975462297, SQ1, SQ2, R2–R5, R7). A write that makes a date below nothing that was not before is refused with
// NEGATIVE_RUNNING_BALANCE and each Stock Material with that first date, and writes nothing; the same request with the
// acknowledgement is saved.
describe('Negative Running Balance, warning (Seam A - F013-T9)', () => {
  let api: ApiHarness;
  let requester: Actor;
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
  const { item, created, requestOf, allow } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
  const { requestableIn, add } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));
  const { issue, issued, materialIssueOf, voidIssue, correctIssue } = materialIssueHelpers(() => ({ api, officer, issueDate: today() }));
  const { giveBack, givenBack, takeBack, takenBack, returnContextOf, voidReturn } = materialReturnHelpers(() => ({ api, officer, returnDate: today() }));
  const { replace, replaced, voidReplacement } = replacementHelpers(() => ({ api, officer, replacementDate: today() }));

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
    requester = await api.actor('requester_negative_balance', 'REQUESTER');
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

    it('names the earliest of the dates it makes below nothing', async () => {
      const { id, name } = await stockMaterial();
      await received(id, '5', 6);
      await adjusted([[id, 'DECREASE', '3', ream]], { date: daysAgo(4) });
      await adjusted([[id, 'DECREASE', '1', ream]], { date: daysAgo(2) });
      await received(id, '10', 1);

      // Five days ago it leaves 2; four days ago would end at -1 and two days ago at -2.
      const res = await adjust([[id, 'DECREASE', '3', ream]], { date: daysAgo(5) });

      expect(res.json()).toEqual(warned([{ id, name, date: daysAgo(4) }]));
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
      expect(malformed.json()).toMatchObject({ statusCode: 400, code: 'VALIDATION_FAILED', message: expect.stringContaining('Invalid request payload: acknowledge_negative_running_balance: ') });
      expect(needless.statusCode, needless.body).toBe(201);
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

    it('is saved without the acknowledgement when a line it adds gives the Stock Material what a lowered line takes from it', async () => {
      const pack = await materials.unitNamed('ห่อ');
      const id = await materials.created({ base_unit: { unit_id: ream, whole_number_only: false }, alternate_units: [{ unit_id: pack, conversion_factor: '2', whole_number_only: false }] });
      const { id: receipt } = await received(id, '10', 5);
      await adjusted([[id, 'DECREASE', '4', ream]], { date: daysAgo(3) });
      await received(id, '10', 1);
      const asRead = receipts.correctionAsRead(await receipts.receiptOf(receipt));

      // 2 รีม alone would leave three days ago at -2; the 2 ห่อ it adds are 4 รีม more.
      const res = await receipts.correct(receipt, { ...asRead, lines: [{ ...asRead.lines[0], quantity: '2' }, receipts.line(id, pack, '2')] });

      expect(res.statusCode, res.body).toBe(200);
      expect((await stockOf(id)).material).toMatchObject({ current_stock: '12', negative_running_balance_date: null });
    });

    it('names a Stock Material once when two of its lines together make a date below nothing', async () => {
      const pack = await materials.unitNamed('กล่อง');
      const id = await materials.created({ base_unit: { unit_id: ream, whole_number_only: false }, alternate_units: [{ unit_id: pack, conversion_factor: '2', whole_number_only: false }] });
      const { name } = (await stockOf(id)).material;
      const { id: receipt } = await receipts.received([receipts.line(id, ream, '6'), receipts.line(id, pack, '2')], { received_date: daysAgo(5) });
      await adjusted([[id, 'DECREASE', '7', ream]], { date: daysAgo(3) });
      await received(id, '10', 1);
      const asRead = receipts.correctionAsRead(await receipts.receiptOf(receipt));

      // Three days ago holds 3 รีม. The line of รีม lowered from 6 to 4 takes 2, and the line of กล่อง lowered from 2 to 1
      // takes 2 more: either alone leaves that date at 1, the two together at -1.
      const res = await receipts.correct(receipt, { ...asRead, lines: asRead.lines.map((line: any) => ({ ...line, quantity: line.unit_id === pack ? '1' : '4' })) });

      expect(res.json()).toEqual(warned([{ id, name, date: daysAgo(3) }]));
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

  describe('a void of a Material Return', () => {
    it('is refused when taking back what came back Usable makes a later date below nothing, and saved with the acknowledgement', async () => {
      const { id, name } = await stockMaterial();
      const { material_return_id: returned } = await takenBack('ห้องประชุม', [[id, true, '5', ream]], { returnDate: daysAgo(5) });
      await adjusted([[id, 'DECREASE', '4', ream]], { date: daysAgo(3) });
      await received(id, '10', 1);

      await warnedThenSaved((extra, token) => voidReturn(returned, { version: 1, token, extra }), { stockMaterial: id, balances: [{ id, name, date: daysAgo(3) }], status: 200 });

      expect((await stockOf(id)).material).toMatchObject({ current_stock: '6', negative_running_balance_date: daysAgo(3) });
    });

    it('is saved without the acknowledgement for a line that came back Unusable, which moved no stock', async () => {
      const { id } = await stockMaterial();
      await received(id, '3', 6);
      const { material_return_id: returned } = await takenBack('ห้องประชุม', [[id, false, '5', ream]], { returnDate: daysAgo(5) });

      const res = await voidReturn(returned);

      expect(res.statusCode, res.body).toBe(200);
      expect((await stockOf(id)).material).toMatchObject({ current_stock: '3', negative_running_balance_date: null });
    });
  });

  // A Stock Material that a Requestable Material asked for in รีม offers.
  const offeredStockMaterial = async () => {
    const material = await stockMaterial();
    const requestable = await requestableIn(ream);
    expect((await add(requestable, material.id)).statusCode).toBe(200);
    return { ...material, requestable };
  };

  // A Material Request of one Requested Item asking for `asked` รีม of `requestable`, ให้จ่าย from the Stock Material
  // `stockMaterialId`: its id and the Requested Item's. The Material Request is made ten days before the application's
  // today.
  const allowed = async (requestable: string, stockMaterialId: string, asked: string) => {
    const { material_request_id: requestId } = await created([item(requestable, asked)]);
    const itemId = (await requestOf(requestId)).requested_items[0].id as string;
    expect((await allow(requestId, itemId, [[stockMaterialId, asked]])).statusCode).toBe(200);
    return { requestId, itemId };
  };

  // A Stock Material that received 4 รีม nine days ago, all handed over eight days ago, 2 of them come back ใช้ต่อไม่ได้
  // seven days ago in the Material Return `returned` with the Return Line `returnLine`, and 10 more received yesterday:
  // from eight days ago to yesterday it has nothing.
  const returnedUnusable = async () => {
    const material = await offeredStockMaterial();
    await received(material.id, '4', 9);
    const { requestId, itemId } = await allowed(material.requestable, material.id, '4');
    const { material_issue_id: issueId } = await issued(requestId, [[itemId, material.id, '4']], { issueDate: daysAgo(8) });
    const issueLine = (await returnContextOf(requestId)).issue_lines.find(({ material_issue_id: found }: any) => found === issueId).id as string;
    const { material_return_id: returned } = await givenBack(requestId, [[issueLine, false, '2', ream]], { returnDate: daysAgo(7) });
    const returnLine = (await api.get(officer, `/material-returns/${returned}`)).json().lines[0].id as string;
    await received(material.id, '10', 1);
    return { ...material, requestId, returned, returnLine };
  };

  describe('a Material Issue', () => {
    it('is refused when it is dated before the stock it hands over came in, uses up no Issue Number, and is saved with the acknowledgement; one dated where there is stock needs none', async () => {
      const first = await offeredStockMaterial();
      await received(first.id, '10', 1);
      const earlier = await allowed(first.requestable, first.id, '1');
      const { issue_number: last } = await issued(earlier.requestId, [[earlier.itemId, first.id, '1']]);
      expect((await stockOf(first.id)).material).toMatchObject({ current_stock: '9', negative_running_balance_date: null });
      const { id, name, requestable } = await offeredStockMaterial();
      await received(id, '10', 1);
      const { requestId, itemId } = await allowed(requestable, id, '6');
      const { version } = await requestOf(requestId, officer);

      const saved = await warnedThenSaved((extra, token) => issue(requestId, [[itemId, id, '6']], { issueDate: daysAgo(3), version, token, extra }), {
        stockMaterial: id,
        balances: [{ id, name, date: daysAgo(3) }],
        status: 201,
      });

      expect(saved.issue_number).toBe(String(Number(last) + 1));
      expect((await stockOf(id)).material).toMatchObject({ current_stock: '4', negative_running_balance_date: daysAgo(3) });
    });
  });

  describe('an Issue Correction', () => {
    it('is refused when an earlier Issue Date makes that date below nothing and saved with the acknowledgement; a correction back to a date with stock needs none and the mark is gone', async () => {
      const { id, name, requestable } = await offeredStockMaterial();
      await received(id, '10', 1);
      const { requestId, itemId } = await allowed(requestable, id, '6');
      const { material_issue_id: issueId } = await issued(requestId, [[itemId, id, '6']]);

      await warnedThenSaved((extra, token) => correctIssue(issueId, { header: { issue_date: daysAgo(3) }, version: 1, token, extra }), {
        stockMaterial: id,
        balances: [{ id, name, date: daysAgo(3) }],
        status: 200,
      });
      expect((await stockOf(id)).material).toMatchObject({ current_stock: '4', negative_running_balance_date: daysAgo(3) });

      const back = await correctIssue(issueId, { header: { issue_date: today() } });

      expect(back.statusCode, back.body).toBe(200);
      expect((await stockOf(id)).material).toMatchObject({ current_stock: '4', negative_running_balance_date: null });
    });

    // A Stock Material that received 4 รีม five days ago, all handed over three days ago in the Material Issue `issueId`
    // with the Issue Line `lineId` on a Material Request asking for 6, and 10 more received yesterday; `other`, a second
    // Compatible Stock Material, received 10 รีม yesterday alone.
    const issuedInThePast = async () => {
      const material = await offeredStockMaterial();
      const other = await stockMaterial();
      expect((await add(material.requestable, other.id)).statusCode).toBe(200);
      await received(material.id, '4', 5);
      await received(material.id, '10', 1);
      await received(other.id, '10', 1);
      const { requestId, itemId } = await allowed(material.requestable, material.id, '6');
      const { material_issue_id: issueId } = await issued(requestId, [[itemId, material.id, '4']], { issueDate: daysAgo(3) });
      const lineId = (await materialIssueOf(issueId)).lines[0].id as string;
      return { ...material, other, itemId, issueId, lineId };
    };

    it('is refused when a larger quantity makes its date below nothing', async () => {
      const { id, name, issueId, lineId } = await issuedInThePast();

      const res = await correctIssue(issueId, { lines: [[lineId, id, ream, '6']] });

      expect(res.json()).toEqual(warned([{ id, name, date: daysAgo(3) }]));
    });

    it('is refused for the Stock Material a line changes to, not for the one it gives back to', async () => {
      const { other, issueId, lineId } = await issuedInThePast();

      const res = await correctIssue(issueId, { lines: [[lineId, other.id, ream, '4']] });

      expect(res.json()).toEqual(warned([{ id: other.id, name: other.name, date: daysAgo(3) }]));
    });

    it('is refused for the Stock Material of a line it adds', async () => {
      const { other, itemId, issueId } = await issuedInThePast();

      const res = await correctIssue(issueId, { addedLines: [[itemId, other.id, ream, '2']] });

      expect(res.json()).toEqual(warned([{ id: other.id, name: other.name, date: daysAgo(3) }]));
    });
  });

  describe('a void of a Material Issue', () => {
    it('takes the acknowledgement although it only gives stock back: saved without it, the mark gone, and its token carries the acknowledgement it was sent with (R3, R5)', async () => {
      const { id, requestable } = await offeredStockMaterial();
      await received(id, '10', 1);
      const [one, two] = [await allowed(requestable, id, '3'), await allowed(requestable, id, '3')];
      const { material_issue_id: plain } = await issued(one.requestId, [[one.itemId, id, '3']], { issueDate: daysAgo(3), extra: ACKNOWLEDGED });
      const { material_issue_id: acknowledged } = await issued(two.requestId, [[two.itemId, id, '3']], { issueDate: daysAgo(2), extra: ACKNOWLEDGED });
      const token = crypto.randomUUID();

      const first = await voidIssue(plain);
      const second = await voidIssue(acknowledged, { version: 1, token, extra: ACKNOWLEDGED });
      const reused = await voidIssue(acknowledged, { version: 1, token });

      expect([first.statusCode, second.statusCode]).toEqual([200, 200]);
      expect(reused.json()).toMatchObject({
        statusCode: 409,
        code: 'RETRY_TOKEN_PAYLOAD_MISMATCH',
        message: 'Retry token reused with different payload is rejected without writes',
      });
      expect((await stockOf(id)).material).toMatchObject({ current_stock: '10', negative_running_balance_date: null });
    });
  });

  describe('a Replacement', () => {
    it('is refused when what it hands out makes its date below nothing, uses up no Replacement Number, and is saved with the acknowledgement', async () => {
      const first = await returnedUnusable();
      const { replacement_number: last } = await replaced(first.returned, [[first.returnLine, first.id, '1', ream]]);
      const { id, name, requestId, returned, returnLine } = await returnedUnusable();
      const { version } = await requestOf(requestId, officer);

      const saved = await warnedThenSaved((extra, token) => replace(returned, [[returnLine, id, '1', ream]], { replacementDate: daysAgo(5), version, token, extra }), {
        stockMaterial: id,
        balances: [{ id, name, date: daysAgo(5) }],
        status: 201,
      });

      expect(saved.replacement_number).toBe(String(Number(last) + 1));
      expect((await stockOf(id)).material).toMatchObject({ current_stock: '9', negative_running_balance_date: daysAgo(5) });
    });

    it('is saved without the acknowledgement when it is dated where there is stock', async () => {
      const { id, returned, returnLine } = await returnedUnusable();

      const res = await replace(returned, [[returnLine, id, '1', ream]], { replacementDate: daysAgo(1) });

      expect(res.statusCode, res.body).toBe(201);
      expect((await stockOf(id)).material).toMatchObject({ current_stock: '9', negative_running_balance_date: null });
    });
  });

  describe('a void of a Replacement', () => {
    it('takes the acknowledgement although it only gives stock back: saved without it, the mark gone, and its token carries the acknowledgement it was sent with (R3, R5)', async () => {
      const { id, returned, returnLine } = await returnedUnusable();
      const lines: ReplacementLine[] = [[returnLine, id, '1', ream]];
      const { replacement_id: plain } = await replaced(returned, lines, { replacementDate: daysAgo(5), extra: ACKNOWLEDGED });
      const { replacement_id: acknowledged } = await replaced(returned, lines, { replacementDate: daysAgo(4), extra: ACKNOWLEDGED });
      const token = crypto.randomUUID();

      const first = await voidReplacement(plain);
      const second = await voidReplacement(acknowledged, { version: 1, token, extra: ACKNOWLEDGED });
      const reused = await voidReplacement(acknowledged, { version: 1, token });

      expect([first.statusCode, second.statusCode]).toEqual([200, 200]);
      expect(reused.json()).toMatchObject({
        statusCode: 409,
        code: 'RETRY_TOKEN_PAYLOAD_MISMATCH',
        message: 'Retry token reused with different payload is rejected without writes',
      });
      expect((await stockOf(id)).material).toMatchObject({ current_stock: '10', negative_running_balance_date: null });
    });
  });

  describe('the writes that only add stock', () => {
    it('take no acknowledgement: confirming a Material Receipt or an Opening Balance and recording a Material Return, with a Material Request or without, answer 400 to it (SQ2)', async () => {
      const material = await offeredStockMaterial();
      const receipt = await receipts.draft(receipts.complete([receipts.line(material.id, ream, '4')], { received_date: daysAgo(9) }));
      const openingBalance = await openingBalances.draft(openingBalances.complete([openingBalances.line((await stockMaterial()).id, ream, '1')]));
      await received(material.id, '4', 9);
      const { requestId, itemId } = await allowed(material.requestable, material.id, '4');
      const { material_issue_id: issueId } = await issued(requestId, [[itemId, material.id, '4']], { issueDate: daysAgo(8) });
      const issueLine = (await returnContextOf(requestId)).issue_lines.find(({ material_issue_id: found }: any) => found === issueId).id as string;
      const confirming = (path: string) => api.post(officer, path, { expected_version: 1, ...ACKNOWLEDGED }, { 'x-retry-token': crypto.randomUUID() });

      const answers = [
        await confirming(`/material-receipts/${receipt}/confirm`),
        await confirming(`/opening-balances/${openingBalance}/confirm`),
        await giveBack(requestId, [[issueLine, true, '1', ream]], { returnDate: daysAgo(7), extra: ACKNOWLEDGED }),
        await takeBack('ห้องประชุม', [[material.id, true, '1', ream]], { extra: ACKNOWLEDGED }),
      ];

      for (const res of answers) {
        expect(res.json()).toMatchObject({
          statusCode: 400,
          code: 'VALIDATION_FAILED',
          message: 'Invalid request payload: : Unrecognized key: "acknowledge_negative_running_balance"',
        });
      }
      expect((await stockOf(material.id)).material.current_stock).toBe('0');
    });
  });

  describe('permissions (R10)', () => {
    it('refuses a role without the capability before the warning is worked out, with the acknowledgement or without', async () => {
      const { id } = await stockMaterial();
      await received(id, '10', 1);
      const before = await stockOf(id);

      const plain = await adjust([[id, 'DECREASE', '6', ream]], { date: daysAgo(3), actor: readonly });
      const acknowledged = await adjust([[id, 'DECREASE', '6', ream]], { date: daysAgo(3), actor: readonly, extra: ACKNOWLEDGED });

      for (const res of [plain, acknowledged]) {
        expect(res.statusCode).toBe(403);
        expect(res.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
      }
      expect(await stockOf(id)).toEqual(before);
    });
  });
});
