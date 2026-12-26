import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { requireCapability } from '../middleware/authorization.ts';
import { invalidQueryBody, pageQueryFields } from './list-query.ts';
import { errorBody, parseWrite, validationErrorBody } from './write-request.ts';
import { isValidUuid, type CapabilityService } from '../services/capability.service.ts';
import type { MaterialIssueReadService } from '../services/material-issue-read.service.ts';
import {
  MAX_ISSUE_LINES,
  MaterialIssueHeldError,
  MaterialIssueNotCorrectableError,
  MaterialIssueNotIssuableError,
  MaterialIssueVoidedError,
  type MaterialIssueService,
} from '../services/material-issue.service.ts';
import { NegativeRunningBalanceError } from '../services/negative-running-balance.ts';
import { InsufficientStockError } from '../services/negative-stock.ts';
import { NotFoundError, RetryTokenConflictError, StaleBeforeConflictError } from '../services/service-errors.ts';
import { ValidationError } from '../services/validation-error.ts';

export interface MaterialIssueRoutesOptions {
  materialIssueService: MaterialIssueService;
  materialIssueReadService: MaterialIssueReadService;
  capabilityService: CapabilityService;
}


// F012-T1 (#305 R3): a Material Issue at the version of the Material Request the form read, with its Issue Date,
// ผู้รับวัสดุ, note and lines, each a Requested Item, a Stock Material and a quantity as a decimal string (#175 P1).
// F012-T3 (#307 R1): a line may name the Unit handed over, the Request Unit when it names none. Only the request's
// shape answers 400; every rule on what a line holds answers NOT_ISSUABLE (#305 SQ1).
const RecordIssueSchema = z
  .object({
    expected_version: z.number().int().positive(),
    issue_date: z.string(),
    recipient_name: z.string().nullable().optional(),
    note: z.string().nullable().optional(),
    lines: z
      .array(z.object({ requested_item_id: z.string(), stock_material_id: z.string(), quantity: z.string(), unit_id: z.string().nullable().optional() }).strict())
      .max(MAX_ISSUE_LINES),
    // F013-T9 (#342 R3): saves it although it makes a date below nothing.
    acknowledge_negative_running_balance: z.boolean().optional(),
    retry_token: z.string().optional(),
  })
  .strict();

// F013-T6 (#338 R1): the void of a Material Issue: the version it read, a reason and the Issue Lines it voids, none for
// the whole Material Issue.
const VoidIssueSchema = z
  .object({
    expected_version: z.number().int().positive(),
    reason: z.string(),
    line_ids: z.array(z.string()).max(MAX_ISSUE_LINES).optional(),
    // F013-T9 (#342 R3): taken as on every write that takes stock out or takes back what added it.
    acknowledge_negative_running_balance: z.boolean().optional(),
    retry_token: z.string().optional(),
  })
  .strict();

// F013-T7 (#339 R2): an Issue Correction: the version it read, a reason, the Material Issue's header as it should be, the
// Issue Lines it changes and the lines it adds, each quantity a decimal string (#175 P1). Only the request's shape
// answers 400; every rule on what a line holds answers NOT_CORRECTABLE.
const CorrectIssueSchema = z
  .object({
    expected_version: z.number().int().positive(),
    reason: z.string(),
    issue_date: z.string(),
    recipient_name: z.string().nullable().optional(),
    note: z.string().nullable().optional(),
    lines: z
      .array(z.object({ line_id: z.string(), stock_material_id: z.string(), unit_id: z.string(), quantity: z.string(), recalculate: z.boolean().optional() }).strict())
      .max(MAX_ISSUE_LINES)
      .optional(),
    added_lines: z
      .array(z.object({ requested_item_id: z.string(), stock_material_id: z.string(), unit_id: z.string(), quantity: z.string() }).strict())
      .max(MAX_ISSUE_LINES)
      .optional(),
    // F013-T9 (#342 R3): saves it although it makes a date below nothing.
    acknowledge_negative_running_balance: z.boolean().optional(),
    retry_token: z.string().optional(),
  })
  .strict();

// F012-T2 (#306 R1): a page of the "จ่ายวัสดุ" list, which takes no filter.
const MaterialIssueListQuerySchema = z.object(pageQueryFields).strict();

