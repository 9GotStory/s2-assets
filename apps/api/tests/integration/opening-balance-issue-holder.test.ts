import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialIssueHelpers } from './support/material-issue-helpers.ts';
import { materialReceiptHelpers } from './support/material-receipt-helpers.ts';
import { materialRequestHelpers } from './support/material-request-helpers.ts';
import { materialReturnHelpers } from './support/material-return-helpers.ts';
import { openingBalanceHelpers } from './support/opening-balance-helpers.ts';
import { replacementHelpers } from './support/replacement-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';
import { stockAdjustmentHelpers } from './support/stock-adjustment-helpers.ts';

const DAY = 86_400_000;

// F012-T8 (#312): the Material Issue as the third holder an Opening Balance confirmation names (#255 Q28; #304 Q13), and
// an As-of Date kept before the Issue Date of every Material Issue in effect (Q4, Q14), through the composed application
// with real PostgreSQL (Seam A; start decision 7503732674, R1–R6, SQ1, SQ2). Every state comes through the API but two,
// each planted in the database and said so in its test (SQ2; decision 7503946411). F013-T10 (#341): a correction, which
// a Material Issue no longer refuses (#332 Q11; start decision 8001415070).
describe('Opening Balance holders with a Material Issue (Seam A - F012-T8, F013-T10)', () => {
  let api: ApiHarness;
  let requester: Actor;
  let officer: Actor;
  let readonly: Actor;
  let ream: string;
  let pack: string;
  // The application's today runs `ahead` after the real one; a test moves it to make Issue Dates on two days.
  let ahead = 10 * DAY;
  const clock = () => new Date(Date.now() + ahead);
  const today = () => bangkokDate(clock());

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const { item, created, requestOf, allow } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
  const { requestableIn, add } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));
  const receipts = materialReceiptHelpers(() => ({ api, officer, reader: readonly }));
  const openingBalances = openingBalanceHelpers(() => ({ api, officer, reader: readonly }));
  const { issued, voidIssue, materialIssueOf } = materialIssueHelpers(() => ({ api, officer, issueDate: today() }));
  const { givenBack, takenBack, materialReturnOf } = materialReturnHelpers(() => ({ api, officer, returnDate: today() }));
  const { replaced } = replacementHelpers(() => ({ api, officer, replacementDate: today() }));
  const { adjusted } = stockAdjustmentHelpers(() => ({ api, officer, adjustmentDate: today() }));

  const tableCount = async (table: string): Promise<number> => (await api.pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;
  const counts = async () => ({
    opening_balance_lines: await tableCount('opening_balance_lines'),
    stock_movements: await tableCount('stock_movements'),
    opening_balance_history: await tableCount('opening_balance_history'),
  });

  // A Stock Material counted in รีม, with ห่อ of 2 รีม as an Alternate Unit: its id and name.
  const stockMaterial = async () => {
    const name = `กระดาษ ${crypto.randomUUID().slice(0, 8)}`;
    const id = await materials.created({ name, base_unit: { unit_id: ream, whole_number_only: false }, alternate_units: [{ unit_id: pack, conversion_factor: '2', whole_number_only: false }] });
    return { id, name };
  };

  // A Material Request for `quantity` รีม made today and allowed in full from `material`: its id and Requested Item.
  const allowed = async (material: string, quantity = '1') => {
    const requestable = await requestableIn(ream, undefined, { wholeNumberOnly: false });
    expect((await add(requestable, material)).statusCode).toBe(200);
    const { material_request_id: id } = await created([item(requestable, quantity)]);
    const [requestedItem] = (await requestOf(id)).requested_items.map(({ id: itemId }: any) => itemId) as string[];
    expect((await allow(id, requestedItem, [[material, quantity]])).statusCode).toBe(200);
    return { id, requestedItem };
  };

  // Hands over `quantity` รีม of `material` on `issueDate`: the Material Issue as `{ id, number }`, with its Material
  // Request and its Issue Line.
  const handedOver = async (material: string, quantity = '1', issueDate = today()) => {
    const request = await allowed(material, quantity);
    const { material_issue_id: id, issue_number: number } = await issued(request.id, [[request.requestedItem, material, quantity]], { issueDate });
    return { id, number, requestId: request.id, lineId: (await materialIssueOf(id)).lines[0].id as string };
  };

  // A Stock Material whose Material Issue `issue` of today is all that holds it: 3 รีม of its Opening Balance handed over
  // and come back ใช้ต่อได้ on the same Material Request, then that Opening Balance voided. It has nothing left.
  const issuedWithoutBalance = async () => {
    const material = await stockMaterial();
    const openingBalance = await openingBalances.confirmed([openingBalances.line(material.id, ream, '3')]);
    const issue = await handedOver(material.id, '3');
    await givenBack(issue.requestId, [[issue.lineId, true, '3', ream]]);
    const voided = await openingBalances.voidOpeningBalance(openingBalance.id, (await openingBalances.openingBalanceOf(openingBalance.id)).version);
    expect(voided.statusCode, voided.body).toBe(200);
    expect(await currentStockOf(material.id)).toBe('0');
    return { ...material, issue };
  };

  const currentStockOf = async (material: string): Promise<string> => (await materials.materialOf(material)).current_stock;

  // The Stock Movements of the line at `position` of the Opening Balance `id`, oldest first: each "quantity × factor =
  // Base Quantity", or a Reversal's Base Quantity alone.
  const movementsOfLine = async (id: string, position: number): Promise<string[]> =>
    (await openingBalances.openingBalanceOf(id)).lines[position].stock_movements.map(({ kind, original_quantity: quantity, conversion_factor: factor, base_quantity: base }: any) =>
      kind === 'REVERSAL' ? base : `${quantity} × ${factor} = ${base}`
    );

  // The problem naming the Material Issue `issue` as what holds the Stock Material `material` of the line `field`.
  const heldByIssue = (field: string, material: { name: string }, issue: { id: string; number: string }) => ({
    field,
    message: `${field} names ${material.name}, a Stock Material with a Stock Movement in effect, from Material Issue ${issue.number}`,
    in_effect_material_issue: { material_issue_id: issue.id, issue_number: issue.number },
  });

  // The problem naming the Material Receipt `receipt`, or the Opening Balance `openingBalance`, as Feature 010 does.
  const heldByReceipt = (field: string, material: { name: string }, receipt: { id: string; number: string }) => ({
    field,
    message: `${field} names ${material.name}, a Stock Material with a Stock Movement in effect, from Material Receipt ${receipt.number}`,
    in_effect_material_receipt: { material_receipt_id: receipt.id, receipt_number: receipt.number },
  });
  const heldByBalance = (field: string, material: { name: string }, openingBalance: { id: string; number: string }) => ({
    field,
    message: `${field} names ${material.name}, a Stock Material with a Stock Movement in effect, from Opening Balance ${openingBalance.number}`,
    in_effect_opening_balance: { opening_balance_id: openingBalance.id, opening_balance_number: openingBalance.number },
  });

  // The Units write of `material` with its ห่อ counting `factor` รีม, answered 200.
  const packChanged = async (material: string, factor: string) => {
    const write = materials.unitsAsRead(await materials.materialOf(material));
    const res = await materials.replaceUnits(material, { ...write, alternate_units: [{ ...write.alternate_units[0], conversion_factor: factor }] });
    expect(res.statusCode, res.body).toBe(200);
  };

  // A correction refused for exactly `problems` (#231 Q25).
  const notCorrectable = (problems: Record<string, unknown>[]) => ({
    statusCode: 409,
    code: 'NOT_CORRECTABLE',
    error: 'NOT_CORRECTABLE',
    message: `The Opening Balance cannot be corrected: ${problems.map(({ message }) => message).join('; ')}`,
    problems,
  });

  // A correction of the Opening Balance `id`, as its page reads it changed by `change`: its answer.
  const correction = async (id: string, change: (payload: any) => void) => {
    const payload = openingBalances.correctionAsRead(await openingBalances.openingBalanceOf(id));
    change(payload);
    return openingBalances.correct(id, payload);
  };

  const expectCorrected = async (id: string, change: (payload: any) => void) => {
    const res = await correction(id, change);
    expect(res.statusCode, res.body).toBe(200);
  };

  // A correction refused as NOT_CORRECTABLE for exactly `problems`, with nothing written.
  const expectRefused = async (id: string, change: (payload: any) => void, problems: Record<string, unknown>[]) => {
    const balance = await openingBalances.openingBalanceOf(id);
    const before = await counts();
    const res = await correction(id, change);
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toEqual(notCorrectable(problems));
    expect(await counts()).toEqual(before);
    expect(await openingBalances.openingBalanceOf(id)).toEqual(balance);
  };

  beforeAll(async () => {
    api = await startApiHarness({ clock });
    requester = await api.actor('requester_balance_issue', 'REQUESTER');
    officer = await api.actor('officer_balance_issue', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_balance_issue', 'READ_ONLY');
    ream = await materials.unitNamed('รีม');
    pack = await materials.unitNamed('ห่อ');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  // F013-T10 (#341; #332 Q11, story 87): a new or changed line on a Stock Material with a Material Issue in effect is
  // accepted under the negative-stock rule and the Negative Running Balance warning, which Feature 012 refused (#304 Q14).
  describe('a correction of a line on a Stock Material with a Material Issue in effect (F013-T10)', () => {
    it('accepts a quantity changed, with a Reversal of its Stock Movement and a new one', async () => {
      const paper = await stockMaterial();
      const openingBalance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
      await handedOver(paper.id);

      await expectCorrected(openingBalance.id, (payload) => (payload.lines[0].quantity = '12'));

      expect(await movementsOfLine(openingBalance.id, 0)).toEqual(['10 × 1 = 10', '-10', '12 × 1 = 12']);
      expect(await currentStockOf(paper.id)).toBe('11');
    });

    it('accepts a Unit changed, and a recalculate that finds another factor', async () => {
      const paper = await stockMaterial();
      const pens = await stockMaterial();
      const openingBalance = await openingBalances.confirmed([openingBalances.line(paper.id, pack, '5'), openingBalances.line(pens.id, pack, '5')]);
      await handedOver(paper.id);
      await handedOver(pens.id);
      await packChanged(pens.id, '3');

      await expectCorrected(openingBalance.id, (payload) => {
        Object.assign(payload.lines[0], { unit_id: ream, quantity: '8' });
        payload.lines[1].recalculate = true;
      });

      expect(await movementsOfLine(openingBalance.id, 0)).toEqual(['5 × 2 = 10', '-10', '8 × 1 = 8']);
      expect(await movementsOfLine(openingBalance.id, 1)).toEqual(['5 × 2 = 10', '-10', '5 × 3 = 15']);
      expect([await currentStockOf(paper.id), await currentStockOf(pens.id)]).toEqual(['7', '14']);
    });

    it('accepts a line moved off it while a later Material Receipt covers what was handed over to exactly nothing', async () => {
      const paper = await stockMaterial();
      const free = await stockMaterial();
      const openingBalance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
      await receipts.received([receipts.line(paper.id, ream, '3')]);
      await handedOver(paper.id, '3');

      await expectCorrected(openingBalance.id, (payload) => (payload.lines[0].stock_material_id = free.id));

      expect([await currentStockOf(paper.id), await currentStockOf(free.id)]).toEqual(['0', '10']);
    });

    it('accepts a line added for it, and a line moved onto it, once no Opening Balance holds it', async () => {
      const [paper, glue] = [await issuedWithoutBalance(), await issuedWithoutBalance()];
      const [other, another] = [await stockMaterial(), await stockMaterial()];
      const openingBalance = await openingBalances.confirmed([openingBalances.line(other.id, ream, '1'), openingBalances.line(another.id, ream, '1')]);

      await expectCorrected(openingBalance.id, (payload) => {
        payload.lines[1].stock_material_id = glue.id;
        payload.lines.push(openingBalances.line(paper.id, ream, '5'));
      });

      expect(await movementsOfLine(openingBalance.id, 1)).toEqual(['1 × 1 = 1', '-1', '1 × 1 = 1']);
      expect(await movementsOfLine(openingBalance.id, 2)).toEqual(['5 × 1 = 5']);
      expect([await currentStockOf(paper.id), await currentStockOf(glue.id)]).toEqual(['5', '1']);
    });

    // The negative-stock rule (#332 Q11): the Stock Material opened at 10 รีม, 4 of them handed over, so 6 are left.
    describe('below nothing', () => {
      const openedAndIssued = async (unit = ream, quantity = '10') => {
        const paper = await stockMaterial();
        const openingBalance = await openingBalances.confirmed([openingBalances.line(paper.id, unit, quantity)]);
        await handedOver(paper.id, '4');
        return { paper, openingBalance };
      };
      // A correction refused with INSUFFICIENT_STOCK: `taken` of the 6 รีม of `material` left, `shortfall` too many;
      // nothing written.
      const expectShort = async (id: string, change: (payload: any) => void, material: { id: string; name: string }, taken: string, shortfall: string) => {
        const balance = await openingBalances.openingBalanceOf(id);
        const before = await counts();
        const res = await correction(id, change);
        expect(res.json()).toEqual({
          statusCode: 409,
          code: 'INSUFFICIENT_STOCK',
          error: 'INSUFFICIENT_STOCK',
          message: `The write would leave Current Stock below nothing: ${material.name} short by ${shortfall} รีม`,
          shortfalls: [{ stock_material_id: material.id, name: material.name, current_stock: '6', taken, shortfall, base_unit: { unit_id: ream, name: 'รีม' } }],
        });
        expect(await counts()).toEqual(before);
        expect(await openingBalances.openingBalanceOf(id)).toEqual(balance);
      };

      it('refuses a quantity lowered below what was handed over with the figures, and accepts it at exactly nothing', async () => {
        const { paper, openingBalance } = await openedAndIssued();

        await expectShort(openingBalance.id, (payload) => (payload.lines[0].quantity = '3.5'), paper, '6.5', '0.5');
        await expectCorrected(openingBalance.id, (payload) => (payload.lines[0].quantity = '4'));

        expect(await currentStockOf(paper.id)).toBe('0');
      });

      it('refuses a Unit changed to one that counts less, and a line moved to another Stock Material', async () => {
        const free = await stockMaterial();
        const { paper, openingBalance } = await openedAndIssued(pack, '5');

        await expectShort(openingBalance.id, (payload) => Object.assign(payload.lines[0], { unit_id: ream, quantity: '3' }), paper, '7', '1');
        await expectShort(openingBalance.id, (payload) => (payload.lines[0].stock_material_id = free.id), paper, '10', '4');
      });

      it('refuses a recalculate that finds a lower factor', async () => {
        const { paper, openingBalance } = await openedAndIssued(pack, '5');
        await packChanged(paper.id, '0.5');

        await expectShort(openingBalance.id, (payload) => (payload.lines[0].recalculate = true), paper, '7.5', '1.5');
      });
    });

    // #342 SQ6, handed forward to this ticket: 10 รีม opened, 8 handed over, 5 of them back ใช้ต่อได้ the next day.
    it('warns of a quantity that makes a date below nothing, saves it with the acknowledgement, and saves one that keeps every date at or above nothing without it (#332 story 87)', async () => {
      const paper = await stockMaterial();
      const openingBalance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
      const issueDate = today();
      const issue = await handedOver(paper.id, '8');
      ahead += DAY;
      try {
        await givenBack(issue.requestId, [[issue.lineId, true, '5', ream]], { returnDate: today() });

        await expectCorrected(openingBalance.id, (payload) => (payload.lines[0].quantity = '8'));
        expect(await materials.materialOf(paper.id)).toMatchObject({ current_stock: '5', negative_running_balance_date: null });

        const balance = await openingBalances.openingBalanceOf(openingBalance.id);
        const before = await counts();
        const refused = await correction(openingBalance.id, (payload) => (payload.lines[0].quantity = '7'));
        expect(refused.json()).toEqual({
          statusCode: 409,
          code: 'NEGATIVE_RUNNING_BALANCE',
          error: 'NEGATIVE_RUNNING_BALANCE',
          message: `The write would make the Running Balance go below nothing at an earlier date: ${paper.name} from ${issueDate}`,
          negative_running_balances: [{ stock_material_id: paper.id, name: paper.name, first_date: issueDate }],
        });
        expect(await counts()).toEqual(before);
        expect(await openingBalances.openingBalanceOf(openingBalance.id)).toEqual(balance);

        await expectCorrected(openingBalance.id, (payload) => {
          payload.lines[0].quantity = '7';
          payload.acknowledge_negative_running_balance = true;
        });
        expect(await materials.materialOf(paper.id)).toMatchObject({ current_stock: '4', negative_running_balance_date: issueDate });
      } finally {
        ahead -= DAY;
      }
    });

    it('accepts a correction that leaves such a line as it was: another field, its note, and a recalculate finding the factor recorded', async () => {
      const paper = await stockMaterial();
      const openingBalance = await openingBalances.confirmed([openingBalances.line(paper.id, pack, '5')]);
      await handedOver(paper.id);

      const res = await correction(openingBalance.id, (payload) => {
        payload.source = 'ทะเบียนคุมวัสดุ';
        payload.note = 'ตรวจนับใหม่';
        payload.lines[0].note = 'ชั้นสอง';
        payload.lines[0].recalculate = true;
      });

      expect(res.statusCode, res.body).toBe(200);
      const after = await openingBalances.openingBalanceOf(openingBalance.id);
      expect(after.source).toBe('ทะเบียนคุมวัสดุ');
      expect(after.lines[0]).toMatchObject({ note: 'ชั้นสอง', quantity: '5' });
      expect((await materials.materialOf(paper.id)).current_stock).toBe('9');
    });

    it('leaves a voided line to the negative-stock rule: accepted while a later Material Receipt covers what was handed over (R4)', async () => {
      const paper = await stockMaterial();
      const other = await stockMaterial();
      const openingBalance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10'), openingBalances.line(other.id, ream, '1')]);
      await receipts.received([receipts.line(paper.id, ream, '3')]);
      await handedOver(paper.id, '3');

      const res = await correction(openingBalance.id, (payload) => {
        payload.voided_line_ids = [payload.lines[0].line_id];
        payload.lines = payload.lines.slice(1);
      });

      expect(res.statusCode, res.body).toBe(200);
      expect((await materials.materialOf(paper.id)).current_stock).toBe('0');
    });
  });

  describe('a confirmation of a Stock Material with a Stock Movement in effect (Q13, R2)', () => {
    // A confirm of a new Draft of one line of `material`, refused NOT_CONFIRMABLE for exactly `problem`, writing nothing.
    const expectNotConfirmable = async (material: { id: string }, problem: (field: string) => Record<string, unknown>) => {
      const id = await openingBalances.draft(openingBalances.complete([openingBalances.line(material.id, ream, '1')]));
      const before = await counts();
      const res = await openingBalances.confirm(id, 1);
      const expected = problem('lines[0].stock_material_id');
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json()).toEqual({ statusCode: 409, code: 'NOT_CONFIRMABLE', error: 'NOT_CONFIRMABLE', message: `The Opening Balance cannot be confirmed: ${expected.message}`, problems: [expected] });
      expect(await counts()).toEqual(before);
    };

    it('names an Opening Balance over a Material Issue', async () => {
      const paper = await stockMaterial();
      const holder = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
      await handedOver(paper.id);

      await expectNotConfirmable(paper, (field) => heldByBalance(field, paper, holder));
    });

    it('names a Material Receipt over a Material Issue', async () => {
      const paper = await stockMaterial();
      const receipt = await receipts.received([receipts.line(paper.id, ream, '10')]);
      await handedOver(paper.id);

      await expectNotConfirmable(paper, (field) => heldByReceipt(field, paper, receipt));
    });

    it('names an Opening Balance over a Material Receipt and a Material Issue', async () => {
      const paper = await stockMaterial();
      const holder = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
      await receipts.received([receipts.line(paper.id, ream, '1')]);
      await handedOver(paper.id);

      await expectNotConfirmable(paper, (field) => heldByBalance(field, paper, holder));
    });

    // The one state of Q13: no write through the API can leave a Stock Material held by a Material Issue alone, because
    // the negative-stock rule refuses the void that would do it. This test puts that state into the database directly,
    // after 5 รีม were handed over: the Material Receipt voided as its void writes it (a Reversal, the line let go of
    // its Stock Movement and marked voided, the version raised), with no history entry (SQ2).
    it('names the Material Issue of the lowest Issue Number when only Material Issues hold it (planted state)', async () => {
      const paper = await stockMaterial();
      const receipt = await receipts.received([receipts.line(paper.id, ream, '10')]);
      const first = await handedOver(paper.id, '3');
      await handedOver(paper.id, '2');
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
        [paper.id]
      );
      expect((await receipts.receiptOf(receipt.id)).lines[0]).toMatchObject({ is_voided: true });
      expect((await materials.materialOf(paper.id)).current_stock).toBe('-5');

      await expectNotConfirmable(paper, (field) => heldByIssue(field, paper, first));
    });

    // No write through the API leaves a Stock Movement in effect that no Opening Balance, Material Receipt or Material
    // Issue line points at. This test puts that state into the database directly: a Material Receipt line let go of
    // its Stock Movement with no Reversal (SQ2 (a)).
    it('answers the server error only when none of the three holds it (planted state)', async () => {
      const paper = await stockMaterial();
      await receipts.received([receipts.line(paper.id, ream, '10')]);
      await api.pool.query(
        `UPDATE material_receipt_lines SET stock_movement_id = NULL
         WHERE stock_movement_id IN (SELECT id FROM stock_movements WHERE stock_material_id = $1)`,
        [paper.id]
      );
      const id = await openingBalances.draft(openingBalances.complete([openingBalances.line(paper.id, ream, '1')]));
      const before = await counts();

      const res = await openingBalances.confirm(id, 1);

      expect(res.statusCode).toBe(500);
      expect(res.json().error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected internal server error occurred.' });
      expect(await counts()).toEqual(before);
    });
  });

  describe('an As-of Date kept before the Issue Date of every Material Issue in effect (Q4, Q14, R5)', () => {
    // The problem of an As-of Date not before the Issue Date of the Material Issue `issue`.
    const notBeforeIssue = (field: string, material: { name: string }, issue: { id: string; number: string }, issueDate: string) => ({
      field,
      message: `${field} names ${material.name}, whose Material Issue ${issue.number} of ${issueDate} is in effect: as_of_date must be before it`,
      in_effect_material_issue: { material_issue_id: issue.id, issue_number: issue.number },
    });
    const dayBefore = (date: string) => new Date(Date.parse(`${date}T00:00:00Z`) - DAY).toISOString().slice(0, 10);

    it('refuses the As-of Date moved onto the Issue Date, naming the Material Issue, and accepts the day before', async () => {
      const paper = await stockMaterial();
      const openingBalance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
      const issue = await handedOver(paper.id);

      await expectRefused(openingBalance.id, (payload) => (payload.as_of_date = today()), [notBeforeIssue('lines[0].stock_material_id', paper, issue, today())]);

      const res = await correction(openingBalance.id, (payload) => (payload.as_of_date = dayBefore(today())));
      expect(res.statusCode, res.body).toBe(200);
      expect((await openingBalances.openingBalanceOf(openingBalance.id)).as_of_date).toBe(dayBefore(today()));
    });

    // F013-T10 (#341 SQ1): a new or changed line, which the Material Issue no longer refuses, keeps the same rule.
    it('refuses a line added, one moved onto its Stock Material and one whose quantity changes with the As-of Date, each on the Issue Date, and accepts them the day before', async () => {
      const [added, movedOnto] = [await issuedWithoutBalance(), await issuedWithoutBalance()];
      const [paper, other] = [await stockMaterial(), await stockMaterial()];
      const openingBalance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10'), openingBalances.line(other.id, ream, '1')]);
      const issue = await handedOver(paper.id);
      const asOf = (date: string) => (payload: any) => {
        payload.as_of_date = date;
        payload.lines[0].quantity = '12';
        payload.lines[1].stock_material_id = movedOnto.id;
        payload.lines.push(openingBalances.line(added.id, ream, '1'));
      };

      await expectRefused(openingBalance.id, asOf(today()), [
        notBeforeIssue('lines[0].stock_material_id', paper, issue, today()),
        notBeforeIssue('lines[1].stock_material_id', movedOnto, movedOnto.issue, today()),
        notBeforeIssue('lines[2].stock_material_id', added, added.issue, today()),
      ]);
      await expectCorrected(openingBalance.id, asOf(dayBefore(today())));
    });

    it('refuses a line added to an Opening Balance whose As-of Date stays on the Issue Date', async () => {
      const added = await issuedWithoutBalance();
      const other = await stockMaterial();
      const openingBalance = await openingBalances.confirmed([openingBalances.line(other.id, ream, '1')], { as_of_date: today() });

      await expectRefused(openingBalance.id, (payload) => payload.lines.push(openingBalances.line(added.id, ream, '1')), [
        notBeforeIssue('lines[1].stock_material_id', added, added.issue, today()),
      ]);
    });

    it('names the Material Issue of the earliest Issue Date, though another has the lower Issue Number', async () => {
      const paper = await stockMaterial();
      const openingBalance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
      const madeOn = today();
      const later = await allowed(paper.id);
      const earlier = await allowed(paper.id);
      ahead += DAY;
      try {
        // Recorded first, on the next day; then the other, dated back to the day both were made.
        const first = await issued(later.id, [[later.requestedItem, paper.id, '1']], { issueDate: today() });
        const second = await issued(earlier.id, [[earlier.requestedItem, paper.id, '1']], { issueDate: madeOn });
        expect(Number(second.issue_number)).toBeGreaterThan(Number(first.issue_number));

        await expectRefused(openingBalance.id, (payload) => (payload.as_of_date = today()), [
          notBeforeIssue('lines[0].stock_material_id', paper, { id: second.material_issue_id, number: second.issue_number }, madeOn),
        ]);
        await expectRefused(openingBalance.id, (payload) => (payload.as_of_date = madeOn), [
          notBeforeIssue('lines[0].stock_material_id', paper, { id: second.material_issue_id, number: second.issue_number }, madeOn),
        ]);
      } finally {
        ahead -= DAY;
      }
    });

    it('lists the Material Receipt first and then the Material Issue when both are on or before it', async () => {
      const paper = await stockMaterial();
      const openingBalance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
      const receipt = await receipts.received([receipts.line(paper.id, ream, '1')], { received_date: '2026-10-01' });
      const issue = await handedOver(paper.id);

      await expectRefused(openingBalance.id, (payload) => (payload.as_of_date = today()), [
        {
          field: 'lines[0].stock_material_id',
          message: `lines[0].stock_material_id names ${paper.name}, whose Material Receipt ${receipt.number} of 2026-10-01 is in effect: as_of_date must be before it`,
          in_effect_material_receipt: { material_receipt_id: receipt.id, receipt_number: receipt.number },
        },
        notBeforeIssue('lines[0].stock_material_id', paper, issue, today()),
      ]);
    });
  });

  describe('the holder a correction names with a Material Issue in effect too, which is none itself (F013-T10 R2)', () => {
    it('names the Material Return without a Material Request, the Replacement and the Stock Adjustment that hold a changed line', async () => {
      const [paper, pens, glue] = [await stockMaterial(), await stockMaterial(), await stockMaterial()];
      const openingBalance = await openingBalances.confirmed([paper, pens, glue].map(({ id }) => openingBalances.line(id, ream, '10')));
      await handedOver(paper.id);
      const { material_return_id: returnId, return_number: returnNumber } = await takenBack('คืนจากงานก่อนใช้ระบบ', [[paper.id, true, '1', ream]]);
      const pensIssue = await handedOver(pens.id, '2');
      const { material_return_id: brokenId } = await givenBack(pensIssue.requestId, [[pensIssue.lineId, false, '2', ream]]);
      const { replacement_id: replacementId, replacement_number: replacementNumber } = await replaced(brokenId, [[(await materialReturnOf(brokenId)).lines[0].id, pens.id, '1', ream]]);
      await handedOver(glue.id);
      const { stock_adjustment_id: adjustmentId, adjustment_number: adjustmentNumber } = await adjusted([[glue.id, 'DECREASE', '1', ream]]);
      const inEffectFrom = (field: string, material: { name: string }, holder: string) => ({
        field,
        message: `${field} names ${material.name}, a Stock Material with a Stock Movement in effect, from ${holder}`,
      });

      await expectRefused(openingBalance.id, (payload) => payload.lines.forEach((line: any) => (line.quantity = '12')), [
        {
          field: 'lines[0].stock_material_id',
          message: `lines[0].stock_material_id names ${paper.name}, a Stock Material named by Material Return ${returnNumber} in effect`,
          in_effect_material_return: { material_return_id: returnId, return_number: returnNumber },
        },
        {
          ...inEffectFrom('lines[1].stock_material_id', pens, `Replacement ${replacementNumber}`),
          in_effect_replacement: { replacement_id: replacementId, replacement_number: replacementNumber },
        },
        {
          ...inEffectFrom('lines[2].stock_material_id', glue, `Stock Adjustment ${adjustmentNumber}`),
          in_effect_stock_adjustment: { stock_adjustment_id: adjustmentId, adjustment_number: adjustmentNumber },
        },
      ]);
    });

    it('names the Material Receipt over the Material Issue, for a new line and for a changed one', async () => {
      const paper = await stockMaterial();
      const glue = await stockMaterial();
      const openingBalance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
      const paperReceipt = await receipts.received([receipts.line(paper.id, ream, '1')]);
      const glueReceipt = await receipts.received([receipts.line(glue.id, ream, '1')]);
      await handedOver(paper.id);
      await handedOver(glue.id);

      const change = (payload: any) => {
        payload.lines[0].quantity = '11';
        payload.lines.push(openingBalances.line(glue.id, ream, '1'));
      };
      const problems = [heldByReceipt('lines[0].stock_material_id', paper, paperReceipt), heldByReceipt('lines[1].stock_material_id', glue, glueReceipt)];
      await expectRefused(openingBalance.id, change, problems);
      // And the Material Receipt alone when the As-of Date moves onto the Issue Date too.
      await expectRefused(
        openingBalance.id,
        (payload) => {
          change(payload);
          payload.as_of_date = today();
        },
        problems
      );
    });

    it('names another Opening Balance over a Material Receipt and a Material Issue', async () => {
      const paper = await stockMaterial();
      const other = await stockMaterial();
      const openingBalance = await openingBalances.confirmed([openingBalances.line(other.id, ream, '1')]);
      const holder = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
      await receipts.received([receipts.line(paper.id, ream, '1')]);
      await handedOver(paper.id);

      await expectRefused(openingBalance.id, (payload) => payload.lines.push(openingBalances.line(paper.id, ream, '1')), [heldByBalance('lines[1].stock_material_id', paper, holder)]);
    });

    it('names another Opening Balance over a Material Issue alone', async () => {
      const paper = await stockMaterial();
      const other = await stockMaterial();
      const openingBalance = await openingBalances.confirmed([openingBalances.line(other.id, ream, '1')]);
      const holder = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
      await handedOver(paper.id);

      await expectRefused(openingBalance.id, (payload) => (payload.lines[0].stock_material_id = paper.id), [heldByBalance('lines[0].stock_material_id', paper, holder)]);
    });
  });

  // F013-T6 (#338 R6, #332 P3): a voided Material Issue, whose Stock Movements are reversed, holds nothing.
  describe('a voided Material Issue holds nothing (F013-T6 R6)', () => {
    it('accepts the As-of Date moved onto the Issue Date of a voided Material Issue', async () => {
      const paper = await stockMaterial();
      const openingBalance = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
      const issue = await handedOver(paper.id);

      expect((await voidIssue(issue.id, { version: 1 })).statusCode).toBe(200);

      const res = await correction(openingBalance.id, (payload) => (payload.as_of_date = today()));
      expect(res.statusCode, res.body).toBe(200);
      expect((await openingBalances.openingBalanceOf(openingBalance.id)).as_of_date).toBe(today());
    });

    // Reached through the API, with no planted state: the Opening Balance that held the stock is voided once a Material
    // Return without a Material Request brings back what was handed over, so the Material Issue is the first holder.
    it('names on a confirmation the holder after a voided Material Issue', async () => {
      const paper = await stockMaterial();
      const holder = await openingBalances.confirmed([openingBalances.line(paper.id, ream, '10')]);
      const issue = await handedOver(paper.id, '3');
      const { material_return_id: returnId, return_number: returnNumber } = await takenBack('คืนจากงานก่อนใช้ระบบ', [[paper.id, true, '3', ream]]);
      const voided = await openingBalances.voidOpeningBalance(holder.id, (await openingBalances.openingBalanceOf(holder.id)).version);
      expect(voided.statusCode, voided.body).toBe(200);
      expect((await materials.materialOf(paper.id)).current_stock).toBe('0');
      const draft = await openingBalances.draft(openingBalances.complete([openingBalances.line(paper.id, ream, '1')]));
      const held = await openingBalances.confirm(draft, 1);
      expect(held.statusCode).toBe(409);
      expect(held.json().problems).toEqual([heldByIssue('lines[0].stock_material_id', paper, issue)]);

      expect((await voidIssue(issue.id, { version: 1 })).statusCode).toBe(200);

      const next = await openingBalances.confirm(draft, 1);
      expect(next.statusCode).toBe(409);
      expect(next.json().problems).toEqual([
        {
          field: 'lines[0].stock_material_id',
          message: `lines[0].stock_material_id names ${paper.name}, a Stock Material named by Material Return ${returnNumber} in effect`,
          in_effect_material_return: { material_return_id: returnId, return_number: returnNumber },
        },
      ]);
    });
  });
});
