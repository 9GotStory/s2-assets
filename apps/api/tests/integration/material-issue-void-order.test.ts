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

// F013-T6 (#338): the order of a Material Issue void against each write that changes a fact it reads under its locks,
// and of each write whose rule reads a fact the void changes (#332 P5; start decision lock plan L1–L16, comment
// 7877819835). Each test holds a row lock or another write's own statement, queues the first write and then the second
// behind it on independent connections, and expects the second to read what the first committed, at the version that
// write leaves. SQ7 exempts the void's stock rule against the other stock writes ("No pair"); L9 pins its Stock
// Material lock.
describe('Material Issue void order (Seam A - F013-T6)', () => {
  let api: ApiHarness;
  let requester: Actor;
  let officer: Actor;
  let readonly: Actor;
  let ream: string;
  const clock = () => new Date(Date.now() + 10 * DAY);
  const today = () => bangkokDate(clock());

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const { item, created, requestOf, allow, cancelItem, cancelRequest, reviseAllow } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
  const { requestableIn, add } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));
  const receipts = materialReceiptHelpers(() => ({ api, officer, reader: readonly }));
  const openingBalances = openingBalanceHelpers(() => ({ api, officer, reader: readonly }));
  const { issue, issued, voidIssue } = materialIssueHelpers(() => ({ api, officer, issueDate: today() }));
  const { giveBack, givenBack, returnContextOf, takenBack, voidReturn } = materialReturnHelpers(() => ({ api, officer, returnDate: today() }));
  const { whileHolding, whileWriting, untilWaiting } = lockHelpers(() => ({ api }));

  type Answer = { statusCode: number; json: () => any };

  const inReams = (name?: string) => materials.created({ ...(name === undefined ? {} : { name }), base_unit: { unit_id: ream, whole_number_only: false } });

  // A Material Request of one Requested Item asking for `asked` รีม, ให้จ่าย in full from `stockMaterial`, which is
  // added as its Compatible Stock Material: its id and the Requested Item's.
  const allowedFor = async (stockMaterial: string, asked: string) => {
    const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
    expect((await add(requestable, stockMaterial)).statusCode).toBe(200);
    const { material_request_id: id } = await created([item(requestable, asked)]);
    const itemId = (await requestOf(id)).requested_items[0].id as string;
    expect((await allow(id, itemId, [[stockMaterial, asked]])).statusCode).toBe(200);
    return { id, itemId };
  };

  // A Stock Material holding `stock` รีม, a Material Request of `asked` รีม from it, and a Material Issue of `quantity`
  // of it: the Stock Material, the Material Request, its Requested Item and the Material Issue.
  const handedOver = async (stock: string, asked: string, quantity: string) => {
    const stockMaterial = await inReams();
    await receipts.received([receipts.line(stockMaterial, ream, stock)]);
    const { id, itemId } = await allowedFor(stockMaterial, asked);
    const { material_issue_id: issueId } = await issued(id, [[itemId, stockMaterial, quantity]]);
    return { stockMaterial, id, itemId, issueId };
  };

  // A Material Issue of two Issue Lines, each 1 รีม of its own Requested Item: its id and its lines.
  const twoLines = async () => {
    const first = await inReams();
    const second = await inReams();
    await receipts.received([receipts.line(first, ream, '5'), receipts.line(second, ream, '5')]);
    const [a, b] = [await requestableIn(ream, undefined, { wholeNumberOnly: false }), await requestableIn(ream, undefined, { wholeNumberOnly: false })];
    expect((await add(a, first)).statusCode).toBe(200);
    expect((await add(b, second)).statusCode).toBe(200);
    const { material_request_id: requestId } = await created([item(a, '1'), item(b, '1')]);
    const items = (await requestOf(requestId)).requested_items.map(({ id }: any) => id as string) as string[];
    expect((await allow(requestId, items[0], [[first, '1']])).statusCode).toBe(200);
    expect((await allow(requestId, items[1], [[second, '1']])).statusCode).toBe(200);
    const { material_issue_id: id } = await issued(requestId, [
      [items[0], first, '1'],
      [items[1], second, '1'],
    ]);
    const lines = (await api.get(officer, `/material-issues/${id}`)).json().lines.map(({ id: lineId }: any) => lineId as string) as string[];
    return { id, lines };
  };

  // Runs `first` while `table`'s row `id` is held locked, then `second` queued behind it: once the hold goes, `first`
  // commits and `second` reads what it left.
  const inTurn = (table: LockedTable, id: string, first: () => Promise<Answer>, second: () => Promise<Answer>) =>
    whileHolding(table, id, () => [first(), untilWaiting(table).then(second)], () => untilWaiting(table, 2));

  // The facts of a Material Issue's VOIDED history entry of `version`.
  const voidedFacts = async (id: string, version: number) =>
    (await api.pool.query(`SELECT facts FROM material_issue_history WHERE material_issue_id = $1 AND kind = 'VOIDED' AND version = $2`, [id, version])).rows[0].facts;

  // What a Material Correction of the name writes (F008-T5), and a Unit list rename (F009-T5), held uncommitted.
  const stockMaterialRenamed = (id: string, name: string) => ({ sql: 'UPDATE stock_materials SET name = $2, version = version + 1 WHERE id = $1', params: [id, name] });
  const unitRenamed = (id: string, name: string) => ({ sql: 'UPDATE units SET name = $2, version = version + 1 WHERE id = $1', params: [id, name] });

  const versionOf = async (requestId: string) => (await requestOf(requestId, officer)).version as number;

  beforeAll(async () => {
    api = await startApiHarness({ clock });
    requester = await api.actor('requester_issue_void_order', 'REQUESTER');
    officer = await api.actor('officer_issue_void_order', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_issue_void_order', 'READ_ONLY');
    ream = await materials.unitNamed('รีม');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  describe('a void behind a void of the same Material Issue (L1–L3)', () => {
    it('L1: waits for a void of another line and then refuses the version it read as stale', async () => {
      const { id, lines } = await twoLines();

      const [first, second] = await inTurn('material_issues', id, () => voidIssue(id, { lineIds: [lines[0]], version: 1 }), () => voidIssue(id, { lineIds: [lines[1]], version: 1 }));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      expect(second.statusCode).toBe(409);
      expect(second.json()).toMatchObject({ code: 'STALE_BEFORE_CONFLICT', message: 'The Material Issue changed since it was read', current_values: { version: 2 } });
    });

    it('L2: waits for a whole void and then refuses it as voided at the version that void leaves', async () => {
      const { id } = await twoLines();

      const [first, second] = await inTurn('material_issues', id, () => voidIssue(id, { version: 1 }), () => voidIssue(id, { version: 2 }));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      expect(second.statusCode).toBe(409);
      expect(second.json()).toMatchObject({ code: 'VOIDED', message: 'The Material Issue is voided: it cannot be voided again', current_values: { version: 2 } });
    });

    it('L3: waits for a void of a line and then refuses that line as voided at the version that void leaves', async () => {
      const { id, lines } = await twoLines();

      const [first, second] = await inTurn('material_issues', id, () => voidIssue(id, { lineIds: [lines[1]], version: 1 }), () => voidIssue(id, { lineIds: [lines[1]], version: 2 }));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      expect(second.statusCode).toBe(409);
      expect(second.json()).toMatchObject({ code: 'VOIDED', message: 'line_ids[0] is a voided Issue Line: it cannot be voided again', current_values: { version: 2 } });
    });
  });

  describe('a void and a Material Return of its Issue Line, under the Material Request lock (L4, L5, L12)', () => {
    // A Material Request whose one Issue Line of 4 รีม is in effect: the Material Request, the Material Issue and the line.
    const returnable = async () => {
      const { id, issueId } = await handedOver('10', '4', '4');
      const lineId = (await returnContextOf(id)).issue_lines[0].id as string;
      return { id, issueId, lineId };
    };

    it('L4: a void waits for a Material Return of the Issue Line and then is refused as held by it', async () => {
      const { id, issueId, lineId } = await returnable();
      const version = await versionOf(id);

      const [first, res] = await inTurn('material_requests', id, () => giveBack(id, [[lineId, true, '1', ream]], { version }), () => voidIssue(issueId, { version: 1 }));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(201);
      const { material_return_id: returnId, return_number: returnNumber } = first.json();
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({
        code: 'HELD_BY_LATER_RECORD',
        message: `The Material Issue is held by later records: Material Return ${returnNumber}`,
        held_by: [{ material_return_id: returnId, return_number: returnNumber }],
      });
    });

    it('L5: a void waits for the void of the Material Return holding its Issue Line and then voids it', async () => {
      const { id, issueId, lineId } = await returnable();
      const { material_return_id: returnId } = await givenBack(id, [[lineId, true, '1', ream]]);

      const [first, res] = await inTurn('material_requests', id, () => voidReturn(returnId, { version: 1 }), () => voidIssue(issueId, { version: 1 }));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
      expect((await requestOf(id, officer)).requested_items[0]).toMatchObject({ state: 'ALLOWED', issued_quantity: '0' });
    });

    it('L12: a Material Return of the Issue Line waits for its void and then is refused NOT_RETURNABLE', async () => {
      const { id, issueId, lineId } = await returnable();
      const version = await versionOf(id);

      const [first, res] = await inTurn('material_requests', id, () => voidIssue(issueId, { version: 1 }), () => giveBack(id, [[lineId, true, '1', ream]], { version: version + 1 }));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({
        code: 'NOT_RETURNABLE',
        message: 'The Material Return cannot be saved: lines[0].material_issue_line_id is not an Issue Line in effect of this Material Request',
      });
    });
  });

  describe('a void behind a rename of a name its history records (L6–L7)', () => {
    it('L6: waits for a Material Correction of the Stock Material\'s name and then records the new name', async () => {
      const stockMaterial = await inReams('กระดาษ ยกเลิกจ่าย L6 ชื่อเดิม');
      await receipts.received([receipts.line(stockMaterial, ream, '5')]);
      const { id, itemId } = await allowedFor(stockMaterial, '1');
      const { material_issue_id: issueId } = await issued(id, [[itemId, stockMaterial, '1']]);

      const [res] = await whileWriting(stockMaterialRenamed(stockMaterial, 'กระดาษ ยกเลิกจ่าย L6 ชื่อใหม่'), () => [voidIssue(issueId, { version: 1 })], () => untilWaiting('stock_materials'));

      expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
      expect((await voidedFacts(issueId, 2)).lines.map(({ stock_material }: any) => stock_material)).toEqual([{ id: stockMaterial, name: 'กระดาษ ยกเลิกจ่าย L6 ชื่อใหม่' }]);
    });

    it('L7: waits for a Unit list rename and then records the new name of the Unit it was handed over in', async () => {
      const pack = await materials.unitNamed();
      const stockMaterial = await materials.created({ base_unit: { unit_id: ream, whole_number_only: false }, alternate_units: [{ unit_id: pack, conversion_factor: '2', whole_number_only: false }] });
      await receipts.received([receipts.line(stockMaterial, ream, '10')]);
      const { id, itemId } = await allowedFor(stockMaterial, '4');
      const { material_issue_id: issueId } = await issued(id, [[itemId, stockMaterial, '2', pack]]);

      const [res] = await whileWriting(unitRenamed(pack, 'ห่อ ยกเลิกจ่าย L7'), () => [voidIssue(issueId, { version: 1 })], () => untilWaiting('units', 1, 'FOR SHARE'));

      expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
      const [line] = (await voidedFacts(issueId, 2)).lines;
      expect([line.unit, line.base_unit]).toEqual([
        { id: pack, name: 'ห่อ ยกเลิกจ่าย L7' },
        { id: ream, name: 'รีม' },
      ]);
    });
  });

  describe('a Material Request write behind a void that changes its Issued Quantity (L8, L10, L11, L11b, L16)', () => {
    it('L8: a Material Issue of the same Requested Item waits for a void and then issues the Remaining-to-Issue it gave back', async () => {
      const { stockMaterial, id, itemId, issueId } = await handedOver('10', '5', '3');
      const version = await versionOf(id);

      const [first, res] = await inTurn('material_requests', id, () => voidIssue(issueId, { version: 1 }), () => issue(id, [[itemId, stockMaterial, '5']], { version: version + 1 }));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
      expect((await requestOf(id, officer)).requested_items[0]).toMatchObject({ state: 'ISSUE_COMPLETE', issued_quantity: '5' });
    });

    it('L10: a Decision Revision waits for a void and then goes below the Issued Quantity that void took off', async () => {
      const { stockMaterial, id, itemId, issueId } = await handedOver('10', '5', '3');
      const version = await versionOf(id);

      const [first, res] = await inTurn('material_requests', id, () => voidIssue(issueId, { version: 1 }), () => reviseAllow(id, itemId, [[stockMaterial, '2']], { version: version + 1 }));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
      expect((await requestOf(id, officer)).requested_items[0]).toMatchObject({ state: 'ALLOWED', remaining_to_issue: '2' });
    });

    it('L11: a Cancel of a Requested Item issued in full waits for a void of part of it and then Cancels the remainder the void gave back', async () => {
      const { stockMaterial, id, itemId } = await handedOver('10', '5', '3');
      const { material_issue_id: issueId } = await issued(id, [[itemId, stockMaterial, '2']]);
      const version = await versionOf(id);
      const refused = await cancelItem(id, itemId, { version });
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({ code: 'NOT_CANCELLABLE', message: 'The Requested Item is ISSUE_COMPLETE and cannot be Cancelled' });

      const [first, res] = await inTurn('material_requests', id, () => voidIssue(issueId, { version: 1 }), () => cancelItem(id, itemId, { version: version + 1 }));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
      expect((await requestOf(id, officer)).requested_items[0]).toMatchObject({ state: 'ISSUE_COMPLETE', is_remainder_cancelled: true, issued_quantity: '3', remaining_to_issue: '0' });
    });

    it('L11b: a Cancel of the Material Request waits for a void that gives back a Requested Item issued in full and then Cancels it', async () => {
      const { id, issueId } = await handedOver('10', '5', '5');
      const version = await versionOf(id);
      const refused = await cancelRequest(id, { version });
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({ code: 'NOT_CANCELLABLE', message: 'The Material Request has no Requested Item that can be Cancelled' });

      const [first, res] = await inTurn('material_requests', id, () => voidIssue(issueId, { version: 1 }), () => cancelRequest(id, { version: version + 1 }));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
      expect((await requestOf(id, officer)).state).toBe('CANCELLED');
    });

    it('L16: a Material Issue sent with the version read before a void is refused as stale', async () => {
      const { stockMaterial, id, itemId, issueId } = await handedOver('10', '5', '3');
      const version = await versionOf(id);
      expect((await voidIssue(issueId, { version: 1 })).statusCode).toBe(200);

      const res = await issue(id, [[itemId, stockMaterial, '1']], { version });

      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'STALE_BEFORE_CONFLICT', message: 'The Material Request changed since it was read', current_values: { version: version + 1 } });
    });
  });

  it('L9: a Material Issue of another Material Request waits for a void of the same Stock Material and then takes the stock it gave back', async () => {
    const { stockMaterial, issueId } = await handedOver('10', '10', '10');
    const other = await allowedFor(stockMaterial, '4');
    expect((await materials.materialOf(stockMaterial)).current_stock).toBe('0');
    const version = await versionOf(other.id);

    const [first, res] = await inTurn('stock_materials', stockMaterial, () => voidIssue(issueId, { version: 1 }), () => issue(other.id, [[other.itemId, stockMaterial, '4']], { version }));

    expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
    expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
    expect((await materials.materialOf(stockMaterial)).current_stock).toBe('6');
  });

  describe('an Opening Balance write behind a void that releases its Stock Material (L13–L15)', () => {
    // F013-T10 (#341): the Material Issue refuses the correction by the stock it handed over, no longer by holding the line.
    it('L13: an Opening Balance correction to less than the Material Issue handed over waits for its void and then corrects it', async () => {
      const stockMaterial = await inReams();
      const balance = await openingBalances.confirmed([openingBalances.line(stockMaterial, ream, '10')]);
      const { id, itemId } = await allowedFor(stockMaterial, '4');
      const { material_issue_id: issueId } = await issued(id, [[itemId, stockMaterial, '4']]);
      const correction = openingBalances.correctionAsRead(await openingBalances.openingBalanceOf(balance.id));
      correction.lines[0].quantity = '3';
      const { name } = await materials.materialOf(stockMaterial);
      expect((await openingBalances.correct(balance.id, correction)).json()).toMatchObject({
        statusCode: 409,
        code: 'INSUFFICIENT_STOCK',
        message: `The write would leave Current Stock below nothing: ${name} short by 1 รีม`,
      });

      const [first, res] = await inTurn('stock_materials', stockMaterial, () => voidIssue(issueId, { version: 1 }), () => openingBalances.correct(balance.id, correction));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
      expect((await materials.materialOf(stockMaterial)).current_stock).toBe('3');
    });

    it('L14: an Opening Balance correction moving the As-of Date onto the Issue Date waits for its void and then corrects it', async () => {
      const stockMaterial = await inReams();
      const balance = await openingBalances.confirmed([openingBalances.line(stockMaterial, ream, '10')]);
      const { id, itemId } = await allowedFor(stockMaterial, '1');
      const { material_issue_id: issueId } = await issued(id, [[itemId, stockMaterial, '1']]);
      const correction = openingBalances.correctionAsRead(await openingBalances.openingBalanceOf(balance.id));
      correction.as_of_date = today();
      expect((await openingBalances.correct(balance.id, correction)).statusCode).toBe(409);

      const [first, res] = await inTurn('stock_materials', stockMaterial, () => voidIssue(issueId, { version: 1 }), () => openingBalances.correct(balance.id, correction));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
    });

    it('L15: an Opening Balance confirmation waits for a void of the Material Issue it would name and then names the holder after it', async () => {
      const stockMaterial = await inReams();
      const holder = await openingBalances.confirmed([openingBalances.line(stockMaterial, ream, '10')]);
      const { id, itemId } = await allowedFor(stockMaterial, '3');
      const { material_issue_id: issueId } = await issued(id, [[itemId, stockMaterial, '3']]);
      const { material_return_id: returnId, return_number: returnNumber } = await takenBack('คืนจากงานก่อนใช้ระบบ', [[stockMaterial, true, '3', ream]]);
      expect((await openingBalances.voidOpeningBalance(holder.id, (await openingBalances.openingBalanceOf(holder.id)).version)).statusCode).toBe(200);
      const draft = await openingBalances.draft(openingBalances.complete([openingBalances.line(stockMaterial, ream, '1')]));
      expect((await openingBalances.confirm(draft, 1)).json().problems[0]).toMatchObject({ in_effect_material_issue: { material_issue_id: issueId } });

      const [first, res] = await inTurn('stock_materials', stockMaterial, () => voidIssue(issueId, { version: 1 }), () => openingBalances.confirm(draft, 1));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'NOT_CONFIRMABLE', message: expect.stringContaining(`a Stock Material named by Material Return ${returnNumber} in effect`) });
      expect(res.json().problems).toEqual([
        expect.objectContaining({ field: 'lines[0].stock_material_id', in_effect_material_return: { material_return_id: returnId, return_number: returnNumber } }),
      ]);
    });
  });
});