// The answer to a refused Material Issue, or null for an error that is not a refusal.
const refusalOf = (err: unknown) => {
  // Refused with the current state and the version it expected, as a decide is (#304 P6); F013-T6 (#338 R4): a void of
  // what is voided too.
  if (err instanceof StaleBeforeConflictError || err instanceof MaterialIssueVoidedError) {
    return { ...errorBody(err.statusCode, err.code, err.message), current_values: err.current_values, expected_values: err.expected_values };
  }
  // F013-T6 (#338 R4): each Material Return in effect that names a line it would void; F013-T7 (#339 R6): a correction's
  // also each rule it breaks on its field, which a void's answer leaves out.
  if (err instanceof MaterialIssueHeldError) {
    return { ...errorBody(err.statusCode, err.code, err.message), held_by: err.held_by, problems: err.problems };
  }
  // Every problem at once, each naming its line and field, in the shape of NOT_DECIDABLE (P6); F013-T7 (#339 R5): a
  // correction's too.
  if (err instanceof MaterialIssueNotIssuableError || err instanceof MaterialIssueNotCorrectableError) {
    return { ...errorBody(err.statusCode, err.code, err.message), problems: err.problems };
  }
  // F013-T7 (#339 R7): the Stock Materials a correction would leave below nothing (#304 P6).
  if (err instanceof InsufficientStockError) {
    return { ...errorBody(err.statusCode, err.code, err.message), shortfalls: err.shortfalls };
  }
  // F013-T9 (#342 R2): the Stock Materials it would give a Negative Running Balance, each with the first date.
  if (err instanceof NegativeRunningBalanceError) {
    return { ...errorBody(err.statusCode, err.code, err.message), negative_running_balances: err.negative_running_balances };
  }
  if (err instanceof RetryTokenConflictError || err instanceof NotFoundError || err instanceof ValidationError) {
    return errorBody(err.statusCode, err.code, err.message);
  }
  return null;
};

// #369, #370: the answer to a refused write of the issue form or the Issue Correction form: a 400 the form can cause
// carries the one problem it names. A void's does not.
const formRefusalOf = (err: unknown) => (err instanceof ValidationError ? validationErrorBody(err) : refusalOf(err));

/**
 * F012-T1 (#305): the Supply Officer's Material Issue (การจ่ายวัสดุ) of a Material Request, and the form that records it
 * (#304 Q3, Q5, P7, P9).
 */
