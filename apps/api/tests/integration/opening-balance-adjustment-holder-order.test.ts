import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { lockHelpers } from './support/lock-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { openingBalanceHelpers } from './support/opening-balance-helpers.ts';
import { stockAdjustmentHelpers } from './support/stock-adjustment-helpers.ts';

const DAY = 86_400_000;

// F013-T8 (#340): the order of an Opening Balance confirmation or correction against a Stock Adjustment of its Stock
// Material and that Stock Adjustment's void (#332 Q11, Q29, P5; start decision 7937158409, lock plan L4 and L16–L19).
// Each test holds the Stock Material's row lock, queues the Stock Adjustment write and then the Opening Balance write
// behind it on independent connections, and expects the Opening Balance write to read what the other committed: before
// it, the answer would be the other one.
describe('Opening Balance holders with a Stock Adjustment, order (Seam A - F013-T8)', () => {
  let api: ApiHarness;
  let officer: Actor;
  let readonly: Actor;
  let ream: string;
  const clock = () => new Date(Date.now() + 10 * DAY);
  const today = () => bangkokDate(clock());

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const openingBalances = openingBalanceHelpers(() => ({ api, officer, reader: readonly }));
  const { adjust, adjusted, voidAdjustment } = stockAdjustmentHelpers(() => ({ api, officer, adjustmentDate: today() }));
  const { whileHolding, untilWaiting } = lockHelpers(() => ({ api }));

  type Answer = { statusCode: number; json: () => any };

  // A Stock Material counted in รีม: its id and name.
  const stockMaterial = async () => {
    const name = `กระดาษ ${crypto.randomUUID().slice(0, 8)}`;
    const id = await materials.created({ name, base_unit: { unit_id: ream, whole_number_only: false } });
    return { id, name };
  };

  // Runs `first` on `material` held locked, then `second` queued behind it.
  const inTurn = (material: string, first: () => Promise<Answer>, second: () => Promise<Answer>) =>
    whileHolding('stock_materials', material, () => [first(), untilWaiting('stock_materials').then(second)], () => untilWaiting('stock_materials', 2));

  // A เพิ่ม of 5 รีม of `material` today.
  const adding = (material: string) => () => adjust([[material, 'INCREASE', '5', ream]]);

  // The correction of the Opening Balance `id` as its page reads it, changed by `change`.
  const correctionOf = async (id: string, change: (payload: any) => void) => {
    const payload = openingBalances.correctionAsRead(await openingBalances.openingBalanceOf(id));
    change(payload);
    return payload;
  };

  // The refusal `code` of an Opening Balance write for the one problem `message` of `reason`, naming the Stock Adjustment
  // `adjustment`.
  const refused = (
    code: 'NOT_CONFIRMABLE' | 'NOT_CORRECTABLE',
    field: string,
    reason: { code: string; stock_material: { id: string; name: string }; record_date?: string },
    message: string,
    adjustment: { stock_adjustment_id: string; adjustment_number: string }
  ) => ({
    statusCode: 409,
    code,
    error: code,
    message: `The Opening Balance cannot be ${code === 'NOT_CONFIRMABLE' ? 'confirmed' : 'corrected'}: ${message}`,
    problems: [{ field, ...reason, message, in_effect_stock_adjustment: { stock_adjustment_id: adjustment.stock_adjustment_id, adjustment_number: adjustment.adjustment_number } }],
  });

  beforeAll(async () => {
    api = await startApiHarness({ clock });
    officer = await api.actor('officer_balance_adjustment_order', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_balance_adjustment_order', 'READ_ONLY');
    ream = await materials.unitNamed('รีม');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  it('L4: an Opening Balance confirmation waits for a Stock Adjustment of its Stock Material and then is refused naming it', async () => {
    const paper = await stockMaterial();
    const draft = await openingBalances.draft(openingBalances.complete([openingBalances.line(paper.id, ream, '1')]));

    const [first, res] = await inTurn(paper.id, adding(paper.id), () => openingBalances.confirm(draft, 1));

    expect(first.statusCode, JSON.stringify(first.json())).toBe(201);
    const field = 'lines[0].stock_material_id';
    expect(res.json()).toEqual(
      refused('NOT_CONFIRMABLE', field, { code: 'STOCK_MATERIAL_HELD', stock_material: paper }, `${field} names ${paper.name}, a Stock Material with a Stock Movement in effect, from Stock Adjustment ${first.json().adjustment_number}`, first.json())
    );
  });

  it('L16: an Opening Balance correction adding a line waits for a Stock Adjustment of that Stock Material and then is refused naming it', async () => {
    const paper = await stockMaterial();
    const other = await stockMaterial();
    const balance = await openingBalances.confirmed([openingBalances.line(other.id, ream, '10')]);
    const correction = await correctionOf(balance.id, (payload) => payload.lines.push({ stock_material_id: paper.id, unit_id: ream, quantity: '1', note: null }));

    const [first, res] = await inTurn(paper.id, adding(paper.id), () => openingBalances.correct(balance.id, correction));

    expect(first.statusCode, JSON.stringify(first.json())).toBe(201);
    const field = 'lines[1].stock_material_id';
    expect(res.json()).toEqual(
      refused('NOT_CORRECTABLE', field, { code: 'STOCK_MATERIAL_HELD', stock_material: paper }, `${field} names ${paper.name}, a Stock Material with a Stock Movement in effect, from Stock Adjustment ${first.json().adjustment_number}`, first.json())
    );
  });

  it('L17: an Opening Balance correction moving the As-of Date onto a Stock Adjustment\'s date waits for the Stock Adjustment and then is refused naming it', async () => {
    const paper = await stockMaterial();
    const balance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
    const correction = await correctionOf(balance.id, (payload) => (payload.as_of_date = today()));

    const [first, res] = await inTurn(paper.id, adding(paper.id), () => openingBalances.correct(balance.id, correction));

    expect(first.statusCode, JSON.stringify(first.json())).toBe(201);
    const field = 'lines[0].stock_material_id';
    expect(res.json()).toEqual(
      refused('NOT_CORRECTABLE', field, { code: 'AS_OF_DATE_NOT_BEFORE_RECORD', stock_material: paper, record_date: today() }, `${field} names ${paper.name}, whose Stock Adjustment ${first.json().adjustment_number} of ${today()} is in effect: as_of_date must be before it`, first.json())
    );
  });

  it('L18: an Opening Balance confirmation waits for the void of the only Stock Adjustment of its Stock Material and then confirms it', async () => {
    const paper = await stockMaterial();
    const { stock_adjustment_id: adjustmentId } = await adjusted([[paper.id, 'INCREASE', '5', ream]]);
    const draft = await openingBalances.draft(openingBalances.complete([openingBalances.line(paper.id, ream, '1')]));
    expect((await openingBalances.confirm(draft, 1)).statusCode).toBe(409);

    const [voided, res] = await inTurn(paper.id, () => voidAdjustment(adjustmentId, { version: 1 }), () => openingBalances.confirm(draft, 1));

    expect(voided.statusCode, JSON.stringify(voided.json())).toBe(200);
    expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
  });

  it('L19: an Opening Balance correction moving the As-of Date onto a Stock Adjustment\'s date waits for its void and then corrects it', async () => {
    const paper = await stockMaterial();
    const balance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
    const { stock_adjustment_id: adjustmentId } = await adjusted([[paper.id, 'INCREASE', '5', ream]]);
    const correction = await correctionOf(balance.id, (payload) => (payload.as_of_date = today()));
    expect((await openingBalances.correct(balance.id, correction)).statusCode).toBe(409);

    const [voided, res] = await inTurn(paper.id, () => voidAdjustment(adjustmentId, { version: 1 }), () => openingBalances.correct(balance.id, correction));

    expect(voided.statusCode, JSON.stringify(voided.json())).toBe(200);
    expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
  });
});
