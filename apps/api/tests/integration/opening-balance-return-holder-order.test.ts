import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { lockHelpers } from './support/lock-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialReturnHelpers } from './support/material-return-helpers.ts';
import { openingBalanceHelpers } from './support/opening-balance-helpers.ts';

const DAY = 86_400_000;

// F013-T3 (#335): the order of an Opening Balance confirmation or correction against a Material Return without a
// Material Request of the same Stock Material (#332 P5, Q29; start decision 7576221664, lock plan L8–L10). Each test
// holds the Stock Material's row lock, queues the Material Return and then the Opening Balance write behind it on
// independent connections, and expects the Opening Balance write to read the Material Return it left: before it, the
// write would pass. The Material Return behind an Opening Balance write (L1–L4) is in
// material-return-without-request-order.test.ts.
describe('Opening Balance holders with a Material Return without a Material Request, order (Seam A - F013-T3)', () => {
  let api: ApiHarness;
  let officer: Actor;
  let readonly: Actor;
  let ream: string;
  const clock = () => new Date(Date.now() + 10 * DAY);
  const today = () => bangkokDate(clock());
  const daysBefore = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) - days * DAY).toISOString().slice(0, 10);

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const openingBalances = openingBalanceHelpers(() => ({ api, officer, reader: readonly }));
  const { takeBack } = materialReturnHelpers(() => ({ api, officer, returnDate: today() }));
  const { whileHolding, untilWaiting } = lockHelpers(() => ({ api }));

  type Answer = { statusCode: number; json: () => any };

  const stockMaterial = async () => {
    const name = `กระดาษ ${crypto.randomUUID().slice(0, 8)}`;
    return { id: await materials.created({ name, base_unit: { unit_id: ream, whole_number_only: false } }), name };
  };

  // Runs a Material Return without a Material Request of 5 รีม of `material`, Usable, on `returnDate`, held locked, then
  // `write` queued behind it.
  const writeAfterReturn = (material: string, returnDate: string, write: () => Promise<Answer>) =>
    whileHolding(
      'stock_materials',
      material,
      () => [takeBack('คืนจากงานก่อนใช้ระบบ', [[material, true, '5', ream]], { returnDate }), untilWaiting('stock_materials').then(write)],
      () => untilWaiting('stock_materials', 2)
    );

  // The refusal `code` ("confirmed" or "corrected") for exactly `problem`.
  const refused = (code: 'NOT_CONFIRMABLE' | 'NOT_CORRECTABLE', problem: { message: string } & Record<string, unknown>) => ({
    statusCode: 409,
    code,
    error: code,
    message: `The Opening Balance cannot be ${code === 'NOT_CONFIRMABLE' ? 'confirmed' : 'corrected'}: ${problem.message}`,
    problems: [problem],
  });

  // The problem naming the Material Return `materialReturn` as what holds `material` on the line `field` (SQ1).
  const heldByReturn = (field: string, material: { id: string; name: string }, materialReturn: { material_return_id: string; return_number: string }) => ({
    field,
    code: 'STOCK_MATERIAL_HELD',
    stock_material: { id: material.id, name: material.name },
    message: `${field} names ${material.name}, a Stock Material named by Material Return ${materialReturn.return_number} in effect`,
    in_effect_material_return: materialReturn,
  });

  const correctionOf = async (id: string, change: (payload: any) => void) => {
    const payload = openingBalances.correctionAsRead(await openingBalances.openingBalanceOf(id));
    change(payload);
    return payload;
  };

  beforeAll(async () => {
    api = await startApiHarness({ clock });
    officer = await api.actor('officer_balance_return_order', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_balance_return_order', 'READ_ONLY');
    ream = await materials.unitNamed('รีม');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  it('L8: an Opening Balance confirmation waits for a Material Return without a Material Request of its Stock Material and then is refused naming it', async () => {
    const paper = await stockMaterial();
    const draft = await openingBalances.draft(openingBalances.complete([openingBalances.line(paper.id, ream, '10')]));

    const [first, res] = await writeAfterReturn(paper.id, today(), () => openingBalances.confirm(draft, 1));

    expect(first.statusCode, JSON.stringify(first.json())).toBe(201);
    expect(res.json()).toEqual(refused('NOT_CONFIRMABLE', heldByReturn('lines[0].stock_material_id', paper, first.json())));
  });

  it('L9: an Opening Balance correction adding a line for its Stock Material waits for the Material Return and then is refused naming it', async () => {
    const paper = await stockMaterial();
    const other = await stockMaterial();
    const balance = await openingBalances.confirmed([openingBalances.line(other.id, ream, '10')]);
    const correction = await correctionOf(balance.id, (payload) => payload.lines.push({ stock_material_id: paper.id, unit_id: ream, quantity: '1', note: null }));

    const [first, res] = await writeAfterReturn(paper.id, today(), () => openingBalances.correct(balance.id, correction));

    expect(first.statusCode, JSON.stringify(first.json())).toBe(201);
    expect(res.json()).toEqual(refused('NOT_CORRECTABLE', heldByReturn('lines[1].stock_material_id', paper, first.json())));
  });

  it('L10: an Opening Balance correction moving the As-of Date onto the Material Return Date waits for the Material Return and then is refused naming it', async () => {
    const paper = await stockMaterial();
    const balance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
    const returnDate = daysBefore(today(), 1);
    const correction = await correctionOf(balance.id, (payload) => (payload.as_of_date = returnDate));

    const [first, res] = await writeAfterReturn(paper.id, returnDate, () => openingBalances.correct(balance.id, correction));

    expect(first.statusCode, JSON.stringify(first.json())).toBe(201);
    const { material_return_id: id, return_number: number } = first.json();
    expect(res.json()).toEqual(
      refused('NOT_CORRECTABLE', {
        field: 'lines[0].stock_material_id',
        code: 'AS_OF_DATE_NOT_BEFORE_RECORD',
        stock_material: { id: paper.id, name: paper.name },
        record_date: returnDate,
        message: `lines[0].stock_material_id names ${paper.name}, whose Material Return ${number} of ${returnDate} is in effect: as_of_date must be before it`,
        in_effect_material_return: { material_return_id: id, return_number: number },
      })
    );
  });
});
