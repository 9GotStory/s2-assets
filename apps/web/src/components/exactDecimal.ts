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

// The product of two decimal strings of at most four places, as a count of 10^-8, which holds it exactly; null when
// either is not one.
export const scaledProduct = (a: string, b: string): bigint | null => {
  const [x, y] = [scaled(a), scaled(b)];
  return x === null || y === null ? null : x * y;
};

// A count of 10^-8 from `scaledProduct` as a decimal string, without trailing zeros and never rounded.
export const formatScaledProduct = (value: bigint): string => formatAt(value, 8);
