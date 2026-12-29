import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { openingBalanceHelpers } from './support/opening-balance-helpers.ts';
import { stocktakeHelpers } from './support/stocktake-helpers.ts';

// F014-T3 (#395): a Stock Material with a current count keeps its Base Unit, beside Feature 008's rule for one with a
// Stock Movement (stock-material-base-unit-freeze.test.ts), through the composed application with real PostgreSQL (Seam
// A; #392 Q25; start decision 8171586638, SQ2, R7, R8).
describe('The Base Unit of a counted Stock Material (Seam A - F014-T3)', () => {
  let api: ApiHarness;
  let officer: Actor;
  let reader: Actor;
  let ream: string;
  let box: string;

  const { created, unitNamed, materialCategoryNamed, materialOf, replaceUnits, unitsAsRead } = materialHelpers(() => ({ api, officer, reader }));
  const balances = openingBalanceHelpers(() => ({ api, officer, reader }));
  const { opened, counted, voided, itemOf, itemsOf, removeRounds } = stocktakeHelpers(() => ({ api, officer, reader }));

  // A Stock Material with no Stock Movement, counted in รีม with กล่อง of 12 รีม: its id and its Material Category's.
  const stocked = async () => {
    const category = await materialCategoryNamed();
    const material = await created({
      material_category_id: category,
      base_unit: { unit_id: ream, whole_number_only: false },
      alternate_units: [{ unit_id: box, conversion_factor: '12', whole_number_only: false }],
    });
    return { category, material };
  };

  // Opens a Round named `name` over the Material Category `category`: its id and that of its one Item.
  const roundOver = async (category: string, name: string) => {
    const round = await opened([category], { name });
    return { round, item: (await itemsOf(round)).items[0].id as string };
  };

  // The Units write that makes กล่อง the Base Unit: valid in every other rule.
  const changeBase = async (material: string) =>
    replaceUnits(material, {
      expected_version: (await materialOf(material)).version,
      base_unit: { unit_id: box, whole_number_only: false },
      alternate_units: [{ unit_id: ream, conversion_factor: '0.5', whole_number_only: false, is_active: true }],
    });

  const expectKeptByCount = async (material: string, rounds: { id: string; name: string }[]) => {
    const before = await materialOf(material);
    expect(before.stocktake_rounds_with_count).toEqual(rounds);
    const res = await changeBase(material);
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toEqual({
      statusCode: 409,
      code: 'BASE_UNIT_FROZEN',
      error: 'BASE_UNIT_FROZEN',
      message: `base_unit.unit_id must stay ${ream}: a Stock Material with a count in a Stocktake Round keeps its Base Unit`,
      stocktake_rounds_with_count: rounds,
    });
    expect(await materialOf(material)).toEqual(before);
  };

  beforeAll(async () => {
    api = await startApiHarness();
    officer = await api.actor('officer_count_base', 'SUPPLY_OFFICER');
    reader = await api.actor('readonly_count_base', 'READ_ONLY');
    [ream, box] = [await unitNamed('รีม ฐานนับ'), await unitNamed('กล่อง ฐานนับ')];
  }, 120_000);

  beforeEach(removeRounds);

  afterAll(async () => {
    await api?.close();
  });

  it('is kept while there is a current count, naming its Round, through a Recount and one of two voids, and changes once none is left', async () => {
    const { category, material } = await stocked();
    const { round, item } = await roundOver(category, 'รอบ ฐานนับ');
    const named = [{ id: round, name: 'รอบ ฐานนับ' }];
    const first = await counted(round, item, { quantity: '0', unit_id: ream });
    await expectKeptByCount(material, named);
    const second = await counted(round, item, { quantity: '1', unit_id: box, expected_count_id: first.id });
    await voided(round, item, second.id);
    await expectKeptByCount(material, named);

    await voided(round, item, first.id);
    expect((await materialOf(material)).stocktake_rounds_with_count).toEqual([]);
    const res = await changeBase(material);
    expect(res.statusCode, res.body).toBe(200);
    expect((await materialOf(material)).units.find((unit: any) => unit.is_base)).toMatchObject({ unit_id: box });
    // The next count is in the Base Unit it has now; the voided ones keep theirs.
    expect(await counted(round, item, { quantity: '2', unit_id: box })).toMatchObject({ base_quantity: '2', base_unit: { unit_id: box } });
    expect((await itemOf(round, item)).count_revisions.map((kept: any) => kept.base_unit.unit_id)).toEqual([box, ream, ream]);
  });

  it('is changed on a Stock Material Not Counted, beside one that is counted in the same Round', async () => {
    const { category, material } = await stocked();
    const counterpart = await created({ material_category_id: category, base_unit: { unit_id: ream, whole_number_only: false } });
    const round = await opened([category]);
    const item = (await itemsOf(round)).items.find((row: any) => row.stock_material_id === counterpart).id;
    await counted(round, item, { quantity: '1', unit_id: ream });

    expect((await changeBase(material)).statusCode).toBe(200);
  });

  it('is kept by a count of a closed Round too, and names every Round that has one, the last opened first', async () => {
    const { category, material } = await stocked();
    const earlier = await roundOver(category, 'รอบ ปีก่อน');
    await counted(earlier.round, earlier.item, { quantity: '1', unit_id: ream });
    // Until T7 (#399) closes a Round, SQL does.
    await api.pool.query(`UPDATE stocktake_rounds SET state = 'CLOSED' WHERE id = $1`, [earlier.round]);
    await expectKeptByCount(material, [{ id: earlier.round, name: 'รอบ ปีก่อน' }]);

    const later = await roundOver(category, 'รอบ ปีนี้');
    await expectKeptByCount(material, [{ id: earlier.round, name: 'รอบ ปีก่อน' }]);
    await counted(later.round, later.item, { quantity: '1', unit_id: ream });
    await expectKeptByCount(material, [
      { id: later.round, name: 'รอบ ปีนี้' },
      { id: earlier.round, name: 'รอบ ปีก่อน' },
    ]);
  });

  it('is refused for its Stock Movement, as before, when there is a count too', async () => {
    const { category, material } = await stocked();
    await balances.confirmed([balances.line(material, ream, '5')]);
    const { round, item } = await roundOver(category, 'รอบ มีรายการ');
    await counted(round, item, { quantity: '5', unit_id: ream });

    const res = await changeBase(material);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({
      statusCode: 409,
      code: 'BASE_UNIT_FROZEN',
      error: 'BASE_UNIT_FROZEN',
      message: `base_unit.unit_id must stay ${ream}: a Stock Material with a Stock Movement keeps its Base Unit`,
    });
  });

  it('leaves the Alternate Units of a counted Stock Material to change', async () => {
    const { category, material } = await stocked();
    const { round, item } = await roundOver(category, 'รอบ หน่วยอื่น');
    const kept = await counted(round, item, { quantity: '1', unit_id: box });
    const write = unitsAsRead(await materialOf(material));

    expect((await replaceUnits(material, { ...write, alternate_units: [{ ...write.alternate_units[0], conversion_factor: '10' }] })).statusCode).toBe(200);
    expect((await itemOf(round, item)).current_count).toEqual(kept);
  });
});
