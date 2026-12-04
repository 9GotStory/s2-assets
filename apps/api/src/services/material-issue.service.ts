import pg from 'pg';
import { bangkokDate, isCalendarDate, normalizeLine, normalizeText } from './assignment.service.ts';
import { normalizeQuantity } from './base-quantity.ts';
import { formatDecimal, isWhole, parseDecimal } from './exact-decimal.ts';
import { materialRequestForIssue, requestedItemsForIssue, type RequestedItemForIssue } from './material-request-issuable.ts';
import { ISSUABLE_STATES } from './material-request-state.ts';
import { lockedMaterialRequest, materialRequestStateOf, recordHistory, refuseStale } from './material-request.service.ts';
import { openingBalancesInEffectOf, type InEffectOpeningBalance } from './opening-balance-read.service.ts';
import { requestableMaterialForDecision, type RequestableMaterialForDecision } from './requestable-material-for-decision.ts';
import { commitOnce, rollbackQuietly } from './retryable-write.ts';
import { NotFoundError } from './service-errors.ts';
import { recordStockMovement } from './stock-movements.ts';
import { lockedStockMaterialsForStock, stockFiguresOfStockMaterials, stockMaterialSummariesOf, stockMaterialUnitsOf, type StockMaterialUnit } from './stock-material-read.service.ts';
import { QUANTITY_REFUSALS, uuidOf } from './stock-line-input.ts';
import { ValidationError } from './validation-error.ts';

// F012-T1 (#305): the Material Issue (การจ่ายวัสดุ), the hand-over of Stock Materials against the Allowed Quantity of a
// Material Request's Requested Items, written once with no Draft (#304 P1, P2, Q2, Q3). Until T3 a line is counted in
// the Request Unit; T3 lets it name another active Unit of its Stock Material.

// P11: the lengths of ผู้รับวัสดุ and the note, as a Material Receipt's note.
export const RECIPIENT_NAME_MAX_LENGTH = 200;
export const ISSUE_NOTE_MAX_LENGTH = 2000;

