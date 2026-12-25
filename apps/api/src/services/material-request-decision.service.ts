import pg from 'pg';
import { normalizeText } from './assignment.service.ts';
import { normalizeQuantity } from './base-quantity.ts';
import { joinUnitEntry } from './catalog-list-entries.ts';
import { formatDecimal, isWhole, scaledOfStored } from './exact-decimal.ts';
import { currentDecisionOf, decisionContextIn, type DecisionContext, type PlannedEntry as StoredEntry } from './material-request-decision-context.ts';
import { issuedQuantity } from './material-issue-issued-quantity.ts';
import { materialRequestDetailIn, type MaterialRequestDetail, type MaterialRequestViewer } from './material-request-read.service.ts';
import { REVISABLE_STATES } from './material-request-state.ts';
import {
  lockedMaterialRequest,
  materialRequestStateOf,
  recordHistory,
  refuseStale,
  remainderCancelledOf,
  requestedItemStateOf,
  StateRefusalError,
  type CurrentState,
} from './material-request.service.ts';
import type { RefusalProblem, RefusalReason } from './refusal-reason.ts';
import { requestableMaterialForDecision } from './requestable-material-for-decision.ts';
import { commitOnce, rollbackQuietly } from './retryable-write.ts';
import { NotFoundError } from './service-errors.ts';
import { lockStockMaterialsShared, stockMaterialUnitsOf } from './stock-material-read.service.ts';
import { draftQuantityOf, QUANTITY_REFUSALS, uuidOf } from './stock-line-input.ts';
import { ValidationError } from './validation-error.ts';

// #270 P12: a Decision's reason holds at most 500 characters, like the Cancel note.
export const DECISION_REASON_MAX_LENGTH = 500;
// #270 P2: a Decision holds at most 50 Planned Allocations.
export const MAX_PLANNED_ALLOCATIONS = 50;

// One Planned Allocation as a decide names it (F011-T2, #270 Q4): a Stock Material and a quantity in the Request Unit,
// a decimal string of at most four places (#175 P1).
export interface PlannedAllocationInput {
  stock_material_id: string;
  quantity: string;
}

// F011-T1 (#271): a decide, at the version of the Material Request the request read (#270 P4), with its outcome and
// reason. F011-T2 (#272): ให้จ่าย names its Planned Allocations.
export interface DecideInput {
  expected_version: number;
  outcome: 'ALLOWED' | 'DENIED';
  planned_allocations?: PlannedAllocationInput[];
  reason?: string | null;
}

// A Planned Allocation once read, before any lock: its Stock Material in lower case, and its quantity as stored and as
// a count of ten-thousandths.
interface PlannedEntry {
  stock_material_id: string;
  quantity: string;
  scaled: bigint;
}

// F011-T2 (#272): a plan that breaks rules depending on the data read under the lock, every problem at once, in the
// shape of Feature 010's NOT_CONFIRMABLE (#270 P5), each with its code and figures (#369); nothing is written.
export class DecisionNotDecidableError extends Error {
  statusCode = 409;
  code = 'NOT_DECIDABLE';
  problems: RefusalProblem[];

  constructor(problems: RefusalProblem[]) {
    super(`The Decision cannot be saved: ${problems.map(({ message }) => message).join('; ')}`);
    this.name = 'DecisionNotDecidableError';
    this.problems = problems;
  }
}

// A reason once read: free text, trimmed, at most 500 characters (#270 P12), required for ไม่ให้จ่าย (Q8).
const reasonOf = (value: unknown, outcome: DecideInput['outcome']): string | null => {
  const reason = normalizeText(value, 'reason', DECISION_REASON_MAX_LENGTH, '');
  if (reason === null && outcome === 'DENIED') {
    throw new ValidationError('reason is required when the outcome is DENIED', { field: 'reason', code: 'REQUIRED' });
  }
  return reason;
};

// F011-T4 (#274): a Decision Revision's reason, required whatever its plan (#270 Q13; start decision SQ2).
const revisionReasonOf = (value: unknown): string => {
  const reason = normalizeText(value, 'reason', DECISION_REASON_MAX_LENGTH, '');
  if (reason === null) {
    throw new ValidationError('reason is required on a Decision Revision', { field: 'reason', code: 'REQUIRED' });
  }
  return reason;
};

