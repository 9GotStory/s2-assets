import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { lockHelpers } from './support/lock-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialIssueHelpers } from './support/material-issue-helpers.ts';
import { materialReceiptHelpers } from './support/material-receipt-helpers.ts';
import { materialRequestHelpers } from './support/material-request-helpers.ts';
import { materialReturnHelpers } from './support/material-return-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';

const DAY = 86_400_000;

// F013-T1 (#333): the order of a Material Return, and of the Material Issue's RECORDED history (R2), against each write
// that changes a fact they read under their locks (#332 P5; start decision lock plan L1–L5, comment 7539887648). Each
// test holds a row lock or another write's own statement, queues the other write and then the one under test behind it
// on independent connections, and expects the one under test to read what the other committed, at the version that
// write leaves.
describe('Material Return order (Seam A - F013-T1)', () => {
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
  const { issue, issued } = materialIssueHelpers(() => ({ api, officer, issueDate: today() }));
  const { giveBack, givenBack, returnContextOf } = materialReturnHelpers(() => ({ api, officer, returnDate: today() }));
  const { whileHolding, whileWriting, untilWaiting } = lockHelpers(() => ({ api }));

  type Answer = { statusCode: number; json: () => any };

  // A Stock Material named `name`, counted in รีม with the Alternate Unit `unit` at half a รีม, 100 รีม received, added
  // to a Requestable Material counted in รีม; a Material Request of 5 รีม of it ให้จ่าย from it: their ids.
  const allowed = async (name: string, unit: string) => {
    const requestable = await requestableIn(ream);
    const stockMaterial = await materials.created({
      name,
      base_unit: { unit_id: ream, whole_number_only: false },
      alternate_units: [{ unit_id: unit, conversion_factor: '0.5', whole_number_only: false }],
    });
    expect((await add(requestable, stockMaterial)).statusCode).toBe(200);
    await receipts.received([receipts.line(stockMaterial, ream, '100')]);
    const { material_request_id: id } = await created([item(requestable, '5')]);
    const itemId = (await requestOf(id)).requested_items[0].id as string;
    expect((await allow(id, itemId, [[stockMaterial, '5']])).statusCode).toBe(200);
    return { stockMaterial, id, itemId };
  };

  // As `allowed`, with 4 รีม handed over: the Issue Line's id and the Material Request's version.
  const issuedLine = async (name: string, unit: string) => {
    const found = await allowed(name, unit);
    await issued(found.id, [[found.itemId, found.stockMaterial, '4']]);
    const lineId = (await returnContextOf(found.id)).issue_lines[0].id as string;
    return { ...found, lineId, version: (await requestOf(found.id, officer)).version as number };
  };

  // The facts of a record's RECORDED history entry.
  const recordedFacts = async (table: 'material_return_history' | 'material_issue_history', column: string, id: string) =>
    (await api.pool.query(`SELECT facts FROM ${table} WHERE ${column} = $1 AND kind = 'RECORDED'`, [id])).rows[0].facts;

  // What a Material Correction of the name writes (F008-T5), and a Unit list rename (F009-T5), held uncommitted.
  const stockMaterialRenamed = (id: string, name: string) => ({ sql: 'UPDATE stock_materials SET name = $2, version = version + 1 WHERE id = $1', params: [id, name] });
  const unitRenamed = (id: string, name: string) => ({ sql: 'UPDATE units SET name = $2, version = version + 1 WHERE id = $1', params: [id, name] });

  beforeAll(async () => {
    api = await startApiHarness({ clock });
    requester = await api.actor('requester_return_order', 'REQUESTER');
    officer = await api.actor('officer_return_order', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_return_order', 'READ_ONLY');
    ream = await materials.unitNamed('รีม');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  it('L1: waits for another Material Return of the same Issue Line and then refuses what passes its returnable', async () => {
    const pack = await materials.unitNamed();
    const { id, lineId, version } = await issuedLine('กระดาษ L1', pack);

    const [first, second] = await whileHolding('material_requests', id, () => [
      giveBack(id, [[lineId, true, '3', ream]], { version }),
      untilWaiting('material_requests').then(() => giveBack(id, [[lineId, false, '2', ream]], { version: version + 1 })),
    ], () => untilWaiting('material_requests', 2));

    expect(first.statusCode, JSON.stringify(first.json())).toBe(201);
    expect(second.statusCode).toBe(409);
    expect(second.json()).toMatchObject({ code: 'NOT_RETURNABLE', message: expect.stringMatching(/^The Material Return cannot be saved: lines\[0\]\.quantity .* beyond its returnable of 1 รีม$/) });
    expect(second.json().problems).toEqual([
      expect.objectContaining({ field: 'lines[0].quantity', material_issue_line_id: lineId, returnable: '1', base_unit: { unit_id: ream, name: 'รีม' } }),
    ]);
    expect((await requestOf(id, officer)).requested_items[0].returned_quantity).toBe('3');
  });

  it('L2: waits for a Units write making the Unit Inactive and then refuses the line in it', async () => {
    const pack = await materials.unitNamed();
    const { stockMaterial, id, lineId, version } = await issuedLine('กระดาษ L2', pack);
    const units = materials.unitsAsRead(await materials.materialOf(stockMaterial));
    const write = { ...units, alternate_units: units.alternate_units.map((unit: any) => (unit.unit_id === pack ? { ...unit, is_active: false } : unit)) };

    const [changed, res] = await whileHolding('stock_materials', stockMaterial, () => [
      materials.replaceUnits(stockMaterial, write),
      untilWaiting('stock_materials').then(() => giveBack(id, [[lineId, true, '1', pack]], { version })),
    ], () => untilWaiting('stock_materials', 2));

    expect(changed.statusCode).toBe(200);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      code: 'NOT_RETURNABLE',
      message: 'The Material Return cannot be saved: lines[0].unit_id names a Unit that is not active on its Stock Material',
    });
    expect(res.json().problems).toEqual([{ field: 'lines[0].unit_id', message: 'lines[0].unit_id names a Unit that is not active on its Stock Material', code: 'INACTIVE_UNIT' }]);
  });

  it('L3: waits for a Material Correction of the Stock Material\'s name and then records the new name', async () => {
    const pack = await materials.unitNamed();
    const { stockMaterial, id, lineId, version } = await issuedLine('กระดาษ L3 ชื่อเดิม', pack);

    const [res] = await whileWriting(stockMaterialRenamed(stockMaterial, 'กระดาษ L3 ชื่อใหม่'), () => [giveBack(id, [[lineId, true, '1', ream]], { version })], () =>
      untilWaiting('stock_materials')
    );

    expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
    expect((await recordedFacts('material_return_history', 'material_return_id', res.json().material_return_id)).lines[0].stock_material).toEqual({ id: stockMaterial, name: 'กระดาษ L3 ชื่อใหม่' });
  });

  it('L4: waits for a Unit list rename and then records the new name of the Unit it came back in', async () => {
    const pack = await materials.unitNamed();
    const { id, lineId, version } = await issuedLine('กระดาษ L4', pack);

    const [res] = await whileWriting(unitRenamed(pack, 'ห่อ L4'), () => [giveBack(id, [[lineId, true, '5', pack]], { version })], () => untilWaiting('units', 1, 'FOR SHARE'));

    expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
    const [line] = (await recordedFacts('material_return_history', 'material_return_id', res.json().material_return_id)).lines;
    expect([line.unit, line.base_unit]).toEqual([
      { id: pack, name: 'ห่อ L4' },
      { id: ream, name: 'รีม' },
    ]);
  });

  it('L5: a Material Issue waits for a Material Correction of the Stock Material\'s name and then records the new name in its RECORDED entry (R2)', async () => {
    const pack = await materials.unitNamed();
    const { stockMaterial, id, itemId } = await allowed('กระดาษ L5 ชื่อเดิม', pack);
    const version = (await requestOf(id, officer)).version;

    const [res] = await whileWriting(stockMaterialRenamed(stockMaterial, 'กระดาษ L5 ชื่อใหม่'), () => [issue(id, [[itemId, stockMaterial, '1']], { version })], () =>
      untilWaiting('stock_materials')
    );

    expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
    expect((await recordedFacts('material_issue_history', 'material_issue_id', res.json().material_issue_id)).lines[0].stock_material).toEqual({ id: stockMaterial, name: 'กระดาษ L5 ชื่อใหม่' });
  });

  it('L5: a Material Issue waits for a Unit list rename and then records the new name of the Unit it handed over in', async () => {
    const pack = await materials.unitNamed();
    const { stockMaterial, id, itemId } = await allowed('กระดาษ L5 หน่วย', pack);
    const version = (await requestOf(id, officer)).version;

    const [res] = (await whileWriting(unitRenamed(pack, `ห่อ L5 ${pack.slice(0, 4)}`), () => [issue(id, [[itemId, stockMaterial, '10', pack]], { version })], () =>
      untilWaiting('units', 1, 'FOR SHARE')
    )) as Answer[];

    expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
    const [line] = (await recordedFacts('material_issue_history', 'material_issue_id', res.json().material_issue_id)).lines;
    expect(line.unit).toEqual({ id: pack, name: `ห่อ L5 ${pack.slice(0, 4)}` });
  });
});
