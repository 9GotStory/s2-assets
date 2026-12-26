import pg from 'pg';
import { bangkokDate, isCalendarDate, normalizeLine, normalizeText } from './assignment.service.ts';
import { normalizeQuantity } from './base-quantity.ts';
import { formatDecimal, SCALE, scaledOfStored } from './exact-decimal.ts';
import { lockedMaterialRequest, materialRequestStateOf, recordHistory, refuseStale } from './material-request.service.ts';
import { materialRequestForIssue } from './material-request-issuable.ts';
import { materialReturnForReplacement, type ReturnLineForReplacement } from './material-return-read.service.ts';
import { refuseNewNegativeRunningBalance } from './negative-running-balance.ts';
import { refuseNegativeStock } from './negative-stock.ts';
import { openingBalancesInEffectOf } from './opening-balance-read.service.ts';
import type { RefusalProblem, RefusalReason } from './refusal-reason.ts';
import { requestableMaterialForDecision, type RequestableMaterialForDecision } from './requestable-material-for-decision.ts';
import { requestableMaterialNamesOf } from './requestable-material-read.service.ts';
import { commitOnce, rollbackQuietly } from './retryable-write.ts';
import { NotFoundError, StaleBeforeConflictError } from './service-errors.ts';
import { recordStockMovement, reverseStockMovement } from './stock-movements.ts';
import {
  lockedStockMaterialsForStock,
  stockFiguresOfStockMaterials,
  stockMaterialSummariesOf,
  stockMaterialUnitsOf,
  type StockMaterialUnit,
} from './stock-material-read.service.ts';
import { fingerprintQuantity, QUANTITY_REFUSALS, uuidOf } from './stock-line-input.ts';
import { ValidationError } from './validation-error.ts';

// F013-T5 (#337, #332): the Replacement (จ่ายทดแทน): material handed out, with a reason, in place of what came back
// Unusable (ใช้ต่อไม่ได้) on Return Lines of a Material Return of a Material Request, never more than came back and was
// not yet replaced, in the Stock Material that came back or a current Compatible Stock Material of the Requested Item
// (MRQ-40, Q7, Q16, Q20, Q21, Q25; ADR 0007; start decision SQ1–SQ8, comment 7676604337). It takes stock out, is counted
// apart as ทดแทนแล้ว and changes no Allowed Quantity, Issued Quantity, Remaining-to-Issue or state. It is recorded once,
// with no Draft, and fixed by voiding only (Q16).

// P8: the lengths of ผู้รับวัสดุ, the reason and the note.
export const RECIPIENT_NAME_MAX_LENGTH = 200;
export const REPLACEMENT_REASON_MAX_LENGTH = 2000;
export const REPLACEMENT_NOTE_MAX_LENGTH = 2000;

// One line as the write takes it (R1): the Unusable Return Line it replaces, the Stock Material handed out in its place,
// the quantity, a decimal string (#175 P1), and the Unit it was handed out in.
export interface ReplacementLineInput {
  material_return_line_id: string;
  stock_material_id: string;
  quantity: string;
  unit_id: string;
}

export interface RecordReplacementInput {
  expected_version: number;
  replacement_date: string;
  recipient_name?: string | null;
  reason?: string | null;
  note?: string | null;
  lines: ReplacementLineInput[];
  // F013-T9 (#342 R3): saves it although it makes a date below nothing.
  acknowledge_negative_running_balance?: boolean;
}

// What a recorded Replacement answers (R1).
export interface RecordedReplacement {
  replacement_id: string;
  replacement_number: string;
}

// A Replacement that breaks rules read under its locks, every problem at once, in the shape of NOT_RETURNABLE (SQ2);
// nothing is written.
export class ReplacementNotReplaceableError extends Error {
  statusCode = 409;
  code = 'NOT_REPLACEABLE';
  problems: RefusalProblem[];

  constructor(problems: RefusalProblem[]) {
    super(`The Replacement cannot be saved: ${problems.map(({ message }) => message).join('; ')}`);
    this.name = 'ReplacementNotReplaceableError';
    this.problems = problems;
  }
}

