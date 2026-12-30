import * as crypto from 'node:crypto';
import { expect } from 'vitest';
import type { Actor, ApiHarness } from './api-harness.ts';

type Answer = Awaited<ReturnType<ApiHarness['post']>>;

/** A write refused as the Round is at the version `current` and the write saw `expected`. */
export const expectStale = (res: Answer, current: number, expected: number) => {
  expect(res.statusCode, res.body).toBe(409);
  expect(res.json()).toMatchObject({
    code: 'STALE_BEFORE_CONFLICT',
    message: 'The Stocktake Round changed since it was read',
    current_values: { version: current },
    expected_values: { version: expected },
  });
};

/** A write refused as the Round is not open but in `state`. */
export const expectNotOpen = (res: Answer, state: 'CLOSED' | 'VOIDED', label = res.body) => {
  expect(res.statusCode, label).toBe(409);
  expect(res.json(), label).toMatchObject({ code: 'STOCKTAKE_ROUND_NOT_OPEN', message: `The Stocktake Round is not open: ${state}`, state });
};

/** A write refused as its retry token was used with another payload. */
export const expectMismatch = (res: Answer, label: string) => {
  expect(res.statusCode, label).toBe(409);
  expect(res.json(), label).toMatchObject({ code: 'RETRY_TOKEN_PAYLOAD_MISMATCH', message: 'Retry token reused with different payload is rejected without writes' });
};

/**
 * F014-T1 (#393): the Stocktake Round (รอบตรวจนับวัสดุ) as a Supply Officer opens it and a reader of stock records reads
 * it. `context` is read on every call, as in `materialHelpers`.
 */
