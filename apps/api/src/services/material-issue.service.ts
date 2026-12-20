import pg from 'pg';
import { bangkokDate, isCalendarDate, normalizeLine, normalizeText } from './assignment.service.ts';
import { normalizeQuantity } from './base-quantity.ts';
import { formatDecimal, isWhole, parseDecimal, SCALE } from './exact-decimal.ts';
import { materialRequestForIssue, requestedItemsForIssue, type RequestedItemForIssue } from './material-request-issuable.ts';
import { ISSUABLE_STATES } from './material-request-state.ts';
import { lockedMaterialRequest, materialRequestStateOf, recordHistory, refuseStale } from './material-request.service.ts';
import { openingBalancesInEffectOf, type InEffectOpeningBalance } from './opening-balance-read.service.ts';
import { requestableMaterialForDecision, type RequestableMaterialForDecision } from './requestable-material-for-decision.ts';
import { materialReturnsHoldingIssueLines, type InEffectMaterialReturn } from './material-return-read.service.ts';
import { commitOnce, rollbackQuietly } from './retryable-write.ts';
import { NotFoundError, StaleBeforeConflictError } from './service-errors.ts';
import { recordStockMovement, reverseStockMovement } from './stock-movements.ts';
import { lockedStockMaterialsForStock, stockFiguresOfStockMaterials, stockMaterialSummariesOf, stockMaterialUnitsOf, type StockMaterialUnit } from './stock-material-read.service.ts';
import { fingerprintQuantity, QUANTITY_REFUSALS, uuidOf } from './stock-line-input.ts';
import { ValidationError } from './validation-error.ts';

// F012-T1 (#305): the Material Issue (การจ่ายวัสดุ), the hand-over of Stock Materials against the Allowed Quantity of a
// Material Request's Requested Items, written once with no Draft (#304 P1, P2, Q2, Q3). F012-T3 (#307): a line may be
// handed over in any active Unit of its Stock Material and counts in the Request Unit exactly (ADR 0005).

// P11: the lengths of ผู้รับวัสดุ and the note, as a Material Receipt's note.
export const RECIPIENT_NAME_MAX_LENGTH = 200;
export const ISSUE_NOTE_MAX_LENGTH = 2000;

// One line as the write takes it: a Requested Item of the Material Request, a Stock Material, the quantity handed over,
// a decimal string (#175 P1), and the Unit it was handed over in, the Request Unit when it names none (#307 R1).
export interface IssueLineInput {
  requested_item_id: string;
  stock_material_id: string;
  quantity: string;
  unit_id?: string | null;
}

export interface RecordIssueInput {
  expected_version: number;
  issue_date: string;
  recipient_name?: string | null;
  note?: string | null;
  lines: IssueLineInput[];
}

// What a recorded Material Issue answers (R3).
export interface RecordedMaterialIssue {
  material_issue_id: string;
  issue_number: string;
}

// One rule a Material Issue breaks against the data read under its locks: the field it names and why, with the current
// figures a person needs to put it right (#304 P6; #305 R5).
export interface IssueProblem {
  field: string;
  message: string;
  // The Requested Item's Remaining-to-Issue in its Request Unit, on a line above it.
  remaining_to_issue?: string;
  // The Stock Material's Current Stock and how far its lines together go beyond it, in its Base Unit, on a short line.
  current_stock?: string;
  shortfall?: string;
  base_unit?: { unit_id: string; name: string };
  // The Opening Balance in effect whose As-of Date the Issue Date must follow.
  in_effect_opening_balance?: InEffectOpeningBalance;
}

// A Material Issue that breaks rules read under its locks, every problem at once, in the shape of NOT_DECIDABLE (P6);
// nothing is written.
export class MaterialIssueNotIssuableError extends Error {
  statusCode = 409;
  code = 'NOT_ISSUABLE';
  problems: IssueProblem[];

  constructor(problems: IssueProblem[]) {
    super(`The Material Issue cannot be saved: ${problems.map(({ message }) => message).join('; ')}`);
    this.name = 'MaterialIssueNotIssuableError';
    this.problems = problems;
  }
}

// F013-T6 (#338 R1): the void of a Material Issue: the version the request read, a reason and the Issue Lines it voids,
// or none for the whole Material Issue.
export interface VoidIssueInput {
  expected_version: number;
  reason: string;
  line_ids?: string[];
}

// P8: a void's reason is at most 2000 characters.
export const VOID_REASON_MAX_LENGTH = 2000;

