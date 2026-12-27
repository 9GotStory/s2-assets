import pg from 'pg';
import { normalizeText } from './assignment.service.ts';
import { isValidUuid } from './capability.service.ts';
import { formatDecimal, isWhole, parseDecimal } from './exact-decimal.ts';
import { CANCELLABLE_STATES, materialRequestState, remainderCancelled, requestedItemState, type MaterialRequestState, type RequestedItemState } from './material-request-state.ts';
import { requestableMaterialsAskedFor } from './requestable-material-asked-for.ts';
import { commitOnce } from './retryable-write.ts';
import { NotFoundError, StaleBeforeConflictError } from './service-errors.ts';
import { ValidationError } from './validation-error.ts';

// #202 Q10, P7: a Material Request holds 1 to 50 Requested Items; its note is at most 2000 characters and each
// Requested Item's note at most 500.
export const MAX_REQUESTED_ITEMS = 50;
export const MATERIAL_REQUEST_NOTE_MAX_LENGTH = 2000;
export const REQUESTED_ITEM_NOTE_MAX_LENGTH = 500;
// P7: a Cancel's note is at most 500 characters.
export const CANCEL_NOTE_MAX_LENGTH = 500;

export interface RequestedItemInput {
  requestable_material_id: string;
  // A decimal string in the Request Unit, at most four decimal places (#175 P1).
  requested_quantity: string;
  note?: string | null;
}

export interface CreateMaterialRequestInput {
  note?: string | null;
  requested_items: RequestedItemInput[];
}

// What creating a Material Request answers: the Material Request, its Request Number and the version a Cancel expects.
export interface MaterialRequestCreated {
  material_request_id: string;
  // A bigint, as a string of digits (P3).
  request_number: string;
  version: number;
}

// F009-T5 (#207): a Cancel, at the version of the Material Request the request read (P4), with an optional note.
export interface CancelInput {
  expected_version: number;
  note?: string | null;
}

// What a Cancel answers: the Material Request and the version it moved to.
export interface MaterialRequestVersion {
  material_request_id: string;
  version: number;
}

// The current state a Cancel is refused with (Q20, P4; #207 start decision 1): the Material Request's version and
// state, and the Requested Item's state on a Requested Item's Cancel.
export type CurrentState = { version: number; state: MaterialRequestState; requested_item_state?: RequestedItemState };

/**
 * A write refused by the state of the Material Request or its Requested Item, at the version the request read (#202
 * Q20, #270 P5). Like a stale refusal it carries the current state and the version expected (#207 review decision 1);
 * the stale check has passed, so the two versions agree. Its code names the rule:
 * - NOT_CANCELLABLE: a Cancel of a Requested Item that cannot be Cancelled, or of a Material Request none of whose
 *   Requested Items can (F009-T5, #207); it was NOT_PENDING until F011-T1 let a Requested Item be decided;
 * - NOT_PENDING: a decide of a Requested Item that is not Pending, Cancelled ones included (F011-T1, #271; Q14);
 * - NOT_REVISABLE: a Decision Revision of a Requested Item that is Pending or Cancelled (F011-T4, #274; Q13); it was
 *   NOT_DECIDED until F012-T4 let one with something issued be revised (#304 P6); from F012-T5, also one whose
 *   remainder was Cancelled (#304 Q17).
 */
export class StateRefusalError extends Error {
  statusCode = 409;
  code: 'NOT_CANCELLABLE' | 'NOT_PENDING' | 'NOT_REVISABLE';
  current_values: CurrentState;
  expected_values: { version: number };

  constructor(code: StateRefusalError['code'], message: string, currentValues: CurrentState, expectedValues: { version: number }) {
    super(message);
    this.name = 'StateRefusalError';
    this.code = code;
    this.current_values = currentValues;
    this.expected_values = expectedValues;
  }
}

/** A Requested Item asking for a Requestable Material Requesters are not offered (#202 Q9, Q20), named by its position. */
export class RequestableMaterialNotOfferedError extends Error {
  statusCode = 409;
  code = 'NOT_OFFERED';
  position: number;

  constructor(position: number) {
    super(`requested_items[${position}] asks for a Requestable Material that is not offered: it is Inactive or has no Compatible Stock Material`);
    this.name = 'RequestableMaterialNotOfferedError';
    this.position = position;
  }
}

// A Requested Quantity once read: greater than 0, at most four decimal places, never rounded (#202 Q10), as a count of
// ten-thousandths.
const requestedQuantityOf = (value: string, field: string): bigint => {
  const parsed = parseDecimal(value);
  if (!parsed.ok) {
    const reasons = {
      NOT_A_DECIMAL: 'must be a decimal number',
      TOO_MANY_DECIMAL_PLACES: 'must have at most four decimal places',
      OUT_OF_RANGE: 'is too large',
    };
    throw new ValidationError(`${field} ${reasons[parsed.reason]}`, { field, code: parsed.reason });
  }
  if (parsed.scaled <= 0n) {
    throw new ValidationError(`${field} must be greater than 0`, { field, code: 'NOT_GREATER_THAN_ZERO' });
  }
  return parsed.scaled;
};

