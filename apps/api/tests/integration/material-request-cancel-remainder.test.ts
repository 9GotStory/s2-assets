import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialIssueHelpers } from './support/material-issue-helpers.ts';
import { materialReceiptHelpers } from './support/material-receipt-helpers.ts';
import { materialRequestHelpers } from './support/material-request-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';

// F012-T5 (#309, #304): the Requester Cancels the remainder of a Requested Item that is จ่ายบางส่วน ("ยกเลิกส่วนที่เหลือ")
// with the Cancel of Feature 009 (MRQ-19, MRQ-20, MRQ-35, Q15–Q17, P4): it becomes จ่ายเสร็จแล้ว with the remainder
// flag and ค้างจ่าย 0, and nothing issued is touched; afterwards it takes no Material Issue and no Decision Revision.
// Start decision 7456753384, R1–R7. The order tests P1–P12 are in material-issue-order.test.ts.
describe('Cancel of a remainder (Seam A - F012-T5)', () => {
  let api: ApiHarness;
  let requester: Actor;
  let officer: Actor;
  let readonly: Actor;
  let ream: string;

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const { item, created, requestOf, cancelItem, cancelRequest, allow, decide, reviseAllow } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
  const { requestableIn, add } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));
  const receipts = materialReceiptHelpers(() => ({ api, officer, reader: readonly }));
  const { issue, issued, issueContextOf } = materialIssueHelpers(() => ({ api, officer, issueDate: bangkokDate(new Date()) }));

  type Answer = { statusCode: number; json: () => any; body: string };

  // A refusal of the current state (F002's error shape), sent at `expectedVersion`: by default the version it names.
  const refused = (code: string, message: string, current: Record<string, unknown>, expectedVersion = current.version) => ({
    statusCode: 409,
    code,
    error: code,
    message,
    current_values: current,
    expected_values: { version: expectedVersion },
  });
  const stale = (current: Record<string, unknown>, expectedVersion: number) => refused('STALE_BEFORE_CONFLICT', 'The Material Request changed since it was read', current, expectedVersion);
  const complete = { state: 'ISSUE_COMPLETE', requested_item_state: 'ISSUE_COMPLETE' };

  // The Stock Material's page and its Stock Movements, as a holder of material:view reads them.
  const stockOf = async (stockMaterial: string) => ({
    material: await materials.materialOf(stockMaterial),
    movements: (await api.get(readonly, `/stock-materials/${stockMaterial}/stock-movements?limit=100`)).json().items,
  });

  // Whether the Material Request `id` is listed under `state` in "คำขอเบิก" and in its Requester's "คำขอของฉัน", in that
  // order (#304 Q16, P8).
  const listedUnder = async (id: string, state: string) => {
    const listed = async (path: string, actor: Actor) => {
      const res = await api.get(actor, `${path}?limit=100&state=${state}`);
      expect(res.statusCode, res.body).toBe(200);
      return res.json().items.find(({ id: listedId }: any) => listedId === id)?.state ?? null;
    };
    return [await listed('/material-requests', officer), await listed('/my-material-requests', requester)];
  };

  // A Requestable Material counted in fractions of a รีม with one Compatible Stock Material holding `stock` รีม: both ids.
  const stockedRequestable = async (stock = '100') => {
    const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
    const stockMaterial = await materials.created({ base_unit: { unit_id: ream, whole_number_only: false } });
    expect((await add(requestable, stockMaterial)).statusCode).toBe(200);
    await receipts.received([receipts.line(stockMaterial, ream, stock)]);
    return { requestable, stockMaterial };
  };

  // A Material Request of one Requested Item asking for 5 รีม, ให้จ่าย `allowed` and `issuedQuantity` of it issued: its
  // id, the Requested Item's and the Stock Material.
  const issuedRequest = async (allowed: string, issuedQuantity: string) => {
    const { requestable, stockMaterial } = await stockedRequestable();
    const { material_request_id: id } = await created([item(requestable, '5')]);
    const itemId = (await requestOf(id)).requested_items[0].id as string;
    expect((await allow(id, itemId, [[stockMaterial, allowed]], { reason: allowed === '5' ? null : 'งบประมาณจำกัด' })).statusCode).toBe(200);
    await issued(id, [[itemId, stockMaterial, issuedQuantity]]);
    return { id, itemId, stockMaterial };
  };

  beforeAll(async () => {
    api = await startApiHarness();
    requester = await api.actor('requester_cancel_remainder', 'REQUESTER');
    officer = await api.actor('officer_cancel_remainder', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_cancel_remainder', 'READ_ONLY');
    ream = await materials.unitNamed('รีม');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  describe('a Requested Item that is จ่ายบางส่วน (MRQ-19, Q15, Q17)', () => {
    it('Cancels its remainder with a note: จ่ายเสร็จแล้ว with the flag and ค้างจ่าย 0, who Cancelled it, when and why, one history entry, and the Material Request จ่ายเสร็จแล้ว', async () => {
      const { id, itemId } = await issuedRequest('5', '2');
      expect((await requestOf(id)).requested_items[0]).toMatchObject({ state: 'PARTLY_ISSUED', is_remainder_cancelled: false, can_cancel: true });

      const res = await cancelItem(id, itemId, { version: 3, note: 'ได้รับพอแล้ว' });

      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({ material_request_id: id, version: 4 });
      for (const reader of [requester, officer]) {
        const page = await requestOf(id, reader);
        expect(page).toMatchObject({ version: 4, state: 'ISSUE_COMPLETE', can_cancel: false, can_issue: false });
        expect(page.requested_items[0]).toMatchObject({
          state: 'ISSUE_COMPLETE',
          is_remainder_cancelled: true,
          issued_quantity: '2',
          remaining_to_issue: '0',
          cancelled_by_username: 'requester_cancel_remainder',
          cancel_note: 'ได้รับพอแล้ว',
          can_cancel: false,
          can_revise: false,
        });
        expect(page.requested_items[0].cancelled_at).toEqual(expect.any(String));
        expect(page.history.at(-1)).toMatchObject({ version: 4, kind: 'REQUESTED_ITEM_CANCELLED', requested_item_ids: [itemId], note: 'ได้รับพอแล้ว' });
      }
    });

    it('leaves its Issued Quantity, its Decisions, its Issue Lines, their Stock Movements and Current Stock as they were (MRQ-20, Q17)', async () => {
      const { requestable, stockMaterial } = await stockedRequestable('10');
      const other = await materials.created({ base_unit: { unit_id: ream, whole_number_only: false } });
      expect((await add(requestable, other)).statusCode).toBe(200);
      await receipts.received([receipts.line(other, ream, '7')]);
      const { material_request_id: id } = await created([item(requestable, '5')]);
      const itemId = (await requestOf(id)).requested_items[0].id as string;
      expect((await allow(id, itemId, [[stockMaterial, '5']])).statusCode).toBe(200);
      const { material_issue_id: issueId } = await issued(id, [
        [itemId, stockMaterial, '1.5'],
        [itemId, other, '1'],
      ]);
      // Decision 2 lowers the Allowed Quantity to 4, so that the Decision before it is read too.
      expect((await reviseAllow(id, itemId, [[stockMaterial, '4']], { reason: 'งบประมาณจำกัด' })).statusCode).toBe(200);
      const kept = async () => {
        const page = await requestOf(id, officer);
        const { issued_quantity, decision, earlier_decisions } = page.requested_items[0];
        return {
          item: { issued_quantity, decision, earlier_decisions },
          material_issues: page.material_issues,
          issue: (await api.get(officer, `/material-issues/${issueId}`)).json(),
          stock: [await stockOf(stockMaterial), await stockOf(other)],
        };
      };
      const before = await kept();
      expect(before.item).toMatchObject({ issued_quantity: '2.5', decision: { number: 2, allowed_quantity: '4' }, earlier_decisions: [{ number: 1, allowed_quantity: '5' }] });
      expect(before.stock.map(({ material }) => material.current_stock)).toEqual(['8.5', '6']);
      expect(before.stock.map(({ material }) => material.allowed_requested_item_count)).toEqual([1, 0]);

      expect((await cancelItem(id, itemId)).statusCode).toBe(200);

      // F012-T6 (#310 R9): the count of Requested Items with Remaining-to-Issue that plan the Stock Material falls, as
      // the Requested Item is จ่ายเสร็จแล้ว; everything else reads as it was.
      const after = await kept();
      expect(after.stock.map(({ material }) => material.allowed_requested_item_count)).toEqual([0, 0]);
      const withoutCount = ({ material: { allowed_requested_item_count: _count, ...material }, ...read }: any) => ({ ...read, material });
      expect({ ...after, stock: after.stock.map(withoutCount) }).toEqual({ ...before, stock: before.stock.map(withoutCount) });
      expect((await requestOf(id, officer)).requested_items[0]).toMatchObject({ state: 'ISSUE_COMPLETE', is_remainder_cancelled: true, remaining_to_issue: '0' });
    });

    it('refuses a Requested Item that is จ่ายเสร็จแล้ว, issued in full or its remainder already Cancelled, with NOT_CANCELLABLE and the current values, after the version check, writing nothing', async () => {
      const full = await issuedRequest('2', '2');
      const partly = await issuedRequest('5', '2');
      expect((await cancelItem(partly.id, partly.itemId, { version: 3 })).statusCode).toBe(200);

      for (const [{ id, itemId }, version] of [
        [full, 3],
        [partly, 4],
      ] as const) {
        const before = await requestOf(id, officer);
        expect((await requestOf(id)).requested_items[0].can_cancel).toBe(false);
        const res = await cancelItem(id, itemId, { version });
        expect(res.json()).toEqual(refused('NOT_CANCELLABLE', 'The Requested Item is ISSUE_COMPLETE and cannot be Cancelled', { version, ...complete }));
        // A version other than the one it has answers stale first.
        expect((await cancelItem(id, itemId, { version: version - 1 })).json()).toEqual(stale({ version, ...complete }, version - 1));
        const whole = await cancelRequest(id, { version });
        expect(whole.json()).toEqual(refused('NOT_CANCELLABLE', 'The Material Request has no Requested Item that can be Cancelled', { version, state: 'ISSUE_COMPLETE' }));
        expect(await requestOf(id, officer)).toEqual(before);
      }
    });

    it('lets only its Requester Cancel the remainder: another Requester is answered as if it did not exist and a Supply Officer is refused, writing nothing (Q17)', async () => {
      const { id, itemId } = await issuedRequest('5', '2');
      const other = await api.actor('requester_cancel_remainder_other', 'REQUESTER');
      const before = await requestOf(id, officer);

      for (const res of [await cancelItem(id, itemId, { version: 3, actor: other }), await cancelRequest(id, { version: 3, actor: other })]) {
        expect(res.statusCode).toBe(404);
        expect(res.json()).toMatchObject({ code: 'NOT_FOUND', message: 'Material Request not found' });
      }
      for (const res of [await cancelItem(id, itemId, { version: 3, actor: officer }), await cancelRequest(id, { version: 3, actor: officer })]) {
        expect(res.statusCode).toBe(403);
        expect(res.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
      }
      expect(await requestOf(id, officer)).toEqual(before);
      expect((await requestOf(id, officer)).requested_items[0].can_cancel).toBe(false);
    });
  });

  describe('"ยกเลิกคำขอเบิก" (Q17, P14)', () => {
    it('Cancels every Requested Item that is Pending or ให้จ่าย and the remainder of every one that is จ่ายบางส่วน in one entry, leaves ไม่ให้จ่าย, จ่ายเสร็จแล้ว and ยกเลิกแล้ว, and makes the Material Request จ่ายเสร็จแล้ว', async () => {
      const kinds = [];
      for (let n = 0; n < 6; n++) {
        kinds.push(await stockedRequestable());
      }
      const { material_request_id: id } = await created(kinds.map(({ requestable }) => item(requestable, '5')));
      const [pending, allowed, denied, partly, complete, cancelled] = (await requestOf(id)).requested_items.map(({ id: itemId }: any) => itemId) as string[];
      for (const n of [1, 3, 4]) {
        expect((await allow(id, [pending, allowed, denied, partly, complete][n], [[kinds[n].stockMaterial, '5']])).statusCode).toBe(200);
      }
      expect((await decide(id, denied)).statusCode).toBe(200);
      expect((await cancelItem(id, cancelled, { note: 'ไม่ต้องการแล้ว' })).statusCode).toBe(200);
      await issued(id, [
        [partly, kinds[3].stockMaterial, '2'],
        [complete, kinds[4].stockMaterial, '5'],
      ]);
      const before = await requestOf(id, officer);
      expect(before.requested_items.map(({ state }: any) => state)).toEqual(['PENDING', 'ALLOWED', 'DENIED', 'PARTLY_ISSUED', 'ISSUE_COMPLETE', 'CANCELLED']);
      expect(before.requested_items.map(({ can_cancel }: any) => can_cancel)).toEqual([false, false, false, false, false, false]);
      expect((await requestOf(id)).requested_items.map(({ can_cancel }: any) => can_cancel)).toEqual([true, true, false, true, false, false]);

      const res = await cancelRequest(id, { version: before.version, note: 'โครงการยกเลิก' });

      expect(res.statusCode, res.body).toBe(200);
      const page = await requestOf(id);
      expect(page).toMatchObject({ version: before.version + 1, state: 'ISSUE_COMPLETE', can_cancel: false });
      expect(page.requested_items.map(({ state, is_remainder_cancelled, remaining_to_issue, cancel_note }: any) => ({ state, is_remainder_cancelled, remaining_to_issue, cancel_note }))).toEqual([
        { state: 'CANCELLED', is_remainder_cancelled: false, remaining_to_issue: null, cancel_note: 'โครงการยกเลิก' },
        { state: 'CANCELLED', is_remainder_cancelled: false, remaining_to_issue: null, cancel_note: 'โครงการยกเลิก' },
        { state: 'DENIED', is_remainder_cancelled: false, remaining_to_issue: null, cancel_note: null },
        { state: 'ISSUE_COMPLETE', is_remainder_cancelled: true, remaining_to_issue: '0', cancel_note: 'โครงการยกเลิก' },
        { state: 'ISSUE_COMPLETE', is_remainder_cancelled: false, remaining_to_issue: '0', cancel_note: null },
        { state: 'CANCELLED', is_remainder_cancelled: false, remaining_to_issue: null, cancel_note: 'ไม่ต้องการแล้ว' },
      ]);
      expect(page.requested_items[5].cancelled_at).toBe(before.requested_items[5].cancelled_at);
      expect(page.history.at(-1)).toMatchObject({ version: before.version + 1, kind: 'MATERIAL_REQUEST_CANCELLED', requested_item_ids: [pending, allowed, partly], note: 'โครงการยกเลิก' });
      expect(page.history).toHaveLength(before.history.length + 1);
    });

    it('Cancels the remainder of a Requested Item that is จ่ายบางส่วน when it is the only one left that can be Cancelled', async () => {
      const { id, itemId } = await issuedRequest('5', '2');

      const res = await cancelRequest(id, { version: 3 });

      expect(res.statusCode, res.body).toBe(200);
      const page = await requestOf(id);
      expect(page).toMatchObject({ state: 'ISSUE_COMPLETE', can_cancel: false });
      expect(page.requested_items[0]).toMatchObject({ state: 'ISSUE_COMPLETE', is_remainder_cancelled: true, remaining_to_issue: '0' });
      expect(page.history.at(-1)).toMatchObject({ kind: 'MATERIAL_REQUEST_CANCELLED', requested_item_ids: [itemId] });
    });
  });

  describe("the Material Request's state after a Cancel of a remainder (Q16)", () => {
    // A Material Request of two Requested Items, the first จ่ายบางส่วน (2 of 5 issued) and the second as `second` makes it:
    // its id and both Requested Items.
    const withSecond = async (second: (id: string, itemId: string, stockMaterial: string) => Promise<void>) => {
      const first = await stockedRequestable();
      const other = await stockedRequestable();
      const { material_request_id: id } = await created([item(first.requestable, '5'), item(other.requestable, '3')]);
      const [partly, secondItem] = (await requestOf(id)).requested_items.map(({ id: itemId }: any) => itemId) as string[];
      expect((await allow(id, partly, [[first.stockMaterial, '5']])).statusCode).toBe(200);
      await issued(id, [[partly, first.stockMaterial, '2']]);
      await second(id, secondItem, other.stockMaterial);
      return { id, partly, secondItem };
    };

    it('is จ่ายเสร็จแล้ว, never ยกเลิกแล้ว, once the Cancel closes its last open Requested Item while the others are ยกเลิกแล้ว, in the page, both lists and their filters', async () => {
      const { id, partly } = await withSecond(async (requestId, itemId) => {
        expect((await cancelItem(requestId, itemId)).statusCode).toBe(200);
      });
      expect((await requestOf(id)).state).toBe('PARTLY_ISSUED');

      expect((await cancelItem(id, partly)).statusCode).toBe(200);

      expect((await requestOf(id)).state).toBe('ISSUE_COMPLETE');
      expect(await listedUnder(id, 'issue_complete')).toEqual(['ISSUE_COMPLETE', 'ISSUE_COMPLETE']);
      expect(await listedUnder(id, 'cancelled')).toEqual([null, null]);
      expect(await listedUnder(id, 'partly_issued')).toEqual([null, null]);
    });

    it('stays จ่ายบางส่วน while another Requested Item that is ให้จ่าย has ค้างจ่าย, and รอพิจารณา while another is Pending', async () => {
      const allowedLeft = await withSecond(async (requestId, itemId, stockMaterial) => {
        expect((await allow(requestId, itemId, [[stockMaterial, '3']])).statusCode).toBe(200);
      });
      const pendingLeft = await withSecond(async () => {});

      for (const [{ id, partly }, state, filter] of [
        [allowedLeft, 'PARTLY_ISSUED', 'partly_issued'],
        [pendingLeft, 'PENDING', 'pending'],
      ] as const) {
        expect((await cancelItem(id, partly)).statusCode).toBe(200);
        expect((await requestOf(id)).state).toBe(state);
        expect(await listedUnder(id, filter)).toEqual([state, state]);
        expect(await listedUnder(id, 'issue_complete')).toEqual([null, null]);
      }
    });
  });

  describe('after a Cancelled remainder (Q17)', () => {
    it('refuses a Material Issue for it with NOT_ISSUABLE, writing nothing, and the issue form leaves it out', async () => {
      const { requestable, stockMaterial } = await stockedRequestable('10');
      const other = await stockedRequestable('10');
      const { material_request_id: id } = await created([item(requestable, '5'), item(other.requestable, '2')]);
      const [partly, allowed] = (await requestOf(id)).requested_items.map(({ id: itemId }: any) => itemId) as string[];
      expect((await allow(id, partly, [[stockMaterial, '5']])).statusCode).toBe(200);
      expect((await allow(id, allowed, [[other.stockMaterial, '2']])).statusCode).toBe(200);
      await issued(id, [[partly, stockMaterial, '2']]);
      expect((await cancelItem(id, partly)).statusCode).toBe(200);
      const before = { request: await requestOf(id, officer), stock: await stockOf(stockMaterial) };

      const res: Answer = await issue(id, [[partly, stockMaterial, '1']], { version: before.request.version });

      expect(res.statusCode).toBe(409);
      const problems = [
        {
          field: 'lines[0].requested_item_id',
          message: 'lines[0].requested_item_id is ISSUE_COMPLETE, with no Remaining-to-Issue',
          code: 'NO_REMAINING_TO_ISSUE',
          requested_item_state: 'ISSUE_COMPLETE',
        },
      ];
      expect(res.json()).toMatchObject({ code: 'NOT_ISSUABLE', message: `The Material Issue cannot be saved: ${problems[0].message}` });
      expect(res.json().problems).toEqual(problems);
      expect({ request: await requestOf(id, officer), stock: await stockOf(stockMaterial) }).toEqual(before);
      // The form lists only the Requested Item that still has ค้างจ่าย.
      expect((await issueContextOf(id)).requested_items.map(({ id: itemId }: any) => itemId)).toEqual([allowed]);
    });

    it('refuses a Decision Revision of it with NOT_REVISABLE and the current values, after the version check, writing nothing; can_revise is false', async () => {
      const { id, itemId, stockMaterial } = await issuedRequest('5', '2');
      expect((await requestOf(id, officer)).requested_items[0].can_revise).toBe(true);
      expect((await cancelItem(id, itemId, { version: 3 })).statusCode).toBe(200);
      const before = await requestOf(id, officer);
      expect(before.requested_items[0].can_revise).toBe(false);

      // Raising the Allowed Quantity, which T4 accepts on a Requested Item that is จ่ายเสร็จแล้ว (#308 R1).
      const res = await reviseAllow(id, itemId, [[stockMaterial, '5']], { version: 4 });

      expect(res.json()).toEqual(refused('NOT_REVISABLE', "The Requested Item's remainder was Cancelled", { version: 4, ...complete }));
      expect((await reviseAllow(id, itemId, [[stockMaterial, '5']], { version: 3 })).json()).toEqual(stale({ version: 4, ...complete }, 3));
      expect(await requestOf(id, officer)).toEqual(before);
    });
  });
});