// What a void answers: the Material Issue and the version a later write expects.
export interface VoidedMaterialIssue {
  material_issue_id: string;
  version: number;
}

// F013-T6 (#338 R4): a void of a Material Issue voided as a whole, or naming an Issue Line already voided, at the version
// it has (#332 P6).
export class MaterialIssueVoidedError extends Error {
  statusCode = 409;
  code = 'VOIDED';
  current_values: { version: number };
  expected_values: { version: number };

  constructor(message: string, version: number) {
    super(message);
    this.name = 'MaterialIssueVoidedError';
    this.current_values = { version };
    this.expected_values = { version };
  }
}

// F013-T6 (#338 R4, #332 Q14, P6): a void of Issue Lines that a Material Return in effect names, naming each, lowest
// Return Number first; nothing is written.
export class MaterialIssueHeldError extends Error {
  statusCode = 409;
  code = 'HELD_BY_LATER_RECORD';
  held_by: InEffectMaterialReturn[];

  constructor(heldBy: InEffectMaterialReturn[]) {
    super(`The Material Issue is held by later records: ${heldBy.map(({ return_number: number }) => `Material Return ${number}`).join(', ')}`);
    this.name = 'MaterialIssueHeldError';
    this.held_by = heldBy;
  }
}

// An Issue Line as a void reads it.
interface RecordedIssueLine {
  id: string;
  position: number;
  requested_item_id: string;
  stock_material_id: string;
  quantity: string;
  unit_id: string;
  base_unit_id: string;
  conversion_factor: string;
  base_quantity: string;
  request_unit_quantity: string;
  request_unit_conversion_factor: string;
  is_voided: boolean;
  stock_movement_id: string | null;
}

// An active Unit of a Stock Material as the issue form offers it for a line (#307 R9).
export interface IssueContextUnit {
  unit_id: string;
  name: string;
  conversion_factor: string;
  whole_number_only: boolean;
  is_base: boolean;
}

// A Stock Material as the issue form offers it (#305 R11): its name and status now, whether it is still a current
// Compatible Stock Material, the planned quantity (null when the Decision did not plan it, #307 R9), its stock, its
// Base Unit, how it counts the Request Unit, its active Units, and the Opening Balance in effect whose As-of Date the
// Issue Date must follow.
export interface IssueContextStockMaterial {
  stock_material_id: string;
  name: string;
  is_active: boolean;
  is_compatible: boolean;
  planned_quantity: string | null;
  // In the Base Unit, null while it has no Stock Movement (#270 Q20).
  current_stock: string | null;
  base_unit: { unit_id: string; name: string };
  request_unit: { conversion_factor: string | null; whole_number_only: boolean; is_active: boolean } | null;
  // The Base Unit first, then by name (#307 R9).
  units: IssueContextUnit[];
  in_effect_opening_balance: InEffectOpeningBalance | null;
}

// A Requested Item with Remaining-to-Issue as the issue form lists it (R11), quantities in its Request Unit.
export interface IssueContextRequestedItem {
  id: string;
  position: number;
  requestable_material: { name: string; whole_number_only: boolean };
  request_unit: { unit_id: string; name: string };
  requested_quantity: string;
  allowed_quantity: string;
  issued_quantity: string;
  remaining_to_issue: string;
  planned_stock_materials: IssueContextStockMaterial[];
  // F012-T3 (#307 R9): the other current Compatible Stock Materials while they hold stock, Inactive ones included, by
  // name (#304 Q7, Q20, MC-14).
  unplanned_stock_materials: IssueContextStockMaterial[];
}

// What the issue form reads (R11): the Material Request's version and Thai day, which bound the Issue Date with today.
export interface IssueContext {
  material_request_id: string;
  request_number: string;
  version: number;
  request_date: string;
  today: string;
  requested_items: IssueContextRequestedItem[];
}

// A line once its own rules pass: what it stores and the Stock Movement it adds. `scaled` is what it counts in the
// Request Unit (ADR 0005).
interface IssuableLine {
  position: number;
  item: RequestedItemForIssue;
  stock_material_id: string;
  quantity: string;
  unit_id: string;
  base_unit_id: string;
  conversion_factor: string;
  base_quantity: string;
  base_scaled: bigint;
  request_unit_quantity: string;
  request_unit_conversion_factor: string;
  scaled: bigint;
}

