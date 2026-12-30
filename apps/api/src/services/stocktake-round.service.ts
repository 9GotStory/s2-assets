import pg from 'pg';
import { REMARK_MAX_LENGTH, bangkokDate, normalizeLine, normalizeText } from './assignment.service.ts';
import { isValidUuid } from './capability.service.ts';
import type { NamedListEntry } from './catalog-list-entries.ts';
import { catalogListEntryOf, lockedCatalogListEntry } from './catalog-list.service.ts';
import { asTheOnlyOpenRound, type OneOpenRound } from './one-open-round.ts';
import { commitOnce } from './retryable-write.ts';
import { NotFoundError, StaleBeforeConflictError } from './service-errors.ts';
import { uuidOf } from './stock-line-input.ts';
import { ACTIVE_OR_IN_STOCK, STOCK_MATERIALS_WITH_STOCK } from './stock-material-joins.ts';
import { lockedStockMaterialEntryIds, stockMaterialUnitsOf } from './stock-material-read.service.ts';
import { StocktakeRoundNotOpenError } from './stocktake-count.service.ts';
import { NO_MATERIAL_CATEGORY, openStocktakeRoundOf, stocktakeRoundFiguresOf, type OpenStocktakeRound, type StocktakeRoundState } from './stocktake-read.service.ts';
import { ValidationError } from './validation-error.ts';

export const STOCKTAKE_ROUND_NAME_MAX_LENGTH = 200;
export const STOCKTAKE_ROUND_NOTES_MAX_LENGTH = REMARK_MAX_LENGTH;
export const STOCKTAKE_ROUND_REASON_MAX_LENGTH = REMARK_MAX_LENGTH;

export interface OpenStocktakeRoundInput {
  name: string;
  // A four-digit Buddhist-era year, a label only (#392 Q2).
  fiscal_year: number;
  notes?: string | null;
  // Ids of Material Categories, and 'none' for ไม่มีหมวด; none of either is the whole catalog (#392 Q3).
  material_category_ids?: string[];
}

// F014-T4 (#396 R1): what an edit changes of the Round it read at `expected_version`; a field left out stays.
export interface EditStocktakeRoundInput {
  expected_version: number;
  name?: string;
  fiscal_year?: number;
  notes?: string | null;
}

export interface VoidStocktakeRoundInput {
  expected_version: number;
  reason: string;
}

export interface CloseStocktakeRoundInput {
  expected_version: number;
}

export interface ReopenStocktakeRoundInput {
  expected_version: number;
  reason: string;
}

export interface LateAdditionInput {
  stock_material_id: string;
  reason: string;
}

// What a Round write answers: the Round it wrote and the version a later write must expect.
export interface StocktakeRoundVersion {
  stocktake_round_id: string;
  version: number;
}

/** A Stocktake Round cannot be opened while another is open. Nothing is saved, and the answer names the open one (Q2). */
export class AnotherStocktakeRoundOpenError extends Error {
  statusCode = 409;
  code = 'ANOTHER_STOCKTAKE_ROUND_OPEN';
  open_round: OpenStocktakeRound;

  constructor(openRound: OpenStocktakeRound) {
    super(`Another Stocktake Round is open: ${openRound.name}`);
    this.name = 'AnotherStocktakeRoundOpenError';
    this.open_round = openRound;
  }
}

/** A Round whose scope holds no Stock Material is not opened, and nothing is saved (Q3). */
export class EmptyStocktakeScopeError extends Error {
  statusCode = 409;
  code = 'EMPTY_STOCKTAKE_SCOPE';

  constructor() {
    super('The Stocktake Round would hold no Stock Material');
    this.name = 'EmptyStocktakeScopeError';
  }
}

/** Only a Closed Round is reopened. Nothing is saved, and the answer gives the Round's state (#399 SQ2). */
export class StocktakeRoundNotClosedError extends Error {
  statusCode = 409;
  code = 'STOCKTAKE_ROUND_NOT_CLOSED';
  state: StocktakeRoundState;

