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
import { replacementHelpers } from './support/replacement-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';

const DAY = 86_400_000;

// F013-T5 (#337): the order of a Replacement and its void against each write that changes a rule they read under their
// locks (start decision 7676604337, lock plan L1–L18; P5): the write that holds the lock first commits, and the other
// reads what it left. The Opening Balance pairs L19–L22 are in opening-balance-replacement-holder-order.test.ts; L23
// pins the void's own lock order.
describe('Replacement order (Seam A - F013-T5)', () => {
  let api: ApiHarness;
  let requester: Actor;
  let officer: Actor;
  let readonly: Actor;
  let ream: string;
  const clock = () => new Date(Date.now() + 10 * DAY);
  const today = () => bangkokDate(clock());

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const { item, created, requestOf, allow } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
  const { requestableIn, add, end } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));
  const receipts = materialReceiptHelpers(() => ({ api, officer, reader: readonly }));
  const openingBalances = openingBalanceHelpers(() => ({ api, officer, reader: readonly }));
  const { issue, issued } = materialIssueHelpers(() => ({ api, officer, issueDate: today() }));
  const { giveBack, givenBack, returnContextOf, voidReturn } = materialReturnHelpers(() => ({ api, officer, returnDate: today() }));
  const { replace, replaced, replacementOf, voidReplacement } = replacementHelpers(() => ({ api, officer, replacementDate: today() }));
  const { whileHolding, whileWriting, untilWaiting } = lockHelpers(() => ({ api }));

  type Answer = { statusCode: number; json: () => any };

  // A Stock Material named `name`, counted in รีม with the Alternate Unit `pack` at half a รีม when given, a Compatible
  // Stock Material of `requestable`, with `stock` รีม received unless null: its id.
  const stocked = async (requestable: string, stock: string | null, { name, pack }: { name?: string; pack?: string } = {}) => {
    const stockMaterial = await materials.created({
      ...(name === undefined ? {} : { name }),
      base_unit: { unit_id: ream, whole_number_only: false },
      ...(pack === undefined ? {} : { alternate_units: [{ unit_id: pack, conversion_factor: '0.5', whole_number_only: false }] }),
    });
    expect((await add(requestable, stockMaterial)).statusCode).toBe(200);
    if (stock !== null) {
      await receipts.received([receipts.line(stockMaterial, ream, stock)]);
    }
    return stockMaterial;
  };

  // A Material Request of `asked` รีม of `requestable` handed over in full from `stockMaterial`, and a Material Return of
  // `unusable` of it ใช้ต่อไม่ได้: its id, the Requested Item's, the Material Return's, its line's and the Material
  // Request's version.
  const returnedUnusable = async (requestable: string, stockMaterial: string, asked: string, unusable: string) => {
    const { material_request_id: id } = await created([item(requestable, asked)]);
    const itemId = (await requestOf(id)).requested_items[0].id as string;
    expect((await allow(id, itemId, [[stockMaterial, asked]])).statusCode).toBe(200);
    await issued(id, [[itemId, stockMaterial, asked]]);
    const issueLineId = (await returnContextOf(id)).issue_lines[0].id as string;
    const { material_return_id: returnId } = await givenBack(id, [[issueLineId, false, unusable, ream]]);
    const returnLineId = (await api.get(officer, `/material-returns/${returnId}`)).json().lines[0].id as string;
    return { id, itemId, issueLineId, returnId, returnLineId, version: (await requestOf(id, officer)).version as number };
  };

  // A Material Issue of `quantity` รีม of `stockMaterial` on a Material Request of its own, ready to send.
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

  // As `inTurn` on the Material Return `id`, with a void of it first and a Replacement second: the void waits FOR UPDATE,
  // and the Replacement FOR SHARE behind it, before its Material Request (decision on the L17 deadlock).
  const replacedAfterVoid = (id: string, voided: () => Promise<Answer>, replacement: () => Promise<Answer>) =>
    whileHolding('material_returns', id, () => [voided(), untilWaiting('material_returns').then(replacement)], () => untilWaiting('material_returns', 1, 'FOR SHARE'));

  // The facts of a Replacement's history entry of `kind` and `version`.
  const factsOf = async (id: string, kind: 'RECORDED' | 'VOIDED', version: number) =>
    (await api.pool.query(`SELECT facts FROM replacement_history WHERE replacement_id = $1 AND kind = $2 AND version = $3`, [id, kind, version])).rows[0].facts;

  // What a Material Correction of the name writes (F008-T5), and a Unit list rename (F009-T5), held uncommitted.
  const stockMaterialRenamed = (id: string, name: string) => ({ sql: 'UPDATE stock_materials SET name = $2, version = version + 1 WHERE id = $1', params: [id, name] });
  const unitRenamed = (id: string, name: string) => ({ sql: 'UPDATE units SET name = $2, version = version + 1 WHERE id = $1', params: [id, name] });

  beforeAll(async () => {
    api = await startApiHarness({ clock });
    requester = await api.actor('requester_replacement_order', 'REQUESTER');
    officer = await api.actor('officer_replacement_order', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_replacement_order', 'READ_ONLY');
    ream = await materials.unitNamed('รีม');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  describe('A Replacement waits for (P5)', () => {
    it('L1: another Replacement of the same Return Line, and then refuses what passes the Replaceable it left', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id, returnId, returnLineId, version } = await returnedUnusable(requestable, stockMaterial, '4', '3');

      const [first, second] = await inTurn(
        'material_requests',
        id,
        () => replace(returnId, [[returnLineId, stockMaterial, '2', ream]], { version }),
        () => replace(returnId, [[returnLineId, stockMaterial, '2', ream]], { version: version + 1 })
      );

      expect(first.statusCode, JSON.stringify(first.json())).toBe(201);
      expect(second.statusCode).toBe(409);
      expect(second.json()).toMatchObject({ code: 'NOT_REPLACEABLE', message: expect.stringMatching(/^The Replacement cannot be saved: lines\[0\]\.quantity .* beyond its replaceable of 1 รีม$/) });
      expect(second.json().problems).toEqual([expect.objectContaining({ field: 'lines[0].quantity', material_return_line_id: returnLineId, replaceable: '1' })]);
      expect((await requestOf(id, officer)).requested_items[0].replaced_quantity).toBe('2');
    });

    it('L2: a void of a Replacement Line naming the Return Line, and then takes up to what the void gave back', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id, returnId, returnLineId } = await returnedUnusable(requestable, stockMaterial, '4', '2');
      const { replacement_id: replacementId } = await replaced(returnId, [[returnLineId, stockMaterial, '2', ream]]);
      const version = (await requestOf(id, officer)).version as number;

      const [voided, res] = await inTurn(
        'material_requests',
        id,
        () => voidReplacement(replacementId, { version: 1 }),
        () => replace(returnId, [[returnLineId, stockMaterial, '2', ream]], { version: version + 1 })
      );

      expect(voided.statusCode, JSON.stringify(voided.json())).toBe(200);
      expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
      expect((await requestOf(id, officer)).requested_items[0].replaced_quantity).toBe('2');
    });

    it('L3: a void of its Return Line, and then refuses that line as voided', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id, issueLineId, version } = await returnedUnusable(requestable, stockMaterial, '4', '1');
      // A Material Return of a Usable and an Unusable line, so the void of the Unusable one leaves it in effect.
      const { material_return_id: twoLines } = await givenBack(id, [
        [issueLineId, true, '1', ream],
        [issueLineId, false, '1', ream],
      ]);
      const [, unusable] = (await api.get(officer, `/material-returns/${twoLines}`)).json().lines.map(({ id: lineId }: any) => lineId as string);
      const atVersion = (await requestOf(id, officer)).version as number;
      expect(atVersion).toBe(version + 1);

      const [voided, res] = await replacedAfterVoid(
        twoLines,
        () => voidReturn(twoLines, { lineIds: [unusable], version: 1 }),
        () => replace(twoLines, [[unusable, stockMaterial, '1', ream]], { version: atVersion + 1 })
      );

      expect(voided.statusCode, JSON.stringify(voided.json())).toBe(200);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'NOT_REPLACEABLE', message: 'The Replacement cannot be saved: lines[0].material_return_line_id is a voided Return Line' });
      expect(res.json().problems).toEqual([{ field: 'lines[0].material_return_line_id', message: 'lines[0].material_return_line_id is a voided Return Line', code: 'VOIDED_RETURN_LINE' }]);
    });

    it('L4: a whole void of its Material Return, and then refuses it as voided', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { returnId, returnLineId, version } = await returnedUnusable(requestable, stockMaterial, '4', '1');
      const returnNumber = (await api.get(officer, `/material-returns/${returnId}`)).json().return_number;

      const [voided, res] = await replacedAfterVoid(
        returnId,
        () => voidReturn(returnId, { version: 1 }),
        () => replace(returnId, [[returnLineId, stockMaterial, '1', ream]], { version: version + 1 })
      );

      expect(voided.statusCode, JSON.stringify(voided.json())).toBe(200);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({
        code: 'NOT_REPLACEABLE',
        message: `The Replacement cannot be saved: Material Return ${returnNumber} is voided: nothing is replaced from it; lines[0].material_return_line_id is a voided Return Line`,
      });
      expect(res.json().problems).toEqual([
        { field: 'material_return_id', message: `Material Return ${returnNumber} is voided: nothing is replaced from it`, code: 'MATERIAL_RETURN_VOIDED' },
        { field: 'lines[0].material_return_line_id', message: 'lines[0].material_return_line_id is a voided Return Line', code: 'VOIDED_RETURN_LINE' },
      ]);
    });

    it('L5: a Material Issue of the same Stock Material, and then is refused with the stock it left', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '5');
      const { returnId, returnLineId, version } = await returnedUnusable(requestable, stockMaterial, '2', '2');
      const issuedNow = await issuing(stockMaterial, '2');
      const name = (await materials.materialOf(stockMaterial)).name as string;

      const [first, res] = await inTurn('stock_materials', stockMaterial, issuedNow, () => replace(returnId, [[returnLineId, stockMaterial, '2', ream]], { version }));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(201);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'INSUFFICIENT_STOCK', message: `The write would leave Current Stock below nothing: ${name} short by 1 รีม` });
      expect(res.json().shortfalls).toEqual([{ stock_material_id: stockMaterial, name, current_stock: '1', taken: '2', shortfall: '1', base_unit: { unit_id: ream, name: 'รีม' } }]);
    });

    it('L6: the end of the Compatible Stock Material, and then refuses it', async () => {
      const requestable = await requestableIn(ream);
      const returnedMaterial = await stocked(requestable, '10');
      const compatible = await stocked(requestable, '10');
      const { returnId, returnLineId, version } = await returnedUnusable(requestable, returnedMaterial, '2', '1');

      const [ended, res] = await whileHolding(
        'requestable_materials',
        requestable,
        () => [end(requestable, compatible), untilWaiting('requestable_materials').then(() => replace(returnId, [[returnLineId, compatible, '1', ream]], { version }))],
        () => untilWaiting('requestable_materials', 1, 'FOR SHARE')
      );

      expect(ended.statusCode, JSON.stringify(ended.json())).toBe(200);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({
        code: 'NOT_REPLACEABLE',
        message:
          'The Replacement cannot be saved: lines[0].stock_material_id is neither the Stock Material that came back nor a current Compatible Stock Material of the Requestable Material',
      });
      expect(res.json().problems).toEqual([
        {
          field: 'lines[0].stock_material_id',
          message: 'lines[0].stock_material_id is neither the Stock Material that came back nor a current Compatible Stock Material of the Requestable Material',
          code: 'NEITHER_RETURNED_NOR_COMPATIBLE_STOCK_MATERIAL',
        },
      ]);
    });

    it('L7: a Units write making the Unit Inactive, and then refuses the line in it', async () => {
      const pack = await materials.unitNamed();
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10', { pack });
      const { returnId, returnLineId, version } = await returnedUnusable(requestable, stockMaterial, '2', '1');
      const units = materials.unitsAsRead(await materials.materialOf(stockMaterial));
      const write = { ...units, alternate_units: units.alternate_units.map((unit: any) => (unit.unit_id === pack ? { ...unit, is_active: false } : unit)) };

      const [changed, res] = await inTurn('stock_materials', stockMaterial, () => materials.replaceUnits(stockMaterial, write), () => replace(returnId, [[returnLineId, stockMaterial, '1', pack]], { version }));

      expect(changed.statusCode).toBe(200);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({
        code: 'NOT_REPLACEABLE',
        message: 'The Replacement cannot be saved: lines[0].unit_id names a Unit that is not active on its Stock Material',
      });
      expect(res.json().problems).toEqual([{ field: 'lines[0].unit_id', message: 'lines[0].unit_id names a Unit that is not active on its Stock Material', code: 'INACTIVE_UNIT' }]);
    });

    it('L8: a Material Return recorded on its Material Request, and then refuses the version it read as stale', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id, issueLineId, returnId, returnLineId, version } = await returnedUnusable(requestable, stockMaterial, '4', '1');

      const [first, res] = await inTurn('material_requests', id, () => giveBack(id, [[issueLineId, true, '1', ream]], { version }), () => replace(returnId, [[returnLineId, stockMaterial, '1', ream]], { version }));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(201);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({
        code: 'STALE_BEFORE_CONFLICT',
        message: 'The Material Request changed since it was read',
        current_values: { version: version + 1 },
        expected_values: { version },
      });
    });

    it('L9: an Opening Balance confirmation of the Stock Material, and then refuses a date on its As-of Date', async () => {
      const requestable = await requestableIn(ream);
      const returnedMaterial = await stocked(requestable, '10');
      const opened = await stocked(requestable, null);
      const { returnId, returnLineId, version } = await returnedUnusable(requestable, returnedMaterial, '2', '1');
      const draft = await openingBalances.draft(openingBalances.complete([openingBalances.line(opened, ream, '10')], { as_of_date: today() }));

      const [confirmed, res] = await inTurn('stock_materials', opened, () => openingBalances.confirm(draft, 1), () => replace(returnId, [[returnLineId, opened, '1', ream]], { version }));

      expect(confirmed.statusCode, JSON.stringify(confirmed.json())).toBe(200);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'NOT_REPLACEABLE', message: expect.stringMatching(new RegExp(`^The Replacement cannot be saved: .* is as of ${today()}: replacement_date must be after it$`)) });
      expect(res.json().problems).toEqual([expect.objectContaining({ field: 'lines[0].stock_material_id', in_effect_opening_balance: expect.objectContaining({ opening_balance_id: draft, as_of_date: today() }) })]);
    });

    it('L10: a Material Correction of the Stock Material\'s name, and then records the new name', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10', { name: 'กระดาษ ทดแทน L10 ชื่อเดิม' });
      const { returnId, returnLineId, version } = await returnedUnusable(requestable, stockMaterial, '2', '1');

      const [res] = await whileWriting(stockMaterialRenamed(stockMaterial, 'กระดาษ ทดแทน L10 ชื่อใหม่'), () => [replace(returnId, [[returnLineId, stockMaterial, '1', ream]], { version })], () =>
        untilWaiting('stock_materials')
      );

      expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
      expect((await factsOf(res.json().replacement_id, 'RECORDED', 1)).lines[0].stock_material).toEqual({ id: stockMaterial, name: 'กระดาษ ทดแทน L10 ชื่อใหม่' });
    });

    it('L11: a Unit list rename, and then records the new name of the Unit it was handed out in', async () => {
      const pack = await materials.unitNamed();
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10', { pack });
      const { returnId, returnLineId, version } = await returnedUnusable(requestable, stockMaterial, '2', '1');

      const [res] = await whileWriting(unitRenamed(pack, 'ห่อ ทดแทน L11'), () => [replace(returnId, [[returnLineId, stockMaterial, '2', pack]], { version })], () => untilWaiting('units', 1, 'FOR SHARE'));

      expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
      const [line] = (await factsOf(res.json().replacement_id, 'RECORDED', 1)).lines;
      expect([line.unit, line.base_unit]).toEqual([
        { id: pack, name: 'ห่อ ทดแทน L11' },
        { id: ream, name: 'รีม' },
      ]);
    });
  });

  describe('A Replacement void waits for (P5)', () => {
    // A Replacement of two lines, each of 1 รีม of its own Stock Material, in place of 2 รีม come back ใช้ต่อไม่ได้: its
    // id, its lines' and the Stock Materials'.
    const twoLines = async (pack?: string) => {
      const requestable = await requestableIn(ream);
      const stockMaterials = [await stocked(requestable, '10', { pack, name: `กระดาษ ทดแทน ${Math.random().toString(36).slice(2, 8)}` }), await stocked(requestable, '10')];
      const { returnId, returnLineId } = await returnedUnusable(requestable, stockMaterials[0], '3', '2');
      const { replacement_id: id } = await replaced(returnId, [
        [returnLineId, stockMaterials[0], '1', ream],
        [returnLineId, stockMaterials[1], '1', ream],
      ]);
      return { id, stockMaterials, lines: (await replacementOf(id)).lines.map(({ id: lineId }: any) => lineId as string) as string[] };
    };

    it('L12: a void of another line, and then refuses the version it read as stale', async () => {
      const { id, lines } = await twoLines();

      const [first, second] = await inTurn('replacements', id, () => voidReplacement(id, { lineIds: [lines[0]], version: 1 }), () => voidReplacement(id, { lineIds: [lines[1]], version: 1 }));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      expect(second.statusCode).toBe(409);
      expect(second.json()).toMatchObject({ code: 'STALE_BEFORE_CONFLICT', message: 'The Replacement changed since it was read', current_values: { version: 2 } });
    });

    it('L13: a whole void, and then refuses it as voided at the version that void leaves', async () => {
      const { id } = await twoLines();

      const [first, second] = await inTurn('replacements', id, () => voidReplacement(id, { version: 1 }), () => voidReplacement(id, { version: 2 }));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      expect(second.statusCode).toBe(409);
      expect(second.json()).toMatchObject({ code: 'VOIDED', message: 'The Replacement is voided: it cannot be voided again', current_values: { version: 2 } });
    });

    it('L14: a void of a line, and then refuses that line as voided at the version that void leaves', async () => {
      const { id, lines } = await twoLines();

      const [first, second] = await inTurn('replacements', id, () => voidReplacement(id, { lineIds: [lines[0]], version: 1 }), () => voidReplacement(id, { lineIds: [lines[0]], version: 2 }));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      expect(second.statusCode).toBe(409);
      expect(second.json()).toMatchObject({ code: 'VOIDED', message: 'line_ids[0] is a voided Replacement Line: it cannot be voided again', current_values: { version: 2 } });
    });

    it('L15: a Material Correction of a line\'s Stock Material name, and then records the new name', async () => {
      const { id, stockMaterials } = await twoLines();

      const [res] = await whileWriting(stockMaterialRenamed(stockMaterials[0], 'กระดาษ ทดแทน L15 ชื่อใหม่'), () => [voidReplacement(id, { version: 1 })], () => untilWaiting('stock_materials'));

      expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
      expect((await factsOf(id, 'VOIDED', 2)).lines[0].stock_material).toEqual({ id: stockMaterials[0], name: 'กระดาษ ทดแทน L15 ชื่อใหม่' });
    });

    it('L16: a Unit list rename, and then records the new name of the Unit a line was handed out in', async () => {
      const pack = await materials.unitNamed();
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10', { pack });
      const { returnId, returnLineId } = await returnedUnusable(requestable, stockMaterial, '2', '1');
      const { replacement_id: id } = await replaced(returnId, [[returnLineId, stockMaterial, '2', pack]]);

      const [res] = await whileWriting(unitRenamed(pack, 'ห่อ ทดแทน L16'), () => [voidReplacement(id, { version: 1 })], () => untilWaiting('units', 1, 'FOR SHARE'));

      expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
      expect((await factsOf(id, 'VOIDED', 2)).lines[0].unit).toEqual({ id: pack, name: 'ห่อ ทดแทน L16' });
    });

    // The void holds its Material Request while it waits on a Stock Material, so a Replacement of that Material Request
    // and Stock Material waits on the Material Request. Locked the other way, the void would hold the Stock Material
    // while the Replacement holds the Material Request: a deadlock (lock plan, the order a write takes its locks in).
    it('L23: a Replacement of its Material Request and Stock Material waits on the Material Request the void takes before its Stock Materials, and then refuses the version it read as stale', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id: requestId, returnId, returnLineId } = await returnedUnusable(requestable, stockMaterial, '3', '2');
      const { replacement_id: id } = await replaced(returnId, [[returnLineId, stockMaterial, '1', ream]]);
      const version = (await requestOf(requestId, officer)).version as number;

      const [voided, res] = await whileHolding(
        'stock_materials',
        stockMaterial,
        () => [voidReplacement(id, { version: 1 }), untilWaiting('stock_materials').then(() => replace(returnId, [[returnLineId, stockMaterial, '1', ream]], { version }))],
        () => untilWaiting('material_requests')
      );

      expect(voided.statusCode, JSON.stringify(voided.json())).toBe(200);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'STALE_BEFORE_CONFLICT', message: 'The Material Request changed since it was read', current_values: { version: version + 1 } });
    });
  });

  describe('A Material Return void waits for (R9, P5)', () => {
    it('L17: a Replacement naming its Unusable line, and then is refused as held by it', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id, returnId, returnLineId, version } = await returnedUnusable(requestable, stockMaterial, '2', '1');

      // The Replacement holds the Material Return FOR SHARE and waits on its Material Request; the void waits on the
      // Material Return. Before the decision this was a deadlock answered 500.
      const [first, res] = await whileHolding(
        'material_requests',
        id,
        () => [replace(returnId, [[returnLineId, stockMaterial, '1', ream]], { version }), untilWaiting('material_requests').then(() => voidReturn(returnId, { version: 1 }))],
        () => untilWaiting('material_returns')
      );

      expect(first.statusCode, JSON.stringify(first.json())).toBe(201);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({
        code: 'HELD_BY_LATER_RECORD',
        message: `The Material Return is held by later records: Replacement ${first.json().replacement_number}`,
        held_by: [first.json()],
      });
    });

    it('L18: a void of the Replacement holding its line, and then voids it', async () => {
      const requestable = await requestableIn(ream);
      const stockMaterial = await stocked(requestable, '10');
      const { id, returnId, returnLineId } = await returnedUnusable(requestable, stockMaterial, '2', '1');
      const { replacement_id: replacementId } = await replaced(returnId, [[returnLineId, stockMaterial, '1', ream]]);

      const [first, res] = await inTurn('material_requests', id, () => voidReplacement(replacementId, { version: 1 }), () => voidReturn(returnId, { version: 1 }));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
    });
  });
});
