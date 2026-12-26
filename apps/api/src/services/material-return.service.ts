import pg from 'pg';
import { bangkokDate, isCalendarDate, normalizeLine, normalizeText } from './assignment.service.ts';
import { formatDecimal, SCALE, scaledOfStored } from './exact-decimal.ts';
import { joinIssueLine } from './material-issue-joins.ts';
import { issueLinesForReturn, type IssueLineForReturn } from './material-issue-read.service.ts';
import { materialRequestForIssue } from './material-request-issuable.ts';
import { lockedMaterialRequest, materialRequestStateOf, recordHistory, refuseStale } from './material-request.service.ts';
import { openingBalancesInEffectOf } from './opening-balance-read.service.ts';
import type { RefusalProblem, RefusalReason } from './refusal-reason.ts';
import { replacementsHoldingReturnLines, type NamedReplacement } from './replacement-read.service.ts';
import { requestableMaterialNamesOf } from './requestable-material-read.service.ts';
import { commitOnce, rollbackQuietly } from './retryable-write.ts';
import { refuseNewNegativeRunningBalance, voidChangeOf } from './negative-running-balance.ts';
import { refuseNegativeStock } from './negative-stock.ts';
import { NotFoundError, StaleBeforeConflictError } from './service-errors.ts';
import { recordStockMovement, reverseStockMovement, stockMovementsInEffectOf } from './stock-movements.ts';
import { lockedStockMaterialsForStock, stockMaterialUnitsOf, type StockMaterialUnit } from './stock-material-read.service.ts';
import { fingerprintQuantity, quantityIn, uuidOf } from './stock-line-input.ts';
import { ValidationError } from './validation-error.ts';

// F013-T1 (#333, #332): the Material Return (รับคืนวัสดุ) of a Material Request: material handed out on its Issue Lines
// that came back, each Return Line Usable (ใช้ต่อได้), which puts its Base Quantity back into Current Stock, or Unusable
// (ใช้ต่อไม่ได้), which moves no stock (MRT-01–MRT-05, Q2–Q6, Q21, Q25). It is recorded once, with no Draft, and fixed
// by voiding only (F013-T4, #336). It changes no Issued Quantity, Remaining-to-Issue or state (MRQ-38, MRQ-39).

// P8: the lengths of ผู้นำมาคืน and the note.
export const RETURNED_BY_NAME_MAX_LENGTH = 200;
export const RETURN_NOTE_MAX_LENGTH = 2000;

// One line as the write takes it: an Issue Line, Usable or not, the quantity that came back, a decimal string (#175 P1),
// and the Unit it came back in.
export interface ReturnLineInput {
  material_issue_line_id: string;
  is_usable: boolean;
  quantity: string;
  unit_id: string;
}

export interface RecordReturnInput {
  expected_version: number;
  return_date: string;
  returned_by_name?: string | null;
  note?: string | null;
  lines: ReturnLineInput[];
}

// F013-T3 (#335 R1): a line of a Material Return without a Material Request: a Stock Material, Usable or not, the
// quantity that came back, a decimal string, and the Unit it came back in.
export interface ReturnLineWithoutRequestInput {
  stock_material_id: string;
  is_usable: boolean;
  quantity: string;
  unit_id: string;
}

// F013-T3 (#335 R1): a Material Return without a Material Request, with its ที่มา (Q3).
export interface RecordReturnWithoutRequestInput {
  source_note?: string | null;
  return_date: string;
  returned_by_name?: string | null;
  note?: string | null;
  lines: ReturnLineWithoutRequestInput[];
}

// P8: the length of ที่มา.
export const SOURCE_NOTE_MAX_LENGTH = 200;

// What a recorded Material Return answers (R3).
export interface RecordedMaterialReturn {
  material_return_id: string;
  return_number: string;
}

// A Material Return that breaks rules read under its locks, every problem at once, in the shape of NOT_ISSUABLE
// (#333 SQ2), each with why as a code and its figures (#371 R1); nothing is written.
export class MaterialReturnNotReturnableError extends Error {
  statusCode = 409;
  code = 'NOT_RETURNABLE';
  problems: RefusalProblem[];

  constructor(problems: RefusalProblem[]) {
    super(`The Material Return cannot be saved: ${problems.map(({ message }) => message).join('; ')}`);
    this.name = 'MaterialReturnNotReturnableError';
    this.problems = problems;
  }
}

// F013-T4 (#336 R1): the void of a Material Return: the version the request read, a reason and the Return Lines it voids,
// or none for the whole Material Return.
export interface VoidReturnInput {
  expected_version: number;
  reason: string;
  line_ids?: string[];
  // F013-T9 (#342 R3): saves it although it makes a date below nothing.
  acknowledge_negative_running_balance?: boolean;
}

// P8: a void's reason is at most 2000 characters.
export const VOID_REASON_MAX_LENGTH = 2000;

