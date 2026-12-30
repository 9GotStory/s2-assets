import type { Actor, ApiHarness } from './api-harness.ts';
import { materialHelpers } from './material-helpers.ts';
import { openingBalanceHelpers } from './opening-balance-helpers.ts';
import { stocktakeHelpers } from './stocktake-helpers.ts';

// A Stocktake Item of a counted Round: its Stock Material, its own id, and its count as recorded, null while Not Counted.
export interface CountedPlace {
  material: string;
  item: string;
  count: any;
}

/**
 * F014-T6 (#398): a Stocktake Round whose Items are counted, for the Stock Adjustments that cite their counts. `ream` is the
 * Base Unit of its Stock Materials and `box` an Alternate Unit of 12. `context` is read on every call.
 */
export function countedRoundHelpers(context: () => { api: ApiHarness; officer: Actor; reader: Actor; ream: string; box: string }) {
  const { created, materialCategoryNamed } = materialHelpers(context);
  const balances = openingBalanceHelpers(context);
  const { opened, itemsOf, counted } = stocktakeHelpers(context);

  // A Stock Material with 40 of its Base Unit, in the Material Category `category`.
  const inStock = async (category: string, name: string): Promise<string> => {
    const { ream, box } = context();
    const id = await created({
      name,
      material_category_id: category,
      base_unit: { unit_id: ream, whole_number_only: false },
      alternate_units: [{ unit_id: box, conversion_factor: '12', whole_number_only: false }],
    });
    await balances.confirmed([balances.line(id, ream, '40')]);
    return id;
  };

  // An open Round named "รอบ ปรับยอด" over Stock Materials of 40 named by the keys of `physical`, each counted at its quantity
  // in the Base Unit, or Not Counted at null.
  const countedRound = async (physical: Record<string, string | null>): Promise<{ round: string; places: Record<string, CountedPlace> }> => {
    const category = await materialCategoryNamed();
    const materials: Record<string, string> = {};
    for (const name of Object.keys(physical)) {
      materials[name] = await inStock(category, name);
    }
    const round = await opened([category], { name: 'รอบ ปรับยอด' });
    const places: Record<string, CountedPlace> = {};
    for (const item of (await itemsOf(round)).items) {
      const quantity = physical[item.name];
      const count = quantity === null ? null : await counted(round, item.id, { quantity, unit_id: context().ream });
      places[item.name] = { material: materials[item.name], item: item.id, count };
    }
    return { round, places };
  };

  return { inStock, countedRound };
}
