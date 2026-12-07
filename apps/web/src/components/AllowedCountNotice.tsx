import React from 'react';
import { catalogChangeNoticeStyle } from './PendingCountNotice';
import { STOCK_MATERIAL_LABEL } from './materialFacts';
import { PARTLY_ISSUED_LABEL } from './materialIssueFacts';
import { ALLOWED_LABEL, DECISION_LABEL, PLANNED_ALLOCATION_LABEL, REQUESTED_ITEM_LABEL } from './materialRequestFacts';

/**
 * F011-T6 (#276): how many Requested Items plan the Stock Material, whose Decisions stay as they are, shown every time,
 * 0 included, before a Supply Officer ends a Compatible Stock Material or makes a Stock Material Inactive (#270 MRQ-30,
 * Q18, P10; start decision SQ4). F012-T6 (#304 Q25; #310 SQ2): those that are ให้จ่าย or จ่ายบางส่วน.
 */
export const AllowedCountNotice: React.FC<{ count: number; idPrefix: string }> = ({ count, idPrefix }) => (
  <p data-testid={`${idPrefix}-allowed-count`} style={catalogChangeNoticeStyle}>
    มี{REQUESTED_ITEM_LABEL} {count} รายการที่{ALLOWED_LABEL}หรือ{PARTLY_ISSUED_LABEL}โดยมี{STOCK_MATERIAL_LABEL}นี้ใน{PLANNED_ALLOCATION_LABEL} ซึ่ง{DECISION_LABEL}จะไม่เปลี่ยน
  </p>
);
