import { joinCatalogListEntry, joinUnitEntry } from './catalog-list-entries.ts';
import { stockFiguresOf } from './current-stock.ts';

// F010-T2 (#233): SQL another module joins to read a Stock Material by id, such as an Opening Balance line's name and
// status. A leaf of the Stock Material module (CODING_STANDARDS, "A feature's code gets its own files"): it imports
// other leaves alone.

/** Joins the Stock Material `alias` that the SQL expression `idExpression` names, for its name and whether it is active. */
export const joinStockMaterial = (alias: string, idExpression: string): string => `JOIN stock_materials ${alias} ON ${alias}.id = ${idExpression}`;

/**
 * F014-T1 (#393): every Stock Material `m` with its Base Unit `u`, its Brand `br` and Material Category `mc` under their
 * names now, and its stock figures `f`, as the Stock Material list and an opening Stocktake Round read them.
 */
export const STOCK_MATERIALS_WITH_STOCK = `stock_materials m
       JOIN stock_material_units b ON b.stock_material_id = m.id AND b.is_base
       ${joinUnitEntry('u', 'b.unit_id')}
       ${joinCatalogListEntry('brand', 'br', 'm.brand_id')}
       ${joinCatalogListEntry('material-category', 'mc', 'm.material_category_id')}
       CROSS JOIN LATERAL ${stockFiguresOf('m.id')} f`;

/** Of those, the ones not Inactive or still holding stock (F014-T1, #393; #392 Q3). */
export const ACTIVE_OR_IN_STOCK = '(m.is_active OR f.current_stock > 0)';