// The Allowed Quantity a plan gives, in the Request Unit, as a count of ten-thousandths: the sum of its rows, 0 for ไม่ให้จ่าย.
const allowedQuantityOf = (plan: PlannedEntry[]): bigint => plan.reduce((sum, { scaled }) => sum + scaled, 0n);

// The Planned Allocations once read, before any lock (#270 P2): at least one for ให้จ่าย and none for ไม่ให้จ่าย, at most
// 50, each Stock Material once, each quantity a decimal above 0 of at most four places (#175 P1).
const planOf = (input: DecideInput): PlannedEntry[] => {
  const entries = input.planned_allocations ?? [];
  if (input.outcome === 'DENIED' && entries.length > 0) {
    throw new ValidationError('planned_allocations must be empty when the outcome is DENIED');
  }
  if (input.outcome === 'ALLOWED' && entries.length === 0) {
    throw new ValidationError('planned_allocations must hold at least one Planned Allocation when the outcome is ALLOWED', { field: 'planned_allocations', code: 'NO_LINE' });
  }
  if (entries.length > MAX_PLANNED_ALLOCATIONS) {
    throw new ValidationError(`planned_allocations must hold at most ${MAX_PLANNED_ALLOCATIONS} Planned Allocations`, {
      field: 'planned_allocations',
      code: 'TOO_MANY_LINES',
      max_lines: MAX_PLANNED_ALLOCATIONS,
    });
  }
  const rows = new Map<string, number>();
  return entries.map((entry, row) => {
    const at = `planned_allocations[${row}]`;
    const stockMaterialId = uuidOf(entry.stock_material_id, `${at}.stock_material_id`);
    const earlier = rows.get(stockMaterialId);
    if (earlier !== undefined) {
      throw new ValidationError(`${at}.stock_material_id repeats the Stock Material of planned_allocations[${earlier}]`);
    }
    rows.set(stockMaterialId, row);
    const scaled = scaledOfStored(draftQuantityOf(entry.quantity, `${at}.quantity`));
    return { stock_material_id: stockMaterialId, quantity: formatDecimal(scaled), scaled };
  });
};

/**
 * F011-T1 (#271): the Supply Officer's Decision (ผลการพิจารณา) on one Requested Item, made with "พิจารณา" (#270 MRQ-06,
 * MRQ-13, MRQ-16, Q1, Q11). F011-T2 (#272): ให้จ่าย with its Planned Allocations, and what the decide form reads.
 * F011-T4 (#274): the Decision Revision ("แก้ผลการพิจารณา", Q13). It moves no stock and holds none back (MRQ-07): it
 * writes no Stock Movement. The page's reads are in
 * material-request-read.service.ts.
 */
export class MaterialRequestDecisionService {
  private readonly db: pg.Pool | any;

  constructor(options: { db: pg.Pool | any }) {
    this.db = options.db;
  }

  /**
   * F011-T2 (#272): the decision-context of the Requested Item `itemId` of the Material Request `requestId`, its reads in
   * one snapshot (R10).
   */
  async context(requestId: string, itemId: string): Promise<DecisionContext> {
    const client: pg.PoolClient = await this.db.connect();
    try {
      await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const context = await decisionContextIn(client, requestId, itemId);
      await client.query('COMMIT');
      return context;
    } catch (err) {
      await rollbackQuietly(client);
      throw err;
    } finally {
      client.release();
    }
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
    const reason = reasonOf(input.reason, input.outcome);
    const plan = planOf(input);
    const payload = { material_request_id: requestId, requested_item_id: itemId, expected_version: input.expected_version, reason, planned_allocations: fingerprintOf(plan) };
    return commitOnce(this.db, { actorId, operation: 'requested-item:decide', retryToken, payload, explicitContinuation: false }, async (client) => {
      const current = await lockedState(client, requestId, itemId);
      refuseStale(current, input.expected_version);
      if (current.requested_item_state !== 'PENDING') {
        throw new StateRefusalError('NOT_PENDING', 'The Requested Item is not Pending', current, { version: input.expected_version });
      }
      const { allocations, problems } = await decidablePlan(client, itemId, plan, reason);
      refuseProblems(problems);
      // Its first Decision: a Pending Requested Item has none, and the pair (Requested Item, number) is unique.
      await recordDecision(client, actorId, itemId, 1, reason, allocations);
      await recordHistory(client, actorId, requestId, 'REQUESTED_ITEM_DECIDED', [itemId], null);
      return (await materialRequestDetailIn(client, requestId, viewer))!;
    });
  }

