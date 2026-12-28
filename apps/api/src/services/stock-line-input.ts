import { normalizeQuantity, type QuantityRefusal } from './base-quantity.ts';
import type { StockMaterialUnit } from './stock-material-read.service.ts';
import { isValidUuid } from './capability.service.ts';
import { formatDecimal, parseDecimal, scaledOfStored } from './exact-decimal.ts';
import type { RefusalReason } from './refusal-reason.ts';
import { ValidationError } from './validation-error.ts';

// F010-T3 (#234): what a Draft line of a stock record checks as it is typed, shared by the Opening Balance (T2) and the
// Material Receipt (T3) (#231 Q9, Q25, Numbers). Every quantity and price is a decimal string, never floating point
// (#175 P1).

// Why Feature 008's quantity normalization refuses a quantity, as a confirm names it (#177 decisions). An unknown Unit
// or factor cannot reach it: a Stock Material keeps every Unit it ever had, and only an Inactive one lacks a factor.
export const QUANTITY_REFUSALS: Record<QuantityRefusal, string> = {
  UNKNOWN_UNIT: 'names a Unit its Stock Material does not have',
  UNKNOWN_CONVERSION_FACTOR: 'names a Unit without a Conversion Factor',
  NOT_A_DECIMAL: 'must be a decimal number',
  TOO_MANY_DECIMAL_PLACES: 'must have at most four decimal places',
  OUT_OF_RANGE: 'is too large',
  NOT_GREATER_THAN_ZERO: 'must be greater than 0',
  LESS_THAN_ZERO: 'must be at least 0',
  FRACTION_IN_WHOLE_NUMBER_UNIT: 'must be a whole number in its Unit',
  BASE_QUANTITY_TOO_MANY_DECIMAL_PLACES: 'gives a Base Quantity with more than four decimal places',
  BASE_QUANTITY_OUT_OF_RANGE: 'gives a Base Quantity that is too large',
  BASE_QUANTITY_NOT_WHOLE: 'gives a Base Quantity that is not whole, as its Base Unit counts in whole numbers',
};

/**
 * F013-T1 (#333 SQ3): a line's quantity in the Unit it names, an active Unit of its Stock Material (`materialUnits`), by
 * every rule of the converter (MC-06, MC-08), or null once `refuse` has the first rule it breaks. Both kinds of Material
 * Return (#335 R2) and a Stock Adjustment (F013-T8, #340 R2) take their lines through it, and a count its quantity, with
 * `zeroAllowed` (F014-T2, #394 R4).
 */
export const quantityIn = (
  materialUnits: StockMaterialUnit[],
  line: { unit_id: string; quantity: string },
  refuse: (field: string, message: string, reason: RefusalReason) => void,
  options: { zeroAllowed?: boolean } = {}
) => {
  const unit = materialUnits.find(({ unit_id }) => unit_id === line.unit_id);
  if (unit === undefined) {
    refuse('unit_id', 'names a Unit its Stock Material does not have', { code: 'UNKNOWN_UNIT' });
    return null;
  }
  if (!unit.is_active) {
    refuse('unit_id', 'names a Unit that is not active on its Stock Material', { code: 'INACTIVE_UNIT' });
    return null;
  }
  const normalized = normalizeQuantity(materialUnits, line.unit_id, line.quantity, options);
  if (!normalized.ok) {
    refuse('quantity', QUANTITY_REFUSALS[normalized.reason], { code: normalized.reason });
    return null;
  }
  return normalized;
};

// A Stock Material and Unit pair as one key: a stock record holds each pair once (Q9), and a Material Receipt's voided
// line keeps its own (#237 start decision 1).
export const pairKey = (line: { stock_material_id: string; unit_id: string }): string => `${line.stock_material_id} ${line.unit_id}`;

/**
 * A quantity present on a Draft line, checked as it is typed: greater than 0, at most four decimal places, never
 * rounded (Q25). PostgreSQL stores it as a number, and the reads give it without trailing zeros. A Requested Quantity
 * takes the same checks (#202 Q10, #384).
 */
export const draftQuantityOf = (value: string, field: string): string => {
  const parsed = parseDecimal(value);
  if (!parsed.ok) {
    throw new ValidationError(`${field} ${QUANTITY_REFUSALS[parsed.reason]}`, { field, code: parsed.reason });
  }
  if (parsed.scaled <= 0n) {
    throw new ValidationError(`${field} ${QUANTITY_REFUSALS.NOT_GREATER_THAN_ZERO}`, { field, code: 'NOT_GREATER_THAN_ZERO' });
  }
  return value;
};

/**
 * F010-T6 (#237): a decimal string already checked, written as PostgreSQL reads it back, so a correction compares equal
 * values as equal. F010-T7 (#238): the Opening Balance correction uses it too.
 */
export const asStored = (value: string): string => formatDecimal(scaledOfStored(value));

/**
 * A quantity as a retry fingerprint keeps it: as stored when it is a decimal, so "1.50" and "1.5" save alike; as given
 * otherwise, which the write refuses (#305 fingerprint plan). F013-T1 (#333): the Material Return's fingerprint too.
 */
export const fingerprintQuantity = (quantity: string): string => {
  const parsed = parseDecimal(quantity);
  return parsed.ok ? formatDecimal(parsed.scaled) : quantity;
};

/** A UUID, in lower case. */
export const uuidOf = (value: string, field: string): string => {
  if (!isValidUuid(value)) {
    throw new ValidationError(`${field} must be a valid UUID`);
  }
  return value.trim().toLowerCase();
};

/** A UUID that is given, in lower case, or none. */
export const uuidOrNull = (value: string | null | undefined, field: string): string | null => (value === undefined || value === null ? null : uuidOf(value, field));