// F013-T1 (#333 R2): what a Material Issue's history entry records of it and of each line, names as they were then
// (#175 P6); 0038 gives a Material Issue recorded before it the same shape.
interface IssueLineFacts {
  line_id: string;
  position: number;
  requested_item_id: string;
  stock_material: { id: string; name: string };
  quantity: string;
  unit: { id: string; name: string };
  base_unit: { id: string; name: string };
  conversion_factor: string;
  base_quantity: string;
  request_unit_quantity: string;
  request_unit_conversion_factor: string;
}

interface IssueFacts {
  issue_number: string;
  issue_date: string;
  recipient_name: string | null;
  note: string | null;
  lines: IssueLineFacts[];
}

const scaledOf = (checked: string): bigint => (parseDecimal(checked) as { scaled: bigint }).scaled;

// The header once read: the Issue Date a calendar date, ผู้รับวัสดุ one line and the note free text, each optional and
// stored as absent when blank (P11); a wrong one answers 400 (#305 SQ1).
const headerOf = (input: RecordIssueInput) => {
  if (!isCalendarDate(input.issue_date)) {
    throw new ValidationError('issue_date must be a date (YYYY-MM-DD)');
  }
  return {
    issue_date: input.issue_date,
    recipient_name: normalizeLine(input.recipient_name, 'recipient_name', RECIPIENT_NAME_MAX_LENGTH),
    note: normalizeText(input.note, 'note', ISSUE_NOTE_MAX_LENGTH, ''),
  };
};

export class MaterialIssueService {
  private readonly db: pg.Pool | any;
  private readonly clock: () => Date;

  constructor(options: { db: pg.Pool | any; clock?: () => Date }) {
    this.db = options.db;
    this.clock = options.clock ?? (() => new Date());
  }

  /**
   * The issue form of the Material Request `requestId` (R11), its reads in one snapshot: each Requested Item with
   * Remaining-to-Issue in the order asked, with each Stock Material its current Decision plans and, from F012-T3 (#307
   * R9), the other current Compatible Stock Materials that hold stock.
   */
  async context(requestId: string): Promise<IssueContext> {
    const client: pg.PoolClient = await this.db.connect();
    try {
      await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const context = await this.contextIn(client, requestId);
      await client.query('COMMIT');
      return context;
    } catch (err) {
      await rollbackQuietly(client);
      throw err;
    } finally {
      client.release();
    }
  }

  private async contextIn(client: pg.PoolClient, requestId: string): Promise<IssueContext> {
    const request = await materialRequestForIssue(client, requestId);
    if (request === null) {
      throw new NotFoundError('Material Request not found');
    }
    const items = (await requestedItemsForIssue(client, requestId)).filter(({ state }) => ISSUABLE_STATES.includes(state));
    const requestables = new Map<string, RequestableMaterialForDecision>();
    for (const id of new Set(items.map(({ requestable_material_id }) => requestable_material_id))) {
      requestables.set(id, await requestableMaterialForDecision(client, id));
    }
    const shownIds = [
      ...new Set([
        ...items.flatMap(({ planned_allocations }) => planned_allocations.map(({ stock_material_id }) => stock_material_id)),
        ...[...requestables.values()].flatMap(({ compatible_stock_material_ids }) => compatible_stock_material_ids),
      ]),
    ];
    // By name, as the Planned Allocations are read.
    const summaries = await stockMaterialSummariesOf(client, shownIds);
    const summaryOf = new Map(summaries.map((summary) => [summary.stock_material_id, summary]));
    const figures = await stockFiguresOfStockMaterials(client, shownIds);
    const openingBalances = await openingBalancesInEffectOf(client, shownIds);
    const rowOf = (item: RequestedItemForIssue, requestable: RequestableMaterialForDecision, stockMaterialId: string, plannedQuantity: string | null): IssueContextStockMaterial => {
      const { name, is_active, units } = summaryOf.get(stockMaterialId)!;
      const base = units.find(({ is_base }) => is_base)!;
      const unit = units.find(({ unit_id }) => unit_id === item.request_unit.unit_id);
      return {
        stock_material_id: stockMaterialId,
        name,
        is_active,
        is_compatible: requestable.compatible_stock_material_ids.includes(stockMaterialId),
        planned_quantity: plannedQuantity,
        current_stock: figures.get(stockMaterialId)!.current_stock,
        base_unit: { unit_id: base.unit_id, name: base.name },
        request_unit: unit ? { conversion_factor: unit.conversion_factor, whole_number_only: unit.whole_number_only, is_active: unit.is_active } : null,
        // An active Unit always has its Conversion Factor (0026).
        units: units
          .filter(({ is_active: active }) => active)
          .map(({ unit_id, name: unitName, conversion_factor, whole_number_only, is_base }) => ({ unit_id, name: unitName, conversion_factor: conversion_factor!, whole_number_only, is_base })),
        in_effect_opening_balance: openingBalances.get(stockMaterialId) ?? null,
      };
    };
    // Above nothing: a Stock Material with no Stock Movement, or at 0, is left out (#304 Q20).
    const holdsStock = (stockMaterialId: string): boolean => {
      const currentStock = figures.get(stockMaterialId)!.current_stock;
      return currentStock !== null && scaledOf(currentStock) > 0n;
    };
    const requestedItems: IssueContextRequestedItem[] = [];
    for (const item of items) {
      const requestable = requestables.get(item.requestable_material_id)!;
      const planned = new Set(item.planned_allocations.map(({ stock_material_id }) => stock_material_id));
      requestedItems.push({
        id: item.id,
        position: item.position,
        requestable_material: { name: requestable.name, whole_number_only: requestable.whole_number_only },
        request_unit: item.request_unit,
        requested_quantity: item.requested_quantity,
        allowed_quantity: item.allowed_quantity!,
        issued_quantity: item.issued_quantity,
        remaining_to_issue: item.remaining_to_issue!,
        planned_stock_materials: item.planned_allocations.map(({ stock_material_id, quantity }) => rowOf(item, requestable, stock_material_id, quantity)),
        unplanned_stock_materials: summaries
          .filter(({ stock_material_id: id }) => requestable.compatible_stock_material_ids.includes(id) && !planned.has(id) && holdsStock(id))
          .map(({ stock_material_id: id }) => rowOf(item, requestable, id, null)),
      });
    }
    return {
      material_request_id: requestId,
      ...request,
      today: bangkokDate(this.clock()),
      requested_items: requestedItems,
    };
  }

