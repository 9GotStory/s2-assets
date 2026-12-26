import { ALTERNATE_UNIT_LABEL, BASE_UNIT_LABEL, BRAND_LABEL, CONVERSION_FACTOR_LABEL, MATERIAL_CATEGORY_LABEL, MINIMUM_STOCK_LABEL, MODEL_LABEL, SPECIFICATION_LABEL, STOCK_MATERIAL_LABEL, UNIT_LABEL } from './materialFacts';
import type { RefusalNames } from './refusalText';

// #382: what the forms of the Stock Material catalog call the fields a refusal names.

/** An entry of the list whose entries are called `concept`, such as ยี่ห้อ. */
export const listEntryRefusalNames = (concept: string): RefusalNames => ({ fields: { name: `ชื่อ${concept}`, note: 'หมายเหตุ' }, line: () => '', record: concept });

/** A Stock Material; a form with Alternate Units calls each, its `line`, by its Unit's name. */
export const STOCK_MATERIAL_REFUSAL_NAMES: RefusalNames = {
  fields: {
    name: 'ชื่อวัสดุ',
    brand_id: BRAND_LABEL,
    model: MODEL_LABEL,
    specification: SPECIFICATION_LABEL,
    material_category_id: MATERIAL_CATEGORY_LABEL,
    note: 'หมายเหตุ',
    reason: 'เหตุผลที่แก้ไข',
    minimum_stock: MINIMUM_STOCK_LABEL,
    'base_unit.unit_id': BASE_UNIT_LABEL,
    alternate_units: ALTERNATE_UNIT_LABEL,
    unit_id: UNIT_LABEL,
    conversion_factor: CONVERSION_FACTOR_LABEL,
  },
  line: () => '',
  record: STOCK_MATERIAL_LABEL,
};
