import pg from 'pg';
import { REMARK_MAX_LENGTH, normalizeText } from './assignment.service.ts';
import type { RefusalReason } from './refusal-reason.ts';
import { commitOnce } from './retryable-write.ts';
import { NotFoundError } from './service-errors.ts';
import { fingerprintQuantity, quantityIn, uuidOf, uuidOrNull } from './stock-line-input.ts';
import { lockStockMaterialsShared, stockMaterialUnitsOf } from './stock-material-read.service.ts';
import { currentCountsOf, enteredCountedAt, stockAtCount, type StocktakeCount } from './stocktake-count-read.ts';
import type { StocktakeRoundState } from './stocktake-read.service.ts';
import { ValidationError } from './validation-error.ts';

export const COUNT_NOTE_MAX_LENGTH = REMARK_MAX_LENGTH;
export const COUNT_CORRECTION_REASON_MAX_LENGTH = REMARK_MAX_LENGTH;

// A count as the write takes it (#392 Q5 to Q7): one quantity, a decimal string, in one Unit of the Stock Material.
export interface RecordCountInput {
  quantity: string;
  unit_id: string;
  // A date and time in Asia/Bangkok, to the minute; now when left out.
  counted_at?: string | null;
  note?: string | null;
  // The current count the person saw, none when left out (F014-T3, #395 R1).
  expected_count_id?: string | null;
}

// A Count Correction as the write takes it (F014-T3, #395 R3).
export interface CorrectCountInput {
  // The current count the person saw, which it voids.
  count_revision_id: string;
  reason: string;
}

/** A Stocktake Round that is not open takes none of the writes made while one is open. Nothing is saved, and the answer gives its state (#392 P6). */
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

/**
 * The current count of the Stocktake Item is not the one the request saw. Nothing is saved, and the answer gives the
 * current one, or null when the Item is Not Counted by now (#392 P6; #395 R1, R4).
 */
export class StocktakeCountChangedError extends Error {
  statusCode = 409;
  code = 'STOCKTAKE_COUNT_CHANGED';
  current_count: StocktakeCount | null;

  constructor(currentCount: StocktakeCount | null) {
    super('The current count of the Stocktake Item changed since it was read');
    this.name = 'StocktakeCountChangedError';
    this.current_count = currentCount;
  }
}

const currentCountOf = async (client: pg.PoolClient, itemId: string): Promise<StocktakeCount | null> => (await currentCountsOf(client, [itemId])).get(itemId) ?? null;

/**
 * Locks what a count, a Recount and a Count Correction of the Item `itemId` of the Round `roundId` read, the Round FOR
 * SHARE, the Item FOR UPDATE, then its Stock Material FOR SHARE (#392 P4), and answers the Stock Material's id. A Round
 * that is not open refuses the write, and so does a current count other than `expectedCountId`, null for none (#395 R1,
 * R4).
 */
const lockItemAtCount = async (client: pg.PoolClient, roundId: string, itemId: string, expectedCountId: string | null): Promise<string> => {
  const round = (await client.query('SELECT state FROM stocktake_rounds WHERE id = $1 FOR SHARE', [roundId])).rows[0];
  const item = (await client.query('SELECT stock_material_id FROM stocktake_items WHERE id = $1 AND stocktake_round_id = $2 FOR UPDATE', [itemId, roundId])).rows[0];
  if (item === undefined) {
    throw new NotFoundError('Stocktake Item not found');
  }
  if (round.state !== 'OPEN') {
    throw new StocktakeRoundNotOpenError(round.state);
  }
  const current = await currentCountOf(client, itemId);
  if ((current?.id ?? null) !== expectedCountId) {
    throw new StocktakeCountChangedError(current);
  }
  await lockStockMaterialsShared(client, [item.stock_material_id]);
  return item.stock_material_id;
};

/**
 * F014-T2 (#394): the counts of a Stocktake Round's Items, and F014-T3 (#395) their Recounts and Count Corrections. None
 * of them moves stock (MST-03).
 */
export class StocktakeCountService {
  private readonly db: pg.Pool | any;