  constructor(state: StocktakeRoundState) {
    super(`The Stocktake Round is not closed: ${state}`);
    this.name = 'StocktakeRoundNotClosedError';
    this.state = state;
  }
}

/** A Round that holds a count in effect is not voided. Nothing is saved, and the answer says how many Items are counted (#396 R2). */
export class StocktakeRoundHasCountsError extends Error {
  statusCode = 409;
  code = 'STOCKTAKE_ROUND_HAS_COUNTS';
  counted_count: number;

  constructor(countedCount: number) {
    super(`The Stocktake Round holds Items with a count in effect: ${countedCount}`);
    this.name = 'StocktakeRoundHasCountsError';
    this.counted_count = countedCount;
  }
}

/** A Late Addition of a Stock Material the Round already holds is refused, and the answer names its Item as it joined (#396 R4). */
export class StockMaterialAlreadyInRoundError extends Error {
  statusCode = 409;
  code = 'STOCK_MATERIAL_ALREADY_IN_ROUND';
  stocktake_item: { id: string; name: string };

  constructor(item: { id: string; name: string }) {
    super(`The Stocktake Round already holds the Stock Material: ${item.name}`);
    this.name = 'StockMaterialAlreadyInRoundError';
    this.stocktake_item = item;
  }
}

// What an opening and a Reopen both hold to: one Stocktake Round open at a time (#392 Q2, Q12).
const ONE_OPEN_ROUND: OneOpenRound<OpenStocktakeRound> = {
  index: 'stocktake_rounds_one_open',
  openRoundOf: openStocktakeRoundOf,
  refusal: (openRound) => new AnotherStocktakeRoundOpenError(openRound),
};

// The facts of a Round an edit may change, in the order its history lists them (F014-T4, #396 R1).
const EDITABLE_FIELDS = ['name', 'fiscal_year', 'notes'] as const;
interface EditableFacts {
  name: string;
  // A four-digit year, as the route's schema holds it.
  fiscal_year: number;
  notes: string | null;
}

// An opening as it is saved and as its retry token's fingerprint covers it.
interface OpeningFacts extends EditableFacts {
  // Each once and in order, so that a replay fingerprints alike and concurrent writes lock them in one order.
  material_category_ids: string[];
  none: boolean;
}

const normalizeName = (value: string): string => {
  const name = normalizeLine(value, 'name', STOCKTAKE_ROUND_NAME_MAX_LENGTH);
  if (name === null) {
    throw new ValidationError('name is required', { field: 'name', code: 'REQUIRED' });
  }
  return name;
};
const normalizeNotes = (value: string | null | undefined): string | null => normalizeText(value, 'notes', STOCKTAKE_ROUND_NOTES_MAX_LENGTH, '');

const normalizeReason = (value: string): string => {
  const reason = normalizeText(value, 'reason', STOCKTAKE_ROUND_REASON_MAX_LENGTH, '');
  if (reason === null) {
    throw new ValidationError('reason must not be blank', { field: 'reason', code: 'REQUIRED' });
  }
  return reason;
};

const normalizeOpening = (input: OpenStocktakeRoundInput): OpeningFacts => {
  const name = normalizeName(input.name);
  const chosen = new Set((input.material_category_ids ?? []).map((id) => id.trim().toLowerCase()));
  const none = chosen.delete(NO_MATERIAL_CATEGORY);
  if (![...chosen].every(isValidUuid)) {
    throw new ValidationError(`material_category_ids must hold valid UUIDs or '${NO_MATERIAL_CATEGORY}'`);
  }
  return {
    name,
    fiscal_year: input.fiscal_year,
    notes: normalizeNotes(input.notes),
    material_category_ids: [...chosen].sort(),
    none,
  };
};

