import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { requireCapability } from '../middleware/authorization.ts';
import { errorBody, parseWrite } from './write-request.ts';
import { isValidUuid, type CapabilityService } from '../services/capability.service.ts';
import { DecisionNotDecidableError, type MaterialRequestDecisionService } from '../services/material-request-decision.service.ts';
import { viewerOf } from '../services/material-request-read.service.ts';
import { StateRefusalError } from '../services/material-request.service.ts';
import { NotFoundError, RetryTokenConflictError, StaleBeforeConflictError } from '../services/service-errors.ts';
import { ValidationError } from '../services/validation-error.ts';

export interface MaterialRequestDecisionRoutesOptions {
  materialRequestDecisionService: MaterialRequestDecisionService;
  capabilityService: CapabilityService;
}

// F011-T1 (#271): a decide, at the version of the Material Request the request read, with its outcome and reason
// (#270 P4). F011-T2 (#272): ให้จ่าย (ALLOWED) with its Planned Allocations, each a Stock Material and a quantity in the
// Request Unit as a decimal string (Q4, #175 P1). No field dates it: a Decision is dated at the time of the write (Q9).
const DecideSchema = z
  .object({
    expected_version: z.number().int().positive(),
    outcome: z.enum(['ALLOWED', 'DENIED']),
    planned_allocations: z.array(z.object({ stock_material_id: z.string(), quantity: z.string() }).strict()).optional(),
    reason: z.string().nullable().optional(),
    retry_token: z.string().optional(),
  })
  .strict();

// The answer to a refused decide, or null for an error that is not a refusal.
const refusalOf = (err: unknown) => {
  // Refused with the current state and the version it expected (#270 P5, Q21).
  if (err instanceof StaleBeforeConflictError || err instanceof StateRefusalError) {
    return { ...errorBody(err.statusCode, err.code, err.message), current_values: err.current_values, expected_values: err.expected_values };
  }
  // Every problem of the plan at once, each naming its field, as Feature 010's NOT_CONFIRMABLE (F011-T2, #270 P5).
  if (err instanceof DecisionNotDecidableError) {
    return { ...errorBody(err.statusCode, err.code, err.message), problems: err.problems };
  }
  if (err instanceof RetryTokenConflictError || err instanceof NotFoundError || err instanceof ValidationError) {
    return errorBody(err.statusCode, err.code, err.message);
  }
  return null;
};

/**
 * F011-T1 (#271): the Supply Officer's Decision on a Requested Item (ผลการพิจารณา, #270 Q1, Q2, P4).
 */
export const materialRequestDecisionRoutes: FastifyPluginAsync<MaterialRequestDecisionRoutesOptions> = async (fastify, options) => {
  const { materialRequestDecisionService, capabilityService } = options;

  /**
   * POST /material-requests/:id/requested-items/:requestedItemId/decision
   * Decides one Pending Requested Item of any person's Material Request ("พิจารณา") at the version the request read,
   * as ไม่ให้จ่าย with a reason or, from F011-T2, ให้จ่าย with its Planned Allocations (#270 MRQ-06, MRQ-31–MRQ-33, Q3,
   * Q4, Q8, Q11, P4), and answers the Material Request as its page reads it.
   * Protected: requires 'material-request:decide' capability (Supply Officer)
   */
  fastify.post('/material-requests/:id/requested-items/:requestedItemId/decision', { preHandler: [requireCapability('material-request:decide')] }, async (request, reply) => {
    const { id, requestedItemId } = request.params as { id: string; requestedItemId: string };
    if (!isValidUuid(id)) {
      return reply.status(400).send(errorBody(400, 'INVALID_ID', 'Material Request ID must be a valid UUID string'));
    }
    if (!isValidUuid(requestedItemId)) {
      return reply.status(400).send(errorBody(400, 'INVALID_ID', 'Requested Item ID must be a valid UUID string'));
    }
    const write = parseWrite(DecideSchema, request);
    if ('refusal' in write) {
      return reply.status(400).send(write.refusal);
    }
    const { retry_token: _retryToken, ...input } = write.data;
    const caller = request.user!.id;
    // The page as the caller reads it (#270 API contracts).
    const viewer = await viewerOf(capabilityService, caller);
    try {
      const detail = await materialRequestDecisionService.decide(caller, id.trim().toLowerCase(), requestedItemId.trim().toLowerCase(), input, viewer, { retryToken: write.retryToken });
      return reply.status(200).send(detail);
    } catch (err) {
      const refusal = refusalOf(err);
      if (!refusal) {
        throw err;
      }
      return reply.status(refusal.statusCode).send(refusal);
    }
  });

  /**
   * GET /material-requests/:id/requested-items/:requestedItemId/decision-context
   * F011-T2 (#272): what the decide form reads: the Requested Item, its Requestable Material and its current Compatible
   * Stock Materials, in one snapshot (R10).
   * Protected: requires 'material-request:decide' capability (Supply Officer)
   */
  fastify.get('/material-requests/:id/requested-items/:requestedItemId/decision-context', { preHandler: [requireCapability('material-request:decide')] }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { id, requestedItemId } = request.params as { id: string; requestedItemId: string };
    if (!isValidUuid(id)) {
      return reply.status(400).send(errorBody(400, 'INVALID_ID', 'Material Request ID must be a valid UUID string'));
    }
    if (!isValidUuid(requestedItemId)) {
      return reply.status(400).send(errorBody(400, 'INVALID_ID', 'Requested Item ID must be a valid UUID string'));
    }
    try {
      return reply.status(200).send(await materialRequestDecisionService.context(id.trim().toLowerCase(), requestedItemId.trim().toLowerCase()));
    } catch (err) {
      if (err instanceof NotFoundError) {
        return reply.status(404).send(errorBody(404, err.code, err.message));
      }
      throw err;
    }
  });
};
