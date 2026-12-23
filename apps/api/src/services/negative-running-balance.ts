import type pg from 'pg';
import type { PlannedLines } from './negative-stock.ts';
import { newNegativeRunningBalancesInListOrder } from './stock-material-read.service.ts';

// F013-T9 (#342): the Negative Running Balance warning (คงเหลือติดลบย้อนหลัง; #332 Q10, Q18, P6; ADR 0006) of the writes
// that take stock out or take back what added it (start decision 7975462297, SQ1, SQ2, R2–R4). Each works out what its
// Stock Movements will be and is refused, unless it carries the acknowledgement, when they would make a date below
// nothing that is not so now. The write calls it under the Stock Material lock it already holds, after its other rules
// and before it writes anything, so a refused write uses up no running number.

// A Stock Movement a write is about to record: its Stock Material, its Effective Date and its signed Base Quantity, a
// decimal string.
export interface PlannedStockMovement {
  stock_material_id: string;
  effective_date: string;
  base_quantity: string;
}

// What a write is about to do to stock: the ids of the Stock Movements it reverses, and those it records.
export interface PlannedStockChange {
  reversed: string[];
  recorded: PlannedStockMovement[];
}

/**
 * What voiding the recorded lines `lines` is about to do to stock: it reverses the Stock Movement in effect of each.
 */
export const voidChangeOf = (lines: { stock_movement_id: string | null }[]): PlannedStockChange => ({
  reversed: lines.map(({ stock_movement_id: movementId }) => movementId!),
  recorded: [],
});

/**
 * What the correction `plan` of a Material Receipt or an Opening Balance is about to do to stock, as `stockEffectsOf`
 * (negative-stock.ts) reads it: it reverses the Stock Movement of each line whose stock effect changes and of each line
 * it voids, and records the new one of each such line and of each line it adds, on `effectiveDate`, the record's date as
 * corrected.
 */
export const correctionChangeOf = (plan: PlannedLines, effectiveDate: string): PlannedStockChange => {
  const moved = plan.kept.filter(({ movement }) => movement !== null);
  return {
    reversed: voidChangeOf([...moved.map(({ recorded }) => recorded), ...plan.voided]).reversed,
    recorded: [...moved, ...plan.added].map(({ line, movement }) => ({ stock_material_id: line.stock_material_id, effective_date: effectiveDate, base_quantity: movement!.base_quantity })),
  };
};

// A Stock Material the write would give a Negative Running Balance, with the first date it would make below nothing.
export interface NewNegativeRunningBalance {
  stock_material_id: string;
  name: string;
  first_date: string;
}

// NEGATIVE_RUNNING_BALANCE (#332 P6): every such Stock Material, by name; nothing is written.
export class NegativeRunningBalanceError extends Error {
  statusCode = 409;
  code = 'NEGATIVE_RUNNING_BALANCE';
  negative_running_balances: NewNegativeRunningBalance[];

  constructor(balances: NewNegativeRunningBalance[]) {
    super(`The write would make the Running Balance go below nothing at an earlier date: ${balances.map(({ name, first_date: date }) => `${name} from ${date}`).join('; ')}`);
    this.name = 'NegativeRunningBalanceError';
    this.negative_running_balances = balances;
  }
}

/**
 * Refuses a write that reverses and records the Stock Movements of `change` when it would make a date below nothing, for
 * any of the Stock Materials `stockMaterialIds` it touches, that is not below nothing now, unless the request is
 * `acknowledged` (R3). The caller holds those Stock Materials locked FOR UPDATE.
 */
export async function refuseNewNegativeRunningBalance(
  client: pg.PoolClient,
  stockMaterialIds: string[],
  { reversed, recorded }: PlannedStockChange,
  acknowledged: boolean
): Promise<void> {
  if (acknowledged) {
    return;
  }
  const balances = await newNegativeRunningBalancesInListOrder(client, stockMaterialIds, reversed, recorded);
  if (balances.length > 0) {
    throw new NegativeRunningBalanceError(balances);
  }
}