  /**
   * F011-T4 (#274): replaces the current Decision of the Requested Item `itemId` of the Material Request `requestId`,
   * which is ให้จ่าย or ไม่ให้จ่าย, with a new one by `actorId` ("แก้ผลการพิจารณา", #270 MRQ-30, MRQ-34, Q13), and answers
   * the Material Request as `viewer` reads it after the write. It takes the decide's body and locks, always with a
   * reason (SQ2), under today's plan rules (Q18), and is refused when it changes neither the plan nor the reason (P4,
   * SQ3). The earlier Decisions stay as they were made (Q22); any Supply Officer may revise any Decision (Q13).
   * F012-T4 (#308): also one that is จ่ายบางส่วน or จ่ายเสร็จแล้ว, never below its Issued Quantity (#304 MRQ-34, Q9, Q15);
   * every Issue Line keeps the Decision it was issued under (MRQ-36). F012-T5 (#309 R6): never one whose remainder was
   * Cancelled (Q17).
   */
  async revise(
    actorId: string,
    requestId: string,
    itemId: string,
    input: DecideInput,
    viewer: MaterialRequestViewer,
    { retryToken }: { retryToken: string }
  ): Promise<MaterialRequestDetail> {
    const reason = revisionReasonOf(input.reason);
    const plan = planOf(input);
    const payload = { material_request_id: requestId, requested_item_id: itemId, expected_version: input.expected_version, reason, planned_allocations: fingerprintOf(plan) };
    return commitOnce(this.db, { actorId, operation: 'requested-item:revise-decision', retryToken, payload, explicitContinuation: false }, async (client) => {
      const current = await lockedState(client, requestId, itemId);
      refuseStale(current, input.expected_version);
      if (!REVISABLE_STATES.includes(current.requested_item_state!)) {
        throw new StateRefusalError('NOT_REVISABLE', 'The Requested Item is neither allowed nor denied', current, { version: input.expected_version });
      }
      // F012-T5 (#304 Q17; #309 R6): a Requester's Cancel of the remainder is final, read after the lock.
      if (await remainderCancelledOf(client, itemId)) {
        throw new StateRefusalError('NOT_REVISABLE', "The Requested Item's remainder was Cancelled", current, { version: input.expected_version });
      }
      // A Requested Item in a revisable state has a current Decision.
      const decision = (await currentDecisionOf(client, itemId))!;
      const { allocations, problems } = await decidablePlan(client, itemId, plan, reason);
      // F012-T4 (#304 MRQ-34, Q9; #308 R2): the Allowed Quantity never below the Issued Quantity, read after the lock, so
      // ไม่ให้จ่าย, which allows nothing, is refused once something is issued.
      const { issued_quantity: issued, request_unit: requestUnit } = await issuedQuantityOf(client, itemId);
      const allowed = allowedQuantityOf(plan);
      if (allowed < scaledOfStored(issued)) {
        problems.push({
          field: 'planned_allocations',
          message: `planned_allocations add up to ${formatDecimal(allowed)}, below the Issued Quantity ${issued}`,
          code: 'BELOW_ISSUED_QUANTITY',
          allowed_quantity: formatDecimal(allowed),
          issued_quantity: issued,
          request_unit: requestUnit,
        });
      }
      // Nothing changed (SQ3): the same Stock Materials with the same quantities, and the same reason.
      if (reason === decision.reason && samePlan(plan, decision.planned_allocations)) {
        problems.push({
          field: 'reason',
          message: 'reason and planned_allocations are those of the current Decision: a Decision Revision changes one of them',
          code: 'CHANGES_NOTHING',
        });
      }
      refuseProblems(problems);
      await recordDecision(client, actorId, itemId, decision.number + 1, reason, allocations);
      await recordHistory(client, actorId, requestId, 'DECISION_REVISED', [itemId], null);
      return (await materialRequestDetailIn(client, requestId, viewer))!;
    });
  }
}

// The plan as one retry fingerprint whatever the order of its rows or the spelling of its numbers; the outcome follows
// from it (#272 R11).
const fingerprintOf = (plan: PlannedEntry[]) =>
  [...plan].sort((a, b) => a.stock_material_id.localeCompare(b.stock_material_id)).map(({ stock_material_id, quantity }) => ({ stock_material_id, quantity }));

