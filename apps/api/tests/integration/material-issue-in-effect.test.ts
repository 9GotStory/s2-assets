import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialIssueHelpers } from './support/material-issue-helpers.ts';
import { materialReceiptHelpers } from './support/material-receipt-helpers.ts';
import { materialRequestHelpers } from './support/material-request-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';

const DAY = 86_400_000;

// F013-T6 (#338 R6–R8, #332 P3, Q15): once a Material Issue or an Issue Line is voided, every figure and state of
// Feature 012 counts only the Issue Lines in effect: Issued Quantity, Remaining-to-Issue, Awaiting Issue, the Requested
// Item and Material Request states and the state filters of both lists, the issue form and a Decision Revision's floor.
// Without a Cancel the voided quantity is Remaining-to-Issue again; after a Cancelled remainder nothing is, and a Requested
// Item with every Issue Line voided reads ยกเลิกแล้ว (#309 S6: derived). Seam A, through the composed application with
// real PostgreSQL (start decision 7877819835).
describe('Issue Lines in effect (Seam A - F013-T6)', () => {
  let api: ApiHarness;
  let requester: Actor;
  let officer: Actor;
  let readonly: Actor;
  let ream: string;
  const clock = () => new Date(Date.now() + 10 * DAY);
  const today = () => bangkokDate(clock());

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const { item, created, requestOf, allow, cancelItem, reviseAllow } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
  const { requestableIn, add } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));
  const receipts = materialReceiptHelpers(() => ({ api, officer, reader: readonly }));
  const { issue, issued, issueContextOf, voidIssue } = materialIssueHelpers(() => ({ api, officer, issueDate: today() }));

  // A Stock Material counted in รีม, in fractions, holding 100 รีม, added as a Compatible Stock Material of `requestable`.
  const stocked = async (requestable: string) => {
    const stockMaterial = await materials.created({ base_unit: { unit_id: ream, whole_number_only: false } });
    expect((await add(requestable, stockMaterial)).statusCode).toBe(200);
    await receipts.received([receipts.line(stockMaterial, ream, '100')]);
    return stockMaterial;
  };

  // A Material Request of Requested Items asking for `asked` รีม each, every one ให้จ่าย in full from its own Stock
  // Material: its id, its Requested Items' and their Stock Materials.
  const allowedRequest = async (...asked: string[]) => {
    const requestables = [];
    for (const _ of asked) {
      requestables.push(await requestableIn(ream, undefined, { wholeNumberOnly: false }));
    }
    const stockMaterials = [];
    for (const requestable of requestables) {
      stockMaterials.push(await stocked(requestable));
    }
    const { material_request_id: id } = await created(requestables.map((requestable, index) => item(requestable, asked[index])));
    const items = (await requestOf(id)).requested_items.map(({ id: itemId }: any) => itemId as string) as string[];
    for (const [index, itemId] of items.entries()) {
      expect((await allow(id, itemId, [[stockMaterials[index], asked[index]]])).statusCode).toBe(200);
    }
    return { id, items, stockMaterials };
  };

  // What the Material Request page, its Requested Items and both lists' state filters say of the Material Request `id`.
  const FILTERS = ['pending', 'decided', 'partly_issued', 'issue_complete', 'denied', 'cancelled'];
  const statesOf = async (id: string) => {
    const page = await requestOf(id, officer);
    const filtered: Record<string, string[]> = {};
    for (const [url, actor] of [
      ['/material-requests', officer],
      ['/my-material-requests', requester],
    ] as [string, Actor][]) {
      for (const filter of FILTERS) {
        const rows = (await api.get(actor, `${url}?state=${filter}&limit=100`)).json().items.filter((row: any) => row.id === id);
        if (rows.length > 0) {
          (filtered[url] ??= []).push(filter);
        }
      }
    }
    return {
      state: page.state,
      own_state: (await requestOf(id, requester)).state,
      items: page.requested_items.map(({ state, issued_quantity, remaining_to_issue, is_remainder_cancelled, can_revise }: any) => ({
        state,
        issued_quantity,
        remaining_to_issue,
        is_remainder_cancelled,
        can_revise,
      })),
      filtered,
    };
  };
  const filteredAs = (filter: string) => ({ '/material-requests': [filter], '/my-material-requests': [filter] });

  beforeAll(async () => {
    api = await startApiHarness({ clock });
    requester = await api.actor('requester_issue_in_effect', 'REQUESTER');
    officer = await api.actor('officer_issue_in_effect', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_issue_in_effect', 'READ_ONLY');
    ream = await materials.unitNamed('รีม');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  describe('Without a Cancel, the voided quantity is Remaining-to-Issue again (R7, Q15)', () => {
    it('takes จ่ายเสร็จแล้ว back to จ่ายบางส่วน and then ให้จ่าย, the Material Request to จ่ายบางส่วน and then พิจารณาแล้ว, in the page and both lists\' filters, and the issue form offers it again', async () => {
      const { id, items, stockMaterials } = await allowedRequest('5');
      const first = await issued(id, [[items[0], stockMaterials[0], '3']]);
      const second = await issued(id, [[items[0], stockMaterials[0], '2']]);
      expect(await statesOf(id)).toEqual({
        state: 'ISSUE_COMPLETE',
        own_state: 'ISSUE_COMPLETE',
        items: [{ state: 'ISSUE_COMPLETE', issued_quantity: '5', remaining_to_issue: '0', is_remainder_cancelled: false, can_revise: true }],
        filtered: filteredAs('issue_complete'),
      });

      expect((await voidIssue(second.material_issue_id, { version: 1 })).statusCode).toBe(200);

      expect(await statesOf(id)).toEqual({
        state: 'PARTLY_ISSUED',
        own_state: 'PARTLY_ISSUED',
        items: [{ state: 'PARTLY_ISSUED', issued_quantity: '3', remaining_to_issue: '2', is_remainder_cancelled: false, can_revise: true }],
        filtered: filteredAs('partly_issued'),
      });
      expect((await issueContextOf(id)).requested_items.map(({ issued_quantity, remaining_to_issue }: any) => ({ issued_quantity, remaining_to_issue }))).toEqual([
        { issued_quantity: '3', remaining_to_issue: '2' },
      ]);

      expect((await voidIssue(first.material_issue_id, { version: 1 })).statusCode).toBe(200);

      // A Material Request with no Material Issue in effect reads พิจารณาแล้ว.
      expect(await statesOf(id)).toEqual({
        state: 'DECIDED',
        own_state: 'DECIDED',
        items: [{ state: 'ALLOWED', issued_quantity: '0', remaining_to_issue: '5', is_remainder_cancelled: false, can_revise: true }],
        filtered: filteredAs('decided'),
      });
      // A new Material Issue reads the Remaining-to-Issue in effect: all 5 again, and no more.
      const beyond = await issue(id, [[items[0], stockMaterials[0], '5.5']]);
      expect(beyond.statusCode).toBe(409);
      expect(beyond.json()).toMatchObject({ code: 'NOT_ISSUABLE', message: 'The Material Issue cannot be saved: lines[0].quantity takes its Requested Item beyond its Remaining-to-Issue of 5 รีม' });
      await issued(id, [[items[0], stockMaterials[0], '5']]);
      expect((await statesOf(id)).items[0]).toMatchObject({ state: 'ISSUE_COMPLETE', issued_quantity: '5' });
    });

    it('takes a Requested Item from จ่ายเสร็จแล้ว straight to ให้จ่าย while another Material Issue keeps the Material Request จ่ายบางส่วน, and a Material Request จ่ายเสร็จแล้ว straight to พิจารณาแล้ว', async () => {
      const { id, items, stockMaterials } = await allowedRequest('2', '3');
      await issued(id, [[items[0], stockMaterials[0], '2']]);
      const second = await issued(id, [[items[1], stockMaterials[1], '3']]);
      expect((await statesOf(id)).state).toBe('ISSUE_COMPLETE');

      expect((await voidIssue(second.material_issue_id, { version: 1 })).statusCode).toBe(200);

      expect(await statesOf(id)).toEqual({
        state: 'PARTLY_ISSUED',
        own_state: 'PARTLY_ISSUED',
        items: [
          { state: 'ISSUE_COMPLETE', issued_quantity: '2', remaining_to_issue: '0', is_remainder_cancelled: false, can_revise: true },
          { state: 'ALLOWED', issued_quantity: '0', remaining_to_issue: '3', is_remainder_cancelled: false, can_revise: true },
        ],
        filtered: filteredAs('partly_issued'),
      });

      const single = await allowedRequest('4');
      const { material_issue_id: only } = await issued(single.id, [[single.items[0], single.stockMaterials[0], '4']]);
      expect((await statesOf(single.id)).state).toBe('ISSUE_COMPLETE');
      expect((await voidIssue(only, { version: 1 })).statusCode).toBe(200);
      expect(await statesOf(single.id)).toEqual({
        state: 'DECIDED',
        own_state: 'DECIDED',
        items: [{ state: 'ALLOWED', issued_quantity: '0', remaining_to_issue: '4', is_remainder_cancelled: false, can_revise: true }],
        filtered: filteredAs('decided'),
      });
    });
  });

  describe('After a Cancelled remainder, nothing becomes Remaining-to-Issue (R8, Q15, #309 S6)', () => {
    it('keeps จ่ายเสร็จแล้ว with ค้างจ่าย 0 when part is voided, and reads ยกเลิกแล้ว, derived, once every Issue Line is voided', async () => {
      const { id, items, stockMaterials } = await allowedRequest('5');
      const first = await issued(id, [[items[0], stockMaterials[0], '2']]);
      const second = await issued(id, [[items[0], stockMaterials[0], '1']]);
      expect((await cancelItem(id, items[0], { note: 'ไม่ต้องการแล้ว' })).statusCode).toBe(200);
      expect(await statesOf(id)).toEqual({
        state: 'ISSUE_COMPLETE',
        own_state: 'ISSUE_COMPLETE',
        items: [{ state: 'ISSUE_COMPLETE', issued_quantity: '3', remaining_to_issue: '0', is_remainder_cancelled: true, can_revise: false }],
        filtered: filteredAs('issue_complete'),
      });

      expect((await voidIssue(second.material_issue_id, { version: 1 })).statusCode).toBe(200);

      expect(await statesOf(id)).toEqual({
        state: 'ISSUE_COMPLETE',
        own_state: 'ISSUE_COMPLETE',
        items: [{ state: 'ISSUE_COMPLETE', issued_quantity: '2', remaining_to_issue: '0', is_remainder_cancelled: true, can_revise: false }],
        filtered: filteredAs('issue_complete'),
      });
      expect((await issueContextOf(id)).requested_items).toEqual([]);

      expect((await voidIssue(first.material_issue_id, { version: 1 })).statusCode).toBe(200);

      expect(await statesOf(id)).toEqual({
        state: 'CANCELLED',
        own_state: 'CANCELLED',
        items: [{ state: 'CANCELLED', issued_quantity: '0', remaining_to_issue: null, is_remainder_cancelled: false, can_revise: false }],
        filtered: filteredAs('cancelled'),
      });
      // The Cancel's history entry stays as written; what it reads as is derived from the Requested Item now.
      expect((await requestOf(id, officer)).history.find(({ kind }: any) => kind === 'REQUESTED_ITEM_CANCELLED')).toMatchObject({ requested_item_ids: [items[0]], note: 'ไม่ต้องการแล้ว' });
    });
  });

  describe('Awaiting Issue and a Decision Revision (R6)', () => {
    it('counts what a voided Material Issue handed over as Awaiting Issue again', async () => {
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
      const stockMaterial = await stocked(requestable);
      const { material_request_id: id } = await created([item(requestable, '10')]);
      const itemId = (await requestOf(id)).requested_items[0].id as string;
      expect((await allow(id, itemId, [[stockMaterial, '10']])).statusCode).toBe(200);
      const { material_request_id: pendingId } = await created([item(requestable, '1')]);
      const pendingItem = (await requestOf(pendingId)).requested_items[0].id as string;
      const awaiting = async () => {
        const res = await api.get(officer, `/material-requests/${pendingId}/requested-items/${pendingItem}/decision-context`);
        expect(res.statusCode, res.body).toBe(200);
        return res.json().compatible_stock_materials.find(({ stock_material_id: found }: any) => found === stockMaterial).awaiting_issue;
      };
      const { material_issue_id: issueId } = await issued(id, [[itemId, stockMaterial, '6']]);
      expect(await awaiting()).toBe('4');

      expect((await voidIssue(issueId, { version: 1 })).statusCode).toBe(200);

      expect(await awaiting()).toBe('10');
    });

    it('lets a Decision Revision go below an Issued Quantity that a void took off, and no lower than what stays in effect', async () => {
      const { id, items, stockMaterials } = await allowedRequest('5');
      await issued(id, [[items[0], stockMaterials[0], '1']]);
      const { material_issue_id: issueId } = await issued(id, [[items[0], stockMaterials[0], '3']]);
      const below = await reviseAllow(id, items[0], [[stockMaterials[0], '2']]);
      expect(below.statusCode).toBe(409);
      expect(below.json()).toMatchObject({ code: 'NOT_DECIDABLE', message: expect.stringContaining('planned_allocations add up to 2, below the Issued Quantity 4') });

      expect((await voidIssue(issueId, { version: 1 })).statusCode).toBe(200);

      const floor = await reviseAllow(id, items[0], [[stockMaterials[0], '0.5']]);
      expect(floor.statusCode).toBe(409);
      expect(floor.json()).toMatchObject({ code: 'NOT_DECIDABLE', message: expect.stringContaining('planned_allocations add up to 0.5, below the Issued Quantity 1') });
      const revised = await reviseAllow(id, items[0], [[stockMaterials[0], '2']]);
      expect(revised.statusCode, revised.body).toBe(200);
      expect((await statesOf(id)).items[0]).toMatchObject({ state: 'PARTLY_ISSUED', issued_quantity: '1', remaining_to_issue: '1' });
    });
  });
});
