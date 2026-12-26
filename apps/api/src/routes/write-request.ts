import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { RefusalProblem } from '../services/refusal-reason.ts';
import type { ValidationError } from '../services/validation-error.ts';

// Feature 002's deterministic error shape: a refusal a route replies with itself. Anything thrown past the
// route answers error-handler.ts's envelope instead, { error: { code, message, request_id, details } },
// as a 403 or a 500 does.
export const errorBody = (statusCode: number, code: string, message: string) => ({ statusCode, code, error: code, message });

// #365: the answer to a 400 of a material form's write. One the form can cause carries its one problem, shaped as a
// confirm's `problems`.
export const validationErrorBody = ({ statusCode, code, message, problem }: ValidationError) => ({
  ...errorBody(statusCode, code, message),
  ...(problem !== undefined && { problems: [{ ...problem, message }] }),
});

// #74 Q20, #98 Q17: the conflicts a warning listed that the user confirms, each by its other side, a
// LoanItem or a Repair Record.
export const ConfirmedConflictsSchema = z
  .array(z.union([z.object({ conflicting_loan_item_id: z.string() }).strict(), z.object({ conflicting_repair_record_id: z.string() }).strict()]))
  .optional();

const RETRY_TOKEN_MAX_LENGTH = 128;

// The retry token of a request, from its header or its body, or why there is none to use.
const retryTokenOf = (
  headers: FastifyRequest['headers'],
  bodyToken: string | undefined
): { token: string } | { refusal: string } => {
  const fromHeader = (headers['x-retry-token'] as string | undefined)?.trim();
  const fromBody = bodyToken?.trim();
  if (fromHeader && fromBody && fromHeader !== fromBody) {
    return { refusal: 'Conflicting retry token values between header and body' };
  }
  const token = fromHeader || fromBody;
  if (!token || token.length > RETRY_TOKEN_MAX_LENGTH) {
    return { refusal: `A retry token is required: a nonblank string of at most ${RETRY_TOKEN_MAX_LENGTH} characters` };
  }
  return { token };
};

// A request body once validated, or the answer that refuses it.
export const parseBody = <T>(schema: z.ZodType<T>, request: FastifyRequest): { data: T } | { refusal: ReturnType<typeof errorBody> } => {
  const parsed = schema.safeParse(request.body ?? {});
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join(', ');
    return { refusal: errorBody(400, 'VALIDATION_FAILED', `Invalid request payload: ${issues}`) };
  }
  return { data: parsed.data };
};

/**
 * #370 R2, #371 SQ1: the answer to a request refused by its shape, `refusal`, of a form that takes any number of lines in
 * `field`: with one problem when it holds more than `maxLines`, as it is otherwise.
 */
export const lineCapRefusal = (refusal: ReturnType<typeof errorBody>, request: FastifyRequest, field: string, maxLines: number) => {
  const lines = (request.body as Record<string, unknown> | null)?.[field];
  const problem: RefusalProblem = { field, message: refusal.message, code: 'TOO_MANY_LINES', max_lines: maxLines };
  return Array.isArray(lines) && lines.length > maxLines ? { ...refusal, problems: [problem] } : refusal;
};

// A write request once validated, with its retry token, or the answer that refuses it.
export const parseWrite = <T extends { retry_token?: string }>(
  schema: z.ZodType<T>,
  request: FastifyRequest
): { data: T; retryToken: string } | { refusal: ReturnType<typeof errorBody> } => {
  const parsed = parseBody(schema, request);
  if ('refusal' in parsed) {
    return parsed;
  }
  const retry = retryTokenOf(request.headers, parsed.data.retry_token);
  return 'refusal' in retry
    ? { refusal: errorBody(400, 'VALIDATION_FAILED', retry.refusal) }
    : { data: parsed.data, retryToken: retry.token };
};
