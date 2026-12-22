import type { DatedMaterialIssue, InEffectMaterialIssue } from './material-issue-read.service.ts';
import type { DatedMaterialReceipt, InEffectMaterialReceipt } from './material-receipt-read.service.ts';
import type { DatedMaterialReturn, InEffectMaterialReturn } from './material-return-read.service.ts';
import { firstHolder, heldBy, holderLine } from './opening-balance-holders.ts';
import type { InEffectOpeningBalance } from './opening-balance-read.service.ts';
import type { ConfirmProblem } from './opening-balance.service.ts';
import type { DatedReplacement, NamedReplacement } from './replacement-read.service.ts';
import type { DatedStockAdjustment, InEffectStockAdjustment } from './stock-adjustment-read.service.ts';
import {
  planStockLines,
  type AddedStockLine,
  type CorrectedStockLine,
  type KeptStockLine,
  type LineStock,
  type RecordedStockLine,
  type StockLineReads,
} from './stock-line-correction.ts';

// F010-T7 (#238): what a correction (แก้ไขรายการที่บันทึกผิด) of a confirmed Opening Balance does, worked out from the
// Opening Balance as the request sends it and its facts as read under the lock order (#231 P4, P5): its lines as every
// stock record's (stock-line-correction.ts), and its own rules: one line per Stock Material, voided lines included
// (start decision 3); a new or changed line only for a Stock Material with no other Stock Movement in effect (Q28;
// start decision 2); an As-of Date no later than today and before every Material Receipt in effect of its Stock
// Materials (Q21). It reads and writes nothing itself; OpeningBalanceService.correct reads its facts and writes what it
// answers.

// The Opening Balance as the correction sends it, once checked: the retry fingerprint covers it.
export interface BalanceCorrectionFacts {
  as_of_date: string;
  // ที่มาของยอด, required (Q13); a blank one is a problem, as at confirm.
  source: string | null;
  note: string | null;
  lines: CorrectedStockLine[];
  voided_line_ids: string[];
  reason: string;
}

export interface BalanceHeader {
  opening_balance_number: string;
  as_of_date: string;
  source: string;
  note: string | null;
}

// What the correction read under the lock order.
export interface BalanceCorrectionReads extends StockLineReads<RecordedStockLine> {
  id: string;
  header: BalanceHeader;
  // Every recorded line, voided ones included.
  recordedLines: RecordedStockLine[];
  // Of each Stock Material a line sends: the Opening Balance and the Material Receipt holding a Stock Movement in
  // effect of it, if any.
  openingBalances: Map<string, InEffectOpeningBalance>;
  receipts: Map<string, InEffectMaterialReceipt>;
  // F012-T8 (#312): of each Stock Material a line sends or a kept line names: the Material Issue of the lowest Issue
  // Number holding one (#304 Q14; start decision SQ1).
  issues: Map<string, InEffectMaterialIssue>;
  // F013-T3 (#335 R8): of each Stock Material a line sends: the Material Return without a Material Request of the lowest
  // Return Number naming it in a Return Line in effect.
  returns: Map<string, InEffectMaterialReturn>;
  // Of each Stock Material a line sends: the earliest Material Receipt in effect dated on or before the As-of Date as
  // sent. While the As-of Date stays, a line the correction leaves as it was has none: Q21 kept each after it.
  receiptsOnOrBefore: Map<string, DatedMaterialReceipt>;
  // F012-T8 (#312): and the earliest Material Issue in effect dated on or before it (#304 Q4, Q14). While the As-of Date
  // stays, there is none: a Material Issue is dated after the As-of Date of the Opening Balance in effect.
  issuesOnOrBefore: Map<string, DatedMaterialIssue>;
  // F013-T3 (#335 R8): and the earliest such Material Return dated on or before it (#332 Q6). While the As-of Date stays,
  // there is none: one is dated after the As-of Date of the Opening Balance in effect. A Material Return holds no "moved
  // off" rule: what came back stays counted whatever the Opening Balance says.
  returnsOnOrBefore: Map<string, DatedMaterialReturn>;
  // F013-T5 (#337 R12): of each Stock Material a line sends: the Replacement of the lowest Replacement Number with a
  // Replacement Line in effect naming it, and the earliest such Replacement dated on or before the As-of Date as sent.
  // While the As-of Date stays, there is none: a Replacement is dated after the As-of Date of the Opening Balance in
  // effect (SQ3).
  replacements: Map<string, NamedReplacement>;
  replacementsOnOrBefore: Map<string, DatedReplacement>;
  // F013-T8 (#340 R13): of each Stock Material a line sends: the Stock Adjustment of the lowest Adjustment Number with an
  // Adjustment Line in effect naming it, and the earliest such Stock Adjustment dated on or before the As-of Date as
  // sent. While the As-of Date stays, there is none: a Stock Adjustment is dated after the As-of Date of the Opening
  // Balance in effect (#332 Q8).
  stockAdjustments: Map<string, InEffectStockAdjustment>;
  stockAdjustmentsOnOrBefore: Map<string, DatedStockAdjustment>;
  // Today in Asia/Bangkok.
  today: string;
}

