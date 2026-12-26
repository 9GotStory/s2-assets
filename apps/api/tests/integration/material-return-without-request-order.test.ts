import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { lockHelpers } from './support/lock-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialReturnHelpers } from './support/material-return-helpers.ts';
import { openingBalanceHelpers } from './support/opening-balance-helpers.ts';

const DAY = 86_400_000;

// F013-T3 (#335): the order of a Material Return without a Material Request against each write that changes a fact it
// reads under its locks (#332 P5; start decision 7576221664, lock plan L1–L7). Each test holds the Stock Material's row
// lock or another write's own statement, queues the other write and then the Material Return behind it on independent
// connections, and expects the Material Return to read what the other committed: before it, the Material Return would
// pass, or record the old name. The Opening Balance writes behind a Material Return (L8–L10) are in
// opening-balance-return-holder-order.test.ts.
describe('Material Return without a Material Request, order (Seam A - F013-T3)', () => {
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
  const { whileHolding, whileWriting, untilWaiting } = lockHelpers(() => ({ api }));

  type Answer = { statusCode: number; json: () => any };

  // A Stock Material counted in รีม, with the Alternate Unit `unit` at half a รีม when given: its id and name.
  const stockMaterial = async (unit?: string) => {
    const name = `กระดาษ ${crypto.randomUUID().slice(0, 8)}`;
    const id = await materials.created({
      name,
      base_unit: { unit_id: ream, whole_number_only: false },
      ...(unit === undefined ? {} : { alternate_units: [{ unit_id: unit, conversion_factor: '0.5', whole_number_only: false }] }),
    });
    return { id, name };
  };

  // 5 รีม of `material`, Usable, taken back on `returnDate`.
  const takingBack = (material: string, returnDate: string) => () => takeBack('คืนจากงานก่อนใช้ระบบ', [[material, true, '5', ream]], { returnDate });

  // Runs `first` on `material` held locked, then the Material Return `returned` queued behind it.
  const returnAfter = (material: string, first: () => Promise<Answer>, returned: () => Promise<Answer>) =>
    whileHolding('stock_materials', material, () => [first(), untilWaiting('stock_materials').then(returned)], () => untilWaiting('stock_materials', 2));

  // NOT_RETURNABLE for its Material Return Date on the As-of Date `asOfDate` of the Opening Balance `balance` of `material`.
  const onAsOfDate = (material: { id: string; name: string }, balance: { id: string; number: string }, asOfDate: string) => {
    const message = `return_date must be after the As-of Date (${asOfDate}) of Opening Balance ${balance.number} of ${material.name}`;
    return {
      statusCode: 409,
      code: 'NOT_RETURNABLE',
      error: 'NOT_RETURNABLE',
      message: `The Material Return cannot be saved: ${message}`,
      problems: [
        {
          field: 'return_date',
          message,
          code: 'DATE_NOT_AFTER_OPENING_BALANCE',
          date_field: 'return_date',
          stock_material: { id: material.id, name: material.name },
          in_effect_opening_balance: { opening_balance_id: balance.id, opening_balance_number: balance.number, as_of_date: asOfDate },
        },
      ],
    };
  };

  // The correction of the Opening Balance `id` as its page reads it, changed by `change`.
  const correctionOf = async (id: string, change: (payload: any) => void) => {
    const payload = openingBalances.correctionAsRead(await openingBalances.openingBalanceOf(id));
    change(payload);
    return payload;
  };

  // The facts of a Material Return's RECORDED history entry.
  const recordedFacts = async (id: string) => (await api.pool.query(`SELECT facts FROM material_return_history WHERE material_return_id = $1 AND kind = 'RECORDED'`, [id])).rows[0].facts;

  // What a Material Correction of the name writes (F008-T5), and a Unit list rename (F009-T5), held uncommitted.
  const stockMaterialRenamed = (id: string, name: string) => ({ sql: 'UPDATE stock_materials SET name = $2, version = version + 1 WHERE id = $1', params: [id, name] });
  const unitRenamed = (id: string, name: string) => ({ sql: 'UPDATE units SET name = $2, version = version + 1 WHERE id = $1', params: [id, name] });

  beforeAll(async () => {
    api = await startApiHarness({ clock });
    officer = await api.actor('officer_loose_return_order', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_loose_return_order', 'READ_ONLY');
    ream = await materials.unitNamed('รีม');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  it('L1: waits for an Opening Balance confirmation of its Stock Material and then refuses a Material Return Date on its As-of Date', async () => {
    const paper = await stockMaterial();
    const asOfDate = daysBefore(today(), 2);
    const draft = await openingBalances.draft(openingBalances.complete([openingBalances.line(paper.id, ream, '10')], { as_of_date: asOfDate }));

    const [confirmed, res] = await returnAfter(paper.id, () => openingBalances.confirm(draft, 1), takingBack(paper.id, asOfDate));

    expect(confirmed.statusCode, JSON.stringify(confirmed.json())).toBe(200);
    expect(res.json()).toEqual(onAsOfDate(paper, { id: draft, number: confirmed.json().opening_balance_number }, asOfDate));
  });

  it('L2: waits for an Opening Balance correction moving the As-of Date onto its Material Return Date and then refuses it', async () => {
    const paper = await stockMaterial();
    const balance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
    const asOfDate = daysBefore(today(), 1);
    const correction = await correctionOf(balance.id, (payload) => (payload.as_of_date = asOfDate));

    const [corrected, res] = await returnAfter(paper.id, () => openingBalances.correct(balance.id, correction), takingBack(paper.id, asOfDate));

    expect(corrected.statusCode, JSON.stringify(corrected.json())).toBe(200);
    expect(res.json()).toEqual(onAsOfDate(paper, balance, asOfDate));
  });

  it('L3: waits for an Opening Balance correction adding a line for its Stock Material and then refuses a Material Return Date on its As-of Date', async () => {
    const paper = await stockMaterial();
    const other = await stockMaterial();
    const asOfDate = daysBefore(today(), 2);
    const balance = await openingBalances.confirmed([openingBalances.line(other.id, ream, '10')], { as_of_date: asOfDate });
    const correction = await correctionOf(balance.id, (payload) => payload.lines.push({ stock_material_id: paper.id, unit_id: ream, quantity: '1', note: null }));

    const [corrected, res] = await returnAfter(paper.id, () => openingBalances.correct(balance.id, correction), takingBack(paper.id, asOfDate));

    expect(corrected.statusCode, JSON.stringify(corrected.json())).toBe(200);
    expect(res.json()).toEqual(onAsOfDate(paper, balance, asOfDate));
  });

  it('L4: waits for the void of the Opening Balance of its Stock Material and then takes it back on a date that Opening Balance refused', async () => {
    const paper = await stockMaterial();
    const asOfDate = daysBefore(today(), 2);
    const balance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')], { as_of_date: asOfDate });
    expect((await takingBack(paper.id, asOfDate)()).statusCode).toBe(409);
    const { version } = await openingBalances.openingBalanceOf(balance.id);

    const [voided, res] = await returnAfter(paper.id, () => openingBalances.voidOpeningBalance(balance.id, version), takingBack(paper.id, asOfDate));

    expect(voided.statusCode, JSON.stringify(voided.json())).toBe(200);
    expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
    expect((await materials.materialOf(paper.id)).current_stock).toBe('5');
  });

  it('L11: waits for an Opening Balance correction voiding the line of its Stock Material and then takes it back on a date that line refused (#335 decision 7581810263)', async () => {
    const paper = await stockMaterial();
    const other = await stockMaterial();
    const asOfDate = daysBefore(today(), 2);
    const balance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10'), openingBalances.line(other.id, ream, '10')], { as_of_date: asOfDate });
    expect((await takingBack(paper.id, asOfDate)()).statusCode).toBe(409);
    const correction = await correctionOf(balance.id, (payload) => {
      const voided = payload.lines.find(({ stock_material_id: id }: { stock_material_id: string }) => id === paper.id);
      payload.lines = payload.lines.filter((line: unknown) => line !== voided);
      payload.voided_line_ids = [voided.line_id];
    });

    const [corrected, res] = await returnAfter(paper.id, () => openingBalances.correct(balance.id, correction), takingBack(paper.id, asOfDate));

    expect(corrected.statusCode, JSON.stringify(corrected.json())).toBe(200);
    expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
    expect((await materials.materialOf(paper.id)).current_stock).toBe('5');
  });

  it('L5: waits for a Units write making its Unit Inactive and then refuses the line in it', async () => {
    const pack = await materials.unitNamed();
    const paper = await stockMaterial(pack);
    const units = materials.unitsAsRead(await materials.materialOf(paper.id));
    const write = { ...units, alternate_units: units.alternate_units.map((unit: any) => (unit.unit_id === pack ? { ...unit, is_active: false } : unit)) };

    const [changed, res] = await returnAfter(
      paper.id,
      () => materials.replaceUnits(paper.id, write),
      () => takeBack('คืนจากงานก่อนใช้ระบบ', [[paper.id, true, '1', pack]])
    );

    expect(changed.statusCode).toBe(200);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      code: 'NOT_RETURNABLE',
      message: 'The Material Return cannot be saved: lines[0].unit_id names a Unit that is not active on its Stock Material',
    });
    expect(res.json().problems).toEqual([{ field: 'lines[0].unit_id', message: 'lines[0].unit_id names a Unit that is not active on its Stock Material', code: 'INACTIVE_UNIT' }]);
  });

  it('L6: waits for a Material Correction of its Stock Material\'s name and then records the new name', async () => {
    const paper = await stockMaterial();

    const [res] = await whileWriting(stockMaterialRenamed(paper.id, `${paper.name} ชื่อใหม่`), () => [takingBack(paper.id, today())()], () => untilWaiting('stock_materials'));

    expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
    expect((await recordedFacts(res.json().material_return_id)).lines[0].stock_material).toEqual({ id: paper.id, name: `${paper.name} ชื่อใหม่` });
  });

  it('L7: waits for a Unit list rename and then records the new name of the Unit it came back in', async () => {
    const pack = await materials.unitNamed();
    const paper = await stockMaterial(pack);

    const [res] = await whileWriting(unitRenamed(pack, `ห่อ ${crypto.randomUUID().slice(0, 8)}`), () => [takeBack('คืนจากงานก่อนใช้ระบบ', [[paper.id, true, '2', pack]])], () =>
      untilWaiting('units', 1, 'FOR SHARE')
    );

    expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
    const renamed = (await api.pool.query('SELECT name FROM units WHERE id = $1', [pack])).rows[0].name;
    const [line] = (await recordedFacts(res.json().material_return_id)).lines;
    expect([line.unit, line.base_unit]).toEqual([
      { id: pack, name: renamed },
      { id: ream, name: 'รีม' },
    ]);
  });
});
