import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { lockHelpers, type LockedTable } from './support/lock-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialIssueHelpers } from './support/material-issue-helpers.ts';
import { materialReceiptHelpers } from './support/material-receipt-helpers.ts';
import { materialRequestHelpers } from './support/material-request-helpers.ts';
import { materialReturnHelpers } from './support/material-return-helpers.ts';
import { openingBalanceHelpers } from './support/opening-balance-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';

const DAY = 86_400_000;

// F013-T4 (#336): the order of a Material Return void against each write that changes a fact it reads under its locks,
// and of each write whose rule reads a fact the void changes (#332 P5; start decision lock plan L1–L11, comment
// 7671914792). Each test holds a row lock or another write's own statement, queues the first write and then the second
// behind it on independent connections, and expects the second to read what the first committed, at the version that
// write leaves. SQ4 exempts the void's stock rule against the other stock writes ("No pair").
describe('Material Return void order (Seam A - F013-T4)', () => {
  let api: ApiHarness;
  let requester: Actor;
  let officer: Actor;
  let readonly: Actor;
  let ream: string;
  const clock = () => new Date(Date.now() + 10 * DAY);
  const today = () => bangkokDate(clock());
  const daysBefore = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) - days * DAY).toISOString().slice(0, 10);

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const { item, created, requestOf, allow } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
  const { requestableIn, add } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));
  const receipts = materialReceiptHelpers(() => ({ api, officer, reader: readonly }));
  const openingBalances = openingBalanceHelpers(() => ({ api, officer, reader: readonly }));
  const { issue, issued } = materialIssueHelpers(() => ({ api, officer, issueDate: today() }));
  const { giveBack, givenBack, returnContextOf, takeBack, takenBack, materialReturnOf, voidReturn } = materialReturnHelpers(() => ({ api, officer, returnDate: today() }));
  const { whileHolding, whileWriting, untilWaiting } = lockHelpers(() => ({ api }));

  type Answer = { statusCode: number; json: () => any };

  const inReams = (name?: string) => materials.created({ ...(name === undefined ? {} : { name }), base_unit: { unit_id: ream, whole_number_only: false } });

  // The Material Issue, not yet sent, of `quantity` รีม of `stockMaterial` through a Material Request allowed in full.
  const issuing = async (stockMaterial: string, quantity: string): Promise<() => Promise<Answer>> => {
    const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
    expect((await add(requestable, stockMaterial)).statusCode).toBe(200);
    const { material_request_id: id } = await created([item(requestable, quantity)]);
    const [requestedItem] = (await requestOf(id)).requested_items.map(({ id: itemId }: any) => itemId) as string[];
    expect((await allow(id, requestedItem, [[stockMaterial, quantity]])).statusCode).toBe(200);
    const { version } = await requestOf(id);
    return () => issue(id, [[requestedItem, stockMaterial, quantity]], { version });
  };

  // Runs `first` while `table`'s row `id` is held locked, then `second` queued behind it: once the hold goes, `first`
  // commits and `second` reads what it left.
  const inTurn = (table: LockedTable, id: string, first: () => Promise<Answer>, second: () => Promise<Answer>) =>
    whileHolding(table, id, () => [first(), untilWaiting(table).then(second)], () => untilWaiting(table, 2));

  // The facts of a Material Return's VOIDED history entry of `version`.
  const voidedFacts = async (id: string, version: number) =>
    (await api.pool.query(`SELECT facts FROM material_return_history WHERE material_return_id = $1 AND kind = 'VOIDED' AND version = $2`, [id, version])).rows[0].facts;

  // What a Material Correction of the name writes (F008-T5), and a Unit list rename (F009-T5), held uncommitted.
  const stockMaterialRenamed = (id: string, name: string) => ({ sql: 'UPDATE stock_materials SET name = $2, version = version + 1 WHERE id = $1', params: [id, name] });
  const unitRenamed = (id: string, name: string) => ({ sql: 'UPDATE units SET name = $2, version = version + 1 WHERE id = $1', params: [id, name] });

  // A Material Return without a Material Request of a Usable and an Unusable line of `stockMaterial`: its id and lines.
  const twoLines = async (stockMaterial: string) => {
    const { material_return_id: id } = await takenBack('คืนจากงานก่อนใช้ระบบ', [[stockMaterial, true, '2', ream], [stockMaterial, false, '1', ream]]);
    return { id, lines: (await materialReturnOf(id)).lines.map(({ id: lineId }: any) => lineId as string) as string[] };
  };

  beforeAll(async () => {
    api = await startApiHarness({ clock });
    requester = await api.actor('requester_return_void_order', 'REQUESTER');
    officer = await api.actor('officer_return_void_order', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_return_void_order', 'READ_ONLY');
    ream = await materials.unitNamed('รีม');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  describe('a void behind a void of the same Material Return (L1–L3)', () => {
    it('L1: waits for a void of another line and then refuses the version it read as stale', async () => {
      const { id, lines } = await twoLines(await inReams());

      const [first, second] = await inTurn('material_returns', id, () => voidReturn(id, { lineIds: [lines[0]], version: 1 }), () => voidReturn(id, { lineIds: [lines[1]], version: 1 }));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      expect(second.statusCode).toBe(409);
      expect(second.json()).toMatchObject({ code: 'STALE_BEFORE_CONFLICT', message: 'The Material Return changed since it was read', current_values: { version: 2 } });
    });

    it('L2: waits for a whole void and then refuses it as voided at the version that void leaves', async () => {
      const { id } = await twoLines(await inReams());

      const [first, second] = await inTurn('material_returns', id, () => voidReturn(id, { version: 1 }), () => voidReturn(id, { version: 2 }));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      expect(second.statusCode).toBe(409);
      expect(second.json()).toMatchObject({ code: 'VOIDED', message: 'The Material Return is voided: it cannot be voided again', current_values: { version: 2 } });
    });

    it('L3: waits for a void of a line and then refuses that line as voided at the version that void leaves', async () => {
      const { id, lines } = await twoLines(await inReams());

      const [first, second] = await inTurn('material_returns', id, () => voidReturn(id, { lineIds: [lines[1]], version: 1 }), () => voidReturn(id, { lineIds: [lines[1]], version: 2 }));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      expect(second.statusCode).toBe(409);
      expect(second.json()).toMatchObject({ code: 'VOIDED', message: 'line_ids[0] is a voided Return Line: it cannot be voided again', current_values: { version: 2 } });
    });
  });

  describe('Current Stock (L4–L6)', () => {
    it('L4: a void waits for a Material Issue of the same Stock Material and then is refused with the stock it left', async () => {
      const stockMaterial = await inReams();
      const { id } = await twoLines(stockMaterial);
      await receipts.received([receipts.line(stockMaterial, ream, '6')]);
      const issuedNow = await issuing(stockMaterial, '7');
      const name = (await materials.materialOf(stockMaterial)).name as string;

      const [first, res] = await inTurn('stock_materials', stockMaterial, issuedNow, () => voidReturn(id, { version: 1 }));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(201);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({
        code: 'INSUFFICIENT_STOCK',
        message: `The write would leave Current Stock below nothing: ${name} short by 1 รีม`,
      });
      expect(res.json().shortfalls).toEqual([{ stock_material_id: stockMaterial, name, current_stock: '1', taken: '2', shortfall: '1', base_unit: { unit_id: ream, name: 'รีม' } }]);
    });

    it('L5: a void waits for a Material Return putting stock back and then takes back what that return added', async () => {
      const stockMaterial = await inReams();
      const { id } = await twoLines(stockMaterial);
      await (await issuing(stockMaterial, '2'))().then((res) => expect(res.statusCode).toBe(201));
      expect((await materials.materialOf(stockMaterial)).current_stock).toBe('0');

      const [first, res] = await inTurn('stock_materials', stockMaterial, () => takeBack('คืนจากงานก่อนใช้ระบบ', [[stockMaterial, true, '2', ream]]), () => voidReturn(id, { version: 1 }));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(201);
      expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
      expect((await materials.materialOf(stockMaterial)).current_stock).toBe('0');
    });

    it('L6: a Material Issue waits for a void of the same Stock Material and then is refused with the stock the void left', async () => {
      const stockMaterial = await inReams();
      const { id } = await twoLines(stockMaterial);
      await receipts.received([receipts.line(stockMaterial, ream, '1')]);
      const issuedNow = await issuing(stockMaterial, '3');

      const [first, res] = await inTurn('stock_materials', stockMaterial, () => voidReturn(id, { version: 1 }), issuedNow);

      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({
        code: 'NOT_ISSUABLE',
        message: 'The Material Issue cannot be saved: lines[0].quantity takes more than the Current Stock of 1 รีม, short by 2 รีม',
      });
      expect(res.json().problems).toEqual([
        expect.objectContaining({ field: 'lines[0].quantity', current_stock: '1', shortfall: '2', base_unit: { unit_id: ream, name: 'รีม' } }),
      ]);
    });
  });

  it('L7: a Material Return of the same Issue Line waits for a void and then takes back up to what the void gave back', async () => {
    const requestable = await requestableIn(ream);
    const stockMaterial = await materials.created({ base_unit: { unit_id: ream, whole_number_only: false } });
    expect((await add(requestable, stockMaterial)).statusCode).toBe(200);
    await receipts.received([receipts.line(stockMaterial, ream, '10')]);
    const { material_request_id: requestId } = await created([item(requestable, '4')]);
    const itemId = (await requestOf(requestId)).requested_items[0].id as string;
    expect((await allow(requestId, itemId, [[stockMaterial, '4']])).statusCode).toBe(200);
    await issued(requestId, [[itemId, stockMaterial, '4']]);
    const lineId = (await returnContextOf(requestId)).issue_lines[0].id as string;
    const { material_return_id: id } = await givenBack(requestId, [[lineId, true, '4', ream]]);
    const version = (await requestOf(requestId, officer)).version as number;

    const [first, res] = await inTurn('material_requests', requestId, () => voidReturn(id, { version: 1 }), () => giveBack(requestId, [[lineId, false, '4', ream]], { version: version + 1 }));

    expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
    expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
    expect((await requestOf(requestId, officer)).requested_items[0].returned_quantity).toBe('4');
  });

  describe('a void behind a rename of a name its history records (L8–L9)', () => {
    it('L8: waits for a Material Correction of the Stock Material\'s name and then records the new name', async () => {
      const stockMaterial = await inReams('กระดาษ ยกเลิก L8 ชื่อเดิม');
      const { id } = await twoLines(stockMaterial);

      const [res] = await whileWriting(stockMaterialRenamed(stockMaterial, 'กระดาษ ยกเลิก L8 ชื่อใหม่'), () => [voidReturn(id, { version: 1 })], () => untilWaiting('stock_materials'));

      expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
      expect((await voidedFacts(id, 2)).lines.map(({ stock_material }: any) => stock_material)).toEqual([
        { id: stockMaterial, name: 'กระดาษ ยกเลิก L8 ชื่อใหม่' },
        { id: stockMaterial, name: 'กระดาษ ยกเลิก L8 ชื่อใหม่' },
      ]);
    });

    it('L9: waits for a Unit list rename and then records the new name of the Unit it came back in', async () => {
      const pack = await materials.unitNamed();
      const stockMaterial = await materials.created({ base_unit: { unit_id: ream, whole_number_only: false }, alternate_units: [{ unit_id: pack, conversion_factor: '0.5', whole_number_only: false }] });
      const { material_return_id: id } = await takenBack('คืนจากงานก่อนใช้ระบบ', [[stockMaterial, false, '3', pack]]);

      const [res] = await whileWriting(unitRenamed(pack, 'ห่อ ยกเลิก L9'), () => [voidReturn(id, { version: 1 })], () => untilWaiting('units', 1, 'FOR SHARE'));

      expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
      const [line] = (await voidedFacts(id, 2)).lines;
      expect([line.unit, line.base_unit]).toEqual([
        { id: pack, name: 'ห่อ ยกเลิก L9' },
        { id: ream, name: 'รีม' },
      ]);
    });
  });

  describe('an Opening Balance write behind a void that releases its Stock Material (L10–L11)', () => {
    it('L10: an Opening Balance confirmation waits for a void of the Return Line naming its Stock Material and then confirms it', async () => {
      const stockMaterial = await inReams();
      const { material_return_id: id } = await takenBack('คืนจากงานก่อนใช้ระบบ', [[stockMaterial, false, '1', ream]]);
      const draft = await openingBalances.draft(openingBalances.complete([openingBalances.line(stockMaterial, ream, '4')]));

      const [first, res] = await inTurn('stock_materials', stockMaterial, () => voidReturn(id, { version: 1 }), () => openingBalances.confirm(draft, 1));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
    });

    it('L11: an Opening Balance correction moving the As-of Date onto the Material Return Date waits for its void and then corrects it', async () => {
      const stockMaterial = await inReams();
      const balance = await openingBalances.confirmed([openingBalances.line(stockMaterial, ream, '10')]);
      const returnDate = daysBefore(today(), 1);
      const { material_return_id: id } = await takenBack('คืนจากงานก่อนใช้ระบบ', [[stockMaterial, false, '1', ream]], { returnDate });
      const correction = openingBalances.correctionAsRead(await openingBalances.openingBalanceOf(balance.id));
      correction.as_of_date = returnDate;
      const refused = await openingBalances.correct(balance.id, correction);
      expect(refused.statusCode).toBe(409);

      const [first, res] = await inTurn('stock_materials', stockMaterial, () => voidReturn(id, { version: 1 }), () => openingBalances.correct(balance.id, correction));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
    });
  });
});