export function stocktakeHelpers(context: () => { api: ApiHarness; officer: Actor; reader: Actor }) {
  const openRound = (payload: unknown, token: string = crypto.randomUUID(), actor: Actor = context().officer) =>
    context().api.post(actor, '/stocktake-rounds', payload, { 'x-retry-token': token });

  // An opening over the Material Categories `chosen`, ids or 'none' for ไม่มีหมวด, with `extra` over its other fields.
  const opening = (chosen: string[], extra: Record<string, unknown> = {}) => ({ name: 'ตรวจนับวัสดุ ปี 2569', fiscal_year: 2569, material_category_ids: chosen, ...extra });

  // A Round opened over the Material Categories `chosen`, none for the whole catalog: its id.
  const opened = async (chosen: string[] = [], extra: Record<string, unknown> = {}): Promise<string> => {
    const res = await openRound(opening(chosen, extra));
    expect(res.statusCode, res.body).toBe(201);
    return res.json().stocktake_round_id;
  };

  const read = async (url: string, actor: Actor) => {
    const res = await context().api.get(actor, url);
    expect(res.statusCode, res.body).toBe(200);
    return res.json();
  };
  const roundOf = (id: string, actor: Actor = context().reader) => read(`/stocktake-rounds/${id}`, actor);
  const roundsOf = (query = '', actor: Actor = context().reader) => read(`/stocktake-rounds?${query}`, actor);
  const itemsOf = (id: string, query: Record<string, string> = {}, actor: Actor = context().reader) => read(`/stocktake-rounds/${id}/items?${new URLSearchParams(query)}`, actor);
  const itemOf = (id: string, itemId: string, actor: Actor = context().reader) => read(`/stocktake-rounds/${id}/items/${itemId}`, actor);

  // F014-T2 (#394): a count of the Item `itemId` as the person counting sends it.
  const count = (id: string, itemId: string, payload: unknown, { token = crypto.randomUUID(), actor = context().officer }: { token?: string; actor?: Actor } = {}) =>
    context().api.post(actor, `/stocktake-rounds/${id}/items/${itemId}/counts`, payload, { 'x-retry-token': token });

  // A count recorded as `count` records it: what it keeps.
  const counted = async (id: string, itemId: string, payload: unknown, options: { token?: string; actor?: Actor } = {}) => {
    const res = await count(id, itemId, payload, options);
    expect(res.statusCode, res.body).toBe(201);
    return res.json();
  };

  // F014-T3 (#395): a Count Correction of the count `countId` of the Item `itemId` as the page sends it.
  const correctCount = (
    id: string,
    itemId: string,
    countId: string,
    { reason = 'นับผิดรายการ', token = crypto.randomUUID(), actor = context().officer }: { reason?: string; token?: string; actor?: Actor } = {}
  ) => context().api.post(actor, `/stocktake-rounds/${id}/items/${itemId}/count-corrections`, { count_revision_id: countId, reason }, { 'x-retry-token': token });

  // A Count Correction recorded as `correctCount` records it: the current count it leaves, or null.
  const voided = async (id: string, itemId: string, countId: string, options: { reason?: string; token?: string; actor?: Actor } = {}) => {
    const res = await correctCount(id, itemId, countId, options);
    expect(res.statusCode, res.body).toBe(201);
    return res.json().current_count;
  };

  // F014-T4 (#396): an edit of the Round `id` and a void of it, each naming the version it saw, as the page sends them.
  type WriteOptions = { token?: string; actor?: Actor };
  const editRound = (id: string, payload: unknown, { token = crypto.randomUUID(), actor = context().officer }: WriteOptions = {}) =>
    context().api.patch(actor, `/stocktake-rounds/${id}`, payload, { 'x-retry-token': token });
  const voidRound = (id: string, payload: unknown, { token = crypto.randomUUID(), actor = context().officer }: WriteOptions = {}) =>
    context().api.post(actor, `/stocktake-rounds/${id}/void`, payload, { 'x-retry-token': token });

  // F014-T7 (#399): a close of the Round `id` and a Reopen of it as the page sends them, and each of a Round at the version
  // it has: the version it leaves.
  const closeRound = (id: string, payload: unknown, { token = crypto.randomUUID(), actor = context().officer }: WriteOptions = {}) =>
    context().api.post(actor, `/stocktake-rounds/${id}/close`, payload, { 'x-retry-token': token });
  const reopenRound = (id: string, payload: unknown, { token = crypto.randomUUID(), actor = context().officer }: WriteOptions = {}) =>
    context().api.post(actor, `/stocktake-rounds/${id}/reopen`, payload, { 'x-retry-token': token });
  const closed = async (id: string): Promise<number> => {
    const res = await closeRound(id, { expected_version: (await roundOf(id)).version });
    expect(res.statusCode, res.body).toBe(201);
    return res.json().version;
  };
  const reopened = async (id: string, reason = 'พบว่านับผิด'): Promise<number> => {
    const res = await reopenRound(id, { expected_version: (await roundOf(id)).version, reason });
    expect(res.statusCode, res.body).toBe(201);
    return res.json().version;
  };

  // A Late Addition of the Stock Material `materialId` to the Round `id` as the page sends it, and one that joined: its Item's id.
  const addLate = (id: string, materialId: string, { reason = 'ตกจากรอบ', ...options }: WriteOptions & { reason?: string } = {}) => {
    const { token = crypto.randomUUID(), actor = context().officer } = options;
    return context().api.post(actor, `/stocktake-rounds/${id}/late-additions`, { stock_material_id: materialId, reason }, { 'x-retry-token': token });
  };
  const addedLate = async (id: string, materialId: string, options: WriteOptions & { reason?: string } = {}): Promise<string> => {
    const res = await addLate(id, materialId, options);
    expect(res.statusCode, res.body).toBe(201);
    return res.json().stocktake_item_id;
  };

  // A Counted At as it is entered: the minute of `moment` in Asia/Bangkok, 'YYYY-MM-DDTHH:mm' (#394 R2).
  const minuteOf = (moment: string | Date): string => new Date(new Date(moment).getTime() + 7 * 3_600_000).toISOString().slice(0, 16);

  /**
   * Takes every Round away with SQL, so that a test may open its own and list them alone: no API takes one away. Each table
   * by itself, never TRUNCATE … CASCADE, which would reach the stock tables. The Adjustment Lines that cite a count stay,
   * citing none (F014-T6, #398).
   */
  const removeRounds = async () => {
    await context().api.pool.query('UPDATE stock_adjustment_lines SET count_revision_id = NULL WHERE count_revision_id IS NOT NULL');
    for (const table of ['stocktake_count_corrections', 'stocktake_count_revisions', 'stocktake_round_events', 'stocktake_items', 'stocktake_round_categories', 'stocktake_rounds']) {
      await context().api.pool.query(`DELETE FROM ${table}`);
    }
  };

  return { openRound, opening, opened, roundOf, roundsOf, itemsOf, itemOf, count, counted, correctCount, voided, editRound, voidRound, closeRound, closed, reopenRound, reopened, addLate, addedLate, minuteOf, removeRounds };
}
