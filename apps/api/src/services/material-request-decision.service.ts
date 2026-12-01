import pg from 'pg';
import { normalizeText } from './assignment.service.ts';
import { materialRequestDetailIn, type MaterialRequestDetail, type MaterialRequestViewer } from './material-request-read.service.ts';
import { lockedMaterialRequest, materialRequestStateOf, recordHistory, refuseStale, requestedItemStateOf, type CurrentState } from './material-request.service.ts';
import { commitOnce } from './retryable-write.ts';
import { NotFoundError } from './service-errors.ts';
import { ValidationError } from './validation-error.ts';

// #270 P12: a Decision's reason holds at most 500 characters, like the Cancel note.
export const DECISION_REASON_MAX_LENGTH = 500;

// F011-T1 (#271): a decide, at the version of the Material Request the request read (#270 P4), with its outcome and
// reason. ไม่ให้จ่าย is the only outcome until F011-T2 adds ให้จ่าย with its Planned Allocations.
export interface DecideInput {
  expected_version: number;
  outcome: 'DENIED';
  reason?: string | null;
}

/**
 * F011-T1 (#271): a decide of a Requested Item that is not Pending, Cancelled ones included (#270 P5, Q14). Like a stale
 * refusal it carries the current state and the version expected; the stale check has passed, so the two agree.
 */
export class NotPendingError extends Error {
  statusCode = 409;
  code = 'NOT_PENDING';
  current_values: CurrentState;
  expected_values: { version: number };

  constructor(message: string, currentValues: CurrentState, expectedValues: { version: number }) {
    super(message);
    this.name = 'NotPendingError';
    this.current_values = currentValues;
    this.expected_values = expectedValues;
  }
}

// A reason once read: free text, trimmed, at most 500 characters (#270 P12), required for ไม่ให้จ่าย (Q8).
const reasonOf = (value: unknown): string => {
  const reason = normalizeText(value, 'reason', DECISION_REASON_MAX_LENGTH, '');
  if (reason === null) {
    throw new ValidationError('reason is required when the outcome is DENIED');
  }
  return reason;
};

/**
 * F011-T1 (#271): the Supply Officer's Decision (ผลการพิจารณา) on one Requested Item, made with "พิจารณา" (#270 MRQ-06,
 * MRQ-13, MRQ-16, Q1, Q11). It moves no stock and holds none back (MRQ-07): it writes no Stock Movement. The reads are
 * in material-request-read.service.ts.
 */
export class MaterialRequestDecisionService {
  private readonly db: pg.Pool | any;

  constructor(options: { db: pg.Pool | any }) {
    this.db = options.db;
  }

  /**
   * Decides the Pending Requested Item `itemId` of the Material Request `requestId` as `actorId`, and answers the
   * Material Request as `viewer` reads it after the write (#270 API contracts). The Decision is its first, dated at the
   * time of the write (Q9); no rule compares `actorId` with the Requester (Q3). It locks the Material Request row as a
   * Cancel does and checks the version, then whether the Requested Item is Pending (Q21, P4).
   */
  async decide(
    actorId: string,
    requestId: string,
    itemId: string,
    input: DecideInput,
    viewer: MaterialRequestViewer,
    { retryToken }: { retryToken: string }
  ): Promise<MaterialRequestDetail> {
    const reason = reasonOf(input.reason);
    // The outcome joins the fingerprint with F011-T2, when a second one passes validation.
    const payload = { material_request_id: requestId, requested_item_id: itemId, expected_version: input.expected_version, reason };
    return commitOnce(this.db, { actorId, operation: 'requested-item:decide', retryToken, payload, explicitContinuation: false }, async (client) => {
      const stored = await lockedMaterialRequest(client, requestId);
      if (!stored) {
        throw new NotFoundError('Material Request not found');
      }
      const itemState = await requestedItemStateOf(client, requestId, itemId);
      if (itemState === null) {
        throw new NotFoundError('Requested Item not found');
      }
      const current: CurrentState = { version: stored.version, state: await materialRequestStateOf(client, requestId), requested_item_state: itemState };
      refuseStale(current, input.expected_version);
      if (itemState !== 'PENDING') {
        throw new NotPendingError('The Requested Item is not Pending', current, { version: input.expected_version });
      }
      // Its first Decision: a Pending Requested Item has none, and the pair (Requested Item, number) is unique.
      await client.query('INSERT INTO requested_item_decisions (requested_item_id, number, reason, decided_by) VALUES ($1, 1, $2, $3)', [itemId, reason, actorId]);
      await recordHistory(client, actorId, requestId, 'REQUESTED_ITEM_DECIDED', [itemId], null);
      return (await materialRequestDetailIn(client, requestId, viewer))!;
    });
  }
}
