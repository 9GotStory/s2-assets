import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { requireCapability } from '../middleware/authorization.ts';
import { invalidQueryBody, pageQueryFields } from './list-query.ts';
import { errorBody, lineCapRefusal, parseWrite, validationErrorBody } from './write-request.ts';
import { isValidUuid, type CapabilityService } from '../services/capability.service.ts';
import type { MaterialReturnReadService } from '../services/material-return-read.service.ts';
import { HeldByLaterRecordError, MaterialReturnNotReturnableError, MaterialReturnVoidedError, type MaterialReturnService } from '../services/material-return.service.ts';
import { NegativeRunningBalanceError } from '../services/negative-running-balance.ts';
import { InsufficientStockError } from '../services/negative-stock.ts';
import { NotFoundError, RetryTokenConflictError, StaleBeforeConflictError } from '../services/service-errors.ts';
import { ValidationError } from '../services/validation-error.ts';

export interface MaterialReturnRoutesOptions {
  materialReturnService: MaterialReturnService;
  materialReturnReadService: MaterialReturnReadService;
  capabilityService: CapabilityService;
}

// F013-T2 (#334 R1): a page of the "รับคืนวัสดุ" list, which takes no filter.
const MaterialReturnListQuerySchema = z.object(pageQueryFields).strict();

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

// F013-T3 (#335 R1, R2): a Material Return without a Material Request, with its ที่มา, Material Return Date, ผู้นำมาคืน,
// note and lines, each a Stock Material, Usable or not, a quantity as a decimal string and the Unit it came back in. No
// version: it reads no record first. Only the request's shape answers 400; every rule on what it holds, a blank ที่มา
// included, answers NOT_RETURNABLE.
const RecordReturnWithoutRequestSchema = z
  .object({
    source_note: z.string().nullable(),
    return_date: z.string(),
    returned_by_name: z.string().nullable().optional(),
    note: z.string().nullable().optional(),
    lines: z
      .array(z.object({ stock_material_id: z.string(), is_usable: z.boolean(), quantity: z.string(), unit_id: z.string() }).strict())
      .max(MAX_RETURN_LINES),
    retry_token: z.string().optional(),
  })
  .strict();

// F013-T4 (#336 R1): the void of a Material Return: the version it read, a reason and the Return Lines it voids, none
// for the whole Material Return.
const VoidReturnSchema = z
  .object({
    expected_version: z.number().int().positive(),
    reason: z.string(),
    line_ids: z.array(z.string()).max(MAX_RETURN_LINES).optional(),
    // F013-T9 (#342 R3): saves it although it makes a date below nothing.
    acknowledge_negative_running_balance: z.boolean().optional(),
    retry_token: z.string().optional(),
  })
  .strict();

// The answer to a refused Material Return, or null for an error that is not a refusal.
const refusalOf = (err: unknown) => {
  // F013-T9 (#342 R2): the Stock Materials a void would give a Negative Running Balance, each with the first date.
  if (err instanceof NegativeRunningBalanceError) {
    return { ...errorBody(err.statusCode, err.code, err.message), negative_running_balances: err.negative_running_balances };
  }
  // F013-T4 (#336 R5): the Stock Materials a void would leave below nothing (#304 P6).
  if (err instanceof InsufficientStockError) {
    return { ...errorBody(err.statusCode, err.code, err.message), shortfalls: err.shortfalls };
  }
  // Refused with the current state and the version it expected, as a Material Issue is (#332 P6); F013-T4 (#336 R6): a
  // void of what is voided too.
  if (err instanceof StaleBeforeConflictError || err instanceof MaterialReturnVoidedError) {
    return { ...errorBody(err.statusCode, err.code, err.message), current_values: err.current_values, expected_values: err.expected_values };
  }
  // Every problem at once, each naming its line and field, in the shape of NOT_ISSUABLE (#333 SQ2).
  if (err instanceof MaterialReturnNotReturnableError) {
    return { ...errorBody(err.statusCode, err.code, err.message), problems: err.problems };
  }
  // F013-T5 (#337 R9): each Replacement in effect that replaces a line it would void.
  if (err instanceof HeldByLaterRecordError) {
    return { ...errorBody(err.statusCode, err.code, err.message), held_by: err.held_by };
  }
  if (err instanceof RetryTokenConflictError || err instanceof NotFoundError || err instanceof ValidationError) {
    return errorBody(err.statusCode, err.code, err.message);
  }
  return null;
};

// #371 R2: the answer to a refused Material Return, with a Material Request or without: a 400 its form can cause carries
// the one problem it names. A void's does not.
const formRefusalOf = (err: unknown) => (err instanceof ValidationError ? validationErrorBody(err) : refusalOf(err));

/**
 * F013-T1 (#333): the Supply Officer's Material Return (รับคืนวัสดุ) against a Material Request, and the form that
 * records it (#332 Q17, Q19, P7).
 */