/**
 * Locks the Material Request `requestId` as a Cancel does, then reads its version and state and the state of its
 * Requested Item `itemId` in statements after the lock (#270 Q21, P4); refused as not found when either is missing.
 */
const lockedState = async (client: pg.PoolClient, requestId: string, itemId: string): Promise<CurrentState> => {
  const stored = await lockedMaterialRequest(client, requestId);
  if (!stored) {
    throw new NotFoundError('Material Request not found');
  }
  const itemState = await requestedItemStateOf(client, requestId, itemId);
  if (itemState === null) {
    throw new NotFoundError('Requested Item not found');
  }
  return { version: stored.version, state: await materialRequestStateOf(client, requestId), requested_item_state: itemState };
};

// F012-T4 (#308 R2): the Issued Quantity of the Requested Item `itemId` and the Request Unit it is in, through T1's one
// SQL source (#304 P4), as PostgreSQL gives it with no trailing zeros.
const issuedQuantityOf = async (client: pg.PoolClient, itemId: string): Promise<{ issued_quantity: string; request_unit: { unit_id: string; name: string } }> => {
  const { rows } = await client.query(
    `SELECT trim_scale(${issuedQuantity('i')})::text AS issued_quantity, ru.id AS request_unit_id, ru.name AS request_unit_name
     FROM requested_items i
     ${joinUnitEntry('ru', 'i.request_unit_id')}
     WHERE i.id = $1`,
    [itemId]
  );
  return { issued_quantity: rows[0].issued_quantity, request_unit: { unit_id: rows[0].request_unit_id, name: rows[0].request_unit_name } };
};

// Whether the plan `plan` names the Stock Materials of the stored plan `current`, each with the same quantity, compared
// exactly (SQ3).
const samePlan = (plan: PlannedEntry[], current: StoredEntry[]): boolean => {
  const quantities = new Map(current.map(({ stock_material_id, quantity }) => [stock_material_id, scaledOfStored(quantity)]));
  return plan.length === quantities.size && plan.every(({ stock_material_id, scaled }) => quantities.get(stock_material_id) === scaled);
};

// Refuses a plan with `problems`, every one at once (#270 P5).
const refuseProblems = (problems: RefusalProblem[]): void => {
  if (problems.length > 0) {
    throw new DecisionNotDecidableError(problems);
  }
};

/**
 * Records the Decision numbered `number` of the Requested Item `itemId` by `actorId`, dated at the time of the write
 * (Q9), with `reason` and its Planned Allocations `allocations` (#270 P1, P2).
 */
const recordDecision = async (client: pg.PoolClient, actorId: string, itemId: string, number: number, reason: string | null, allocations: PlannedAllocationRow[]): Promise<void> => {
  const decision = await client.query('INSERT INTO requested_item_decisions (requested_item_id, number, reason, decided_by) VALUES ($1, $2, $3, $4) RETURNING id', [
    itemId,
    number,
    reason,
    actorId,
  ]);
  for (const allocation of allocations) {
    await client.query(
      'INSERT INTO planned_allocations (decision_id, stock_material_id, quantity, base_unit_id, conversion_factor, base_quantity) VALUES ($1, $2, $3, $4, $5, $6)',
      [decision.rows[0].id, allocation.stock_material_id, allocation.quantity, allocation.base_unit_id, allocation.conversion_factor, allocation.base_quantity]
    );
  }
};

// A Planned Allocation as it is stored: its Stock Material, its quantity in the Request Unit, and the Conversion
// Snapshot of that Unit with the Base Quantity (#270 P2, Q16; #272 start decision SQ3).
interface PlannedAllocationRow {
  stock_material_id: string;
  quantity: string;
  base_unit_id: string;
  conversion_factor: string;
  base_quantity: string;
}

/**
 * The plan `plan` of the Requested Item `itemId`, with the reason `reason`, as it will be stored, read under the Material
 * Request lock the caller holds: the Requestable Material and then the planned Stock Materials are locked FOR SHARE, and
 * the Compatible Stock Materials and the Units are read in statements after those locks (#270 P4); and every rule it
 * breaks, for the caller to refuse at once (P5). ไม่ให้จ่าย plans nothing, so it locks and reads nothing.
 */