export const materialIssueRoutes: FastifyPluginAsync<MaterialIssueRoutesOptions> = async (fastify, options) => {
  const { materialIssueService, materialIssueReadService, capabilityService } = options;

  /**
   * POST /material-requests/:id/material-issues
   * Records a Material Issue of any person's Material Request, the caller's own included (Q5), at the version the form
   * read, and answers 201 with its id and Issue Number (R3).
   * Protected: requires 'material-issue:record' capability (Supply Officer)
   */
  fastify.post('/material-requests/:id/material-issues', { preHandler: [requireCapability('material-issue:record')] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!isValidUuid(id)) {
      return reply.status(400).send(errorBody(400, 'INVALID_ID', 'Material Request ID must be a valid UUID string'));
    }
    const parsed = parseWrite(RecordIssueSchema, request);
    if ('refusal' in parsed) {
      return reply.status(400).send(parsed.refusal);
    }
    const { retry_token: _retryToken, ...input } = parsed.data;
    try {
      const recorded = await materialIssueService.record(request.user!.id, id.trim().toLowerCase(), input, { retryToken: parsed.retryToken });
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
   * GET /material-requests/:id/issue-context
   * What the issue form reads: the Material Request's version and day, and each Requested Item with Remaining-to-Issue
   * with the Stock Materials its current Decision plans and their stock, in one snapshot (R11).
   * Protected: requires 'material-issue:record' capability (Supply Officer)
   */
  fastify.get('/material-requests/:id/issue-context', { preHandler: [requireCapability('material-issue:record')] }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { id } = request.params as { id: string };
    if (!isValidUuid(id)) {
      return reply.status(400).send(errorBody(400, 'INVALID_ID', 'Material Request ID must be a valid UUID string'));
    }
    try {
      return reply.status(200).send(await materialIssueService.context(id.trim().toLowerCase()));
    } catch (err) {
      if (err instanceof NotFoundError) {
        return reply.status(404).send(errorBody(404, err.code, err.message));
      }
      throw err;
    }
  });

  /**
   * GET /material-issues/:id/correction-context
   * F013-T7 (#339 R12): what the Issue Correction form ("แก้ไขรายการที่บันทึกผิด") shows, read in one snapshot.
   * Protected: requires 'material-issue:record' capability (Supply Officer)
   */
  fastify.get('/material-issues/:id/correction-context', { preHandler: [requireCapability('material-issue:record')] }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { id } = request.params as { id: string };
    if (!isValidUuid(id)) {
      return reply.status(400).send(errorBody(400, 'INVALID_ID', 'Material Issue ID must be a valid UUID string'));
    }
    try {
      return reply.status(200).send(await materialIssueService.correctionContext(id.trim().toLowerCase()));
    } catch (err) {
      const refusal = refusalOf(err);
      if (!refusal) {
        throw err;
      }
      return reply.status(refusal.statusCode).send(refusal);
    }
  });

  /**
   * GET /material-issues
   * F012-T2 (#306 R1): "จ่ายวัสดุ", every Material Issue, newest first, a page at a time, with no filter (#304 Q19, Q24).
   * Protected: requires 'material-request:view' capability (Supply Officer, Administrator)
   */
  fastify.get('/material-issues', { preHandler: [requireCapability('material-request:view')] }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const parsed = MaterialIssueListQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.status(400).send(invalidQueryBody(parsed.error));
    }
    const { limit = 25, offset = 0 } = parsed.data;
    return reply.status(200).send(await materialIssueReadService.list({ limit, offset }));
  });

  /**
   * GET /material-issues/:id
   * F012-T2 (#306 R2): a Material Issue's page: its Issue Number, Issue Date, Material Request, Requester, ผู้รับวัสดุ, note,
   * who recorded it and when, and each Issue Line (#304 Q19, Q24, P7). F013-T2 (#334 R5): with `can_return`, whether the
   * caller holds material-issue:record and so is offered "รับคืนวัสดุ" (#332 Q19); a failed lookup fails closed.
   * Protected: requires 'material-request:view' capability (Supply Officer, Administrator)
   */
  fastify.get('/material-issues/:id', { preHandler: [requireCapability('material-request:view')] }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { id } = request.params as { id: string };
    if (!isValidUuid(id)) {
      return reply.status(400).send(errorBody(400, 'INVALID_ID', 'Material Issue ID must be a valid UUID string'));
    }
    const materialIssue = await materialIssueReadService.read(id.trim().toLowerCase());
    if (!materialIssue) {
      return reply.status(404).send(errorBody(404, 'NOT_FOUND', 'Material Issue not found'));
    }
    // F013-T6 (#338 R11, SQ6): "ยกเลิกรายการ" and "รับคืนวัสดุ" while it is not voided: nothing of a voided one can come back.
    // F013-T7 (#339 R13): "แก้ไขรายการที่บันทึกผิด" too.
    const mayRecord = !materialIssue.is_voided && (await capabilityService.hasCapability(request.user!.id, 'material-issue:record'));
    return reply.status(200).send({ ...materialIssue, can_return: mayRecord, can_void: mayRecord, can_correct: mayRecord });
  });

  /**
   * POST /material-issues/:id/void
   * F013-T6 (#338 R1): voids ("ยกเลิกรายการ") the Issue Lines it names, or the whole Material Issue when it names none,
   * with a reason, at the version the request read, and answers 200 with the version it leaves (#332 Q13, P7).
   * Protected: requires 'material-issue:record' capability (Supply Officer)
   */
  fastify.post('/material-issues/:id/void', { preHandler: [requireCapability('material-issue:record')] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!isValidUuid(id)) {
      return reply.status(400).send(errorBody(400, 'INVALID_ID', 'Material Issue ID must be a valid UUID string'));
    }
    const parsed = parseWrite(VoidIssueSchema, request);
    if ('refusal' in parsed) {
      return reply.status(400).send(parsed.refusal);
    }
    const { retry_token: _retryToken, ...input } = parsed.data;
    try {
      return reply.status(200).send(await materialIssueService.void(request.user!.id, id.trim().toLowerCase(), input, { retryToken: parsed.retryToken }));
    } catch (err) {
      const refusal = refusalOf(err);
      if (!refusal) {
        throw err;
      }
      return reply.status(refusal.statusCode).send(refusal);
    }
  });

  /**
   * POST /material-issues/:id/correct
   * F013-T7 (#339 R1): an Issue Correction ("แก้ไขรายการที่บันทึกผิด") with a reason, at the version the request read,
   * and answers 200 with the version it leaves (#332 Q13, P7).
   * Protected: requires 'material-issue:record' capability (Supply Officer)
   */
  fastify.post('/material-issues/:id/correct', { preHandler: [requireCapability('material-issue:record')] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!isValidUuid(id)) {
      return reply.status(400).send(errorBody(400, 'INVALID_ID', 'Material Issue ID must be a valid UUID string'));
    }
    const parsed = parseWrite(CorrectIssueSchema, request);
    if ('refusal' in parsed) {
      // #370 R2: the form takes any number of added lines, so it can go past the schema's cap too.
      const added = (request.body as { added_lines?: unknown } | null)?.added_lines;
      const tooMany = Array.isArray(added) && added.length > MAX_ISSUE_LINES;
      return reply
        .status(400)
        .send(tooMany ? validationErrorBody(new ValidationError(parsed.refusal.message, { field: 'added_lines', code: 'TOO_MANY_LINES', max_lines: MAX_ISSUE_LINES })) : parsed.refusal);
    }
    const { retry_token: _retryToken, ...input } = parsed.data;
    try {
      return reply.status(200).send(await materialIssueService.correct(request.user!.id, id.trim().toLowerCase(), input, { retryToken: parsed.retryToken }));
    } catch (err) {
      const refusal = formRefusalOf(err);
      if (!refusal) {
        throw err;
      }
      return reply.status(refusal.statusCode).send(refusal);
    }
  });
};
