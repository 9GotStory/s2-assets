import pg from 'pg';
import { bangkokDate, isCalendarDate, normalizeText } from './assignment.service.ts';
import { refuseNewNegativeRunningBalance, voidChangeOf } from './negative-running-balance.ts';
import { refuseNegativeStock } from './negative-stock.ts';
import { openingBalancesInEffectOf } from './opening-balance-read.service.ts';
import type { RefusalProblem, RefusalReason } from './refusal-reason.ts';
import { commitOnce } from './retryable-write.ts';
import { NotFoundError, StaleBeforeConflictError } from './service-errors.ts';
import { fingerprintQuantity, quantityIn, uuidOf, uuidOrNull } from './stock-line-input.ts';
import { lockedStockMaterialsForStock, stockMaterialUnitsOf, type StockMaterialUnit } from './stock-material-read.service.ts';
import { recordStockMovement, reverseStockMovement, stockMovementsInEffectOf } from './stock-movements.ts';
import { citationRefusalOf, citedCountsOf } from './stocktake-citation.ts';
import { ValidationError } from './validation-error.ts';

// F013-T8 (#340, #332): the Stock Adjustment (ปรับยอดวัสดุ): a record, with a reason, that Stock Materials are more or
// less than the Stock Movements say, for a fact no other record explains (MADJ-01, MADJ-03–MADJ-06, Q8, Q9, Q12). Each
// Adjustment Line names a Stock Material once, เพิ่ม or ลด, and moves its stock through one Stock Movement. It is
// recorded once, with no Draft, and fixed by voiding only (start decision 7937158409).

// P8: the lengths of the reason, of a void's too, and of the evidence note.
export const ADJUSTMENT_REASON_MAX_LENGTH = 2000;
export const EVIDENCE_NOTE_MAX_LENGTH = 2000;

// เพิ่ม or ลด, as 0038 keeps it.
export type AdjustmentDirection = 'INCREASE' | 'DECREASE';

// One line as the write takes it: a Stock Material, เพิ่ม or ลด, the quantity, a decimal string (#175 P1), and its Unit.
export interface AdjustmentLineInput {
  stock_material_id: string;
  direction: AdjustmentDirection;
  quantity: string;
  unit_id: string;
  // F014-T6 (#398 R1): the current count of a Stocktake Item whose Count Difference the line follows from.
  count_revision_id?: string | null;
}

// R1: a Stock Adjustment as the write takes it: วันที่ปรับยอด, the reason, the evidence note and its lines.
export interface RecordAdjustmentInput {
  adjustment_date: string;
  reason: string | null;
  evidence_note?: string | null;
  lines: AdjustmentLineInput[];
  // F013-T9 (#342 R3): saves it although it makes a date below nothing.
  acknowledge_negative_running_balance?: boolean;
}

// What a recorded Stock Adjustment answers (R1).
export interface RecordedStockAdjustment {
  stock_adjustment_id: string;
  adjustment_number: string;
}

// A Stock Adjustment that breaks rules read under its locks, every problem at once, in the shape of NOT_RETURNABLE
// (SQ1), each with why as a code and its figures (#371 R1); nothing is written.
export class StockAdjustmentNotAdjustableError extends Error {
  statusCode = 409;
  code = 'NOT_ADJUSTABLE';
  problems: RefusalProblem[];

  constructor(problems: RefusalProblem[]) {
    super(`The Stock Adjustment cannot be saved: ${problems.map(({ message }) => message).join('; ')}`);
    this.name = 'StockAdjustmentNotAdjustableError';
    this.problems = problems;
  }
}

// R9: the void of a Stock Adjustment: the version the request read, a reason and the Adjustment Lines it voids, or none
// for the whole Stock Adjustment.
export interface VoidAdjustmentInput {
  expected_version: number;
  reason: string;
  line_ids?: string[];
  // F013-T9 (#342 R3): saves it although it makes a date below nothing.
  acknowledge_negative_running_balance?: boolean;
}

// What a void answers: the Stock Adjustment and the version a later write expects.
export interface VoidedStockAdjustment {
  stock_adjustment_id: string;
  version: number;
}

// R9: a void of a Stock Adjustment voided as a whole, or naming an Adjustment Line already voided, at the version it has
// (#332 P6).
export class StockAdjustmentVoidedError extends Error {
  statusCode = 409;
  code = 'VOIDED';
  current_values: { version: number };
  expected_values: { version: number };