// What a void answers: the Material Return and the version a later write expects.
export interface VoidedMaterialReturn {
  material_return_id: string;
  version: number;
}

// F013-T4 (#336 R6): a void of a Material Return voided as a whole, or naming a Return Line already voided, at the
// version it has (#332 P6).
export class MaterialReturnVoidedError extends Error {
  statusCode = 409;
  code = 'VOIDED';
  current_values: { version: number };
  expected_values: { version: number };

  constructor(message: string, version: number) {
    super(message);
    this.name = 'MaterialReturnVoidedError';
    this.current_values = { version };
    this.expected_values = { version };
  }
}

// F013-T5 (#337 R9, #332 P6): a void of Return Lines a later Replacement in effect replaces, naming each, lowest
// Replacement Number first; nothing is written.
export class HeldByLaterRecordError extends Error {
  statusCode = 409;
  code = 'HELD_BY_LATER_RECORD';
  held_by: NamedReplacement[];

  constructor(heldBy: NamedReplacement[]) {
    super(`The Material Return is held by later records: ${heldBy.map(({ replacement_number: number }) => `Replacement ${number}`).join(', ')}`);
    this.name = 'HeldByLaterRecordError';
    this.held_by = heldBy;
  }
}

// A Return Line as a void reads it, with the Requested Item of its Issue Line when it names one.
interface RecordedReturnLine {
  id: string;
  position: number;
  material_issue_line_id: string | null;
  requested_item_id: string | null;
  stock_material_id: string;
  is_usable: boolean;
  quantity: string;
  unit_id: string;
  base_unit_id: string;
  conversion_factor: string;
  base_quantity: string;
  request_unit_quantity: string | null;
  is_voided: boolean;
  stock_movement_id: string | null;
}

// An active Unit of a Stock Material as the return form offers it.
export interface ReturnContextUnit {
  unit_id: string;
  name: string;
  conversion_factor: string;
  whole_number_only: boolean;
  is_base: boolean;
}

// An Issue Line in effect as the return form lists it (R8).
export interface ReturnContextIssueLine {
  id: string;
  material_issue_id: string;
  issue_number: string;
  issue_date: string;
  requested_item_id: string;
  requestable_material_name: string;
  request_unit: { unit_id: string; name: string };
  stock_material: { id: string; name: string; is_active: boolean };
  quantity: string;
  unit: { unit_id: string; name: string };
  base_quantity: string;
  base_unit: { unit_id: string; name: string };
  request_unit_quantity: string;
  // In the Base Unit.
  returnable: string;
  // The Base Unit first, then by name.
  units: ReturnContextUnit[];
}

// What the return form reads (R8): the Material Request's version and today, which bounds the Material Return Date.
export interface ReturnContext {
  material_request_id: string;
  request_number: string;
  version: number;
  today: string;
  issue_lines: ReturnContextIssueLine[];
}

// A line once its own rules pass: what it stores, and the Stock Movement a Usable one adds.
interface ReturnableLine {
  position: number;
  issueLine: IssueLineForReturn;
  is_usable: boolean;
  quantity: string;
  unit_id: string;
  base_unit_id: string;
  conversion_factor: string;
  base_quantity: string;
  base_scaled: bigint;
  request_unit_quantity: string;
}

// A Return Line in the RECORDED entry of its Material Return, with the names read under the locks (R7).
interface ReturnLineFacts {
  line_id: string;
  position: number;
  material_issue_line_id: string;
  issue_number: string;
  is_usable: boolean;
  stock_material: { id: string; name: string };
  quantity: string;
  unit: { id: string; name: string };
  base_unit: { id: string; name: string };
  conversion_factor: string;
  base_quantity: string;
  request_unit_quantity: string;
  request_unit_conversion_factor: string;
}

// The header once read: the Material Return Date a calendar date, ผู้นำมาคืน one line and the note free text, each
// optional and stored as absent when blank (Q21, P8); a wrong one answers 400 (#333 SQ2).
const headerOf = (input: Pick<RecordReturnInput, 'return_date' | 'returned_by_name' | 'note'>) => {
  if (!isCalendarDate(input.return_date)) {
    throw new ValidationError('return_date must be a date (YYYY-MM-DD)', { field: 'return_date', code: 'NOT_A_DATE' });
  }
  return {
    return_date: input.return_date,
    returned_by_name: normalizeLine(input.returned_by_name, 'returned_by_name', RETURNED_BY_NAME_MAX_LENGTH),
    note: normalizeText(input.note, 'note', RETURN_NOTE_MAX_LENGTH, ''),
  };
};

const activeUnitsOf = (units: StockMaterialUnit[]): ReturnContextUnit[] =>
  units
    .filter(({ is_active: active }) => active)
    // An active Unit always has its Conversion Factor (0026).
    .map(({ unit_id, name, conversion_factor, whole_number_only, is_base }) => ({ unit_id, name, conversion_factor: conversion_factor!, whole_number_only, is_base }));

