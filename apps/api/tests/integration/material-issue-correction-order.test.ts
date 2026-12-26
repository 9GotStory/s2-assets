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

// F013-T7 (#339): the order of an Issue Correction and each write that changes a rule it reads under a lock (start
// decision 7899643146, lock plan L1–L22; CODING_STANDARDS, one order test per rule read under a lock). Each test holds
// the lock the two writes share, starts both, and lets the first commit before the second reads what it left.
describe('Issue Correction order (Seam A - F013-T7)', () => {
  let api: ApiHarness;
  let requester: Actor;
  let officer: Actor;
  let readonly: Actor;
  let ream: string;
  const clock = () => new Date(Date.now() + 10 * DAY);
  const today = () => bangkokDate(clock());
  const daysBefore = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) - days * DAY).toISOString().slice(0, 10);
  const issueDay = () => daysBefore(today(), 8);
  const requestDay = () => bangkokDate(new Date());

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const { item, created, requestOf, allow, reviseAllow } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
  const { requestableIn, add, end, changeDetails } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));
  const receipts = materialReceiptHelpers(() => ({ api, officer, reader: readonly }));
  const openingBalances = openingBalanceHelpers(() => ({ api, officer, reader: readonly }));
  const { issue, issued, materialIssueOf, correctIssue, voidIssue } = materialIssueHelpers(() => ({ api, officer, issueDate: issueDay() }));
  const { giveBack, givenBack, voidReturn } = materialReturnHelpers(() => ({ api, officer, returnDate: today() }));
  const { whileHolding, whileWriting, untilWaiting } = lockHelpers(() => ({ api }));

  type Answer = { statusCode: number; json: () => any };

  // A Stock Material counted in รีม, `name` when given, with `stock` received unless null, added as a Compatible Stock
  // Material of `requestable`.
  const stocked = async (requestable: string, stock: string | null, name?: string) => {
    const stockMaterial = await materials.created({ ...(name === undefined ? {} : { name }), base_unit: { unit_id: ream, whole_number_only: false } });
    expect((await add(requestable, stockMaterial)).statusCode).toBe(200);
    if (stock !== null) {
      await receipts.received([receipts.line(stockMaterial, ream, stock)]);
    }
    return stockMaterial;
  };

  // A Material Request asking for `asked` รีม of a new Requestable Material, ให้จ่าย from `planned`, which holds 10 รีม
  // with `other` beside it, and a Material Issue of `handed` of `planned`: their ids, the Requested Item's and the line's.
  const handedOver = async (asked: string, handed: string) => {
    const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
    const planned = await stocked(requestable, '10');
    const other = await stocked(requestable, '10');
    const { material_request_id: id } = await created([item(requestable, asked)]);
    const itemId = (await requestOf(id)).requested_items[0].id as string;
    expect((await allow(id, itemId, [[planned, asked]])).statusCode).toBe(200);
    const { material_issue_id: issueId } = await issued(id, [[itemId, planned, handed]]);
    const lineId = (await materialIssueOf(issueId)).lines[0].id as string;
    return { requestable, planned, other, id, itemId, issueId, lineId };
  };

  // A Material Issue of two lines of one Requested Item, 2 รีม of `planned` and 1 รีม of `other`.
  const twoLines = async () => {
    const requestable = await requestableIn(ream);
    const planned = await stocked(requestable, '10');
    const other = await stocked(requestable, '10');
    const { material_request_id: id } = await created([item(requestable, '5')]);
    const itemId = (await requestOf(id)).requested_items[0].id as string;
    expect((await allow(id, itemId, [[planned, '5']])).statusCode).toBe(200);
    const { material_issue_id: issueId } = await issued(id, [[itemId, planned, '2'], [itemId, other, '1']]);
    const lines = (await materialIssueOf(issueId)).lines.map(({ id: found }: any) => found as string) as string[];
    return { id, itemId, issueId, planned, other, lines };
  };

  // Runs `first` while `table`'s row `id` is held locked, then `second` queued behind it: once the hold goes, `first`
  // commits and `second` reads what it left. `mode` is how `second` waits.
  const inTurn = (table: LockedTable, id: string, first: () => Promise<Answer>, second: () => Promise<Answer>, mode: 'FOR UPDATE' | 'FOR SHARE' = 'FOR UPDATE') =>
    whileHolding(
      table,
      id,
      () => [first(), untilWaiting(table).then(second)],
      () => (mode === 'FOR UPDATE' ? untilWaiting(table, 2) : untilWaiting(table, 1, 'FOR SHARE'))
    );

  // The facts of a Material Issue's CORRECTED history entry of `version`.
  const correctedFacts = async (id: string, version: number) =>
    (await api.pool.query(`SELECT facts FROM material_issue_history WHERE material_issue_id = $1 AND kind = 'CORRECTED' AND version = $2`, [id, version])).rows[0].facts;

  // What a Material Correction of the name writes (F008-T5), and a Unit list rename (F009-T5), held uncommitted.
  const stockMaterialRenamed = (id: string, name: string) => ({ sql: 'UPDATE stock_materials SET name = $2, version = version + 1 WHERE id = $1', params: [id, name] });
  const unitRenamed = (id: string, name: string) => ({ sql: 'UPDATE units SET name = $2, version = version + 1 WHERE id = $1', params: [id, name] });

  const versionOf = async (requestId: string) => (await requestOf(requestId, officer)).version as number;

  beforeAll(async () => {
    api = await startApiHarness({ clock });
    requester = await api.actor('requester_issue_correct_order', 'REQUESTER');
    officer = await api.actor('officer_issue_correct_order', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_issue_correct_order', 'READ_ONLY');
    ream = await materials.unitNamed('รีม');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  describe('a correction behind a write of the same Material Issue (L1–L4)', () => {
    it('L1: waits for another correction and then refuses the version it read as stale', async () => {
      const { issueId, planned, other, lines } = await twoLines();

      const [first, second] = await inTurn(
        'material_issues',
        issueId,
        () => correctIssue(issueId, { lines: [[lines[0], planned, ream, '1']], version: 1 }),
        () => correctIssue(issueId, { lines: [[lines[1], other, ream, '2']], version: 1 })
      );

      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      expect(second.statusCode).toBe(409);
      expect(second.json()).toMatchObject({ code: 'STALE_BEFORE_CONFLICT', message: 'The Material Issue changed since it was read', current_values: { version: 2 } });
    });

    it('L2: waits for a void of a line and then refuses the version it read as stale', async () => {
      const { issueId, planned, lines } = await twoLines();

      const [first, second] = await inTurn(
        'material_issues',
        issueId,
        () => voidIssue(issueId, { lineIds: [lines[1]], version: 1 }),
        () => correctIssue(issueId, { lines: [[lines[0], planned, ream, '1']], version: 1 })
      );

      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      expect(second.statusCode).toBe(409);
      expect(second.json()).toMatchObject({ code: 'STALE_BEFORE_CONFLICT', message: 'The Material Issue changed since it was read', current_values: { version: 2 } });
    });

    it('L3: waits for a whole void and then refuses it as voided at the version that void leaves', async () => {
      const { issueId, planned, lines } = await twoLines();

      const [first, second] = await inTurn('material_issues', issueId, () => voidIssue(issueId, { version: 1 }), () => correctIssue(issueId, { lines: [[lines[0], planned, ream, '1']], version: 2 }));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      expect(second.statusCode).toBe(409);
      expect(second.json()).toMatchObject({ code: 'VOIDED', message: 'The Material Issue is voided: it cannot be corrected', current_values: { version: 2 } });
    });

    it('L4: waits for a void of a line and then refuses that line as voided at the version that void leaves', async () => {
      const { issueId, other, lines } = await twoLines();

      const [first, second] = await inTurn('material_issues', issueId, () => voidIssue(issueId, { lineIds: [lines[1]], version: 1 }), () => correctIssue(issueId, { lines: [[lines[1], other, ream, '2']], version: 2 }));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      expect(second.statusCode).toBe(409);
      expect(second.json()).toMatchObject({ code: 'VOIDED', message: 'lines[0].line_id is a voided Issue Line: it cannot be corrected', current_values: { version: 2 } });
    });
  });

  describe('a correction and a Material Return of its Issue Line, under the Material Request lock (L5–L8, L19)', () => {
    it('L5: a lowering waits for a Material Return of the line and then is refused as held by it', async () => {
      const { planned, id, issueId, lineId } = await handedOver('5', '3');
      const version = await versionOf(id);

      const [first, res] = await inTurn('material_requests', id, () => giveBack(id, [[lineId, true, '2', ream]], { version }), () => correctIssue(issueId, { lines: [[lineId, planned, ream, '1']], version: 1 }));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(201);
      const held = { material_return_id: first.json().material_return_id, return_number: first.json().return_number };
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({
        code: 'HELD_BY_LATER_RECORD',
        message: `The Material Issue is held by later records: Material Return ${held.return_number}`,
        held_by: [held],
        problems: [
          {
            field: 'lines[0].quantity',
            message: `lines[0].quantity would take the line below the 2 its Material Returns took back (Material Return ${held.return_number})`,
            code: 'BELOW_RETURNED_QUANTITY',
            returned_quantity: '2',
            held_by: [held],
          },
        ],
      });
    });

    it('L6: a Stock Material change waits for a Material Return of the line and then is refused as held by it', async () => {
      const { other, id, issueId, lineId } = await handedOver('5', '3');
      const version = await versionOf(id);

      const [first, res] = await inTurn('material_requests', id, () => giveBack(id, [[lineId, true, '1', ream]], { version }), () => correctIssue(issueId, { lines: [[lineId, other, ream, '3']], version: 1 }));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(201);
      const held = { material_return_id: first.json().material_return_id, return_number: first.json().return_number };
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({
        code: 'HELD_BY_LATER_RECORD',
        message: `The Material Issue is held by later records: Material Return ${held.return_number}`,
        problems: [
          {
            field: 'lines[0].stock_material_id',
            message: `lines[0].stock_material_id would move the line from the Stock Material that Material Return ${held.return_number} took back`,
            code: 'STOCK_MATERIAL_HELD_BY_RETURN',
            held_by: [held],
          },
        ],
      });
    });

    it('L7: an Issue Date moved later waits for a Material Return dated before it and then is refused as held by it', async () => {
      const { id, issueId } = await handedOver('5', '3');
      const lineId = (await materialIssueOf(issueId)).lines[0].id as string;
      const version = await versionOf(id);

      const [first, res] = await inTurn(
        'material_requests',
        id,
        () => giveBack(id, [[lineId, true, '1', ream]], { version, returnDate: daysBefore(today(), 6) }),
        () => correctIssue(issueId, { header: { issue_date: daysBefore(today(), 5) }, version: 1 })
      );

      expect(first.statusCode, JSON.stringify(first.json())).toBe(201);
      const held = { material_return_id: first.json().material_return_id, return_number: first.json().return_number };
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({
        code: 'HELD_BY_LATER_RECORD',
        message: `The Material Issue is held by later records: Material Return ${held.return_number}`,
        problems: [
          {
            field: 'issue_date',
            message: `issue_date would come after the Material Return Date of Material Return ${held.return_number}`,
            code: 'AFTER_RETURN_DATE',
            return_date: daysBefore(today(), 6),
            held_by: [held],
          },
        ],
      });
    });

    it('L8: a lowering waits for the void of the Material Return holding the line and then takes it', async () => {
      const { planned, id, issueId, lineId } = await handedOver('5', '3');
      const { material_return_id: returnId } = await givenBack(id, [[lineId, true, '2', ream]]);

      const [first, res] = await inTurn('material_requests', id, () => voidReturn(returnId, { version: 1 }), () => correctIssue(issueId, { lines: [[lineId, planned, ream, '1']], version: 1 }));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
      expect((await materialIssueOf(issueId)).lines[0]).toMatchObject({ quantity: '1' });
    });

    it('L19: a Material Return of the line waits for a lowering and then is refused beyond what the line holds now', async () => {
      const { planned, id, issueId, lineId } = await handedOver('5', '3');
      const version = await versionOf(id);

      const [first, res] = await inTurn('material_requests', id, () => correctIssue(issueId, { lines: [[lineId, planned, ream, '1']], version: 1 }), () => giveBack(id, [[lineId, true, '2', ream]], { version: version + 1 }));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      const issueNumber = (await materialIssueOf(issueId)).issue_number as string;
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({
        code: 'NOT_RETURNABLE',
        message: `The Material Return cannot be saved: lines[0].quantity takes its Issue Line of Material Issue ${issueNumber} beyond its returnable of 1 รีม`,
      });
    });
  });

  describe('a Material Request write and a correction that changes its Issued Quantity (L9, L10, L20–L22)', () => {
    it('L9: a raise waits for a Material Issue of the same Requested Item and then is refused beyond the Allowed Quantity', async () => {
      const { planned, id, itemId, issueId, lineId } = await handedOver('5', '3');
      const version = await versionOf(id);

      const [first, res] = await inTurn('material_requests', id, () => issue(id, [[itemId, planned, '2']], { version }), () => correctIssue(issueId, { lines: [[lineId, planned, ream, '4']], version: 1 }));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(201);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({
        code: 'NOT_CORRECTABLE',
        message: "The Material Issue cannot be corrected: lines[0].quantity takes its Requested Item's Issued Quantity to 6 รีม, beyond its Allowed Quantity of 5 รีม",
      });
    });

    it('L10: a raise waits for a Decision Revision lowering the Allowed Quantity and then is refused beyond it', async () => {
      const { planned, id, itemId, issueId, lineId } = await handedOver('5', '3');
      const version = await versionOf(id);

      const [first, res] = await inTurn('material_requests', id, () => reviseAllow(id, itemId, [[planned, '3']], { version }), () => correctIssue(issueId, { lines: [[lineId, planned, ream, '4']], version: 1 }));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({
        code: 'NOT_CORRECTABLE',
        message: "The Material Issue cannot be corrected: lines[0].quantity takes its Requested Item's Issued Quantity to 4 รีม, beyond its Allowed Quantity of 3 รีม",
      });
    });

    it('L20: a Material Issue of the same Requested Item waits for a lowering and then issues what it gave back', async () => {
      const { planned, id, itemId, issueId, lineId } = await handedOver('5', '5');
      const version = await versionOf(id);

      const [first, res] = await inTurn('material_requests', id, () => correctIssue(issueId, { lines: [[lineId, planned, ream, '3']], version: 1 }), () => issue(id, [[itemId, planned, '2']], { version: version + 1 }));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
      expect((await requestOf(id, officer)).requested_items[0]).toMatchObject({ state: 'ISSUE_COMPLETE', issued_quantity: '5' });
    });

    it('L21: a Decision Revision waits for a lowering and then goes below the Issued Quantity it took off', async () => {
      const { planned, id, itemId, issueId, lineId } = await handedOver('5', '4');
      const version = await versionOf(id);

      const [first, res] = await inTurn('material_requests', id, () => correctIssue(issueId, { lines: [[lineId, planned, ream, '2']], version: 1 }), () => reviseAllow(id, itemId, [[planned, '3']], { version: version + 1 }));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
      expect((await requestOf(id, officer)).requested_items[0]).toMatchObject({ state: 'PARTLY_ISSUED', issued_quantity: '2', remaining_to_issue: '1' });
    });

    it('L22: a Material Issue sent with the version read before a correction is refused as stale', async () => {
      const { planned, id, itemId, issueId, lineId } = await handedOver('5', '3');
      const version = await versionOf(id);
      expect((await correctIssue(issueId, { lines: [[lineId, planned, ream, '2']], version: 1 })).statusCode).toBe(200);

      const res = await issue(id, [[itemId, planned, '1']], { version });

      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'STALE_BEFORE_CONFLICT', message: 'The Material Request changed since it was read', current_values: { version: version + 1 } });
    });
  });

  describe('a correction behind a write of a Stock Material it moves (L11–L14, L23–L25)', () => {
    // A Material Issue of 2 รีม of a Stock Material counted in a Base Unit, 500 to a รีม: the ids, and its Units write
    // as read, for a test to change.
    const inSheets = async () => {
      const sheet = await materials.unitNamed();
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const stockMaterial = await materials.created({ base_unit: { unit_id: sheet, whole_number_only: false }, alternate_units: [{ unit_id: ream, conversion_factor: '500', whole_number_only: false }] });
      expect((await add(requestable, stockMaterial)).statusCode).toBe(200);
      await receipts.received([receipts.line(stockMaterial, sheet, '5000')]);
      const { material_request_id: id } = await created([item(requestable, '5')]);
      const itemId = (await requestOf(id)).requested_items[0].id as string;
      expect((await allow(id, itemId, [[stockMaterial, '5']])).statusCode).toBe(200);
      const { material_issue_id: issueId } = await issued(id, [[itemId, stockMaterial, '2', ream]]);
      const lineId = (await materialIssueOf(issueId)).lines[0].id as string;
      return { issueId, lineId, stockMaterial, units: materials.unitsAsRead(await materials.materialOf(stockMaterial)) };
    };

    it('L11a: "คำนวณใหม่ด้วยอัตราแปลงปัจจุบัน" waits for a Units write and then takes the factor it leaves', async () => {
      const { issueId, lineId, stockMaterial, units } = await inSheets();
      const write = { ...units, alternate_units: units.alternate_units.map((unit: any) => ({ ...unit, conversion_factor: '400' })) };

      const [first, res] = await inTurn('stock_materials', stockMaterial, () => materials.replaceUnits(stockMaterial, write), () => correctIssue(issueId, { lines: [[lineId, stockMaterial, ream, '2', true]], version: 1 }));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
      expect((await materialIssueOf(issueId)).lines[0]).toMatchObject({ base_quantity: '800', request_unit_quantity: '2' });
    });

    it('L11b: a Unit change waits for a Units write making the Unit inactive and then is refused', async () => {
      const pack = await materials.unitNamed();
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const stockMaterial = await materials.created({ base_unit: { unit_id: ream, whole_number_only: false }, alternate_units: [{ unit_id: pack, conversion_factor: '2', whole_number_only: false }] });
      expect((await add(requestable, stockMaterial)).statusCode).toBe(200);
      await receipts.received([receipts.line(stockMaterial, ream, '10')]);
      const { material_request_id: id } = await created([item(requestable, '5')]);
      const itemId = (await requestOf(id)).requested_items[0].id as string;
      expect((await allow(id, itemId, [[stockMaterial, '5']])).statusCode).toBe(200);
      const { material_issue_id: issueId } = await issued(id, [[itemId, stockMaterial, '2']]);
      const lineId = (await materialIssueOf(issueId)).lines[0].id as string;
      const units = materials.unitsAsRead(await materials.materialOf(stockMaterial));
      const write = { ...units, alternate_units: units.alternate_units.map((unit: any) => ({ ...unit, is_active: false })) };

      const [first, res] = await inTurn('stock_materials', stockMaterial, () => materials.replaceUnits(stockMaterial, write), () => correctIssue(issueId, { lines: [[lineId, stockMaterial, pack, '2']], version: 1 }));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'NOT_CORRECTABLE', message: 'The Material Issue cannot be corrected: lines[0].unit_id names a Unit that is not active on its Stock Material' });
    });

    it('L12: a Stock Material change waits for the end of the Compatible Stock Material it takes and then is refused', async () => {
      const { requestable, other, issueId, lineId } = await handedOver('5', '3');

      const [first, res] = await inTurn('requestable_materials', requestable, () => end(requestable, other), () => correctIssue(issueId, { lines: [[lineId, other, ream, '3']], version: 1 }), 'FOR SHARE');

      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'NOT_CORRECTABLE', message: 'The Material Issue cannot be corrected: lines[0].stock_material_id is not a Compatible Stock Material of the Requestable Material' });
    });

    it('L23: a quantity change waits for the Requestable Material turning whole-number only and then is refused the fraction', async () => {
      const { requestable, planned, issueId, lineId } = await handedOver('5', '3');

      const [first, res] = await inTurn('requestable_materials', requestable, () => changeDetails(requestable, { whole_number_only: true }), () => correctIssue(issueId, { lines: [[lineId, planned, ream, '2.5']], version: 1 }), 'FOR SHARE');

      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'NOT_CORRECTABLE', message: 'The Material Issue cannot be corrected: lines[0].quantity must be a whole number, as its Requestable Material counts in whole numbers' });
    });

    it('L24: a quantity change waits for a Units write turning its Unit whole-number only and then is refused the fraction', async () => {
      const { issueId, lineId, stockMaterial, units } = await inSheets();
      const write = { ...units, alternate_units: units.alternate_units.map((unit: any) => ({ ...unit, whole_number_only: true })) };

      const [first, res] = await inTurn('stock_materials', stockMaterial, () => materials.replaceUnits(stockMaterial, write), () => correctIssue(issueId, { lines: [[lineId, stockMaterial, ream, '1.5']], version: 1 }));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'NOT_CORRECTABLE', message: 'The Material Issue cannot be corrected: lines[0].quantity must be a whole number in its Unit' });
    });

    it('L25: a quantity change waits for a Units write turning the Base Unit whole-number only and then is refused a Base Quantity that is not whole', async () => {
      const { issueId, lineId, stockMaterial, units } = await inSheets();
      const write = { ...units, base_unit: { ...units.base_unit, whole_number_only: true } };

      const [first, res] = await inTurn('stock_materials', stockMaterial, () => materials.replaceUnits(stockMaterial, write), () => correctIssue(issueId, { lines: [[lineId, stockMaterial, ream, '0.001']], version: 1 }));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({
        code: 'NOT_CORRECTABLE',
        message: 'The Material Issue cannot be corrected: lines[0].quantity gives a Base Quantity that is not whole, as its Base Unit counts in whole numbers',
      });
    });

    it('L13: a raise waits for a Material Issue of another Material Request taking the same Stock Material and then is refused INSUFFICIENT_STOCK', async () => {
      const { planned, issueId, lineId, requestable } = await handedOver('10', '3');
      const name = (await materials.materialOf(planned)).name as string;
      const { material_request_id: otherId } = await created([item(requestable, '7')]);
      const otherItem = (await requestOf(otherId)).requested_items[0].id as string;
      expect((await allow(otherId, otherItem, [[planned, '7']])).statusCode).toBe(200);
      const version = await versionOf(otherId);

      const [first, res] = await inTurn('stock_materials', planned, () => issue(otherId, [[otherItem, planned, '7']], { version }), () => correctIssue(issueId, { lines: [[lineId, planned, ream, '4']], version: 1 }));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(201);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'INSUFFICIENT_STOCK', message: `The write would leave Current Stock below nothing: ${name} short by 1 รีม` });
    });

    it('L14: a Stock Material change waits for an Opening Balance correction moving its As-of Date onto the Issue Date and then is refused', async () => {
      const { requestable, issueId, lineId } = await handedOver('5', '3');
      const opened = await stocked(requestable, null);
      const name = (await materials.materialOf(opened)).name as string;
      const balance = await openingBalances.confirmed([openingBalances.line(opened, ream, '10')], { as_of_date: requestDay() });
      const correction = openingBalances.correctionAsRead(await openingBalances.openingBalanceOf(balance.id));
      correction.as_of_date = issueDay();

      const [first, res] = await inTurn('stock_materials', opened, () => openingBalances.correct(balance.id, correction), () => correctIssue(issueId, { lines: [[lineId, opened, ream, '3']], version: 1 }));

      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({
        code: 'NOT_CORRECTABLE',
        message: `The Material Issue cannot be corrected: lines[0].stock_material_id names ${name}, whose Opening Balance ${balance.number} is as of ${issueDay()}: issue_date must be after it`,
      });
    });
  });

  describe('a correction behind a rename of a name its history records (L15–L18)', () => {
    it('L15: waits for a Material Correction of the name of the Stock Material a line takes and then records the new name', async () => {
      const { other, issueId, lineId } = await handedOver('5', '3');

      const [res] = await whileWriting(stockMaterialRenamed(other, 'กระดาษ แก้จ่าย L15 ชื่อใหม่'), () => [correctIssue(issueId, { lines: [[lineId, other, ream, '3']], version: 1 })], () => untilWaiting('stock_materials'));

      expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
      expect((await correctedFacts(issueId, 2)).lines[0].changes[0].after).toEqual({ id: other, name: 'กระดาษ แก้จ่าย L15 ชื่อใหม่' });
    });

    it('L16: waits for a Material Correction of the name of the Stock Material a line leaves and then records the new name', async () => {
      const { planned, other, issueId, lineId } = await handedOver('5', '3');

      const [res] = await whileWriting(stockMaterialRenamed(planned, 'กระดาษ แก้จ่าย L16 ชื่อใหม่'), () => [correctIssue(issueId, { lines: [[lineId, other, ream, '3']], version: 1 })], () => untilWaiting('stock_materials'));

      expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
      expect((await correctedFacts(issueId, 2)).lines[0].changes[0].before).toEqual({ id: planned, name: 'กระดาษ แก้จ่าย L16 ชื่อใหม่' });
    });

    // A Material Issue of 2 รีม of a Stock Material counted in รีม with an Alternate Unit `pack` at 2 รีม, in `unit`.
    const inPacks = async (unit: 'ream' | 'pack') => {
      const pack = await materials.unitNamed();
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const stockMaterial = await materials.created({ base_unit: { unit_id: ream, whole_number_only: false }, alternate_units: [{ unit_id: pack, conversion_factor: '2', whole_number_only: false }] });
      expect((await add(requestable, stockMaterial)).statusCode).toBe(200);
      await receipts.received([receipts.line(stockMaterial, ream, '10')]);
      const { material_request_id: id } = await created([item(requestable, '5')]);
      const itemId = (await requestOf(id)).requested_items[0].id as string;
      expect((await allow(id, itemId, [[stockMaterial, '5']])).statusCode).toBe(200);
      const { material_issue_id: issueId } = await issued(id, [unit === 'pack' ? [itemId, stockMaterial, '1', pack] : [itemId, stockMaterial, '2']]);
      const lineId = (await materialIssueOf(issueId)).lines[0].id as string;
      return { pack, stockMaterial, issueId, lineId };
    };

    it('L17: waits for a Unit list rename of the Unit a line takes and then records the new name', async () => {
      const { pack, stockMaterial, issueId, lineId } = await inPacks('ream');

      const [res] = await whileWriting(unitRenamed(pack, 'ห่อ แก้จ่าย L17'), () => [correctIssue(issueId, { lines: [[lineId, stockMaterial, pack, '1']], version: 1 })], () => untilWaiting('units', 1, 'FOR SHARE'));

      expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
      expect((await correctedFacts(issueId, 2)).lines[0].changes[0]).toEqual({ field: 'unit', before: { id: ream, name: 'รีม' }, after: { id: pack, name: 'ห่อ แก้จ่าย L17' } });
    });

    it('L18: waits for a Unit list rename of the Unit a line leaves and then records the new name', async () => {
      const { pack, stockMaterial, issueId, lineId } = await inPacks('pack');

      const [res] = await whileWriting(unitRenamed(pack, 'ห่อ แก้จ่าย L18'), () => [correctIssue(issueId, { lines: [[lineId, stockMaterial, ream, '2']], version: 1 })], () => untilWaiting('units', 1, 'FOR SHARE'));

      expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
      expect((await correctedFacts(issueId, 2)).lines[0].changes[0]).toEqual({ field: 'unit', before: { id: pack, name: 'ห่อ แก้จ่าย L18' }, after: { id: ream, name: 'รีม' } });
    });
  });
});