  constructor(message: string, version: number) {
    super(message);
    this.name = 'StockAdjustmentVoidedError';
    this.current_values = { version };
    this.expected_values = { version };
  }
}

// An Adjustment Line as its Stock Adjustment's void reads it.
interface RecordedAdjustmentLine {
  id: string;
  position: number;
  stock_material_id: string;
  direction: AdjustmentDirection;
  quantity: string;
  unit_id: string;
  base_unit_id: string;
  conversion_factor: string;
  // Signed by its direction.
  base_quantity: string;
  is_voided: boolean;
  stock_movement_id: string | null;
}

// A line as a history entry keeps it, with the names of its Stock Material, Unit and Base Unit as `names` and `units`
// give them, read under the Stock Material and Unit locks (#175 P6; R5, R9).
const lineFacts = (line: Omit<RecordedAdjustmentLine, 'is_voided' | 'stock_movement_id'>, names: Map<string, string>, units: Map<string, StockMaterialUnit[]>) => {
  const unitOf = (unitId: string) => ({ id: unitId, name: units.get(line.stock_material_id)!.find(({ unit_id }) => unit_id === unitId)!.name });
  return {
    line_id: line.id,
    position: line.position,
    stock_material: { id: line.stock_material_id, name: names.get(line.stock_material_id)! },
    direction: line.direction,
    quantity: line.quantity,
    unit: unitOf(line.unit_id),
    base_unit: unitOf(line.base_unit_id),
    conversion_factor: line.conversion_factor,
    base_quantity: line.base_quantity,
  };
};

export class StockAdjustmentService {
  private readonly db: pg.Pool | any;
  private readonly clock: () => Date;

  constructor(options: { db: pg.Pool | any; clock?: () => Date }) {
    this.db = options.db;
    this.clock = options.clock ?? (() => new Date());
  }