// R8: the void of a Replacement: the version the request read, a reason and the Replacement Lines it voids, or none for
// the whole Replacement.
export interface VoidReplacementInput {
  expected_version: number;
  reason: string;
  line_ids?: string[];
  // F013-T9 (#342 R3, R5): taken as on every write that takes stock out or takes back what added it; a void of a
  // Replacement only gives stock back, so it makes no date below nothing and is never refused for one.
  acknowledge_negative_running_balance?: boolean;
}

// What a void answers: the Replacement and the version a later write expects.
export interface VoidedReplacement {
  replacement_id: string;
  version: number;
}

// R8: a void of a Replacement voided as a whole, or naming a Replacement Line already voided, at the version it has.
export class ReplacementVoidedError extends Error {
  statusCode = 409;
  code = 'VOIDED';
  current_values: { version: number };
  expected_values: { version: number };

  constructor(message: string, version: number) {
    super(message);
    this.name = 'ReplacementVoidedError';
    this.current_values = { version };
    this.expected_values = { version };
  }
}

// An active Unit of a Stock Material as the form offers it.
export interface ReplacementContextUnit {
  unit_id: string;
  name: string;
  conversion_factor: string;
  whole_number_only: boolean;
  is_base: boolean;
}

// A Stock Material the form offers for a Return Line (R7): the one that came back first, then the current Compatible
// Stock Materials by name; with its Current Stock in its Base Unit, null before any Stock Movement.
export interface ReplacementContextStockMaterial {
  id: string;
  name: string;
  is_active: boolean;
  is_returned: boolean;
  current_stock: string | null;
  base_unit: { unit_id: string; name: string };
  // The Base Unit first, then by name.
  units: ReplacementContextUnit[];
}

// An Unusable Return Line in effect as the form lists it (R7).
export interface ReplacementContextLine {
  id: string;
  position: number;
  requested_item_id: string;
  requestable_material_name: string;
  request_unit: { unit_id: string; name: string };
  returned_stock_material: { id: string; name: string; is_active: boolean };
  quantity: string;
  unit: { unit_id: string; name: string };
  request_unit_quantity: string;
  replaceable: string;
  stock_materials: ReplacementContextStockMaterial[];
}

// What the form reads (R7): the Material Request's version a write expects (SQ1), today, which bounds the Replacement
// Date, and the Material Return; no line for a Material Return without a Material Request or voided.
export interface ReplacementContext {
  material_return_id: string;
  return_number: string;
  return_date: string;
  material_request_id: string | null;
  request_number: string | null;
  version: number | null;
  is_voided: boolean;
  today: string;
  lines: ReplacementContextLine[];
}

// A line once its own rules pass: what it stores and the Stock Movement it adds.
interface ReplaceableLine {
  position: number;
  returnLine: ReturnLineForReplacement;
  stock_material_id: string;
  quantity: string;
  unit_id: string;
  base_unit_id: string;
  conversion_factor: string;
  base_quantity: string;
  request_unit_quantity: string;
  request_unit_conversion_factor: string;
  scaled: bigint;
}

// A Replacement Line as a void reads it.
interface RecordedReplacementLine {
  id: string;
  position: number;
  material_return_line_id: string;
  stock_material_id: string;
  quantity: string;
  unit_id: string;
  base_unit_id: string;
  conversion_factor: string;
  base_quantity: string;
  request_unit_quantity: string;
  is_voided: boolean;
  stock_movement_id: string | null;
}

// A Replacement Line as its history names it, with the Stock Material and Unit names read under their locks (#175 P6,
// R6, R8): `stockMaterialNames` by Stock Material, `units` by Stock Material.
const lineFacts = (
  line: Omit<RecordedReplacementLine, 'is_voided' | 'stock_movement_id'>,
  stockMaterialNames: Map<string, string>,
  units: Map<string, StockMaterialUnit[]>
): Record<string, unknown> => {
  const unitOf = (unitId: string) => ({ id: unitId, name: units.get(line.stock_material_id)!.find(({ unit_id }) => unit_id === unitId)!.name });
  return {
    line_id: line.id,
    position: line.position,
    material_return_line_id: line.material_return_line_id,
    stock_material: { id: line.stock_material_id, name: stockMaterialNames.get(line.stock_material_id)! },
    quantity: line.quantity,
    unit: unitOf(line.unit_id),
    base_unit: unitOf(line.base_unit_id),
    conversion_factor: line.conversion_factor,
    base_quantity: line.base_quantity,
    request_unit_quantity: line.request_unit_quantity,
  };
};

