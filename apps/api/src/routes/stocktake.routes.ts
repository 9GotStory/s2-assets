import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { requireCapability } from '../middleware/authorization.ts';
import { invalidQueryBody, pageQueryFields, stocktakeItemSearchField } from './list-query.ts';
import { errorBody, parseWrite, validationErrorBody } from './write-request.ts';
import { isValidUuid, type CapabilityService } from '../services/capability.service.ts';
import { NotFoundError, RetryTokenConflictError } from '../services/service-errors.ts';
import { StocktakeCountChangedError, StocktakeRoundNotOpenError, type StocktakeCountService } from '../services/stocktake-count.service.ts';
import { COUNT_RESULT_NAMES, NO_MATERIAL_CATEGORY, type StocktakeReadService } from '../services/stocktake-read.service.ts';
import { AnotherStocktakeRoundOpenError, EmptyStocktakeScopeError, type StocktakeRoundService } from '../services/stocktake-round.service.ts';
import { ValidationError } from '../services/validation-error.ts';

export interface StocktakeRoutesOptions {
  stocktakeRoundService: StocktakeRoundService;
  stocktakeCountService: StocktakeCountService;
  stocktakeReadService: StocktakeReadService;
  capabilityService: CapabilityService;
}

// How many Material Categories an opening may name.
const MAX_CHOSEN_CATEGORIES = 1000;

// #392 Q2, Q3: an opening names no start date, which is today, and its label is entered, never worked out from it.
const OpenRoundSchema = z
  .object({
    name: z.string(),
    fiscal_year: z.number().int().min(1000).max(9999),
    notes: z.string().nullable().optional(),
    // Ids of Material Categories, and 'none' for ไม่มีหมวด.
    material_category_ids: z.array(z.string()).max(MAX_CHOSEN_CATEGORIES).optional(),
    retry_token: z.string().optional(),
  })
  .strict();

const RoundListQuerySchema = z.object(pageQueryFields).strict();

const itemFilterFields = {
  search: stocktakeItemSearchField,
  material_category_id: z
    .string()
    .refine((id) => id === NO_MATERIAL_CATEGORY || isValidUuid(id), `must be a valid UUID or '${NO_MATERIAL_CATEGORY}'`)
    // PostgreSQL reads a UUID in either case but refuses spaces around it.
    .transform((id) => id.trim())
    .optional(),
};
const ItemListQuerySchema = z.object({ ...pageQueryFields, ...itemFilterFields, count_result: z.enum(COUNT_RESULT_NAMES).optional() }).strict();
const NextItemQuerySchema = z.object(itemFilterFields).strict();
const ExpectedQuantityQuerySchema = z.object({ counted_at: z.string().optional() }).strict();

const INVALID_ROUND_ID = errorBody(400, 'INVALID_ID', 'Stocktake Round ID must be a valid UUID string');
const ROUND_NOT_FOUND = errorBody(404, 'NOT_FOUND', 'Stocktake Round not found');

const CountSchema = z
  .object({
    quantity: z.string(),
    unit_id: z.string(),
    // To the minute, in Asia/Bangkok; now when left out (#392 Q5).
    counted_at: z.string().nullable().optional(),
    note: z.string().nullable().optional(),
    // F014-T3 (#395 R1): the current count the person saw, none when left out.
    expected_count_id: z.string().nullable().optional(),
    retry_token: z.string().optional(),
  })
  .strict();

const CountCorrectionSchema = z.object({ count_revision_id: z.string(), reason: z.string(), retry_token: z.string().optional() }).strict();

const INVALID_ITEM_ID = errorBody(400, 'INVALID_ID', 'Stocktake Round ID and Stocktake Item ID must be valid UUID strings');
const ITEM_NOT_FOUND = errorBody(404, 'NOT_FOUND', 'Stocktake Item not found');

// The Round and the Item a path names, or null when either is no UUID.
const itemNamedBy = (params: unknown): { roundId: string; itemId: string } | null => {
  const { id, itemId } = params as { id: string; itemId: string };
  return isValidUuid(id) && isValidUuid(itemId) ? { roundId: id.trim().toLowerCase(), itemId: itemId.trim().toLowerCase() } : null;
};

// The answer to a refused opening, count or Count Correction, or null for an error that is not a refusal.
const refusalOf = (err: unknown) => {
  if (err instanceof AnotherStocktakeRoundOpenError) {
    return { ...errorBody(err.statusCode, err.code, err.message), open_round: err.open_round };
  }
  if (err instanceof StocktakeRoundNotOpenError) {
    return { ...errorBody(err.statusCode, err.code, err.message), state: err.state };
  }
  if (err instanceof StocktakeCountChangedError) {
    return { ...errorBody(err.statusCode, err.code, err.message), current_count: err.current_count };
  }
  if (err instanceof NotFoundError) {
    return ITEM_NOT_FOUND;
  }
  if (err instanceof EmptyStocktakeScopeError || err instanceof RetryTokenConflictError) {
    return errorBody(err.statusCode, err.code, err.message);
  }
  return err instanceof ValidationError ? validationErrorBody(err) : null;
};