export const materialReturnRoutes: FastifyPluginAsync<MaterialReturnRoutesOptions> = async (fastify, options) => {
  const { materialReturnService, materialReturnReadService, capabilityService } = options;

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
      return reply.status(400).send(lineCapRefusal(parsed.refusal, request, 'lines', MAX_RETURN_LINES));
    }
    const { retry_token: _retryToken, ...input } = parsed.data;
    try {
      const recorded = await materialReturnService.record(request.user!.id, id.trim().toLowerCase(), input, { retryToken: parsed.retryToken });
      return reply.status(201).send(recorded);
    } catch (err) {
      const refusal = formRefusalOf(err);
      if (!refusal) {
        throw err;
      }
      return reply.status(refusal.statusCode).send(refusal);
    }
  });

  /**
   * POST /material-returns
   * F013-T3 (#335 R1): records a Material Return without a Material Request, for material handed out before the system
   * kept Material Issues, and answers 201 with its id and Return Number (#332 Q3, P7).
   * Protected: requires 'material-issue:record' capability (Supply Officer)
   */
  fastify.post('/material-returns', { preHandler: [requireCapability('material-issue:record')] }, async (request, reply) => {
    const parsed = parseWrite(RecordReturnWithoutRequestSchema, request);
    if ('refusal' in parsed) {
      return reply.status(400).send(lineCapRefusal(parsed.refusal, request, 'lines', MAX_RETURN_LINES));
    }
    const { retry_token: _retryToken, ...input } = parsed.data;
    try {
      return reply.status(201).send(await materialReturnService.recordWithoutRequest(request.user!.id, input, { retryToken: parsed.retryToken }));
    } catch (err) {
      const refusal = formRefusalOf(err);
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

  /**
   * GET /material-returns
   * F013-T2 (#334 R1): "รับคืนวัสดุ", every Material Return, newest first, a page at a time, with no filter (#332 Q19, P7).
   * F013-T3 (#335 R10): with `can_record`, whether the reader may record a Material Return without a Material Request
   * (material-issue:record); a failed lookup fails closed.
   * Protected: requires 'material-request:view' capability (Supply Officer, Administrator)
   */
  fastify.get('/material-returns', { preHandler: [requireCapability('material-request:view')] }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const parsed = MaterialReturnListQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.status(400).send(invalidQueryBody(parsed.error));
    }
    const { limit = 25, offset = 0 } = parsed.data;
    const list = await materialReturnReadService.list({ limit, offset });
    const canRecord = await capabilityService.hasCapability(request.user!.id, 'material-issue:record');
    return reply.status(200).send({ ...list, can_record: canRecord });
  });

  /**
   * GET /material-returns/:id
   * F013-T2 (#334 R2): a Material Return's page: its Return Number, Material Return Date, Material Request, Requester,
   * ผู้นำมาคืน, note, who recorded it and when, each Return Line and its history (#332 Q19, P7).
   * Protected: requires 'material-request:view' capability (Supply Officer, Administrator)
   */
  fastify.get('/material-returns/:id', { preHandler: [requireCapability('material-request:view')] }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { id } = request.params as { id: string };
    if (!isValidUuid(id)) {
      return reply.status(400).send(errorBody(400, 'INVALID_ID', 'Material Return ID must be a valid UUID string'));
    }
    const materialReturn = await materialReturnReadService.read(id.trim().toLowerCase());
    if (!materialReturn) {
      return reply.status(404).send(errorBody(404, 'NOT_FOUND', 'Material Return not found'));
    }
    // F013-T4 (#336 R11): whether the page offers "ยกเลิกรายการ": while it is not voided, to a holder of
    // material-issue:record; a failed lookup fails closed.
    const { has_replaceable_line: hasReplaceableLine, ...page } = materialReturn;
    const mayRecord = !page.is_voided && (await capabilityService.hasCapability(request.user!.id, 'material-issue:record'));
    // F013-T5 (#337 R11): whether it offers "จ่ายทดแทน": as "ยกเลิกรายการ", with an Unusable line in effect not yet
    // replaced in full, which only a Material Return of a Material Request has (a line of none has no Request Unit).
    const canReplace = mayRecord && hasReplaceableLine;
    return reply.status(200).send({ ...page, can_void: mayRecord, can_replace: canReplace });
  });

  /**
   * POST /material-returns/:id/void
   * F013-T4 (#336 R1): voids ("ยกเลิกรายการ") the Return Lines it names, or the whole Material Return when it names none,
   * with a reason, at the version the request read, and answers 200 with the version it leaves (#332 Q6, P7).
   * Protected: requires 'material-issue:record' capability (Supply Officer)
   */
  fastify.post('/material-returns/:id/void', { preHandler: [requireCapability('material-issue:record')] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!isValidUuid(id)) {
      return reply.status(400).send(errorBody(400, 'INVALID_ID', 'Material Return ID must be a valid UUID string'));
    }
    const parsed = parseWrite(VoidReturnSchema, request);
    if ('refusal' in parsed) {
      return reply.status(400).send(parsed.refusal);
    }
    const { retry_token: _retryToken, ...input } = parsed.data;
    try {
      return reply.status(200).send(await materialReturnService.void(request.user!.id, id.trim().toLowerCase(), input, { retryToken: parsed.retryToken }));
    } catch (err) {
      const refusal = refusalOf(err);
      if (!refusal) {
        throw err;
      }
      return reply.status(refusal.statusCode).send(refusal);
    }
  });
};
