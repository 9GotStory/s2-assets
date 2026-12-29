import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { requireCapability } from '../middleware/authorization.ts';
import { invalidQueryBody, pageQueryFields } from './list-query.ts';
import { errorBody, lineCapRefusal, parseWrite, validationErrorBody } from './write-request.ts';
import { isValidUuid, type CapabilityService } from '../services/capability.service.ts';
import { NegativeRunningBalanceError } from '../services/negative-running-balance.ts';
import { InsufficientStockError } from '../services/negative-stock.ts';
import { NotFoundError, RetryTokenConflictError, StaleBeforeConflictError } from '../services/service-errors.ts';
import type { StockAdjustmentReadService } from '../services/stock-adjustment-read.service.ts';
import { StockAdjustmentNotAdjustableError, StockAdjustmentVoidedError, type StockAdjustmentService } from '../services/stock-adjustment.service.ts';
import { ValidationError } from '../services/validation-error.ts';

export interface StockAdjustmentRoutesOptions {
  stockAdjustmentService: StockAdjustmentService;
  stockAdjustmentReadService: StockAdjustmentReadService;
  capabilityService: CapabilityService;
}

// R11: a page of the "ปรับยอดวัสดุ" list, which takes no filter.
const StockAdjustmentListQuerySchema = z.object(pageQueryFields).strict();

// P8: a Stock Adjustment holds at most 200 Adjustment Lines.
export const MAX_ADJUSTMENT_LINES = 200;

// R1, R2: a Stock Adjustment with วันที่ปรับยอด, its reason, evidence note and lines, each a Stock Material, เพิ่ม or ลด,
// a quantity as a decimal string (#175 P1) and its Unit. No version: it reads no record first. Only the request's shape
// answers 400; every rule on what it holds, a blank reason included, answers NOT_ADJUSTABLE (SQ1).
const RecordAdjustmentSchema = z
  .object({
    adjustment_date: z.string(),
    reason: z.string().nullable(),
    evidence_note: z.string().nullable().optional(),
    lines: z
      .array(
        z
          .object({
            stock_material_id: z.string(),
            direction: z.enum(['INCREASE', 'DECREASE']),
            quantity: z.string(),
            unit_id: z.string(),
            // F014-T6 (#398 R1): the count the line follows from, when it follows from one.
            count_revision_id: z.string().nullable().optional(),
          })
          .strict()
      )
      .max(MAX_ADJUSTMENT_LINES),
    // F013-T9 (#342 R3): saves it although it makes a date below nothing.
    acknowledge_negative_running_balance: z.boolean().optional(),
    retry_token: z.string().optional(),
  })
  .strict();

// R9: the void of a Stock Adjustment: the version it read, a reason and the Adjustment Lines it voids, none for the whole.
const VoidAdjustmentSchema = z
  .object({
    expected_version: z.number().int().positive(),
    reason: z.string(),
    line_ids: z.array(z.string()).max(MAX_ADJUSTMENT_LINES).optional(),
    // F013-T9 (#342 R3): saves it although it makes a date below nothing.
    acknowledge_negative_running_balance: z.boolean().optional(),
    retry_token: z.string().optional(),
  })
  .strict();

// The answer to a refused Stock Adjustment or void, or null for an error that is not a refusal.
const refusalOf = (err: unknown) => {
  // R6, R9: the Stock Materials a ลด, or the void of a เพิ่ม, would leave below nothing (#304 P6).
  if (err instanceof InsufficientStockError) {
    return { ...errorBody(err.statusCode, err.code, err.message), shortfalls: err.shortfalls };
  }
  // F013-T9 (#342 R2): the Stock Materials it would give a Negative Running Balance, each with the first date.
  if (err instanceof NegativeRunningBalanceError) {
    return { ...errorBody(err.statusCode, err.code, err.message), negative_running_balances: err.negative_running_balances };
  }
  // R9: refused with the current version and the one it expected.
  if (err instanceof StaleBeforeConflictError || err instanceof StockAdjustmentVoidedError) {
    return { ...errorBody(err.statusCode, err.code, err.message), current_values: err.current_values, expected_values: err.expected_values };
  }
  // Every problem at once, each naming its field or line, in the shape of NOT_RETURNABLE (SQ1).
  if (err instanceof StockAdjustmentNotAdjustableError) {
    return { ...errorBody(err.statusCode, err.code, err.message), problems: err.problems };
  }
  if (err instanceof RetryTokenConflictError || err instanceof NotFoundError || err instanceof ValidationError) {
    return errorBody(err.statusCode, err.code, err.message);
  }
  return null;
};

// #371 R2: the answer to a refused Stock Adjustment: a 400 the form can cause carries the one problem it names. A void's
// does not.
const formRefusalOf = (err: unknown) => (err instanceof ValidationError ? validationErrorBody(err) : refusalOf(err));

