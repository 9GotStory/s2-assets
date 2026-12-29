import React from 'react';
import { thaiDateTime } from './assignmentFacts';
import { CURRENT_COUNT_LABEL, NOT_COUNTED_LABEL, physicalQuantityLine, STOCKTAKE_ROUND_LABEL, type StocktakeCount, type StocktakeRoundState } from './stocktakeFacts';
import { ROUND_STATE_LABELS } from './verificationFacts';

/**
 * What a count, a Recount and a Count Correction show for a refusal that says the Item changed since its page was read,
 * with "โหลดข้อมูลล่าสุด", or null for any other (F014-T3, #395 R1, R4, R11): `action` was refused as the Round is not open,
 * or as the current count is not the one the form is for, which was none when `sawNone`.
 */
export const changedItemRefusal = (body: any, { action, sawNone, idPrefix, onReload }: { action: string; sawNone: boolean; idPrefix: string; onReload: () => void }): React.ReactNode => {
  const reload = (
    <button type="button" id={`${idPrefix}-reload`} onClick={onReload}>
      โหลดข้อมูลล่าสุด
    </button>
  );
  if (body?.code === 'STOCKTAKE_ROUND_NOT_OPEN') {
    return (
      <>
        {action}ไม่ได้ เพราะ{STOCKTAKE_ROUND_LABEL}นี้{ROUND_STATE_LABELS[body.state as StocktakeRoundState]} {reload}
      </>
    );
  }
  if (body?.code !== 'STOCKTAKE_COUNT_CHANGED') {
    return null;
  }
  const count = body.current_count as StocktakeCount | null;
  if (count === null) {
    return (
      <>
        {action}ไม่ได้ เพราะ{CURRENT_COUNT_LABEL}ของรายการนี้ถูกยกเลิกไปแล้ว รายการนี้{NOT_COUNTED_LABEL} {reload}
      </>
    );
  }
  return (
    <>
      {action}ไม่ได้ เพราะ{sawNone ? `รายการนี้มี${CURRENT_COUNT_LABEL}แล้ว` : `${CURRENT_COUNT_LABEL}ของรายการนี้เปลี่ยนไปแล้ว`}: {physicalQuantityLine(count)} บันทึกโดย {count.recorded_by_username} เมื่อ{' '}
      {thaiDateTime(count.recorded_at)} {reload}
    </>
  );
};