// A request's facts once validated, before any lock. The retry fingerprint covers these.
const normalizeFacts = (input: CreateMaterialRequestInput) => {
  if (input.requested_items.length === 0) {
    throw new ValidationError('requested_items must hold at least one Requested Item');
  }
  if (input.requested_items.length > MAX_REQUESTED_ITEMS) {
    throw new ValidationError(`requested_items must hold at most ${MAX_REQUESTED_ITEMS} Requested Items`);
  }
  const positions = new Map<string, number>();
  const requestedItems = input.requested_items.map((requested, position) => {
    const field = `requested_items[${position}]`;
    if (!isValidUuid(requested.requestable_material_id)) {
      throw new ValidationError(`${field}.requestable_material_id must be a valid UUID`);
    }
    const requestableMaterialId = requested.requestable_material_id.trim().toLowerCase();
    const earlier = positions.get(requestableMaterialId);
    if (earlier !== undefined) {
      throw new ValidationError(`${field}.requestable_material_id repeats the Requestable Material of requested_items[${earlier}]`);
    }
    positions.set(requestableMaterialId, position);
    return {
      requestable_material_id: requestableMaterialId,
      // Stored and fingerprinted as the exact value asked for, so "2" and "2.0" are one request.
      requested_quantity: formatDecimal(requestedQuantityOf(requested.requested_quantity, `${field}.requested_quantity`)),
      // Free text, keeping tab and line breaks inside it.
      note: normalizeText(requested.note, `${field}.note`, REQUESTED_ITEM_NOTE_MAX_LENGTH, ''),
    };
  });
  return { note: normalizeText(input.note, 'note', MATERIAL_REQUEST_NOTE_MAX_LENGTH, ''), requested_items: requestedItems };
};

/**
 * Locks the Material Request `id` FOR UPDATE, so that its Cancels and Decisions take turns (#202 P4, #270 P4), and
 * answers its version and Requester, or nothing when there is none. What a write reads next comes in later statements,
 * so that it sees what a write committed while this one waited.
 */
export const lockedMaterialRequest = async (client: pg.PoolClient, id: string): Promise<{ version: number; requested_by: string } | undefined> =>
  (await client.query('SELECT version, requested_by FROM material_requests WHERE id = $1 FOR UPDATE', [id])).rows[0];

// Locks the Material Request `id` that `actorId` created and answers its version; another person's answers as if it did
// not exist (Q12, P5).
const lockedOwn = async (client: pg.PoolClient, actorId: string, id: string): Promise<number> => {
  const stored = await lockedMaterialRequest(client, id);
  if (!stored || stored.requested_by !== actorId) {
    throw new NotFoundError('Material Request not found');
  }
  return stored.version;
};

/** The state of the Material Request `id`, from the one SQL source (P10). */
export const materialRequestStateOf = async (client: pg.PoolClient, id: string): Promise<MaterialRequestState> =>
  (await client.query(`SELECT ${materialRequestState('m')} AS state FROM material_requests m WHERE m.id = $1`, [id])).rows[0].state;

/** The state of the Requested Item `itemId` of the Material Request `requestId`, or null when it has no such one. */
export const requestedItemStateOf = async (client: pg.PoolClient, requestId: string, itemId: string): Promise<RequestedItemState | null> =>
  (await client.query(`SELECT ${requestedItemState('i')} AS state FROM requested_items i WHERE i.id = $1 AND i.material_request_id = $2`, [itemId, requestId])).rows[0]?.state ?? null;

/** F012-T5 (#309 R6): whether the remainder of the Requested Item `itemId`, which exists, was Cancelled (#304 Q17). */
export const remainderCancelledOf = async (client: pg.PoolClient, itemId: string): Promise<boolean> =>
  (await client.query(`SELECT ${remainderCancelled('i')} AS cancelled FROM requested_items i WHERE i.id = $1`, [itemId])).rows[0].cancelled;

/** Refuses a write at a version other than the one the Material Request has (Q20, P4), with its current state. */
export const refuseStale = (current: CurrentState, expectedVersion: number): void => {
  if (current.version !== expectedVersion) {
    throw new StaleBeforeConflictError('The Material Request changed since it was read', current, { version: expectedVersion });
  }
};