// The facts an edit sets, as an opening keeps them; one left out is not in the result.
const normalizeEdit = ({ name, fiscal_year: fiscalYear, notes }: EditStocktakeRoundInput): Partial<EditableFacts> => ({
  ...(name !== undefined && { name: normalizeName(name) }),
  ...(fiscalYear !== undefined && { fiscal_year: fiscalYear }),
  ...(notes !== undefined && { notes: normalizeNotes(notes) }),
});

/**
 * Locks the Round `roundId` FOR UPDATE, so that a count, a Count Correction and a Late Addition, which lock it FOR SHARE,
 * wait for this write and it for them (#392 P4), and answers what an edit may change of it. A Round not in the `state` the
 * write is for refuses it whatever version it saw, and one that changed since then does too (#396 R3, #399 R5).
 */
async function lockRoundAt(client: pg.PoolClient, roundId: string, expectedVersion: number, state: 'OPEN' | 'CLOSED'): Promise<EditableFacts> {
  const round = (await client.query('SELECT state, version, name, fiscal_year, notes FROM stocktake_rounds WHERE id = $1 FOR UPDATE', [roundId])).rows[0];
  if (!round) {
    throw new NotFoundError('Stocktake Round not found');
  }
  if (round.state !== state) {
    throw state === 'OPEN' ? new StocktakeRoundNotOpenError(round.state) : new StocktakeRoundNotClosedError(round.state);
  }
  if (round.version !== expectedVersion) {
    throw new StaleBeforeConflictError('The Stocktake Round changed since it was read', { version: round.version }, { version: expectedVersion });
  }
  return round;
}

/**
 * The chosen Material Categories under their names now, Inactive ones included, as their Stock Materials are still
 * counted. Each is locked FOR SHARE, so that a rename waits for the opening or is seen by it, and the Round and its Items
 * keep one name (#393 SQ1, L1).
 */
async function chosenCategories(client: pg.PoolClient, ids: string[]): Promise<NamedListEntry[]> {
  const chosen: NamedListEntry[] = [];
  for (const id of ids) {
    const entry = await lockedCatalogListEntry(client, 'material-category', id);
    if (!entry) {
      throw new ValidationError(`material_category_ids names no Material Category of the list: ${id}`);
    }
    chosen.push(entry);
  }
  return chosen;
}

// How an Item joins its Round: when the Round opens, or as a Late Addition with its reason (MST-06).
type Joining = { joined_as: 'OPENING'; reason: null } | { joined_as: 'LATE_ADDITION'; reason: string };

/**
 * Takes the Stock Materials `m` for which the SQL `condition` holds, its values `params` from $5 on, into a Round, each
 * with its identity and Snapshot Quantity now, in one statement so that they show one moment (Q4). It locks no Stock
 * Material itself; the foreign key of an Item waits for a stock write that holds its Stock Material, so the Items go in by
 * id, the order those writes lock in (#393 L3). One the Round already holds is left out. Answers the ids of the Items that
 * joined.
 */
async function insertItems(client: pg.PoolClient, roundId: string, actorId: string, { joined_as: joinedAs, reason }: Joining, condition: string, params: unknown[]): Promise<string[]> {
  const res = await client.query(
    `INSERT INTO stocktake_items (stocktake_round_id, stock_material_id, joined_as, reason, recorded_by, name, brand_name, model, specification,
                                  material_category_id, material_category_name, base_unit_id, base_unit_name, is_active, snapshot_quantity, has_stock_movement)
     SELECT $1, m.id, $2, $3, $4, m.name, br.name, m.model, m.specification, mc.id, mc.name, u.id, u.name, m.is_active, coalesce(f.current_stock, 0), f.has_stock_movement
     FROM ${STOCK_MATERIALS_WITH_STOCK}
     WHERE ${condition}
     ORDER BY m.id
     ON CONFLICT ON CONSTRAINT stocktake_items_stock_material_once DO NOTHING
     RETURNING id`,
    [roundId, joinedAs, reason, actorId, ...params]
  );
  return res.rows.map((row: any) => row.id);
}

