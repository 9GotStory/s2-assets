import pg from 'pg';
import { REMARK_MAX_LENGTH, normalizeText } from './assignment.service.ts';
import type { RefusalReason } from './refusal-reason.ts';
import { commitOnce } from './retryable-write.ts';
import { NotFoundError } from './service-errors.ts';
import { fingerprintQuantity, quantityIn, uuidOf } from './stock-line-input.ts';
import { lockStockMaterialsShared, stockMaterialUnitsOf } from './stock-material-read.service.ts';
import { currentCountsOf, enteredCountedAt, stockAtCount, type StocktakeCount } from './stocktake-count-read.ts';
import type { StocktakeRoundState } from './stocktake-read.service.ts';
import { ValidationError } from './validation-error.ts';

export const COUNT_NOTE_MAX_LENGTH = REMARK_MAX_LENGTH;

// A count as the write takes it (#392 Q5 to Q7): one quantity, a decimal string, in one Unit of the Stock Material.
export interface RecordCountInput {
  quantity: string;
  unit_id: string;
  // A date and time in Asia/Bangkok, to the minute; now when left out.
  counted_at?: string | null;
  note?: string | null;
}

/** A Stocktake Round that is not open takes no count. Nothing is saved, and the answer gives its state (#392 P6). */
export class StocktakeRoundNotOpenError extends Error {
  statusCode = 409;
  code = 'STOCKTAKE_ROUND_NOT_OPEN';
  state: StocktakeRoundState;

  constructor(state: StocktakeRoundState) {
    super(`The Stocktake Round is not open: ${state}`);
    this.name = 'StocktakeRoundNotOpenError';
    this.state = state;
  }
}

/** The Stocktake Item has a count the request did not see. Nothing is saved, and the answer gives that count (#392 P6). */
export class StocktakeCountChangedError extends Error {
  statusCode = 409;
  code = 'STOCKTAKE_COUNT_CHANGED';
  current_count: StocktakeCount;

  constructor(currentCount: StocktakeCount) {
    super('The Stocktake Item was counted since it was read');
    this.name = 'StocktakeCountChangedError';
    this.current_count = currentCount;
  }
}

/** F014-T2 (#394): the counts of a Stocktake Round's Items. A count moves no stock (MST-03). */
export class StocktakeCountService {
  private readonly db: pg.Pool | any;

  constructor(options: { db: pg.Pool | any }) {
    this.db = options.db;
  }

  /**
   * Records a count of the Item `itemId` of the Round `roundId` by `actorId` and answers it as kept. It locks the Round
   * FOR SHARE, the Item FOR UPDATE, then the Stock Material FOR SHARE (#392 P4), and reads every rule, now among them, in
   * statements after those locks: a write that adds a Stock Movement holds the Stock Material FOR UPDATE, so it is
   * finished before the count reads or starts after it. An Item that has a current count is refused with it.
   */
  async record(actorId: string, roundId: string, itemId: string, input: RecordCountInput, { retryToken }: { retryToken: string }): Promise<StocktakeCount> {
    const facts = {
      quantity: input.quantity,
      unit_id: uuidOf(input.unit_id, 'unit_id'),
      counted_at: enteredCountedAt(input.counted_at),
      note: normalizeText(input.note, 'note', COUNT_NOTE_MAX_LENGTH, ''),
    };
    const payload = { stocktake_round_id: roundId, stocktake_item_id: itemId, ...facts, quantity: fingerprintQuantity(facts.quantity) };
    return commitOnce(this.db, { actorId, operation: 'stocktake:count', retryToken, payload, explicitContinuation: false }, async (client) => {
      const round = (await client.query('SELECT state FROM stocktake_rounds WHERE id = $1 FOR SHARE', [roundId])).rows[0];
      const item = (await client.query('SELECT stock_material_id FROM stocktake_items WHERE id = $1 AND stocktake_round_id = $2 FOR UPDATE', [itemId, roundId])).rows[0];
      if (item === undefined) {
        throw new NotFoundError('Stocktake Item not found');
      }
      if (round.state !== 'OPEN') {
        throw new StocktakeRoundNotOpenError(round.state);
      }
      const current = (await currentCountsOf(client, [itemId])).get(itemId);
      if (current !== undefined) {
        throw new StocktakeCountChangedError(current);
      }
      await lockStockMaterialsShared(client, [item.stock_material_id]);
      const units = await stockMaterialUnitsOf(client, item.stock_material_id);
      const refuse = (field: string, message: string, reason: RefusalReason) => {
        throw new ValidationError(`${field} ${message}`, { field, ...reason });
      };
      // `refuse` throws, so what comes back is a quantity.
      const quantity = quantityIn(units, facts, refuse, { zeroAllowed: true })!;
      const stock = await stockAtCount(client, itemId, facts.counted_at);
      await client.query(
        `INSERT INTO stocktake_count_revisions (stocktake_item_id, revision_number, original_quantity, original_unit_id, base_unit_id, conversion_factor,
                                                base_quantity, counted_at, expected_quantity, last_recording_number, note, recorded_by, recorded_at)
         VALUES ($1, 1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          itemId,
          quantity.original_quantity,
          quantity.original_unit_id,
          quantity.conversion_snapshot.base_unit_id,
          quantity.conversion_snapshot.conversion_factor,
          quantity.base_quantity,
          stock.counted_at,
          stock.expected_quantity,
          stock.last_recording_number,
          facts.note,
          actorId,
          // Now as the count read it, so that no count is counted later than it was recorded (#394 R3).
          stock.now,
        ]
      );
      return (await currentCountsOf(client, [itemId])).get(itemId)!;
    });
  }
}