export interface BalanceCorrectionPlan {
  problems: ConfirmProblem[];
  kept: KeptStockLine<RecordedStockLine, CorrectedStockLine>[];
  added: AddedStockLine<CorrectedStockLine>[];
  voided: RecordedStockLine[];
  // The history entry's facts, or null when the correction changes nothing (story 36).
  history: Record<string, unknown> | null;
}

// An Opening Balance line's facts as the history records them, each name as it is now (#175 P6). The void of a whole
// Opening Balance records each line it voids the same way.
export const balanceLineFactsOf = (
  reads: Pick<StockLineReads<RecordedStockLine>, 'names' | 'units'>,
  line: Pick<CorrectedStockLine, 'stock_material_id' | 'unit_id' | 'quantity' | 'note'>,
  stock: LineStock
) => ({
  stock_material: { id: line.stock_material_id, name: reads.names.get(line.stock_material_id)! },
  unit: { id: line.unit_id, name: reads.units.get(line.stock_material_id)!.find(({ unit_id }) => unit_id === line.unit_id)!.name },
  quantity: line.quantity,
  note: line.note,
  conversion_factor: stock.conversion_factor,
  base_quantity: stock.base_quantity,
});

/** The correction of the Opening Balance read as `reads`, sending `facts`: new lines take the ids `newLineIds`. */
export function planBalanceCorrection(facts: BalanceCorrectionFacts, reads: BalanceCorrectionReads, newLineIds: string[]): BalanceCorrectionPlan {
  const problems: ConfirmProblem[] = [];
  const dateChanged = facts.as_of_date !== reads.header.as_of_date;
  const nameOf = (stockMaterialId: string) => reads.names.get(stockMaterialId)!;

  // Start decision 3: a line takes no Stock Material another line of this Opening Balance holds, voided or not.
  facts.lines.forEach((line, index) => {
    const holder = reads.recordedLines.find(({ id, stock_material_id: materialId }) => materialId === line.stock_material_id && id !== reads.recorded[index]?.id);
    if (holder !== undefined) {
      problems.push({
        field: `lines[${index}].stock_material_id`,
        message: `lines[${index}].stock_material_id repeats the Stock Material of the Opening Balance line at position ${holder.position}`,
      });
    }
  });

  const { problems: lineProblems, kept, added, entries } = planStockLines(facts.lines, reads, dateChanged, newLineIds, (line, stock) => balanceLineFactsOf(reads, line, stock));
  problems.push(...lineProblems);

  if (facts.source === null) {
    problems.push({ field: 'source', message: 'source is required' });
  }
  if (facts.as_of_date > reads.today) {
    problems.push({ field: 'as_of_date', message: `as_of_date must not be after today (${reads.today}, Asia/Bangkok)` });
  }
  const changed = new Set(kept.filter(({ ownChange }) => ownChange).map(({ recorded }) => recorded.id));
  facts.lines.forEach((line, index) => {
    const field = `lines[${index}].stock_material_id`;
    const recorded = reads.recorded[index];
    if (recorded === undefined || changed.has(recorded.id)) {
      // Q28 (start decision 2): a new or changed line, on a Stock Material with no Stock Movement in effect that this
      // correction does not reverse. This Opening Balance's own one is its line's, reversed by the change.
      // F012-T8 (#312): material already handed out holds the line where it is too, named last (#304 Q14; R3).
      const openingBalance = reads.openingBalances.get(line.stock_material_id);
      const holder = firstHolder(
        openingBalance?.opening_balance_id === reads.id ? undefined : openingBalance,
        reads.receipts.get(line.stock_material_id),
        reads.issues.get(line.stock_material_id),
        reads.returns.get(line.stock_material_id),
        reads.replacements.get(line.stock_material_id),
        reads.stockAdjustments.get(line.stock_material_id)
      );
      if (holder !== undefined) {
        problems.push({ field, message: `${field} names ${nameOf(line.stock_material_id)}, ${heldBy(holder)}`, ...holder });
      }
      return;
    }
    // Q21: a line moved only by the As-of Date stays before every Material Receipt in effect of its Stock Material.
    const receipt = reads.receiptsOnOrBefore.get(line.stock_material_id);
    if (receipt !== undefined) {
      const { material_receipt_id: materialReceiptId, receipt_number: number } = receipt;
      problems.push({
        field,
        message: `${field} names ${nameOf(line.stock_material_id)}, whose Material Receipt ${number} of ${receipt.received_date} is in effect: as_of_date must be before it`,
        in_effect_material_receipt: { material_receipt_id: materialReceiptId, receipt_number: number },
      });
    }
    // F012-T8 (#312): and before every Material Issue in effect of it (#304 Q4, Q14; start decision R5).
    const issue = reads.issuesOnOrBefore.get(line.stock_material_id);
    if (issue !== undefined) {
      const { material_issue_id: materialIssueId, issue_number: number } = issue;
      problems.push({
        field,
        message: `${field} names ${nameOf(line.stock_material_id)}, whose Material Issue ${number} of ${issue.issue_date} is in effect: as_of_date must be before it`,
        in_effect_material_issue: { material_issue_id: materialIssueId, issue_number: number },
      });
    }
    // F013-T3 (#335 R8): and before every Material Return without a Material Request in effect naming it (#332 Q6, Q29).
    const materialReturn = reads.returnsOnOrBefore.get(line.stock_material_id);
    if (materialReturn !== undefined) {
      const { material_return_id: materialReturnId, return_number: number } = materialReturn;
      problems.push({
        field,
        message: `${field} names ${nameOf(line.stock_material_id)}, whose Material Return ${number} of ${materialReturn.return_date} is in effect: as_of_date must be before it`,
        in_effect_material_return: { material_return_id: materialReturnId, return_number: number },
      });
    }
    // F013-T5 (#337 R12): and before every Replacement in effect naming it (#332 Q29).
    const replacement = reads.replacementsOnOrBefore.get(line.stock_material_id);
    if (replacement !== undefined) {
      const { replacement_id: replacementId, replacement_number: number } = replacement;
      problems.push({
        field,
        message: `${field} names ${nameOf(line.stock_material_id)}, whose Replacement ${number} of ${replacement.replacement_date} is in effect: as_of_date must be before it`,
        in_effect_replacement: { replacement_id: replacementId, replacement_number: number },
      });
    }
    // F013-T8 (#340 R13): and before every Stock Adjustment in effect naming it (#332 Q8, Q29).
    const stockAdjustment = reads.stockAdjustmentsOnOrBefore.get(line.stock_material_id);
    if (stockAdjustment !== undefined) {
      const { stock_adjustment_id: stockAdjustmentId, adjustment_number: number } = stockAdjustment;
      problems.push({
        field,
        message: `${field} names ${nameOf(line.stock_material_id)}, whose Stock Adjustment ${number} of ${stockAdjustment.adjustment_date} is in effect: as_of_date must be before it`,
        in_effect_stock_adjustment: { stock_adjustment_id: stockAdjustmentId, adjustment_number: number },
      });
    }
  });

  // F012-T8 (#312) SQ1: a line moved off a Stock Material leaves material already handed out of it without its opening
  // figure, so a Material Issue of the Stock Material it leaves refuses the move too.
  kept.forEach(({ recorded, line }) => {
    const handedOut = recorded.stock_material_id === line.stock_material_id ? undefined : reads.issues.get(recorded.stock_material_id);
    if (handedOut !== undefined) {
      const field = `lines[${facts.lines.indexOf(line)}].stock_material_id`;
      const message = `${field} moves the line off ${nameOf(recorded.stock_material_id)}, a Stock Material with a Stock Movement in effect, from ${holderLine({ in_effect_material_issue: handedOut })}`;
      problems.push({ field, message, in_effect_material_issue: handedOut });
    }
  });

  const changes: Record<string, unknown>[] = [];
  for (const field of ['as_of_date', 'source', 'note'] as const) {
    if (facts[field] !== reads.header[field]) {
      changes.push({ field, before: reads.header[field], after: facts[field] });
    }
  }
  const history = changes.length + entries.length === 0 ? null : { opening_balance_number: reads.header.opening_balance_number, changes, lines: entries };
  return { problems, kept, added, voided: reads.voided, history };
}