// The scope of an opening: each Stock Material of the chosen Material Categories, or of the whole catalog when none is
// chosen, that is not Inactive or still holds stock (Q3, MC-14).
const insertOpeningItems = (client: pg.PoolClient, roundId: string, actorId: string, { material_category_ids: ids, none }: OpeningFacts): Promise<string[]> =>
  insertItems(
    client,
    roundId,
    actorId,
    { joined_as: 'OPENING', reason: null },
    `${ACTIVE_OR_IN_STOCK} AND ($5 OR m.material_category_id = ANY($6::uuid[]) OR ($7 AND m.material_category_id IS NULL))`,
    [ids.length === 0 && !none, ids, none]
  );

/**
 * Locks what a Late Addition keeps of the Stock Material `stockMaterialId`, the Stock Material FOR SHARE and then the list
 * entries that name its Brand, Material Category and Units FOR SHARE, so that each write that changes one of them or adds
 * a Stock Movement waits for the Late Addition or is seen by it. Answers whether there is such a Stock Material.
 */
async function lockForLateAddition(client: pg.PoolClient, stockMaterialId: string): Promise<boolean> {
  const entries = await lockedStockMaterialEntryIds(client, stockMaterialId);
  if (entries === null) {
    return false;
  }
  if (entries.brand_id !== null) {
    await catalogListEntryOf(client, 'brand', entries.brand_id);
  }
  if (entries.material_category_id !== null) {
    await catalogListEntryOf(client, 'material-category', entries.material_category_id);
  }
  await stockMaterialUnitsOf(client, stockMaterialId, { locked: true });
  return true;
}

/** F014-T1 (#393): the writes of a Stocktake Round (รอบตรวจนับวัสดุ). It shares nothing with a Verification Round (P2). */
export class StocktakeRoundService {
  private readonly db: pg.Pool | any;
  private readonly clock: () => Date;

  constructor(options: { db: pg.Pool | any; clock?: () => Date }) {
    this.db = options.db;
    this.clock = options.clock ?? (() => new Date());
  }

  /** Opens a Round that starts today in Asia/Bangkok, with its Items and the first entry of its history (Q2, Q3). */
  async open(actorId: string, input: OpenStocktakeRoundInput, { retryToken }: { retryToken: string }): Promise<StocktakeRoundVersion> {
    const facts = normalizeOpening(input);
    return commitOnce(
      this.db,
      { actorId, operation: 'stocktake:open', retryToken, payload: { version: 1, ...facts }, explicitContinuation: false },
      async (client) => {
        const categories = await chosenCategories(client, facts.material_category_ids);
        const round = await asTheOnlyOpenRound(client, ONE_OPEN_ROUND, async () => {
          const res = await client.query(
            'INSERT INTO stocktake_rounds (name, fiscal_year, start_date, notes, opened_by) VALUES ($1, $2, $3, $4, $5) RETURNING id, version',
            [facts.name, facts.fiscal_year, bangkokDate(this.clock()), facts.notes, actorId]
          );
          return res.rows[0];
        });
        for (const category of facts.none ? [...categories, null] : categories) {
          await client.query('INSERT INTO stocktake_round_categories (stocktake_round_id, material_category_id, material_category_name) VALUES ($1, $2, $3)', [
            round.id,
            category?.id ?? null,
            category?.name ?? null,
          ]);
        }
        if ((await insertOpeningItems(client, round.id, actorId, facts)).length === 0) {
          throw new EmptyStocktakeScopeError();
        }
        await client.query(`INSERT INTO stocktake_round_events (stocktake_round_id, kind, recorded_by) VALUES ($1, 'OPENED', $2)`, [round.id, actorId]);
        return { stocktake_round_id: round.id, version: round.version };
      }
    );
  }