const activeUnitsOf = (units: StockMaterialUnit[]): ReplacementContextUnit[] =>
  units
    .filter(({ is_active: active }) => active)
    // An active Unit always has its Conversion Factor (0026).
    .map(({ unit_id, name, conversion_factor, whole_number_only, is_base }) => ({ unit_id, name, conversion_factor: conversion_factor!, whole_number_only, is_base }));

// The Replacement Lines of the write naming one Return Line, across Stock Materials, above its Replaceable in the Request
// Unit: a problem on each of them, carrying the Return Line and its Replaceable (R3). Exactly equal is accepted.
const beyondReplaceable = (lines: ReplaceableLine[]): RefusalProblem[] => {
  const totals = new Map<string, bigint>();
  for (const { returnLine, scaled } of lines) {
    totals.set(returnLine.id, (totals.get(returnLine.id) ?? 0n) + scaled);
  }
  return lines
    .filter(({ returnLine }) => totals.get(returnLine.id)! > scaledOfStored(returnLine.replaceable))
    .map(({ position, returnLine }) => ({
      field: `lines[${position}].quantity`,
      message: `lines[${position}].quantity takes its Return Line at position ${returnLine.position} beyond its replaceable of ${returnLine.replaceable} ${returnLine.request_unit.name}`,
      code: 'ABOVE_REPLACEABLE',
      material_return_line_id: returnLine.id,
      replaceable: returnLine.replaceable,
      request_unit: returnLine.request_unit,
    }));
};

export class ReplacementService {
  private readonly db: pg.Pool | any;
  private readonly clock: () => Date;

  constructor(options: { db: pg.Pool | any; clock?: () => Date }) {
    this.db = options.db;
    this.clock = options.clock ?? (() => new Date());
  }

