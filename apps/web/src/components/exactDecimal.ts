// Decimal strings of at most four places (#175 P1) worked out exactly, never rounded: the Material Receipt's amount
// (F010), the decide form's running sum of a plan (F011-T2, #272) and each row's quantity in the Base Unit (F011-T3,
// #273). A leaf: it imports nothing.

// A decimal string of at most four places, as a count of ten-thousandths.
export const DECIMAL_SCALE = 10_000n;
const DECIMAL = /^(\d+)(?:\.(\d{1,4}))?$/;

// A decimal string of at most four places as a count of ten-thousandths, or null when it is not one.
export const scaled = (text: string): bigint | null => {
  const match = DECIMAL.exec(text.trim());
  return match === null ? null : BigInt(match[1]) * DECIMAL_SCALE + BigInt((match[2] ?? '').padEnd(4, '0'));
};

// A count of 10^-`places` as a decimal string, without trailing zeros.
const formatAt = (value: bigint, places: number): string => {
  const scale = 10n ** BigInt(places);
  const fraction = (value % scale).toString().padStart(places, '0').replace(/0+$/, '');
  return fraction === '' ? `${value / scale}` : `${value / scale}.${fraction}`;
};

// A count of ten-thousandths as a decimal string, without trailing zeros, as the API writes a quantity.
export const formatScaled = (value: bigint): string => formatAt(value, 4);

// `text` times `factor`, a decimal string of at most four places as the API writes one, as a count of 10^-8, which holds
// the product exactly; null when `text` is not such a decimal string.
export const scaledProduct = (text: string, factor: string): bigint | null => {
  const quantity = scaled(text);
  return quantity === null ? null : quantity * scaled(factor)!;
};

// A count of 10^-8 from `scaledProduct` as a decimal string, without trailing zeros and never rounded.
export const formatScaledProduct = (value: bigint): string => formatAt(value, 8);

// Whether `product`, a count of 10^-8 from `scaledProduct`, is above `text`, a decimal string of at most four places as
// the API writes one, never below zero: a Current Stock never goes below nothing (GLOSSARY.md, Material Receipt).
export const productAbove = (product: bigint, text: string): boolean => product > scaled(text)! * DECIMAL_SCALE;

// F014-T2 (#394): `product`, a count of 10^-8 from `scaledProduct`, less `text`, a decimal string of at most four places as
// the API writes one, as such a string: "-2" when `product` is 2 below it. An Expected Quantity may itself be below
// nothing, when a Stock Movement was recorded before the one that brought its stock.
export const productLess = (product: bigint, text: string): string => {
  const isBelowNothing = text.startsWith('-');
  const quantity = scaled(isBelowNothing ? text.slice(1) : text)! * DECIMAL_SCALE;
  const difference = isBelowNothing ? product + quantity : product - quantity;
  return difference < 0n ? `-${formatScaledProduct(-difference)}` : formatScaledProduct(difference);
};

// F012-T3 (#307 R13): `text`, a quantity in a Unit of `factor`, counted in another Unit of `toFactor` of the same Stock
// Material, as a count of ten-thousandths; 'inexact' when it does not come out within four places, which the API refuses
// and never rounds (ADR 0005); null when `text` is not a decimal string of at most four places. Both factors are
// decimal strings as the API writes them.
export type ConvertedScaled = bigint | 'inexact' | null;
export const convertedScaled = (text: string, factor: string, toFactor: string): ConvertedScaled => {
  const product = scaledProduct(text, factor);
  if (product === null) {
    return null;
  }
  const divisor = scaled(toFactor)!;
  return product % divisor === 0n ? product / divisor : 'inexact';
};
