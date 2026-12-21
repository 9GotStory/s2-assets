import { normalizeQuantity } from './base-quantity.ts';
import { formatDecimal, isWhole, parseDecimal, SCALE } from './exact-decimal.ts';
import type { IssueProblem } from './material-issue.service.ts';
import type { RequestedItemForIssue } from './material-request-issuable.ts';
import type { InEffectMaterialReturn, IssueLineReturns } from './material-return-read.service.ts';
import type { InEffectOpeningBalance } from './opening-balance-read.service.ts';
import { QUANTITY_REFUSALS } from './stock-line-input.ts';
import type { StockMaterialUnit } from './stock-material-read.service.ts';

// F013-T7 (#339): what an Issue Correction (แก้ไขรายการที่บันทึกผิด) does, worked out from the Material Issue as the request
// sends it and its facts as read under the lock order (#332 Q13–Q15, P5): the problems that refuse it, the lines it
// changes and adds with what each now holds, the Material Returns that hold a line it would take from, and the history
// entry "corrected". It reads and writes nothing itself; MaterialIssueService.correct reads its facts and writes what it
// answers (start decision 7899643146).
//
// It works as a Receipt Correction does (stock-line-correction.ts), but an Issue Line keeps a second snapshot, the
// Request Unit's factor that counts it against its Requested Item (ADR 0005): a quantity-only fix keeps both, and a
// Unit or Stock Material change or a recalculation takes both of today's (R3), so the lines are planned here.