/**
 * Moves the Material Request `id` to its next version with one history entry of `kind` by `actorId`, naming the
 * Requested Items `ids` with `note`, and answers that version (#202 P4, #270 P4, P9). F012-T1 (#304 P10): a Material
 * Issue's entry names it as `materialIssueId`. F013-T1 (#333 R3, #332 P9): a Material Return's as `materialReturnId`, F013-T4 (#336 R8) as its void's.
 * F013-T5 (#337 R6, R8): a Replacement's, and its void's, as `replacementId`.
 */
export const recordHistory = async (
  client: pg.PoolClient,
  actorId: string,
  id: string,
  kind:
    | 'REQUESTED_ITEM_CANCELLED'
    | 'MATERIAL_REQUEST_CANCELLED'
    | 'REQUESTED_ITEM_DECIDED'
    | 'DECISION_REVISED'
    | 'MATERIAL_ISSUED'
    | 'MATERIAL_ISSUE_CORRECTED'
    | 'MATERIAL_ISSUE_VOIDED'
    | 'MATERIAL_RETURNED'
    | 'MATERIAL_RETURN_VOIDED'
    | 'REPLACEMENT_ISSUED'
    | 'REPLACEMENT_VOIDED',
  ids: string[],
  note: string | null,
  materialIssueId: string | null = null,
  materialReturnId: string | null = null,
  replacementId: string | null = null
): Promise<MaterialRequestVersion> => {
  const { version } = (await client.query('UPDATE material_requests SET version = version + 1 WHERE id = $1 RETURNING version', [id])).rows[0];
  await client.query(
    `INSERT INTO material_request_history (material_request_id, version, kind, requested_item_ids, note, recorded_by, material_issue_id, material_return_id, replacement_id)
     VALUES ($1, $2, $3, $4::uuid[], $5, $6, $7, $8, $9)`,
    [id, version, kind, ids, note, actorId, materialIssueId, materialReturnId, replacementId]
  );
  return { material_request_id: id, version };
};

// Cancels the Requested Items `ids` of the Material Request `id` with `note`, moves it to its next version with one
// history entry of `kind` naming them, and answers that version. Nothing is deleted (MRQ-19).
const recordCancel = async (
  client: pg.PoolClient,
  actorId: string,
  id: string,
  kind: 'REQUESTED_ITEM_CANCELLED' | 'MATERIAL_REQUEST_CANCELLED',
  ids: string[],
  note: string | null
): Promise<MaterialRequestVersion> => {
  await client.query('UPDATE requested_items SET cancelled_by = $2, cancelled_at = now(), cancel_note = $3 WHERE id = ANY($1::uuid[])', [ids, actorId, note]);
  return recordHistory(client, actorId, id, kind, ids, note);
};

/**
 * F009-T4 (#206): creating a Material Request (คำขอเบิก), the Requester's request for Requestable Materials in the
 * words of their work (#202 MRQ-01, MRQ-16, MRQ-28, Q10). It changes no stock (MRQ-05, MRQ-07). The reads are in
 * material-request-read.service.ts.
 */
export class MaterialRequestService {
  private readonly db: pg.Pool | any;

  constructor(options: { db: pg.Pool | any }) {
    this.db = options.db;
  }

