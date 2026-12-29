import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { withCapabilityAnswer } from './support/capability-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { openingBalanceHelpers } from './support/opening-balance-helpers.ts';
import { stockAdjustmentHelpers } from './support/stock-adjustment-helpers.ts';
import { stocktakeHelpers } from './support/stocktake-helpers.ts';

// F014-T2 (#394): counting a Stocktake Item (รายการตรวจนับ), through the composed application with real PostgreSQL (Seam A;
// #392 Q5, Q6, Q7, Q24, P5; start decision 8149671816). Counted At is by the database clock, so no test sets it.
describe('Counting a Stocktake Item (Seam A - F014-T2)', () => {
  let api: ApiHarness;
  let officer: Actor;
  let reader: Actor;
  let staff: Actor;
  let ream: string;
  let box: string;

  const { created, unitNamed, materialCategoryNamed, materialOf, replaceUnits, unitsAsRead, inactivate } = materialHelpers(() => ({ api, officer, reader }));
  const balances = openingBalanceHelpers(() => ({ api, officer, reader }));
  const { adjusted } = stockAdjustmentHelpers(() => ({ api, officer, adjustmentDate: today() }));
  const { opened, count, counted, itemOf, itemsOf, removeRounds, minuteOf } = stocktakeHelpers(() => ({ api, officer, reader }));

  const today = () => minuteOf(new Date()).slice(0, 10);

  // A Stock Material counted in รีม, with กล่อง of 12 รีม as an Alternate Unit, alone in an open Round: its id, the Round's
  // and its Item's. `quantity` is its Opening Balance, if any.
  const inRound = async ({ quantity, ...fields }: Record<string, unknown> & { quantity?: string } = {}) => {
    const category = await materialCategoryNamed();
    const material = await created({
      material_category_id: category,
      base_unit: { unit_id: ream, whole_number_only: false },
      alternate_units: [{ unit_id: box, conversion_factor: '12', whole_number_only: true }],
      ...fields,
    });
    if (quantity !== undefined) {
      await balances.confirmed([balances.line(material, ream, quantity)]);
    }
    const round = await opened([category]);
    const item: string = (await itemsOf(round)).items[0].id;
    return { material, round, item };
  };

  beforeAll(async () => {
    api = await startApiHarness();
    officer = await api.actor('officer_count', 'SUPPLY_OFFICER');
    reader = await api.actor('readonly_count', 'READ_ONLY');
    staff = await api.actor('staff_count', 'VERIFICATION_STAFF');
    [ream, box] = [await unitNamed('รีม นับ'), await unitNamed('กล่อง นับ')];
  }, 120_000);

  beforeEach(removeRounds);

  afterAll(async () => {
    await api?.close();
  });

  describe('What a count keeps (Q5, Q6, Q7)', () => {
    it('keeps the quantity in its Unit with the Conversion Snapshot, the Base Quantity, the Expected Quantity, the Count Difference, the note, who and when, and changes no stock', async () => {
      const { material, round, item } = await inRound({ quantity: '30' });

      const res = await count(round, item, { quantity: '2.0', unit_id: box, note: ' หมดอายุ 1 รีม ' }, { actor: staff });

      expect(res.statusCode, res.body).toBe(201);
      const kept = res.json();
      expect(kept).toEqual({
        id: expect.any(String),
        revision_number: 1,
        quantity: '2',
        unit: { unit_id: box, name: 'กล่อง นับ' },
        conversion_factor: '12',
        base_quantity: '24',
        base_unit: { unit_id: ream, name: 'รีม นับ' },
        expected_quantity: '30',
        count_difference: '-6',
        counted_at: expect.any(String),
        note: 'หมดอายุ 1 รีม',
        recorded_by: staff.id,
        recorded_by_username: 'staff_count',
        recorded_at: kept.counted_at,
      });
      expect((await itemOf(round, item)).current_count).toEqual(kept);
      expect(await materialOf(material)).toMatchObject({ current_stock: '30' });
    });

    it('takes a quantity of nothing as a count, not as Not Counted, and a Physical Quantity above the Expected Quantity or the same (MST-04)', async () => {
      const nothing = await inRound({ quantity: '5' });
      expect(await counted(nothing.round, nothing.item, { quantity: '0', unit_id: ream })).toMatchObject({ quantity: '0', base_quantity: '0', expected_quantity: '5', count_difference: '-5' });
      expect((await itemOf(nothing.round, nothing.item)).current_count).toMatchObject({ quantity: '0' });

      await removeRounds();
      const over = await inRound({ quantity: '5' });
      expect(await counted(over.round, over.item, { quantity: '7.25', unit_id: ream })).toMatchObject({ base_quantity: '7.25', expected_quantity: '5', count_difference: '2.25' });

      await removeRounds();
      const same = await inRound({ quantity: '12' });
      expect(await counted(same.round, same.item, { quantity: '1', unit_id: box })).toMatchObject({ quantity: '1', base_quantity: '12', expected_quantity: '12', count_difference: '0' });
    });

    it('compares a Stock Material with no Stock Movement as 0', async () => {
      const { round, item } = await inRound();
      expect(await counted(round, item, { quantity: '3', unit_id: ream })).toMatchObject({ expected_quantity: '0', count_difference: '3' });
    });

    it('counts an Inactive Stock Material that joined with stock (MC-14)', async () => {
      const category = await materialCategoryNamed();
      const material = await created({ material_category_id: category, base_unit: { unit_id: ream, whole_number_only: false } });
      await balances.confirmed([balances.line(material, ream, '4')]);
      expect((await inactivate(material, { expected_version: 1 })).statusCode).toBe(200);
      const round = await opened([category]);
      const item = (await itemsOf(round)).items[0].id;
      expect(await counted(round, item, { quantity: '4', unit_id: ream })).toMatchObject({ expected_quantity: '4', count_difference: '0' });
    });

    it('keeps its Conversion Snapshot and Base Quantity when the Conversion Factor is changed later (MC-09)', async () => {
      const { material, round, item } = await inRound({ quantity: '24' });
      const kept = await counted(round, item, { quantity: '2', unit_id: box });

      const write = unitsAsRead(await materialOf(material));
      expect((await replaceUnits(material, { ...write, alternate_units: [{ ...write.alternate_units[0], conversion_factor: '10' }] })).statusCode).toBe(200);

      expect((await itemOf(round, item)).current_count).toEqual(kept);
      expect(kept).toMatchObject({ conversion_factor: '12', base_quantity: '24' });
    });

    it('counts in the Base Unit the Stock Material has now, whatever it joined with, each Unit under its name now (R8)', async () => {
      const [ream, box] = [await unitNamed('ห่อ เดิม'), await unitNamed('ลัง เดิม')];
      const { material, round, item } = await inRound({
        base_unit: { unit_id: ream, whole_number_only: false },
        alternate_units: [{ unit_id: box, conversion_factor: '12', whole_number_only: true }],
      });
      const write = unitsAsRead(await materialOf(material));
      const res = await replaceUnits(material, { expected_version: write.expected_version, base_unit: { unit_id: box, whole_number_only: false }, alternate_units: [{ unit_id: ream, conversion_factor: '0.5', whole_number_only: false, is_active: true }] });
      expect(res.statusCode, res.body).toBe(200);

      expect(await itemOf(round, item)).toMatchObject({ base_unit: { unit_id: ream }, units: [{ unit_id: box, is_base: true }, { unit_id: ream, is_base: false, conversion_factor: '0.5' }] });
      expect(await counted(round, item, { quantity: '6', unit_id: ream })).toMatchObject({ base_quantity: '3', base_unit: { unit_id: box }, count_difference: '3' });
      for (const [unit, name] of [[ream, 'ห่อ ใหม่'], [box, 'ลัง ใหม่']]) {
        const renamed = await api.post(officer, `/units/${unit}/rename`, { name, expected_version: 1 }, { 'x-retry-token': crypto.randomUUID() });
        expect(renamed.statusCode, renamed.body).toBe(200);
      }
      expect((await itemOf(round, item)).current_count).toMatchObject({ unit: { unit_id: ream, name: 'ห่อ ใหม่' }, base_unit: { unit_id: box, name: 'ลัง ใหม่' } });
    });
  });

  describe('The quantity, the Unit and the note (Q6, Q7)', () => {
    // The Item is left Not Counted by a refusal, which answers 400 with one problem.
    const expectRefused = async ({ round, item }: { round: string; item: string }, payload: unknown, problem: { field: string; message: string; code: string } & Record<string, unknown>) => {
      const res = await count(round, item, payload);
      expect(res.statusCode, res.body).toBe(400);
      expect(res.json()).toEqual({ statusCode: 400, code: 'VALIDATION_FAILED', error: 'VALIDATION_FAILED', message: problem.message, problems: [problem] });
      expect((await itemOf(round, item)).current_count).toBeNull();
    };

    it('refuses a quantity below 0, one that is no decimal, one of more than four places and one too large, in its Unit or in the Base Unit', async () => {
      const at = await inRound();
      const refused = (quantity: string, unitId: string, code: string, message: string) => expectRefused(at, { quantity, unit_id: unitId }, { field: 'quantity', message: `quantity ${message}`, code });
      await refused('-0.0001', ream, 'LESS_THAN_ZERO', 'must be at least 0');
      await refused('สาม', ream, 'NOT_A_DECIMAL', 'must be a decimal number');
      await refused('1.00001', ream, 'TOO_MANY_DECIMAL_PLACES', 'must have at most four decimal places');
      await refused('100000000000000', ream, 'OUT_OF_RANGE', 'is too large');
      await refused('8333333333334', box, 'BASE_QUANTITY_OUT_OF_RANGE', 'gives a Base Quantity that is too large');
      expect(await counted(at.round, at.item, { quantity: '99999999999999.9999', unit_id: ream })).toMatchObject({ base_quantity: '99999999999999.9999' });
    });

    it('refuses a fraction in a Whole-number Unit, and a Base Quantity with a fraction of a Whole-number Base Unit', async () => {
      const at = await inRound();
      await expectRefused(at, { quantity: '1.5', unit_id: box }, { field: 'quantity', message: 'quantity must be a whole number in its Unit', code: 'FRACTION_IN_WHOLE_NUMBER_UNIT' });

      await removeRounds();
      const whole = await inRound({
        base_unit: { unit_id: ream, whole_number_only: true },
        alternate_units: [{ unit_id: box, conversion_factor: '12', whole_number_only: false }],
      });
      await expectRefused(whole, { quantity: '0.55', unit_id: box }, { field: 'quantity', message: 'quantity gives a Base Quantity that is not whole, as its Base Unit counts in whole numbers', code: 'BASE_QUANTITY_NOT_WHOLE' });
    });

    it('refuses an Inactive Unit of the Stock Material, which the Item page leaves out, and a Unit it does not have', async () => {
      const at = await inRound();
      const write = unitsAsRead(await materialOf(at.material));
      expect((await itemOf(at.round, at.item)).units.map((unit: any) => unit.unit_id)).toEqual([ream, box]);
      expect((await replaceUnits(at.material, { ...write, alternate_units: [{ ...write.alternate_units[0], is_active: false }] })).statusCode).toBe(200);

      expect((await itemOf(at.round, at.item)).units.map((unit: any) => unit.unit_id)).toEqual([ream]);
      await expectRefused(at, { quantity: '1', unit_id: box }, { field: 'unit_id', message: 'unit_id names a Unit that is not active on its Stock Material', code: 'INACTIVE_UNIT' });
      await expectRefused(at, { quantity: '1', unit_id: await unitNamed() }, { field: 'unit_id', message: 'unit_id names a Unit its Stock Material does not have', code: 'UNKNOWN_UNIT' });
    });

    it('takes a note of 2000 characters with line breaks, a blank one as none, and refuses a longer one or a control character', async () => {
      const at = await inRound();
      await expectRefused(at, { quantity: '1', unit_id: ream, note: 'ก'.repeat(2001) }, { field: 'note', message: 'note must be at most 2000 characters', code: 'TOO_LONG', max_length: 2000 });
      await expectRefused(at, { quantity: '1', unit_id: ream, note: 'ก\u0007' }, { field: 'note', message: 'note must not contain control characters', code: 'CONTROL_CHARACTERS' });
      const longest = `${'ก'.repeat(1000)}\n${'ข'.repeat(999)}`;
      expect((await counted(at.round, at.item, { quantity: '1', unit_id: ream, note: longest })).note).toBe(longest);
      await removeRounds();
      const blank = await inRound();
      expect((await counted(blank.round, blank.item, { quantity: '1', unit_id: ream, note: ' \n ' })).note).toBeNull();
    });
  });

  describe('Counted At and the Expected Quantity (Q5, P5)', () => {
    const expectedOf = (round: string, item: string, countedAt?: string) => api.get(staff, `/stocktake-rounds/${round}/items/${item}/expected-quantity${countedAt === undefined ? '' : `?counted_at=${countedAt}`}`);
    const minutesFrom = (moment: string | Date, minutes: number) => minuteOf(new Date(new Date(moment).getTime() + minutes * 60_000));
    // Now by the database clock, which no test may take from this process.
    const databaseNow = async (): Promise<Date> => (await api.pool.query('SELECT clock_timestamp() AS now')).rows[0].now;

    it('gives the worked example of Q5: of 100, an issue of 10, a count of 88 at a moment before a further issue of 5 and entered after it is expected to be 90, ขาด 2, and the form is told the same', async () => {
      const { material, round, item } = await inRound({ quantity: '100' });
      await adjusted([[material, 'DECREASE', '10', ream]]);
      // An entered time is to the minute, so the count's is the next minute to begin.
      const issuedAt = await databaseNow();
      const countedAt = minutesFrom(issuedAt, 1);
      await expect.poll(async () => minuteOf(await databaseNow()), { timeout: 65_000, interval: 250 }).toBe(countedAt);
      await adjusted([[material, 'DECREASE', '5', ream]]);

      const preview = await expectedOf(round, item, countedAt);
      expect(preview.statusCode, preview.body).toBe(200);
      expect(preview.json()).toEqual({ counted_at: new Date(`${countedAt}:00+07:00`).toISOString(), expected_quantity: '90' });
      expect((await expectedOf(round, item)).json()).toMatchObject({ expected_quantity: '85' });

      const kept = await counted(round, item, { quantity: '88', unit_id: ream, counted_at: countedAt });
      expect(kept).toMatchObject({ counted_at: new Date(`${countedAt}:00+07:00`).toISOString(), expected_quantity: '90', count_difference: '-2' });
      expect(new Date(kept.recorded_at).getTime()).toBeGreaterThan(new Date(kept.counted_at).getTime());
      // It saw the issue of 5 too, though it left it out (Q24), which no read gives: that one is a Movement to Review by its
      // Recorded At (F014-T5, #397).
      const seen = await api.pool.query(
        `SELECT c.last_recording_number = (SELECT max(m.recording_number) FROM stock_movements m WHERE m.stock_material_id = $1) AS all_of_them
         FROM stocktake_count_revisions c WHERE c.stocktake_item_id = $2`,
        [material, item]
      );
      expect(seen.rows).toEqual([{ all_of_them: true }]);

      // A later record changes nothing of it (ADR 0008), and it changed no stock.
      await adjusted([[material, 'DECREASE', '1', ream]]);
      expect((await itemOf(round, item)).current_count).toEqual(kept);
      expect(await materialOf(material)).toMatchObject({ current_stock: '84' });
    }, 120_000);

    it('takes the minute the Item joined in as the moment it joined, so what was recorded since is left out, and refuses the minute before it with the bound', async () => {
      const { material, round, item } = await inRound({ quantity: '20' });
      const { joined_at: joinedAt } = await itemOf(round, item);
      await adjusted([[material, 'DECREASE', '3', ream]]);

      const early = minutesFrom(joinedAt, -1);
      const problem = { field: 'counted_at', code: 'BEFORE_ITEM_JOINED', joined_at: joinedAt, message: `counted_at must not be before the Stocktake Item joined its Round (${joinedAt})` };
      for (const res of [await count(round, item, { quantity: '20', unit_id: ream, counted_at: early }), await expectedOf(round, item, early)]) {
        expect(res.statusCode, res.body).toBe(400);
        expect(res.json()).toEqual({ statusCode: 400, code: 'VALIDATION_FAILED', error: 'VALIDATION_FAILED', message: problem.message, problems: [problem] });
      }

      const joining = minuteOf(joinedAt);
      expect((await expectedOf(round, item, joining)).json()).toEqual({ counted_at: joinedAt, expected_quantity: '20' });
      expect(await counted(round, item, { quantity: '20', unit_id: ream, counted_at: joining })).toMatchObject({ counted_at: joinedAt, expected_quantity: '20', count_difference: '0' });
    });

    it('refuses a Counted At after now by the database clock with that clock, and takes one left out as now, read by the write', async () => {
      const { round, item } = await inRound();
      const before = await databaseNow();
      const late = minutesFrom(before, 2);
      for (const res of [await count(round, item, { quantity: '1', unit_id: ream, counted_at: late }), await expectedOf(round, item, late)]) {
        expect(res.statusCode, res.body).toBe(400);
        const [problem] = res.json().problems;
        expect(problem).toEqual({ field: 'counted_at', code: 'AFTER_NOW', now: expect.any(String), message: `counted_at must not be after now (${problem.now})` });
        expect(res.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: problem.message });
        expect(new Date(problem.now).getTime()).toBeGreaterThanOrEqual(before.getTime());
        expect(new Date(problem.now).getTime()).toBeLessThanOrEqual((await databaseNow()).getTime());
      }

      const from = (await databaseNow()).getTime();
      const kept = await counted(round, item, { quantity: '1', unit_id: ream, counted_at: null });
      expect(new Date(kept.counted_at).getTime()).toBeGreaterThanOrEqual(from);
      expect(new Date(kept.counted_at).getTime()).toBeLessThanOrEqual((await databaseNow()).getTime());
    });

    it('refuses a Counted At that is no date and time to the minute', async () => {
      const { round, item } = await inRound();
      const message = 'counted_at must be a date and time to the minute (YYYY-MM-DDTHH:mm, Asia/Bangkok)';
      const refused = async (countedAt: string) => {
        for (const res of [await count(round, item, { quantity: '1', unit_id: ream, counted_at: countedAt }), await expectedOf(round, item, countedAt)]) {
          expect(res.statusCode, `${countedAt} ${res.body}`).toBe(400);
          expect(res.json(), countedAt).toEqual({ statusCode: 400, code: 'VALIDATION_FAILED', error: 'VALIDATION_FAILED', message, problems: [{ field: 'counted_at', code: 'NOT_A_DATE', message }] });
        }
      };
      await refused('2026-02-30T10:00');
      await refused('2026-12-28T24:00');
      await refused('2026-12-28T10:00:30');
      await refused('2026-12-28');
      await refused('0000-01-01T10:00');
      expect((await itemOf(round, item)).current_count).toBeNull();
    });
  });

  describe('Refusals of the state (P6)', () => {
    it('refuses an Item that has a count with that count, whoever made it, and keeps it (R5)', async () => {
      const { round, item } = await inRound({ quantity: '5' });
      const kept = await counted(round, item, { quantity: '4', unit_id: ream, note: 'ชั้นล่าง' }, { actor: staff });

      const res = await count(round, item, { quantity: '5', unit_id: ream });
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json()).toEqual({
        statusCode: 409,
        code: 'STOCKTAKE_COUNT_CHANGED',
        error: 'STOCKTAKE_COUNT_CHANGED',
        message: 'The current count of the Stocktake Item changed since it was read',
        current_count: kept,
      });
      expect((await itemOf(round, item)).current_count).toEqual(kept);
    });

    // In a voided one: stocktake-round-lifecycle.test.ts (#396).
    it('refuses a count in a Closed Round with its state, before the count the Item has', async () => {
      const { round, item } = await inRound();
      // Until T7 (#399) closes a Round, SQL does.
      const setState = (state: string) => api.pool.query('UPDATE stocktake_rounds SET state = $2 WHERE id = $1', [round, state]);
      const refused = async () => {
        const res = await count(round, item, { quantity: '1', unit_id: ream });
        expect(res.statusCode, res.body).toBe(409);
        expect(res.json()).toEqual({ statusCode: 409, code: 'STOCKTAKE_ROUND_NOT_OPEN', error: 'STOCKTAKE_ROUND_NOT_OPEN', message: 'The Stocktake Round is not open: CLOSED', state: 'CLOSED' });
      };
      await setState('CLOSED');
      await refused();
      expect(await itemOf(round, item)).toMatchObject({ round: { state: 'CLOSED' }, current_count: null });

      await setState('OPEN');
      await counted(round, item, { quantity: '1', unit_id: ream });
      await setState('CLOSED');
      await refused();
    });

    it('answers 404 for an Item of another Round or none and 400 for an id that is not a UUID, writing nothing', async () => {
      const { round, item } = await inRound();
      const payload = { quantity: '1', unit_id: ream };
      for (const [roundId, itemId] of [[crypto.randomUUID(), item], [round, crypto.randomUUID()]]) {
        const res = await count(roundId, itemId, payload);
        expect(res.statusCode).toBe(404);
        expect(res.json()).toMatchObject({ code: 'NOT_FOUND', message: 'Stocktake Item not found' });
      }
      for (const [roundId, itemId] of [['abc', item], [round, 'abc']]) {
        const res = await count(roundId, itemId, payload);
        expect(res.statusCode).toBe(400);
        expect(res.json()).toMatchObject({ code: 'INVALID_ID', message: 'Stocktake Round ID and Stocktake Item ID must be valid UUID strings' });
      }
      expect((await itemOf(round, item)).current_count).toBeNull();
    });
  });

  describe('The retry token (fingerprint plan F1)', () => {
    it('answers a repeated count with the first, the quantity written another way alike, and lets the token of a refused one carry the corrected count', async () => {
      const { round, item } = await inRound();
      const token = crypto.randomUUID();
      const refused = await count(round, item, { quantity: '-1', unit_id: ream }, { token });
      expect(refused.statusCode).toBe(400);
      expect(refused.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: 'quantity must be at least 0' });

      const first = await counted(round, item, { quantity: '2', unit_id: ream, note: ' ' }, { token });
      expect(await counted(round, item, { quantity: '2.0', unit_id: ream }, { token })).toEqual(first);
      expect((await itemOf(round, item)).current_count).toEqual(first);
    });

    it('refuses the same token with another payload, one field at a time, writing nothing', async () => {
      const { round, item } = await inRound();
      const joining = minuteOf((await itemOf(round, item)).joined_at);
      const payload = { quantity: '1', unit_id: box, counted_at: joining, note: 'ชั้นบน' };
      const token = crypto.randomUUID();
      const kept = await counted(round, item, payload, { token });

      for (const [label, roundId, itemId, changed] of [
        ['the Round', crypto.randomUUID(), item, payload],
        ['the Item', round, crypto.randomUUID(), payload],
        ['the quantity', round, item, { ...payload, quantity: '2' }],
        ['the Unit', round, item, { ...payload, unit_id: ream }],
        ['Counted At', round, item, { ...payload, counted_at: null }],
        ['the note', round, item, { ...payload, note: 'ชั้นล่าง' }],
      ] as const) {
        const res = await count(roundId, itemId, changed, { token });
        expect(res.statusCode, label).toBe(409);
        expect(res.json(), label).toMatchObject({ code: 'RETRY_TOKEN_PAYLOAD_MISMATCH', message: 'Retry token reused with different payload is rejected without writes' });
      }
      expect((await itemOf(round, item)).current_count).toEqual(kept);
    });

    it('needs a retry token, and refuses a field it does not take', async () => {
      const { round, item } = await inRound();
      const url = `/stocktake-rounds/${round}/items/${item}/counts`;
      const tokenless = await api.post(officer, url, { quantity: '1', unit_id: ream });
      expect(tokenless.statusCode).toBe(400);
      expect(tokenless.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringContaining('retry token') });
      const unknown = await count(round, item, { quantity: '1', unit_id: ream, expected_quantity: '1' });
      expect(unknown.statusCode).toBe(400);
      expect(unknown.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringContaining('Unrecognized key: "expected_quantity"') });
      expect((await itemOf(round, item)).current_count).toBeNull();
    });
  });

  describe('Permission (Q15)', () => {
    it('counts only for the holders of stocktake:record with the CSRF token, refusing the five other roles and anyone without a session, and fails closed when the lookup fails, writing nothing', async () => {
      const { round, item } = await inRound();
      const payload = { quantity: '1', unit_id: ream };
      const others = await Promise.all(
        (['ADMINISTRATOR', 'READ_ONLY', 'ASSET_CUSTODIAN', 'SYSTEM_MAINTAINER', 'REQUESTER'] as const).map((role) => api.actor(`stocktake_count_${role.toLowerCase()}`, role))
      );
      for (const other of others) {
        const res = await count(round, item, payload, { actor: other });
        expect(res.statusCode).toBe(403);
        expect(res.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
      }
      const headers = { 'content-type': 'application/json', 'x-retry-token': crypto.randomUUID() };
      for (const cookie of [{}, { cookie: officer.cookie }]) {
        const res = await api.app.inject({ method: 'POST', url: `/stocktake-rounds/${round}/items/${item}/counts`, headers: { ...headers, ...cookie }, payload });
        // Neither carries a CSRF token, and a write meets that check first.
        expect(res.statusCode).toBe(403);
        expect(res.json().error).toMatchObject({ code: 'CSRF_TOKEN_INVALID', message: 'Permission denied' });
      }
      const denied = await withCapabilityAnswer(api.app, 'stocktake:record', async () => false, () => count(round, item, payload));
      expect(denied.statusCode).toBe(403);
      expect(denied.json().error).toMatchObject({ code: 'FORBIDDEN', message: 'Permission denied' });
      const failed = await withCapabilityAnswer(api.app, 'stocktake:record', async () => { throw new Error('lookup failed'); }, () => count(round, item, payload));
      expect(failed.statusCode).toBe(500);
      expect(failed.json().error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected internal server error occurred.' });
      expect((await itemOf(round, item)).current_count).toBeNull();

      // Verification Staff counts in the first test; this is the Supply Officer.
      expect(await counted(round, item, payload)).toMatchObject({ recorded_by: officer.id });
    });
  });
});
