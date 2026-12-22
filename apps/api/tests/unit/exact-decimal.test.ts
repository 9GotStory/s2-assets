import { describe, it, expect } from 'vitest';
import { scaledOfStored } from '../../src/services/exact-decimal.ts';

// #339 retro 1: a value already checked, or read from a NUMERIC(18, 4) column, as a count of ten-thousandths. A value
// that is not one is a caller's bug, which throws naming it instead of reading as undefined.

describe('scaledOfStored', () => {
  it('counts ten-thousandths of a stored value', () => {
    // 2.5 is 25000 ten-thousandths; 99999999999999.9999 is the largest NUMERIC(18, 4) holds, 10^18 - 1 of them.
    expect(scaledOfStored('2.5')).toBe(25000n);
    expect(scaledOfStored('99999999999999.9999')).toBe(999999999999999999n);
  });

  it('throws naming a value past what NUMERIC(18, 4) holds', () => {
    expect(() => scaledOfStored('100000000000000')).toThrow('not a stored decimal (OUT_OF_RANGE): 100000000000000');
  });

  it('throws naming a value with more than four decimal places, or none at all', () => {
    expect(() => scaledOfStored('0.00001')).toThrow('not a stored decimal (TOO_MANY_DECIMAL_PLACES): 0.00001');
    expect(() => scaledOfStored('สองโหล')).toThrow('not a stored decimal (NOT_A_DECIMAL): สองโหล');
  });
});
