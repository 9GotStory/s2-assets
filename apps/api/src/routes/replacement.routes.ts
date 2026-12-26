import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { requireCapability } from '../middleware/authorization.ts';
import { errorBody, parseWrite, validationErrorBody } from './write-request.ts';
import { isValidUuid, type CapabilityService } from '../services/capability.service.ts';
import { NegativeRunningBalanceError } from '../services/negative-running-balance.ts';
import { InsufficientStockError } from '../services/negative-stock.ts';
import type { ReplacementReadService } from '../services/replacement-read.service.ts';
import { ReplacementNotReplaceableError, ReplacementVoidedError, type ReplacementService } from '../services/replacement.service.ts';
import { NotFoundError, RetryTokenConflictError, StaleBeforeConflictError } from '../services/service-errors.ts';
import { ValidationError } from '../services/validation-error.ts';

export interface ReplacementRoutesOptions {
  replacementService: ReplacementService;
  replacementReadService: ReplacementReadService;
  capabilityService: CapabilityService;
}

// P8: a Replacement holds at most 200 Replacement Lines.
const MAX_REPLACEMENT_LINES = 200;

// R1: a Replacement at the version of the Material Request the form read (SQ1), with its Replacement Date, ผู้รับวัสดุ,
// reason, note and lines, each an Unusable Return Line, a Stock Material, a quantity as a decimal string (#175 P1) and
// the Unit it was handed out in. Only the request's shape answers 400; every rule on what it holds, a blank reason
// included, answers NOT_REPLACEABLE (SQ2).
const RecordReplacementSchema = z
  .object({
    expected_version: z.number().int().positive(),
    replacement_date: z.string(),
    recipient_name: z.string().nullable().optional(),
    reason: z.string().nullable(),
    note: z.string().nullable().optional(),
    lines: z
      .array(z.object({ material_return_line_id: z.string(), stock_material_id: z.string(), quantity: z.string(), unit_id: z.string() }).strict())
      .max(MAX_REPLACEMENT_LINES),
    // F013-T9 (#342 R3): saves it although it makes a date below nothing.
    acknowledge_negative_running_balance: z.boolean().optional(),
    retry_token: z.string().optional(),
  })
  .strict();

// R8: the void of a Replacement: the version it read, a reason and the Replacement Lines it voids, none for the whole.
const VoidReplacementSchema = z
  .object({
    expected_version: z.number().int().positive(),
    reason: z.string(),
    line_ids: z.array(z.string()).max(MAX_REPLACEMENT_LINES).optional(),
    // F013-T9 (#342 R3): taken as on every write that takes stock out or takes back what added it.
    acknowledge_negative_running_balance: z.boolean().optional(),
    retry_token: z.string().optional(),
  })
  .strict();

// The answer to a refused Replacement or void, or null for an error that is not a refusal.
const refusalOf = (err: unknown) => {
  // F013-T9 (#342 R2): the Stock Materials a Replacement would give a Negative Running Balance, each with the first date.
  if (err instanceof NegativeRunningBalanceError) {
    return { ...errorBody(err.statusCode, err.code, err.message), negative_running_balances: err.negative_running_balances };
  }
  // R4: the Stock Materials a Replacement would leave below nothing (#304 P6).
  if (err instanceof InsufficientStockError) {
    return { ...errorBody(err.statusCode, err.code, err.message), shortfalls: err.shortfalls };
  }
  // Refused with the current version and the one it expected (SQ1, R8).
  if (err instanceof StaleBeforeConflictError || err instanceof ReplacementVoidedError) {
    return { ...errorBody(err.statusCode, err.code, err.message), current_values: err.current_values, expected_values: err.expected_values };
  }
  // Every problem at once, each naming its line and field, in the shape of NOT_RETURNABLE (SQ2).
  if (err instanceof ReplacementNotReplaceableError) {
    return { ...errorBody(err.statusCode, err.code, err.message), problems: err.problems };
  }
  if (err instanceof RetryTokenConflictError || err instanceof NotFoundError || err instanceof ValidationError) {
    return errorBody(err.statusCode, err.code, err.message);
  }
  return null;
};

/**
 * F013-T5 (#337): the Supply Officer's Replacement (จ่ายทดแทน) from a Material Return, its form, its page and its void
 * (#332 Q16, Q17, Q19, P7).
 */
