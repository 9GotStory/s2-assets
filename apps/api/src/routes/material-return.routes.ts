import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { requireCapability } from '../middleware/authorization.ts';
import { errorBody, parseWrite } from './write-request.ts';
import { isValidUuid } from '../services/capability.service.ts';
import { MaterialReturnNotReturnableError, type MaterialReturnService } from '../services/material-return.service.ts';
import { NotFoundError, RetryTokenConflictError, StaleBeforeConflictError } from '../services/service-errors.ts';
import { ValidationError } from '../services/validation-error.ts';

export interface MaterialReturnRoutesOptions {
  materialReturnService: MaterialReturnService;
}

// P8: a Material Return holds at most 200 Return Lines.
const MAX_RETURN_LINES = 200;

// F013-T1 (#333 R3): a Material Return at the version of the Material Request the form read, with its Material Return
// Date, ผู้นำมาคืน, note and lines, each an Issue Line, Usable or not, a quantity as a decimal string (#175 P1) and the
// Unit it came back in. Only the request's shape answers 400; every rule on what a line holds answers NOT_RETURNABLE
// (#333 SQ2).
const RecordReturnSchema = z
  .object({
    expected_version: z.number().int().positive(),
    return_date: z.string(),
    returned_by_name: z.string().nullable().optional(),
    note: z.string().nullable().optional(),
    lines: z
      .array(z.object({ material_issue_line_id: z.string(), is_usable: z.boolean(), quantity: z.string(), unit_id: z.string() }).strict())
      .max(MAX_RETURN_LINES),
    retry_token: z.string().optional(),
  })
  .strict();

// The answer to a refused Material Return, or null for an error that is not a refusal.
const refusalOf = (err: unknown) => {
  // Refused with the current state and the version it expected, as a Material Issue is (#332 P6).
  if (err instanceof StaleBeforeConflictError) {
    return { ...errorBody(err.statusCode, err.code, err.message), current_values: err.current_values, expected_values: err.expected_values };
  }
  // Every problem at once, each naming its line and field, in the shape of NOT_ISSUABLE (#333 SQ2).
  if (err instanceof MaterialReturnNotReturnableError) {
    return { ...errorBody(err.statusCode, err.code, err.message), problems: err.problems };
  }
  if (err instanceof RetryTokenConflictError || err instanceof NotFoundError || err instanceof ValidationError) {
    return errorBody(err.statusCode, err.code, err.message);
  }
  return null;
};

/**
 * F013-T1 (#333): the Supply Officer's Material Return (รับคืนวัสดุ) against a Material Request, and the form that
 * records it (#332 Q17, Q19, P7).
 */
export const materialReturnRoutes: FastifyPluginAsync<MaterialReturnRoutesOptions> = async (fastify, options) => {
  const { materialReturnService } = options;

  /**
   * POST /material-requests/:id/material-returns
   * Records a Material Return of what a Material Request handed out, at the version the form read, and answers 201 with
   * its id and Return Number (R3).
   * Protected: requires 'material-issue:record' capability (Supply Officer)
   */
  fastify.post('/material-requests/:id/material-returns', { preHandler: [requireCapability('material-issue:record')] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!isValidUuid(id)) {
      return reply.status(400).send(errorBody(400, 'INVALID_ID', 'Material Request ID must be a valid UUID string'));
    }
    const parsed = parseWrite(RecordReturnSchema, request);
    if ('refusal' in parsed) {
      return reply.status(400).send(parsed.refusal);
    }
    const { retry_token: _retryToken, ...input } = parsed.data;
    try {
      const recorded = await materialReturnService.record(request.user!.id, id.trim().toLowerCase(), input, { retryToken: parsed.retryToken });
      return reply.status(201).send(recorded);
    } catch (err) {
      const refusal = refusalOf(err);
      if (!refusal) {
        throw err;
      }
      return reply.status(refusal.statusCode).send(refusal);
    }
  });

  /**
   * GET /material-requests/:id/return-context
   * What the return form reads: the Material Request's version and today, and each Issue Line in effect with its
   * returnable and the active Units of its Stock Material, in one snapshot (R8).
   * Protected: requires 'material-issue:record' capability (Supply Officer)
   */
  fastify.get('/material-requests/:id/return-context', { preHandler: [requireCapability('material-issue:record')] }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { id } = request.params as { id: string };
    if (!isValidUuid(id)) {
      return reply.status(400).send(errorBody(400, 'INVALID_ID', 'Material Request ID must be a valid UUID string'));
    }
    try {
      return reply.status(200).send(await materialReturnService.context(id.trim().toLowerCase()));
    } catch (err) {
      if (err instanceof NotFoundError) {
        return reply.status(404).send(errorBody(404, err.code, err.message));
      }
      throw err;
    }
  });
};