/**
 * F014-T1 (#393): the Stocktake Rounds (รอบตรวจนับวัสดุ), opened by the Supply Officer and read by every material:view
 * holder (#392 Q15). F014-T2 (#394): and the counts of their Items, by Verification Staff and the Supply Officer.
 * F014-T3 (#395): and the Count Corrections of those, by the Supply Officer and the Administrator.
 */
export const stocktakeRoutes: FastifyPluginAsync<StocktakeRoutesOptions> = async (fastify, options) => {
  const { stocktakeRoundService, stocktakeCountService, stocktakeReadService, capabilityService } = options;

  /**
   * POST /stocktake-rounds
   * Opens a Stocktake Round over the whole catalog or the chosen Material Categories and answers 201 with its id and
   * version, or 409 while another is open, naming it, or when it would hold no Stock Material (#392 Q2, Q3).
   * Protected: requires 'stocktake:manage' capability (Supply Officer)
   */
  fastify.post('/stocktake-rounds', { preHandler: [requireCapability('stocktake:manage')] }, async (request, reply) => {
    const parsed = parseWrite(OpenRoundSchema, request);
    if ('refusal' in parsed) {
      return reply.status(400).send(parsed.refusal);
    }
    const { retry_token: _retryToken, ...input } = parsed.data;
    try {
      return reply.status(201).send(await stocktakeRoundService.open(request.user!.id, input, { retryToken: parsed.retryToken }));
    } catch (err) {
      const refusal = refusalOf(err);
      if (!refusal) {
        throw err;
      }
      return reply.status(refusal.statusCode).send(refusal);
    }
  });

  /**
   * GET /stocktake-rounds
   * Every Stocktake Round, newest first, a page at a time; today's Fiscal Year, which the form that opens one starts from;
   * and `can_open`, whether the reader may open one (stocktake:manage); a failed lookup fails closed.
   * Protected: requires 'material:view' capability (Supply Officer, Administrator, Read-only User, Verification Staff)
   */
  fastify.get('/stocktake-rounds', { preHandler: [requireCapability('material:view')] }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const parsed = RoundListQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.status(400).send(invalidQueryBody(parsed.error));
    }
    const { limit = 25, offset = 0 } = parsed.data;
    const list = await stocktakeReadService.list({ limit, offset });
    const canOpen = await capabilityService.hasCapability(request.user!.id, 'stocktake:manage');
    return reply.status(200).send({ ...list, can_open: canOpen });
  });

  /**
   * GET /stocktake-rounds/:id
   * A Stocktake Round's page: its facts, the Material Categories it was opened with, how many Items it holds and its history.
   * Protected: requires 'material:view' capability (Supply Officer, Administrator, Read-only User, Verification Staff)
   */
  fastify.get('/stocktake-rounds/:id', { preHandler: [requireCapability('material:view')] }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { id } = request.params as { id: string };
    if (!isValidUuid(id)) {
      return reply.status(400).send(INVALID_ROUND_ID);
    }
    const round = await stocktakeReadService.read(id.trim().toLowerCase());
    return round ? reply.status(200).send(round) : reply.status(404).send(ROUND_NOT_FOUND);
  });

  /**
   * GET /stocktake-rounds/:id/items
   * The Stocktake Items of a Round by Material Category then name, a page at a time, by Material Category, by text in the
   * name, Brand or Model, and by the result of their count, each as it joined with its current count.
   * Protected: requires 'material:view' capability (Supply Officer, Administrator, Read-only User, Verification Staff)
   */
  fastify.get('/stocktake-rounds/:id/items', { preHandler: [requireCapability('material:view')] }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { id } = request.params as { id: string };
    if (!isValidUuid(id)) {
      return reply.status(400).send(INVALID_ROUND_ID);
    }
    const parsed = ItemListQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.status(400).send(invalidQueryBody(parsed.error));
    }
    const { limit = 25, offset = 0, ...filters } = parsed.data;
    const page = await stocktakeReadService.items(id.trim().toLowerCase(), { ...filters, limit, offset });
    return page ? reply.status(200).send(page) : reply.status(404).send(ROUND_NOT_FOUND);
  });

  /**
   * GET /stocktake-rounds/:id/items/:itemId
   * F014-T2 (#394): a Stocktake Item's page: how it joined, its current count, the Units it may be counted in, and
   * `can_record`, whether the reader may count (stocktake:record); F014-T3 (#395): every count of it, and `can_correct`,
   * whether the reader may void one (stocktake:correct). A failed lookup fails closed.
   * Protected: requires 'material:view' capability (Supply Officer, Administrator, Read-only User, Verification Staff)
   */
  fastify.get('/stocktake-rounds/:id/items/:itemId', { preHandler: [requireCapability('material:view')] }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const named = itemNamedBy(request.params);
    if (named === null) {
      return reply.status(400).send(INVALID_ITEM_ID);
    }
    const item = await stocktakeReadService.item(named.roundId, named.itemId);
    if (!item) {
      return reply.status(404).send(ITEM_NOT_FOUND);
    }
    const canRecord = await capabilityService.hasCapability(request.user!.id, 'stocktake:record');
    const canCorrect = await capabilityService.hasCapability(request.user!.id, 'stocktake:correct');
    return reply.status(200).send({ ...item, can_record: canRecord, can_correct: canCorrect });
  });

  /**
   * GET /stocktake-rounds/:id/items/:itemId/expected-quantity
   * F014-T2 (#394): the Expected Quantity of an Item at `counted_at`, now when left out, as a count made then would keep
   * it; 400 with the bound for a Counted At a count would be refused for.
   * Protected: requires 'material:view' capability (Supply Officer, Administrator, Read-only User, Verification Staff)
   */
  fastify.get('/stocktake-rounds/:id/items/:itemId/expected-quantity', { preHandler: [requireCapability('material:view')] }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const named = itemNamedBy(request.params);
    if (named === null) {
      return reply.status(400).send(INVALID_ITEM_ID);
    }
    const parsed = ExpectedQuantityQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.status(400).send(invalidQueryBody(parsed.error));
    }
    try {
      const expected = await stocktakeReadService.expectedQuantity(named.roundId, named.itemId, parsed.data.counted_at);
      return expected ? reply.status(200).send(expected) : reply.status(404).send(ITEM_NOT_FOUND);
    } catch (err) {
      if (!(err instanceof ValidationError)) {
        throw err;
      }
      return reply.status(400).send(validationErrorBody(err));
    }
  });

  /**
   * GET /stocktake-rounds/:id/items/:itemId/next-not-counted
   * F014-T2 (#394 SQ1): the next Item Not Counted after this one in the list's order, by Material Category and by text,
   * from the first again past the last one, or none when none is left.
   * Protected: requires 'material:view' capability (Supply Officer, Administrator, Read-only User, Verification Staff)
   */
  fastify.get('/stocktake-rounds/:id/items/:itemId/next-not-counted', { preHandler: [requireCapability('material:view')] }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const named = itemNamedBy(request.params);
    if (named === null) {
      return reply.status(400).send(INVALID_ITEM_ID);
    }
    const parsed = NextItemQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.status(400).send(invalidQueryBody(parsed.error));
    }
    const next = await stocktakeReadService.nextNotCounted(named.roundId, named.itemId, parsed.data);
    return next ? reply.status(200).send(next) : reply.status(404).send(ITEM_NOT_FOUND);
  });

  /**
   * POST /stocktake-rounds/:id/items/:itemId/counts
   * F014-T2 (#394): records a count of an Item of an open Round and answers 201 with the count as kept, its Expected
   * Quantity and Count Difference among it; 409 when the Round is not open, or the current count is not the one the
   * request saw, with it. F014-T3 (#395): a Recount is a count that names the current one.
   * Protected: requires 'stocktake:record' capability (Verification Staff, Supply Officer)
   */
  fastify.post('/stocktake-rounds/:id/items/:itemId/counts', { preHandler: [requireCapability('stocktake:record')] }, async (request, reply) => {
    const named = itemNamedBy(request.params);
    if (named === null) {
      return reply.status(400).send(INVALID_ITEM_ID);
    }
    const parsed = parseWrite(CountSchema, request);
    if ('refusal' in parsed) {
      return reply.status(400).send(parsed.refusal);
    }
    const { retry_token: _retryToken, ...input } = parsed.data;
    try {
      return reply.status(201).send(await stocktakeCountService.record(request.user!.id, named.roundId, named.itemId, input, { retryToken: parsed.retryToken }));
    } catch (err) {
      const refusal = refusalOf(err);
      if (!refusal) {
        throw err;
      }
      return reply.status(refusal.statusCode).send(refusal);
    }
  });

  /**
   * POST /stocktake-rounds/:id/items/:itemId/count-corrections
   * F014-T3 (#395): a Count Correction voids the current count of an Item of an open Round, with a reason, and answers 201
   * with the count current after it, or null; 409 when the Round is not open, or that count is not the current one, with
   * the current one.
   * Protected: requires 'stocktake:correct' capability (Supply Officer, Administrator)
   */
  fastify.post('/stocktake-rounds/:id/items/:itemId/count-corrections', { preHandler: [requireCapability('stocktake:correct')] }, async (request, reply) => {
    const named = itemNamedBy(request.params);
    if (named === null) {
      return reply.status(400).send(INVALID_ITEM_ID);
    }
    const parsed = parseWrite(CountCorrectionSchema, request);
    if ('refusal' in parsed) {
      return reply.status(400).send(parsed.refusal);
    }
    const { retry_token: _retryToken, ...input } = parsed.data;
    try {
      return reply.status(201).send(await stocktakeCountService.correct(request.user!.id, named.roundId, named.itemId, input, { retryToken: parsed.retryToken }));
    } catch (err) {
      const refusal = refusalOf(err);
      if (!refusal) {
        throw err;
      }
      return reply.status(refusal.statusCode).send(refusal);
    }
  });
};
