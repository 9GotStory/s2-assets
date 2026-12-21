// The Stock Materials as the issue form (#305 R11, #307 R9) and, from F013-T7 (#339 R12), the Issue Correction form offer
// them: one source of a row's facts, read in the caller's snapshot. A leaf of the Material Issue module.
import pg from 'pg';
import { parseDecimal } from './exact-decimal.ts';
import { openingBalancesInEffectOf, type InEffectOpeningBalance } from './opening-balance-read.service.ts';
import { stockFiguresOfStockMaterials, stockMaterialSummariesOf } from './stock-material-read.service.ts';

// An active Unit of a Stock Material as the issue form offers it for a line (#307 R9).
export interface IssueContextUnit {
  unit_id: string;
  name: string;
  conversion_factor: string;
  whole_number_only: boolean;
  is_base: boolean;
}

// A Stock Material as the issue form offers it (#305 R11): its name and status now, whether it is still a current
// Compatible Stock Material, the planned quantity (null when the Decision did not plan it, #307 R9), its stock, its
// Base Unit, how it counts the Request Unit, its active Units, and the Opening Balance in effect whose As-of Date the
// Issue Date must follow.
export interface IssueContextStockMaterial {
  stock_material_id: string;
  name: string;
  is_active: boolean;
  is_compatible: boolean;
  planned_quantity: string | null;
  // In the Base Unit, null while it has no Stock Movement (#270 Q20).
  current_stock: string | null;
  base_unit: { unit_id: string; name: string };
  request_unit: { conversion_factor: string | null; whole_number_only: boolean; is_active: boolean } | null;
  // The Base Unit first, then by name (#307 R9).
  units: IssueContextUnit[];
  in_effect_opening_balance: InEffectOpeningBalance | null;
}

// The rows of the Stock Materials read: `ids` lists them by name, `rowOf` gives one counted against a Request Unit and
// a list of current Compatible Stock Materials, and `holdsStock` tells one above nothing.
export interface IssueFormRows {
  ids: string[];
  rowOf: (requestUnitId: string, compatibleIds: string[], stockMaterialId: string, plannedQuantity: string | null) => IssueContextStockMaterial;
  holdsStock: (stockMaterialId: string) => boolean;
}

/**
 * Reads the Stock Materials `ids` for an issue form in `client`'s snapshot.
 */
export async function issueFormRowsOf(client: pg.PoolClient, ids: string[]): Promise<IssueFormRows> {
  // By name, as the Planned Allocations are read.
  const summaries = await stockMaterialSummariesOf(client, ids);
  const summaryOf = new Map(summaries.map((summary) => [summary.stock_material_id, summary]));
  const figures = await stockFiguresOfStockMaterials(client, ids);
  const openingBalances = await openingBalancesInEffectOf(client, ids);
  return {
    ids: summaries.map(({ stock_material_id: id }) => id),
    rowOf: (requestUnitId, compatibleIds, stockMaterialId, plannedQuantity) => {
      const { name, is_active, units } = summaryOf.get(stockMaterialId)!;
      const base = units.find(({ is_base }) => is_base)!;
      const unit = units.find(({ unit_id }) => unit_id === requestUnitId);
      return {
        stock_material_id: stockMaterialId,
        name,
        is_active,
        is_compatible: compatibleIds.includes(stockMaterialId),
        planned_quantity: plannedQuantity,
        current_stock: figures.get(stockMaterialId)!.current_stock,
        base_unit: { unit_id: base.unit_id, name: base.name },
        request_unit: unit ? { conversion_factor: unit.conversion_factor, whole_number_only: unit.whole_number_only, is_active: unit.is_active } : null,
        // An active Unit always has its Conversion Factor (0026).
        units: units
          .filter(({ is_active: active }) => active)
          .map(({ unit_id, name: unitName, conversion_factor, whole_number_only, is_base }) => ({ unit_id, name: unitName, conversion_factor: conversion_factor!, whole_number_only, is_base })),
        in_effect_opening_balance: openingBalances.get(stockMaterialId) ?? null,
      };
    },
    // Above nothing: a Stock Material with no Stock Movement, or at 0 (#304 Q20).
    holdsStock: (stockMaterialId) => {
      const currentStock = figures.get(stockMaterialId)!.current_stock;
      return currentStock !== null && (parseDecimal(currentStock) as { scaled: bigint }).scaled > 0n;
    },
  };
}