  /**
   * Records a Material Issue of the Material Request `requestId` by `actorId` (R3), and answers its id and Issue Number.
   * It locks the Material Request row as a Cancel and a decide do and checks its version (P5); then the Requestable
   * Materials of its lines FOR SHARE and the Stock Materials FOR UPDATE, each in id order, and reads every rule in
   * statements after those locks (R4). Every problem is refused at once with nothing written (R5).
   */
  async record(actorId: string, requestId: string, input: RecordIssueInput, { retryToken }: { retryToken: string }): Promise<RecordedMaterialIssue> {
    const header = headerOf(input);
    const lines = input.lines.map((line, position) => ({
      position,
      requested_item_id: uuidOf(line.requested_item_id, `lines[${position}].requested_item_id`),
      stock_material_id: uuidOf(line.stock_material_id, `lines[${position}].stock_material_id`),
      quantity: line.quantity,
      unit_id: line.unit_id == null ? null : uuidOf(line.unit_id, `lines[${position}].unit_id`),
    }));
    const payload = {
      material_request_id: requestId,
      expected_version: input.expected_version,
      ...header,
      // The Unit as given, null when absent: the write alone knows the Request Unit (#307 R15).
      lines: lines.map(({ requested_item_id, stock_material_id, quantity, unit_id }) => ({ requested_item_id, stock_material_id, quantity: fingerprintQuantity(quantity), unit_id })),
    };
    return commitOnce(this.db, { actorId, operation: 'material-issue:record', retryToken, payload, explicitContinuation: false }, async (client) => {
      const lockedRequest = await lockedMaterialRequest(client, requestId);
      if (!lockedRequest) {
        throw new NotFoundError('Material Request not found');
      }
      refuseStale({ version: lockedRequest.version, state: await materialRequestStateOf(client, requestId) }, input.expected_version);
      const items = new Map((await requestedItemsForIssue(client, requestId)).map((item) => [item.id, item]));
      const ofRequest = lines.filter(({ requested_item_id }) => items.has(requested_item_id));
      const requestables = new Map<string, RequestableMaterialForDecision>();
      for (const id of [...new Set(ofRequest.map(({ requested_item_id }) => items.get(requested_item_id)!.requestable_material_id))].sort()) {
        requestables.set(id, await requestableMaterialForDecision(client, id, { locked: true }));
      }
      const stockMaterialIds = [...new Set(lines.map(({ stock_material_id }) => stock_material_id))].sort();
      const lockedStockMaterials = await lockedStockMaterialsForStock(client, stockMaterialIds);
      const units = new Map<string, StockMaterialUnit[]>();
      for (const id of lockedStockMaterials.keys()) {
        units.set(id, await stockMaterialUnitsOf(client, id, { locked: true }));
      }
      const figures = await stockFiguresOfStockMaterials(client, [...lockedStockMaterials.keys()]);
      const openingBalances = await openingBalancesInEffectOf(client, [...lockedStockMaterials.keys()]);
      const today = bangkokDate(this.clock());
      const { request_date: requestDate } = (await materialRequestForIssue(client, requestId))!;

      const problems: IssueProblem[] = [];
      if (lines.length === 0) {
        problems.push({ field: 'lines', message: 'lines must hold at least one line' });
      }
      if (header.issue_date > today) {
        problems.push({ field: 'issue_date', message: `issue_date must not be after today (${today}, Asia/Bangkok)` });
      }
      if (header.issue_date < requestDate) {
        problems.push({ field: 'issue_date', message: `issue_date must not be before the day the Material Request was made (${requestDate}, Asia/Bangkok)` });
      }
      const seen = new Map<string, number>();
      const issuable: IssuableLine[] = [];
      for (const line of lines) {
        const at = `lines[${line.position}]`;
        const refuse = (field: string, message: string, extra: Partial<IssueProblem> = {}) => problems.push({ field: `${at}.${field}`, message: `${at}.${field} ${message}`, ...extra });
        const item = items.get(line.requested_item_id);
        if (item === undefined) {
          refuse('requested_item_id', 'is not a Requested Item of this Material Request');
          continue;
        }
        if (!ISSUABLE_STATES.includes(item.state)) {
          refuse('requested_item_id', `is ${item.state}, with no Remaining-to-Issue`);
          continue;
        }
        const pair = `${line.requested_item_id} ${line.stock_material_id}`;
        if (seen.has(pair)) {
          refuse('stock_material_id', `names the Requested Item and Stock Material of lines[${seen.get(pair)}] again`);
          continue;
        }
        seen.set(pair, line.position);
        const requestable = requestables.get(item.requestable_material_id)!;
        // A current Compatible Stock Material, Inactive or not, planned or not (Q7, Q12).
        if (!requestable.compatible_stock_material_ids.includes(line.stock_material_id)) {
          refuse('stock_material_id', 'is not a Compatible Stock Material of the Requestable Material');
          continue;
        }
        const name = lockedStockMaterials.get(line.stock_material_id)!;
        const { current_stock: currentStock } = figures.get(line.stock_material_id)!;
        if (currentStock === null) {
          refuse('stock_material_id', `names ${name}, which has no Stock Movement`);
          continue;
        }
        const materialUnits = units.get(line.stock_material_id)!;
        // The Request Unit an active Unit of it, whose Conversion Factor counts the line in the Request Unit; an active
        // Unit always has its Conversion Factor (0026).
        const requestUnit = materialUnits.find(({ unit_id }) => unit_id === item.request_unit.unit_id);
        if (!requestUnit?.is_active) {
          refuse('stock_material_id', `names ${name}, which does not count the Request Unit as an active Unit`);
          continue;
        }
        const openingBalance = openingBalances.get(line.stock_material_id);
        if (openingBalance !== undefined && header.issue_date <= openingBalance.as_of_date) {
          refuse('stock_material_id', `names ${name}, whose Opening Balance ${openingBalance.opening_balance_number} is as of ${openingBalance.as_of_date}: issue_date must be after it`, {
            in_effect_opening_balance: openingBalance,
          });
          continue;
        }
        // The Unit handed over, an active Unit of the Stock Material (#307 R2), then every rule of the converter in it
        // (#305 SQ2), then the quantity it counts in the Request Unit: exact, and whole while the Requestable Material
        // counts in whole numbers (MC-07, ADR 0005), in the order R6 names them.
        const unitId = line.unit_id ?? item.request_unit.unit_id;
        const handedOver = materialUnits.find(({ unit_id }) => unit_id === unitId);
        if (handedOver === undefined) {
          refuse('unit_id', 'names a Unit its Stock Material does not have');
          continue;
        }
        if (!handedOver.is_active) {
          refuse('unit_id', 'names a Unit that is not active on its Stock Material');
          continue;
        }
        const normalized = normalizeQuantity(materialUnits, unitId, line.quantity);
        if (!normalized.ok) {
          refuse('quantity', QUANTITY_REFUSALS[normalized.reason]);
          continue;
        }
        const baseScaled = scaledOf(normalized.base_quantity);
        const requestFactor = scaledOf(requestUnit.conversion_factor!);
        if ((baseScaled * SCALE) % requestFactor !== 0n) {
          refuse('quantity', `does not come out in the Request Unit (${item.request_unit.name}) within four decimal places`);
          continue;
        }
        const scaled = (baseScaled * SCALE) / requestFactor;
        if (requestable.whole_number_only && !isWhole(scaled)) {
          refuse(
            'quantity',
            unitId === item.request_unit.unit_id
              ? 'must be a whole number, as its Requestable Material counts in whole numbers'
              : `comes to ${formatDecimal(scaled)} ${item.request_unit.name} in the Request Unit, which is not a whole number, as its Requestable Material counts in whole numbers`
          );
          continue;
        }
        issuable.push({
          position: line.position,
          item,
          stock_material_id: line.stock_material_id,
          quantity: normalized.original_quantity,
          unit_id: unitId,
          base_unit_id: normalized.conversion_snapshot.base_unit_id,
          conversion_factor: normalized.conversion_snapshot.conversion_factor,
          base_quantity: normalized.base_quantity,
          base_scaled: baseScaled,
          request_unit_quantity: formatDecimal(scaled),
          request_unit_conversion_factor: formatDecimal(requestFactor),
          scaled,
        });
      }
      problems.push(...beyondRemaining(issuable), ...beyondStock(issuable, figures, units));
      if (problems.length > 0) {
        throw new MaterialIssueNotIssuableError(problems);
      }

      const issue = await client.query(
        `INSERT INTO material_issues (material_request_id, issue_date, recipient_name, note, recorded_by) VALUES ($1, $2, $3, $4, $5)
         RETURNING id, issue_number::text`,
        [requestId, header.issue_date, header.recipient_name, header.note, actorId]
      );
      const { id: issueId, issue_number: issueNumber } = issue.rows[0];
      const factLines: IssueLineFacts[] = [];
      for (const line of issuable) {
        const insertedLine = await client.query(
          `INSERT INTO material_issue_lines (material_issue_id, material_request_id, position, requested_item_id, stock_material_id, decision_id, quantity, unit_id,
                                             base_unit_id, conversion_factor, base_quantity, request_unit_quantity, request_unit_conversion_factor)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
           RETURNING id`,
          [
            issueId,
            requestId,
            line.position,
            line.item.id,
            line.stock_material_id,
            line.item.decision_id,
            line.quantity,
            line.unit_id,
            line.base_unit_id,
            line.conversion_factor,
            line.base_quantity,
            line.request_unit_quantity,
            line.request_unit_conversion_factor,
          ]
        );
        const lineId: string = insertedLine.rows[0].id;
        const movementId = await recordStockMovement(client, {
          stock_material_id: line.stock_material_id,
          kind: 'MATERIAL_ISSUE',
          material_issue_line_id: lineId,
          effective_date: header.issue_date,
          original_quantity: line.quantity,
          original_unit_id: line.unit_id,
          conversion_snapshot: { unit_id: line.unit_id, base_unit_id: line.base_unit_id, conversion_factor: line.conversion_factor },
          base_quantity: `-${line.base_quantity}`,
          recorded_by: actorId,
        });
        // F013-T1 (#333 R2): its Stock Movement in effect, as a Receipt Line keeps one.
        await client.query('UPDATE material_issue_lines SET stock_movement_id = $2 WHERE id = $1', [lineId, movementId]);
        const unitNameOf = (unitId: string) => units.get(line.stock_material_id)!.find(({ unit_id }) => unit_id === unitId)!.name;
        factLines.push({
          line_id: lineId,
          position: line.position,
          requested_item_id: line.item.id,
          stock_material: { id: line.stock_material_id, name: lockedStockMaterials.get(line.stock_material_id)! },
          quantity: line.quantity,
          unit: { id: line.unit_id, name: unitNameOf(line.unit_id) },
          base_unit: { id: line.base_unit_id, name: unitNameOf(line.base_unit_id) },
          conversion_factor: line.conversion_factor,
          base_quantity: line.base_quantity,
          request_unit_quantity: line.request_unit_quantity,
          request_unit_conversion_factor: line.request_unit_conversion_factor,
        });
      }
      // F013-T1 (#333 R2, #332 P1): its history from version 1, with the names read under the Stock Material and Unit
      // locks (#175 P6), in the shape 0038 gives a Material Issue recorded before it.
      const facts: IssueFacts = { issue_number: issueNumber, ...header, lines: factLines };
      await client.query(`INSERT INTO material_issue_history (material_issue_id, version, kind, facts, recorded_by) VALUES ($1, 1, 'RECORDED', $2, $3)`, [
        issueId,
        JSON.stringify(facts),
        actorId,
      ]);
      // The Requested Items it handed out for, in the order they first appear in its lines (R7).
      await recordHistory(client, actorId, requestId, 'MATERIAL_ISSUED', [...new Set(issuable.map(({ item }) => item.id))], null, issueId);
      return { material_issue_id: issueId, issue_number: issueNumber };
    });
  }

