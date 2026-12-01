import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { lockHelpers } from './support/lock-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialRequestHelpers } from './support/material-request-helpers.ts';

// F011-T1 (#271): the order of a decide against a Cancel and against another decide of one Material Request (#270
// Q21, P4; CODING_STANDARDS, "A rule read under a lock has a test of its order"). Both lock the Material Request row
// FOR UPDATE and read each rule after it. Each test queues the held write first and passes every rule checked before
// the one it tests: a rule after the version expects the version the held write leaves. Each refusal is asserted
// whole, so the state it names is the one the held write left (#238 retro). Rows D1–D6 and C1–C5 of the lock plan in
// the #271 start reading.
describe('Decision order (Seam A - F011-T1)', () => {
  let api: ApiHarness;
  let requester: Actor;
  let officer: Actor;
  let otherOfficer: Actor;
  let readonly: Actor;
  let ream: string;

  const { unitNamed } = materialHelpers(() => ({ api, officer, reader: readonly }));
  const { offered, item, created, requestOf, cancelItem, cancelRequest, decide } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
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
});
