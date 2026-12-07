import React from 'react';
import { CURRENT_STOCK_LABEL, STOCK_MATERIAL_LABEL } from './materialFacts';

// F012-T7 (#311): a Stock Material that a Material Receipt or Opening Balance void or correction would leave below
// nothing, as INSUFFICIENT_STOCK lists it (#304 P6): its Current Stock now, what the write takes away and the shortfall,
// in its Base Unit.
export interface StockShortfall {
  stock_material_id: string;
  name: string;
  current_stock: string;
  taken: string;
  shortfall: string;
  base_unit: { unit_id: string; name: string };
}

/**
 * The refusal of the negative-stock rule (#231 P11) for a save form's `refusedList`: a line per Stock Material short with
 * its name, คงเหลือ and how much is short (start decision 7486850975 R11), or null for any other refusal: only
 * INSUFFICIENT_STOCK carries `shortfalls`.
 */
export const stockShortfallRefusal = (body: any, testId: string): React.ReactNode =>
  Array.isArray(body?.shortfalls) ? (
    <>
      <p style={{ margin: '0 0 0.5rem 0' }}>
        บันทึกไม่ได้ เพราะ{CURRENT_STOCK_LABEL}ของ{STOCK_MATERIAL_LABEL}ต่อไปนี้จะต่ำกว่า 0
      </p>
      <ul data-testid={testId} style={{ margin: 0, paddingLeft: '1.25rem' }}>
        {(body.shortfalls as StockShortfall[]).map(({ stock_material_id: id, name, current_stock: currentStock, shortfall, base_unit: base }) => (
          <li key={id}>
            {name}: {CURRENT_STOCK_LABEL} {currentStock} {base.name} (ขาดอีก {shortfall} {base.name})
          </li>
        ))}
      </ul>
    </>
  ) : null;
