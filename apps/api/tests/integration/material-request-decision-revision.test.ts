import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { withCapabilityAnswer } from './support/capability-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialRequestHelpers } from './support/material-request-helpers.ts';
import { openingBalanceHelpers } from './support/opening-balance-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';

// F011-T4 (#274, #270): a Supply Officer replaces the Decision of a decided Requested Item with "แก้ผลการพิจารณา"
// (MRQ-30, MRQ-34, Q13, Q18, Q19, Q21, Q22, P4–P6, P9; start decisions 7339287168). The order tests, rows O1–O22, are
// in material-request-decision-order.test.ts.
describe('Decision Revision of a Requested Item (Seam A - F011-T4)', () => {
  let api: ApiHarness;
  let requester: Actor;
  let officer: Actor;
  let otherOfficer: Actor;
  let admin: Actor;
  let readonly: Actor;
  let custodian: Actor;
  let staff: Actor;
  let maintainer: Actor;
  // The Units the Requestable Materials here are asked for in, and a Base Unit of copier paper.
  let ream: string;
  let sheet: string;

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const { offeredIn, item, created, requestOf, cancelItem, decide, allow, revise, reviseAllow } = materialRequestHelpers(() => ({
    api,
    requester,
    officer,
    reader: readonly,
    requestUnit: ream,
  }));
  const { add, end, requestableOf } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));
  const openingBalances = openingBalanceHelpers(() => ({ api, officer, reader: readonly }));

  type Answer = { statusCode: number; json: () => any; body: string };

  // A Material Request of `count` Pending Requested Items by `actor`, each asking for 2 of a Requestable Material offered
  // with one Compatible Stock Material counted in รีม: its id, version, Requested Item ids and those Stock Materials in
  // the same order.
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

  // A Material Request of one Requested Item asking for `quantity` of `requestable`: its id, version and the Requested
  // Item's id.
  const requestFor = async (requestable: string, quantity: string) => {
    const { material_request_id: id, version } = await created([item(requestable, quantity)]);
    return { id, version, itemId: (await requestOf(id)).requested_items[0].id as string };
  };

  // A Stock Material counted in รีม unless `units` says otherwise, added as a Compatible Stock Material of `requestable`.
  const compatible = async (requestable: string, units: Record<string, unknown> = {}) => {
    const stockMaterial = await materials.created({ base_unit: { unit_id: ream }, ...units });
    expect((await add(requestable, stockMaterial)).statusCode).toBe(200);
    return stockMaterial;
  };

  // Counted in แผ่น with รีม as an Alternate Unit at `factor` แผ่น.
  const inSheets = (factor: string, { wholeNumberOnly = false, baseWholeNumberOnly = false } = {}) => ({
    base_unit: { unit_id: sheet, whole_number_only: baseWholeNumberOnly },
    alternate_units: [{ unit_id: ream, conversion_factor: factor, whole_number_only: wholeNumberOnly }],
  });

  // One Planned Allocation as a viewer reads it, of a Stock Material counted in รีม, active and still a current Compatible
  // Stock Material unless said otherwise (F011-T6, #276 SQ1).
  const inReams = async (stockMaterial: string, quantity: string, { is_active = true, is_compatible = true } = {}) => ({
    stock_material: { id: stockMaterial, name: (await materials.materialOf(stockMaterial)).name, is_active },
    quantity,
    base_unit: { unit_id: ream, name: 'รีม' },
    conversion_factor: '1',
    base_quantity: quantity,
    is_compatible,
  });
  // One row of the current Decision as the decide form reads it (F011-T6, #276 SQ1).
  const contextRow = async (stockMaterial: string, quantity: string) => ({
    stock_material_id: stockMaterial,
    name: (await materials.materialOf(stockMaterial)).name,
    quantity,
    is_active: true,
    is_compatible: true,
  });

  // A refused write: `status` with Feature 002's shape of `code` and a message holding `part`, and the Material Request
  // `id` as the Supply Officer read it before (`before`), so that nothing was written.
  const expectRefused = async (res: Answer, status: number, code: string, part: string, id: string, before: unknown) => {
    expect(res.statusCode).toBe(status);
    expect(res.json()).toMatchObject({ code, message: expect.stringContaining(part) });
    expect(await requestOf(id, officer)).toEqual(before);
  };

  // A revise refused with exactly `problems` (#270 P5), the Material Request `id` left as `before`.
  const expectNotDecidable = async (res: Answer, id: string, before: unknown, problems: Record<string, unknown>[]) => {
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'NOT_DECIDABLE', message: `The Decision cannot be saved: ${problems.map(({ message }) => message).join('; ')}` });
    expect(res.json().problems).toEqual(problems);
    expect(await requestOf(id, officer)).toEqual(before);
  };

  // The whole body of a write refused with the current state (#270 P5).
  const refusalBody = (code: string, message: string, current: Record<string, unknown>, expectedVersion: number) => ({
    statusCode: 409,
    code,
    error: code,
    message,
    current_values: current,
    expected_values: { version: expectedVersion },
  });

  // SQ3: the one problem of a revise that changes neither the plan nor the reason.
  const NOTHING_CHANGED = { field: 'reason', message: 'reason and planned_allocations are those of the current Decision: a Decision Revision changes one of them', code: 'CHANGES_NOTHING' };
  const NOT_REVISABLE = 'The Requested Item is neither allowed nor denied';
  const STALE = 'The Material Request changed since it was read';

  // An account holding the Requester role and the Supply Officer's too (Q3).
  const requesterAndOfficer = async (username: string): Promise<Actor> => {
    const both = await api.actor(username, 'REQUESTER');
    await api.pool.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'SUPPLY_OFFICER')`, [both.id]);
    return both;
  };

  beforeAll(async () => {
    api = await startApiHarness();
    requester = await api.actor('requester_revise', 'REQUESTER');
    officer = await api.actor('officer_revise', 'SUPPLY_OFFICER');
    otherOfficer = await api.actor('officer_revise_two', 'SUPPLY_OFFICER');
    admin = await api.actor('admin_revise', 'ADMINISTRATOR');
    readonly = await api.actor('readonly_revise', 'READ_ONLY');
    custodian = await api.actor('custodian_revise', 'ASSET_CUSTODIAN');
    staff = await api.actor('staff_revise', 'VERIFICATION_STAFF');
    maintainer = await api.actor('maintainer_revise', 'SYSTEM_MAINTAINER');
    ream = await materials.unitNamed('รีม');
    sheet = await materials.unitNamed('แผ่น');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  describe('revise (MRQ-30, MRQ-34, Q13, P4, P9)', () => {
    it('revises ไม่ให้จ่าย to ให้จ่าย by another Supply Officer: the next-numbered Decision with its plan, the version moved by one, a history line naming it without the reason, and the earlier Decision listed under it', async () => {
      const { id, version, items, stockMaterials } = await pendingRequest(2);
      expect((await decide(id, items[0], { version, reason: 'ไม่มีงบประมาณ' })).statusCode).toBe(200);
      const before = await requestOf(id, officer);

      const startedAt = Date.now();
      const res = await reviseAllow(id, items[0], [[stockMaterials[0], '2']], { version: version + 1, reason: 'ได้งบเพิ่มแล้ว', actor: otherOfficer });
      expect(res.statusCode).toBe(200);
      const page = await requestOf(id, officer);
      // It answers with the Material Request as the page reads it (#270 API contracts).
      expect(res.json()).toEqual(page);

      expect(page).toMatchObject({ version: version + 2, state: 'PENDING' });
      const [revised, other] = page.requested_items;
      expect(other).toEqual(before.requested_items[1]);
      expect(revised).toEqual({
        ...before.requested_items[0],
        state: 'ALLOWED',
        can_revise: true,
        // F012-T1 (#305 R12): ให้จ่าย 2 with nothing issued.
        remaining_to_issue: '2',
        decision: {
          number: 2,
          allowed_quantity: '2',
          is_partial: false,
          reason: 'ได้งบเพิ่มแล้ว',
          decided_by: otherOfficer.id,
          decided_by_username: 'officer_revise_two',
          decided_at: expect.any(String),
          planned_allocations: [await inReams(stockMaterials[0], '2')],
        },
        earlier_decisions: [before.requested_items[0].decision],
      });
      expect(Date.parse(revised.decision.decided_at)).toBeGreaterThanOrEqual(startedAt - 1000);
      expect(page.history.at(-1)).toEqual({
        version: version + 2,
        kind: 'DECISION_REVISED',
        requested_item_ids: [items[0]],
        note: null,
        issue_number: null,
        // F013-T1 (#333 R9): a Material Return's Return Number, null for every other kind.
        return_number: null,
        // F013-T5 (#337 R6): a Replacement's Replacement Number, null for every other kind.
        replacement_number: null,
        recorded_by: otherOfficer.id,
        recorded_by_username: 'officer_revise_two',
        recorded_at: expect.any(String),
      });
    });

    it("revises ให้จ่าย to ไม่ให้จ่าย and back on a person's own Material Request: the states, can_cancel and the earlier Decisions newest first follow each revise, a Cancel is refused while ไม่ให้จ่าย, and a Cancelled one keeps its Decisions", async () => {
      const both = await requesterAndOfficer('requester_officer_revise');
      const { id, version, items, stockMaterials } = await pendingRequest(2, both);
      expect((await allow(id, items[0], [[stockMaterials[0], '2']], { version, actor: both })).statusCode).toBe(200);
      const allowed = await requestOf(id, both);
      expect(allowed.requested_items[0]).toMatchObject({ state: 'ALLOWED', can_cancel: true, can_revise: true, earlier_decisions: [] });

      const denied = await revise(id, items[0], { version: version + 1, reason: 'ของหมดสัญญา', actor: both });
      expect(denied.statusCode).toBe(200);
      expect((await decide(id, items[1], { version: version + 2, actor: both })).statusCode).toBe(200);
      const deniedPage = await requestOf(id, both);
      expect(deniedPage).toMatchObject({ state: 'DENIED', can_cancel: false });
      expect(deniedPage.requested_items[0]).toEqual({
        ...allowed.requested_items[0],
        state: 'DENIED',
        can_cancel: false,
        // F012-T1 (#305 R12): ไม่ให้จ่าย leaves no Remaining-to-Issue.
        remaining_to_issue: null,
        decision: { ...allowed.requested_items[0].decision, number: 2, allowed_quantity: null, reason: 'ของหมดสัญญา', decided_at: expect.any(String), planned_allocations: [] },
        earlier_decisions: [allowed.requested_items[0].decision],
      });
      const refused = await cancelItem(id, items[0], { version: version + 3, actor: both });
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({ code: 'NOT_CANCELLABLE', message: 'The Requested Item is DENIED and cannot be Cancelled' });

      expect((await reviseAllow(id, items[0], [[stockMaterials[0], '1']], { version: version + 3, reason: 'ได้สัญญาใหม่ ให้ครึ่งหนึ่ง', actor: both })).statusCode).toBe(200);
      const again = await requestOf(id, both);
      expect(again).toMatchObject({ state: 'DECIDED', can_cancel: true });
      expect(again.requested_items[0]).toMatchObject({
        state: 'ALLOWED',
        can_cancel: true,
        can_revise: true,
        decision: { number: 3, allowed_quantity: '1', is_partial: true, reason: 'ได้สัญญาใหม่ ให้ครึ่งหนึ่ง', planned_allocations: [await inReams(stockMaterials[0], '1')] },
        earlier_decisions: [deniedPage.requested_items[0].decision, allowed.requested_items[0].decision],
      });

      expect((await cancelItem(id, items[0], { version: version + 4, actor: both })).statusCode).toBe(200);
      const cancelled = await requestOf(id, both);
      expect(cancelled.state).toBe('DENIED');
      expect(cancelled.requested_items[0]).toEqual({
        ...again.requested_items[0],
        state: 'CANCELLED',
        cancelled_by: both.id,
        cancelled_by_username: 'requester_officer_revise',
        cancelled_at: expect.any(String),
        can_cancel: false,
        can_revise: false,
        // F012-T1 (#305 R12): a Cancelled Requested Item has no Remaining-to-Issue.
        remaining_to_issue: null,
      });
    });

    it('revises ไม่ให้จ่าย to another reason and ให้จ่าย to another plan', async () => {
      const { requestable, stockMaterial } = await offeredIn();
      const second = await compatible(requestable);
      const { id, version, items } = await pendingRequest(1);
      const other = await requestFor(requestable, '5');
      expect((await decide(id, items[0], { version, reason: 'ไม่มีงบประมาณ' })).statusCode).toBe(200);
      expect((await allow(other.id, other.itemId, [[stockMaterial, '5']], { version: other.version })).statusCode).toBe(200);

      const reasoned = await revise(id, items[0], { version: version + 1, reason: 'ไม่อยู่ในแผนการจัดซื้อ' });
      const replanned = await reviseAllow(other.id, other.itemId, [[stockMaterial, '2'], [second, '1']], { version: other.version + 1, reason: 'แบ่งจากสองคลัง' });

      expect(reasoned.json().requested_items[0]).toMatchObject({ state: 'DENIED', decision: { number: 2, allowed_quantity: null, reason: 'ไม่อยู่ในแผนการจัดซื้อ', planned_allocations: [] } });
      expect(replanned.json().requested_items[0]).toMatchObject({
        state: 'ALLOWED',
        decision: { number: 2, allowed_quantity: '3', is_partial: true, reason: 'แบ่งจากสองคลัง' },
        earlier_decisions: [{ number: 1, allowed_quantity: '5', is_partial: false, reason: null, planned_allocations: [await inReams(stockMaterial, '5')] }],
      });
      expect(replanned.json().requested_items[0].decision.planned_allocations).toEqual(expect.arrayContaining([await inReams(stockMaterial, '2'), await inReams(second, '1')]));

      // An earlier ให้จ่ายบางส่วน keeps its Allowed Quantity and its mark (R11).
      const deniedAgain = await revise(other.id, other.itemId, { version: other.version + 2, reason: 'งดจ่าย' });
      expect(deniedAgain.json().requested_items[0].earlier_decisions.map(({ number, allowed_quantity, is_partial, reason }: any) => ({ number, allowed_quantity, is_partial, reason }))).toEqual([
        { number: 2, allowed_quantity: '3', is_partial: true, reason: 'แบ่งจากสองคลัง' },
        { number: 1, allowed_quantity: '5', is_partial: false, reason: null },
      ]);
    });

    it('needs a reason on every revise, also one that gives all that was asked: one left out, null, empty or blank is refused, writing nothing', async () => {
      const { id, version, items, stockMaterials } = await pendingRequest(1);
      expect((await decide(id, items[0], { version })).statusCode).toBe(200);
      const before = await requestOf(id, officer);
      const url = `/material-requests/${id}/requested-items/${items[0]}/decision-revision`;
      const message = 'reason is required on a Decision Revision';
      const plan = [{ stock_material_id: stockMaterials[0], quantity: '2' }];
      // With its one problem (#369).
      const expectNoReason = async (res: Answer) => {
        expect(res.json()).toEqual({ statusCode: 400, code: 'VALIDATION_FAILED', error: 'VALIDATION_FAILED', message, problems: [{ field: 'reason', message, code: 'REQUIRED' }] });
        await expectRefused(res, 400, 'VALIDATION_FAILED', message, id, before);
      };

      await expectNoReason(await api.post(officer, url, { expected_version: version + 1, outcome: 'ALLOWED', planned_allocations: plan }, { 'x-retry-token': crypto.randomUUID() }));
      for (const reason of [null, '', ' \n\t ']) {
        await expectNoReason(await reviseAllow(id, items[0], [[stockMaterials[0], '2']], { version: version + 1, reason }));
        await expectNoReason(await revise(id, items[0], { version: version + 1, reason }));
      }
      // The reason is read before the Material Request: none has this id.
      await expectNoReason(await revise(crypto.randomUUID(), items[0], { version: 1, reason: null }));
    });

    it('refuses a revise that changes neither the plan nor the reason, after any problem of the plan, and saves one changing either (SQ3)', async () => {
      const { requestable, stockMaterial } = await offeredIn(ream, { wholeNumberOnly: false });
      const copier = await compatible(requestable, inSheets('500'));
      const { id, version, itemId } = await requestFor(requestable, '5');
      const denied = await requestFor(requestable, '5');
      expect((await allow(id, itemId, [[stockMaterial, '2'], [copier, '1.5']], { version, reason: 'มีไม่พอ' })).statusCode).toBe(200);
      expect((await decide(denied.id, denied.itemId, { version: denied.version, reason: 'ไม่มีงบประมาณ' })).statusCode).toBe(200);
      const before = await requestOf(id, officer);
      const deniedBefore = await requestOf(denied.id, officer);

      // The same plan in another order and spelling, with the same reason trimmed.
      await expectNotDecidable(await reviseAllow(id, itemId, [[copier.toUpperCase(), '1.50'], [stockMaterial, '2.0000']], { version: version + 1, reason: '  มีไม่พอ \n' }), id, before, [NOTHING_CHANGED]);
      await expectNotDecidable(await revise(denied.id, denied.itemId, { version: denied.version + 1, reason: 'ไม่มีงบประมาณ' }), denied.id, deniedBefore, [NOTHING_CHANGED]);
      // A Conversion Factor changed since is no change of the plan.
      const units = materials.unitsAsRead(await materials.materialOf(copier));
      expect((await materials.replaceUnits(copier, { ...units, alternate_units: units.alternate_units.map((unit: any) => ({ ...unit, conversion_factor: '400' })) })).statusCode).toBe(200);
      await expectNotDecidable(await reviseAllow(id, itemId, [[stockMaterial, '2'], [copier, '1.5']], { version: version + 1, reason: 'มีไม่พอ' }), id, before, [NOTHING_CHANGED]);

      // The reason alone changed saves, and then the plan alone changed.
      const reasoned = await reviseAllow(id, itemId, [[stockMaterial, '2'], [copier, '1.5']], { version: version + 1, reason: 'มีไม่พอ จ่ายเท่าที่มี' });
      expect(reasoned.statusCode).toBe(200);
      expect(reasoned.json().requested_items[0].decision).toMatchObject({ number: 2, allowed_quantity: '3.5', reason: 'มีไม่พอ จ่ายเท่าที่มี' });
      const replanned = await reviseAllow(id, itemId, [[stockMaterial, '2'], [copier, '1']], { version: version + 2, reason: 'มีไม่พอ จ่ายเท่าที่มี' });
      expect(replanned.statusCode).toBe(200);
      expect(replanned.json().requested_items[0].decision).toMatchObject({ number: 3, allowed_quantity: '3', reason: 'มีไม่พอ จ่ายเท่าที่มี' });
      // A row left out changes the plan too.
      const fewer = await reviseAllow(id, itemId, [[stockMaterial, '2']], { version: version + 3, reason: 'มีไม่พอ จ่ายเท่าที่มี' });
      expect(fewer.statusCode).toBe(200);
      expect(fewer.json().requested_items[0].decision).toMatchObject({ number: 4, allowed_quantity: '2', reason: 'มีไม่พอ จ่ายเท่าที่มี' });

      // Listed after the problems of the plan.
      expect((await end(requestable, stockMaterial, { version: (await requestableOf(requestable)).version })).statusCode).toBe(200);
      const endedBefore = await requestOf(id, officer);
      await expectNotDecidable(await reviseAllow(id, itemId, [[stockMaterial, '2']], { version: version + 4, reason: 'มีไม่พอ จ่ายเท่าที่มี' }), id, endedBefore, [
        {
          field: 'planned_allocations[0].stock_material_id',
          message: 'planned_allocations[0].stock_material_id is not a Compatible Stock Material of the Requestable Material',
          code: 'NOT_COMPATIBLE_STOCK_MATERIAL',
        },
        NOTHING_CHANGED,
      ]);
    });

    it("follows every plan rule of the decide as of the revise (Q18): a Stock Material never or no longer compatible, a Request Unit not active, both whole-number rules, the converter's rules and the cap refused on their rows, and an Inactive one saved", async () => {
      const { requestable, stockMaterial } = await offeredIn();
      const ended = await compatible(requestable);
      const stranger = await materials.created({ base_unit: { unit_id: ream } });
      const noUnit = await compatible(requestable, inSheets('500'));
      const fractional = await compatible(requestable, { base_unit: { unit_id: ream, whole_number_only: false } });
      const { id, version, itemId } = await requestFor(requestable, '5');
      expect((await allow(id, itemId, [[ended, '5']], { version })).statusCode).toBe(200);
      expect((await end(requestable, ended, { version: (await requestableOf(requestable)).version })).statusCode).toBe(200);
      await api.pool.query('UPDATE stock_material_units SET is_active = false WHERE stock_material_id = $1 AND unit_id = $2', [noUnit, ream]);
      const before = await requestOf(id, officer);
      const notCompatible = (row: number) => ({
        field: `planned_allocations[${row}].stock_material_id`,
        message: `planned_allocations[${row}].stock_material_id is not a Compatible Stock Material of the Requestable Material`,
        code: 'NOT_COMPATIBLE_STOCK_MATERIAL',
      });
      const requestUnit = { unit_id: ream, name: 'รีม' };

      await expectNotDecidable(await reviseAllow(id, itemId, [[ended, '5']], { version: version + 1, reason: 'ยังใช้ของเดิม' }), id, before, [notCompatible(0)]);
      await expectNotDecidable(
        await reviseAllow(id, itemId, [[stockMaterial, '1'], [stranger, '1'], [noUnit, '1'], [fractional, '1.5'], [ended, '2']], { version: version + 1, reason: 'แบ่งหลายคลัง' }),
        id,
        before,
        [
          notCompatible(1),
          {
            field: 'planned_allocations[2].stock_material_id',
            message: 'planned_allocations[2].stock_material_id does not count the Request Unit as an active Unit',
            code: 'REQUEST_UNIT_NOT_ACTIVE',
            request_unit: requestUnit,
          },
          {
            field: 'planned_allocations[3].quantity',
            message: 'planned_allocations[3].quantity must be a whole number, as its Requestable Material counts in whole numbers',
            code: 'FRACTION_OF_WHOLE_NUMBER_REQUESTABLE_MATERIAL',
            request_unit: requestUnit,
          },
          notCompatible(4),
          {
            field: 'planned_allocations',
            message: 'planned_allocations add up to 6.5, above the Requested Quantity 5',
            code: 'ABOVE_REQUESTED_QUANTITY',
            allowed_quantity: '6.5',
            requested_quantity: '5',
            request_unit: requestUnit,
          },
        ]
      );

      // The converter's rules, on a Requestable Material that takes fractions.
      const loose = await offeredIn(ream, { wholeNumberOnly: false });
      const wholeReams = loose.stockMaterial;
      const halfSheet = await compatible(loose.requestable, inSheets('0.5'));
      const wholeSheets = await compatible(loose.requestable, inSheets('3', { baseWholeNumberOnly: true }));
      const wholeReamUnit = await compatible(loose.requestable, inSheets('500', { wholeNumberOnly: true }));
      const fractions = await requestFor(loose.requestable, '10');
      expect((await decide(fractions.id, fractions.itemId, { version: fractions.version })).statusCode).toBe(200);
      const fractionsBefore = await requestOf(fractions.id, officer);
      await expectNotDecidable(
        await reviseAllow(fractions.id, fractions.itemId, [[wholeReams, '0.5'], [halfSheet, '0.0001'], [wholeSheets, '0.5'], [wholeReamUnit, '0.5']], { version: fractions.version + 1 }),
        fractions.id,
        fractionsBefore,
        [
          { field: 'planned_allocations[0].quantity', message: 'planned_allocations[0].quantity must be a whole number in its Unit', code: 'FRACTION_IN_WHOLE_NUMBER_UNIT' },
          { field: 'planned_allocations[1].quantity', message: 'planned_allocations[1].quantity gives a Base Quantity with more than four decimal places', code: 'BASE_QUANTITY_TOO_MANY_DECIMAL_PLACES' },
          { field: 'planned_allocations[2].quantity', message: 'planned_allocations[2].quantity gives a Base Quantity that is not whole, as its Base Unit counts in whole numbers', code: 'BASE_QUANTITY_NOT_WHOLE' },
          { field: 'planned_allocations[3].quantity', message: 'planned_allocations[3].quantity must be a whole number in its Unit', code: 'FRACTION_IN_WHOLE_NUMBER_UNIT' },
        ]
      );

      // An Inactive Compatible Stock Material is still planned (Q5).
      expect((await materials.inactivate(stockMaterial, { expected_version: (await materials.materialOf(stockMaterial)).version })).statusCode).toBe(200);
      const saved = await reviseAllow(id, itemId, [[stockMaterial, '5']], { version: version + 1, reason: 'ใช้ของที่หยุดใช้ที่ยังเหลือ' });
      expect(saved.statusCode).toBe(200);
      expect(saved.json().requested_items[0].decision).toMatchObject({ number: 2, allowed_quantity: '5', planned_allocations: [await inReams(stockMaterial, '5', { is_active: false })] });
    });

    it('refuses the body rules of the decide before it reads the Material Request', async () => {
      const { id, version, items, stockMaterials } = await pendingRequest(1);
      expect((await decide(id, items[0], { version })).statusCode).toBe(200);
      const before = await requestOf(id, officer);
      const fiftyOne = Array.from({ length: 51 }, (): [string, string] => [crypto.randomUUID(), '1']);

      for (const [res, message] of [
        [await reviseAllow(id, items[0], [], { version: version + 1 }), 'planned_allocations must hold at least one Planned Allocation when the outcome is ALLOWED'],
        [await reviseAllow(id, items[0], fiftyOne, { version: version + 1 }), 'planned_allocations must hold at most 50 Planned Allocations'],
        [await revise(id, items[0], { version: version + 1, reason: 'แก้', plan: [{ stock_material_id: stockMaterials[0], quantity: '1' }] }), 'planned_allocations must be empty when the outcome is DENIED'],
        [await reviseAllow(id, items[0], [[stockMaterials[0], '1'], [stockMaterials[0].toUpperCase(), '1']], { version: version + 1 }), 'planned_allocations[1].stock_material_id repeats the Stock Material of planned_allocations[0]'],
        [await reviseAllow(id, items[0], [[stockMaterials[0], '0']], { version: version + 1 }), 'planned_allocations[0].quantity must be greater than 0'],
        [await reviseAllow(id, items[0], [[stockMaterials[0], '-1']], { version: version + 1 }), 'planned_allocations[0].quantity must be greater than 0'],
        [await reviseAllow(id, items[0], [[stockMaterials[0], '1.00001']], { version: version + 1 }), 'planned_allocations[0].quantity must have at most four decimal places'],
        [await reviseAllow(crypto.randomUUID(), items[0], [], { version: 1 }), 'planned_allocations must hold at least one Planned Allocation when the outcome is ALLOWED'],
      ] as [Answer, string][]) {
        await expectRefused(res, 400, 'VALIDATION_FAILED', message, id, before);
      }
      // Nothing sends a Requested Item back to Pending: a revise has no outcome for it (R2).
      await expectRefused(
        await api.post(
          officer,
          `/material-requests/${id}/requested-items/${items[0]}/decision-revision`,
          { expected_version: version + 1, outcome: 'PENDING', reason: 'กลับไปรอพิจารณา' },
          { 'x-retry-token': crypto.randomUUID() }
        ),
        400,
        'VALIDATION_FAILED',
        'outcome: Invalid option: expected one of "ALLOWED"|"DENIED"',
        id,
        before
      );
    });

    it('leaves every earlier Decision and Planned Allocation as it was made', async () => {
      const { requestable, stockMaterial } = await offeredIn();
      const { id, version, itemId } = await requestFor(requestable, '5');
      expect((await allow(id, itemId, [[stockMaterial, '5']], { version })).statusCode).toBe(200);
      const rowsOf = async () => [
        (await api.pool.query('SELECT * FROM requested_item_decisions WHERE requested_item_id = $1 ORDER BY number', [itemId])).rows,
        (await api.pool.query('SELECT pa.* FROM planned_allocations pa JOIN requested_item_decisions d ON d.id = pa.decision_id WHERE d.requested_item_id = $1 ORDER BY d.number', [itemId])).rows,
      ];
      const [decisionsBefore, allocationsBefore] = await rowsOf();

      expect((await reviseAllow(id, itemId, [[stockMaterial, '4']], { version: version + 1, reason: 'ให้สี่รีม' })).statusCode).toBe(200);
      const [decisionsBetween, allocationsBetween] = await rowsOf();
      expect(decisionsBetween.slice(0, 1)).toEqual(decisionsBefore);
      expect(allocationsBetween.slice(0, 1)).toEqual(allocationsBefore);
      expect((await revise(id, itemId, { version: version + 2, reason: 'งดจ่าย' })).statusCode).toBe(200);

      const [decisions, allocations] = await rowsOf();
      expect(decisions.map(({ number }: any) => number)).toEqual([1, 2, 3]);
      expect(decisions.slice(0, 2)).toEqual(decisionsBetween);
      expect(allocations).toEqual(allocationsBetween);
      expect(allocations).toHaveLength(2);
    });

    it('adds no Stock Movement and leaves every Current Stock as it was (MRQ-07)', async () => {
      const { requestable, stockMaterial } = await offeredIn();
      await openingBalances.confirmed([openingBalances.line(stockMaterial, ream, '3')]);
      const { id, version, itemId } = await requestFor(requestable, '5');
      expect((await decide(id, itemId, { version })).statusCode).toBe(200);
      const stockOf = async () => [
        (await api.get(officer, '/stock-materials?limit=100')).json(),
        (await api.get(officer, `/stock-materials/${stockMaterial}`)).json(),
        (await api.get(officer, `/stock-materials/${stockMaterial}/stock-movements`)).json(),
      ];
      const before = await stockOf();

      // A plan above the Current Stock of 3 saves too (Q7).
      expect((await reviseAllow(id, itemId, [[stockMaterial, '5']], { version: version + 1 })).statusCode).toBe(200);
      expect((await revise(id, itemId, { version: version + 2, reason: 'งดจ่าย' })).statusCode).toBe(200);

      expect(await stockOf()).toEqual(before);
    });
  });

  describe('refused (Q13, Q14, Q21, P5)', () => {
    it('refuses a Requested Item that is Pending or Cancelled with NOT_REVISABLE and the current states, ให้จ่าย before its Cancel included', async () => {
      const { id, version, items, stockMaterials } = await pendingRequest(3);
      expect((await allow(id, items[1], [[stockMaterials[1], '2']], { version })).statusCode).toBe(200);
      expect((await cancelItem(id, items[1], { version: version + 1 })).statusCode).toBe(200);
      expect((await cancelItem(id, items[2], { version: version + 2 })).statusCode).toBe(200);
      const before = await requestOf(id, officer);

      for (const [itemId, itemState] of [
        [items[0], 'PENDING'],
        [items[1], 'CANCELLED'],
        [items[2], 'CANCELLED'],
      ]) {
        for (const res of [await revise(id, itemId, { version: version + 3, reason: 'แก้' }), await reviseAllow(id, itemId, [[stockMaterials[0], '1']], { version: version + 3 })]) {
          await expectRefused(res, 409, 'NOT_REVISABLE', NOT_REVISABLE, id, before);
          expect(res.json()).toEqual(refusalBody('NOT_REVISABLE', NOT_REVISABLE, { version: version + 3, state: 'PENDING', requested_item_state: itemState }, version + 3));
        }
      }
    });

    it('refuses a version other than the one the Material Request has, before whether it is decided, with the current state', async () => {
      const { id, version, items } = await pendingRequest(2);
      expect((await decide(id, items[0], { version })).statusCode).toBe(200);
      const before = await requestOf(id, officer);

      for (const [itemId, stale] of [
        [items[0], version],
        [items[0], version + 2],
        [items[1], version],
      ] as [string, number][]) {
        const res = await revise(id, itemId, { version: stale, reason: 'แก้' });
        await expectRefused(res, 409, 'STALE_BEFORE_CONFLICT', STALE, id, before);
        expect(res.json()).toEqual(refusalBody('STALE_BEFORE_CONFLICT', STALE, { version: version + 1, state: 'PENDING', requested_item_state: itemId === items[0] ? 'DENIED' : 'PENDING' }, stale));
      }

      // Of two revises read at the same version, the first saves and the second is refused.
      expect((await revise(id, items[0], { version: version + 1, reason: 'แก้' })).statusCode).toBe(200);
      const afterFirst = await requestOf(id, officer);
      const second = await revise(id, items[0], { version: version + 1, reason: 'แก้อีกครั้ง' });
      await expectRefused(second, 409, 'STALE_BEFORE_CONFLICT', STALE, id, afterFirst);
      expect(second.json()).toEqual(refusalBody('STALE_BEFORE_CONFLICT', STALE, { version: version + 2, state: 'PENDING', requested_item_state: 'DENIED' }, version + 1));
    });

    it('answers 404 for a Material Request that does not exist or a Requested Item not of it, and 400 for an id that is not a UUID', async () => {
      const { id, version, items } = await pendingRequest(1);
      const other = await pendingRequest(1);
      expect((await decide(id, items[0], { version })).statusCode).toBe(200);
      expect((await decide(other.id, other.items[0], { version: other.version })).statusCode).toBe(200);
      const before = await requestOf(id, officer);
      const otherBefore = await requestOf(other.id, officer);

      await expectRefused(await revise(crypto.randomUUID(), items[0], { version: version + 1, reason: 'แก้' }), 404, 'NOT_FOUND', 'Material Request not found', id, before);
      await expectRefused(await revise(id, other.items[0], { version: version + 1, reason: 'แก้' }), 404, 'NOT_FOUND', 'Requested Item not found', id, before);
      await expectRefused(await revise(id, crypto.randomUUID(), { version: version + 1, reason: 'แก้' }), 404, 'NOT_FOUND', 'Requested Item not found', id, before);
      await expectRefused(await revise(id, 'not-a-uuid', { version: version + 1, reason: 'แก้' }), 400, 'INVALID_ID', 'Requested Item ID must be a valid UUID string', id, before);
      await expectRefused(await revise('not-a-uuid', items[0], { version: version + 1, reason: 'แก้' }), 400, 'INVALID_ID', 'Material Request ID must be a valid UUID string', id, before);
      expect(await requestOf(other.id, officer)).toEqual(otherBefore);
    });
  });

  describe('what each reader sees (Q2, Q19, P6)', () => {
    it('gives the Requester the current Decision alone and the history line, the Administrator and the Supply Officer every earlier Decision with its plan, and "แก้ผลการพิจารณา" only to the Supply Officer while ให้จ่าย or ไม่ให้จ่าย', async () => {
      const { id, version, items, stockMaterials } = await pendingRequest(4);
      expect((await allow(id, items[0], [[stockMaterials[0], '2']], { version })).statusCode).toBe(200);
      expect((await revise(id, items[0], { version: version + 1, reason: 'งบถูกตัด' })).statusCode).toBe(200);
      expect((await decide(id, items[1], { version: version + 2 })).statusCode).toBe(200);
      expect((await cancelItem(id, items[2], { version: version + 3 })).statusCode).toBe(200);

      const [byOfficer, byAdmin, byRequester] = await Promise.all([requestOf(id, officer), requestOf(id, admin), requestOf(id, requester)]);

      expect(byOfficer.requested_items.map(({ can_revise }: any) => can_revise)).toEqual([true, true, false, false]);
      expect(byAdmin.requested_items.map(({ can_decide, can_revise }: any) => [can_decide, can_revise])).toEqual([
        [false, false],
        [false, false],
        [false, false],
        [false, false],
      ]);
      expect(byRequester.requested_items.map(({ can_revise }: any) => can_revise)).toEqual([false, false, false, false]);
      const earlier = { number: 1, allowed_quantity: '2', is_partial: false, reason: null, decided_by: officer.id, decided_by_username: 'officer_revise', decided_at: expect.any(String) };
      expect(byAdmin.requested_items.map(({ earlier_decisions }: any) => earlier_decisions)).toEqual([[{ ...earlier, planned_allocations: [await inReams(stockMaterials[0], '2')] }], [], [], []]);
      expect(byAdmin.requested_items).toEqual(byOfficer.requested_items.map((seen: any) => ({ ...seen, can_decide: false, can_revise: false })));
      // The Requester, who does not hold material-request:view, gets no key for the plan or the earlier Decisions (P6).
      expect(byRequester.requested_items[0]).not.toHaveProperty('earlier_decisions');
      expect(byRequester.requested_items[0].decision).toEqual({
        number: 2,
        allowed_quantity: null,
        is_partial: false,
        reason: 'งบถูกตัด',
        decided_by: officer.id,
        decided_by_username: 'officer_revise',
        decided_at: byOfficer.requested_items[0].decision.decided_at,
      });
      expect(JSON.stringify(byRequester)).not.toContain(stockMaterials[0]);
      expect(byRequester.history.map(({ kind, requested_item_ids, recorded_by_username }: any) => [kind, requested_item_ids, recorded_by_username])).toEqual([
        ['CREATED', null, 'requester_revise'],
        ['REQUESTED_ITEM_DECIDED', [items[0]], 'officer_revise'],
        ['DECISION_REVISED', [items[0]], 'officer_revise'],
        ['REQUESTED_ITEM_DECIDED', [items[1]], 'officer_revise'],
        ['REQUESTED_ITEM_CANCELLED', [items[2]], 'requester_revise'],
      ]);
      expect(byRequester.history).toEqual(byOfficer.history);
    });

    it('moves the Material Request between the state filters of both lists as its Decisions are revised', async () => {
      const { id, version, items, stockMaterials } = await pendingRequest(1);
      expect((await decide(id, items[0], { version })).statusCode).toBe(200);
      const filtersOf = async () => {
        const found = [];
        for (const filter of ['pending', 'decided', 'denied', 'cancelled', 'all']) {
          for (const [url, actor] of [
            ['/material-requests', officer],
            ['/my-material-requests', requester],
          ] as [string, Actor][]) {
            const rows = (await api.get(actor, `${url}?state=${filter}&limit=100`)).json().items.filter((row: any) => row.id === id);
            found.push([filter, url, rows.map(({ state }: any) => state)]);
          }
        }
        return found;
      };
      const expected = (state: string) =>
        ['pending', 'decided', 'denied', 'cancelled', 'all'].flatMap((filter) =>
          ['/material-requests', '/my-material-requests'].map((url) => [filter, url, filter === 'all' || filter === state.toLowerCase() ? [state] : []])
        );
      expect(await filtersOf()).toEqual(expected('DENIED'));

      expect((await reviseAllow(id, items[0], [[stockMaterials[0], '2']], { version: version + 1 })).statusCode).toBe(200);
      expect(await filtersOf()).toEqual(expected('DECIDED'));
    });
  });

  describe('retry token (Q21, R7)', () => {
    it('needs a token', async () => {
      const { id, version, items } = await pendingRequest(1);
      expect((await decide(id, items[0], { version })).statusCode).toBe(200);
      const before = await requestOf(id, officer);

      const res = await api.post(officer, `/material-requests/${id}/requested-items/${items[0]}/decision-revision`, { expected_version: version + 1, outcome: 'DENIED', reason: 'แก้' });

      await expectRefused(res, 400, 'VALIDATION_FAILED', 'retry token', id, before);
    });

    it('answers the same plan in another order and spelling with the first answer, writing nothing, even after the Material Request moved on (F7)', async () => {
      const { requestable, stockMaterial } = await offeredIn();
      const second = await compatible(requestable);
      const { id, version, itemId } = await requestFor(requestable, '5');
      expect((await decide(id, itemId, { version })).statusCode).toBe(200);
      const token = crypto.randomUUID();
      const first = await reviseAllow(id, itemId, [[stockMaterial, '2'], [second, '3']], { version: version + 1, reason: 'ส่งซ้ำ', token });
      expect(first.statusCode).toBe(200);
      expect((await revise(id, itemId, { version: version + 2, reason: 'งดจ่าย' })).statusCode).toBe(200);
      const before = await requestOf(id, officer);

      const replay = await reviseAllow(id, itemId, [[second, '3.000'], [stockMaterial.toUpperCase(), '2']], { version: version + 1, reason: ' ส่งซ้ำ ', token });

      expect(replay.statusCode).toBe(200);
      expect(replay.json()).toEqual(first.json());
      expect(await requestOf(id, officer)).toEqual(before);
    });

    it('refuses the same token with one field of the payload changed, writing nothing (F1–F6)', async () => {
      const { requestable, stockMaterial } = await offeredIn();
      const second = await compatible(requestable);
      const third = await compatible(requestable);
      const { id, version, itemId } = await requestFor(requestable, '5');
      const { material_request_id: otherId } = await created([item(requestable, '5')]);
      const otherItem = (await requestOf(otherId)).requested_items[0].id;
      expect((await decide(id, itemId, { version })).statusCode).toBe(200);
      const token = crypto.randomUUID();
      const plan: [string, string][] = [
        [stockMaterial, '2'],
        [second, '3'],
      ];
      expect((await reviseAllow(id, itemId, plan, { version: version + 1, reason: 'เดิม', token })).statusCode).toBe(200);
      const before = await requestOf(id, officer);
      const otherBefore = await requestOf(otherId, officer);

      for (const changed of [
        () => reviseAllow(otherId, itemId, plan, { version: version + 1, reason: 'เดิม', token }),
        () => reviseAllow(id, otherItem, plan, { version: version + 1, reason: 'เดิม', token }),
        () => reviseAllow(id, itemId, plan, { version: version + 2, reason: 'เดิม', token }),
        () => reviseAllow(id, itemId, plan, { version: version + 1, reason: 'ใหม่', token }),
        () => reviseAllow(id, itemId, [[stockMaterial, '2'], [second, '2']], { version: version + 1, reason: 'เดิม', token }),
        () => reviseAllow(id, itemId, [[stockMaterial, '2'], [third, '3']], { version: version + 1, reason: 'เดิม', token }),
      ]) {
        const res = await changed();
        expect(res.statusCode).toBe(409);
        expect(res.json()).toMatchObject({ code: 'RETRY_TOKEN_PAYLOAD_MISMATCH', message: 'Retry token reused with different payload is rejected without writes' });
      }
      expect(await requestOf(id, officer)).toEqual(before);
      expect(await requestOf(otherId, officer)).toEqual(otherBefore);
    });

    it("keeps a revise's token apart from a decide's of the same person (F8)", async () => {
      const { id, version, items } = await pendingRequest(1);
      const token = crypto.randomUUID();
      expect((await decide(id, items[0], { version, reason: 'ไม่มีงบประมาณ', token })).statusCode).toBe(200);

      const revised = await revise(id, items[0], { version: version + 1, reason: 'ไม่มีงบประมาณปีนี้', token });

      expect(revised.statusCode).toBe(200);
      expect(revised.json().requested_items[0].decision).toMatchObject({ number: 2, reason: 'ไม่มีงบประมาณปีนี้' });
    });
  });

  describe('permissions (Q2, P8)', () => {
    it('lets only the Supply Officer revise, and refuses the six other roles and anyone without a session, writing nothing', async () => {
      const { id, version, items } = await pendingRequest(1);
      expect((await decide(id, items[0], { version })).statusCode).toBe(200);
      const before = await requestOf(id, officer);

      for (const other of [admin, readonly, custodian, staff, maintainer, requester]) {
        const res = await revise(id, items[0], { version: version + 1, reason: 'แก้', actor: other });
        expect(res.statusCode).toBe(403);
        expect(res.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
      }
      const anonymous = await api.app.inject({
        method: 'POST',
        url: `/material-requests/${id}/requested-items/${items[0]}/decision-revision`,
        headers: { 'content-type': 'application/json', 'x-retry-token': crypto.randomUUID() },
        payload: { expected_version: version + 1, outcome: 'DENIED', reason: 'แก้' },
      });
      expect(anonymous.statusCode).toBe(403);
      expect(anonymous.json().error).toMatchObject({ code: 'CSRF_TOKEN_INVALID', message: 'Permission denied' });
      expect(await requestOf(id, officer)).toEqual(before);
      expect((await revise(id, items[0], { version: version + 1, reason: 'แก้' })).statusCode).toBe(200);
    });

    // The actor holds every role, so a gate on any other capability would let them through.
    it('needs material-request:decide itself, and fails closed when the lookup fails, writing nothing', async () => {
      const everyone = await api.actor('officer_revise_gate', 'SUPPLY_OFFICER');
      for (const role of ['SYSTEM_MAINTAINER', 'ADMINISTRATOR', 'READ_ONLY', 'ASSET_CUSTODIAN', 'VERIFICATION_STAFF', 'REQUESTER']) {
        await api.pool.query('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)', [everyone.id, role]);
      }
      const { id, version, items } = await pendingRequest(1, everyone);
      expect((await decide(id, items[0], { version, actor: everyone })).statusCode).toBe(200);
      const before = await requestOf(id, everyone);
      const write = () => revise(id, items[0], { version: version + 1, reason: 'แก้', actor: everyone });

      const denied = await withCapabilityAnswer(api.app, 'material-request:decide', async () => false, write);
      expect(denied.statusCode).toBe(403);
      expect(denied.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
      const failed = await withCapabilityAnswer(api.app, 'material-request:decide', async () => { throw new Error('lookup failed'); }, write);
      expect(failed.statusCode).toBe(500);
      expect(failed.json().error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected internal server error occurred.' });
      expect(await requestOf(id, everyone)).toEqual(before);
      expect((await write()).statusCode).toBe(200);
    });

    // The page offers "แก้ผลการพิจารณา" from the same capability, so a lost grant takes it away (P6).
    it('offers "แก้ผลการพิจารณา" only while the reader holds material-request:decide', async () => {
      const { id, version, items } = await pendingRequest(1);
      expect((await decide(id, items[0], { version })).statusCode).toBe(200);
      const read = () => api.get(officer, `/material-requests/${id}`);

      expect((await read()).json().requested_items[0].can_revise).toBe(true);
      const denied = await withCapabilityAnswer(api.app, 'material-request:decide', async () => false, read);
      expect(denied.statusCode).toBe(200);
      expect(denied.json().requested_items[0].can_revise).toBe(false);
    });

    it('needs the CSRF token, and an inactive user is refused', async () => {
      const leaving = await api.actor('officer_revise_inactive', 'SUPPLY_OFFICER');
      const { id, version, items } = await pendingRequest(1);
      expect((await decide(id, items[0], { version })).statusCode).toBe(200);
      const before = await requestOf(id, officer);
      const noToken = await api.app.inject({
        method: 'POST',
        url: `/material-requests/${id}/requested-items/${items[0]}/decision-revision`,
        headers: { 'content-type': 'application/json', 'x-retry-token': crypto.randomUUID(), cookie: leaving.cookie },
        payload: { expected_version: version + 1, outcome: 'DENIED', reason: 'แก้' },
      });
      expect(noToken.statusCode).toBe(403);
      expect(noToken.json().error).toMatchObject({ code: 'CSRF_TOKEN_INVALID', message: 'Permission denied' });
      expect(await requestOf(id, officer)).toEqual(before);

      await api.pool.query('UPDATE users SET is_active = false WHERE id = $1', [leaving.id]);
      const inactive = await revise(id, items[0], { version: version + 1, reason: 'แก้', actor: leaving });
      expect(inactive.statusCode).toBe(403);
      expect(inactive.json().error).toMatchObject({ code: 'USER_DISABLED', message: 'Permission denied' });
      expect(await requestOf(id, officer)).toEqual(before);
    });
  });

  describe('what the decide form reads (decision-context, R10)', () => {
    const contextOf = async (id: string, itemId: string) => {
      const res = await api.get(officer, `/material-requests/${id}/requested-items/${itemId}/decision-context`);
      expect(res.statusCode).toBe(200);
      return res.json();
    };

    it('gives the current Decision of a decided Requested Item, its reason and Planned Allocations, and none for a Pending one', async () => {
      const { requestable, stockMaterial } = await offeredIn();
      const second = await compatible(requestable);
      const { id, version, itemId } = await requestFor(requestable, '5');
      expect((await contextOf(id, itemId)).decision).toBeNull();

      expect((await decide(id, itemId, { version, reason: 'ไม่มีงบประมาณ' })).statusCode).toBe(200);
      expect((await contextOf(id, itemId)).decision).toEqual({ reason: 'ไม่มีงบประมาณ', planned_allocations: [] });

      expect((await reviseAllow(id, itemId, [[second, '1.0'], [stockMaterial, '3']], { version: version + 1, reason: 'ได้งบแล้ว' })).statusCode).toBe(200);
      const context = await contextOf(id, itemId);
      expect(context).toMatchObject({ version: version + 2, requested_item: { state: 'ALLOWED' } });
      expect(context.decision.reason).toBe('ได้งบแล้ว');
      expect(context.decision.planned_allocations).toEqual(
        expect.arrayContaining([await contextRow(stockMaterial, '3'), await contextRow(second, '1')])
      );
      expect(context.decision.planned_allocations).toHaveLength(2);

      // A full plan with no reason gives null.
      const full = await requestFor(requestable, '5');
      expect((await allow(full.id, full.itemId, [[stockMaterial, '5']], { version: full.version })).statusCode).toBe(200);
      expect((await contextOf(full.id, full.itemId)).decision).toEqual({ reason: null, planned_allocations: [await contextRow(stockMaterial, '5')] });
      // Revised, it gives the current Decision's plan alone.
      expect((await reviseAllow(full.id, full.itemId, [[second, '2']], { version: full.version + 1, reason: 'ใช้อีกคลัง' })).statusCode).toBe(200);
      expect((await contextOf(full.id, full.itemId)).decision).toEqual({ reason: 'ใช้อีกคลัง', planned_allocations: [await contextRow(second, '2')] });
    });
  });
});