  /**
   * F014-T4 (#396 R1): changes the name, the label or the notes of an open Round, each changed one before and after in its
   * history (#392 Q2). An edit must change something; the start date and the Items are never edited.
   */
  async edit(actorId: string, roundId: string, input: EditStocktakeRoundInput, { retryToken }: { retryToken: string }): Promise<StocktakeRoundVersion> {
    const facts = normalizeEdit(input);
    const payload = { stocktake_round_id: roundId, expected_version: input.expected_version, ...facts };
    return commitOnce(this.db, { actorId, operation: 'stocktake:edit', retryToken, payload, explicitContinuation: false }, async (client) => {
      const before = await lockRoundAt(client, roundId, input.expected_version, 'OPEN');
      const after = { ...before, ...facts };
      const changes = EDITABLE_FIELDS.filter((field) => after[field] !== before[field]).map((field) => ({ field, before: before[field], after: after[field] }));
      if (changes.length === 0) {
        throw new ValidationError('This edit changes nothing', { field: null, code: 'CHANGES_NOTHING' });
      }
      const res = await client.query('UPDATE stocktake_rounds SET name = $2, fiscal_year = $3, notes = $4, version = version + 1 WHERE id = $1 RETURNING version', [
        roundId,
        after.name,
        after.fiscal_year,
        after.notes,
      ]);
      await client.query(`INSERT INTO stocktake_round_events (stocktake_round_id, kind, changes, recorded_by) VALUES ($1, 'EDITED', $2, $3)`, [roundId, JSON.stringify(changes), actorId]);
      return { stocktake_round_id: roundId, version: res.rows[0].version };
    });
  }

  /**
   * F014-T4 (#396 R2): voids an open Round opened by mistake, with a reason, while it holds no count in effect (#392 Q2). It
   * stays listed with its Items, and another Round may be opened. A count waits for its lock, so that the count either
   * lands first and refuses the void, or finds the Round voided.
   */
  async void(actorId: string, roundId: string, input: VoidStocktakeRoundInput, { retryToken }: { retryToken: string }): Promise<StocktakeRoundVersion> {
    const reason = normalizeReason(input.reason);
    const payload = { stocktake_round_id: roundId, expected_version: input.expected_version, reason };
    return commitOnce(this.db, { actorId, operation: 'stocktake:void-round', retryToken, payload, explicitContinuation: false }, async (client) => {
      await lockRoundAt(client, roundId, input.expected_version, 'OPEN');
      const { counted_count: countedCount } = await stocktakeRoundFiguresOf(client, roundId);
      if (countedCount > 0) {
        throw new StocktakeRoundHasCountsError(countedCount);
      }
      const res = await client.query(`UPDATE stocktake_rounds SET state = 'VOIDED', version = version + 1 WHERE id = $1 RETURNING version`, [roundId]);
      await client.query(`INSERT INTO stocktake_round_events (stocktake_round_id, kind, reason, recorded_by) VALUES ($1, 'VOIDED', $2, $3)`, [roundId, reason, actorId]);
      return { stocktake_round_id: roundId, version: res.rows[0].version };
    });
  }

  /**
   * F014-T7 (#399 R1, R2): closes an open Round, whatever is left of it (#392 Q8, MST-11), and keeps its figures of that
   * moment in its history. A count, a Count Correction and a Late Addition wait for its lock, so that each either lands first
   * and is in the figures, or finds the Round closed. An Item Not Counted stays so.
   */
  async close(actorId: string, roundId: string, input: CloseStocktakeRoundInput, { retryToken }: { retryToken: string }): Promise<StocktakeRoundVersion> {
    const payload = { stocktake_round_id: roundId, expected_version: input.expected_version };
    return commitOnce(this.db, { actorId, operation: 'stocktake:close', retryToken, payload, explicitContinuation: false }, async (client) => {
      await lockRoundAt(client, roundId, input.expected_version, 'OPEN');
      const figures = await stocktakeRoundFiguresOf(client, roundId);
      const res = await client.query(`UPDATE stocktake_rounds SET state = 'CLOSED', version = version + 1 WHERE id = $1 RETURNING version`, [roundId]);
      await client.query(
        `INSERT INTO stocktake_round_events (stocktake_round_id, kind, recorded_by, item_count, counted_count, not_counted_count, difference_count,
                                             awaiting_adjustment_count, movement_to_review_count)
         VALUES ($1, 'CLOSED', $2, $3, $4, $5, $6, $7, $8)`,
        [roundId, actorId, figures.item_count, figures.counted_count, figures.not_counted_count, figures.difference_count, figures.awaiting_adjustment_count, figures.movement_to_review_count]
      );
      return { stocktake_round_id: roundId, version: res.rows[0].version };
    });
  }