  /**
   * Records a Stock Adjustment by `actorId` and answers its id and Adjustment Number (R1). It locks the Stock Materials
   * its lines name FOR UPDATE in id order, then reads their Units, the Opening Balances in effect and today's Current
   * Stock in statements after that lock (R7, P5). Every problem is refused at once with nothing written (R2); a ลด that
   * would leave today's Current Stock below nothing is refused after them (R6).
   */
  async record(actorId: string, input: RecordAdjustmentInput, { retryToken }: { retryToken: string }): Promise<RecordedStockAdjustment> {
    if (!isCalendarDate(input.adjustment_date)) {
      throw new ValidationError('adjustment_date must be a date (YYYY-MM-DD)', { field: 'adjustment_date', code: 'NOT_A_DATE' });
    }
    const header = {
      adjustment_date: input.adjustment_date,
      reason: normalizeText(input.reason, 'reason', ADJUSTMENT_REASON_MAX_LENGTH, ''),
      evidence_note: normalizeText(input.evidence_note, 'evidence_note', EVIDENCE_NOTE_MAX_LENGTH, ''),
    };
    const lines = input.lines.map((line, position) => ({
      position,
      stock_material_id: uuidOf(line.stock_material_id, `lines[${position}].stock_material_id`),
      direction: line.direction,
      quantity: line.quantity,
      unit_id: uuidOf(line.unit_id, `lines[${position}].unit_id`),
      count_revision_id: uuidOrNull(line.count_revision_id, `lines[${position}].count_revision_id`),
    }));
    const payload = {
      ...header,
      lines: lines.map(({ position: _position, quantity, ...line }) => ({ ...line, quantity: fingerprintQuantity(quantity) })),
    };
    // F013-T9 (#342 R5): the acknowledgement is part of what the retry token carries.
    const acknowledged = input.acknowledge_negative_running_balance === true;
    return commitOnce(this.db, { actorId, operation: 'stock-adjustment:record', retryToken, payload, explicitContinuation: acknowledged }, async (client) => {
      // The Stock Materials it names, locked before anything they decide is read (P5).
      const names = await lockedStockMaterialsForStock(client, [...new Set(lines.map(({ stock_material_id: id }) => id))].sort());
      const units = new Map<string, StockMaterialUnit[]>();
      for (const id of names.keys()) {
        units.set(id, await stockMaterialUnitsOf(client, id, { locked: true }));
      }
      const openingBalances = await openingBalancesInEffectOf(client, [...names.keys()]);
      const today = bangkokDate(this.clock());
      // F014-T6 (#398): a Recount and a Count Correction hold the Stock Material FOR SHARE, and a Stock Adjustment that
      // cites the count and its void hold it FOR UPDATE, so each is finished before this reads or starts after it (#392 P4).
      const citedCounts = await citedCountsOf(client, lines.map(({ count_revision_id: countId }) => countId));

      const problems: RefusalProblem[] = [];
      if (header.reason === null) {
        problems.push({ field: 'reason', message: 'reason is required', code: 'REQUIRED' });
      }
      if (lines.length === 0) {
        problems.push({ field: 'lines', message: 'lines must hold at least one line', code: 'NO_LINE' });
      }
      if (header.adjustment_date > today) {
        problems.push({ field: 'adjustment_date', message: `adjustment_date must not be after today (${today}, Asia/Bangkok)`, code: 'AFTER_TODAY', today });
      }
      // After the As-of Date of the Opening Balance in effect of each Stock Material it names, in the order its lines
      // first name it (Q8, R3).
      for (const id of new Set(lines.map(({ stock_material_id: named }) => named))) {
        const openingBalance = openingBalances.get(id);
        if (openingBalance !== undefined && header.adjustment_date <= openingBalance.as_of_date) {
          problems.push({
            field: 'adjustment_date',
            message: `adjustment_date must be after the As-of Date (${openingBalance.as_of_date}) of Opening Balance ${openingBalance.opening_balance_number} of ${names.get(id)!}`,
            code: 'DATE_NOT_AFTER_OPENING_BALANCE',
            date_field: 'adjustment_date',
            stock_material: { id, name: names.get(id)! },
            in_effect_opening_balance: openingBalance,
          });
        }
      }
      const seen = new Map<string, number>();
      const taken: (Omit<RecordedAdjustmentLine, 'id' | 'is_voided' | 'stock_movement_id'> & { count_revision_id: string | null })[] = [];
      for (const line of lines) {
        const at = `lines[${line.position}]`;
        const refuse = (field: string, message: string, reason: RefusalReason) => problems.push({ field: `${at}.${field}`, message: `${at}.${field} ${message}`, ...reason });
        // Any Stock Material, Inactive ones included (MC-14, Q12).
        const name = names.get(line.stock_material_id);
        if (name === undefined) {
          refuse('stock_material_id', 'is not a Stock Material', { code: 'UNKNOWN_STOCK_MATERIAL' });
          continue;
        }
        // Once per Stock Adjustment (#332 story 72).
        const repeated = seen.get(line.stock_material_id);
        if (repeated !== undefined) {
          refuse('stock_material_id', `names the Stock Material of lines[${repeated}] again`, {
            code: 'REPEATED_ADJUSTED_STOCK_MATERIAL',
            repeated_line: repeated,
            stock_material: { id: line.stock_material_id, name },
          });
          continue;
        }
        seen.set(line.stock_material_id, line.position);
        const citation = line.count_revision_id === null ? null : citationRefusalOf(citedCounts.get(line.count_revision_id), line.stock_material_id);
        if (citation !== null) {
          refuse('count_revision_id', citation.message, citation.reason);
          continue;
        }
        const normalized = quantityIn(units.get(line.stock_material_id)!, line, refuse);
        if (normalized === null) {
          continue;
        }
        taken.push({
          position: line.position,
          stock_material_id: line.stock_material_id,
          direction: line.direction,
          quantity: normalized.original_quantity,
          unit_id: line.unit_id,
          base_unit_id: normalized.conversion_snapshot.base_unit_id,
          conversion_factor: normalized.conversion_snapshot.conversion_factor,
          base_quantity: line.direction === 'DECREASE' ? `-${normalized.base_quantity}` : normalized.base_quantity,
          count_revision_id: line.count_revision_id,
        });
      }
      if (problems.length > 0) {
        throw new StockAdjustmentNotAdjustableError(problems);
      }
      // Today's Current Stock of each Stock Material a ลด takes from, read under its lock, must not end below nothing
      // (R6, MSL-04).
      await refuseNegativeStock(client, { reversed: [], recorded: taken.map(({ stock_material_id, base_quantity }) => ({ stock_material_id, base_quantity })) }, units);
      // F013-T9 (#342 R4): and no earlier date newly below nothing without the acknowledgement, before anything is
      // written, so that a refused Stock Adjustment uses up no Adjustment Number.
      await refuseNewNegativeRunningBalance(
        client,
        [...names.keys()],
        { reversed: [], recorded: taken.map(({ stock_material_id, base_quantity }) => ({ stock_material_id, effective_date: header.adjustment_date, base_quantity })) },
        acknowledged
      );

      const recorded = await client.query(
        `INSERT INTO stock_adjustments (adjustment_date, reason, evidence_note, recorded_by) VALUES ($1, $2, $3, $4)
         RETURNING id, adjustment_number::text`,
        [header.adjustment_date, header.reason, header.evidence_note, actorId]
      );
      const { id: adjustmentId, adjustment_number: adjustmentNumber } = recorded.rows[0];
      const factLines: Record<string, unknown>[] = [];
      for (const line of taken) {
        const inserted = await client.query(
          `INSERT INTO stock_adjustment_lines (stock_adjustment_id, position, stock_material_id, direction, quantity, unit_id, base_unit_id, conversion_factor, base_quantity,
                                               count_revision_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           RETURNING id`,
          [
            adjustmentId,
            line.position,
            line.stock_material_id,
            line.direction,
            line.quantity,
            line.unit_id,
            line.base_unit_id,
            line.conversion_factor,
            line.base_quantity,
            line.count_revision_id,
          ]
        );
        const lineId: string = inserted.rows[0].id;
        // Stock in or out on วันที่ปรับยอด, by the line's direction (R5, MSL-04).
        const movementId = await recordStockMovement(client, {
          stock_material_id: line.stock_material_id,
          kind: 'STOCK_ADJUSTMENT',
          stock_adjustment_line_id: lineId,
          effective_date: header.adjustment_date,
          original_quantity: line.quantity,
          original_unit_id: line.unit_id,
          conversion_snapshot: { unit_id: line.unit_id, base_unit_id: line.base_unit_id, conversion_factor: line.conversion_factor },
          base_quantity: line.base_quantity,
          recorded_by: actorId,
        });
        await client.query('UPDATE stock_adjustment_lines SET stock_movement_id = $2 WHERE id = $1', [lineId, movementId]);
        factLines.push(lineFacts({ ...line, id: lineId }, names, units));
      }
      // Its history from version 1, with the names read under the Stock Material and Unit locks (#175 P6, R5).
      const facts = { adjustment_number: adjustmentNumber, ...header, lines: factLines };
      await client.query(`INSERT INTO stock_adjustment_history (stock_adjustment_id, version, kind, facts, recorded_by) VALUES ($1, 1, 'RECORDED', $2, $3)`, [
        adjustmentId,
        JSON.stringify(facts),
        actorId,
      ]);
      return { stock_adjustment_id: adjustmentId, adjustment_number: adjustmentNumber };
    });
  }