  /**
   * Creates a Material Request of `input.requested_items` by `actorId` (Q3), each Requested Item Pending, under a Request
   * Number from the sequence (Q14). Each Requestable Material must be offered at the moment of saving (Q9, Q20), and its
   * Requested Quantity whole when it counts in whole numbers (Q10); each Requested Item records the Request Unit (P3).
   */
  async create(actorId: string, input: CreateMaterialRequestInput, { retryToken }: { retryToken: string }): Promise<MaterialRequestCreated> {
    const facts = normalizeFacts(input);
    return commitOnce(this.db, { actorId, operation: 'material-request:create', retryToken, payload: facts, explicitContinuation: false }, async (client) => {
      const asked = await requestableMaterialsAskedFor(
        client,
        facts.requested_items.map(({ requestable_material_id }) => requestable_material_id)
      );
      const requestUnits = facts.requested_items.map((requested, position) => {
        const field = `requested_items[${position}]`;
        const requestable = asked.get(requested.requestable_material_id);
        if (requestable === undefined) {
          throw new ValidationError(`${field}.requestable_material_id must name a Requestable Material`);
        }
        if (!requestable.is_offered) {
          throw new RequestableMaterialNotOfferedError(position);
        }
        // The quantity was read once already, so reading it again cannot refuse it.
        const quantityField = `${field}.requested_quantity`;
        if (requestable.whole_number_only && !isWhole(requestedQuantityOf(requested.requested_quantity, quantityField))) {
          throw new ValidationError(`${quantityField} must be a whole number, as its Requestable Material counts in whole numbers`, {
            field: quantityField,
            code: 'FRACTION_OF_WHOLE_NUMBER_REQUESTABLE_MATERIAL',
            request_unit: requestable.request_unit,
          });
        }
        return requestable.request_unit.unit_id;
      });

      const res = await client.query('INSERT INTO material_requests (requested_by, note) VALUES ($1, $2) RETURNING id, request_number::text, version', [actorId, facts.note]);
      const { id, request_number: requestNumber, version } = res.rows[0];
      await client.query(
        `INSERT INTO requested_items (material_request_id, position, requestable_material_id, requested_quantity, request_unit_id, note)
         SELECT $1, item.position - 1, item.requestable_material_id, item.requested_quantity, item.request_unit_id, item.note
         FROM unnest($2::uuid[], $3::numeric[], $4::uuid[], $5::text[]) WITH ORDINALITY AS item(requestable_material_id, requested_quantity, request_unit_id, note, position)`,
        [
          id,
          facts.requested_items.map(({ requestable_material_id }) => requestable_material_id),
          facts.requested_items.map(({ requested_quantity }) => requested_quantity),
          requestUnits,
          facts.requested_items.map(({ note }) => note),
        ]
      );
      await client.query(`INSERT INTO material_request_history (material_request_id, version, kind, recorded_by) VALUES ($1, $2, 'CREATED', $3)`, [id, version, actorId]);
      return { material_request_id: id, request_number: requestNumber, version };
    });
  }
  /**
   * F009-T5 (#207): Cancels the Requested Item `itemId` of the Material Request `requestId` that `actorId` created, while
   * it is Pending or, from F011-T2, ให้จ่าย (#270 P11), with an optional note (MRQ-19, Q12, P4). F012-T5 (#309 R3): also
   * while it is จ่ายบางส่วน, which withdraws its remainder and leaves what was issued as it was (#304 Q17, MRQ-20).
   */
  async cancelRequestedItem(actorId: string, requestId: string, itemId: string, input: CancelInput, { retryToken }: { retryToken: string }): Promise<MaterialRequestVersion> {
    const note = normalizeText(input.note, 'note', CANCEL_NOTE_MAX_LENGTH, '');
    const payload = { material_request_id: requestId, requested_item_id: itemId, expected_version: input.expected_version, note };
    return commitOnce(this.db, { actorId, operation: 'requested-item:cancel', retryToken, payload, explicitContinuation: false }, async (client) => {
      const version = await lockedOwn(client, actorId, requestId);
      const itemState = await requestedItemStateOf(client, requestId, itemId);
      if (itemState === null) {
        throw new NotFoundError('Requested Item not found');
      }
      const current: CurrentState = { version, state: await materialRequestStateOf(client, requestId), requested_item_state: itemState };
      refuseStale(current, input.expected_version);
      if (!CANCELLABLE_STATES.includes(itemState)) {
        const why = itemState === 'CANCELLED' ? 'is already Cancelled' : `is ${itemState} and cannot be Cancelled`;
        throw new StateRefusalError('NOT_CANCELLABLE', `The Requested Item ${why}`, current, { version: input.expected_version });
      }
      return recordCancel(client, actorId, requestId, 'REQUESTED_ITEM_CANCELLED', [itemId], note);
    });
  }

  /**
   * F009-T5 (#207): Cancels every Requested Item of the Material Request `requestId` that `actorId` created that can be
   * Cancelled, Pending or ให้จ่าย (F011-T2, #270 P11), in one transaction with one note and one history entry naming them
   * (MRQ-19, Q12, Q20, P4). F012-T5 (#309 R4): and the remainder of each one that is จ่ายบางส่วน (#304 Q17).
   */
  async cancelMaterialRequest(actorId: string, requestId: string, input: CancelInput, { retryToken }: { retryToken: string }): Promise<MaterialRequestVersion> {
    const note = normalizeText(input.note, 'note', CANCEL_NOTE_MAX_LENGTH, '');
    const payload = { material_request_id: requestId, expected_version: input.expected_version, note };
    return commitOnce(this.db, { actorId, operation: 'material-request:cancel', retryToken, payload, explicitContinuation: false }, async (client) => {
      const version = await lockedOwn(client, actorId, requestId);
      const cancellable = await client.query(
        `SELECT i.id FROM requested_items i WHERE i.material_request_id = $1 AND ${requestedItemState('i')} = ANY($2::text[]) ORDER BY i.position ASC`,
        [requestId, CANCELLABLE_STATES]
      );
      const current: CurrentState = { version, state: await materialRequestStateOf(client, requestId) };
      refuseStale(current, input.expected_version);
      if (cancellable.rows.length === 0) {
        throw new StateRefusalError('NOT_CANCELLABLE', 'The Material Request has no Requested Item that can be Cancelled', current, { version: input.expected_version });
      }
      return recordCancel(client, actorId, requestId, 'MATERIAL_REQUEST_CANCELLED', cancellable.rows.map(({ id }: { id: string }) => id), note);
    });
  }
}
