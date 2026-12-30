import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { withCapabilityAnswer } from './support/capability-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialRequestHelpers } from './support/material-request-helpers.ts';
import { openingBalanceHelpers } from './support/opening-balance-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';

// F011-T1 (#271, #270): the Supply Officer decides a Pending Requested Item as ไม่ให้จ่าย with "พิจารณา" (MRQ-06,
// MRQ-13, MRQ-16, Q1, Q3, Q8, Q9, Q11, P1, P4, P9), the states it leaves (Q12, P3, P7), Cancel after it (MRQ-19, Q14,
// P5, P11) and who may decide (Q2, P8). The order tests are in material-request-decision-order.test.ts.
describe('Decision of a Requested Item (Seam A - F011-T1)', () => {
  let api: ApiHarness;
  let requester: Actor;
  let officer: Actor;
  let admin: Actor;
  let readonly: Actor;
  let custodian: Actor;
  let staff: Actor;
  let maintainer: Actor;
  // The Unit the Requestable Materials here are asked for in.
  let ream: string;

  const { unitNamed } = materialHelpers(() => ({ api, officer, reader: readonly }));
  const { offeredIn, item, created, requestOf, cancelItem, cancelRequest, decide, allow } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
  const { requestableOf, end, inactivate } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));
  const openingBalances = openingBalanceHelpers(() => ({ api, officer, reader: readonly }));

  type Answer = { statusCode: number; json: () => any; body: string };

  // A Material Request of `count` Pending Requested Items by `actor`: its id, version and Requested Item ids.
  // Each asks for 2 of a Requestable Material offered with one Compatible Stock Material, `stockMaterials` in the same
  // order (F011-T2).
  const pendingRequest = async (count = 2, actor: Actor = requester) => {
    const items = [];
    const stockMaterials: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const { requestable, stockMaterial } = await offeredIn();
      items.push(item(requestable));
      stockMaterials.push(stockMaterial);
    }
    const { material_request_id: id, version } = await created(items, {}, actor);
    const page = await requestOf(id, actor);
    return { id, version, items: page.requested_items.map(({ id: itemId }: any) => itemId) as string[], stockMaterials };
  };

  // A refused write: `status` with Feature 002's shape of `code` and a message holding `part`, and the Material Request
  // `id` as `reader` read it before (`before`), so that nothing was written.
  const expectRefused = async (res: Answer, status: number, code: string, part: string, id: string, before: unknown, reader: Actor = officer) => {
    expect(res.statusCode).toBe(status);
    expect(res.json()).toMatchObject({ code, message: expect.stringContaining(part) });
    expect(await requestOf(id, reader)).toEqual(before);
  };

  // A decide refused as VALIDATION_FAILED over its reason with `message`, carrying it as its one problem with `reason`,
  // why in a code and its figures (#369), and nothing written.
  const expectReasonRefused = async (res: Answer, message: string, reason: Record<string, unknown>, id: string, before: unknown) => {
    expect(res.json()).toEqual({ statusCode: 400, code: 'VALIDATION_FAILED', error: 'VALIDATION_FAILED', message, problems: [{ field: 'reason', message, ...reason }] });
    await expectRefused(res, 400, 'VALIDATION_FAILED', message, id, before);
  };

  // The whole body of a write refused with the current state (#270 P5): Feature 002's shape with the Material Request's
  // version and state now, the Requested Item's state when the write names one, and the version it expected.
  const refusalBody = (code: string, message: string, current: Record<string, unknown>, expectedVersion: number) => ({
    statusCode: 409,
    code,
    error: code,
    message,
    current_values: current,
    expected_values: { version: expectedVersion },
  });

  // An account holding the Requester role and the Supply Officer's too (Q3).
  const requesterAndOfficer = async (username: string): Promise<Actor> => {
    const both = await api.actor(username, 'REQUESTER');
    await api.pool.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'SUPPLY_OFFICER')`, [both.id]);
    return both;
  };

  beforeAll(async () => {
    api = await startApiHarness();
    requester = await api.actor('requester_decide', 'REQUESTER');
    officer = await api.actor('officer_decide', 'SUPPLY_OFFICER');
    admin = await api.actor('admin_decide', 'ADMINISTRATOR');
    readonly = await api.actor('readonly_decide', 'READ_ONLY');
    custodian = await api.actor('custodian_decide', 'ASSET_CUSTODIAN');
    staff = await api.actor('staff_decide', 'VERIFICATION_STAFF');
    maintainer = await api.actor('maintainer_decide', 'SYSTEM_MAINTAINER');
    ream = await unitNamed('รีม');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  describe('ไม่ให้จ่าย (MRQ-06, MRQ-16, Q8, Q11, P1, P4, P9)', () => {
    it('decides one Pending Requested Item with a reason: the first Decision with who and when, the version moved by one, a history line naming it, and the others left Pending', async () => {
      const { id, version, items } = await pendingRequest(2);
      const before = await requestOf(id, officer);

      const startedAt = Date.now();
      const res = await decide(id, items[1], { version, reason: 'ไม่มีงบประมาณ\nไตรมาสนี้' });
      expect(res.statusCode).toBe(200);
      const page = await requestOf(id, officer);
      // It answers with the Material Request as the page reads it (#270 API contracts).
      expect(res.json()).toEqual(page);

      expect(page).toMatchObject({ version: version + 1, state: 'PENDING' });
      const [first, second] = page.requested_items;
      expect(first).toEqual({ ...before.requested_items[0], can_decide: true });
      expect(second).toEqual({
        ...before.requested_items[1],
        state: 'DENIED',
        can_decide: false,
        // F011-T4: the Supply Officer may revise it.
        can_revise: true,
        decision: {
          number: 1,
          allowed_quantity: null,
          is_partial: false,
          reason: 'ไม่มีงบประมาณ\nไตรมาสนี้',
          decided_by: officer.id,
          decided_by_username: 'officer_decide',
          decided_at: expect.any(String),
          planned_allocations: [],
        },
      });
      // Decided At is the time of the write (Q9).
      expect(Date.parse(second.decision.decided_at)).toBeGreaterThanOrEqual(startedAt - 1000);
      expect(Date.parse(second.decision.decided_at)).toBeLessThanOrEqual(Date.now());
      // The history names the Requested Item and not the reason, which stays on the Decision (P9).
      expect(page.history.slice(before.history.length)).toEqual([
        {
          version: version + 1,
          kind: 'REQUESTED_ITEM_DECIDED',
          requested_item_ids: [items[1]],
          note: null,
          issue_number: null,
          // F013-T1 (#333 R9): a Material Return's Return Number, null for every other kind.
          return_number: null,
          // F013-T5 (#337 R6): a Replacement's Replacement Number, null for every other kind.
          replacement_number: null,
          recorded_by: officer.id,
          recorded_by_username: 'officer_decide',
          recorded_at: second.decision.decided_at,
        },
      ]);
    });

    it('needs a reason: one left out, null or blank is refused, writing nothing', async () => {
      const { id, version, items } = await pendingRequest(1);
      const before = await requestOf(id, officer);
      const url = `/material-requests/${id}/requested-items/${items[0]}/decision`;
      const message = 'reason is required when the outcome is DENIED';

      const required = { code: 'REQUIRED' };
      await expectReasonRefused(await api.post(officer, url, { expected_version: version, outcome: 'DENIED' }, { 'x-retry-token': crypto.randomUUID() }), message, required, id, before);
      await expectReasonRefused(await decide(id, items[0], { version, reason: null }), message, required, id, before);
      await expectReasonRefused(await decide(id, items[0], { version, reason: ' \n\t ' }), message, required, id, before);
    });

    it('takes a reason of 500 characters, trimmed, and refuses one character more, writing nothing', async () => {
      const { id, version, items } = await pendingRequest(1);
      const before = await requestOf(id, officer);

      await expectReasonRefused(await decide(id, items[0], { version, reason: 'ก'.repeat(501) }), 'reason must be at most 500 characters', { code: 'TOO_LONG', max_length: 500 }, id, before);
      expect((await decide(id, items[0], { version, reason: ` ${'ก'.repeat(500)} ` })).statusCode).toBe(200);
      expect((await requestOf(id, officer)).requested_items[0].decision.reason).toBe('ก'.repeat(500));
    });

    it('keeps tab and line breaks inside a reason, and refuses any other control character', async () => {
      const { id, version, items } = await pendingRequest(1);
      const before = await requestOf(id, officer);

      await expectReasonRefused(await decide(id, items[0], { version, reason: 'ไม่มี\u0007งบ' }), 'reason must not contain control characters', { code: 'CONTROL_CHARACTERS' }, id, before);
      expect((await decide(id, items[0], { version, reason: 'ไม่มี\tงบ\nขอบคุณ' })).statusCode).toBe(200);
      expect((await requestOf(id, officer)).requested_items[0].decision.reason).toBe('ไม่มี\tงบ\nขอบคุณ');
    });

    it('refuses an outcome other than ให้จ่าย and ไม่ให้จ่าย, a Planned Allocation without its two fields or with another, a date, and an expected version that is not a positive whole number', async () => {
      const { id, version, items } = await pendingRequest(1);
      const before = await requestOf(id, officer);
      const url = `/material-requests/${id}/requested-items/${items[0]}/decision`;
      const base = { expected_version: version, outcome: 'DENIED', reason: 'ไม่มีงบประมาณ' };
      const allowed = { ...base, outcome: 'ALLOWED' };
      const stockMaterial = crypto.randomUUID();

      // Each payload breaks one rule, named by its own message.
      for (const [payload, problem] of [
        [{ ...base, outcome: 'PARTIAL' }, 'outcome: Invalid option: expected one of "ALLOWED"|"DENIED"'],
        [{ ...base, outcome: undefined }, 'outcome: Invalid option: expected one of "ALLOWED"|"DENIED"'],
        [{ ...allowed, planned_allocations: [{ stock_material_id: stockMaterial }] }, 'planned_allocations.0.quantity: Invalid input: expected string, received undefined'],
        [{ ...allowed, planned_allocations: [{ quantity: '1' }] }, 'planned_allocations.0.stock_material_id: Invalid input: expected string, received undefined'],
        [{ ...allowed, planned_allocations: [{ stock_material_id: stockMaterial, quantity: 1 }] }, 'planned_allocations.0.quantity: Invalid input: expected string, received number'],
        [{ ...allowed, planned_allocations: [{ stock_material_id: stockMaterial, quantity: '1', unit_id: stockMaterial }] }, 'planned_allocations.0: Unrecognized key: "unit_id"'],
        [{ ...allowed, planned_allocations: {} }, 'planned_allocations: Invalid input: expected array, received object'],
        [{ ...base, decided_at: '2026-01-01T00:00:00Z' }, ': Unrecognized key: "decided_at"'],
        [{ ...base, expected_version: undefined }, 'expected_version: Invalid input: expected number, received undefined'],
        [{ ...base, expected_version: 0 }, 'expected_version: Too small: expected number to be >0'],
        [{ ...base, expected_version: 1.5 }, 'expected_version: Invalid input: expected int, received number'],
        [{ ...base, expected_version: String(version) }, 'expected_version: Invalid input: expected number, received string'],
      ] as [Record<string, unknown>, string][]) {
        const res = await api.post(officer, url, payload, { 'x-retry-token': crypto.randomUUID() });
        await expectRefused(res, 400, 'VALIDATION_FAILED', problem, id, before);
        expect(res.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: `Invalid request payload: ${problem}` });
      }
    });
  });

  describe('a Requested Item like any other (MRQ-07, Q3, Q5)', () => {
    it("decides the Supply Officer's own Material Request, answering it as its Requester reads it, the history showing the same person asked and decided", async () => {
      const both = await requesterAndOfficer('requester_officer_decide');
      const { id, version, items } = await pendingRequest(3, both);

      const res = await decide(id, items[0], { version, actor: both });

      expect(res.statusCode).toBe(200);
      const page = await requestOf(id, both);
      // The answer offers the Cancels as the page does to its Requester holding material-request:create (#270 API
      // contracts).
      expect(res.json()).toEqual(page);
      expect(page.can_cancel).toBe(true);
      expect(page.requested_items.map(({ state, can_decide, can_cancel }: any) => [state, can_decide, can_cancel])).toEqual([
        ['DENIED', false, false],
        ['PENDING', true, true],
        ['PENDING', true, true],
      ]);
      expect(page.requested_items[0].decision).toMatchObject({ decided_by: both.id, decided_by_username: 'requester_officer_decide' });
      expect(page.history.map(({ kind, recorded_by }: any) => [kind, recorded_by])).toEqual([
        ['CREATED', both.id],
        ['REQUESTED_ITEM_DECIDED', both.id],
      ]);

      // Without material-request:create the answer offers no Cancel, though the Material Request is theirs.
      const withoutCreate = await withCapabilityAnswer(api.app, 'material-request:create', async () => false, () => decide(id, items[1], { version: version + 1, actor: both }));
      expect(withoutCreate.statusCode).toBe(200);
      expect(withoutCreate.json().can_cancel).toBe(false);
      expect(withoutCreate.json().requested_items.map(({ can_cancel }: any) => can_cancel)).toEqual([false, false, false]);
      expect((await requestOf(id, both)).requested_items.map(({ can_cancel }: any) => can_cancel)).toEqual([false, false, true]);
    });

    it('decides a Requested Item whose Requestable Material has gone Inactive, and one whose Requestable Material has no current Compatible Stock Material', async () => {
      const inactiveLater = await offeredIn();
      const endedLater = await offeredIn();
      const { material_request_id: id } = await created([item(inactiveLater.requestable), item(endedLater.requestable)]);
      expect((await inactivate(inactiveLater.requestable)).statusCode).toBe(200);
      expect((await end(endedLater.requestable, endedLater.stockMaterial)).statusCode).toBe(200);
      expect((await requestableOf(endedLater.requestable)).compatible_stock_materials.filter(({ is_current }: any) => is_current)).toEqual([]);
      const items = (await requestOf(id, officer)).requested_items;
      expect(items.map(({ can_decide }: any) => can_decide)).toEqual([true, true]);

      expect((await decide(id, items[0].id)).statusCode).toBe(200);
      expect((await decide(id, items[1].id)).statusCode).toBe(200);

      expect((await requestOf(id, officer)).requested_items.map(({ state }: any) => state)).toEqual(['DENIED', 'DENIED']);
    });

    it('adds no Stock Movement and leaves every Current Stock as it was, for ไม่ให้จ่าย and for ให้จ่าย above that Current Stock (MRQ-07, Q7)', async () => {
      const { requestable, stockMaterial } = await offeredIn();
      await openingBalances.confirmed([openingBalances.line(stockMaterial, ream, '7')]);
      const { material_request_id: id, version } = await created([item(requestable, '3')]);
      const itemId = (await requestOf(id)).requested_items[0].id;
      const { material_request_id: aboveId } = await created([item(requestable, '9')]);
      const aboveItem = (await requestOf(aboveId)).requested_items[0].id;
      const stockOf = async () => [
        (await api.get(officer, '/stock-materials?limit=100')).json(),
        (await api.get(officer, `/stock-materials/${stockMaterial}`)).json(),
        (await api.get(officer, `/stock-materials/${stockMaterial}/stock-movements`)).json(),
      ];
      const before = await stockOf();
      expect(before[1]).toMatchObject({ current_stock: '7', has_stock_movement: true });

      expect((await decide(id, itemId, { version })).statusCode).toBe(200);
      // A plan above the Current Stock of 7 saves: no stock figure takes part in a check.
      const above = await allow(aboveId, aboveItem, [[stockMaterial, '9']]);
      expect(above.statusCode).toBe(200);
      expect(above.json().requested_items[0]).toMatchObject({ state: 'ALLOWED', decision: { allowed_quantity: '9', is_partial: false } });

      // F011-T6 (#276 R3): the page counts the ให้จ่าย Requested Item that plans it, a count and no stock figure.
      expect(await stockOf()).toEqual([before[0], { ...before[1], allowed_requested_item_count: 1 }, before[2]]);
    });
  });

  describe('refused (Q14, Q21, P4, P5)', () => {
    it('refuses a Requested Item that is ไม่ให้จ่าย, one Cancelled and one ให้จ่าย, at the version the Material Request has, with the current states', async () => {
      const { id, version, items, stockMaterials } = await pendingRequest(3);
      expect((await decide(id, items[0], { version })).statusCode).toBe(200);
      expect((await cancelItem(id, items[1], { version: version + 1 })).statusCode).toBe(200);
      const before = await requestOf(id, officer);

      const decided = await decide(id, items[0], { version: version + 2 });
      await expectRefused(decided, 409, 'NOT_PENDING', 'The Requested Item is not Pending', id, before);
      expect(decided.json()).toEqual(refusalBody('NOT_PENDING', 'The Requested Item is not Pending', { version: version + 2, state: 'PENDING', requested_item_state: 'DENIED' }, version + 2));
      const cancelled = await decide(id, items[1], { version: version + 2 });
      await expectRefused(cancelled, 409, 'NOT_PENDING', 'The Requested Item is not Pending', id, before);
      expect(cancelled.json()).toEqual(refusalBody('NOT_PENDING', 'The Requested Item is not Pending', { version: version + 2, state: 'PENDING', requested_item_state: 'CANCELLED' }, version + 2));

      // F011-T2: once the last is ให้จ่าย, the Material Request is พิจารณาแล้ว; neither outcome decides it again.
      expect((await allow(id, items[2], [[stockMaterials[2], '2']], { version: version + 2 })).statusCode).toBe(200);
      const allowedBefore = await requestOf(id, officer);
      for (const res of [await allow(id, items[2], [[stockMaterials[2], '1']], { version: version + 3, reason: 'น้อยลง' }), await decide(id, items[2], { version: version + 3 })]) {
        await expectRefused(res, 409, 'NOT_PENDING', 'The Requested Item is not Pending', id, allowedBefore);
        expect(res.json()).toEqual(refusalBody('NOT_PENDING', 'The Requested Item is not Pending', { version: version + 3, state: 'DECIDED', requested_item_state: 'ALLOWED' }, version + 3));
      }
    });

    it('refuses a version other than the one the Material Request has, with the current state', async () => {
      const { id, version, items } = await pendingRequest(2);
      expect((await decide(id, items[0], { version })).statusCode).toBe(200);
      const before = await requestOf(id, officer);

      for (const stale of [version, version + 2]) {
        const res = await decide(id, items[1], { version: stale });
        await expectRefused(res, 409, 'STALE_BEFORE_CONFLICT', 'The Material Request changed since it was read', id, before);
        expect(res.json()).toEqual(
          refusalBody('STALE_BEFORE_CONFLICT', 'The Material Request changed since it was read', { version: version + 1, state: 'PENDING', requested_item_state: 'PENDING' }, stale)
        );
      }
    });

    it('checks the version before whether the Requested Item is Pending', async () => {
      const { id, version, items } = await pendingRequest(1);
      expect((await decide(id, items[0], { version })).statusCode).toBe(200);
      const before = await requestOf(id, officer);

      const res = await decide(id, items[0], { version });

      await expectRefused(res, 409, 'STALE_BEFORE_CONFLICT', 'The Material Request changed since it was read', id, before);
      expect(res.json()).toEqual(
        refusalBody('STALE_BEFORE_CONFLICT', 'The Material Request changed since it was read', { version: version + 1, state: 'DENIED', requested_item_state: 'DENIED' }, version)
      );
    });

    it('answers 404 for a Material Request that does not exist or a Requested Item not of it, and 400 for an id that is not a UUID', async () => {
      const { id, version, items } = await pendingRequest(1);
      const other = await pendingRequest(1);
      const before = await requestOf(id, officer);

      await expectRefused(await decide(crypto.randomUUID(), items[0], { version }), 404, 'NOT_FOUND', 'Material Request not found', id, before);
      await expectRefused(await decide(id, other.items[0], { version }), 404, 'NOT_FOUND', 'Requested Item not found', id, before);
      await expectRefused(await decide(id, crypto.randomUUID(), { version }), 404, 'NOT_FOUND', 'Requested Item not found', id, before);
      await expectRefused(await decide(id, 'not-a-uuid', { version }), 400, 'INVALID_ID', 'Requested Item ID must be a valid UUID string', id, before);
      await expectRefused(await decide('not-a-uuid', items[0], { version }), 400, 'INVALID_ID', 'Material Request ID must be a valid UUID string', id, before);
      expect((await requestOf(other.id, officer)).requested_items[0].state).toBe('PENDING');
    });
  });

  describe('what each reader sees (Q2, Q19, P6)', () => {
    it('gives the Requester, the Administrator and the Supply Officer the same Decision, its Planned Allocations only to the two holding material-request:view, and offers "พิจารณา" only to the Supply Officer while a Requested Item is Pending', async () => {
      const { id, version, items } = await pendingRequest(3);
      expect((await decide(id, items[1], { version, reason: 'ไม่อยู่ในรายการจัดซื้อ' })).statusCode).toBe(200);
      expect((await cancelItem(id, items[2], { version: version + 1 })).statusCode).toBe(200);

      const seenBy = await Promise.all([requestOf(id, officer), requestOf(id, admin), requestOf(id, requester)]);

      const decision = { number: 1, allowed_quantity: null, is_partial: false, reason: 'ไม่อยู่ในรายการจัดซื้อ', decided_by: officer.id, decided_by_username: 'officer_decide', decided_at: expect.any(String) };
      // ไม่ให้จ่าย has no Planned Allocation; the Requester, who does not hold material-request:view, gets no key for them (P6).
      for (const [page, seen] of [
        [seenBy[0], { ...decision, planned_allocations: [] }],
        [seenBy[1], { ...decision, planned_allocations: [] }],
        [seenBy[2], decision],
      ]) {
        expect(page.requested_items.map(({ state, decision: current }: any) => [state, current])).toEqual([
          ['PENDING', null],
          ['DENIED', seen],
          ['CANCELLED', null],
        ]);
        expect(page.history.map(({ kind, requested_item_ids, recorded_by_username }: any) => [kind, requested_item_ids, recorded_by_username])).toEqual([
          ['CREATED', null, 'requester_decide'],
          ['REQUESTED_ITEM_DECIDED', [items[1]], 'officer_decide'],
          ['REQUESTED_ITEM_CANCELLED', [items[2]], 'requester_decide'],
        ]);
      }
      const [byOfficer, byAdmin, byRequester] = seenBy;
      expect(byOfficer.requested_items.map(({ can_decide }: any) => can_decide)).toEqual([true, false, false]);
      expect(byAdmin.requested_items.map(({ can_decide }: any) => can_decide)).toEqual([false, false, false]);
      expect(byRequester.requested_items.map(({ can_decide }: any) => can_decide)).toEqual([false, false, false]);
      expect(byRequester.requested_items[1].decision.decided_at).toBe(byOfficer.requested_items[1].decision.decided_at);
    });
  });

  describe('states (Q12, P3, P7)', () => {
    it('gives each Requested Item and Material Request its state in every combination of Pending, ให้จ่าย, ไม่ให้จ่าย and Cancelled, in the page, both lists and each filter', async () => {
      const owner = await api.actor('requester_decide_states', 'REQUESTER');
      // Each Material Request's Requested Items in the states it is brought to, and the state it then has.
      const combinations: [string[], string][] = [
        [['PENDING'], 'PENDING'],
        [['DENIED'], 'DENIED'],
        [['CANCELLED'], 'CANCELLED'],
        [['PENDING', 'DENIED'], 'PENDING'],
        [['PENDING', 'CANCELLED'], 'PENDING'],
        [['DENIED', 'CANCELLED'], 'DENIED'],
        [['DENIED', 'DENIED'], 'DENIED'],
        [['CANCELLED', 'CANCELLED'], 'CANCELLED'],
        [['PENDING', 'DENIED', 'CANCELLED'], 'PENDING'],
        // F011-T2 (#270 Q12): พิจารณาแล้ว once none is Pending and any is ให้จ่าย.
        [['ALLOWED'], 'DECIDED'],
        [['PENDING', 'ALLOWED'], 'PENDING'],
        [['ALLOWED', 'DENIED'], 'DECIDED'],
        [['ALLOWED', 'CANCELLED'], 'DECIDED'],
        [['DENIED', 'ALLOWED', 'CANCELLED'], 'DECIDED'],
      ];
      const made: { id: string; state: string }[] = [];
      for (const [itemStates, state] of combinations) {
        const request = await pendingRequest(itemStates.length, owner);
        let version = request.version;
        for (const [index, itemState] of itemStates.entries()) {
          if (itemState === 'DENIED') {
            expect((await decide(request.id, request.items[index], { version })).statusCode).toBe(200);
            version += 1;
          }
          if (itemState === 'ALLOWED') {
            expect((await allow(request.id, request.items[index], [[request.stockMaterials[index], '2']], { version })).statusCode).toBe(200);
            version += 1;
          }
          if (itemState === 'CANCELLED') {
            expect((await cancelItem(request.id, request.items[index], { version, actor: owner })).statusCode).toBe(200);
            version += 1;
          }
        }
        const page = await requestOf(request.id, owner);
        expect([page.requested_items.map(({ state: itemState }: any) => itemState), page.state]).toEqual([itemStates, state]);
        made.push({ id: request.id, state });
      }

      const ids = new Set(made.map(({ id }) => id));
      // Each list's rows of these Material Requests under `filter`, as [id, state].
      const rowsOf = async (url: string, actor: Actor, filter: string) => {
        const res = await api.get(actor, `${url}?state=${filter}&limit=100`);
        expect(res.statusCode).toBe(200);
        return res
          .json()
          .items.filter(({ id }: any) => ids.has(id))
          .map(({ id, state }: any) => [id, state])
          .sort();
      };
      for (const filter of ['pending', 'decided', 'denied', 'cancelled', 'all']) {
        const expected = made
          .filter(({ state }) => filter === 'all' || state === filter.toUpperCase())
          .map(({ id, state }) => [id, state])
          .sort();
        expect(expected.length).toBeGreaterThan(0);
        expect(await rowsOf('/my-material-requests', owner, filter)).toEqual(expected);
        expect(await rowsOf('/material-requests', officer, filter)).toEqual(expected);
      }
      // Every state unless one is named, in both lists (Q19); the page, not the API, opens "คำขอเบิก" on รอพิจารณา (Q20).
      for (const [url, actor] of [
        ['/my-material-requests?limit=100', owner],
        ['/material-requests?limit=100', officer],
      ] as [string, Actor][]) {
        const everyRow = (await api.get(actor, url)).json().items;
        expect(everyRow.filter(({ id }: any) => ids.has(id))).toHaveLength(made.length);
      }
      const unknown = await api.get(owner, '/my-material-requests?state=allowed');
      expect(unknown.statusCode).toBe(400);
      expect(unknown.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringContaining('Invalid query: state: ') });
    });

    it('counts in the Pending count of a Requestable Material only its Requested Items with no Decision and no Cancel (Q12)', async () => {
      const { requestable, stockMaterial } = await offeredIn();
      const requests = [];
      for (let i = 0; i < 4; i += 1) {
        const { material_request_id: id, version } = await created([item(requestable)]);
        requests.push({ id, version, item: (await requestOf(id)).requested_items[0].id });
      }
      expect((await requestableOf(requestable)).pending_requested_item_count).toBe(4);

      expect((await decide(requests[0].id, requests[0].item, { version: requests[0].version })).statusCode).toBe(200);
      expect((await requestableOf(requestable)).pending_requested_item_count).toBe(3);
      expect((await cancelItem(requests[1].id, requests[1].item, { version: requests[1].version })).statusCode).toBe(200);
      expect((await requestableOf(requestable)).pending_requested_item_count).toBe(2);
      // F011-T2: nor one that is ให้จ่าย.
      expect((await allow(requests[2].id, requests[2].item, [[stockMaterial, '1']], { version: requests[2].version, reason: 'มีไม่พอ' })).statusCode).toBe(200);
      expect((await requestableOf(requestable)).pending_requested_item_count).toBe(1);
    });
  });

  describe('Cancel after a Decision (MRQ-19, Q14, P5, P11)', () => {
    it('offers no Cancel on a Requested Item that is ไม่ให้จ่าย, and refuses its Cancel as NOT_CANCELLABLE with the current state', async () => {
      const { id, version, items } = await pendingRequest(2);
      expect((await decide(id, items[0], { version })).statusCode).toBe(200);
      const before = await requestOf(id);
      expect(before.requested_items.map(({ state, can_cancel }: any) => [state, can_cancel])).toEqual([
        ['DENIED', false],
        ['PENDING', true],
      ]);

      const res = await cancelItem(id, items[0], { version: version + 1 });

      await expectRefused(res, 409, 'NOT_CANCELLABLE', 'The Requested Item is DENIED and cannot be Cancelled', id, before, requester);
      expect(res.json()).toEqual(
        refusalBody('NOT_CANCELLABLE', 'The Requested Item is DENIED and cannot be Cancelled', { version: version + 1, state: 'PENDING', requested_item_state: 'DENIED' }, version + 1)
      );
    });

    it('Cancels with the Material Request only its Pending Requested Items, naming them, and leaves those that are ไม่ให้จ่าย as they are', async () => {
      const { id, version, items } = await pendingRequest(3);
      expect((await decide(id, items[1], { version })).statusCode).toBe(200);
      const decided = (await requestOf(id)).requested_items[1];
      expect((await requestOf(id)).can_cancel).toBe(true);

      expect((await cancelRequest(id, { version: version + 1, note: 'ไม่ใช้แล้ว' })).statusCode).toBe(200);

      const page = await requestOf(id);
      expect(page.requested_items.map(({ state }: any) => state)).toEqual(['CANCELLED', 'DENIED', 'CANCELLED']);
      expect(page.requested_items[1]).toEqual(decided);
      expect(page).toMatchObject({ state: 'DENIED', version: version + 2, can_cancel: false });
      expect(page.history.at(-1)).toMatchObject({ kind: 'MATERIAL_REQUEST_CANCELLED', requested_item_ids: [items[0], items[2]], note: 'ไม่ใช้แล้ว' });
    });

    it('Cancels a Requested Item that is ให้จ่าย, which keeps its Decision on the page and in the history (F011-T2, P11)', async () => {
      const { id, version, items, stockMaterials } = await pendingRequest(2);
      expect((await allow(id, items[0], [[stockMaterials[0], '1']], { version, reason: 'มีไม่พอ' })).statusCode).toBe(200);
      const allowed = await requestOf(id);
      expect(allowed.requested_items.map(({ state, can_cancel }: any) => [state, can_cancel])).toEqual([
        ['ALLOWED', true],
        ['PENDING', true],
      ]);

      expect((await cancelItem(id, items[0], { version: version + 1, note: 'ได้จากที่อื่นแล้ว' })).statusCode).toBe(200);

      const page = await requestOf(id);
      expect(page.requested_items[0]).toMatchObject({ state: 'CANCELLED', can_cancel: false, can_decide: false, cancel_note: 'ได้จากที่อื่นแล้ว', decision: allowed.requested_items[0].decision });
      expect(page).toMatchObject({ state: 'PENDING', version: version + 2 });
      expect(page.history.map(({ kind, requested_item_ids }: any) => [kind, requested_item_ids])).toEqual([
        ['CREATED', null],
        ['REQUESTED_ITEM_DECIDED', [items[0]]],
        ['REQUESTED_ITEM_CANCELLED', [items[0]]],
      ]);
    });

    it('Cancels with the Material Request its Pending and ให้จ่าย Requested Items, naming them, and leaves the one that is ไม่ให้จ่าย (F011-T2, P11)', async () => {
      const { id, version, items, stockMaterials } = await pendingRequest(3);
      expect((await allow(id, items[0], [[stockMaterials[0], '2']], { version })).statusCode).toBe(200);
      expect((await decide(id, items[1], { version: version + 1 })).statusCode).toBe(200);
      expect(await requestOf(id)).toMatchObject({ state: 'PENDING', can_cancel: true });

      expect((await cancelRequest(id, { version: version + 2, note: 'ไม่ใช้แล้ว' })).statusCode).toBe(200);

      const page = await requestOf(id);
      expect(page.requested_items.map(({ state }: any) => state)).toEqual(['CANCELLED', 'DENIED', 'CANCELLED']);
      expect(page).toMatchObject({ state: 'DENIED', version: version + 3, can_cancel: false });
      expect(page.history.at(-1)).toMatchObject({ kind: 'MATERIAL_REQUEST_CANCELLED', requested_item_ids: [items[0], items[2]], note: 'ไม่ใช้แล้ว' });
    });

    it('refuses the Cancel of a Material Request none of whose Requested Items can be Cancelled, and does not offer it', async () => {
      const { id, version, items } = await pendingRequest(2);
      expect((await decide(id, items[0], { version })).statusCode).toBe(200);
      expect((await cancelItem(id, items[1], { version: version + 1 })).statusCode).toBe(200);
      const before = await requestOf(id);
      expect(before).toMatchObject({ state: 'DENIED', can_cancel: false });

      const res = await cancelRequest(id, { version: version + 2 });

      await expectRefused(res, 409, 'NOT_CANCELLABLE', 'The Material Request has no Requested Item that can be Cancelled', id, before, requester);
      expect(res.json()).toEqual(refusalBody('NOT_CANCELLABLE', 'The Material Request has no Requested Item that can be Cancelled', { version: version + 2, state: 'DENIED' }, version + 2));
    });
  });

  describe('permissions (Q2, P8)', () => {
    it('lets only the Supply Officer decide, and refuses the six other roles and anyone without a session, writing nothing', async () => {
      const { id, version, items } = await pendingRequest(1);
      const before = await requestOf(id, officer);

      for (const other of [admin, readonly, custodian, staff, maintainer, requester]) {
        const res = await decide(id, items[0], { version, actor: other });
        expect(res.statusCode).toBe(403);
        expect(res.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
      }
      const anonymous = await api.app.inject({
        method: 'POST',
        url: `/material-requests/${id}/requested-items/${items[0]}/decision`,
        headers: { 'content-type': 'application/json', 'x-retry-token': crypto.randomUUID() },
        payload: { expected_version: version, outcome: 'DENIED', reason: 'ไม่มีงบประมาณ' },
      });
      expect([401, 403]).toContain(anonymous.statusCode);
      expect(await requestOf(id, officer)).toEqual(before);
      expect((await decide(id, items[0], { version })).statusCode).toBe(200);
    });

    // The actor holds every role, so a gate on any other capability would let them through.
    it('needs material-request:decide itself, and fails closed when the lookup fails, writing nothing', async () => {
      const everyone = await api.actor('officer_decide_gate', 'SUPPLY_OFFICER');
      for (const role of ['SYSTEM_MAINTAINER', 'ADMINISTRATOR', 'READ_ONLY', 'ASSET_CUSTODIAN', 'VERIFICATION_STAFF', 'REQUESTER']) {
        await api.pool.query('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)', [everyone.id, role]);
      }
      const { id, version, items } = await pendingRequest(1, everyone);
      const before = await requestOf(id, everyone);
      const write = () => decide(id, items[0], { version, actor: everyone });

      const denied = await withCapabilityAnswer(api.app, 'material-request:decide', async () => false, write);
      expect(denied.statusCode).toBe(403);
      expect(denied.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
      const failed = await withCapabilityAnswer(api.app, 'material-request:decide', async () => { throw new Error('lookup failed'); }, write);
      expect(failed.statusCode).toBe(500);
      expect(failed.json().error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected internal server error occurred.' });
      expect(await requestOf(id, everyone)).toEqual(before);
      expect((await write()).statusCode).toBe(200);
    });

    // The page offers "พิจารณา" from the same capability, so a lost grant takes it away (P6).
    it('offers "พิจารณา" only while the reader holds material-request:decide, and fails closed when the lookup fails', async () => {
      const { id } = await pendingRequest(1);
      const read = () => api.get(officer, `/material-requests/${id}`);

      expect((await read()).json().requested_items[0].can_decide).toBe(true);
      const denied = await withCapabilityAnswer(api.app, 'material-request:decide', async () => false, read);
      expect(denied.statusCode).toBe(200);
      expect(denied.json().requested_items[0].can_decide).toBe(false);
      const failed = await withCapabilityAnswer(api.app, 'material-request:decide', async () => { throw new Error('lookup failed'); }, read);
      expect(failed.statusCode).toBe(500);
      expect(failed.json().error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected internal server error occurred.' });
    });

    it('needs the CSRF token, and an inactive user is refused', async () => {
      const leaving = await api.actor('officer_decide_inactive', 'SUPPLY_OFFICER');
      const { id, version, items } = await pendingRequest(1);
      const before = await requestOf(id, officer);
      const noToken = await api.app.inject({
        method: 'POST',
        url: `/material-requests/${id}/requested-items/${items[0]}/decision`,
        headers: { 'content-type': 'application/json', 'x-retry-token': crypto.randomUUID(), cookie: leaving.cookie },
        payload: { expected_version: version, outcome: 'DENIED', reason: 'ไม่มีงบประมาณ' },
      });
      expect(noToken.statusCode).toBe(403);
      expect(await requestOf(id, officer)).toEqual(before);

      await api.pool.query('UPDATE users SET is_active = false WHERE id = $1', [leaving.id]);
      expect([401, 403]).toContain((await decide(id, items[0], { version, actor: leaving })).statusCode);
      expect(await requestOf(id, officer)).toEqual(before);
    });
  });

  describe('retry token (Q21)', () => {
    it('needs a token', async () => {
      const { id, version, items } = await pendingRequest(1);
      const before = await requestOf(id, officer);

      const res = await api.post(officer, `/material-requests/${id}/requested-items/${items[0]}/decision`, { expected_version: version, outcome: 'DENIED', reason: 'ไม่มีงบประมาณ' });

      await expectRefused(res, 400, 'VALIDATION_FAILED', 'retry token', id, before);
    });

    it('answers an identical replay with the first answer and writes nothing, even after the Material Request moved on', async () => {
      const { id, version, items } = await pendingRequest(2);
      const token = crypto.randomUUID();
      const first = await decide(id, items[0], { version, reason: 'ส่งซ้ำ', token });
      expect(first.statusCode).toBe(200);
      expect((await decide(id, items[1], { version: version + 1 })).statusCode).toBe(200);
      const before = await requestOf(id, officer);

      const replay = await decide(id, items[0], { version, reason: 'ส่งซ้ำ', token });

      expect(replay.statusCode).toBe(200);
      expect(replay.json()).toEqual(first.json());
      expect(await requestOf(id, officer)).toEqual(before);
    });

    it('refuses the same token with one field of the payload changed, and writes nothing', async () => {
      const { id, version, items } = await pendingRequest(2);
      const other = await pendingRequest(1);
      const token = crypto.randomUUID();
      expect((await decide(id, items[0], { version, reason: 'เดิม', token })).statusCode).toBe(200);
      const before = await requestOf(id, officer);
      const otherBefore = await requestOf(other.id, officer);

      for (const changed of [
        () => decide(other.id, items[0], { version, reason: 'เดิม', token }),
        () => decide(id, items[1], { version, reason: 'เดิม', token }),
        () => decide(id, items[0], { version: version + 1, reason: 'เดิม', token }),
        () => decide(id, items[0], { version, reason: 'ใหม่', token }),
      ]) {
        const res = await changed();
        expect(res.statusCode).toBe(409);
        expect(res.json()).toMatchObject({ code: 'RETRY_TOKEN_PAYLOAD_MISMATCH', message: 'Retry token reused with different payload is rejected without writes' });
      }
      expect(await requestOf(id, officer)).toEqual(before);
      expect(await requestOf(other.id, officer)).toEqual(otherBefore);
    });

    it("keeps a decide's token apart from a Cancel's of the same person", async () => {
      const both = await requesterAndOfficer('requester_officer_decide_token');
      const { id, version, items } = await pendingRequest(2, both);
      const token = crypto.randomUUID();

      expect((await decide(id, items[0], { version, token, actor: both })).statusCode).toBe(200);
      const cancel = await cancelItem(id, items[1], { version: version + 1, token, actor: both });

      expect(cancel.statusCode).toBe(200);
      expect((await requestOf(id, both)).requested_items.map(({ state }: any) => state)).toEqual(['DENIED', 'CANCELLED']);
    });
  });
});