  constructor(options: { db: pg.Pool | any }) {
    this.db = options.db;
  }

  /**
   * Records a count of the Item `itemId` of the Round `roundId` by `actorId` and answers it as kept. It reads every rule,
   * now among them, in statements after the locks of `lockItemAtCount`: a write that adds a Stock Movement holds the Stock
   * Material FOR UPDATE, so it is finished before the count reads or starts after it. A Recount names the current count it
   * saw, and becomes the current one whatever its Counted At (F014-T3, #395 R1, R2).
   */
  async record(actorId: string, roundId: string, itemId: string, input: RecordCountInput, { retryToken }: { retryToken: string }): Promise<StocktakeCount> {
    const facts = {
      quantity: input.quantity,
      unit_id: uuidOf(input.unit_id, 'unit_id'),
      counted_at: enteredCountedAt(input.counted_at),
      note: normalizeText(input.note, 'note', COUNT_NOTE_MAX_LENGTH, ''),
      expected_count_id: uuidOrNull(input.expected_count_id, 'expected_count_id'),
    };
    const payload = { stocktake_round_id: roundId, stocktake_item_id: itemId, ...facts, quantity: fingerprintQuantity(facts.quantity) };
    return commitOnce(this.db, { actorId, operation: 'stocktake:count', retryToken, payload, explicitContinuation: false }, async (client) => {
      const stockMaterialId = await lockItemAtCount(client, roundId, itemId, facts.expected_count_id);
      const units = await stockMaterialUnitsOf(client, stockMaterialId);
      const refuse = (field: string, message: string, reason: RefusalReason) => {
        throw new ValidationError(`${field} ${message}`, { field, ...reason });
      };
      // `refuse` throws, so what comes back is a quantity.
      const quantity = quantityIn(units, facts, refuse, { zeroAllowed: true })!;
      const stock = await stockAtCount(client, itemId, facts.counted_at);
      await client.query(
        `INSERT INTO stocktake_count_revisions (stocktake_item_id, revision_number, original_quantity, original_unit_id, base_unit_id, conversion_factor,
                                                base_quantity, counted_at, expected_quantity, last_recording_number, note, recorded_by, recorded_at)
         VALUES ($1, (SELECT coalesce(max(revision_number), 0) + 1 FROM stocktake_count_revisions WHERE stocktake_item_id = $1), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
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
      return (await currentCountOf(client, itemId))!;
    });
  }

  /**
   * F014-T3 (#395 R3, R4): a Count Correction by `actorId`, which voids the current count of the Item `itemId` of the Round
   * `roundId` with a reason. The count stays, voided, and the latest one not voided is current again, or the Item is Not
   * Counted: the answer gives that count, or null. It takes the locks of a count (#392 P4), so that a Base Unit change of
   * the Stock Material waits for it. A Stock Adjustment that cites the count is left as it is (Q11).
   */
  async correct(actorId: string, roundId: string, itemId: string, input: CorrectCountInput, { retryToken }: { retryToken: string }): Promise<{ current_count: StocktakeCount | null }> {
    const countId = uuidOf(input.count_revision_id, 'count_revision_id');
    const reason = normalizeText(input.reason, 'reason', COUNT_CORRECTION_REASON_MAX_LENGTH, '');
    if (reason === null) {
      throw new ValidationError('reason must not be blank', { field: 'reason', code: 'REQUIRED' });
    }
    const payload = { stocktake_round_id: roundId, stocktake_item_id: itemId, count_revision_id: countId, reason };
    return commitOnce(this.db, { actorId, operation: 'stocktake:correct-count', retryToken, payload, explicitContinuation: false }, async (client) => {
      await lockItemAtCount(client, roundId, itemId, countId);
      await client.query('INSERT INTO stocktake_count_corrections (count_revision_id, reason, recorded_by) VALUES ($1, $2, $3)', [countId, reason, actorId]);
      await client.query('UPDATE stocktake_count_revisions SET is_voided = true WHERE id = $1', [countId]);
      return { current_count: await currentCountOf(client, itemId) };
    });
  }
}
