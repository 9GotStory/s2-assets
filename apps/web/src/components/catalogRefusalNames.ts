import { ALTERNATE_UNIT_LABEL, BASE_UNIT_LABEL, BRAND_LABEL, CONVERSION_FACTOR_LABEL, MATERIAL_CATEGORY_LABEL, MINIMUM_STOCK_LABEL, MODEL_LABEL, SPECIFICATION_LABEL, STOCK_MATERIAL_LABEL, UNIT_LABEL, type UnitEntry } from './materialFacts';
import type { RefusalNames } from './refusalText';
import { REQUEST_UNIT_LABEL, REQUESTABLE_MATERIAL_LABEL } from './requestableMaterialFacts';
import { unitNameOf, type UnitSetValue } from './UnitSetFields';

// #382, #384: what the forms of the Stock Material catalog and of the Requestable Materials call the fields a refusal names.

/** An entry of the list whose entries are called `concept`, such as ยี่ห้อ. */
export const listEntryRefusalNames = (concept: string): RefusalNames => ({ fields: { name: `ชื่อ${concept}`, note: 'หมายเหตุ' }, line: () => '', record: concept });

/** A Stock Material, on a form with no Alternate Units; `unitSetRefusalNames` adds what calls each of them by name. */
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

/** A Requestable Material, with its Compatible Stock Materials (#384). */
export const REQUESTABLE_MATERIAL_REFUSAL_NAMES: RefusalNames = {
  fields: { name: 'ชื่อ', request_unit_id: REQUEST_UNIT_LABEL, description: 'รายละเอียด' },
  line: () => '',
  record: REQUESTABLE_MATERIAL_LABEL,
};

/** A Stock Material, on a form that sent `unitSet`: each Alternate Unit is called by its name in `units`, the Unit list. */
export const unitSetRefusalNames = (unitSet: UnitSetValue, units: UnitEntry[]): RefusalNames => ({
  ...STOCK_MATERIAL_REFUSAL_NAMES,
  line: (index) => unitNameOf(units, unitSet.alternates[index].unit_id),
});
