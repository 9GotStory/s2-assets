import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { requireCapability } from '../middleware/authorization.ts';
import { invalidQueryBody, pageQueryFields, stocktakeItemSearchField } from './list-query.ts';
import { errorBody, parseWrite, validationErrorBody } from './write-request.ts';
import { isValidUuid, type CapabilityService } from '../services/capability.service.ts';
import { RetryTokenConflictError } from '../services/service-errors.ts';
import { NO_MATERIAL_CATEGORY, type StocktakeReadService } from '../services/stocktake-read.service.ts';
import { AnotherStocktakeRoundOpenError, EmptyStocktakeScopeError, type StocktakeRoundService } from '../services/stocktake-round.service.ts';
import { ValidationError } from '../services/validation-error.ts';

export interface StocktakeRoutesOptions {
  stocktakeRoundService: StocktakeRoundService;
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

const ItemListQuerySchema = z
  .object({
    ...pageQueryFields,
    search: stocktakeItemSearchField,
    material_category_id: z
      .string()
      .refine((id) => id === NO_MATERIAL_CATEGORY || isValidUuid(id), `must be a valid UUID or '${NO_MATERIAL_CATEGORY}'`)
      // PostgreSQL reads a UUID in either case but refuses spaces around it.
      .transform((id) => id.trim())
      .optional(),
  })
  .strict();

const INVALID_ROUND_ID = errorBody(400, 'INVALID_ID', 'Stocktake Round ID must be a valid UUID string');
const ROUND_NOT_FOUND = errorBody(404, 'NOT_FOUND', 'Stocktake Round not found');

// The answer to a refused opening, or null for an error that is not a refusal.
const refusalOf = (err: unknown) => {
  if (err instanceof AnotherStocktakeRoundOpenError) {
    return { ...errorBody(err.statusCode, err.code, err.message), open_round: err.open_round };
  }
  if (err instanceof EmptyStocktakeScopeError || err instanceof RetryTokenConflictError) {
    return errorBody(err.statusCode, err.code, err.message);
  }
  return err instanceof ValidationError ? validationErrorBody(err) : null;
};

/** F014-T1 (#393): the Stocktake Rounds (รอบตรวจนับวัสดุ), opened by the Supply Officer and read by every material:view holder (#392 Q15). */
export const stocktakeRoutes: FastifyPluginAsync<StocktakeRoutesOptions> = async (fastify, options) => {
  const { stocktakeRoundService, stocktakeReadService, capabilityService } = options;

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
   * The Stocktake Items of a Round by Material Category then name, a page at a time, by Material Category and by text in
   * the name, Brand or Model, each as it joined.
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
};