/**
 * F013-T8 (#340): the Supply Officer's Stock Adjustment (ปรับยอดวัสดุ) and its void, and the list and page every holder
 * of material:view reads (#332 Q17, Q19, P7).
 */
export const stockAdjustmentRoutes: FastifyPluginAsync<StockAdjustmentRoutesOptions> = async (fastify, options) => {
  const { stockAdjustmentService, stockAdjustmentReadService, capabilityService } = options;

  /**
   * POST /stock-adjustments
   * R1: records a Stock Adjustment and answers 201 with its id and Adjustment Number (#332 Q8, P7).
   * Protected: requires 'material:manage' capability (Supply Officer)
   */
  fastify.post('/stock-adjustments', { preHandler: [requireCapability('material:manage')] }, async (request, reply) => {
    const parsed = parseWrite(RecordAdjustmentSchema, request);
    if ('refusal' in parsed) {
      return reply.status(400).send(lineCapRefusal(parsed.refusal, request, 'lines', MAX_ADJUSTMENT_LINES));
    }
    const { retry_token: _retryToken, ...input } = parsed.data;
    try {
      return reply.status(201).send(await stockAdjustmentService.record(request.user!.id, input, { retryToken: parsed.retryToken }));
    } catch (err) {
      const refusal = formRefusalOf(err);
      if (!refusal) {
        throw err;
      }
      return reply.status(refusal.statusCode).send(refusal);
    }
  });

  /**
   * GET /stock-adjustments
   * R11: "ปรับยอดวัสดุ", every Stock Adjustment, newest first, a page at a time, with no filter, and `can_record`, whether
   * the reader may record one (material:manage); a failed lookup fails closed.
   * Protected: requires 'material:view' capability (Supply Officer, Administrator, Read-only User, Verification Staff)
   */
  fastify.get('/stock-adjustments', { preHandler: [requireCapability('material:view')] }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const parsed = StockAdjustmentListQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.status(400).send(invalidQueryBody(parsed.error));
    }
    const { limit = 25, offset = 0 } = parsed.data;
    const list = await stockAdjustmentReadService.list({ limit, offset });
    const canRecord = await capabilityService.hasCapability(request.user!.id, 'material:manage');
    return reply.status(200).send({ ...list, can_record: canRecord });
  });

  /**
   * GET /stock-adjustments/:id
   * R11: a Stock Adjustment's page: its Adjustment Number, date, reason, evidence note, who recorded it and when, each
   * Adjustment Line and its history, and `can_void`, whether the page offers "ยกเลิกรายการ": while it is not voided, to a
   * holder of material:manage; a failed lookup fails closed.
   * Protected: requires 'material:view' capability (Supply Officer, Administrator, Read-only User, Verification Staff)
   */
  fastify.get('/stock-adjustments/:id', { preHandler: [requireCapability('material:view')] }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { id } = request.params as { id: string };
    if (!isValidUuid(id)) {
      return reply.status(400).send(errorBody(400, 'INVALID_ID', 'Stock Adjustment ID must be a valid UUID string'));
    }
    const adjustment = await stockAdjustmentReadService.read(id.trim().toLowerCase());
    if (!adjustment) {
      return reply.status(404).send(errorBody(404, 'NOT_FOUND', 'Stock Adjustment not found'));
    }
    const canVoid = !adjustment.is_voided && (await capabilityService.hasCapability(request.user!.id, 'material:manage'));
    return reply.status(200).send({ ...adjustment, can_void: canVoid });
  });

  /**
   * POST /stock-adjustments/:id/void
   * R9: voids ("ยกเลิกรายการ") the Adjustment Lines it names, or the whole Stock Adjustment when it names none, with a
   * reason, at the version the request read, and answers 200 with the version it leaves (#332 Q8, P7).
   * Protected: requires 'material:manage' capability (Supply Officer)
   */
  fastify.post('/stock-adjustments/:id/void', { preHandler: [requireCapability('material:manage')] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!isValidUuid(id)) {
      return reply.status(400).send(errorBody(400, 'INVALID_ID', 'Stock Adjustment ID must be a valid UUID string'));
    }
    const parsed = parseWrite(VoidAdjustmentSchema, request);
    if ('refusal' in parsed) {
      return reply.status(400).send(parsed.refusal);
    }
    const { retry_token: _retryToken, ...input } = parsed.data;
    try {
      return reply.status(200).send(await stockAdjustmentService.void(request.user!.id, id.trim().toLowerCase(), input, { retryToken: parsed.retryToken }));
    } catch (err) {
      const refusal = refusalOf(err);
      if (!refusal) {
        throw err;
      }
      return reply.status(refusal.statusCode).send(refusal);
    }
  });
};