const decidablePlan = async (
  client: pg.PoolClient,
  itemId: string,
  plan: PlannedEntry[],
  reason: string | null
): Promise<{ allocations: PlannedAllocationRow[]; problems: RefusalProblem[] }> => {
  if (plan.length === 0) {
    return { allocations: [], problems: [] };
  }
  const requested = (
    await client.query(
      `SELECT i.requestable_material_id, i.request_unit_id, ru.name AS request_unit_name, i.requested_quantity
       FROM requested_items i
       ${joinUnitEntry('ru', 'i.request_unit_id')}
       WHERE i.id = $1`,
      [itemId]
    )
  ).rows[0];
  const requestUnit = { unit_id: requested.request_unit_id, name: requested.request_unit_name };
  const requestable = await requestableMaterialForDecision(client, requested.requestable_material_id, { locked: true });
  await lockStockMaterialsShared(client, plan.map(({ stock_material_id }) => stock_material_id));
  const compatible = new Set(requestable.compatible_stock_material_ids);
  const problems: RefusalProblem[] = [];
  const allocations: PlannedAllocationRow[] = [];
  for (const [row, entry] of plan.entries()) {
    const at = `planned_allocations[${row}]`;
    const refuse = (field: string, message: string, refusal: RefusalReason) => problems.push({ field: `${at}.${field}`, message: `${at}.${field} ${message}`, ...refusal });
    // A current Compatible Stock Material, Inactive or not (Q5, Q18).
    if (!compatible.has(entry.stock_material_id)) {
      refuse('stock_material_id', 'is not a Compatible Stock Material of the Requestable Material', { code: 'NOT_COMPATIBLE_STOCK_MATERIAL' });
      continue;
    }
    const units = await stockMaterialUnitsOf(client, entry.stock_material_id);
    // The Request Unit an active Unit of it; an active Unit always has its Conversion Factor (0026; #272 start decision SQ4).
    if (!units.find(({ unit_id }) => unit_id === requested.request_unit_id)?.is_active) {
      refuse('stock_material_id', 'does not count the Request Unit as an active Unit', { code: 'REQUEST_UNIT_NOT_ACTIVE', request_unit: requestUnit });
      continue;
    }
    // A whole number while the Requestable Material counts in whole numbers (MC-07), then the converter's rules (SQ2).
    if (requestable.whole_number_only && !isWhole(entry.scaled)) {
      refuse('quantity', 'must be a whole number, as its Requestable Material counts in whole numbers', { code: 'FRACTION_OF_WHOLE_NUMBER_REQUESTABLE_MATERIAL', request_unit: requestUnit });
      continue;
    }
    const normalized = normalizeQuantity(units, requested.request_unit_id, entry.quantity);
    if (!normalized.ok) {
      refuse('quantity', QUANTITY_REFUSALS[normalized.reason], { code: normalized.reason });
      continue;
    }
    allocations.push({
      stock_material_id: entry.stock_material_id,
      quantity: normalized.original_quantity,
      base_unit_id: normalized.conversion_snapshot.base_unit_id,
      conversion_factor: normalized.conversion_snapshot.conversion_factor,
      base_quantity: normalized.base_quantity,
    });
  }
  // The Allowed Quantity, in the Request Unit: at most the Requested Quantity (MRQ-33), and below it only with a reason
  // (Q8, #272 start decision SQ1).
  const allowed = allowedQuantityOf(plan);
  const requestedQuantity = scaledOfStored(requested.requested_quantity);
  const figures = { allowed_quantity: formatDecimal(allowed), requested_quantity: formatDecimal(requestedQuantity), request_unit: requestUnit };
  if (allowed > requestedQuantity) {
    problems.push({
      field: 'planned_allocations',
      message: `planned_allocations add up to ${figures.allowed_quantity}, above the Requested Quantity ${figures.requested_quantity}`,
      code: 'ABOVE_REQUESTED_QUANTITY',
      ...figures,
    });
  }
  if (allowed < requestedQuantity && reason === null) {
    problems.push({
      field: 'reason',
      message: `reason is required when the Allowed Quantity ${figures.allowed_quantity} is below the Requested Quantity ${figures.requested_quantity}`,
      code: 'REQUIRED_BELOW_REQUESTED_QUANTITY',
      ...figures,
    });
  }
  return { allocations, problems };
};
