import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialReceiptHelpers } from './support/material-receipt-helpers.ts';
import { stockAdjustmentHelpers } from './support/stock-adjustment-helpers.ts';

const DAY = 86_400_000;

// F013-T9 (#342): the Negative Running Balance (คงเหลือติดลบย้อนหลัง) as the reads show it (#332 Q10, Q18, P4; ADR
// 0006), through the composed application with real PostgreSQL (Seam A; start decision 7975462297, SQ1, R1, R7): a date
// is below nothing when the Running Balance after its last Stock Movement is, the movement list marks that row, and the
// Stock Material page and list give the first such date.
describe('Negative Running Balance, read (Seam A - F013-T9)', () => {
  let api: ApiHarness;
  let officer: Actor;
  let readonly: Actor;
  let ream: string;
  // The application's today runs ten days after the real one, so dates fit before it.
  const clock = () => new Date(Date.now() + 10 * DAY);
  const today = () => bangkokDate(clock());
  const daysAgo = (days: number) => new Date(Date.parse(`${today()}T00:00:00Z`) - days * DAY).toISOString().slice(0, 10);

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const receipts = materialReceiptHelpers(() => ({ api, officer, reader: readonly }));
  const { adjusted, voided } = stockAdjustmentHelpers(() => ({ api, officer, adjustmentDate: today() }));

  // A Stock Material counted in รีม: its id and name.
  const stockMaterial = async () => {
    const name = `กระดาษ ${crypto.randomUUID().slice(0, 8)}`;
    return { id: await materials.created({ name, base_unit: { unit_id: ream, whole_number_only: false } }), name };
  };

  // `quantity` รีม of the Stock Material `id` received `days` days ago.
  const received = (id: string, quantity: string, days: number) => receipts.received([receipts.line(id, ream, quantity)], { received_date: daysAgo(days) });

  // A ลด of `quantity` รีม of the Stock Material `id` dated `days` days ago, saved although it makes a date below
  // nothing.
  const lowered = (id: string, quantity: string, days: number) =>
    adjusted([[id, 'DECREASE', quantity, ream]], { date: daysAgo(days), extra: { acknowledge_negative_running_balance: true } });

  // The Stock Movements of the Stock Material `id`, oldest first, each as its kind, the balance after it and its mark.
  const marksOf = async (id: string): Promise<[string, string, boolean][]> =>
    (await api.get(readonly, `/stock-materials/${id}/stock-movements?limit=100`))
      .json()
      .items.map(({ kind, balance, negative_running_balance: marked }: any) => [kind, balance, marked]);

  beforeAll(async () => {
    api = await startApiHarness({ clock });
    officer = await api.actor('officer_negative_balance_read', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_negative_balance_read', 'READ_ONLY');
    ream = await materials.unitNamed('รีม');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  it('marks the row of a date that ends below nothing and gives the Stock Material that date', async () => {
    const { id } = await stockMaterial();
    await received(id, '10', 1);
    await lowered(id, '6', 3);

    expect(await marksOf(id)).toEqual([
      ['STOCK_ADJUSTMENT', '-6', true],
      ['MATERIAL_RECEIPT', '4', false],
    ]);
    expect((await materials.materialOf(id)).negative_running_balance_date).toBe(daysAgo(3));
  });

  it('marks no row of a date that ends at or above nothing, though a Reversal on it is below nothing between its correction\'s two Stock Movements (R7)', async () => {
    const { id } = await stockMaterial();
    const receipt = await received(id, '10', 2);
    await lowered(id, '6', 2);
    const fix = receipts.correctionAsRead(await receipts.receiptOf(receipt.id));
    fix.lines[0].quantity = '12';
    expect((await receipts.correct(receipt.id, fix)).statusCode).toBe(200);

    expect(await marksOf(id)).toEqual([
      ['MATERIAL_RECEIPT', '10', false],
      ['STOCK_ADJUSTMENT', '4', false],
      ['REVERSAL', '-6', false],
      ['MATERIAL_RECEIPT', '6', false],
    ]);
    expect((await materials.materialOf(id)).negative_running_balance_date).toBeNull();
  });

  it('marks the last row alone of a date that ends below nothing, on every such date, and gives the earliest as the first date, whatever page a row is on', async () => {
    const { id } = await stockMaterial();
    await received(id, '10', 1);
    await lowered(id, '2', 5);
    await lowered(id, '3', 5);
    await lowered(id, '1', 3);

    expect(await marksOf(id)).toEqual([
      ['STOCK_ADJUSTMENT', '-2', false],
      ['STOCK_ADJUSTMENT', '-5', true],
      ['STOCK_ADJUSTMENT', '-6', true],
      ['MATERIAL_RECEIPT', '4', false],
    ]);
    expect((await materials.materialOf(id)).negative_running_balance_date).toBe(daysAgo(5));
    // The first row of the date ends its page and stays unmarked: the mark is worked out over the whole ledger.
    const firstPage = (await api.get(readonly, `/stock-materials/${id}/stock-movements?limit=1`)).json().items;
    expect(firstPage.map(({ balance, negative_running_balance: marked }: any) => [balance, marked])).toEqual([['-2', false]]);
  });

  it('shows the mark gone once the Stock Movement that put the date below nothing is reversed (story 85)', async () => {
    const { id } = await stockMaterial();
    await received(id, '10', 1);
    const { stock_adjustment_id: adjustment } = await lowered(id, '6', 3);
    expect((await materials.materialOf(id)).negative_running_balance_date).toBe(daysAgo(3));

    await voided(adjustment);

    expect(await marksOf(id)).toEqual([
      ['STOCK_ADJUSTMENT', '-6', false],
      ['REVERSAL', '0', false],
      ['MATERIAL_RECEIPT', '10', false],
    ]);
    expect((await materials.materialOf(id)).negative_running_balance_date).toBeNull();
  });

  it('gives each list row its first date or none, and filters the list by negative_running_balance with its other filters', async () => {
    const tag = `ติดลบ${crypto.randomUUID().slice(0, 6)}`;
    const named = (suffix: string, overrides: Record<string, unknown> = {}) =>
      materials.created({ name: `${tag} ${suffix}`, base_unit: { unit_id: ream, whole_number_only: false }, ...overrides });
    const below = await named('ก');
    const belowWithMinimum = await named('ข', { minimum_stock: '1' });
    const never = await named('ค');
    const unmoved = await named('ง');
    await received(below, '10', 1);
    await lowered(below, '6', 3);
    await received(belowWithMinimum, '10', 1);
    await lowered(belowWithMinimum, '6', 4);
    await received(never, '10', 3);
    await lowered(never, '6', 1);
    const datesOf = async (query = '') => {
      const res = await api.get(readonly, `/stock-materials?search=${encodeURIComponent(tag)}&${query}`);
      expect(res.statusCode, res.body).toBe(200);
      return res.json().items.map(({ id, negative_running_balance_date: date }: any) => [id, date]);
    };

    expect(await datesOf()).toEqual([
      [below, daysAgo(3)],
      [belowWithMinimum, daysAgo(4)],
      [never, null],
      [unmoved, null],
    ]);
    expect(await datesOf('negative_running_balance=true')).toEqual([
      [below, daysAgo(3)],
      [belowWithMinimum, daysAgo(4)],
    ]);
    expect(await datesOf('negative_running_balance=true&minimum_stock=set')).toEqual([[belowWithMinimum, daysAgo(4)]]);
    expect((await api.get(readonly, `/stock-materials?search=${encodeURIComponent(tag)}&negative_running_balance=true`)).json().total_count).toBe(2);
    const refused = await api.get(readonly, '/stock-materials?negative_running_balance=false');
    expect(refused.json()).toMatchObject({ statusCode: 400, code: 'VALIDATION_FAILED', message: expect.stringContaining('Invalid query: negative_running_balance: ') });
  });
});
