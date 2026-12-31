import { z } from 'zod';
import { errorBody } from './write-request.ts';
import { hasDisallowedControlChars, hasStrictControlChars } from '../services/control-characters.ts';
import { REQUESTABLE_MATERIAL_NAME_MAX_LENGTH } from '../services/requestable-material.service.ts';
import { STOCK_MATERIAL_NAME_MAX_LENGTH } from '../services/stock-material.service.ts';

// A page of a list, read as on the Asset list: at most 100 rows from a canonical offset.
export const pageQueryFields = {
  limit: z
    .string()
    .regex(/^[1-9]\d*$/, 'must be a canonical positive integer')
    .transform(Number)
    .refine((limit) => limit <= 100, 'must be between 1 and 100')
    .optional(),
  offset: z
    .string()
    .regex(/^(0|[1-9]\d*)$/, 'must be a canonical non-negative integer')
    .transform(Number)
    .refine((offset) => offset <= 2147483647, 'must be between 0 and 2147483647')
    .optional(),
};

// F010-T4 (#235): a Fiscal Year (ปีงบประมาณ) to filter a list by, a four-digit Buddhist-era year as the Verification
// Round's (#231 P3).
export const fiscalYearQueryField = z
  .string()
  .regex(/^[1-9]\d{3}$/, 'must be a four-digit Buddhist-era year')
  .transform(Number)
  .optional();

// The answer to a list query that does not parse, naming each field it failed on.
export const invalidQueryBody = (error: z.ZodError) =>
  errorBody(400, 'VALIDATION_FAILED', `Invalid query: ${error.issues.map((issue) => `${issue.path.join('.') || 'query'}: ${issue.message}`).join(', ')}`);

// A search of fields that are one line each, so it refuses every control character as they do (CODING_STANDARDS.md).
const oneLineSearchField = (maxLength: number) =>
  z
    .string()
    .refine((text) => !hasStrictControlChars(text), 'must not contain control characters')
    .transform((text) => text.trim())
    .refine((text) => text.length > 0, 'must not be blank')
    .refine((text) => text.length <= maxLength, `must be at most ${maxLength} characters`)
    .optional();

// A search of the Requestable Material list, by name. F009-T4 (#206): the Requester's search of the offered ones too.
export const requestableMaterialSearchField = oneLineSearchField(REQUESTABLE_MATERIAL_NAME_MAX_LENGTH);

// F014-T1 (#393): a search of a Stocktake Round's Items, by name, Brand and Model (#392 Q18), none longer than a name.
export const stocktakeItemSearchField = oneLineSearchField(STOCK_MATERIAL_NAME_MAX_LENGTH);

// A search over the free text of what is recorded: the Opening Balance list's source, the Material Receipt list's Receipt
// Reference, and the Acquisition list's source reference and notes (#420). It keeps tab and line breaks inside it as those
// fields do and refuses the rest (CODING_STANDARDS.md).
export const freeTextSearchField = z
  .string()
  .refine((text) => !hasDisallowedControlChars(text), 'must not contain control characters')
  .transform((text) => text.trim())
  .refine((text) => text.length > 0, 'must not be blank')
  .refine((text) => text.length <= 500, 'must be at most 500 characters')
  .optional();

// A search of the Stock Material list. It searches the Specification, which is free text, so it keeps tab and line
// breaks inside it as that field does and refuses the rest (CODING_STANDARDS.md). F009-T2 (#204): the Stock
// Materials a Requestable Material may choose from are found the same way.
export const stockMaterialSearchField = z
  .string()
  .refine((text) => !hasDisallowedControlChars(text), 'must not contain control characters')
  .refine((text) => Buffer.byteLength(text, 'utf8') <= 4096, 'must be at most 4096 bytes')
  .transform((text) => text.trim())
  .refine((text) => text.length > 0, 'must not be blank')
  .optional();