// An Issue Line as the correction reads it under the lock. Quantities are decimal strings without trailing zeros.
export interface CorrectionRecordedLine {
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

// A line the correction changes, once its shape is checked (R2).
export interface ChangedIssueLine {
  line_id: string;
  stock_material_id: string;
  unit_id: string;
  quantity: string;
  // คำนวณใหม่ด้วยอัตราแปลงปัจจุบัน.
  recalculate: boolean;
}

// A line the correction adds (R2).
export interface AddedIssueLine {
  requested_item_id: string;
  stock_material_id: string;
  unit_id: string;
  quantity: string;
}

// The Material Issue as the correction sends it, once its shape is checked: the retry fingerprint covers it.
export interface IssueCorrectionFacts {
  issue_date: string;
  recipient_name: string | null;
  note: string | null;
  lines: ChangedIssueLine[];
  added_lines: AddedIssueLine[];
  reason: string;
}

type HoldingMaterialReturn = IssueLineReturns['holders'][number];

// A Requestable Material as the correction reads it under its FOR SHARE lock.
export interface CorrectionRequestable {
  whole_number_only: boolean;
  compatible_stock_material_ids: string[];
}

export interface IssueCorrectionReads {
  header: { issue_number: string; issue_date: string; recipient_name: string | null; note: string | null };
  // The day the Material Request was made and today, both in Asia/Bangkok.
  requestDate: string;
  today: string;
  // Every Issue Line, voided ones included, by position.
  recorded: CorrectionRecordedLine[];
  // Every Requested Item of the Material Request.
  items: Map<string, RequestedItemForIssue>;
  // Of the Requested Item of each line it changes or adds: its Requestable Material.
  requestables: Map<string, CorrectionRequestable>;
  // Of every Stock Material a line that moves names before and after: its name, Units and Opening Balance in effect.
  names: Map<string, string>;
  units: Map<string, StockMaterialUnit[]>;
  openingBalances: Map<string, InEffectOpeningBalance>;
  // Of each Issue Line in effect: what came back of it (R6, SQ1).
  returns: Map<string, IssueLineReturns>;
}

// What an Issue Line holds: its Stock Material, Unit and quantity, and the factors and quantities it is counted by.
export interface IssueLineValues {
  stock_material_id: string;
  unit_id: string;
  quantity: string;
  base_unit_id: string;
  conversion_factor: string;
  base_quantity: string;
  request_unit_quantity: string;
  request_unit_conversion_factor: string;
}

// A recorded line the correction changes, by its own facts or by the Issue Date, and what it holds after: its Stock
// Movement is reversed and recorded again (R4).
export interface PlannedChangedLine {
  recorded: CorrectionRecordedLine;
  after: IssueLineValues;
}

export interface PlannedAddedLine {
  id: string;
  position: number;
  item: RequestedItemForIssue;
  after: IssueLineValues;
}

// A rule of Q14 a line or the Issue Date breaks, with the Material Returns in effect that hold it (R6).
export interface HeldProblem {
  field: string;
  message: string;
  held_by: InEffectMaterialReturn[];
}

export interface IssueCorrectionPlan {
  problems: IssueProblem[];
  held: HeldProblem[];
  changed: PlannedChangedLine[];
  added: PlannedAddedLine[];
  // The history entry's facts, or null when the correction changes nothing (SQ5).
  history: Record<string, unknown> | null;
  // The Requested Items the Material Request's history entry names (SQ3).
  requestedItemIds: string[];
}

const scaledOf = (decimal: string): bigint => (parseDecimal(decimal) as { scaled: bigint }).scaled;
// A sent quantity that is no decimal has no `scaled`, so it is a change, which its line's quantity rules refuse.
const sameQuantity = (sent: string, stored: string): boolean => scaledOf(sent) === scaledOf(stored);
const named = ({ material_return_id: id, return_number: number }: InEffectMaterialReturn): InEffectMaterialReturn => ({ material_return_id: id, return_number: number });
const returnNumbers = (returns: InEffectMaterialReturn[]): string => returns.map(({ return_number: number }) => `Material Return ${number}`).join(', ');

/**
 * The Issue Correction of the Material Issue read as `reads`, sending `facts`: added lines take the ids `newLineIds`.
 */
export function planIssueCorrection(facts: IssueCorrectionFacts, reads: IssueCorrectionReads, newLineIds: string[]): IssueCorrectionPlan {
  const problems: IssueProblem[] = [];
  const held: HeldProblem[] = [];
  const dateChanged = facts.issue_date !== reads.header.issue_date;
  const refuse = (field: string, message: string, extra: Partial<IssueProblem> = {}) => problems.push({ field, message: `${field} ${message}`, ...extra });

  if (facts.issue_date > reads.today) {
    refuse('issue_date', `must not be after today (${reads.today}, Asia/Bangkok)`);
  }
  if (facts.issue_date < reads.requestDate) {
    refuse('issue_date', `must not be before the day the Material Request was made (${reads.requestDate}, Asia/Bangkok)`);
  }

  // What a line holds in `unitId` and `quantity` of `stockMaterialId`, counted against `item`: by the factors recorded
  // then (`snapshot`), whatever the Units are now (Q29), or by today's of active Units (R3); null with its problems named.
  const valuesOf = (
    field: string,
    item: RequestedItemForIssue,
    stockMaterialId: string,
    unitId: string,
    quantity: string,
    snapshot: { conversion_factor: string; request_unit_conversion_factor: string } | null
  ): IssueLineValues | null => {
    const name = reads.names.get(stockMaterialId)!;
    let units = reads.units.get(stockMaterialId)!;
    let requestFactor: string;
    if (snapshot === null) {
      const handedOver = units.find(({ unit_id: id }) => id === unitId);
      if (handedOver === undefined) {
        refuse(`${field}.unit_id`, 'names a Unit its Stock Material does not have');
        return null;
      }
      if (!handedOver.is_active) {
        refuse(`${field}.unit_id`, 'names a Unit that is not active on its Stock Material');
        return null;
      }
      // The Request Unit an active Unit of it, whose Conversion Factor counts the line in the Request Unit; an active
      // Unit always has its Conversion Factor (0026).
      const requestUnit = units.find(({ unit_id: id }) => id === item.request_unit.unit_id);
      if (!requestUnit?.is_active) {
        refuse(`${field}.stock_material_id`, `names ${name}, which does not count the Request Unit as an active Unit`);
        return null;
      }
      requestFactor = requestUnit.conversion_factor!;
    } else {
      // normalizeQuantity reads the factor of the Unit handed over alone.
      units = units.map((unit) => ({ ...unit, conversion_factor: snapshot.conversion_factor }));
      requestFactor = snapshot.request_unit_conversion_factor;
    }
    const normalized = normalizeQuantity(units, unitId, quantity);
    if (!normalized.ok) {
      refuse(`${field}.quantity`, QUANTITY_REFUSALS[normalized.reason]);
      return null;
    }
    const baseScaled = scaledOf(normalized.base_quantity);
    const factor = scaledOf(requestFactor);
    if ((baseScaled * SCALE) % factor !== 0n) {
      refuse(`${field}.quantity`, `does not come out in the Request Unit (${item.request_unit.name}) within four decimal places`);
      return null;
    }
    const scaled = (baseScaled * SCALE) / factor;
    if (reads.requestables.get(item.id)!.whole_number_only && !isWhole(scaled)) {
      refuse(`${field}.quantity`, `comes to ${formatDecimal(scaled)} ${item.request_unit.name} in the Request Unit, which is not a whole number, as its Requestable Material counts in whole numbers`);
      return null;
    }
    return {
      stock_material_id: stockMaterialId,
      unit_id: unitId,
      quantity: normalized.original_quantity,
      base_unit_id: normalized.conversion_snapshot.base_unit_id,
      conversion_factor: normalized.conversion_snapshot.conversion_factor,
      base_quantity: normalized.base_quantity,
      request_unit_quantity: formatDecimal(scaled),
      request_unit_conversion_factor: formatDecimal(factor),
    };
  };

  // A changed or added line's Stock Material: the line's own, or a current Compatible Stock Material of its Requested
  // Item's Requestable Material, Inactive or not (MC-14).
  const compatible = (field: string, item: RequestedItemForIssue, stockMaterialId: string): boolean => {
    if (reads.requestables.get(item.id)!.compatible_stock_material_ids.includes(stockMaterialId)) {
      return true;
    }
    refuse(`${field}.stock_material_id`, 'is not a Compatible Stock Material of the Requestable Material');
    return false;
  };

  const sentOf = new Map(facts.lines.map((line, index) => [line.line_id, { line, field: `lines[${index}]` }]));
  const inEffect = reads.recorded.filter(({ is_voided: voided }) => !voided);
  const changed: PlannedChangedLine[] = [];
  // Each line in effect after the correction with the field that names it, for the pair and Allowed Quantity rules.
  const after: { field: string; item: RequestedItemForIssue; values: IssueLineValues; before: string; sent: boolean }[] = [];
  // Each line that takes a new Stock Movement, with the field a problem of its date names.
  const stocked: { field: string; values: IssueLineValues }[] = [];
  for (const recorded of inEffect) {
    const sent = sentOf.get(recorded.id);
    const item = reads.items.get(recorded.requested_item_id)!;
    const field = sent?.field ?? `the Issue Line at position ${recorded.position}`;
    const line = sent?.line ?? { line_id: recorded.id, stock_material_id: recorded.stock_material_id, unit_id: recorded.unit_id, quantity: recorded.quantity, recalculate: false };
    const materialChanged = line.stock_material_id !== recorded.stock_material_id;
    const pairChanged = materialChanged || line.unit_id !== recorded.unit_id;
    const quantityChanged = !sameQuantity(line.quantity, recorded.quantity);
    let values: IssueLineValues | null = recorded;
    if (pairChanged || line.recalculate) {
      if (materialChanged && !compatible(field, item, line.stock_material_id)) {
        continue;
      }
      values = valuesOf(field, item, line.stock_material_id, line.unit_id, line.quantity, null);
    } else if (quantityChanged) {
      values = valuesOf(field, item, line.stock_material_id, line.unit_id, line.quantity, recorded);
    }
    if (values === null) {
      continue;
    }
    // A recalculation that finds the factors recorded then changes nothing by itself (SQ5).
    const ownChange =
      pairChanged ||
      quantityChanged ||
      values.conversion_factor !== recorded.conversion_factor ||
      values.request_unit_conversion_factor !== recorded.request_unit_conversion_factor;
    after.push({ field, item, values, before: recorded.request_unit_quantity, sent: sent !== undefined });
    if (ownChange || dateChanged) {
      changed.push({ recorded, after: values });
      // A line the request leaves out moves only with the Issue Date, which the problem names.
      stocked.push({ field: sent === undefined ? 'issue_date' : `${field}.stock_material_id`, values });
    }

    // Q14: what Material Returns in effect name of the line holds it (R6); SQ1: a voided one holds its Stock Material.
    const returns = reads.returns.get(recorded.id)!;
    if (materialChanged) {
      if (returns.holders.length > 0) {
        held.push({
          field: `${field}.stock_material_id`,
          message: `${field}.stock_material_id would move the line from the Stock Material that ${returnNumbers(returns.holders)} took back`,
          held_by: returns.holders.map(named),
        });
      } else if (returns.naming.length > 0) {
        // None of them in effect.
        refuse(`${field}.stock_material_id`, `cannot change: ${returnNumbers(returns.naming)}, voided, named the line; void the Issue Line and add a line in the Stock Material instead`, {
          voided_material_returns: returns.naming,
        });
      }
    } else if (scaledOf(values.base_quantity) < scaledOf(returns.returned)) {
      held.push({
        field: `${field}.quantity`,
        message: `${field}.quantity would take the line below the ${returns.returned} its Material Returns took back (${returnNumbers(returns.holders)})`,
        held_by: returns.holders.map(named),
      });
    }
  }

  // The lines it adds, each for a Requested Item of the Material Request with an Allowed Quantity (SQ6).
  const added: PlannedAddedLine[] = [];
  facts.added_lines.forEach((line, index) => {
    const field = `added_lines[${index}]`;
    const item = reads.items.get(line.requested_item_id);
    if (item === undefined) {
      refuse(`${field}.requested_item_id`, 'is not a Requested Item of this Material Request');
      return;
    }
    if (item.allowed_quantity === null) {
      refuse(`${field}.requested_item_id`, 'has no Allowed Quantity: its Requested Item is not decided');
      return;
    }
    if (!compatible(field, item, line.stock_material_id)) {
      return;
    }
    const values = valuesOf(field, item, line.stock_material_id, line.unit_id, line.quantity, null);
    if (values === null) {
      return;
    }
    after.push({ field, item, values, before: '0', sent: true });
    stocked.push({ field: `${field}.stock_material_id`, values });
    added.push({ id: newLineIds[added.length], position: reads.recorded.length + added.length, item, after: values });
  });

  // A Requested Item and Stock Material pair once among the lines in effect.
  const seen = new Map<string, string>();
  // The lines it leaves out first: two of them never share a pair, so the problem names a line the request sends.
  for (const { field, item, values } of [...after.filter(({ sent }) => !sent), ...after.filter(({ sent }) => sent)]) {
    const pair = `${item.id} ${values.stock_material_id}`;
    const earlier = seen.get(pair);
    if (earlier !== undefined) {
      refuse(`${field}.stock_material_id`, `names the Requested Item and Stock Material of ${earlier} again`);
    }
    seen.set(pair, field);
  }

  // The Issued Quantity of each Requested Item it changes, every Material Issue in effect counted as corrected, at most
  // its Allowed Quantity, a Cancelled remainder included (Q15, SQ6).
  const changes = new Map<string, bigint>();
  for (const { item, values, before } of after) {
    changes.set(item.id, (changes.get(item.id) ?? 0n) + scaledOf(values.request_unit_quantity) - scaledOf(before));
  }
  for (const { field, item, values, before } of after) {
    const issued = scaledOf(item.issued_quantity) + changes.get(item.id)!;
    // A line in effect or added is of a Requested Item with an Allowed Quantity (SQ6).
    const allowed = item.allowed_quantity!;
    if (values.request_unit_quantity !== before && issued > scaledOf(allowed)) {
      refuse(`${field}.quantity`, `takes its Requested Item's Issued Quantity to ${formatDecimal(issued)} ${item.request_unit.name}, beyond its Allowed Quantity of ${allowed} ${item.request_unit.name}`, {
        allowed_quantity: allowed,
        issued_quantity: formatDecimal(issued),
      });
    }
  }

  // The Issue Date after the As-of Date of the Opening Balance in effect of each Stock Material a new Stock Movement
  // takes (#304 Q4), and no later than the Material Return Date of a Material Return in effect naming its lines (Q14).
  for (const { field, values } of stocked) {
    const openingBalance = reads.openingBalances.get(values.stock_material_id);
    if (openingBalance !== undefined && facts.issue_date <= openingBalance.as_of_date) {
      refuse(field, `names ${reads.names.get(values.stock_material_id)!}, whose Opening Balance ${openingBalance.opening_balance_number} is as of ${openingBalance.as_of_date}: issue_date must be after it`, {
        in_effect_opening_balance: openingBalance,
      });
    }
  }
  if (dateChanged) {
    const later = new Map<string, HoldingMaterialReturn>();
    for (const { holders } of reads.returns.values()) {
      holders.filter(({ return_date: date }) => date < facts.issue_date).forEach((holder) => later.set(holder.material_return_id, holder));
    }
    if (later.size > 0) {
      const heldBy = [...later.values()].sort((a, b) => Number(BigInt(a.return_number) - BigInt(b.return_number)));
      held.push({
        field: 'issue_date',
        message: `issue_date would come after the Material Return Date of ${returnNumbers(heldBy)}`,
        held_by: heldBy.map(named),
      });
    }
  }

  return { problems, held, changed, added, ...historyOf(facts, reads, changed, added) };
}

// The history entry of the correction (R10) and the Requested Items its Material Request's entry names (SQ3).
const historyOf = (facts: IssueCorrectionFacts, reads: IssueCorrectionReads, changed: PlannedChangedLine[], added: PlannedAddedLine[]): Pick<IssueCorrectionPlan, 'history' | 'requestedItemIds'> => {
  const factsOf = (requestedItemId: string, values: IssueLineValues) => {
    const unitOf = (unitId: string) => ({ id: unitId, name: reads.units.get(values.stock_material_id)!.find(({ unit_id: id }) => id === unitId)!.name });
    return {
      requested_item_id: requestedItemId,
      stock_material: { id: values.stock_material_id, name: reads.names.get(values.stock_material_id)! },
      unit: unitOf(values.unit_id),
      quantity: values.quantity,
      base_unit: unitOf(values.base_unit_id),
      conversion_factor: values.conversion_factor,
      base_quantity: values.base_quantity,
      request_unit_quantity: values.request_unit_quantity,
      request_unit_conversion_factor: values.request_unit_conversion_factor,
    };
  };
  // A line that moves records its factors and quantities before and after, an unchanged one included (#237 review
  // decision 1, 7180557100).
  const COUNTED = ['conversion_factor', 'base_quantity', 'request_unit_quantity', 'request_unit_conversion_factor'];
  const lines: Record<string, unknown>[] = [];
  for (const { recorded, after } of changed) {
    const before: Record<string, unknown> = factsOf(recorded.requested_item_id, recorded);
    const now: Record<string, unknown> = factsOf(recorded.requested_item_id, after);
    const changes = Object.keys(before)
      .filter((key) => COUNTED.includes(key) || JSON.stringify(before[key]) !== JSON.stringify(now[key]))
      .map((key) => ({ field: key, before: before[key], after: now[key] }));
    lines.push({ change: 'CHANGED', line_id: recorded.id, position: recorded.position, changes });
  }
  for (const { id, position, item, after } of added) {
    lines.push({ change: 'ADDED', line_id: id, position, line: factsOf(item.id, after) });
  }
  const changes: Record<string, unknown>[] = [];
  for (const field of ['issue_date', 'recipient_name', 'note'] as const) {
    if (facts[field] !== reads.header[field]) {
      changes.push({ field, before: reads.header[field], after: facts[field] });
    }
  }
  const history = changes.length + lines.length === 0 ? null : { issue_number: reads.header.issue_number, changes, lines };
  const touched = [...changed.map(({ recorded }) => recorded.requested_item_id), ...added.map(({ item }) => item.id)];
  const requestedItemIds = [
    ...new Set(touched.length > 0 ? touched : reads.recorded.filter(({ is_voided: voided }) => !voided).map(({ requested_item_id: itemId }) => itemId)),
  ];
  return { history, requestedItemIds };
};
