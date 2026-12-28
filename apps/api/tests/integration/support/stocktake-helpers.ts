import * as crypto from 'node:crypto';
import { expect } from 'vitest';
import type { Actor, ApiHarness } from './api-harness.ts';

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

  /**
   * Takes every Round away with SQL, so that a test may open its own: no API voids one until T4 (#396) or closes one until
   * T7 (#399). Each table by itself, never TRUNCATE … CASCADE, which would reach the stock tables.
   */
  const removeRounds = async () => {
    for (const table of ['stocktake_round_events', 'stocktake_items', 'stocktake_round_categories', 'stocktake_rounds']) {
      await context().api.pool.query(`DELETE FROM ${table}`);
    }
  };

  return { openRound, opening, opened, roundOf, roundsOf, itemsOf, removeRounds };
}
