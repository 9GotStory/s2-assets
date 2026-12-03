import React from 'react';
import { STOCK_MATERIAL_LABEL } from './materialFacts';
import { ALLOWED_LABEL, DECISION_LABEL, PLANNED_ALLOCATION_LABEL, REQUESTED_ITEM_LABEL } from './materialRequestFacts';

/**
 * F011-T6 (#276): how many Requested Items that are ให้จ่าย plan the Stock Material, whose Decisions stay as they are,
 * shown every time, 0 included, before a Supply Officer ends a Compatible Stock Material or makes a Stock Material
 * Inactive (#270 MRQ-30, Q18, P10; start decision SQ4).
 */
export const AllowedCountNotice: React.FC<{ count: number; idPrefix: string }> = ({ count, idPrefix }) => (
  <p data-testid={`${idPrefix}-allowed-count`} style={{ fontSize: '0.875rem', color: '#92400e', backgroundColor: '#fef3c7', borderRadius: '6px', padding: '0.5rem 0.75rem', margin: '0 0 1rem 0' }}>
    มี{REQUESTED_ITEM_LABEL} {count} รายการที่{ALLOWED_LABEL}โดยมี{STOCK_MATERIAL_LABEL}นี้ใน{PLANNED_ALLOCATION_LABEL} ซึ่ง{DECISION_LABEL}จะไม่เปลี่ยน
  </p>
);
