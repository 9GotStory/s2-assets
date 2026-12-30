import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { countedRoundHelpers } from './support/counted-round-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { stockAdjustmentHelpers, type AdjustmentLine, type AdjustOptions } from './support/stock-adjustment-helpers.ts';
import { stocktakeHelpers } from './support/stocktake-helpers.ts';

// F014-T6 (#398 R1 to R4): the counts a Stock Adjustment may not cite, each refused with its line and the facts now, and the
// rules of Feature 013 that hold for a line that cites one, through the composed application with real PostgreSQL (Seam A;
// #392 Q9, Q14; start decision 8201273026).
describe('Citation of a count by a Stock Adjustment (Seam A - F014-T6)', () => {
  let api: ApiHarness;
  let officer: Actor;
  let reader: Actor;
  let ream: string;
  let box: string;
  const today = bangkokDate(new Date());

  const { unitNamed, materialOf } = materialHelpers(() => ({ api, officer, reader }));
  const { adjust, adjusted, stockAdjustmentOf } = stockAdjustmentHelpers(() => ({ api, officer, adjustmentDate: today }));
  const { counted, voided, voidRound, itemOf, removeRounds } = stocktakeHelpers(() => ({ api, officer, reader }));
  const { countedRound } = countedRoundHelpers(() => ({ api, officer, reader, ream, box }));

  beforeAll(async () => {
    api = await startApiHarness();
    officer = await api.actor('officer_cite_count', 'SUPPLY_OFFICER');
    reader = await api.actor('readonly_cite_count', 'READ_ONLY');
    [ream, box] = [await unitNamed('รีม อ้างผลนับ'), await unitNamed('กล่อง อ้างผลนับ')];
  }, 120_000);

  beforeEach(removeRounds);

  afterAll(async () => {
    await api?.close();
  });

  const inReams = () => ({ unit_id: ream, name: 'รีม อ้างผลนับ' });
  const recordedCount = async (): Promise<number> => (await api.pool.query('SELECT count(*)::int AS n FROM stock_adjustments')).rows[0].n;

  // `lines` are refused for `problems` alone, each a line's index, what its message says, and its code with its figures, and
  // nothing is written.
  const expectRefused = async (lines: AdjustmentLine[], problems: [line: number, message: string, reason: object][], options: AdjustOptions = {}) => {
    const before = await recordedCount();
    const res = await adjust(lines, options);
    const named = problems.map(([line, message, reason]) => ({ field: `lines[${line}].count_revision_id`, message: `lines[${line}].count_revision_id ${message}`, ...reason }));
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toEqual({
      statusCode: 409,
      code: 'NOT_ADJUSTABLE',
      error: 'NOT_ADJUSTABLE',
      message: `The Stock Adjustment cannot be saved: ${named.map(({ message }) => message).join('; ')}`,
      problems: named,
    });
    expect(await recordedCount()).toBe(before);
  };

  it('refuses a count that is none', async () => {
    const { places } = await countedRound({ 'ก ไม่มีผล': '39', 'ข ไม่ใช่รหัส': '39' });
    const { material, item } = places['ก ไม่มีผล'];
    await expectRefused([[material, 'DECREASE', '1', ream, item]], [[0, 'is not a count', { code: 'UNKNOWN_COUNT' }]]);
    const noUuid = await adjust([[material, 'DECREASE', '1', ream], [places['ข ไม่ใช่รหัส'].material, 'DECREASE', '1', ream, 'x']]);
    expect(noUuid.statusCode, noUuid.body).toBe(400);
    expect(noUuid.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringContaining('lines[1].count_revision_id must be a valid UUID') });
  });

  it('refuses a count of another Stock Material, naming that one', async () => {
    const { places } = await countedRound({ 'ก ของเรา': '39', 'ข ของอื่น': '38' });
    const [own, other] = [places['ก ของเรา'], places['ข ของอื่น']];
    // As it is called now, not as it joined the Round.
    await api.pool.query('UPDATE stock_materials SET name = $2 WHERE id = $1', [other.material, 'ข ชื่อใหม่']);
    await expectRefused(
      [[own.material, 'DECREASE', '1', ream, other.count.id]],
      [[0, 'is a count of another Stock Material, ข ชื่อใหม่', { code: 'COUNT_OF_ANOTHER_STOCK_MATERIAL', stock_material: { id: other.material, name: 'ข ชื่อใหม่' } }]]
    );
  });

  it('refuses a voided count, with the count current again or none, also in a voided Round', async () => {
    const { round, places } = await countedRound({ 'ก ยกเลิก': '39' });
    const { material, item, count: first } = places['ก ยกเลิก'];
    const second = await counted(round, item, { quantity: '38', unit_id: ream, expected_count_id: first.id });
    await voided(round, item, second.id);
    await expectRefused([[material, 'DECREASE', '2', ream, second.id]], [[0, 'is a voided count', { code: 'COUNT_VOIDED', current_count: { count_difference: '-1', base_unit: inReams() } }]]);

    await voided(round, item, first.id);
    const none = [0, 'is a voided count', { code: 'COUNT_VOIDED', current_count: null }] as [number, string, object];
    await expectRefused([[material, 'DECREASE', '1', ream, first.id]], [none]);
    expect((await voidRound(round, { expected_version: 1, reason: 'เปิดผิด' })).statusCode).toBe(201);
    await expectRefused([[material, 'DECREASE', '1', ream, first.id]], [none]);
  });

  it('refuses a count that a Recount replaced, with the count current now', async () => {
    const { round, places } = await countedRound({ 'ก นับซ้ำ': '39' });
    const { material, item, count: first } = places['ก นับซ้ำ'];
    await counted(round, item, { quantity: '3.5', unit_id: box, expected_count_id: first.id });
    await expectRefused(
      [[material, 'DECREASE', '1', ream, first.id]],
      [[0, 'is a count that a Recount replaced', { code: 'COUNT_NOT_CURRENT', current_count: { count_difference: '2', base_unit: inReams() } }]]
    );
  });

  it('refuses a count that is ตรง', async () => {
    const { places } = await countedRound({ 'ก ตรง': '40' });
    const { material, count } = places['ก ตรง'];
    await expectRefused([[material, 'DECREASE', '1', ream, count.id]], [[0, 'is a count with no Count Difference', { code: 'COUNT_WITHOUT_DIFFERENCE' }]]);
  });

  it('refuses a count that a line in effect cites, naming its Stock Adjustment', async () => {
    const { places } = await countedRound({ 'ก อ้างแล้ว': '39' });
    const { material, count } = places['ก อ้างแล้ว'];
    const earlier = await adjusted([[material, 'DECREASE', '1', ream, count.id]]);
    await expectRefused(
      [[material, 'DECREASE', '1', ream, count.id]],
      [[0, `is a count that Stock Adjustment ${earlier.adjustment_number} cites already`, { code: 'COUNT_ALREADY_CITED', in_effect_stock_adjustment: earlier }]]
    );
  });

  it('names each line at its first problem, in the order another Stock Material, voided or replaced, ตรง or cited already, and before its quantity (R2)', async () => {
    const { round, places } = await countedRound({ 'ก ยกเลิกและตรง': '40', 'ข ซ้ำและตรง': '40', 'ค ซ้ำและอ้างแล้ว': '39', 'ง ถูกต้อง': '39', 'จ ของอื่นยกเลิก': '39', 'ฉ ตรงและผิดจำนวน': '40' });
    const [voidedMatch, replacedMatch, replacedCited, fine, ofAnother, noQuantity] = Object.values(places);
    await voided(round, voidedMatch.item, voidedMatch.count.id);
    await counted(round, replacedMatch.item, { quantity: '41', unit_id: ream, expected_count_id: replacedMatch.count.id });
    await adjusted([[replacedCited.material, 'DECREASE', '1', ream, replacedCited.count.id]]);
    await counted(round, replacedCited.item, { quantity: '37', unit_id: ream, expected_count_id: replacedCited.count.id });

    await expectRefused(
      [
        [voidedMatch.material, 'DECREASE', '1', ream, voidedMatch.count.id],
        [replacedMatch.material, 'DECREASE', '1', ream, replacedMatch.count.id],
        [replacedCited.material, 'DECREASE', '1', ream, replacedCited.count.id],
        [fine.material, 'DECREASE', '1', ream, fine.count.id],
        [ofAnother.material, 'DECREASE', '1', ream, voidedMatch.count.id],
        [noQuantity.material, 'DECREASE', '0', ream, noQuantity.count.id],
      ],
      [
        [0, 'is a voided count', { code: 'COUNT_VOIDED', current_count: null }],
        [1, 'is a count that a Recount replaced', { code: 'COUNT_NOT_CURRENT', current_count: { count_difference: '1', base_unit: inReams() } }],
        [2, 'is a count that a Recount replaced', { code: 'COUNT_NOT_CURRENT', current_count: { count_difference: '-2', base_unit: inReams() } }],
        [4, 'is a count of another Stock Material, ก ยกเลิกและตรง', { code: 'COUNT_OF_ANOTHER_STOCK_MATERIAL', stock_material: { id: voidedMatch.material, name: 'ก ยกเลิกและตรง' } }],
        [5, 'is a count with no Count Difference', { code: 'COUNT_WITHOUT_DIFFERENCE' }],
      ]
    );
  });

  it('keeps the rules of Feature 013 for a line that cites a count: a Stock Material once, today\'s Current Stock and the acknowledgement of a Negative Running Balance (R4)', async () => {
    const { round, places } = await countedRound({ 'ก กฎเดิม': '10' });
    const { material, item, count } = places['ก กฎเดิม'];
    const twice = await adjust([
      [material, 'DECREASE', '1', ream, count.id],
      [material, 'DECREASE', '1', ream],
    ]);
    expect(twice.statusCode, twice.body).toBe(409);
    expect(twice.json()).toMatchObject({ code: 'NOT_ADJUSTABLE', message: 'The Stock Adjustment cannot be saved: lines[1].stock_material_id names the Stock Material of lines[0] again' });

    await adjusted([[material, 'INCREASE', '20', ream]]);
    const beyond = await adjust([[material, 'DECREASE', '61', ream, count.id]]);
    expect(beyond.statusCode, beyond.body).toBe(409);
    expect(beyond.json()).toMatchObject({ code: 'INSUFFICIENT_STOCK', message: 'The write would leave Current Stock below nothing: ก กฎเดิม short by 1 รีม อ้างผลนับ' });

    // Dated before those 20 came in, the 50 leave that day at 10 below nothing.
    const lines: AdjustmentLine[] = [[material, 'DECREASE', '50', ream, count.id]];
    const early = { date: '2026-12-02', token: crypto.randomUUID() };
    const warned = await adjust(lines, early);
    expect(warned.statusCode, warned.body).toBe(409);
    expect(warned.json()).toMatchObject({
      code: 'NEGATIVE_RUNNING_BALANCE',
      message: 'The write would make the Running Balance go below nothing at an earlier date: ก กฎเดิม from 2026-12-02',
      negative_running_balances: [{ stock_material_id: material, first_date: '2026-12-02' }],
    });
    expect((await itemOf(round, item)).adjustment_state).toBe('AWAITING');
    await adjusted(lines, { ...early, extra: { acknowledge_negative_running_balance: true } });
    expect((await itemOf(round, item)).adjustment_state).toBe('ADJUSTED');
    expect((await materialOf(material)).current_stock).toBe('10');
  });

  it('answers a repeated save with the first Stock Adjustment, and refuses the token with another count cited, or none (R1)', async () => {
    const { round, places } = await countedRound({ 'ก ส่งซ้ำ': '39' });
    const { material, item, count } = places['ก ส่งซ้ำ'];
    const token = crypto.randomUUID();
    const first = await adjusted([[material, 'DECREASE', '1', ream, count.id]], { token });
    expect(await adjusted([[material, 'DECREASE', '1', ream, count.id.toUpperCase()]], { token })).toEqual(first);
    for (const cited of [item, undefined]) {
      const res = await adjust([[material, 'DECREASE', '1', ream, cited]], { token });
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json()).toMatchObject({ code: 'RETRY_TOKEN_PAYLOAD_MISMATCH', message: 'Retry token reused with different payload is rejected without writes' });
    }
    expect((await itemOf(round, item)).stock_adjustments).toHaveLength(1);
    expect((await stockAdjustmentOf(first.stock_adjustment_id)).lines).toHaveLength(1);
  });
});
