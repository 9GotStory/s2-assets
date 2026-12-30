import React from 'react';
import { Link } from 'react-router';
import { thaiDate, thaiDateTime } from './assignmentFacts';
import { CURRENT_COUNT_LABEL, NOT_COUNTED_LABEL, physicalQuantityLine, STOCKTAKE_ROUND_LABEL, type OpenStocktakeRound, type StocktakeCount, type StocktakeRoundState } from './stocktakeFacts';
import { ROUND_STATE_LABELS, roundLabel } from './verificationFacts';

/** "โหลดข้อมูลล่าสุด" beside a refusal that says what a form was opened on changed. */
export const ReloadButton: React.FC<{ idPrefix: string; onReload: () => void }> = ({ idPrefix, onReload }) => (
  <button type="button" id={`${idPrefix}-reload`} onClick={onReload}>
    โหลดข้อมูลล่าสุด
  </button>
);

/**
 * What a write to a Round shows when the Round is not in the state it is for, open or, for a Reopen, closed (#399 SQ2), with
 * the state it is in and "โหลดข้อมูลล่าสุด", or null for any other refusal (#395 R11, #396 R3, R11): `action` was refused.
 */
export const roundStateRefusal = (body: any, { action, idPrefix, onReload }: { action: string; idPrefix: string; onReload: () => void }): React.ReactNode =>
  body?.code === 'STOCKTAKE_ROUND_NOT_OPEN' || body?.code === 'STOCKTAKE_ROUND_NOT_CLOSED' ? (
    <>
      {action}ไม่ได้ เพราะ{STOCKTAKE_ROUND_LABEL}นี้{ROUND_STATE_LABELS[body.state as StocktakeRoundState]} <ReloadButton idPrefix={idPrefix} onReload={onReload} />
    </>
  ) : null;

/**
 * What an opening and a Reopen show when another Round is open, with the way to it, or null for any other refusal (#392 Q2,
 * #399 R4): `action` was refused.
 */
export const anotherRoundOpenRefusal = (body: any, action: string): React.ReactNode => {
  if (body?.code !== 'ANOTHER_STOCKTAKE_ROUND_OPEN') {
    return null;
  }
  const openRound = body.open_round as OpenStocktakeRound;
  return (
    <>
      {action}ไม่ได้ เพราะมีรอบที่เปิดอยู่แล้ว: <Link to={`/stocktake-rounds/${openRound.id}`}>{roundLabel(openRound)}</Link> เริ่ม{' '}
      <time dateTime={openRound.start_date}>{thaiDate(openRound.start_date)}</time>
    </>
  );
};

/**
 * What a count, a Recount and a Count Correction show for a refusal that says the Item changed since its page was read,
 * with "โหลดข้อมูลล่าสุด", or null for any other (F014-T3, #395 R1, R4, R11): `action` was refused as the Round is not open,
 * or as the current count is not the one the form is for, which was none when `sawNone`.
 */
export const changedItemRefusal = (body: any, { action, sawNone, idPrefix, onReload }: { action: string; sawNone: boolean; idPrefix: string; onReload: () => void }): React.ReactNode => {
  if (body?.code !== 'STOCKTAKE_COUNT_CHANGED') {
    return roundStateRefusal(body, { action, idPrefix, onReload });
  }
  const reload = <ReloadButton idPrefix={idPrefix} onReload={onReload} />;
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