// One line as the write takes it: a Requested Item of the Material Request, a Stock Material and the quantity handed
// over in the Request Unit, a decimal string (#175 P1).
export interface IssueLineInput {
  requested_item_id: string;
  stock_material_id: string;
  quantity: string;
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

// A planned Stock Material as the issue form offers it (R11): its name and status now, whether it is still a current
// Compatible Stock Material, the planned quantity, its stock, its Base Unit, how it counts the Request Unit, and the
// Opening Balance in effect whose As-of Date the Issue Date must follow.
export interface IssueContextStockMaterial {
  stock_material_id: string;
  name: string;
  is_active: boolean;
  is_compatible: boolean;
  planned_quantity: string;
  // In the Base Unit, null while it has no Stock Movement (#270 Q20).
  current_stock: string | null;
  base_unit: { unit_id: string; name: string };
  request_unit: { conversion_factor: string | null; whole_number_only: boolean; is_active: boolean } | null;
  in_effect_opening_balance: InEffectOpeningBalance | null;
}

// A Requested Item with Remaining-to-Issue as the issue form lists it (R11), quantities in its Request Unit.
export interface IssueContextRequestedItem {
  id: string;
  position: number;
  requestable_material: { id: string; name: string; whole_number_only: boolean };
  request_unit: { unit_id: string; name: string };
  requested_quantity: string;
  allowed_quantity: string;
  issued_quantity: string;
  remaining_to_issue: string;
  planned_stock_materials: IssueContextStockMaterial[];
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

// A line once its own rules pass: what it stores and the Stock Movement it adds.
interface IssuableLine {
  position: number;
  item: RequestedItemForIssue;
  stock_material_id: string;
  quantity: string;
  scaled: bigint;
  base_unit_id: string;
  conversion_factor: string;
  base_quantity: string;
  base_scaled: bigint;
}

const scaledOf = (checked: string): bigint => (parseDecimal(checked) as { scaled: bigint }).scaled;

// A quantity as the retry fingerprint keeps it: as stored when it is one, so "1.50" and "1.5" save alike; as given
// otherwise, which the write refuses (#305 fingerprint plan).
const storedOf = (quantity: string): string => {
  const parsed = parseDecimal(quantity);
  return parsed.ok && parsed.scaled > 0n ? formatDecimal(parsed.scaled) : quantity;
};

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
   * Remaining-to-Issue in the order asked, with each Stock Material its current Decision plans.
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
    const plannedIds = [...new Set(items.flatMap(({ planned_allocations }) => planned_allocations.map(({ stock_material_id }) => stock_material_id)))];
    const summaries = new Map((await stockMaterialSummariesOf(client, plannedIds)).map((summary) => [summary.stock_material_id, summary]));
    const figures = await stockFiguresOfStockMaterials(client, plannedIds);
    const openingBalances = await openingBalancesInEffectOf(client, plannedIds);
    const requestedItems: IssueContextRequestedItem[] = [];
    for (const item of items) {
      const requestable = await requestableMaterialForDecision(client, item.requestable_material_id);
      requestedItems.push({
        id: item.id,
        position: item.position,
        requestable_material: { id: item.requestable_material_id, name: requestable.name, whole_number_only: requestable.whole_number_only },
        request_unit: item.request_unit,
        requested_quantity: item.requested_quantity,
        allowed_quantity: item.allowed_quantity!,
        issued_quantity: item.issued_quantity,
        remaining_to_issue: item.remaining_to_issue!,
        planned_stock_materials: item.planned_allocations.map(({ stock_material_id, quantity }) => {
          const { name, is_active, units } = summaries.get(stock_material_id)!;
          const base = units.find(({ is_base }) => is_base)!;
          const unit = units.find(({ unit_id }) => unit_id === item.request_unit.unit_id);
          return {
            stock_material_id,
            name,
            is_active,
            is_compatible: requestable.compatible_stock_material_ids.includes(stock_material_id),
            planned_quantity: quantity,
            current_stock: figures.get(stock_material_id)!.current_stock,
            base_unit: { unit_id: base.unit_id, name: base.name },
            request_unit: unit ? { conversion_factor: unit.conversion_factor, whole_number_only: unit.whole_number_only, is_active: unit.is_active } : null,
            in_effect_opening_balance: openingBalances.get(stock_material_id) ?? null,
          };
        }),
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
    }));
    const payload = {
      material_request_id: requestId,
      expected_version: input.expected_version,
      ...header,
      lines: lines.map(({ requested_item_id, stock_material_id, quantity }) => ({ requested_item_id, stock_material_id, quantity: storedOf(quantity) })),
    };
    return commitOnce(this.db, { actorId, operation: 'material-issue:record', retryToken, payload, explicitContinuation: false }, async (client) => {
      const stored = await lockedMaterialRequest(client, requestId);
      if (!stored) {
        throw new NotFoundError('Material Request not found');
      }
      refuseStale({ version: stored.version, state: await materialRequestStateOf(client, requestId) }, input.expected_version);
      const items = new Map((await requestedItemsForIssue(client, requestId)).map((item) => [item.id, item]));
      const ofRequest = lines.filter(({ requested_item_id }) => items.has(requested_item_id));
      const requestables = new Map<string, RequestableMaterialForDecision>();
      for (const id of [...new Set(ofRequest.map(({ requested_item_id }) => items.get(requested_item_id)!.requestable_material_id))].sort()) {
        requestables.set(id, await requestableMaterialForDecision(client, id, { locked: true }));
      }
      const stockMaterialIds = [...new Set(lines.map(({ stock_material_id }) => stock_material_id))].sort();
      const names = await lockedStockMaterialsForStock(client, stockMaterialIds);
      const units = new Map<string, StockMaterialUnit[]>();
      for (const id of names.keys()) {
        units.set(id, await stockMaterialUnitsOf(client, id, { locked: true }));
      }
      const figures = await stockFiguresOfStockMaterials(client, [...names.keys()]);
      const openingBalances = await openingBalancesInEffectOf(client, [...names.keys()]);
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
        const name = names.get(line.stock_material_id)!;
        const { current_stock: currentStock } = figures.get(line.stock_material_id)!;
        if (currentStock === null) {
          refuse('stock_material_id', `names ${name}, which has no Stock Movement`);
          continue;
        }
        const materialUnits = units.get(line.stock_material_id)!;
        // The Request Unit an active Unit of it; an active Unit always has its Conversion Factor (0026).
        if (!materialUnits.find(({ unit_id }) => unit_id === item.request_unit.unit_id)?.is_active) {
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
        const parsed = parseDecimal(line.quantity);
        if (!parsed.ok) {
          refuse('quantity', QUANTITY_REFUSALS[parsed.reason]);
          continue;
        }
        if (parsed.scaled <= 0n) {
          refuse('quantity', QUANTITY_REFUSALS.NOT_GREATER_THAN_ZERO);
          continue;
        }
        // A whole number while the Requestable Material counts in whole numbers (MC-07), then the converter's rules (SQ2).
        if (requestable.whole_number_only && !isWhole(parsed.scaled)) {
          refuse('quantity', 'must be a whole number, as its Requestable Material counts in whole numbers');
          continue;
        }
        const normalized = normalizeQuantity(materialUnits, item.request_unit.unit_id, line.quantity);
        if (!normalized.ok) {
          refuse('quantity', QUANTITY_REFUSALS[normalized.reason]);
          continue;
        }
        issuable.push({
          position: line.position,
          item,
          stock_material_id: line.stock_material_id,
          quantity: normalized.original_quantity,
          scaled: parsed.scaled,
          base_unit_id: normalized.conversion_snapshot.base_unit_id,
          conversion_factor: normalized.conversion_snapshot.conversion_factor,
          base_quantity: normalized.base_quantity,
          base_scaled: scaledOf(normalized.base_quantity),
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
      for (const line of issuable) {
        // Until T3 the Unit handed over is the Request Unit, so the line counts its own quantity at its own factor.
        const stored = await client.query(
          `INSERT INTO material_issue_lines (material_issue_id, material_request_id, position, requested_item_id, stock_material_id, decision_id, quantity, unit_id,
                                             base_unit_id, conversion_factor, base_quantity, request_unit_quantity, request_unit_conversion_factor)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $7, $10)
           RETURNING id`,
          [issueId, requestId, line.position, line.item.id, line.stock_material_id, line.item.decision_id, line.quantity, line.item.request_unit.unit_id, line.base_unit_id, line.conversion_factor, line.base_quantity]
        );
        await recordStockMovement(client, {
          stock_material_id: line.stock_material_id,
          kind: 'MATERIAL_ISSUE',
          material_issue_line_id: stored.rows[0].id,
          effective_date: header.issue_date,
          original_quantity: line.quantity,
          original_unit_id: line.item.request_unit.unit_id,
          conversion_snapshot: { unit_id: line.item.request_unit.unit_id, base_unit_id: line.base_unit_id, conversion_factor: line.conversion_factor },
          base_quantity: `-${line.base_quantity}`,
          recorded_by: actorId,
        });
      }
      // The Requested Items it handed out for, in the order they first appear in its lines (R7).
      await recordHistory(client, actorId, requestId, 'MATERIAL_ISSUED', [...new Set(issuable.map(({ item }) => item.id))], null, issueId);
      return { material_issue_id: issueId, issue_number: issueNumber };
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