  /**
   * F013-T6 (#338): voids (ยกเลิกรายการ) the Issue Lines `input.line_ids` of the Material Issue `id`, or every line in
   * effect when it names none, by `actorId` with a reason (R1, R2, Q13). Naming every line in effect voids the Material
   * Issue as a whole (SQ1). It locks the Material Issue FOR UPDATE and checks its version, then its Material Request, under
   * which it reads the Material Returns holding the lines (R4), then the Stock Materials of the lines it voids FOR UPDATE
   * in id order, and reads their Units in statements after those locks (P5). Each voided line gets a Reversal of its
   * Stock Movement, which gives its stock back, so nothing can go below nothing (R3). Both histories record the void (R5).
   */
  async void(actorId: string, id: string, input: VoidIssueInput, { retryToken }: { retryToken: string }): Promise<VoidedMaterialIssue> {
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
    const payload = { material_issue_id: id, expected_version: input.expected_version, reason, line_ids: lineIds };
    return commitOnce(this.db, { actorId, operation: 'material-issue:void', retryToken, payload, explicitContinuation: false }, async (client) => {
      const locked = (await client.query('SELECT version, is_voided, material_request_id, issue_number::text AS issue_number FROM material_issues WHERE id = $1 FOR UPDATE', [id])).rows[0];
      if (locked === undefined) {
        throw new NotFoundError('Material Issue not found');
      }
      if (locked.version !== input.expected_version) {
        throw new StaleBeforeConflictError('The Material Issue changed since it was read', { version: locked.version }, { version: input.expected_version });
      }
      if (locked.is_voided) {
        throw new MaterialIssueVoidedError('The Material Issue is voided: it cannot be voided again', locked.version);
      }
      const requestId: string = locked.material_request_id;
      await lockedMaterialRequest(client, requestId);
      const lines: RecordedIssueLine[] = (
        await client.query(
          `SELECT l.id, l.position, l.requested_item_id, l.stock_material_id, trim_scale(l.quantity)::text AS quantity, l.unit_id, l.base_unit_id,
                  trim_scale(l.conversion_factor)::text AS conversion_factor, trim_scale(l.base_quantity)::text AS base_quantity,
                  trim_scale(l.request_unit_quantity)::text AS request_unit_quantity, trim_scale(l.request_unit_conversion_factor)::text AS request_unit_conversion_factor,
                  l.is_voided, l.stock_movement_id
           FROM material_issue_lines l
           WHERE l.material_issue_id = $1
           ORDER BY l.position`,
          [id]
        )
      ).rows;
      const inEffect = lines.filter(({ is_voided: voided }) => !voided);
      const byId = new Map(lines.map((line) => [line.id, line]));
      lineIds.forEach((lineId, index) => {
        if (!byId.has(lineId)) {
          throw new ValidationError(`line_ids[${index}] is not an Issue Line of this Material Issue`);
        }
      });
      lineIds.forEach((lineId, index) => {
        if (byId.get(lineId)!.is_voided) {
          throw new MaterialIssueVoidedError(`line_ids[${index}] is a voided Issue Line: it cannot be voided again`, locked.version);
        }
      });
      const voiding = lineIds.length === 0 ? inEffect : inEffect.filter(({ id: lineId }) => named.has(lineId));
      const whole = voiding.length === inEffect.length;
      // A Material Return in effect stands on a line it would void (Q14); read under the Material Request lock a Material
      // Return and its void take too (P5).
      const heldBy = await materialReturnsHoldingIssueLines(
        client,
        voiding.map(({ id: lineId }) => lineId)
      );
      if (heldBy.length > 0) {
        throw new MaterialIssueHeldError(heldBy);
      }

      // The Stock Materials of the lines it voids, locked before anything they decide is read (P5).
      const stockMaterialIds = [...new Set(voiding.map(({ stock_material_id: materialId }) => materialId))].sort();
      const names = await lockedStockMaterialsForStock(client, stockMaterialIds);
      const units = new Map<string, StockMaterialUnit[]>();
      for (const materialId of names.keys()) {
        units.set(materialId, await stockMaterialUnitsOf(client, materialId, { locked: true }));
      }
      for (const { stock_movement_id: movementId } of voiding) {
        await reverseStockMovement(client, movementId!, actorId);
      }
      await client.query('UPDATE material_issue_lines SET stock_movement_id = NULL, is_voided = true WHERE id = ANY($1::uuid[])', [voiding.map(({ id: lineId }) => lineId)]);
      const { version } = (await client.query('UPDATE material_issues SET version = version + 1, is_voided = $2 WHERE id = $1 RETURNING version', [id, whole])).rows[0];
      // Each line it voids with the names as they are now, read under the Stock Material and Unit locks (#175 P6, R5).
      const unitOf = (materialId: string, unitId: string) => ({ id: unitId, name: units.get(materialId)!.find(({ unit_id }) => unit_id === unitId)!.name });
      const facts = {
        issue_number: locked.issue_number,
        lines: voiding.map(
          (line): IssueLineFacts => ({
            line_id: line.id,
            position: line.position,
            requested_item_id: line.requested_item_id,
            stock_material: { id: line.stock_material_id, name: names.get(line.stock_material_id)! },
            quantity: line.quantity,
            unit: unitOf(line.stock_material_id, line.unit_id),
            base_unit: unitOf(line.stock_material_id, line.base_unit_id),
            conversion_factor: line.conversion_factor,
            base_quantity: line.base_quantity,
            request_unit_quantity: line.request_unit_quantity,
            request_unit_conversion_factor: line.request_unit_conversion_factor,
          })
        ),
      };
      await client.query(`INSERT INTO material_issue_history (material_issue_id, version, kind, facts, reason, recorded_by) VALUES ($1, $2, 'VOIDED', $3, $4, $5)`, [
        id,
        version,
        JSON.stringify(facts),
        reason,
        actorId,
      ]);
      // The Requested Items of the lines it voids, in the order they first appear in them (R5, P9).
      await recordHistory(client, actorId, requestId, 'MATERIAL_ISSUE_VOIDED', [...new Set(voiding.map(({ requested_item_id: itemId }) => itemId))], null, id);
      return { material_issue_id: id, version };
    });
  }
}