  /**
   * F014-T7 (#399 R3, R4): opens a Closed Round again, with a reason, its Items and counts as they were (#392 Q12, MST-13). It
   * is refused while another Round is open, naming it. Every closing stays in the Round's history.
   */
  async reopen(actorId: string, roundId: string, input: ReopenStocktakeRoundInput, { retryToken }: { retryToken: string }): Promise<StocktakeRoundVersion> {
    const reason = normalizeReason(input.reason);
    const payload = { stocktake_round_id: roundId, expected_version: input.expected_version, reason };
    return commitOnce(this.db, { actorId, operation: 'stocktake:reopen', retryToken, payload, explicitContinuation: false }, async (client) => {
      await lockRoundAt(client, roundId, input.expected_version, 'CLOSED');
      const res = await asTheOnlyOpenRound(client, ONE_OPEN_ROUND, () =>
        client.query(`UPDATE stocktake_rounds SET state = 'OPEN', version = version + 1 WHERE id = $1 RETURNING version`, [roundId])
      );
      await client.query(`INSERT INTO stocktake_round_events (stocktake_round_id, kind, reason, recorded_by) VALUES ($1, 'REOPENED', $2, $3)`, [roundId, reason, actorId]);
      return { stocktake_round_id: roundId, version: res.rows[0].version };
    });
  }

  /**
   * F014-T4 (#396 R4, R5): adds a Stock Material to an open Round as a Late Addition, with a reason (#392 Q3, MST-06), any one
   * the Round does not hold, Inactive or not, with its identity and Snapshot Quantity of now. It changes no fact of the
   * Round, so it locks it FOR SHARE as a count does, and names no version. Two at once of one Stock Material are decided by
   * its one Item in a Round: the later waits, and is refused with the Item the first added.
   */
  async addLate(actorId: string, roundId: string, input: LateAdditionInput, { retryToken }: { retryToken: string }): Promise<{ stocktake_item_id: string }> {
    const stockMaterialId = uuidOf(input.stock_material_id, 'stock_material_id');
    const reason = normalizeReason(input.reason);
    const payload = { stocktake_round_id: roundId, stock_material_id: stockMaterialId, reason };
    return commitOnce(this.db, { actorId, operation: 'stocktake:add-late', retryToken, payload, explicitContinuation: false }, async (client) => {
      const round = (await client.query('SELECT state FROM stocktake_rounds WHERE id = $1 FOR SHARE', [roundId])).rows[0];
      if (!round) {
        throw new NotFoundError('Stocktake Round not found');
      }
      if (round.state !== 'OPEN') {
        throw new StocktakeRoundNotOpenError(round.state);
      }
      if (!(await lockForLateAddition(client, stockMaterialId))) {
        throw new ValidationError('stock_material_id is not a Stock Material', { field: 'stock_material_id', code: 'UNKNOWN_STOCK_MATERIAL' });
      }
      const [itemId] = await insertItems(client, roundId, actorId, { joined_as: 'LATE_ADDITION', reason }, 'm.id = $5', [stockMaterialId]);
      if (itemId === undefined) {
        const held = await client.query('SELECT id, name FROM stocktake_items WHERE stocktake_round_id = $1 AND stock_material_id = $2', [roundId, stockMaterialId]);
        throw new StockMaterialAlreadyInRoundError(held.rows[0]);
      }
      return { stocktake_item_id: itemId };
    });
  }
}
