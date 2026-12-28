import pg from 'pg';
import { REMARK_MAX_LENGTH, bangkokDate, normalizeLine, normalizeText } from './assignment.service.ts';
import { isValidUuid } from './capability.service.ts';
import type { NamedListEntry } from './catalog-list-entries.ts';
import { lockedCatalogListEntry } from './catalog-list.service.ts';
import { asTheOnlyOpenRound } from './one-open-round.ts';
import { commitOnce } from './retryable-write.ts';
import { ACTIVE_OR_IN_STOCK, STOCK_MATERIALS_WITH_STOCK } from './stock-material-joins.ts';
import { openStocktakeRoundOf, type OpenStocktakeRound } from './stocktake-read.service.ts';
import { ValidationError } from './validation-error.ts';

export const STOCKTAKE_ROUND_NAME_MAX_LENGTH = 200;
export const STOCKTAKE_ROUND_NOTES_MAX_LENGTH = REMARK_MAX_LENGTH;

// ไม่มีหมวด as one of the Material Categories a Round is opened with (#392 Q3).
const NO_MATERIAL_CATEGORY = 'none';

export interface OpenStocktakeRoundInput {
  name: string;
  // A four-digit Buddhist-era year, a label only (#392 Q2).
  fiscal_year: number;
  notes?: string | null;
  // Ids of Material Categories, and 'none' for ไม่มีหมวด; none of either is the whole catalog (#392 Q3).
  material_category_ids?: string[];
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

// An opening as it is saved and as its retry token's fingerprint covers it.
interface OpeningFacts {
  name: string;
  fiscal_year: number;
  notes: string | null;
  // Each once and in order, so that a replay fingerprints alike and concurrent writes lock them in one order.
  material_category_ids: string[];
  none: boolean;
}

const normalizeOpening = (input: OpenStocktakeRoundInput): OpeningFacts => {
  const name = normalizeLine(input.name, 'name', STOCKTAKE_ROUND_NAME_MAX_LENGTH);
  if (name === null) {
    throw new ValidationError('name is required', { field: 'name', code: 'REQUIRED' });
  }
  const chosen = new Set((input.material_category_ids ?? []).map((id) => id.trim().toLowerCase()));
  const none = chosen.delete(NO_MATERIAL_CATEGORY);
  if (![...chosen].every(isValidUuid)) {
    throw new ValidationError(`material_category_ids must hold valid UUIDs or '${NO_MATERIAL_CATEGORY}'`);
  }
  return {
    name,
    fiscal_year: input.fiscal_year,
    notes: normalizeText(input.notes, 'notes', STOCKTAKE_ROUND_NOTES_MAX_LENGTH, ''),
    material_category_ids: [...chosen].sort(),
    none,
  };
};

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

/**
 * Takes the Items of an opening Round: each Stock Material of its scope that is not Inactive, or still holds stock
 * (Q3, MC-14), with its identity and Snapshot Quantity now, in one statement so that they show one moment (Q4). It locks
 * no Stock Material; the foreign key of an Item waits for a stock write that holds its Stock Material, so the Items go in
 * by id, the order those writes lock in (#393 L3). Returns how many joined.
 */
async function insertItems(client: pg.PoolClient, roundId: string, actorId: string, { material_category_ids: ids, none }: OpeningFacts): Promise<number> {
  const wholeCatalog = ids.length === 0 && !none;
  const res = await client.query(
    `INSERT INTO stocktake_items (stocktake_round_id, stock_material_id, joined_as, recorded_by, name, brand_name, model, specification,
                                  material_category_id, material_category_name, base_unit_id, base_unit_name, is_active, snapshot_quantity, has_stock_movement)
     SELECT $1, m.id, 'OPENING', $2, m.name, br.name, m.model, m.specification, mc.id, mc.name, u.id, u.name, m.is_active, coalesce(f.current_stock, 0), f.has_stock_movement
     FROM ${STOCK_MATERIALS_WITH_STOCK}
     WHERE ${ACTIVE_OR_IN_STOCK}
       AND ($3 OR m.material_category_id = ANY($4::uuid[]) OR ($5 AND m.material_category_id IS NULL))
     ORDER BY m.id`,
    [roundId, actorId, wholeCatalog, ids, none]
  );
  return res.rowCount!;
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
        const round = await asTheOnlyOpenRound(
          client,
          { index: 'stocktake_rounds_one_open', openRoundOf: openStocktakeRoundOf, refusal: (openRound) => new AnotherStocktakeRoundOpenError(openRound) },
          async () => {
            const res = await client.query(
              'INSERT INTO stocktake_rounds (name, fiscal_year, start_date, notes, opened_by) VALUES ($1, $2, $3, $4, $5) RETURNING id, version',
              [facts.name, facts.fiscal_year, bangkokDate(this.clock()), facts.notes, actorId]
            );
            return res.rows[0];
          }
        );
        for (const category of facts.none ? [...categories, null] : categories) {
          await client.query('INSERT INTO stocktake_round_categories (stocktake_round_id, material_category_id, material_category_name) VALUES ($1, $2, $3)', [
            round.id,
            category?.id ?? null,
            category?.name ?? null,
          ]);
        }
        if ((await insertItems(client, round.id, actorId, facts)) === 0) {
          throw new EmptyStocktakeScopeError();
        }
        await client.query(`INSERT INTO stocktake_round_events (stocktake_round_id, kind, recorded_by) VALUES ($1, 'OPENED', $2)`, [round.id, actorId]);
        return { stocktake_round_id: round.id, version: round.version };
      }
    );
  }
}