// Per Requested Item, its lines together above its Remaining-to-Issue: a problem on each of them, carrying it (Q8).
const beyondRemaining = (lines: IssuableLine[]): IssueProblem[] => {
  const totals = new Map<string, bigint>();
  for (const { item, scaled } of lines) {
    totals.set(item.id, (totals.get(item.id) ?? 0n) + scaled);
  }
  return lines
    .filter(({ item }) => totals.get(item.id)! > scaledOf(item.remaining_to_issue!))
    .map(({ position, item }) => ({
      field: `lines[${position}].quantity`,
      message: `lines[${position}].quantity takes its Requested Item beyond its Remaining-to-Issue of ${item.remaining_to_issue} ${item.request_unit.name}`,
      remaining_to_issue: item.remaining_to_issue!,
    }));
};

// Per Stock Material, the Base Quantities of its lines together above its Current Stock: a problem on each of them,
// carrying Current Stock and the shortfall in the Base Unit (Q8, MSL-12). Exactly equal is accepted.
const beyondStock = (lines: IssuableLine[], figures: Map<string, { current_stock: string | null }>, units: Map<string, StockMaterialUnit[]>): IssueProblem[] => {
  const totals = new Map<string, bigint>();
  for (const { stock_material_id: id, base_scaled: baseScaled } of lines) {
    totals.set(id, (totals.get(id) ?? 0n) + baseScaled);
  }
  return lines.flatMap(({ position, stock_material_id: id }) => {
    const currentStock = figures.get(id)!.current_stock!;
    const shortfall = totals.get(id)! - scaledOf(currentStock);
    if (shortfall <= 0n) {
      return [];
    }
    const base = units.get(id)!.find(({ is_base }) => is_base)!;
    return [
      {
        field: `lines[${position}].quantity`,
        message: `lines[${position}].quantity takes more than the Current Stock of ${currentStock} ${base.name}, short by ${formatDecimal(shortfall)} ${base.name}`,
        current_stock: currentStock,
        shortfall: formatDecimal(shortfall),
        base_unit: { unit_id: base.unit_id, name: base.name },
      },
    ];
  });
};