  /** The Replacement form of the Material Return `returnId` (R7), its reads in one snapshot. */
  async context(returnId: string): Promise<ReplacementContext> {
    const client: pg.PoolClient = await this.db.connect();
    try {
      await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const materialReturn = await materialReturnForReplacement(client, returnId);
      if (materialReturn === undefined) {
        throw new NotFoundError('Material Return not found');
      }
      const requestId = materialReturn.material_request_id;
      const request = requestId === null ? null : await materialRequestForIssue(client, requestId);
      // A voided Material Return has every line voided (#336 R2), so it offers none.
      const offered = materialReturn.lines.filter(({ is_usable: usable, is_voided: voided }) => !usable && !voided);
      const requestables = new Map<string, RequestableMaterialForDecision>();
      for (const id of new Set(offered.map(({ requestable_material_id: requestable }) => requestable))) {
        requestables.set(id, await requestableMaterialForDecision(client, id));
      }
      const names = await requestableMaterialNamesOf(client, [...requestables.keys()]);
      const stockMaterialIds = [
        ...new Set(offered.flatMap(({ stock_material, requestable_material_id: requestable }) => [stock_material.id, ...requestables.get(requestable)!.compatible_stock_material_ids])),
      ];
      // By name, as the Stock Material list orders them.
      const summaries = new Map<string, Omit<ReplacementContextStockMaterial, 'is_returned'>>();
      const figures = await stockFiguresOfStockMaterials(client, stockMaterialIds);
      for (const { stock_material_id: id, name, is_active, units } of await stockMaterialSummariesOf(client, stockMaterialIds)) {
        const base = units.find(({ is_base: isBase }) => isBase)!;
        summaries.set(id, {
          id,
          name,
          is_active,
          // null with no Stock Movement.
          current_stock: figures.get(id)!.current_stock,
          base_unit: { unit_id: base.unit_id, name: base.name },
          units: activeUnitsOf(units),
        });
      }
      await client.query('COMMIT');
      return {
        material_return_id: materialReturn.id,
        return_number: materialReturn.return_number,
        return_date: materialReturn.return_date,
        material_request_id: requestId,
        request_number: request?.request_number ?? null,
        version: request?.version ?? null,
        is_voided: materialReturn.is_voided,
        today: bangkokDate(this.clock()),
        lines: offered.map((line) => {
          const returned = line.stock_material.id;
          const current = requestables.get(line.requestable_material_id)!.compatible_stock_material_ids;
          const compatible = [...summaries.values()].filter(({ id }) => id !== returned && current.includes(id));
          return {
            id: line.id,
            position: line.position,
            requested_item_id: line.requested_item_id,
            requestable_material_name: names.get(line.requestable_material_id)!,
            request_unit: line.request_unit,
            returned_stock_material: line.stock_material,
            quantity: line.quantity,
            unit: line.unit,
            request_unit_quantity: line.request_unit_quantity,
            replaceable: line.replaceable,
            stock_materials: [{ ...summaries.get(returned)!, is_returned: true }, ...compatible.map((summary) => ({ ...summary, is_returned: false }))],
          };
        }),
      };
    } catch (err) {
      await rollbackQuietly(client);
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Records a Replacement from the Material Return `returnId` by `actorId` (R1), and answers its id and Replacement
   * Number. It takes the Material Return FOR SHARE, then locks the Material Request row and checks its version (SQ1), then the Requestable Materials of the Return
   * Lines it names FOR SHARE and the Stock Materials FOR UPDATE, each in id order, and reads every rule in statements after
   * those locks (P5). Every problem is refused at once with nothing written (SQ2); then today's Current Stock (R4).
   */
  async record(actorId: string, returnId: string, input: RecordReplacementInput, { retryToken }: { retryToken: string }): Promise<RecordedReplacement> {
    if (!isCalendarDate(input.replacement_date)) {
      throw new ValidationError('replacement_date must be a date (YYYY-MM-DD)', { field: 'replacement_date', code: 'NOT_A_DATE' });
    }
    const header = {
      replacement_date: input.replacement_date,
      recipient_name: normalizeLine(input.recipient_name, 'recipient_name', RECIPIENT_NAME_MAX_LENGTH),
      reason: normalizeText(input.reason, 'reason', REPLACEMENT_REASON_MAX_LENGTH, ''),
      note: normalizeText(input.note, 'note', REPLACEMENT_NOTE_MAX_LENGTH, ''),
    };
    const lines = input.lines.map((line, position) => ({
      position,
      material_return_line_id: uuidOf(line.material_return_line_id, `lines[${position}].material_return_line_id`),
      stock_material_id: uuidOf(line.stock_material_id, `lines[${position}].stock_material_id`),
      quantity: line.quantity,
      unit_id: uuidOf(line.unit_id, `lines[${position}].unit_id`),
    }));
    const payload = {
      material_return_id: returnId,
      expected_version: input.expected_version,
      ...header,
      lines: lines.map(({ material_return_line_id, stock_material_id, quantity, unit_id }) => ({ material_return_line_id, stock_material_id, quantity: fingerprintQuantity(quantity), unit_id })),
    };
    // F013-T9 (#342 R5): the acknowledgement is part of what the retry token carries.
    const acknowledged = input.acknowledge_negative_running_balance === true;
    return commitOnce(this.db, { actorId, operation: 'replacement:record', retryToken, payload, explicitContinuation: acknowledged }, async (client) => {
      // The Material Return FOR SHARE before its Material Request, as a Material Return void locks them: the Replacement's
      // foreign key would otherwise wait on a void that waits on the Material Request it holds (L17).
      const found = await materialReturnForReplacement(client, returnId, { locked: true });
      if (found === undefined) {
        throw new NotFoundError('Material Return not found');
      }
      // Only a Material Return of a Material Request is replaced (Q20); one without never gains one.
      const requestId = found.material_request_id;
      if (requestId === null) {
        throw new ReplacementNotReplaceableError([
          { field: 'material_return_id', message: `Material Return ${found.return_number} has no Material Request: nothing is replaced from it`, code: 'MATERIAL_RETURN_WITHOUT_REQUEST' },
        ]);
      }
      const lockedRequest = await lockedMaterialRequest(client, requestId);
      refuseStale({ version: lockedRequest!.version, state: await materialRequestStateOf(client, requestId) }, input.expected_version);
      // The Material Return and its lines as a void leaves them, read after the Material Request lock it takes too (P5).
      const materialReturn = (await materialReturnForReplacement(client, returnId))!;
      const returnLines = new Map(materialReturn.lines.map((line) => [line.id, line]));
      const named = lines.map(({ material_return_line_id: id }) => returnLines.get(id)).filter((line) => line !== undefined);
      const requestables = new Map<string, RequestableMaterialForDecision>();
      for (const id of [...new Set(named.map(({ requestable_material_id: requestable }) => requestable))].sort()) {
        requestables.set(id, await requestableMaterialForDecision(client, id, { locked: true }));
      }
      const lockedStockMaterials = await lockedStockMaterialsForStock(client, [...new Set(lines.map(({ stock_material_id: id }) => id))].sort());
      const units = new Map<string, StockMaterialUnit[]>();
      for (const id of lockedStockMaterials.keys()) {
        units.set(id, await stockMaterialUnitsOf(client, id, { locked: true }));
      }
      const openingBalances = await openingBalancesInEffectOf(client, [...lockedStockMaterials.keys()]);
      const today = bangkokDate(this.clock());

      const problems: RefusalProblem[] = [];
      if (materialReturn.is_voided) {
        problems.push({ field: 'material_return_id', message: `Material Return ${materialReturn.return_number} is voided: nothing is replaced from it`, code: 'MATERIAL_RETURN_VOIDED' });
      }
      if (lines.length === 0) {
        problems.push({ field: 'lines', message: 'lines must hold at least one line', code: 'NO_LINE' });
      }
      if (header.reason === null) {
        problems.push({ field: 'reason', message: 'reason is required', code: 'REQUIRED' });
      }
      if (header.replacement_date > today) {
        problems.push({ field: 'replacement_date', message: `replacement_date must not be after today (${today}, Asia/Bangkok)`, code: 'AFTER_TODAY', today });
      }
      if (header.replacement_date < materialReturn.return_date) {
        problems.push({
          field: 'replacement_date',
          message: `replacement_date must not be before the Material Return Date (${materialReturn.return_date}) of Material Return ${materialReturn.return_number}`,
          code: 'BEFORE_RETURN_DATE',
          return_date: materialReturn.return_date,
        });
      }
      const replaceable: ReplaceableLine[] = [];
      for (const line of lines) {
        const at = `lines[${line.position}]`;
        const refuse = (field: string, message: string, reason: RefusalReason) => problems.push({ field: `${at}.${field}`, message: `${at}.${field} ${message}`, ...reason });
        // An Unusable Return Line in effect of this Material Return (Q7, MRQ-39).
        const returnLine = returnLines.get(line.material_return_line_id);
        if (returnLine === undefined) {
          refuse('material_return_line_id', 'is not a Return Line of this Material Return', { code: 'UNKNOWN_RETURN_LINE' });
          continue;
        }
        if (returnLine.is_usable) {
          refuse('material_return_line_id', 'is a Usable Return Line: only what came back Unusable is replaced', { code: 'USABLE_RETURN_LINE' });
          continue;
        }
        if (returnLine.is_voided) {
          refuse('material_return_line_id', 'is a voided Return Line', { code: 'VOIDED_RETURN_LINE' });
          continue;
        }
        // The Stock Material that came back, or a current Compatible Stock Material of its Requestable Material, Inactive
        // or not (Q7).
        const requestable = requestables.get(returnLine.requestable_material_id)!;
        if (line.stock_material_id !== returnLine.stock_material.id && !requestable.compatible_stock_material_ids.includes(line.stock_material_id)) {
          refuse('stock_material_id', 'is neither the Stock Material that came back nor a current Compatible Stock Material of the Requestable Material', {
            code: 'NEITHER_RETURNED_NOR_COMPATIBLE_STOCK_MATERIAL',
          });
          continue;
        }
        const name = lockedStockMaterials.get(line.stock_material_id)!;
        // After the As-of Date of its Opening Balance in effect (SQ3).
        const openingBalance = openingBalances.get(line.stock_material_id);
        if (openingBalance !== undefined && header.replacement_date <= openingBalance.as_of_date) {
          refuse('stock_material_id', `names ${name}, whose Opening Balance ${openingBalance.opening_balance_number} is as of ${openingBalance.as_of_date}: replacement_date must be after it`, {
            code: 'DATE_NOT_AFTER_OPENING_BALANCE',
            date_field: 'replacement_date',
            stock_material: { id: line.stock_material_id, name },
            in_effect_opening_balance: openingBalance,
          });
          continue;
        }
        const materialUnits = units.get(line.stock_material_id)!;
        // The Request Unit an active Unit of it, whose Conversion Factor now counts the line in the Request Unit (SQ4); an
        // active Unit always has its Conversion Factor (0026).
        const requestUnit = materialUnits.find(({ unit_id }) => unit_id === returnLine.request_unit.unit_id);
        if (!requestUnit?.is_active) {
          refuse('stock_material_id', `names ${name}, which does not count the Request Unit as an active Unit`, { code: 'REQUEST_UNIT_NOT_ACTIVE', request_unit: returnLine.request_unit });
          continue;
        }
        // The Unit handed over, an active Unit of the Stock Material, then every rule of the converter in it, then the
        // quantity exactly in the Request Unit (Q25).
        const handedOver = materialUnits.find(({ unit_id }) => unit_id === line.unit_id);
        if (handedOver === undefined) {
          refuse('unit_id', 'names a Unit its Stock Material does not have', { code: 'UNKNOWN_UNIT' });
          continue;
        }
        if (!handedOver.is_active) {
          refuse('unit_id', 'names a Unit that is not active on its Stock Material', { code: 'INACTIVE_UNIT' });
          continue;
        }
        const normalized = normalizeQuantity(materialUnits, line.unit_id, line.quantity);
        if (!normalized.ok) {
          refuse('quantity', QUANTITY_REFUSALS[normalized.reason], { code: normalized.reason });
          continue;
        }
        const baseScaled = scaledOfStored(normalized.base_quantity);
        const requestFactor = scaledOfStored(requestUnit.conversion_factor!);
        if ((baseScaled * SCALE) % requestFactor !== 0n) {
          refuse('quantity', `does not come out in the Request Unit (${returnLine.request_unit.name}) within four decimal places`, { code: 'NOT_EXACT_IN_REQUEST_UNIT', request_unit: returnLine.request_unit });
          continue;
        }
        const scaled = (baseScaled * SCALE) / requestFactor;
        replaceable.push({
          position: line.position,
          returnLine,
          stock_material_id: line.stock_material_id,
          quantity: normalized.original_quantity,
          unit_id: line.unit_id,
          base_unit_id: normalized.conversion_snapshot.base_unit_id,
          conversion_factor: normalized.conversion_snapshot.conversion_factor,
          base_quantity: normalized.base_quantity,
          request_unit_quantity: formatDecimal(scaled),
          request_unit_conversion_factor: formatDecimal(requestFactor),
          scaled,
        });
      }
      problems.push(...beyondReplaceable(replaceable));
      if (problems.length > 0) {
        throw new ReplacementNotReplaceableError(problems);
      }
      // Today's Current Stock of each Stock Material, read under its lock, must not end below nothing (R4, MSL-04).
      await refuseNegativeStock(client, { reversed: replaceable.map(({ stock_material_id, base_quantity }) => ({ stock_material_id, base_quantity })), recorded: [] }, units);
      // F013-T9 (#342 R4): and no date newly below nothing without the acknowledgement, before anything is written, so
      // that a refused Replacement uses up no Replacement Number.
      await refuseNewNegativeRunningBalance(
        client,
        [...lockedStockMaterials.keys()],
        { reversed: [], recorded: replaceable.map(({ stock_material_id, base_quantity }) => ({ stock_material_id, effective_date: header.replacement_date, base_quantity: `-${base_quantity}` })) },
        acknowledged
      );

      const recorded = await client.query(
        `INSERT INTO replacements (material_return_id, material_request_id, replacement_date, recipient_name, reason, note, recorded_by) VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id, replacement_number::text`,
        [returnId, requestId, header.replacement_date, header.recipient_name, header.reason, header.note, actorId]
      );
      const { id: replacementId, replacement_number: replacementNumber } = recorded.rows[0];
      const factLines: Record<string, unknown>[] = [];
      for (const line of replaceable) {
        const inserted = await client.query(
          `INSERT INTO replacement_lines (replacement_id, material_return_id, position, material_return_line_id, stock_material_id, quantity, unit_id, base_unit_id,
                                          conversion_factor, base_quantity, request_unit_quantity, request_unit_conversion_factor)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
           RETURNING id`,
          [
            replacementId,
            returnId,
            line.position,
            line.returnLine.id,
            line.stock_material_id,
            line.quantity,
            line.unit_id,
            line.base_unit_id,
            line.conversion_factor,
            line.base_quantity,
            line.request_unit_quantity,
            line.request_unit_conversion_factor,
          ]
        );
        const lineId: string = inserted.rows[0].id;
        // Stock out on the Replacement Date (R4, MSL-07).
        const movementId = await recordStockMovement(client, {
          stock_material_id: line.stock_material_id,
          kind: 'REPLACEMENT',
          replacement_line_id: lineId,
          effective_date: header.replacement_date,
          original_quantity: line.quantity,
          original_unit_id: line.unit_id,
          conversion_snapshot: { unit_id: line.unit_id, base_unit_id: line.base_unit_id, conversion_factor: line.conversion_factor },
          base_quantity: `-${line.base_quantity}`,
          recorded_by: actorId,
        });
        await client.query('UPDATE replacement_lines SET stock_movement_id = $2 WHERE id = $1', [lineId, movementId]);
        factLines.push({
          ...lineFacts({ ...line, id: lineId, material_return_line_id: line.returnLine.id }, lockedStockMaterials, units),
          requested_item_id: line.returnLine.requested_item_id,
          request_unit_conversion_factor: line.request_unit_conversion_factor,
        });
      }
      // Its history from version 1, with the names read under the Stock Material and Unit locks (#175 P6, R6).
      const facts = { replacement_number: replacementNumber, material_return_id: returnId, return_number: materialReturn.return_number, ...header, lines: factLines };
      await client.query(`INSERT INTO replacement_history (replacement_id, version, kind, facts, recorded_by) VALUES ($1, 1, 'RECORDED', $2, $3)`, [
        replacementId,
        JSON.stringify(facts),
        actorId,
      ]);
      // The Requested Items it handed out for, in the order they first appear in its lines (R6, P9).
      await recordHistory(
        client,
        actorId,
        requestId,
        'REPLACEMENT_ISSUED',
        [...new Set(replaceable.map(({ returnLine }) => returnLine.requested_item_id))],
        null,
        null,
        null,
        replacementId
      );
      return { replacement_id: replacementId, replacement_number: replacementNumber };
    });
  }

  /**
   * R8: voids ("ยกเลิกรายการ") the Replacement Lines `line_ids` of the Replacement `id`, or the whole Replacement when it
   * names none, by `actorId`, with a reason, at the version the request read. It locks the Replacement FOR UPDATE and
   * checks its version, then the Material Request, then the Stock Materials of the lines it voids FOR UPDATE in id order
   * (P5). Each voided line adds a Reversal giving its stock back; nothing can go below nothing, so no stock rule applies.
   */
  async void(actorId: string, id: string, input: VoidReplacementInput, { retryToken }: { retryToken: string }): Promise<VoidedReplacement> {
    const reason = normalizeText(input.reason, 'reason', REPLACEMENT_REASON_MAX_LENGTH, '');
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
    const payload = { replacement_id: id, expected_version: input.expected_version, reason, line_ids: lineIds };
    const acknowledged = input.acknowledge_negative_running_balance === true;
    return commitOnce(this.db, { actorId, operation: 'replacement:void', retryToken, payload, explicitContinuation: acknowledged }, async (client) => {
      const locked = (
        await client.query(
          'SELECT version, is_voided, material_request_id, material_return_id, replacement_number::text AS replacement_number FROM replacements WHERE id = $1 FOR UPDATE',
          [id]
        )
      ).rows[0];
      if (locked === undefined) {
        throw new NotFoundError('Replacement not found');
      }
      if (locked.version !== input.expected_version) {
        throw new StaleBeforeConflictError('The Replacement changed since it was read', { version: locked.version }, { version: input.expected_version });
      }
      if (locked.is_voided) {
        throw new ReplacementVoidedError('The Replacement is voided: it cannot be voided again', locked.version);
      }
      const requestId: string = locked.material_request_id;
      await lockedMaterialRequest(client, requestId);
      const lines: RecordedReplacementLine[] = (
        await client.query(
          `SELECT l.id, l.position, l.material_return_line_id, l.stock_material_id, trim_scale(l.quantity)::text AS quantity, l.unit_id, l.base_unit_id,
                  trim_scale(l.conversion_factor)::text AS conversion_factor, trim_scale(l.base_quantity)::text AS base_quantity,
                  trim_scale(l.request_unit_quantity)::text AS request_unit_quantity, l.is_voided, l.stock_movement_id
           FROM replacement_lines l
           WHERE l.replacement_id = $1
           ORDER BY l.position`,
          [id]
        )
      ).rows;
      const byId = new Map(lines.map((line) => [line.id, line]));
      lineIds.forEach((lineId, index) => {
        if (!byId.has(lineId)) {
          throw new ValidationError(`line_ids[${index}] is not a Replacement Line of this Replacement`);
        }
      });
      lineIds.forEach((lineId, index) => {
        if (byId.get(lineId)!.is_voided) {
          throw new ReplacementVoidedError(`line_ids[${index}] is a voided Replacement Line: it cannot be voided again`, locked.version);
        }
      });
      const inEffect = lines.filter(({ is_voided: voided }) => !voided);
      const voiding = lineIds.length === 0 ? inEffect : inEffect.filter(({ id: lineId }) => named.has(lineId));
      const whole = voiding.length === inEffect.length;
      // The Requested Items of the lines it voids, through the Return Lines they replace.
      const returnLines = new Map((await materialReturnForReplacement(client, locked.material_return_id))!.lines.map((line) => [line.id, line]));
      const requestedItemIds = [...new Set(voiding.map(({ material_return_line_id: lineId }) => returnLines.get(lineId)!.requested_item_id))];

      // The Stock Materials of the lines it voids, locked before their names are read (P5).
      const names = await lockedStockMaterialsForStock(client, [...new Set(voiding.map(({ stock_material_id: materialId }) => materialId))].sort());
      const units = new Map<string, StockMaterialUnit[]>();
      for (const materialId of names.keys()) {
        units.set(materialId, await stockMaterialUnitsOf(client, materialId, { locked: true }));
      }
      for (const { stock_movement_id: movementId } of voiding) {
        await reverseStockMovement(client, movementId!, actorId);
      }
      await client.query('UPDATE replacement_lines SET stock_movement_id = NULL, is_voided = true WHERE id = ANY($1::uuid[])', [voiding.map(({ id: lineId }) => lineId)]);
      const { version } = (await client.query('UPDATE replacements SET version = version + 1, is_voided = $2 WHERE id = $1 RETURNING version', [id, whole])).rows[0];
      // Each line it voids with the names as they are now, read under the Stock Material and Unit locks (#175 P6, R8).
      const facts = { replacement_number: locked.replacement_number, lines: voiding.map((line) => lineFacts(line, names, units)) };
      await client.query(`INSERT INTO replacement_history (replacement_id, version, kind, facts, reason, recorded_by) VALUES ($1, $2, 'VOIDED', $3, $4, $5)`, [
        id,
        version,
        JSON.stringify(facts),
        reason,
        actorId,
      ]);
      await recordHistory(client, actorId, requestId, 'REPLACEMENT_VOIDED', requestedItemIds, null, null, null, id);
      return { replacement_id: id, version };
    });
  }
}
