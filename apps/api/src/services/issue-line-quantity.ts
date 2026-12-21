import { normalizeQuantity } from './base-quantity.ts';
import { formatDecimal, isWhole, parseDecimal, SCALE } from './exact-decimal.ts';
import { QUANTITY_REFUSALS } from './stock-line-input.ts';
import type { StockMaterialUnit } from './stock-material-read.service.ts';

// The rules of an Issue Line's Unit and quantity, which a Material Issue (F012-T1, #305; F012-T3, #307) and an Issue
// Correction (F013-T7, #339 R3, R5) share.

// What an Issue Line holds in its Unit, its Base Unit and the Request Unit, with both snapshots (ADR 0005). Quantities
// and factors are decimal strings without trailing zeros.
export interface IssueLineQuantity {
  quantity: string;
  unit_id: string;
  base_unit_id: string;
  conversion_factor: string;
  base_quantity: string;
  request_unit_quantity: string;
  request_unit_conversion_factor: string;
}

// What an Issue Line holds of its Stock Material.
export interface IssueLineValues extends IssueLineQuantity {
  stock_material_id: string;
}

// An Issue Line as a void and an Issue Correction read it under the Material Issue's lock.
export interface RecordedIssueLine extends IssueLineValues {
  id: string;
  position: number;
  requested_item_id: string;
  is_voided: boolean;
  stock_movement_id: string | null;
}

const scaledOf = (checked: string): bigint => (parseDecimal(checked) as { scaled: bigint }).scaled;

/** Why `unitId` is no active Unit of a Stock Material with `units`, or null when it is one. */
export const unitRefusal = (units: StockMaterialUnit[], unitId: string): string | null => {
  const unit = units.find(({ unit_id: id }) => id === unitId);
  if (unit === undefined) {
    return 'names a Unit its Stock Material does not have';
  }
  return unit.is_active ? null : 'names a Unit that is not active on its Stock Material';
};

// What an Issue Line is counted against: the Request Unit, its Conversion Factor on the Stock Material, and whether the
// Requestable Material counts in whole numbers.
interface RequestUnitRule {
  unit: { unit_id: string; name: string };
  conversion_factor: string;
  whole_number_only: boolean;
}

/**
 * What `quantity` of the Unit `unitId` comes to, by the factors of `units` and `request`: every rule of the converter
 * (#305 SQ2), then its count in the Request Unit, exact, and whole while the Requestable Material counts in whole numbers
 * (MC-07, ADR 0005). Refused, it answers why. `scaled` is that count in ten-thousandths: a Request Unit smaller than the
 * Base Unit may take it past what a quantity may be, where `parseDecimal` refuses it, and the caller's cap answers it.
 */
export const issueLineQuantityOf = (
  units: StockMaterialUnit[],
  unitId: string,
  quantity: string,
  request: RequestUnitRule
): { ok: true; amounts: IssueLineQuantity; scaled: bigint } | { ok: false; refusal: string } => {
  const normalized = normalizeQuantity(units, unitId, quantity);
  if (!normalized.ok) {
    return { ok: false, refusal: QUANTITY_REFUSALS[normalized.reason] };
  }
  const baseScaled = scaledOf(normalized.base_quantity);
  const factor = scaledOf(request.conversion_factor);
  if ((baseScaled * SCALE) % factor !== 0n) {
    return { ok: false, refusal: `does not come out in the Request Unit (${request.unit.name}) within four decimal places` };
  }
  const scaled = (baseScaled * SCALE) / factor;
  if (request.whole_number_only && !isWhole(scaled)) {
    return {
      ok: false,
      refusal:
        unitId === request.unit.unit_id
          ? 'must be a whole number, as its Requestable Material counts in whole numbers'
          : `comes to ${formatDecimal(scaled)} ${request.unit.name} in the Request Unit, which is not a whole number, as its Requestable Material counts in whole numbers`,
    };
  }
  return {
    ok: true,
    scaled,
    amounts: {
      quantity: normalized.original_quantity,
      unit_id: unitId,
      base_unit_id: normalized.conversion_snapshot.base_unit_id,
      conversion_factor: normalized.conversion_snapshot.conversion_factor,
      base_quantity: normalized.base_quantity,
      request_unit_quantity: formatDecimal(scaled),
      request_unit_conversion_factor: formatDecimal(factor),
    },
  };
};