const usableWord = (isUsable: boolean): string => (isUsable ? 'Usable' : 'Unusable');

export class MaterialReturnService {
  private readonly db: pg.Pool | any;
  private readonly clock: () => Date;

  constructor(options: { db: pg.Pool | any; clock?: () => Date }) {
    this.db = options.db;
    this.clock = options.clock ?? (() => new Date());
  }

  /** The return form of the Material Request `requestId` (R8), its reads in one snapshot. */
  async context(requestId: string): Promise<ReturnContext> {
    const client: pg.PoolClient = await this.db.connect();
    try {
      await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const request = await materialRequestForIssue(client, requestId);
      if (request === null) {
        throw new NotFoundError('Material Request not found');
      }
      const lines = await issueLinesForReturn(client, requestId);
      const names = await requestableMaterialNamesOf(client, [...new Set(lines.map(({ requestable_material_id }) => requestable_material_id))]);
      const units = new Map<string, ReturnContextUnit[]>();
      for (const id of new Set(lines.map(({ stock_material }) => stock_material.id))) {
        units.set(id, activeUnitsOf(await stockMaterialUnitsOf(client, id)));
      }
      await client.query('COMMIT');
      return {
        material_request_id: requestId,
        request_number: request.request_number,
        version: request.version,
        today: bangkokDate(this.clock()),
        issue_lines: lines.map((line) => ({
          id: line.id,
          material_issue_id: line.material_issue_id,
          issue_number: line.issue_number,
          issue_date: line.issue_date,
          requested_item_id: line.requested_item_id,
          requestable_material_name: names.get(line.requestable_material_id)!,
          request_unit: line.request_unit,
          stock_material: line.stock_material,
          quantity: line.quantity,
          unit: line.unit,
          base_quantity: line.base_quantity,
          base_unit: line.base_unit,
          request_unit_quantity: line.request_unit_quantity,
          returnable: line.returnable,
          units: units.get(line.stock_material.id)!,
        })),
      };
    } catch (err) {
      await rollbackQuietly(client);
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Records a Material Return of the Material Request `requestId` by `actorId` (R3), and answers its id and Return
   * Number. It locks the Material Request row and checks its version, then the Stock Materials of the Issue Lines it
   * names FOR UPDATE in id order, then reads their Units, the Issue Lines and what came back of them in statements after
   * those locks (R7, P5). Every problem is refused at once with nothing written (#333 SQ2).
   */
  async record(actorId: string, requestId: string, input: RecordReturnInput, { retryToken }: { retryToken: string }): Promise<RecordedMaterialReturn> {
    const header = headerOf(input);
    const lines = input.lines.map((line, position) => ({
      position,
      material_issue_line_id: uuidOf(line.material_issue_line_id, `lines[${position}].material_issue_line_id`),
      is_usable: line.is_usable,
      quantity: line.quantity,
      unit_id: uuidOf(line.unit_id, `lines[${position}].unit_id`),
    }));
    const payload = {
      material_request_id: requestId,
      expected_version: input.expected_version,
      ...header,
      lines: lines.map(({ material_issue_line_id, is_usable, quantity, unit_id }) => ({ material_issue_line_id, is_usable, quantity: fingerprintQuantity(quantity), unit_id })),
    };
    return commitOnce(this.db, { actorId, operation: 'material-return:record', retryToken, payload, explicitContinuation: false }, async (client) => {
      const lockedRequest = await lockedMaterialRequest(client, requestId);
      if (!lockedRequest) {
        throw new NotFoundError('Material Request not found');
      }
      refuseStale({ version: lockedRequest.version, state: await materialRequestStateOf(client, requestId) }, input.expected_version);
      // The Stock Materials of the Issue Lines it names, locked before anything they decide is read (P5).
      const named = new Set(lines.map(({ material_issue_line_id: id }) => id));
      const stockMaterialIds = [
        ...new Set(
          (await issueLinesForReturn(client, requestId)).filter(({ id }) => named.has(id)).map(({ stock_material }) => stock_material.id)
        ),
      ].sort();
      const lockedStockMaterials = await lockedStockMaterialsForStock(client, stockMaterialIds);
      const units = new Map<string, StockMaterialUnit[]>();
      for (const id of lockedStockMaterials.keys()) {
        units.set(id, await stockMaterialUnitsOf(client, id, { locked: true }));
      }
      const issueLines = new Map((await issueLinesForReturn(client, requestId)).map((line) => [line.id, line]));
      const today = bangkokDate(this.clock());

      const problems: RefusalProblem[] = [];
      if (lines.length === 0) {
        problems.push({ field: 'lines', message: 'lines must hold at least one line', code: 'NO_LINE' });
      }
      if (header.return_date > today) {
        problems.push({ field: 'return_date', message: `return_date must not be after today (${today}, Asia/Bangkok)`, code: 'AFTER_TODAY', today });
      }
      // No earlier than the Issue Date of each Material Issue it names, once per Material Issue (Q6, MSL-07): keyed by
      // its id, in the order its lines first name it.
      const datedIssues = new Map<string, IssueLineForReturn>();
      for (const { material_issue_line_id: id } of lines) {
        const issueLine = issueLines.get(id);
        if (issueLine !== undefined) {
          datedIssues.set(issueLine.material_issue_id, issueLine);
        }
      }
      for (const [issueId, { issue_number: issueNumber, issue_date: issueDate }] of datedIssues) {
        if (header.return_date < issueDate) {
          problems.push({
            field: 'return_date',
            message: `return_date must not be before the Issue Date (${issueDate}) of Material Issue ${issueNumber}`,
            code: 'BEFORE_ISSUE_DATE',
            issue_date: issueDate,
            in_effect_material_issue: { material_issue_id: issueId, issue_number: issueNumber },
          });
        }
      }
      const seen = new Map<string, number>();
      const returnable: ReturnableLine[] = [];
      for (const line of lines) {
        const at = `lines[${line.position}]`;
        const refuse = (field: string, message: string, reason: RefusalReason) => problems.push({ field: `${at}.${field}`, message: `${at}.${field} ${message}`, ...reason });
        // An Issue Line in effect of this Material Request (MRT-02, #333 SQ4).
        const issueLine = issueLines.get(line.material_issue_line_id);
        if (issueLine === undefined) {
          refuse('material_issue_line_id', 'is not an Issue Line in effect of this Material Request', { code: 'UNKNOWN_ISSUE_LINE' });
          continue;
        }
        const pair = `${line.material_issue_line_id} ${line.is_usable}`;
        const repeated = seen.get(pair);
        if (repeated !== undefined) {
          const { id, name } = issueLine.stock_material;
          refuse('is_usable', `names the Issue Line of lines[${repeated}] as ${usableWord(line.is_usable)} again`, {
            code: 'REPEATED_ISSUE_LINE',
            repeated_line: repeated,
            stock_material: { id, name },
            issue_number: issueLine.issue_number,
            is_usable: line.is_usable,
          });
          continue;
        }
        seen.set(pair, line.position);
        // The Unit it came back in and every rule of the converter in it (#333 SQ3), then its Base Quantity exactly in
        // the Request Unit by the Issue Line's factor (Q25, #333 SQ1).
        const normalized = quantityIn(units.get(issueLine.stock_material.id)!, line, refuse);
        if (normalized === null) {
          continue;
        }
        const baseScaled = scaledOfStored(normalized.base_quantity);
        const requestFactor = scaledOfStored(issueLine.request_unit_conversion_factor);
        if ((baseScaled * SCALE) % requestFactor !== 0n) {
          refuse('quantity', `does not come out in the Request Unit (${issueLine.request_unit.name}) within four decimal places`, {
            code: 'NOT_EXACT_IN_REQUEST_UNIT',
            request_unit: issueLine.request_unit,
          });
          continue;
        }
        returnable.push({
          position: line.position,
          issueLine,
          is_usable: line.is_usable,
          quantity: normalized.original_quantity,
          unit_id: line.unit_id,
          base_unit_id: normalized.conversion_snapshot.base_unit_id,
          conversion_factor: normalized.conversion_snapshot.conversion_factor,
          base_quantity: normalized.base_quantity,
          base_scaled: baseScaled,
          request_unit_quantity: formatDecimal((baseScaled * SCALE) / requestFactor),
        });
      }
      problems.push(...beyondReturnable(returnable));
      if (problems.length > 0) {
        throw new MaterialReturnNotReturnableError(problems);
      }

      const recorded = await client.query(
        `INSERT INTO material_returns (material_request_id, return_date, returned_by_name, note, recorded_by) VALUES ($1, $2, $3, $4, $5)
         RETURNING id, return_number::text`,
        [requestId, header.return_date, header.returned_by_name, header.note, actorId]
      );
      const { id: returnId, return_number: returnNumber } = recorded.rows[0];
      const factLines: ReturnLineFacts[] = [];
      for (const line of returnable) {
        const stockMaterialId = line.issueLine.stock_material.id;
        const inserted = await client.query(
          `INSERT INTO material_return_lines (material_return_id, material_request_id, position, material_issue_line_id, stock_material_id, is_usable, quantity, unit_id,
                                              base_unit_id, conversion_factor, base_quantity, request_unit_quantity, request_unit_conversion_factor)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
           RETURNING id`,
          [
            returnId,
            requestId,
            line.position,
            line.issueLine.id,
            stockMaterialId,
            line.is_usable,
            line.quantity,
            line.unit_id,
            line.base_unit_id,
            line.conversion_factor,
            line.base_quantity,
            line.request_unit_quantity,
            line.issueLine.request_unit_conversion_factor,
          ]
        );
        const lineId: string = inserted.rows[0].id;
        // Only a Usable line puts stock back, on the Material Return Date (MRT-04, MRT-05, Q4).
        if (line.is_usable) {
          const movementId = await recordStockMovement(client, {
            stock_material_id: stockMaterialId,
            kind: 'MATERIAL_RETURN',
            material_return_line_id: lineId,
            effective_date: header.return_date,
            original_quantity: line.quantity,
            original_unit_id: line.unit_id,
            conversion_snapshot: { unit_id: line.unit_id, base_unit_id: line.base_unit_id, conversion_factor: line.conversion_factor },
            base_quantity: line.base_quantity,
            recorded_by: actorId,
          });
          await client.query('UPDATE material_return_lines SET stock_movement_id = $2 WHERE id = $1', [lineId, movementId]);
        }
        const unitNameOf = (unitId: string) => units.get(stockMaterialId)!.find(({ unit_id }) => unit_id === unitId)!.name;
        factLines.push({
          line_id: lineId,
          position: line.position,
          material_issue_line_id: line.issueLine.id,
          issue_number: line.issueLine.issue_number,
          is_usable: line.is_usable,
          stock_material: { id: stockMaterialId, name: lockedStockMaterials.get(stockMaterialId)! },
          quantity: line.quantity,
          unit: { id: line.unit_id, name: unitNameOf(line.unit_id) },
          base_unit: { id: line.base_unit_id, name: unitNameOf(line.base_unit_id) },
          conversion_factor: line.conversion_factor,
          base_quantity: line.base_quantity,
          request_unit_quantity: line.request_unit_quantity,
          request_unit_conversion_factor: line.issueLine.request_unit_conversion_factor,
        });
      }
      // Its history from version 1, with the names read under the Stock Material and Unit locks (#175 P6, R7).
      const facts = { return_number: returnNumber, material_request_id: requestId, ...header, lines: factLines };
      await client.query(`INSERT INTO material_return_history (material_return_id, version, kind, facts, recorded_by) VALUES ($1, 1, 'RECORDED', $2, $3)`, [
        returnId,
        JSON.stringify(facts),
        actorId,
      ]);
      // The Requested Items it brought material back for, in the order they first appear in its lines (R3, P9).
      await recordHistory(client, actorId, requestId, 'MATERIAL_RETURNED', [...new Set(returnable.map(({ issueLine }) => issueLine.requested_item_id))], null, null, returnId);
      return { material_return_id: returnId, return_number: returnNumber };
    });
  }

  /**
   * F013-T3 (#335): records a Material Return without a Material Request by `actorId`, for material handed out before
   * the system kept Material Issues, with its ที่มา and no cap (MRT-02, Q3), and answers its id and Return Number (R1).
   * It locks the Stock Materials its lines name FOR UPDATE in id order, then reads their Units and the Opening Balances
   * in effect in statements after that lock (R6, P5). Every problem is refused at once with nothing written (R2).
   */
  async recordWithoutRequest(actorId: string, input: RecordReturnWithoutRequestInput, { retryToken }: { retryToken: string }): Promise<RecordedMaterialReturn> {
    const header = headerOf(input);
    const sourceNote = normalizeLine(input.source_note, 'source_note', SOURCE_NOTE_MAX_LENGTH);
    const lines = input.lines.map((line, position) => ({
      position,
      stock_material_id: uuidOf(line.stock_material_id, `lines[${position}].stock_material_id`),
      is_usable: line.is_usable,
      quantity: line.quantity,
      unit_id: uuidOf(line.unit_id, `lines[${position}].unit_id`),
    }));
    // The same operation as a Material Return of a Material Request: a token reused across the two is a mismatch (R7).
    const payload = {
      material_request_id: null,
      source_note: sourceNote,
      ...header,
      lines: lines.map(({ stock_material_id, is_usable, quantity, unit_id }) => ({ stock_material_id, is_usable, quantity: fingerprintQuantity(quantity), unit_id })),
    };
    return commitOnce(this.db, { actorId, operation: 'material-return:record', retryToken, payload, explicitContinuation: false }, async (client) => {
      // The Stock Materials it names, locked before anything they decide is read (P5).
      const lockedStockMaterials = await lockedStockMaterialsForStock(client, [...new Set(lines.map(({ stock_material_id: id }) => id))].sort());
      const units = new Map<string, StockMaterialUnit[]>();
      for (const id of lockedStockMaterials.keys()) {
        units.set(id, await stockMaterialUnitsOf(client, id, { locked: true }));
      }
      const openingBalances = await openingBalancesInEffectOf(client, [...lockedStockMaterials.keys()]);
      const today = bangkokDate(this.clock());

      const problems: RefusalProblem[] = [];
      if (sourceNote === null) {
        problems.push({ field: 'source_note', message: 'source_note is required', code: 'REQUIRED' });
      }
      if (lines.length === 0) {
        problems.push({ field: 'lines', message: 'lines must hold at least one line', code: 'NO_LINE' });
      }
      if (header.return_date > today) {
        problems.push({ field: 'return_date', message: `return_date must not be after today (${today}, Asia/Bangkok)`, code: 'AFTER_TODAY', today });
      }
      // After the As-of Date of the Opening Balance in effect of each Stock Material it names, once per Stock Material, in
      // the order its lines first name it (Q6, R3).
      for (const id of new Set(lines.map(({ stock_material_id: named }) => named))) {
        const openingBalance = openingBalances.get(id);
        if (openingBalance !== undefined && header.return_date <= openingBalance.as_of_date) {
          problems.push({
            field: 'return_date',
            message: `return_date must be after the As-of Date (${openingBalance.as_of_date}) of Opening Balance ${openingBalance.opening_balance_number} of ${lockedStockMaterials.get(id)!}`,
            code: 'DATE_NOT_AFTER_OPENING_BALANCE',
            date_field: 'return_date',
            stock_material: { id, name: lockedStockMaterials.get(id)! },
            in_effect_opening_balance: openingBalance,
          });
        }
      }
      const seen = new Map<string, number>();
      const taken: (Omit<ReturnableLine, 'issueLine' | 'request_unit_quantity'> & { stock_material_id: string })[] = [];
      for (const line of lines) {
        const at = `lines[${line.position}]`;
        const refuse = (field: string, message: string, reason: RefusalReason) => problems.push({ field: `${at}.${field}`, message: `${at}.${field} ${message}`, ...reason });
        // Any Stock Material, Inactive ones included (MC-14, Q12).
        const name = lockedStockMaterials.get(line.stock_material_id);
        if (name === undefined) {
          refuse('stock_material_id', 'is not a Stock Material', { code: 'UNKNOWN_STOCK_MATERIAL' });
          continue;
        }
        const pair = `${line.stock_material_id} ${line.is_usable}`;
        const repeated = seen.get(pair);
        if (repeated !== undefined) {
          refuse('is_usable', `names the Stock Material of lines[${repeated}] as ${usableWord(line.is_usable)} again`, {
            code: 'REPEATED_RETURNED_STOCK_MATERIAL',
            repeated_line: repeated,
            stock_material: { id: line.stock_material_id, name },
            is_usable: line.is_usable,
          });
          continue;
        }
        seen.set(pair, line.position);
        const normalized = quantityIn(units.get(line.stock_material_id)!, line, refuse);
        if (normalized === null) {
          continue;
        }
        taken.push({
          position: line.position,
          stock_material_id: line.stock_material_id,
          is_usable: line.is_usable,
          quantity: normalized.original_quantity,
          unit_id: line.unit_id,
          base_unit_id: normalized.conversion_snapshot.base_unit_id,
          conversion_factor: normalized.conversion_snapshot.conversion_factor,
          base_quantity: normalized.base_quantity,
          base_scaled: scaledOfStored(normalized.base_quantity),
        });
      }
      if (problems.length > 0) {
        throw new MaterialReturnNotReturnableError(problems);
      }

      const recorded = await client.query(
        `INSERT INTO material_returns (source_note, return_date, returned_by_name, note, recorded_by) VALUES ($1, $2, $3, $4, $5)
         RETURNING id, return_number::text`,
        [sourceNote, header.return_date, header.returned_by_name, header.note, actorId]
      );
      const { id: returnId, return_number: returnNumber } = recorded.rows[0];
      const factLines: Record<string, unknown>[] = [];
      for (const line of taken) {
        const inserted = await client.query(
          `INSERT INTO material_return_lines (material_return_id, position, stock_material_id, is_usable, quantity, unit_id, base_unit_id, conversion_factor, base_quantity)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           RETURNING id`,
          [returnId, line.position, line.stock_material_id, line.is_usable, line.quantity, line.unit_id, line.base_unit_id, line.conversion_factor, line.base_quantity]
        );
        const lineId: string = inserted.rows[0].id;
        // Only a Usable line puts stock back, on the Material Return Date (MRT-04, MRT-05, Q4).
        if (line.is_usable) {
          const movementId = await recordStockMovement(client, {
            stock_material_id: line.stock_material_id,
            kind: 'MATERIAL_RETURN',
            material_return_line_id: lineId,
            effective_date: header.return_date,
            original_quantity: line.quantity,
            original_unit_id: line.unit_id,
            conversion_snapshot: { unit_id: line.unit_id, base_unit_id: line.base_unit_id, conversion_factor: line.conversion_factor },
            base_quantity: line.base_quantity,
            recorded_by: actorId,
          });
          await client.query('UPDATE material_return_lines SET stock_movement_id = $2 WHERE id = $1', [lineId, movementId]);
        }
        const unitNameOf = (unitId: string) => units.get(line.stock_material_id)!.find(({ unit_id }) => unit_id === unitId)!.name;
        factLines.push({
          line_id: lineId,
          position: line.position,
          is_usable: line.is_usable,
          stock_material: { id: line.stock_material_id, name: lockedStockMaterials.get(line.stock_material_id)! },
          quantity: line.quantity,
          unit: { id: line.unit_id, name: unitNameOf(line.unit_id) },
          base_unit: { id: line.base_unit_id, name: unitNameOf(line.base_unit_id) },
          conversion_factor: line.conversion_factor,
          base_quantity: line.base_quantity,
        });
      }
      // Its history from version 1, with the names read under the Stock Material and Unit locks (#175 P6, R5). No
      // Material Request is named or changed (R5).
      const facts = { return_number: returnNumber, material_request_id: null, source_note: sourceNote, ...header, lines: factLines };
      await client.query(`INSERT INTO material_return_history (material_return_id, version, kind, facts, recorded_by) VALUES ($1, 1, 'RECORDED', $2, $3)`, [
        returnId,
        JSON.stringify(facts),
        actorId,
      ]);
      return { material_return_id: returnId, return_number: returnNumber };
    });
  }

  /**
   * F013-T4 (#336): voids (ยกเลิกรายการ) the Return Lines `input.line_ids` of the Material Return `id`, or every line in
   * effect when it names none, by `actorId` with a reason (R1–R3, Q6). Naming every line in effect voids the Material
   * Return as a whole (SQ1). It locks the Material Return FOR UPDATE and checks its version, then its Material Request
   * when it has one, then the Stock Materials of the lines it voids FOR UPDATE in id order, and reads their Units and
   * today's Current Stock in statements after those locks (P5). Each voided Usable line gets a Reversal of its Stock
   * Movement, refused when today's Current Stock would end below nothing (R4, R5); an Unusable line moves none. Both
   * histories record the void (R8).
   */
  async void(actorId: string, id: string, input: VoidReturnInput, { retryToken }: { retryToken: string }): Promise<VoidedMaterialReturn> {
    const reason = normalizeText(input.reason, 'reason', VOID_REASON_MAX_LENGTH, '');
    if (reason === null) {
      throw new ValidationError('reason must not be blank');
    }
    const named = new Map<string, number>();
    const lineIds = (input.line_ids ?? []).map((value, index) => {
      const lineId = uuidOf(value, `line_ids[${index}]`);
      if (named.has(lineId)) {
        throw new ValidationError(`line_ids[${index}] repeats line_ids[${named.get(lineId)}]`);
      }
      named.set(lineId, index);
      return lineId;
    });
    const payload = { material_return_id: id, expected_version: input.expected_version, reason, line_ids: lineIds };
    // F013-T9 (#342 R5): the acknowledgement is part of what the retry token carries.
    const acknowledged = input.acknowledge_negative_running_balance === true;
    return commitOnce(this.db, { actorId, operation: 'material-return:void', retryToken, payload, explicitContinuation: acknowledged }, async (client) => {
      const locked = (await client.query('SELECT version, is_voided, material_request_id, return_number::text AS return_number FROM material_returns WHERE id = $1 FOR UPDATE', [id])).rows[0];
      if (locked === undefined) {
        throw new NotFoundError('Material Return not found');
      }
      if (locked.version !== input.expected_version) {
        throw new StaleBeforeConflictError('The Material Return changed since it was read', { version: locked.version }, { version: input.expected_version });
      }
      if (locked.is_voided) {
        throw new MaterialReturnVoidedError('The Material Return is voided: it cannot be voided again', locked.version);
      }
      const requestId: string | null = locked.material_request_id;
      if (requestId !== null) {
        await lockedMaterialRequest(client, requestId);
      }
      const lines: RecordedReturnLine[] = (
        await client.query(
          `SELECT l.id, l.position, l.material_issue_line_id, il.requested_item_id, l.stock_material_id, l.is_usable, trim_scale(l.quantity)::text AS quantity, l.unit_id,
                  l.base_unit_id, trim_scale(l.conversion_factor)::text AS conversion_factor, trim_scale(l.base_quantity)::text AS base_quantity,
                  trim_scale(l.request_unit_quantity)::text AS request_unit_quantity, l.is_voided, l.stock_movement_id
           FROM material_return_lines l
           ${joinIssueLine('il', 'l.material_issue_line_id')}
           WHERE l.material_return_id = $1
           ORDER BY l.position`,
          [id]
        )
      ).rows;
      const inEffect = lines.filter(({ is_voided: voided }) => !voided);
      const byId = new Map(lines.map((line) => [line.id, line]));
      lineIds.forEach((lineId, index) => {
        if (!byId.has(lineId)) {
          throw new ValidationError(`line_ids[${index}] is not a Return Line of this Material Return`);
        }
      });
      lineIds.forEach((lineId, index) => {
        if (byId.get(lineId)!.is_voided) {
          throw new MaterialReturnVoidedError(`line_ids[${index}] is a voided Return Line: it cannot be voided again`, locked.version);
        }
      });
      const voiding = lineIds.length === 0 ? inEffect : inEffect.filter(({ id: lineId }) => named.has(lineId));
      const whole = voiding.length === inEffect.length;
      // F013-T5 (#337 R9): a Replacement in effect stands on an Unusable line it would void; read under the Material
      // Request lock a Replacement takes too (P5).
      const heldBy = await replacementsHoldingReturnLines(
        client,
        voiding.map(({ id: lineId }) => lineId)
      );
      if (heldBy.length > 0) {
        throw new HeldByLaterRecordError(heldBy);
      }

      // The Stock Materials of the lines it voids, Usable or not, locked before anything they decide is read (P5).
      const stockMaterialIds = [...new Set(voiding.map(({ stock_material_id: materialId }) => materialId))].sort();
      const names = await lockedStockMaterialsForStock(client, stockMaterialIds);
      const units = new Map<string, StockMaterialUnit[]>();
      for (const materialId of names.keys()) {
        units.set(materialId, await stockMaterialUnitsOf(client, materialId, { locked: true }));
      }
      const usable = voiding.filter(({ is_usable: isUsable }) => isUsable);
      const movements = await stockMovementsInEffectOf(
        client,
        usable.map(({ stock_movement_id: movementId }) => movementId!)
      );
      // Today's Current Stock of each, read under that lock, must not end below nothing (R5).
      await refuseNegativeStock(
        client,
        { reversed: usable.map((line) => ({ stock_material_id: line.stock_material_id, base_quantity: movements.get(line.stock_movement_id!)!.base_quantity })), recorded: [] },
        units
      );
      // F013-T9 (#342 R4): and no date newly below nothing without the acknowledgement.
      await refuseNewNegativeRunningBalance(client, stockMaterialIds, voidChangeOf(usable), acknowledged);

      for (const { stock_movement_id: movementId } of usable) {
        await reverseStockMovement(client, movementId!, actorId);
      }
      await client.query('UPDATE material_return_lines SET stock_movement_id = NULL, is_voided = true WHERE id = ANY($1::uuid[])', [voiding.map(({ id: lineId }) => lineId)]);
      const { version } = (await client.query('UPDATE material_returns SET version = version + 1, is_voided = $2 WHERE id = $1 RETURNING version', [id, whole])).rows[0];
      // Each line it voids with the names as they are now, read under the Stock Material and Unit locks (#175 P6, R8).
      const unitOf = (materialId: string, unitId: string) => ({ id: unitId, name: units.get(materialId)!.find(({ unit_id }) => unit_id === unitId)!.name });
      const facts = {
        return_number: locked.return_number,
        lines: voiding.map((line) => ({
          line_id: line.id,
          position: line.position,
          material_issue_line_id: line.material_issue_line_id,
          is_usable: line.is_usable,
          stock_material: { id: line.stock_material_id, name: names.get(line.stock_material_id)! },
          quantity: line.quantity,
          unit: unitOf(line.stock_material_id, line.unit_id),
          base_unit: unitOf(line.stock_material_id, line.base_unit_id),
          conversion_factor: line.conversion_factor,
          base_quantity: line.base_quantity,
          request_unit_quantity: line.request_unit_quantity,
        })),
      };
      await client.query(`INSERT INTO material_return_history (material_return_id, version, kind, facts, reason, recorded_by) VALUES ($1, $2, 'VOIDED', $3, $4, $5)`, [
        id,
        version,
        JSON.stringify(facts),
        reason,
        actorId,
      ]);
      // The Requested Items of the lines it voids, in the order they first appear in them (R8, P9).
      if (requestId !== null) {
        await recordHistory(client, actorId, requestId, 'MATERIAL_RETURN_VOIDED', [...new Set(voiding.map(({ requested_item_id: itemId }) => itemId!))], null, null, id);
      }
      return { material_return_id: id, version };
    });
  }
}

// Per Issue Line, its lines together, Usable and Unusable, above its returnable in the Base Unit: a problem on each of
// them, carrying the Issue Line and its returnable (MRT-02, Q4). Exactly equal is accepted.
const beyondReturnable = (lines: ReturnableLine[]): RefusalProblem[] => {
  const totals = new Map<string, bigint>();
  for (const { issueLine, base_scaled: baseScaled } of lines) {
    totals.set(issueLine.id, (totals.get(issueLine.id) ?? 0n) + baseScaled);
  }
  return lines
    .filter(({ issueLine }) => totals.get(issueLine.id)! > scaledOfStored(issueLine.returnable))
    .map(({ position, issueLine }) => ({
      field: `lines[${position}].quantity`,
      message: `lines[${position}].quantity takes its Issue Line of Material Issue ${issueLine.issue_number} beyond its returnable of ${issueLine.returnable} ${issueLine.base_unit.name}`,
      code: 'ABOVE_RETURNABLE',
      material_issue_line_id: issueLine.id,
      returnable: issueLine.returnable,
      base_unit: issueLine.base_unit,
    }));
};
