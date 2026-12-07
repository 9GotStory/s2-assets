import type pg from 'pg';
import { formatDecimal, parseDecimal } from './exact-decimal.ts';
import type { RecordedStockLine, StockLinePlan, CorrectedStockLine } from './stock-line-correction.ts';
import { currentStocksInListOrder, type StockMaterialUnit } from './stock-material-read.service.ts';

// F012-T7 (#311): the negative-stock rule (#231 P11, MRQ-25) of the four Feature 010 writes that take stock back:
// voiding a Material Receipt, a Receipt Correction, voiding an Opening Balance and an Opening Balance correction (start
// decision 7486850975 R1–R3, SQ2). Each works out, per Stock Material it touches, what its Stock Movements change, and
// is refused when today's Current Stock would end below nothing (Q4). The write calls it under the Stock Material lock
// it already holds, the one a Material Issue takes (Q22), so Current Stock is read in a statement after that lock.

// A Stock Movement's effect on stock: its Stock Material and its Base Quantity, a decimal string.
export interface StockEffect {
  stock_material_id: string;
  base_quantity: string;
}

// A Stock Material the write would leave below nothing: its Current Stock now, what the write takes away and how much
// that is beyond it, in its Base Unit (#304 P6).
export interface StockShortfall {
  stock_material_id: string;
  name: string;
  current_stock: string;
  taken: string;
  shortfall: string;
  base_unit: { unit_id: string; name: string };
}

// INSUFFICIENT_STOCK (#304 P6): every Stock Material short, by name; nothing is written.
export class InsufficientStockError extends Error {
  statusCode = 409;
  code = 'INSUFFICIENT_STOCK';
  shortfalls: StockShortfall[];

  constructor(shortfalls: StockShortfall[]) {
    super(`The write would leave Current Stock below nothing: ${shortfalls.map(({ name, shortfall, base_unit: base }) => `${name} short by ${shortfall} ${base.name}`).join('; ')}`);
    this.name = 'InsufficientStockError';
    this.shortfalls = shortfalls;
  }
}

// The lines of a correction's plan, as stock-line-correction.ts gives them for a Material Receipt and an Opening Balance,
// with the recorded lines it voids.
type PlannedLines = Pick<StockLinePlan<RecordedStockLine, CorrectedStockLine>, 'kept' | 'added'> & { voided: RecordedStockLine[] };

/**
 * What voiding the recorded lines `lines` does to stock: it reverses the Stock Movement in effect of each, read as
 * `movements`, on its Stock Material.
 */
export const voidEffectsOf = (lines: RecordedStockLine[], movements: Map<string, { base_quantity: string }>): StockEffect[] =>
  lines.map((line) => ({ stock_material_id: line.stock_material_id, base_quantity: movements.get(line.stock_movement_id!)!.base_quantity }));

/**
 * What the correction `plan` does to stock (R4): it reverses the Stock Movement in effect, read as `movements`, of each
 * line whose stock effect changes and of each line it voids, and records the new one of each such line, on the Stock
 * Material the line now names, and of each line it adds.
 */
export const stockEffectsOf = (plan: PlannedLines, movements: Map<string, { base_quantity: string }>): { reversed: StockEffect[]; recorded: StockEffect[] } => {
  const moved = plan.kept.filter(({ movement }) => movement !== null);
  return {
    reversed: voidEffectsOf([...moved.map(({ recorded }) => recorded), ...plan.voided], movements),
    recorded: [...moved, ...plan.added].map(({ line, movement }) => ({ stock_material_id: line.stock_material_id, base_quantity: movement!.base_quantity })),
  };
};

const scaledOf = (decimal: string): bigint => (parseDecimal(decimal) as { scaled: bigint }).scaled;

/**
 * Refuses a write that reverses the Stock Movements `reversed` and records `recorded` when, for any Stock Material, its
 * Current Stock now less what the write takes from it in all would be below nothing. Exactly nothing is accepted (R3).
 * `units` holds the Units of every Stock Material named, read under the lock, for its Base Unit. The caller holds the
 * Stock Materials locked FOR UPDATE.
 */
export async function refuseNegativeStock(
  client: pg.PoolClient,
  { reversed, recorded }: { reversed: StockEffect[]; recorded: StockEffect[] },
  units: Map<string, StockMaterialUnit[]>
): Promise<void> {
  const changes = new Map<string, bigint>();
  const change = ({ stock_material_id: id, base_quantity: baseQuantity }: StockEffect, sign: bigint) =>
    changes.set(id, (changes.get(id) ?? 0n) + sign * scaledOf(baseQuantity));
  reversed.forEach((effect) => change(effect, -1n));
  recorded.forEach((effect) => change(effect, 1n));
  // Only a Stock Material the write takes from is checked (R2): one it gives to, or leaves as it was, is never refused,
  // even below nothing already (review decision 7499896466 RD1).
  const taking = [...changes].filter(([, scaled]) => scaled < 0n).map(([id]) => id);
  const stocks = await currentStocksInListOrder(client, taking);
  const shortfalls = stocks.flatMap(({ id, name, current_stock: currentStock }): StockShortfall[] => {
    const taken = -changes.get(id)!;
    const shortfall = taken - scaledOf(currentStock);
    if (shortfall <= 0n) {
      return [];
    }
    const base = units.get(id)!.find(({ is_base: isBase }) => isBase)!;
    return [{ stock_material_id: id, name, current_stock: currentStock, taken: formatDecimal(taken), shortfall: formatDecimal(shortfall), base_unit: { unit_id: base.unit_id, name: base.name } }];
  });
  if (shortfalls.length > 0) {
    throw new InsufficientStockError(shortfalls);
  }
}
