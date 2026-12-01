import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { lockHelpers } from './support/lock-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialRequestHelpers } from './support/material-request-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';

// F011-T1 (#271): the order of a decide against a Cancel and against another decide of one Material Request (#270
// Q21, P4; CODING_STANDARDS, "A rule read under a lock has a test of its order"). Both lock the Material Request row
// FOR UPDATE and read each rule after it. Each test queues the held write first and passes every rule checked before
// the one it tests: a rule after the version expects the version the held write leaves. Each refusal is asserted
// whole, so the state it names is the one the held write left (#238 retro). Rows D1–D6 and C1–C5 of the lock plan in
// the #271 start reading. F011-T2 (#272): a decide ให้จ่าย then locks the Requestable Material and the planned Stock
// Materials FOR SHARE and reads the plan's rules after them, rows D7–D9 and D11–D14 of the #272 start reading; a
// decide ไม่ให้จ่าย takes neither lock (D15, R3).
describe('Decision order (Seam A - F011-T1, F011-T2)', () => {
  let api: ApiHarness;
  let requester: Actor;
  let officer: Actor;
  let otherOfficer: Actor;
  let readonly: Actor;
  let ream: string;
  let sheet: string;

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const { unitNamed } = materials;
  const { offered, offeredIn, item, created, requestOf, cancelItem, cancelRequest, decide, allow } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
  const { requestableOf, add, end, changeDetails } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));
  const { whileHolding, untilWaiting } = lockHelpers(() => ({ api }));

  type Answer = { statusCode: number; json: () => any; body: string };

  // A Material Request of `count` Pending Requested Items: its id, version and Requested Item ids.
  const pendingRequest = async (count = 2) => {
    const items = [];
    for (let i = 0; i < count; i += 1) {
      items.push(item(await offered()));
    }
    const { material_request_id: id, version } = await created(items);
    const page = await requestOf(id);
    return { id, version, items: page.requested_items.map(({ id: itemId }: any) => itemId) as string[] };
  };

  // Queues the write `first` behind a held lock of the Material Request `id`, then `second` behind it, and answers both:
  // a row lock grants its waiters in turn, so `second` reads what `first` committed.
  const inTurn = async (id: string, first: () => Promise<Answer>, second: () => Promise<Answer>): Promise<[Answer, Answer]> => {
    let later: Promise<Answer> | undefined;
    const [earlier] = await whileHolding('material_requests', id, () => [first()], async () => {
      await untilWaiting('material_requests', 1);
      later = second();
      await untilWaiting('material_requests', 2);
    });
    return [earlier, await later!];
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
  const STALE = 'The Material Request changed since it was read';

  beforeAll(async () => {
    api = await startApiHarness();
    requester = await api.actor('requester_decide_order', 'REQUESTER');
    officer = await api.actor('officer_decide_order', 'SUPPLY_OFFICER');
    otherOfficer = await api.actor('officer_decide_order_two', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_decide_order', 'READ_ONLY');
    ream = await unitNamed('รีม');
    sheet = await unitNamed('แผ่น');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  describe('a decide queued behind another write: the version (D1–D3)', () => {
    it('D1: waits for a decide of another Requested Item and then is refused as stale', async () => {
      const { id, version, items } = await pendingRequest();

      const [first, second] = await inTurn(
        id,
        () => decide(id, items[0], { version }),
        () => decide(id, items[1], { version, actor: otherOfficer })
      );

      expect(first.statusCode).toBe(200);
      expect(second.json()).toEqual(refusalBody('STALE_BEFORE_CONFLICT', STALE, { version: version + 1, state: 'PENDING', requested_item_state: 'PENDING' }, version));
    });

    it('D2: waits for a Cancel of another Requested Item and then is refused as stale', async () => {
      const { id, version, items } = await pendingRequest();

      const [first, second] = await inTurn(
        id,
        () => cancelItem(id, items[0], { version }),
        () => decide(id, items[1], { version })
      );

      expect(first.statusCode).toBe(200);
      expect(second.json()).toEqual(refusalBody('STALE_BEFORE_CONFLICT', STALE, { version: version + 1, state: 'PENDING', requested_item_state: 'PENDING' }, version));
    });

    it('D3: waits for a Cancel of the Material Request and then is refused as stale', async () => {
      const { id, version, items } = await pendingRequest();

      const [first, second] = await inTurn(
        id,
        () => cancelRequest(id, { version }),
        () => decide(id, items[1], { version })
      );

      expect(first.statusCode).toBe(200);
      expect(second.json()).toEqual(refusalBody('STALE_BEFORE_CONFLICT', STALE, { version: version + 1, state: 'CANCELLED', requested_item_state: 'CANCELLED' }, version));
    });
  });

  describe('a decide queued behind another write: the Requested Item is Pending (D4–D6)', () => {
    it('D4: waits for a decide of the same Requested Item and then is refused as not Pending', async () => {
      const { id, version, items } = await pendingRequest(1);

      const [first, second] = await inTurn(
        id,
        () => decide(id, items[0], { version, reason: 'ครั้งแรก' }),
        () => decide(id, items[0], { version: version + 1, reason: 'ครั้งที่สอง', actor: otherOfficer })
      );

      expect(first.statusCode).toBe(200);
      expect(second.json()).toEqual(refusalBody('NOT_PENDING', 'The Requested Item is not Pending', { version: version + 1, state: 'DENIED', requested_item_state: 'DENIED' }, version + 1));
      expect((await requestOf(id)).requested_items[0].decision).toMatchObject({ number: 1, reason: 'ครั้งแรก', decided_by: officer.id });
    });

    it('D5: waits for a Cancel of the same Requested Item and then is refused as not Pending', async () => {
      const { id, version, items } = await pendingRequest();

      const [first, second] = await inTurn(
        id,
        () => cancelItem(id, items[0], { version }),
        () => decide(id, items[0], { version: version + 1 })
      );

      expect(first.statusCode).toBe(200);
      expect(second.json()).toEqual(refusalBody('NOT_PENDING', 'The Requested Item is not Pending', { version: version + 1, state: 'PENDING', requested_item_state: 'CANCELLED' }, version + 1));
    });

    it('D6: waits for a Cancel of the Material Request and then is refused as not Pending', async () => {
      const { id, version, items } = await pendingRequest();

      const [first, second] = await inTurn(
        id,
        () => cancelRequest(id, { version }),
        () => decide(id, items[0], { version: version + 1 })
      );

      expect(first.statusCode).toBe(200);
      expect(second.json()).toEqual(refusalBody('NOT_PENDING', 'The Requested Item is not Pending', { version: version + 1, state: 'CANCELLED', requested_item_state: 'CANCELLED' }, version + 1));
    });
  });

  describe('a Requested Item Cancel queued behind a decide (C1–C2)', () => {
    it('C1: waits for a decide of the same Requested Item and then is refused as not cancellable', async () => {
      const { id, version, items } = await pendingRequest();

      const [first, second] = await inTurn(
        id,
        () => decide(id, items[0], { version }),
        () => cancelItem(id, items[0], { version: version + 1 })
      );

      expect(first.statusCode).toBe(200);
      expect(second.json()).toEqual(
        refusalBody('NOT_CANCELLABLE', 'The Requested Item is DENIED and cannot be Cancelled', { version: version + 1, state: 'PENDING', requested_item_state: 'DENIED' }, version + 1)
      );
    });

    it('C2: waits for a decide of another Requested Item and then is refused as stale', async () => {
      const { id, version, items } = await pendingRequest();

      const [first, second] = await inTurn(
        id,
        () => decide(id, items[0], { version }),
        () => cancelItem(id, items[1], { version })
      );

      expect(first.statusCode).toBe(200);
      expect(second.json()).toEqual(refusalBody('STALE_BEFORE_CONFLICT', STALE, { version: version + 1, state: 'PENDING', requested_item_state: 'PENDING' }, version));
    });
  });

  describe('a Material Request Cancel queued behind a decide (C3–C5)', () => {
    it('C3: waits for a decide of one of two Pending Requested Items and then Cancels and names only the other', async () => {
      const { id, version, items } = await pendingRequest();

      const [first, second] = await inTurn(
        id,
        () => decide(id, items[0], { version }),
        () => cancelRequest(id, { version: version + 1, note: 'ที่เหลือ' })
      );

      expect(first.statusCode).toBe(200);
      expect(second.statusCode).toBe(200);
      const page = await requestOf(id);
      expect([page.state, page.requested_items.map(({ state }: any) => state)]).toEqual(['DENIED', ['DENIED', 'CANCELLED']]);
      expect(page.history.at(-1)).toMatchObject({ kind: 'MATERIAL_REQUEST_CANCELLED', requested_item_ids: [items[1]], note: 'ที่เหลือ' });
    });

    it('C4: waits for a decide of its last Pending Requested Item and then is refused as not cancellable', async () => {
      const { id, version, items } = await pendingRequest(1);

      const [first, second] = await inTurn(
        id,
        () => decide(id, items[0], { version }),
        () => cancelRequest(id, { version: version + 1 })
      );

      expect(first.statusCode).toBe(200);
      expect(second.json()).toEqual(refusalBody('NOT_CANCELLABLE', 'The Material Request has no Requested Item that can be Cancelled', { version: version + 1, state: 'DENIED' }, version + 1));
    });

    it('C5: waits for a decide and then is refused as stale', async () => {
      const { id, version, items } = await pendingRequest();

      const [first, second] = await inTurn(
        id,
        () => decide(id, items[0], { version }),
        () => cancelRequest(id, { version })
      );

      expect(first.statusCode).toBe(200);
      expect(second.json()).toEqual(refusalBody('STALE_BEFORE_CONFLICT', STALE, { version: version + 1, state: 'PENDING' }, version));
    });
  });

  // F011-T2 (#272): a Stock Material counted in `units`, added as a Compatible Stock Material of `requestable`: its id.
  const compatible = async (requestable: string, units: Record<string, unknown>) => {
    const stockMaterial = await materials.created(units);
    expect((await add(requestable, stockMaterial)).statusCode).toBe(200);
    return stockMaterial;
  };

  // Counted in แผ่น with รีม as an Alternate Unit at `factor` แผ่น, neither whole-number only unless told.
  const inSheets = (factor: string, { wholeNumberOnly = false, baseWholeNumberOnly = false } = {}) => ({
    base_unit: { unit_id: sheet, whole_number_only: baseWholeNumberOnly },
    alternate_units: [{ unit_id: ream, conversion_factor: factor, whole_number_only: wholeNumberOnly }],
  });

  // One Requested Item asking for `quantity` of `requestable`: its Material Request, version and id.
  const pendingItem = async (requestable: string, quantity: string) => {
    const { material_request_id: id, version } = await created([item(requestable, quantity)]);
    return { id, version, itemId: (await requestOf(id)).requested_items[0].id as string };
  };

  // The whole body of a decide refused as NOT_DECIDABLE with `problems` (#270 P5).
  const notDecidable = (problems: { field: string; message: string }[]) => ({
    statusCode: 409,
    code: 'NOT_DECIDABLE',
    error: 'NOT_DECIDABLE',
    message: `The Decision cannot be saved: ${problems.map(({ message }) => message).join('; ')}`,
    problems,
  });

  // Runs `write` on the row `id` of `table` held locked, then the decide `decision` queued behind it, which stops at its
  // FOR SHARE lock of `table` (#270 P4): once the hold goes, `write` commits and the decide reads what it left.
  const decideAfter = async (table: 'requestable_materials' | 'stock_materials', id: string, write: () => Promise<Answer>, decision: () => Promise<Answer>) =>
    whileHolding(table, id, () => [write(), untilWaiting(table).then(decision)], () => untilWaiting(table, 1, 'FOR SHARE'));

  // A Units write of `stockMaterial` that changes its รีม Alternate Unit, or its Base Unit, by `change`.
  const unitsChanged = async (stockMaterial: string, change: { alternate?: Record<string, unknown>; base?: Record<string, unknown> }) => {
    const units = materials.unitsAsRead(await materials.materialOf(stockMaterial));
    return {
      ...units,
      base_unit: { ...units.base_unit, ...change.base },
      alternate_units: units.alternate_units.map((unit: any) => (unit.unit_id === ream ? { ...unit, ...change.alternate } : unit)),
    };
  };

  describe('a decide ให้จ่าย queued behind a write of what its plan reads (D7–D9, D11–D13)', () => {
    it('D7: waits for the planned Compatible Stock Material being ended and then refuses it on its row', async () => {
      const { requestable, stockMaterial } = await offeredIn();
      const { id, version, itemId } = await pendingItem(requestable, '2');
      const { version: requestableVersion } = await requestableOf(requestable);

      const [ended, res] = await decideAfter('requestable_materials', requestable, () => end(requestable, stockMaterial, { version: requestableVersion }), () =>
        allow(id, itemId, [[stockMaterial, '2']], { version })
      );

      expect(ended.statusCode).toBe(200);
      expect(res.json()).toEqual(
        notDecidable([{ field: 'planned_allocations[0].stock_material_id', message: 'planned_allocations[0].stock_material_id is not a Compatible Stock Material of the Requestable Material' }])
      );
    });

    it('D8: waits for a Stock Material being added as a Compatible Stock Material and then plans it', async () => {
      const { requestable } = await offeredIn();
      const added = await materials.created({ base_unit: { unit_id: ream } });
      const { id, version, itemId } = await pendingItem(requestable, '2');
      const { version: requestableVersion } = await requestableOf(requestable);

      const [adding, res] = await decideAfter('requestable_materials', requestable, () => add(requestable, added, { version: requestableVersion }), () =>
        allow(id, itemId, [[added, '2']], { version })
      );

      expect(adding.statusCode).toBe(200);
      expect(res.statusCode).toBe(200);
      expect(res.json().requested_items[0].decision.planned_allocations.map(({ stock_material }: any) => stock_material.id)).toEqual([added]);
    });

    it('D9: waits for the Requestable Material turning whole-number only and then refuses each fraction on its row', async () => {
      const { requestable } = await offeredIn(ream, { wholeNumberOnly: false });
      const loose = { base_unit: { unit_id: ream, whole_number_only: false } };
      const first = await compatible(requestable, loose);
      const second = await compatible(requestable, loose);
      const { id, version, itemId } = await pendingItem(requestable, '3');
      const { version: requestableVersion } = await requestableOf(requestable);

      const [changed, res] = await decideAfter('requestable_materials', requestable, () => changeDetails(requestable, { whole_number_only: true }, { version: requestableVersion }), () =>
        allow(id, itemId, [[first, '2.5'], [second, '0.5']], { version })
      );

      expect(changed.statusCode).toBe(200);
      const fraction = (row: number) => ({
        field: `planned_allocations[${row}].quantity`,
        message: `planned_allocations[${row}].quantity must be a whole number, as its Requestable Material counts in whole numbers`,
      });
      expect(res.json()).toEqual(notDecidable([fraction(0), fraction(1)]));
    });

    it('D11: waits for a Units write turning the Request Unit whole-number only on the Stock Material and then refuses the fraction', async () => {
      const { requestable } = await offeredIn(ream, { wholeNumberOnly: false });
      const planned = await compatible(requestable, inSheets('500'));
      const { id, version, itemId } = await pendingItem(requestable, '2.5');
      const units = await unitsChanged(planned, { alternate: { whole_number_only: true } });

      const [changed, res] = await decideAfter('stock_materials', planned, () => materials.replaceUnits(planned, units), () => allow(id, itemId, [[planned, '2.5']], { version }));

      expect(changed.statusCode).toBe(200);
      expect(res.json()).toEqual(notDecidable([{ field: 'planned_allocations[0].quantity', message: 'planned_allocations[0].quantity must be a whole number in its Unit' }]));
    });

    it('D12: waits for a Units write changing the Conversion Factor and then keeps the plan at the new factor', async () => {
      const { requestable } = await offeredIn();
      const planned = await compatible(requestable, inSheets('500'));
      const { id, version, itemId } = await pendingItem(requestable, '2');
      const units = await unitsChanged(planned, { alternate: { conversion_factor: '400' } });

      const [changed, res] = await decideAfter('stock_materials', planned, () => materials.replaceUnits(planned, units), () => allow(id, itemId, [[planned, '2']], { version }));

      expect(changed.statusCode).toBe(200);
      expect(res.statusCode).toBe(200);
      expect(res.json().requested_items[0].decision.planned_allocations).toEqual([
        expect.objectContaining({ quantity: '2', base_unit: { unit_id: sheet, name: 'แผ่น' }, conversion_factor: '400', base_quantity: '800' }),
      ]);
    });

    it('D13: waits for a Units write turning the Base Unit whole-number only and then refuses a Base Quantity that is not whole (SQ2)', async () => {
      // A whole-number Base Unit takes only a whole Conversion Factor, so 0.5 รีม at 3 แผ่น gives 1.5 แผ่น.
      const { requestable } = await offeredIn(ream, { wholeNumberOnly: false });
      const planned = await compatible(requestable, inSheets('3'));
      const { id, version, itemId } = await pendingItem(requestable, '0.5');
      const units = await unitsChanged(planned, { base: { whole_number_only: true } });

      const [changed, res] = await decideAfter('stock_materials', planned, () => materials.replaceUnits(planned, units), () => allow(id, itemId, [[planned, '0.5']], { version }));

      expect(changed.statusCode).toBe(200);
      expect(res.json()).toEqual(
        notDecidable([{ field: 'planned_allocations[0].quantity', message: 'planned_allocations[0].quantity gives a Base Quantity that is not whole, as its Base Unit counts in whole numbers' }])
      );
    });
  });

  describe('a decide queued behind a decide ให้จ่าย of the same Requested Item (D14)', () => {
    it('D14: waits for another Supply Officer deciding it ให้จ่าย and then is refused as not Pending, naming ให้จ่าย and พิจารณาแล้ว', async () => {
      const { requestable, stockMaterial } = await offeredIn();
      const { id, version, itemId } = await pendingItem(requestable, '2');

      const [first, second] = await inTurn(
        id,
        () => allow(id, itemId, [[stockMaterial, '2']], { version, actor: otherOfficer }),
        () => allow(id, itemId, [[stockMaterial, '1']], { version: version + 1, reason: 'มีไม่พอ' })
      );

      expect(first.statusCode).toBe(200);
      expect(second.json()).toEqual(refusalBody('NOT_PENDING', 'The Requested Item is not Pending', { version: version + 1, state: 'DECIDED', requested_item_state: 'ALLOWED' }, version + 1));
    });
  });

  describe('a decide ไม่ให้จ่าย beside a write of the Requestable Material (D15)', () => {
    // R3: only a plan is checked against the Requestable Material, so ไม่ให้จ่าย takes no lock of it (T1's "No pair").
    it('D15: does not wait for a write holding the Requestable Material, since ไม่ให้จ่าย plans nothing', async () => {
      const { requestable } = await offeredIn();
      const { id, version, itemId } = await pendingItem(requestable, '2');
      let denied: Promise<Answer> | undefined;

      const [res] = await whileHolding('requestable_materials', requestable, () => [(denied = decide(id, itemId, { version }))], async () => {
        await denied;
      });

      expect(res.statusCode).toBe(200);
      expect((await requestOf(id)).requested_items[0].state).toBe('DENIED');
    });
  });
});
