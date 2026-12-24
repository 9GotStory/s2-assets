import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { lockHelpers } from './support/lock-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialIssueHelpers } from './support/material-issue-helpers.ts';
import { materialReceiptHelpers } from './support/material-receipt-helpers.ts';
import { materialRequestHelpers } from './support/material-request-helpers.ts';
import { materialReturnHelpers } from './support/material-return-helpers.ts';
import { openingBalanceHelpers } from './support/opening-balance-helpers.ts';
import { replacementHelpers } from './support/replacement-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';

const DAY = 86_400_000;

// F013-T5 (#337): the order of an Opening Balance confirmation and correction against a Replacement of their Stock
// Material and its void (start decision 7676604337, lock plan L19–L22; decision 7683031131): each waits on the Stock
// Material for the write that holds it first and reads its holders after that lock (P5).
describe('Opening Balance holders with a Replacement, in order (Seam A - F013-T5)', () => {
  let api: ApiHarness;
  let requester: Actor;
  let officer: Actor;
  let readonly: Actor;
  let ream: string;
  const clock = () => new Date(Date.now() + 10 * DAY);
  const today = () => bangkokDate(clock());

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const { item, created, requestOf, allow } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
  const { requestableIn, add } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));
  const receipts = materialReceiptHelpers(() => ({ api, officer, reader: readonly }));
  const openingBalances = openingBalanceHelpers(() => ({ api, officer, reader: readonly }));
  const { issued } = materialIssueHelpers(() => ({ api, officer, issueDate: today() }));
  const { givenBack, returnContextOf } = materialReturnHelpers(() => ({ api, officer, returnDate: today() }));
  const { replace, replaced, voidReplacement } = replacementHelpers(() => ({ api, officer, replacementDate: today() }));
  const { whileHolding, untilWaiting } = lockHelpers(() => ({ api }));

  type Answer = { statusCode: number; body: string; json: () => any };

  // A Stock Material counted in รีม: its id and name.
  const stockMaterial = async () => {
    const name = `กระดาษ ${crypto.randomUUID().slice(0, 8)}`;
    const id = await materials.created({ name, base_unit: { unit_id: ream, whole_number_only: false } });
    return { id, name };
  };

  // A Replacement of 1 รีม of `material` today, ready to send, in place of 2 รีม of another Stock Material that was handed
  // over and came back ใช้ต่อไม่ได้, `material` a Compatible Stock Material of its Requestable Material.
  const replacing = async (material: string): Promise<() => Promise<Answer>> => {
    const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
    const handed = await stockMaterial();
    await receipts.received([receipts.line(handed.id, ream, '2')]);
    expect((await add(requestable, handed.id)).statusCode).toBe(200);
    expect((await add(requestable, material)).statusCode).toBe(200);
    const { material_request_id: requestId } = await created([item(requestable, '2')]);
    const [requestedItem] = (await requestOf(requestId)).requested_items.map(({ id: itemId }: any) => itemId) as string[];
    expect((await allow(requestId, requestedItem, [[handed.id, '2']])).statusCode).toBe(200);
    await issued(requestId, [[requestedItem, handed.id, '2']]);
    const issueLineId = (await returnContextOf(requestId)).issue_lines[0].id as string;
    const { material_return_id: returnId } = await givenBack(requestId, [[issueLineId, false, '2', ream]]);
    const returnLineId = (await api.get(officer, `/material-returns/${returnId}`)).json().lines[0].id as string;
    return () => replace(returnId, [[returnLineId, material, '1', ream]]);
  };

  // As `replacing`, sent: the Replacement's id.
  const replacedWith = async (material: string): Promise<string> => {
    const res = await (await replacing(material))();
    expect(res.statusCode, res.body).toBe(201);
    return res.json().replacement_id;
  };

  // Runs `first` while the Stock Material `material` is held locked, then `second` queued behind it on the same lock.
  const inTurn = (material: string, first: () => Promise<Answer>, second: () => Promise<Answer>) =>
    whileHolding('stock_materials', material, () => [first(), untilWaiting('stock_materials').then(second)], () => untilWaiting('stock_materials', 2));

  // A correction of the Opening Balance `id` changed by `change`.
  const correctionOf = async (id: string, change: (payload: any) => void) => {
    const payload = openingBalances.correctionAsRead(await openingBalances.openingBalanceOf(id));
    change(payload);
    return payload;
  };

  // R12a's planted state (decision 7682315250), as in opening-balance-replacement-holder.test.ts: the Material Receipts
  // of `material` voided as their void writes them, which no write through the API reaches.
  const plantReceiptsVoided = async (material: string) => {
    await api.pool.query(
      `WITH reversed AS (
         INSERT INTO stock_movements (stock_material_id, kind, material_receipt_line_id, reverses_stock_movement_id, effective_date,
                                      original_quantity, original_unit_id, base_unit_id, conversion_factor, base_quantity, recorded_by)
         SELECT stock_material_id, 'REVERSAL', material_receipt_line_id, id, effective_date,
                original_quantity, original_unit_id, base_unit_id, conversion_factor, -base_quantity, recorded_by
         FROM stock_movements WHERE stock_material_id = $1 AND kind = 'MATERIAL_RECEIPT'
         RETURNING material_receipt_line_id),
       voided AS (
         UPDATE material_receipt_lines SET stock_movement_id = NULL, is_voided = true WHERE id IN (SELECT material_receipt_line_id FROM reversed)
         RETURNING material_receipt_id)
       UPDATE material_receipts SET version = version + 1 WHERE id IN (SELECT material_receipt_id FROM voided)`,
      [material]
    );
  };

  beforeAll(async () => {
    api = await startApiHarness({ clock });
    requester = await api.actor('requester_balance_replacement_order', 'REQUESTER');
    officer = await api.actor('officer_balance_replacement_order', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_balance_replacement_order', 'READ_ONLY');
    ream = await materials.unitNamed('รีม');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  it('L19: an Opening Balance correction of the quantity waits for a Replacement of its Stock Material and then is refused naming it (decision 7683031131)', async () => {
    const paper = await stockMaterial();
    const balance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
    const correction = await correctionOf(balance.id, (payload) => (payload.lines[0].quantity = '12'));

    const [first, res] = await inTurn(paper.id, await replacing(paper.id), () => openingBalances.correct(balance.id, correction));

    expect(first.statusCode, JSON.stringify(first.json())).toBe(201);
    const { replacement_id: id, replacement_number: number } = first.json();
    const message = `lines[0].stock_material_id names ${paper.name}, a Stock Material with a Stock Movement in effect, from Replacement ${number}`;
    expect(res.json()).toMatchObject({
      statusCode: 409,
      code: 'NOT_CORRECTABLE',
      message: `The Opening Balance cannot be corrected: ${message}`,
      problems: [
        {
          field: 'lines[0].stock_material_id',
          code: 'STOCK_MATERIAL_HELD',
          stock_material: paper,
          message,
          in_effect_replacement: { replacement_id: id, replacement_number: number },
        },
      ],
    });
  });

  it('L20: an Opening Balance confirmation waits for a void of the Replacement that alone holds its Stock Material and then confirms it (planted state)', async () => {
    const paper = await stockMaterial();
    await receipts.received([receipts.line(paper.id, ream, '10')]);
    const replacementId = await replacedWith(paper.id);
    await plantReceiptsVoided(paper.id);
    const draft = await openingBalances.draft(openingBalances.complete([openingBalances.line(paper.id, ream, '1')]));
    expect((await openingBalances.confirm(draft, 1)).statusCode).toBe(409);

    const [voided, res] = await inTurn(paper.id, () => voidReplacement(replacementId), () => openingBalances.confirm(draft, 1));

    expect(voided.statusCode, JSON.stringify(voided.json())).toBe(200);
    expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
  });

  it('L21: an Opening Balance correction moving the As-of Date onto the Replacement Date waits for the Replacement and then is refused naming it', async () => {
    const paper = await stockMaterial();
    const balance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
    const correction = await correctionOf(balance.id, (payload) => (payload.as_of_date = today()));

    const [first, res] = await inTurn(paper.id, await replacing(paper.id), () => openingBalances.correct(balance.id, correction));

    expect(first.statusCode, JSON.stringify(first.json())).toBe(201);
    const { replacement_id: id, replacement_number: number } = first.json();
    const message = `lines[0].stock_material_id names ${paper.name}, whose Replacement ${number} of ${today()} is in effect: as_of_date must be before it`;
    expect(res.json()).toMatchObject({
      statusCode: 409,
      code: 'NOT_CORRECTABLE',
      message: `The Opening Balance cannot be corrected: ${message}`,
      problems: [
        {
          field: 'lines[0].stock_material_id',
          code: 'AS_OF_DATE_NOT_BEFORE_RECORD',
          stock_material: paper,
          record_date: today(),
          message,
          in_effect_replacement: { replacement_id: id, replacement_number: number },
        },
      ],
    });
  });

  it('L22: an Opening Balance correction moving the As-of Date onto the Replacement Date waits for its void and then corrects it', async () => {
    const paper = await stockMaterial();
    const balance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
    const replacementId = await replacedWith(paper.id);
    const correction = await correctionOf(balance.id, (payload) => (payload.as_of_date = today()));
    expect((await openingBalances.correct(balance.id, correction)).statusCode).toBe(409);

    const [voided, res] = await inTurn(paper.id, () => voidReplacement(replacementId), () => openingBalances.correct(balance.id, correction));

    expect(voided.statusCode, JSON.stringify(voided.json())).toBe(200);
    expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
  });
});
