import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialIssueHelpers } from './support/material-issue-helpers.ts';
import { materialReceiptHelpers } from './support/material-receipt-helpers.ts';
import { materialRequestHelpers } from './support/material-request-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';

// F012-T4 (#308, #304): a Supply Officer revises the Decision of a Requested Item after something was issued for it
// (MRQ-34, Q9, Q15, P6): the Allowed Quantity may be raised, which returns จ่ายเสร็จแล้ว to จ่ายบางส่วน, or lowered,
// never below the Issued Quantity; lowered to it, the remainder ends (start decision 7435646449, R1–R7). The Feature 011
// revise is in material-request-decision-revision.test.ts; the order tests L1–L11 are in material-issue-order.test.ts.
describe('Decision Revision after a Material Issue (Seam A - F012-T4)', () => {
  let api: ApiHarness;
  let requester: Actor;
  let officer: Actor;
  let readonly: Actor;
  let admin: Actor;
  let ream: string;

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const { item, created, requestOf, cancelItem, decide, allow, revise, reviseAllow } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
  const { requestableIn, add, end } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));
  const receipts = materialReceiptHelpers(() => ({ api, officer, reader: readonly }));
  const { issued } = materialIssueHelpers(() => ({ api, officer, issueDate: bangkokDate(new Date()) }));

  // A Stock Material counted in รีม, in fractions, holding `stock` รีม, added as a Compatible Stock Material of
  // `requestable`: its id.
  const stocked = async (requestable: string, stock = '100') => {
    const stockMaterial = await materials.created({ base_unit: { unit_id: ream, whole_number_only: false } });
    expect((await add(requestable, stockMaterial)).statusCode).toBe(200);
    await receipts.received([receipts.line(stockMaterial, ream, stock)]);
    return stockMaterial;
  };

  // A Material Request of one Requested Item asking for `requested` รีม of a Requestable Material counted in fractions,
  // ให้จ่าย `allowed` from one Stock Material, `issuedQuantity` of it issued when above 0: its id, the Requested Item's,
  // the Requestable Material and the Stock Material.
  const issuedRequest = async (requested: string, allowed: string, issuedQuantity: string) => {
    const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
    const stockMaterial = await stocked(requestable);
    const { material_request_id: id } = await created([item(requestable, requested)]);
    const itemId = (await requestOf(id)).requested_items[0].id as string;
    expect((await allow(id, itemId, [[stockMaterial, allowed]], { reason: allowed === requested ? null : 'งบประมาณจำกัด' })).statusCode).toBe(200);
    if (issuedQuantity !== '0') {
      await issued(id, [[itemId, stockMaterial, issuedQuantity]]);
    }
    return { id, itemId, requestable, stockMaterial };
  };

  type Answer = { statusCode: number; json: () => any; body: string };

  // A revise refused with exactly `problems` (#270 P5), the Material Request `id` left as `before`.
  const expectNotDecidable = async (res: Answer, id: string, before: unknown, problems: Record<string, unknown>[]) => {
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ code: 'NOT_DECIDABLE', message: `The Decision cannot be saved: ${problems.map(({ message }) => message).join('; ')}` });
    expect(res.json().problems).toEqual(problems);
    expect(await requestOf(id, officer)).toEqual(before);
  };

  // R2: the problem of a plan adding up to `allowed`, below the Issued Quantity `issuedQuantity`: it carries both (#369).
  const belowIssued = (allowed: string, issuedQuantity: string) => ({
    field: 'planned_allocations',
    message: `planned_allocations add up to ${allowed}, below the Issued Quantity ${issuedQuantity}`,
    code: 'BELOW_ISSUED_QUANTITY',
    allowed_quantity: allowed,
    issued_quantity: issuedQuantity,
    request_unit: { unit_id: ream, name: 'รีม' },
  });

  // The problem of the plan's row `row`, whose Stock Material is no longer compatible.
  const notCompatible = (row: number) => ({
    field: `planned_allocations[${row}].stock_material_id`,
    message: `planned_allocations[${row}].stock_material_id is not a Compatible Stock Material of the Requestable Material`,
    code: 'NOT_COMPATIBLE_STOCK_MATERIAL',
  });

  // Whether the Material Request `id` is listed under จ่ายบางส่วน and จ่ายเสร็จแล้ว, in "คำขอเบิก" and in its Requester's
  // "คำขอของฉัน", in that order (#304 Q16, P8).
  const filtered = async (id: string) => {
    const listed = async (path: string, state: string, actor: Actor) => {
      const res = await api.get(actor, `${path}?limit=100&state=${state}`);
      expect(res.statusCode, res.body).toBe(200);
      return res.json().items.some(({ id: listedId }: any) => listedId === id);
    };
    const both = async (state: string) => [await listed('/material-requests', state, officer), await listed('/my-material-requests', state, requester)];
    return { partly_issued: await both('partly_issued'), issue_complete: await both('issue_complete') };
  };

  beforeAll(async () => {
    api = await startApiHarness();
    requester = await api.actor('requester_revise_issued', 'REQUESTER');
    officer = await api.actor('officer_revise_issued', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_revise_issued', 'READ_ONLY');
    admin = await api.actor('admin_revise_issued', 'ADMINISTRATOR');
    ream = await materials.unitNamed('รีม');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  describe('revise after a Material Issue (MRQ-34, Q9, Q15)', () => {
    it('lowers the Allowed Quantity of a Requested Item that is จ่ายบางส่วน to its Issued Quantity: จ่ายเสร็จแล้ว with ค้างจ่าย 0, the Material Request จ่ายเสร็จแล้ว, Decision 2 with its reason and a history line', async () => {
      const { id, itemId, stockMaterial } = await issuedRequest('5', '5', '2');

      const res = await reviseAllow(id, itemId, [[stockMaterial, '2']], { reason: 'ผู้ขอรับไปเพียงเท่านี้' });

      expect(res.statusCode, res.body).toBe(200);
      const page = await requestOf(id, officer);
      expect(page).toMatchObject({ version: 4, state: 'ISSUE_COMPLETE', can_issue: false });
      expect(page.requested_items[0]).toMatchObject({ state: 'ISSUE_COMPLETE', issued_quantity: '2', remaining_to_issue: '0', can_revise: true });
      expect(page.requested_items[0].decision).toMatchObject({ number: 2, allowed_quantity: '2', is_partial: true, reason: 'ผู้ขอรับไปเพียงเท่านี้' });
      expect(page.history.at(-1)).toMatchObject({ version: 4, kind: 'DECISION_REVISED', requested_item_ids: [itemId] });
    });

    it('refuses an Allowed Quantity below the Issued Quantity, carrying it, and ไม่ให้จ่าย once something is issued, writing nothing, and takes the whole plan against it (R2)', async () => {
      const { id, itemId, requestable, stockMaterial } = await issuedRequest('5', '5', '2.5');
      const other = await stocked(requestable);
      const before = await requestOf(id, officer);

      const below = await reviseAllow(id, itemId, [[stockMaterial, '2.4999']], { reason: 'ผู้ขอรับไปเพียงเท่านี้' });
      await expectNotDecidable(below, id, before, [belowIssued('2.4999', '2.5')]);
      const denied = await revise(id, itemId, { reason: 'ไม่มีงบประมาณแล้ว' });
      await expectNotDecidable(denied, id, before, [belowIssued('0', '2.5')]);
      // Two Stock Materials, each below the Issued Quantity, add up to it.
      const whole = await reviseAllow(id, itemId, [[stockMaterial, '1.25'], [other, '1.25']], { reason: 'ผู้ขอรับไปเพียงเท่านี้' });
      expect(whole.statusCode, whole.body).toBe(200);
      expect((await requestOf(id, officer)).requested_items[0]).toMatchObject({ state: 'ISSUE_COMPLETE', remaining_to_issue: '0' });
    });

    it('raises the Allowed Quantity of a Requested Item that is จ่ายบางส่วน with a plan that leaves out what was issued from: still จ่ายบางส่วน with the larger ค้างจ่าย', async () => {
      const { id, itemId, requestable } = await issuedRequest('5', '3', '1');
      const other = await stocked(requestable);

      const res = await reviseAllow(id, itemId, [[other, '4']]);

      expect(res.statusCode, res.body).toBe(200);
      const page = await requestOf(id, officer);
      expect(page).toMatchObject({ version: 4, state: 'PARTLY_ISSUED', can_issue: true });
      expect(page.requested_items[0]).toMatchObject({ state: 'PARTLY_ISSUED', issued_quantity: '1', remaining_to_issue: '3', can_revise: true });
      expect(page.requested_items[0].decision).toMatchObject({ number: 2, allowed_quantity: '4' });
      expect(page.requested_items[0].decision.planned_allocations.map(({ stock_material }: any) => stock_material.id)).toEqual([other]);
    });

    it('raises the Allowed Quantity of a Requested Item that is จ่ายเสร็จแล้ว back to จ่ายบางส่วน, moving the Material Request between the lists\' filters, and accepts a further Material Issue; earlier Decisions and Issue Lines stay, each line keeping the Decision it was issued under', async () => {
      const { id, itemId, stockMaterial } = await issuedRequest('5', '3', '3');
      const before = await requestOf(id, officer);
      expect(before).toMatchObject({ state: 'ISSUE_COMPLETE', can_issue: false });
      expect(await filtered(id)).toEqual({ partly_issued: [false, false], issue_complete: [true, true] });

      const res = await reviseAllow(id, itemId, [[stockMaterial, '5']]);

      expect(res.statusCode, res.body).toBe(200);
      const raised = await requestOf(id, officer);
      expect(raised).toMatchObject({ version: 4, state: 'PARTLY_ISSUED', can_issue: true });
      expect(raised.requested_items[0]).toMatchObject({ state: 'PARTLY_ISSUED', issued_quantity: '3', remaining_to_issue: '2', can_revise: true });
      expect(await filtered(id)).toEqual({ partly_issued: [true, true], issue_complete: [false, false] });
      // Decision 1, current before, is the earlier one now, as it was made.
      expect(before.requested_items[0].earlier_decisions).toEqual([]);
      expect(raised.requested_items[0].earlier_decisions).toEqual([before.requested_items[0].decision]);
      expect(raised.material_issues).toEqual(before.material_issues);

      const further = await issued(id, [[itemId, stockMaterial, '2']]);

      const completed = await requestOf(id, officer);
      expect(completed).toMatchObject({ version: 5, state: 'ISSUE_COMPLETE', can_issue: false });
      expect(completed.requested_items[0]).toMatchObject({ state: 'ISSUE_COMPLETE', issued_quantity: '5', remaining_to_issue: '0' });
      const kept = await api.pool.query(
        'SELECT l.material_issue_id, d.number FROM material_issue_lines l JOIN requested_item_decisions d ON d.id = l.decision_id WHERE l.requested_item_id = $1 ORDER BY d.number',
        [itemId]
      );
      expect(kept.rows).toEqual([
        { material_issue_id: before.material_issues[0].id, number: 1 },
        { material_issue_id: further.material_issue_id, number: 2 },
      ]);
    });

    it("keeps every other rule of Feature 011 once something is issued: the reason, a current Compatible Stock Material, at most the Requested Quantity and a change, each refused alone (R3)", async () => {
      const { id, itemId, requestable, stockMaterial } = await issuedRequest('5', '5', '2');
      const other = await stocked(requestable);
      expect((await reviseAllow(id, itemId, [[stockMaterial, '4']], { reason: 'งบประมาณจำกัด' })).statusCode).toBe(200);
      const before = await requestOf(id, officer);

      const noReason = await reviseAllow(id, itemId, [[stockMaterial, '3']], { reason: null });
      expect(noReason.statusCode, noReason.body).toBe(400);
      expect(noReason.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: 'reason is required on a Decision Revision' });
      expect(await requestOf(id, officer)).toEqual(before);
      await expectNotDecidable(await reviseAllow(id, itemId, [[stockMaterial, '5.0001']]), id, before, [
        {
          field: 'planned_allocations',
          message: 'planned_allocations add up to 5.0001, above the Requested Quantity 5',
          code: 'ABOVE_REQUESTED_QUANTITY',
          allowed_quantity: '5.0001',
          requested_quantity: '5',
          request_unit: { unit_id: ream, name: 'รีม' },
        },
      ]);
      await expectNotDecidable(await reviseAllow(id, itemId, [[stockMaterial, '4']], { reason: 'งบประมาณจำกัด' }), id, before, [
        { field: 'reason', message: 'reason and planned_allocations are those of the current Decision: a Decision Revision changes one of them', code: 'CHANGES_NOTHING' },
      ]);
      // The Stock Material that was issued from is no longer compatible: a plan naming it is refused on its row, and one
      // that leaves it out saves.
      expect((await end(requestable, stockMaterial)).statusCode).toBe(200);
      const ended = await requestOf(id, officer);
      await expectNotDecidable(await reviseAllow(id, itemId, [[other, '1'], [stockMaterial, '2']]), id, ended, [
        notCompatible(1),
      ]);
      // R2's order: the plan's own problems first, then the Issued Quantity, which the whole plan is summed against.
      await expectNotDecidable(await reviseAllow(id, itemId, [[other, '1'], [stockMaterial, '0.5']]), id, ended, [
        notCompatible(1),
        belowIssued('1.5', '2'),
      ]);
      const saved = await reviseAllow(id, itemId, [[other, '3']]);
      expect(saved.statusCode, saved.body).toBe(200);
      expect((await requestOf(id, officer)).requested_items[0]).toMatchObject({ state: 'PARTLY_ISSUED', issued_quantity: '2', remaining_to_issue: '1' });
    });
  });

  describe('refused and offered (P6, R1, R5)', () => {
    // A Material Request whose Requested Items are, in order, Pending, ให้จ่าย, ไม่ให้จ่าย, จ่ายบางส่วน, จ่ายเสร็จแล้ว and
    // Cancelled: its id and the Requested Items' ids.
    const everyState = async () => {
      const kinds = [];
      const stockMaterials = [];
      for (let n = 0; n < 6; n++) {
        const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
        kinds.push(requestable);
        stockMaterials.push(await stocked(requestable));
      }
      const { material_request_id: id } = await created(kinds.map((kind) => item(kind, '2')));
      const items = (await requestOf(id)).requested_items.map(({ id: itemId }: any) => itemId) as string[];
      for (const n of [1, 3, 4]) {
        expect((await allow(id, items[n], [[stockMaterials[n], '2']])).statusCode).toBe(200);
      }
      expect((await decide(id, items[2])).statusCode).toBe(200);
      expect((await cancelItem(id, items[5])).statusCode).toBe(200);
      await issued(id, [
        [items[3], stockMaterials[3], '1'],
        [items[4], stockMaterials[4], '2'],
      ]);
      return { id, items };
    };

    it('offers "แก้ผลการพิจารณา" (can_revise) to the Supply Officer on a Requested Item that is ให้จ่าย, ไม่ให้จ่าย, จ่ายบางส่วน or จ่ายเสร็จแล้ว, and to no other reader (R1)', async () => {
      const { id } = await everyState();

      const [byOfficer, byAdmin, byRequester] = await Promise.all([requestOf(id, officer), requestOf(id, admin), requestOf(id, requester)]);

      expect(byOfficer.requested_items.map(({ state, can_revise }: any) => [state, can_revise])).toEqual([
        ['PENDING', false],
        ['ALLOWED', true],
        ['DENIED', true],
        ['PARTLY_ISSUED', true],
        ['ISSUE_COMPLETE', true],
        ['CANCELLED', false],
      ]);
      for (const reader of [byAdmin, byRequester]) {
        expect(reader.requested_items.map(({ can_revise }: any) => can_revise)).toEqual([false, false, false, false, false, false]);
      }
    });

    it('refuses a Pending and a Cancelled Requested Item with NOT_REVISABLE and the current values, the Material Request จ่ายบางส่วน included, writing nothing', async () => {
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const stockMaterial = await stocked(requestable);
      const [pendingKind, cancelledKind] = [await requestableIn(ream), await requestableIn(ream)];
      for (const kind of [pendingKind, cancelledKind]) {
        expect((await add(kind, stockMaterial)).statusCode).toBe(200);
      }
      const { material_request_id: id } = await created([item(requestable, '5'), item(pendingKind, '2'), item(cancelledKind, '2')]);
      const [partly, pending, cancelled] = (await requestOf(id)).requested_items.map(({ id: itemId }: any) => itemId) as string[];
      expect((await allow(id, partly, [[stockMaterial, '5']])).statusCode).toBe(200);
      expect((await cancelItem(id, cancelled)).statusCode).toBe(200);
      await issued(id, [[partly, stockMaterial, '2']]);
      const notRevisable = (current: Record<string, unknown>) => ({
        statusCode: 409,
        code: 'NOT_REVISABLE',
        error: 'NOT_REVISABLE',
        message: 'The Requested Item is neither allowed nor denied',
        current_values: current,
        expected_values: { version: current.version },
      });

      const before = await requestOf(id, officer);
      for (const [itemId, itemState] of [
        [pending, 'PENDING'],
        [cancelled, 'CANCELLED'],
      ]) {
        const res = await reviseAllow(id, itemId, [[stockMaterial, '1']], { version: 4 });
        expect(res.json()).toEqual(notRevisable({ version: 4, state: 'PENDING', requested_item_state: itemState }));
        expect(await requestOf(id, officer)).toEqual(before);
      }
      // ไม่ให้จ่าย on the Pending one leaves the Material Request จ่ายบางส่วน.
      expect((await decide(id, pending, { version: 4 })).statusCode).toBe(200);
      const decided = await requestOf(id, officer);
      const res = await revise(id, cancelled, { version: 5, reason: 'แก้' });
      expect(res.json()).toEqual(notRevisable({ version: 5, state: 'PARTLY_ISSUED', requested_item_state: 'CANCELLED' }));
      expect(await requestOf(id, officer)).toEqual(decided);
    });
  });
});
