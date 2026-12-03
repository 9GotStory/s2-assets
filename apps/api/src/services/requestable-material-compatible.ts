// F011-T6 (#276): SQL the Material Request module reads a Planned Allocation's Compatible Stock Material through, for
// the "เลิกแล้ว" of the Material Request page (#270 P6, P10; CODING_STANDARDS, "A feature's code gets its own files"). A
// leaf of the Requestable Material module: it imports nothing.

/**
 * SQL that holds while the Stock Material that `stockMaterial` names is a current Compatible Stock Material (ใช้อยู่)
 * of the Requestable Material that `requestable` names: not ended, and not never added (#202 P1).
 */
export const currentlyCompatible = (requestable: string, stockMaterial: string): string =>
  `EXISTS (SELECT 1 FROM compatible_stock_materials c WHERE c.requestable_material_id = ${requestable} AND c.stock_material_id = ${stockMaterial} AND c.is_current)`;
