import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { requireCapability } from '../middleware/authorization.ts';
import { errorBody, parseWrite } from './write-request.ts';
import { isValidUuid, type CapabilityService } from '../services/capability.service.ts';
import { NotPendingError, type MaterialRequestDecisionService } from '../services/material-request-decision.service.ts';
import { NotFoundError, RetryTokenConflictError, StaleBeforeConflictError } from '../services/service-errors.ts';
import { ValidationError } from '../services/validation-error.ts';

export interface MaterialRequestDecisionRoutesOptions {
  materialRequestDecisionService: MaterialRequestDecisionService;
  capabilityService: CapabilityService;
}

// F011-T1 (#271): a decide, at the version of the Material Request the request read, with its outcome and reason
// (#270 P4). ไม่ให้จ่าย is the only outcome until F011-T2 adds ALLOWED with its Planned Allocations. No field dates it:
// a Decision is dated at the time of the write (Q9).
const DecideSchema = z
  .object({
    expected_version: z.number().int().positive(),
    outcome: z.enum(['DENIED']),
    reason: z.string().nullable().optional(),
    retry_token: z.string().optional(),
  })
  .strict();

// The answer to a refused decide, or null for an error that is not a refusal.
const refusalOf = (err: unknown) => {
  // Refused with the current state and the version it expected (#270 P5, Q21).
  if (err instanceof StaleBeforeConflictError || err instanceof NotPendingError) {
    return { ...errorBody(err.statusCode, err.code, err.message), current_values: err.current_values, expected_values: err.expected_values };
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
   * as ไม่ให้จ่าย with a reason (#270 MRQ-06, Q3, Q8, Q11, P4), and answers the Material Request as its page reads it.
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
    // The page as the caller reads it: a holder of material-request:decide, offered a Cancel when it is theirs and they
    // hold material-request:create (#270 API contracts).
    const viewer = { mayCancelAs: (await capabilityService.hasCapability(caller, 'material-request:create')) ? caller : null, mayDecide: true };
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
};