  /**
   * R9: voids ("ยกเลิกรายการ") the Adjustment Lines `input.line_ids` of the Stock Adjustment `id`, or every line in effect
   * when it names none, by `actorId` with a reason. Naming every line in effect voids the Stock Adjustment as a whole. It
   * locks the Stock Adjustment FOR UPDATE and checks its version, then the Stock Materials of the lines it voids FOR
   * UPDATE in id order, and reads their Units and today's Current Stock in statements after those locks (P5). Each voided
   * line gets a Reversal of its Stock Movement; voiding a เพิ่ม is refused when today's Current Stock would end below
   * nothing.
   */
  async void(actorId: string, id: string, input: VoidAdjustmentInput, { retryToken }: { retryToken: string }): Promise<VoidedStockAdjustment> {
    const reason = normalizeText(input.reason, 'reason', ADJUSTMENT_REASON_MAX_LENGTH, '');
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
    const payload = { stock_adjustment_id: id, expected_version: input.expected_version, reason, line_ids: lineIds };
    // F013-T9 (#342 R5): the acknowledgement is part of what the retry token carries.
    const acknowledged = input.acknowledge_negative_running_balance === true;
    return commitOnce(this.db, { actorId, operation: 'stock-adjustment:void', retryToken, payload, explicitContinuation: acknowledged }, async (client) => {
      const locked = (await client.query('SELECT version, is_voided, adjustment_number::text AS adjustment_number FROM stock_adjustments WHERE id = $1 FOR UPDATE', [id])).rows[0];
      if (locked === undefined) {
        throw new NotFoundError('Stock Adjustment not found');
      }
      if (locked.version !== input.expected_version) {
        throw new StaleBeforeConflictError('The Stock Adjustment changed since it was read', { version: locked.version }, { version: input.expected_version });
      }
      if (locked.is_voided) {
        throw new StockAdjustmentVoidedError('The Stock Adjustment is voided: it cannot be voided again', locked.version);
      }
      const lines: RecordedAdjustmentLine[] = (
        await client.query(
          `SELECT l.id, l.position, l.stock_material_id, l.direction, trim_scale(l.quantity)::text AS quantity, l.unit_id, l.base_unit_id,
                  trim_scale(l.conversion_factor)::text AS conversion_factor, trim_scale(l.base_quantity)::text AS base_quantity, l.is_voided, l.stock_movement_id
           FROM stock_adjustment_lines l
           WHERE l.stock_adjustment_id = $1
           ORDER BY l.position`,
          [id]
        )
      ).rows;
      const byId = new Map(lines.map((line) => [line.id, line]));
      lineIds.forEach((lineId, index) => {
        if (!byId.has(lineId)) {
          throw new ValidationError(`line_ids[${index}] is not an Adjustment Line of this Stock Adjustment`);
        }
      });
      lineIds.forEach((lineId, index) => {
        if (byId.get(lineId)!.is_voided) {
          throw new StockAdjustmentVoidedError(`line_ids[${index}] is a voided Adjustment Line: it cannot be voided again`, locked.version);
        }
      });
      const inEffect = lines.filter(({ is_voided: lineVoided }) => !lineVoided);
      const voiding = lineIds.length === 0 ? inEffect : inEffect.filter(({ id: lineId }) => named.has(lineId));
      const whole = voiding.length === inEffect.length;

      // The Stock Materials of the lines it voids, locked before anything they decide is read (P5).
      const names = await lockedStockMaterialsForStock(client, [...new Set(voiding.map(({ stock_material_id: materialId }) => materialId))].sort());
      const units = new Map<string, StockMaterialUnit[]>();
      for (const materialId of names.keys()) {
        units.set(materialId, await stockMaterialUnitsOf(client, materialId, { locked: true }));
      }
      const movements = await stockMovementsInEffectOf(
        client,
        voiding.map(({ stock_movement_id: movementId }) => movementId!)
      );
      // Taking back a เพิ่ม must not leave today's Current Stock, read under that lock, below nothing; taking back a ลด
      // gives stock (R9).
      await refuseNegativeStock(
        client,
        { reversed: voiding.map((line) => ({ stock_material_id: line.stock_material_id, base_quantity: movements.get(line.stock_movement_id!)!.base_quantity })), recorded: [] },
        units
      );
      // F013-T9 (#342 R4): and no date newly below nothing without the acknowledgement.
      await refuseNewNegativeRunningBalance(client, [...names.keys()], voidChangeOf(voiding), acknowledged);

      for (const { stock_movement_id: movementId } of voiding) {
        await reverseStockMovement(client, movementId!, actorId);
      }
      await client.query('UPDATE stock_adjustment_lines SET stock_movement_id = NULL, is_voided = true WHERE id = ANY($1::uuid[])', [voiding.map(({ id: lineId }) => lineId)]);
      const { version } = (await client.query('UPDATE stock_adjustments SET version = version + 1, is_voided = $2 WHERE id = $1 RETURNING version', [id, whole])).rows[0];
      // Each line it voids with the names as they are now, read under the Stock Material and Unit locks (#175 P6, R9).
      const facts = { adjustment_number: locked.adjustment_number, lines: voiding.map((line) => lineFacts(line, names, units)) };
      await client.query(`INSERT INTO stock_adjustment_history (stock_adjustment_id, version, kind, facts, reason, recorded_by) VALUES ($1, $2, 'VOIDED', $3, $4, $5)`, [
        id,
        version,
        JSON.stringify(facts),
        reason,
        actorId,
      ]);
      return { stock_adjustment_id: id, version };
    });
  }
}
