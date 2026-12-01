// Decimal strings of at most four places (#175 P1) worked out exactly, never rounded: the Material Receipt's amount
// (F010) and the decide form's running sum of a plan (F011-T2, #272). A leaf: it imports nothing.

// A decimal string of at most four places, as a count of ten-thousandths.
export const DECIMAL_SCALE = 10_000n;
const DECIMAL = /^(\d+)(?:\.(\d{1,4}))?$/;

// A decimal string of at most four places as a count of ten-thousandths, or null when it is not one.
export const scaled = (text: string): bigint | null => {
  const match = DECIMAL.exec(text.trim());
  return match === null ? null : BigInt(match[1]) * DECIMAL_SCALE + BigInt((match[2] ?? '').padEnd(4, '0'));
};

// A count of ten-thousandths as a decimal string, without trailing zeros, as the API writes a quantity.
export const formatScaled = (value: bigint): string => {
  const fraction = (value % DECIMAL_SCALE).toString().padStart(4, '0').replace(/0+$/, '');
  return fraction === '' ? `${value / DECIMAL_SCALE}` : `${value / DECIMAL_SCALE}.${fraction}`;
};
