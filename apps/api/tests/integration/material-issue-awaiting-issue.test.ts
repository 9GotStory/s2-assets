import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialIssueHelpers } from './support/material-issue-helpers.ts';
import { materialReceiptHelpers } from './support/material-receipt-helpers.ts';
import { materialRequestHelpers } from './support/material-request-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';

// F012-T6 (#310, #304): once material is handed out, รอจ่าย (Awaiting Issue) of a Stock Material counts, for each
// Planned Allocation of the current Decision of a Requested Item with Remaining-to-Issue, the lesser of the planned
// quantity less what was issued of that Stock Material for it, never below nothing, and the Requested Item's ค้างจ่าย,
// in the Base Unit by the Planned Allocation's Conversion Snapshot (Q18, P4, MSL-08, MC-19; start decision 7478269992,
// R1–R8). It is read on the decide form of another Requested Item; the Feature 011 cases where nothing is issued are in
// material-request-decision-awaiting-issue.test.ts.
describe('Awaiting Issue after a Material Issue (Seam A - F012-T6)', () => {
  let api: ApiHarness;
  let requester: Actor;
  let officer: Actor;
  let readonly: Actor;
  let ream: string;
  let sheet: string;

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const { item, created, requestOf, allow, reviseAllow, cancelItem } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
  const { requestableIn, add, end } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));
  const receipts = materialReceiptHelpers(() => ({ api, officer, reader: readonly }));
  const { issued } = materialIssueHelpers(() => ({ api, officer, issueDate: bangkokDate(new Date()) }));

  // A Stock Material counted in รีม, in fractions, holding 100 รีม, added as a Compatible Stock Material of `requestable`:
  // its id.
  const stocked = async (requestable: string) => {
    const stockMaterial = await materials.created({ base_unit: { unit_id: ream, whole_number_only: false } });
    expect((await add(requestable, stockMaterial)).statusCode).toBe(200);
    await receipts.received([receipts.line(stockMaterial, ream, '100')]);
    return stockMaterial;
  };

  // A Material Request of one Requested Item asking for `quantity` รีม of `requestable`: its id and the Requested Item's.
  const requestFor = async (requestable: string, quantity: string) => {
    const { material_request_id: id } = await created([item(requestable, quantity)]);
    return { id, itemId: (await requestOf(id)).requested_items[0].id as string };
  };

  // The Awaiting Issue the decide form of the Requested Item `itemId` gives each Compatible Stock Material, by id.
  const awaitingOn = async ({ id, itemId }: { id: string; itemId: string }): Promise<Record<string, unknown>> => {
    const res = await api.get(officer, `/material-requests/${id}/requested-items/${itemId}/decision-context`);
    expect(res.statusCode, res.body).toBe(200);
    return Object.fromEntries(res.json().compatible_stock_materials.map(({ stock_material_id, awaiting_issue }: any) => [stock_material_id, awaiting_issue]));
  };

  // The plan of Q18: a Requestable Material counted in fractions with three Compatible Stock Materials A, B and C, a
  // Requested Item of 10 รีม ให้จ่าย A 6 and B 4, and a Pending Requested Item of the same Requestable Material whose
  // decide form reads the Awaiting Issue.
  const planOfQ18 = async () => {
    const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
    const [a, b, c] = [await stocked(requestable), await stocked(requestable), await stocked(requestable)];
    const planned = await requestFor(requestable, '10');
    expect((await allow(planned.id, planned.itemId, [[a, '6'], [b, '4']])).statusCode).toBe(200);
    const pending = await requestFor(requestable, '1');
    return { requestable, a, b, c, planned, pending };
  };

  beforeAll(async () => {
    api = await startApiHarness();
    requester = await api.actor('requester_awaiting_after_issue', 'REQUESTER');
    officer = await api.actor('officer_awaiting_after_issue', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_awaiting_after_issue', 'READ_ONLY');
    ream = await materials.unitNamed('รีม');
    sheet = await materials.unitNamed('แผ่น');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  it('falls as the plan is issued: after A 6, A counts 0 and B 4 (Q18 example 1, R3)', async () => {
    const { a, b, c, planned, pending } = await planOfQ18();
    expect(await awaitingOn(pending)).toEqual({ [a]: '6', [b]: '4', [c]: '0' });

    await issued(planned.id, [[planned.itemId, a, '6']]);

    expect(await awaitingOn(pending)).toEqual({ [a]: '0', [b]: '4', [c]: '0' });
  });

  it('never counts more than the ค้างจ่าย: after an unplanned C 5, A counts 5 and B 4 (Q18 example 2, R3)', async () => {
    const { a, b, c, planned, pending } = await planOfQ18();

    await issued(planned.id, [[planned.itemId, c, '5']]);

    expect(await awaitingOn(pending)).toEqual({ [a]: '5', [b]: '4', [c]: '0' });
  });

  it('counts nothing once the Requested Item is จ่ายเสร็จแล้ว: after C 10, both count 0 (Q18 example 3, R3, R6)', async () => {
    const { a, b, c, planned, pending } = await planOfQ18();

    await issued(planned.id, [[planned.itemId, c, '10']]);

    expect((await requestOf(planned.id, officer)).requested_items[0].state).toBe('ISSUE_COMPLETE');
    expect(await awaitingOn(pending)).toEqual({ [a]: '0', [b]: '0', [c]: '0' });
  });

  it('never counts below nothing: after A 8, beyond its plan, A counts 0 and B 2 (R1, R3)', async () => {
    const { a, b, c, planned, pending } = await planOfQ18();

    await issued(planned.id, [[planned.itemId, a, '8']]);

    expect(await awaitingOn(pending)).toEqual({ [a]: '0', [b]: '2', [c]: '0' });
  });

  it('counts a line handed over in another Unit by its Request Unit quantity, in the Base Unit by the Conversion Snapshot (R1, R4)', async () => {
    const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
    // Copier paper counted in แผ่น, 500 to the รีม, holding 5000 แผ่น.
    const copier = await materials.created({ base_unit: { unit_id: sheet }, alternate_units: [{ unit_id: ream, conversion_factor: '500' }] });
    expect((await add(requestable, copier)).statusCode).toBe(200);
    await receipts.received([receipts.line(copier, sheet, '5000')]);
    const planned = await requestFor(requestable, '2');
    expect((await allow(planned.id, planned.itemId, [[copier, '2']])).statusCode).toBe(200);
    const pending = await requestFor(requestable, '1');
    expect(await awaitingOn(pending)).toEqual({ [copier]: '1000' });

    // 250 แผ่น is 0.5 รีม: 1.5 รีม of the plan is left, 750 แผ่น.
    await issued(planned.id, [[planned.itemId, copier, '250', sheet]]);

    expect((await requestOf(planned.id, officer)).requested_items[0].remaining_to_issue).toBe('1.5');
    expect(await awaitingOn(pending)).toEqual({ [copier]: '750' });
  });

  it('adds up two Requested Items that plan the same Stock Material, each less what was issued for it alone (R5)', async () => {
    const { a, b, c, planned, pending, requestable } = await planOfQ18();
    const other = await requestFor(requestable, '3');
    expect((await allow(other.id, other.itemId, [[a, '3']])).statusCode).toBe(200);

    await issued(planned.id, [[planned.itemId, a, '2']]);

    // A: 6 less 2 for the first, 3 for the other.
    expect(await awaitingOn(pending)).toEqual({ [a]: '7', [b]: '4', [c]: '0' });
    // The other's own form leaves it out.
    expect(await awaitingOn(other)).toEqual({ [a]: '4', [b]: '4', [c]: '0' });
  });

  it('counts a Requested Item that is จ่ายบางส่วน, and nothing once its remainder is Cancelled (R6)', async () => {
    const { a, b, c, planned, pending } = await planOfQ18();
    await issued(planned.id, [[planned.itemId, a, '2']]);
    expect((await requestOf(planned.id, officer)).requested_items[0].state).toBe('PARTLY_ISSUED');
    expect(await awaitingOn(pending)).toEqual({ [a]: '4', [b]: '4', [c]: '0' });

    expect((await cancelItem(planned.id, planned.itemId)).statusCode).toBe(200);

    const cancelled = (await requestOf(planned.id, officer)).requested_items[0];
    expect([cancelled.state, cancelled.is_remainder_cancelled]).toEqual(['ISSUE_COMPLETE', true]);
    expect(await awaitingOn(pending)).toEqual({ [a]: '0', [b]: '0', [c]: '0' });
  });

  it('counts only the current Decision after a revise that follows an issue: A issued and dropped, C capped at the ค้างจ่าย (R7)', async () => {
    const { a, b, c, planned, pending } = await planOfQ18();
    await issued(planned.id, [[planned.itemId, a, '6']]);

    expect((await reviseAllow(planned.id, planned.itemId, [[b, '4'], [c, '6']])).statusCode).toBe(200);

    // 4 รีม is left: B 4 less nothing, C 6 less nothing but at most 4.
    expect((await requestOf(planned.id, officer)).requested_items[0].remaining_to_issue).toBe('4');
    expect(await awaitingOn(pending)).toEqual({ [a]: '0', [b]: '4', [c]: '4' });
  });

  it('subtracts what every Material Issue handed out of a Stock Material, under whichever Decision it was issued (R2; #310 review P1)', async () => {
    const { a, b, c, planned, pending } = await planOfQ18();
    // Two Material Issues of A 1 each, under Decision 1.
    await issued(planned.id, [[planned.itemId, a, '1']]);
    await issued(planned.id, [[planned.itemId, a, '1']]);
    expect(await awaitingOn(pending)).toEqual({ [a]: '4', [b]: '4', [c]: '0' });

    // Decision 2 plans A 6 again and B 2: the 2 issued under Decision 1 still count against A.
    expect((await reviseAllow(planned.id, planned.itemId, [[a, '6'], [b, '2']])).statusCode).toBe(200);

    expect(await awaitingOn(pending)).toEqual({ [a]: '4', [b]: '2', [c]: '0' });
  });

  it('takes part in no check: a Material Issue of all the Current Stock is accepted while another plan still awaits it (MSL-08, MC-19, R8)', async () => {
    const { a, b, c, requestable, pending } = await planOfQ18();
    // A holds 100 รีม, of which the first plan awaits 6; another Requested Item is given all 100 and handed them.
    const whole = await requestFor(requestable, '100');
    expect((await allow(whole.id, whole.itemId, [[a, '100']])).statusCode).toBe(200);
    expect(await awaitingOn(pending)).toEqual({ [a]: '106', [b]: '4', [c]: '0' });

    await issued(whole.id, [[whole.itemId, a, '100']]);

    expect((await materials.materialOf(a)).current_stock).toBe('0');
    expect(await awaitingOn(pending)).toEqual({ [a]: '6', [b]: '4', [c]: '0' });
  });

  it('counts and flags the Requested Items with ค้างจ่าย, ให้จ่าย and จ่ายบางส่วน, not those จ่ายเสร็จแล้ว, and the catalog changes stay allowed (Q25, R9–R11, SQ1)', async () => {
    const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
    const [ending, going] = [await stocked(requestable), await stocked(requestable)];
    // Four Requested Items of 2 รีม, each ให้จ่าย 1 from each: one left ให้จ่าย, one จ่ายบางส่วน, one จ่ายเสร็จแล้ว by
    // issue, one จ่ายเสร็จแล้ว by a Cancelled remainder.
    const allowedFor = async () => {
      const made = await requestFor(requestable, '2');
      expect((await allow(made.id, made.itemId, [[ending, '1'], [going, '1']])).statusCode).toBe(200);
      return made;
    };
    const allowed = await allowedFor();
    const partly = await allowedFor();
    await issued(partly.id, [[partly.itemId, ending, '1']]);
    const complete = await allowedFor();
    await issued(complete.id, [[complete.itemId, ending, '1'], [complete.itemId, going, '1']]);
    const remainderCancelled = await allowedFor();
    await issued(remainderCancelled.id, [[remainderCancelled.itemId, going, '1']]);
    expect((await cancelItem(remainderCancelled.id, remainderCancelled.itemId)).statusCode).toBe(200);
    // One more ให้จ่าย from `ending` alone, so the two counts differ (#310 review S3).
    const endingOnly = await requestFor(requestable, '1');
    expect((await allow(endingOnly.id, endingOnly.itemId, [[ending, '1']])).statusCode).toBe(200);
    const itemOf = async ({ id }: { id: string }) => (await requestOf(id, officer)).requested_items[0];
    expect(await Promise.all([allowed, partly, complete, remainderCancelled].map(async (made) => (await itemOf(made)).state))).toEqual([
      'ALLOWED',
      'PARTLY_ISSUED',
      'ISSUE_COMPLETE',
      'ISSUE_COMPLETE',
    ]);

    // The count on the Requestable Material read, before "เลิก", and on the Stock Material read, on "หยุดใช้" (R9).
    const requestableRead = await api.get(readonly, `/requestable-materials/${requestable}`);
    expect(requestableRead.statusCode).toBe(200);
    expect(
      Object.fromEntries(requestableRead.json().compatible_stock_materials.map(({ stock_material_id, allowed_requested_item_count }: any) => [stock_material_id, allowed_requested_item_count]))
    ).toEqual({ [ending]: 3, [going]: 2 });
    expect((await materials.materialOf(ending)).allowed_requested_item_count).toBe(3);
    expect((await materials.materialOf(going)).allowed_requested_item_count).toBe(2);

    // Neither catalog change is refused by a remainder (R11).
    expect((await end(requestable, ending)).statusCode).toBe(200);
    expect((await materials.inactivate(going, { expected_version: (await materials.materialOf(going)).version })).statusCode).toBe(200);

    // The flag on the two with ค้างจ่าย; the marks on every row, จ่ายเสร็จแล้ว too (R10, SQ1).
    const marked = { [ending]: { is_compatible: false, is_active: true }, [going]: { is_compatible: true, is_active: false } };
    for (const [made, warns] of [
      [allowed, true],
      [partly, true],
      [complete, false],
      [remainderCancelled, false],
    ] as const) {
      const read = await itemOf(made);
      expect(read.has_plan_warning).toBe(warns);
      expect(Object.fromEntries(read.decision.planned_allocations.map(({ stock_material, is_compatible }: any) => [stock_material.id, { is_compatible, is_active: stock_material.is_active }]))).toEqual(
        marked
      );
    }
  });
});