export const replacementRoutes: FastifyPluginAsync<ReplacementRoutesOptions> = async (fastify, options) => {
  const { replacementService, replacementReadService, capabilityService } = options;

  /**
   * POST /material-returns/:id/replacements
   * Records a Replacement from a Material Return, at the version of its Material Request the form read, and answers 201
   * with its id and Replacement Number (R1).
   * Protected: requires 'material-issue:record' capability (Supply Officer)
   */
  fastify.post('/material-returns/:id/replacements', { preHandler: [requireCapability('material-issue:record')] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!isValidUuid(id)) {
      return reply.status(400).send(errorBody(400, 'INVALID_ID', 'Material Return ID must be a valid UUID string'));
    }
    const parsed = parseWrite(RecordReplacementSchema, request);
    if ('refusal' in parsed) {
      return reply.status(400).send(parsed.refusal);
    }
    const { retry_token: _retryToken, ...input } = parsed.data;
    try {
      return reply.status(201).send(await replacementService.record(request.user!.id, id.trim().toLowerCase(), input, { retryToken: parsed.retryToken }));
    } catch (err) {
      // #370: with the one problem it names, where the Replacement form can cause it.
      const refusal = err instanceof ValidationError ? validationErrorBody(err) : refusalOf(err);
      if (!refusal) {
        throw err;
      }
      return reply.status(refusal.statusCode).send(refusal);
    }
  });

  /**
   * GET /material-returns/:id/replacement-context
   * What the Replacement form reads: the Material Request's version, today, and each Unusable Return Line in effect with
   * its Replaceable and the Stock Materials it may be replaced in, with their Current Stock and active Units, in one
   * snapshot (R7).
   * Protected: requires 'material-issue:record' capability (Supply Officer)
   */
  fastify.get('/material-returns/:id/replacement-context', { preHandler: [requireCapability('material-issue:record')] }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { id } = request.params as { id: string };
    if (!isValidUuid(id)) {
      return reply.status(400).send(errorBody(400, 'INVALID_ID', 'Material Return ID must be a valid UUID string'));
    }
    try {
      return reply.status(200).send(await replacementService.context(id.trim().toLowerCase()));
    } catch (err) {
      if (err instanceof NotFoundError) {
        return reply.status(404).send(errorBody(404, err.code, err.message));
      }
      throw err;
    }
  });

  /**
   * GET /replacements/:id
   * A Replacement's page: its number, date, Material Return, Material Request, Requester, ผู้รับวัสดุ, reason, note, who
   * recorded it and when, each line and its history, with `can_void` (R10).
   * Protected: requires 'material-request:view' capability (Supply Officer, Administrator)
   */
  fastify.get('/replacements/:id', { preHandler: [requireCapability('material-request:view')] }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { id } = request.params as { id: string };
    if (!isValidUuid(id)) {
      return reply.status(400).send(errorBody(400, 'INVALID_ID', 'Replacement ID must be a valid UUID string'));
    }
    const replacement = await replacementReadService.read(id.trim().toLowerCase());
    if (!replacement) {
      return reply.status(404).send(errorBody(404, 'NOT_FOUND', 'Replacement not found'));
    }
    // Whether the page offers "ยกเลิกรายการ": while it is not voided, to a holder of material-issue:record; a failed
    // lookup fails closed.
    const canVoid = !replacement.is_voided && (await capabilityService.hasCapability(request.user!.id, 'material-issue:record'));
    return reply.status(200).send({ ...replacement, can_void: canVoid });
  });

  /**
   * POST /replacements/:id/void
   * Voids ("ยกเลิกรายการ") the Replacement Lines it names, or the whole Replacement when it names none, with a reason, at
   * the version the request read, and answers 200 with the version it leaves (R8).
   * Protected: requires 'material-issue:record' capability (Supply Officer)
   */
  fastify.post('/replacements/:id/void', { preHandler: [requireCapability('material-issue:record')] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!isValidUuid(id)) {
      return reply.status(400).send(errorBody(400, 'INVALID_ID', 'Replacement ID must be a valid UUID string'));
    }
    const parsed = parseWrite(VoidReplacementSchema, request);
    if ('refusal' in parsed) {
      return reply.status(400).send(parsed.refusal);
    }
    const { retry_token: _retryToken, ...input } = parsed.data;
    try {
      return reply.status(200).send(await replacementService.void(request.user!.id, id.trim().toLowerCase(), input, { retryToken: parsed.retryToken }));
    } catch (err) {
      const refusal = refusalOf(err);
      if (!refusal) {
        throw err;
      }
      return reply.status(refusal.statusCode).send(refusal);
    }
  });
};
