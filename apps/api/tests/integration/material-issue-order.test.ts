import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bangkokDate } from '../../src/services/assignment.service.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { lockHelpers } from './support/lock-helpers.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialIssueHelpers, type IssueLine } from './support/material-issue-helpers.ts';
import { materialReceiptHelpers } from './support/material-receipt-helpers.ts';
import { materialRequestHelpers } from './support/material-request-helpers.ts';
import { openingBalanceHelpers } from './support/opening-balance-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';

const DAY = 86_400_000;

// F012-T1 (#305): the order of a Material Issue against each write that changes a fact it reads under its locks (#304
// P5; start decision lock plan I1–I30, comment 7403309398). Each test holds a row lock, queues the other write and then
// the Material Issue behind it on independent connections, and expects the Material Issue to read what the other write
// committed, passing the rules checked before its own at the version that write leaves. I17 has no test: the Units
// write refuses to make the Request Unit inactive while the Stock Material is a current Compatible Stock Material.
// F012-T4 (#308): L1–L11 at the end order a Decision Revision of a Requested Item with something issued (lock plan of
// start decision 7435646449). F012-T3 (#307): U1–U6 order a line handed over in another Unit against a Units write
// (lock plan of start decision 7471938187; U7 and U8 are I16 and I20).
describe('Material Issue order (Seam A - F012-T1)', () => {
  let api: ApiHarness;
  let requester: Actor;
  let officer: Actor;
  let readonly: Actor;
  let ream: string;
  let sheet: string;
  let pack: string;
  // The application's today runs ten days after the real one, the day every Material Request here is made (Q4).
  const clock = () => new Date(Date.now() + 10 * DAY);
  const today = () => bangkokDate(clock());
  const requestDay = () => bangkokDate(new Date());
  const dayAfter = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + DAY).toISOString().slice(0, 10);

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const { item, created, requestOf, allow, decide, revise, reviseAllow, cancelItem, cancelRequest } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
  const { requestableIn, requestableOf, add, end, changeDetails } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));
  const receipts = materialReceiptHelpers(() => ({ api, officer, reader: readonly }));
  const openingBalances = openingBalanceHelpers(() => ({ api, officer, reader: readonly }));
  const { issue, issued } = materialIssueHelpers(() => ({ api, officer, issueDate: today() }));
  const { whileHolding, untilWaiting } = lockHelpers(() => ({ api }));

  type Answer = { statusCode: number; json: () => any };

  // A Stock Material counted in รีม unless `units` says otherwise, with `stock` of its Base Unit received when given,
  // added as a Compatible Stock Material of `requestable` unless it is null: its id.
  const stocked = async (requestable: string | null, stock: string | null, units: Record<string, unknown> = { base_unit: { unit_id: ream, whole_number_only: false } }) => {
    const stockMaterial = await materials.created(units);
    if (requestable !== null) {
      expect((await add(requestable, stockMaterial)).statusCode).toBe(200);
    }
    if (stock !== null) {
      await receipts.received([receipts.line(stockMaterial, (units.base_unit as { unit_id: string }).unit_id, stock)]);
    }
    return stockMaterial;
  };

  // Counted in แผ่น with รีม as an Alternate Unit at `factor` แผ่น, neither whole-number only unless told.
  const inSheets = (factor = '500', { wholeNumberOnly = false, baseWholeNumberOnly = false } = {}) => ({
    base_unit: { unit_id: sheet, whole_number_only: baseWholeNumberOnly },
    alternate_units: [{ unit_id: ream, conversion_factor: factor, whole_number_only: wholeNumberOnly }],
  });

  // A Material Request of the Requested Items `quantities`, each of its own Requestable Material offered through
  // `stockMaterial` and ให้จ่าย in full from it unless its quantity is null: its id, version and Requested Items.
  const allowedRequest = async (stockMaterial: string, quantities: [string, string | null][], { wholeNumberOnly = false } = {}) => {
    const kinds: string[] = [];
    for (let n = 0; n < quantities.length; n++) {
      const requestable = await requestableIn(ream, undefined, { wholeNumberOnly });
      expect((await add(requestable, stockMaterial)).statusCode).toBe(200);
      kinds.push(requestable);
    }
    const { material_request_id: id } = await created(quantities.map(([requested], n) => item(kinds[n], requested)));
    const items = (await requestOf(id)).requested_items.map(({ id: itemId }: any) => itemId) as string[];
    for (const [n, [, allowed]] of quantities.entries()) {
      if (allowed !== null) {
        expect((await allow(id, items[n], [[stockMaterial, allowed]], { reason: allowed === quantities[n][0] ? null : 'งบประมาณจำกัด' })).statusCode).toBe(200);
      }
    }
    return { id, version: (await requestOf(id)).version as number, items, kinds };
  };

  // Queues the write `first` behind a held lock of the Material Request `id`, then `second` behind it, and answers both:
  // a row lock grants its waiters in turn, so `second` reads what `first` committed.
  const inTurn = async (id: string, first: () => Promise<Answer>, second: () => Promise<Answer>): Promise<[Answer, Answer]> => {
    let later: Promise<Answer> | undefined;
    const [earlier] = await whileHolding('material_requests', id, () => [first()], async () => {
      await untilWaiting('material_requests', 1);
      later = second();
      await untilWaiting('material_requests', 2);
    });
    return [earlier, await later!];
  };

  // Runs `write` on the row `rowId` of `table` held locked, then the Material Issue `issuing` queued behind it, which
  // stops at its own lock of `table` (#304 P5): once the hold goes, `write` commits and the Material Issue reads what it
  // left.
  const issueAfter = async (table: 'requestable_materials' | 'stock_materials', rowId: string, write: () => Promise<Answer>, issuing: () => Promise<Answer>) =>
    whileHolding(table, rowId, () => [write(), untilWaiting(table).then(issuing)], () =>
      table === 'requestable_materials' ? untilWaiting(table, 1, 'FOR SHARE') : untilWaiting(table, 2)
    );

  // A refusal of the current state, sent at `expectedVersion`: by default the version it names (F002's error shape).
  const refused = (code: string, message: string, current: Record<string, unknown>, expectedVersion = current.version) => ({
    statusCode: 409,
    code,
    error: code,
    message,
    current_values: current,
    expected_values: { version: expectedVersion },
  });
  const STALE = 'The Material Request changed since it was read';
  const stale = (current: Record<string, unknown>, expectedVersion: number) => refused('STALE_BEFORE_CONFLICT', STALE, current, expectedVersion);
  const notIssuable = (problems: Record<string, unknown>[]) => ({
    statusCode: 409,
    code: 'NOT_ISSUABLE',
    error: 'NOT_ISSUABLE',
    message: `The Material Issue cannot be saved: ${problems.map(({ message }) => message).join('; ')}`,
    problems,
  });
  // Each problem with its code and figures (#369).
  const inRequestUnit = () => ({ request_unit: { unit_id: ream, name: 'รีม' } });
  const noRemaining = (state: string) => ({
    field: 'lines[0].requested_item_id',
    message: `lines[0].requested_item_id is ${state}, with no Remaining-to-Issue`,
    code: 'NO_REMAINING_TO_ISSUE',
    requested_item_state: state,
  });
  const overRemaining = (remaining: string) => ({
    field: 'lines[0].quantity',
    message: `lines[0].quantity takes its Requested Item beyond its Remaining-to-Issue of ${remaining} รีม`,
    code: 'ABOVE_REMAINING_TO_ISSUE',
    remaining_to_issue: remaining,
    ...inRequestUnit(),
  });
  const fractionOfUnit = { field: 'lines[0].quantity', message: 'lines[0].quantity must be a whole number in its Unit', code: 'FRACTION_IN_WHOLE_NUMBER_UNIT' };
  // The Opening Balance `id`, numbered `number` and as of the day the Material Request was made, of `stockMaterial`.
  const openedThatDay = (stockMaterial: { id: string; name: string }, id: string, number: string) => ({
    field: 'lines[0].stock_material_id',
    message: `lines[0].stock_material_id names ${stockMaterial.name}, whose Opening Balance ${number} is as of ${requestDay()}: issue_date must be after it`,
    code: 'DATE_NOT_AFTER_OPENING_BALANCE',
    date_field: 'issue_date',
    stock_material: stockMaterial,
    in_effect_opening_balance: { opening_balance_id: id, opening_balance_number: number, as_of_date: requestDay() },
  });
  const shortOf = (currentStock: string, shortfall: string, [unitId, name]: [string, string] = [ream, 'รีม']) => ({
    field: 'lines[0].quantity',
    message: `lines[0].quantity takes more than the Current Stock of ${currentStock} ${name}, short by ${shortfall} ${name}`,
    code: 'ABOVE_CURRENT_STOCK',
    current_stock: currentStock,
    shortfall,
    base_unit: { unit_id: unitId, name },
  });
  // The Material Issue of `lines` at `version`.
  const issueAt = (id: string, version: number, lines: IssueLine[], issueDate = today()) => () => issue(id, lines, { version, issueDate });

  beforeAll(async () => {
    api = await startApiHarness({ clock });
    requester = await api.actor('requester_issue_order', 'REQUESTER');
    officer = await api.actor('officer_issue_order', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_issue_order', 'READ_ONLY');
    ream = await materials.unitNamed('รีม');
    sheet = await materials.unitNamed('แผ่น');
    pack = await materials.unitNamed('ห่อ');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  describe('the version (I1–I5)', () => {
    it('I1: waits for a decide of another Requested Item and then is refused as stale', async () => {
      const stockMaterial = await stocked(null, '10');
      const { id, version, items } = await allowedRequest(stockMaterial, [['2', '2'], ['2', null]]);

      const [first, second] = await inTurn(id, () => decide(id, items[1], { version }), issueAt(id, version, [[items[0], stockMaterial, '1']]));

      expect(first.statusCode).toBe(200);
      expect(second.json()).toEqual(stale({ version: version + 1, state: 'DECIDED' }, version));
    });

    it('I2: waits for a revise of another Requested Item and then is refused as stale', async () => {
      const stockMaterial = await stocked(null, '10');
      const { id, version, items } = await allowedRequest(stockMaterial, [['2', '2'], ['2', '2']]);

      const [first, second] = await inTurn(id, () => revise(id, items[1], { version, reason: 'ไม่มีงบประมาณแล้ว' }), issueAt(id, version, [[items[0], stockMaterial, '1']]));

      expect(first.statusCode).toBe(200);
      expect(second.json()).toEqual(stale({ version: version + 1, state: 'DECIDED' }, version));
    });

    it('I3: waits for a Cancel of another Requested Item and then is refused as stale', async () => {
      const stockMaterial = await stocked(null, '10');
      const { id, version, items } = await allowedRequest(stockMaterial, [['2', '2'], ['2', '2']]);

      const [first, second] = await inTurn(id, () => cancelItem(id, items[1], { version }), issueAt(id, version, [[items[0], stockMaterial, '1']]));

      expect(first.statusCode).toBe(200);
      expect(second.json()).toEqual(stale({ version: version + 1, state: 'DECIDED' }, version));
    });

    it('I4: waits for a Cancel of the Material Request and then is refused as stale', async () => {
      const stockMaterial = await stocked(null, '10');
      const { id, version, items } = await allowedRequest(stockMaterial, [['2', '2']]);

      const [first, second] = await inTurn(id, () => cancelRequest(id, { version }), issueAt(id, version, [[items[0], stockMaterial, '1']]));

      expect(first.statusCode).toBe(200);
      expect(second.json()).toEqual(stale({ version: version + 1, state: 'CANCELLED' }, version));
    });

    it('I5: waits for another Material Issue of the same Material Request and then is refused as stale', async () => {
      const stockMaterial = await stocked(null, '10');
      const { id, version, items } = await allowedRequest(stockMaterial, [['4', '4']]);

      const [first, second] = await inTurn(id, issueAt(id, version, [[items[0], stockMaterial, '1']]), issueAt(id, version, [[items[0], stockMaterial, '1']]));

      expect(first.statusCode).toBe(201);
      expect(second.json()).toEqual(stale({ version: version + 1, state: 'PARTLY_ISSUED' }, version));
    });
  });

  describe('Remaining-to-Issue (I6–I10)', () => {
    it('I6: waits for a Cancel of the Requested Item and then refuses it as Cancelled', async () => {
      const stockMaterial = await stocked(null, '10');
      const { id, version, items } = await allowedRequest(stockMaterial, [['2', '2'], ['2', '2']]);

      const [first, second] = await inTurn(id, () => cancelItem(id, items[0], { version }), issueAt(id, version + 1, [[items[0], stockMaterial, '1']]));

      expect(first.statusCode).toBe(200);
      expect(second.json()).toEqual(notIssuable([noRemaining('CANCELLED')]));
    });

    it('I7: waits for a Cancel of the Material Request and then refuses the Requested Item as Cancelled', async () => {
      const stockMaterial = await stocked(null, '10');
      const { id, version, items } = await allowedRequest(stockMaterial, [['2', '2']]);

      const [first, second] = await inTurn(id, () => cancelRequest(id, { version }), issueAt(id, version + 1, [[items[0], stockMaterial, '1']]));

      expect(first.statusCode).toBe(200);
      expect(second.json()).toEqual(notIssuable([noRemaining('CANCELLED')]));
    });

    it('I8: waits for a revise to ไม่ให้จ่าย and then refuses the Requested Item as ไม่ให้จ่าย', async () => {
      const stockMaterial = await stocked(null, '10');
      const { id, version, items } = await allowedRequest(stockMaterial, [['2', '2']]);

      const [first, second] = await inTurn(id, () => revise(id, items[0], { version, reason: 'ไม่มีงบประมาณแล้ว' }), issueAt(id, version + 1, [[items[0], stockMaterial, '1']]));

      expect(first.statusCode).toBe(200);
      expect(second.json()).toEqual(notIssuable([noRemaining('DENIED')]));
    });

    it('I9: waits for a Material Issue that completes the Requested Item and then refuses it as จ่ายเสร็จแล้ว', async () => {
      const stockMaterial = await stocked(null, '10');
      const { id, version, items } = await allowedRequest(stockMaterial, [['2', '2']]);

      const [first, second] = await inTurn(id, issueAt(id, version, [[items[0], stockMaterial, '2']]), issueAt(id, version + 1, [[items[0], stockMaterial, '1']]));

      expect(first.statusCode).toBe(201);
      expect(second.json()).toEqual(notIssuable([noRemaining('ISSUE_COMPLETE')]));
    });

    it('I10: waits for the first decide of a Pending Requested Item as ให้จ่าย and then issues it', async () => {
      const stockMaterial = await stocked(null, '10');
      const { id, version, items } = await allowedRequest(stockMaterial, [['2', null]]);

      const [first, second] = await inTurn(id, () => allow(id, items[0], [[stockMaterial, '2']], { version }), issueAt(id, version + 1, [[items[0], stockMaterial, '2']]));

      expect(first.statusCode).toBe(200);
      expect(second.statusCode).toBe(201);
      expect((await requestOf(id)).requested_items[0]).toMatchObject({ state: 'ISSUE_COMPLETE', issued_quantity: '2' });
    });
  });

  describe('the Allowed Quantity (I11–I13)', () => {
    it('I11: waits for a revise that lowers the Allowed Quantity and then refuses the line with the new Remaining-to-Issue', async () => {
      const stockMaterial = await stocked(null, '10');
      const { id, version, items } = await allowedRequest(stockMaterial, [['5', '5']]);

      const [first, second] = await inTurn(id, () => reviseAllow(id, items[0], [[stockMaterial, '3']], { version }), issueAt(id, version + 1, [[items[0], stockMaterial, '4']]));

      expect(first.statusCode).toBe(200);
      expect(second.json()).toEqual(notIssuable([overRemaining('3')]));
    });

    it('I12: waits for a Material Issue of part of the same Requested Item and then refuses the line with what remains', async () => {
      const stockMaterial = await stocked(null, '10');
      const { id, version, items } = await allowedRequest(stockMaterial, [['5', '5']]);

      const [first, second] = await inTurn(id, issueAt(id, version, [[items[0], stockMaterial, '3']]), issueAt(id, version + 1, [[items[0], stockMaterial, '3']]));

      expect(first.statusCode).toBe(201);
      expect(second.json()).toEqual(notIssuable([overRemaining('2')]));
    });

    it('I13: waits for a revise that raises the Allowed Quantity and then issues it, its line keeping Decision 2', async () => {
      const stockMaterial = await stocked(null, '10');
      const { id, version, items } = await allowedRequest(stockMaterial, [['5', '3']]);

      const [first, second] = await inTurn(id, () => reviseAllow(id, items[0], [[stockMaterial, '5']], { version }), issueAt(id, version + 1, [[items[0], stockMaterial, '5']]));

      expect(first.statusCode).toBe(200);
      expect(second.statusCode).toBe(201);
      const decision = await api.pool.query('SELECT d.number FROM material_issue_lines l JOIN requested_item_decisions d ON d.id = l.decision_id WHERE l.material_issue_id = $1', [
        second.json().material_issue_id,
      ]);
      expect(decision.rows).toEqual([{ number: 2 }]);
    });
  });

  describe('compatibility and whole numbers of the Requestable Material (I14–I16)', () => {
    it('I14: waits for the planned Compatible Stock Material being ended and then refuses it', async () => {
      const stockMaterial = await stocked(null, '10');
      const { id, version, items, kinds } = await allowedRequest(stockMaterial, [['2', '2']]);
      const { version: requestableVersion } = await requestableOf(kinds[0]);

      const [ended, res] = await issueAfter('requestable_materials', kinds[0], () => end(kinds[0], stockMaterial, { version: requestableVersion }), issueAt(id, version, [[items[0], stockMaterial, '1']]));

      expect(ended.statusCode).toBe(200);
      expect(res.json()).toEqual(
        notIssuable([
          {
            field: 'lines[0].stock_material_id',
            message: 'lines[0].stock_material_id is not a Compatible Stock Material of the Requestable Material',
            code: 'NOT_COMPATIBLE_STOCK_MATERIAL',
          },
        ])
      );
    });

    it('I15: waits for a Stock Material being added as a Compatible Stock Material and then issues from it, unplanned', async () => {
      const stockMaterial = await stocked(null, '10');
      const added = await stocked(null, '10');
      const { id, version, items, kinds } = await allowedRequest(stockMaterial, [['2', '2']]);
      const { version: requestableVersion } = await requestableOf(kinds[0]);

      const [adding, res] = await issueAfter('requestable_materials', kinds[0], () => add(kinds[0], added, { version: requestableVersion }), issueAt(id, version, [[items[0], added, '2']]));

      expect(adding.statusCode).toBe(200);
      expect(res.statusCode).toBe(201);
      expect((await materials.materialOf(added)).current_stock).toBe('8');
    });

    it('I16: waits for the Requestable Material turning whole-number only and then refuses the fraction', async () => {
      const stockMaterial = await stocked(null, '10');
      const { id, version, items, kinds } = await allowedRequest(stockMaterial, [['2', '2']]);
      const { version: requestableVersion } = await requestableOf(kinds[0]);

      const [changed, res] = await issueAfter('requestable_materials', kinds[0], () => changeDetails(kinds[0], { whole_number_only: true }, { version: requestableVersion }), issueAt(id, version, [[items[0], stockMaterial, '1.5']]));

      expect(changed.statusCode).toBe(200);
      expect(res.json()).toEqual(
        notIssuable([
          {
            field: 'lines[0].quantity',
            message: 'lines[0].quantity must be a whole number, as its Requestable Material counts in whole numbers',
            code: 'FRACTION_OF_WHOLE_NUMBER_REQUESTABLE_MATERIAL',
            ...inRequestUnit(),
          },
        ])
      );
    });
  });

  // A Units write of `stockMaterial` that changes its รีม Alternate Unit, or its Base Unit, by `change`.
  const unitsChanged = async (stockMaterial: string, change: { alternate?: Record<string, unknown>; base?: Record<string, unknown> }) => {
    const units = materials.unitsAsRead(await materials.materialOf(stockMaterial));
    return {
      ...units,
      base_unit: { ...units.base_unit, ...change.base },
      alternate_units: units.alternate_units.map((unit: any) => (unit.unit_id === ream ? { ...unit, ...change.alternate } : unit)),
    };
  };

  describe('the Units of the Stock Material (I18–I20)', () => {
    it('I18: waits for a Units write changing the Conversion Factor and then stores the line at the new factor', async () => {
      const stockMaterial = await stocked(null, '5000', inSheets('500'));
      const { id, version, items } = await allowedRequest(stockMaterial, [['2', '2']]);
      const write = await unitsChanged(stockMaterial, { alternate: { conversion_factor: '400' } });

      const [changed, res] = await issueAfter('stock_materials', stockMaterial, () => materials.replaceUnits(stockMaterial, write), issueAt(id, version, [[items[0], stockMaterial, '2']]));

      expect(changed.statusCode).toBe(200);
      expect(res.statusCode).toBe(201);
      const movements = (await api.get(readonly, `/stock-materials/${stockMaterial}/stock-movements?limit=100`)).json().items;
      expect(movements.at(-1)).toMatchObject({ kind: 'MATERIAL_ISSUE', original_quantity: '2', conversion_factor: '400', base_quantity: '-800', balance: '4200' });
    });

    it('I19: waits for a Units write turning the Request Unit whole-number only on the Stock Material and then refuses the fraction', async () => {
      const stockMaterial = await stocked(null, '5000', inSheets('500'));
      const { id, version, items } = await allowedRequest(stockMaterial, [['2', '2']]);
      const write = await unitsChanged(stockMaterial, { alternate: { whole_number_only: true } });

      const [changed, res] = await issueAfter('stock_materials', stockMaterial, () => materials.replaceUnits(stockMaterial, write), issueAt(id, version, [[items[0], stockMaterial, '1.5']]));

      expect(changed.statusCode).toBe(200);
      expect(res.json()).toEqual(notIssuable([fractionOfUnit]));
    });

    it('I20: waits for a Units write turning the Base Unit whole-number only and then refuses a Base Quantity that is not whole (SQ2)', async () => {
      const stockMaterial = await stocked(null, '5000', inSheets('500'));
      const { id, version, items } = await allowedRequest(stockMaterial, [['2', '2']]);
      const write = await unitsChanged(stockMaterial, { base: { whole_number_only: true } });

      const [changed, res] = await issueAfter('stock_materials', stockMaterial, () => materials.replaceUnits(stockMaterial, write), issueAt(id, version, [[items[0], stockMaterial, '0.001']]));

      expect(changed.statusCode).toBe(200);
      expect(res.json()).toEqual(
        notIssuable([
          { field: 'lines[0].quantity', message: 'lines[0].quantity gives a Base Quantity that is not whole, as its Base Unit counts in whole numbers', code: 'BASE_QUANTITY_NOT_WHOLE' },
        ])
      );
    });
  });


  describe('the Unit handed over (U1–U6; #307)', () => {
    // Counted in แผ่น, รีม at 500 แผ่น and, unless `withPack` is false, ห่อ at 100 แผ่น.
    const inPacks = ({ withPack = true } = {}) => ({
      base_unit: { unit_id: sheet, whole_number_only: false },
      alternate_units: [
        { unit_id: ream, conversion_factor: '500', whole_number_only: false },
        ...(withPack ? [{ unit_id: pack, conversion_factor: '100', whole_number_only: false }] : []),
      ],
    });
    // A Units write of `stockMaterial` changing its Unit `unitId` by `change`.
    const unitWrite = async (stockMaterial: string, unitId: string, change: Record<string, unknown>) => {
      const units = materials.unitsAsRead(await materials.materialOf(stockMaterial));
      return { ...units, alternate_units: units.alternate_units.map((unit: any) => (unit.unit_id === unitId ? { ...unit, ...change } : unit)) };
    };
    // The line of the Material Issue `res` answered, as stored.
    const storedLine = async (res: Answer) =>
      (
        await api.pool.query(
          `SELECT trim_scale(l.quantity)::text AS quantity, l.unit_id, trim_scale(l.conversion_factor)::text AS conversion_factor, trim_scale(l.base_quantity)::text AS base_quantity,
                  trim_scale(l.request_unit_quantity)::text AS request_unit_quantity, trim_scale(l.request_unit_conversion_factor)::text AS request_unit_conversion_factor
           FROM material_issue_lines l WHERE l.material_issue_id = $1`,
          [res.json().material_issue_id]
        )
      ).rows;
    const exactness = () => ({
      field: 'lines[0].quantity',
      message: 'lines[0].quantity does not come out in the Request Unit (รีม) within four decimal places',
      code: 'NOT_EXACT_IN_REQUEST_UNIT',
      ...inRequestUnit(),
    });

    it('U1: waits for a Units write adding ห่อ and then issues in it', async () => {
      const stockMaterial = await stocked(null, '5000', inPacks({ withPack: false }));
      const { id, version, items } = await allowedRequest(stockMaterial, [['2', '2']]);
      const units = materials.unitsAsRead(await materials.materialOf(stockMaterial));
      const write = { ...units, alternate_units: [...units.alternate_units, { unit_id: pack, conversion_factor: '100', whole_number_only: false, is_active: true }] };

      const [changed, res] = await issueAfter('stock_materials', stockMaterial, () => materials.replaceUnits(stockMaterial, write), issueAt(id, version, [[items[0], stockMaterial, '3', pack]]));

      expect(changed.statusCode).toBe(200);
      expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
      expect(await storedLine(res)).toEqual([{ quantity: '3', unit_id: pack, conversion_factor: '100', base_quantity: '300', request_unit_quantity: '0.6', request_unit_conversion_factor: '500' }]);
    });

    it('U2: waits for a Units write making ห่อ Inactive and then refuses the line', async () => {
      const stockMaterial = await stocked(null, '5000', inPacks());
      const { id, version, items } = await allowedRequest(stockMaterial, [['2', '2']]);
      const write = await unitWrite(stockMaterial, pack, { is_active: false });

      const [changed, res] = await issueAfter('stock_materials', stockMaterial, () => materials.replaceUnits(stockMaterial, write), issueAt(id, version, [[items[0], stockMaterial, '3', pack]]));

      expect(changed.statusCode).toBe(200);
      expect(res.json()).toEqual(notIssuable([{ field: 'lines[0].unit_id', message: 'lines[0].unit_id names a Unit that is not active on its Stock Material', code: 'INACTIVE_UNIT' }]));
    });

    it('U3: waits for a Units write changing the Conversion Factor of ห่อ and then stores the line at the new factor', async () => {
      const stockMaterial = await stocked(null, '5000', inPacks());
      const { id, version, items } = await allowedRequest(stockMaterial, [['2', '2']]);
      const write = await unitWrite(stockMaterial, pack, { conversion_factor: '200' });

      const [changed, res] = await issueAfter('stock_materials', stockMaterial, () => materials.replaceUnits(stockMaterial, write), issueAt(id, version, [[items[0], stockMaterial, '3', pack]]));

      expect(changed.statusCode).toBe(200);
      expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
      expect(await storedLine(res)).toEqual([{ quantity: '3', unit_id: pack, conversion_factor: '200', base_quantity: '600', request_unit_quantity: '1.2', request_unit_conversion_factor: '500' }]);
    });

    it('U4: waits for a Units write turning ห่อ whole-number only and then refuses the fraction', async () => {
      const stockMaterial = await stocked(null, '5000', inPacks());
      const { id, version, items } = await allowedRequest(stockMaterial, [['2', '2']]);
      const write = await unitWrite(stockMaterial, pack, { whole_number_only: true });

      const [changed, res] = await issueAfter('stock_materials', stockMaterial, () => materials.replaceUnits(stockMaterial, write), issueAt(id, version, [[items[0], stockMaterial, '2.5', pack]]));

      expect(changed.statusCode).toBe(200);
      expect(res.json()).toEqual(notIssuable([fractionOfUnit]));
    });

    it('U5: waits for a Units write changing the Conversion Factor of the Request Unit and then counts a line in ห่อ by it', async () => {
      const stockMaterial = await stocked(null, '5000', inPacks());
      const { id, version, items } = await allowedRequest(stockMaterial, [['2', '2']]);
      const write = await unitWrite(stockMaterial, ream, { conversion_factor: '400' });

      const [changed, res] = await issueAfter('stock_materials', stockMaterial, () => materials.replaceUnits(stockMaterial, write), issueAt(id, version, [[items[0], stockMaterial, '3', pack]]));

      expect(changed.statusCode).toBe(200);
      expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
      expect(await storedLine(res)).toEqual([{ quantity: '3', unit_id: pack, conversion_factor: '100', base_quantity: '300', request_unit_quantity: '0.75', request_unit_conversion_factor: '400' }]);
    });

    it('U6: waits for a Units write making the line no longer come out in the Request Unit and then refuses it', async () => {
      const stockMaterial = await stocked(null, '5000', inPacks());
      const { id, version, items } = await allowedRequest(stockMaterial, [['2', '2']]);
      const write = await unitWrite(stockMaterial, ream, { conversion_factor: '300' });

      const [changed, res] = await issueAfter('stock_materials', stockMaterial, () => materials.replaceUnits(stockMaterial, write), issueAt(id, version, [[items[0], stockMaterial, '1', pack]]));

      expect(changed.statusCode).toBe(200);
      expect(res.json()).toEqual(notIssuable([exactness()]));
    });
  });

  describe('Stock Movements and Current Stock (I21–I27)', () => {
    it('I21: waits for a Material Receipt adding the first Stock Movement and then issues from it', async () => {
      const stockMaterial = await stocked(null, null);
      const { id, version, items } = await allowedRequest(stockMaterial, [['2', '2']]);
      const draft = await receipts.draft(receipts.complete([receipts.line(stockMaterial, ream, '5')]));

      const [confirmed, res] = await issueAfter('stock_materials', stockMaterial, () => receipts.confirm(draft, 1), issueAt(id, version, [[items[0], stockMaterial, '2']]));

      expect(confirmed.statusCode).toBe(200);
      expect(res.statusCode).toBe(201);
      expect((await materials.materialOf(stockMaterial)).current_stock).toBe('3');
    });

    it('I22: waits for a Material Issue of the same Stock Material for another Material Request and then refuses the line with Current Stock and the shortfall', async () => {
      const stockMaterial = await stocked(null, '5');
      const first = await allowedRequest(stockMaterial, [['4', '4']]);
      const second = await allowedRequest(stockMaterial, [['3', '3']]);

      const [earlier, res] = await issueAfter('stock_materials', stockMaterial, issueAt(first.id, first.version, [[first.items[0], stockMaterial, '4']]), issueAt(second.id, second.version, [[second.items[0], stockMaterial, '3']]));

      expect(earlier.statusCode).toBe(201);
      expect(res.json()).toEqual(notIssuable([shortOf('1', '2')]));
    });

    it('I23: waits for a Material Receipt adding stock and then issues what it added', async () => {
      const stockMaterial = await stocked(null, '2');
      const { id, version, items } = await allowedRequest(stockMaterial, [['5', '5']]);
      const draft = await receipts.draft(receipts.complete([receipts.line(stockMaterial, ream, '3')]));

      const [confirmed, res] = await issueAfter('stock_materials', stockMaterial, () => receipts.confirm(draft, 1), issueAt(id, version, [[items[0], stockMaterial, '5']]));

      expect(confirmed.statusCode).toBe(200);
      expect(res.statusCode).toBe(201);
      expect((await materials.materialOf(stockMaterial)).current_stock).toBe('0');
    });

    it('I24: waits for a Material Receipt being voided and then refuses the line with Current Stock and the shortfall', async () => {
      const stockMaterial = await stocked(null, null);
      const receipt = await receipts.received([receipts.line(stockMaterial, ream, '10')]);
      const { id, version, items } = await allowedRequest(stockMaterial, [['8', '8']]);
      const { version: receiptVersion } = await receipts.receiptOf(receipt.id);

      const [voided, res] = await issueAfter('stock_materials', stockMaterial, () => receipts.voidReceipt(receipt.id, receiptVersion), issueAt(id, version, [[items[0], stockMaterial, '8']]));

      expect(voided.statusCode).toBe(200);
      expect(res.json()).toEqual(notIssuable([shortOf('0', '8')]));
    });

    it('I25: waits for a Receipt Correction lowering the stock and then refuses the line with Current Stock and the shortfall', async () => {
      const stockMaterial = await stocked(null, null);
      const receipt = await receipts.received([receipts.line(stockMaterial, ream, '10')]);
      const { id, version, items } = await allowedRequest(stockMaterial, [['8', '8']]);
      const correction = receipts.correctionAsRead(await receipts.receiptOf(receipt.id));
      correction.lines[0].quantity = '5';

      const [corrected, res] = await issueAfter('stock_materials', stockMaterial, () => receipts.correct(receipt.id, correction), issueAt(id, version, [[items[0], stockMaterial, '8']]));

      expect(corrected.statusCode).toBe(200);
      expect(res.json()).toEqual(notIssuable([shortOf('5', '3')]));
    });

    it('I26: waits for an Opening Balance correction lowering the stock and then refuses the line with Current Stock and the shortfall', async () => {
      const stockMaterial = await stocked(null, null);
      const openingBalance = await openingBalances.confirmed([openingBalances.line(stockMaterial, ream, '10')]);
      const { id, version, items } = await allowedRequest(stockMaterial, [['8', '8']]);
      const correction = openingBalances.correctionAsRead(await openingBalances.openingBalanceOf(openingBalance.id));
      correction.lines[0].quantity = '5';

      const [corrected, res] = await issueAfter('stock_materials', stockMaterial, () => openingBalances.correct(openingBalance.id, correction), issueAt(id, version, [[items[0], stockMaterial, '8']]));

      expect(corrected.statusCode).toBe(200);
      expect(res.json()).toEqual(notIssuable([shortOf('5', '3')]));
    });

    it('I27: waits for an Opening Balance being voided and then refuses the line with Current Stock and the shortfall', async () => {
      const stockMaterial = await stocked(null, null);
      const openingBalance = await openingBalances.confirmed([openingBalances.line(stockMaterial, ream, '10')]);
      const { id, version, items } = await allowedRequest(stockMaterial, [['8', '8']]);
      const { version: openingVersion } = await openingBalances.openingBalanceOf(openingBalance.id);

      const [voided, res] = await issueAfter('stock_materials', stockMaterial, () => openingBalances.voidOpeningBalance(openingBalance.id, openingVersion), issueAt(id, version, [[items[0], stockMaterial, '8']]));

      expect(voided.statusCode).toBe(200);
      expect(res.json()).toEqual(notIssuable([shortOf('0', '8')]));
    });
  });

  describe('the As-of Date of the Opening Balance in effect (I28–I30)', () => {
    it('I28: waits for an Opening Balance confirmed as of the Issue Date and then refuses the line, naming the Stock Material', async () => {
      const stockMaterial = await stocked(null, null);
      const name = (await materials.materialOf(stockMaterial)).name;
      const { id, version, items } = await allowedRequest(stockMaterial, [['2', '2']]);
      const draft = await openingBalances.draft(openingBalances.complete([openingBalances.line(stockMaterial, ream, '10')], { as_of_date: requestDay() }));

      const [confirmed, res] = await issueAfter('stock_materials', stockMaterial, () => openingBalances.confirm(draft, 1), issueAt(id, version, [[items[0], stockMaterial, '2']], requestDay()));

      expect(confirmed.statusCode).toBe(200);
      expect(res.json()).toEqual(notIssuable([openedThatDay({ id: stockMaterial, name }, draft, confirmed.json().opening_balance_number)]));
    });

    it('I29: waits for an Opening Balance correction moving the As-of Date onto the Issue Date and then refuses the line, naming the Stock Material', async () => {
      const stockMaterial = await stocked(null, null);
      const name = (await materials.materialOf(stockMaterial)).name;
      const openingBalance = await openingBalances.confirmed([openingBalances.line(stockMaterial, ream, '10')]);
      const { id, version, items } = await allowedRequest(stockMaterial, [['2', '2']]);
      const correction = { ...openingBalances.correctionAsRead(await openingBalances.openingBalanceOf(openingBalance.id)), as_of_date: requestDay() };

      const [corrected, res] = await issueAfter('stock_materials', stockMaterial, () => openingBalances.correct(openingBalance.id, correction), issueAt(id, version, [[items[0], stockMaterial, '2']], requestDay()));

      expect(corrected.statusCode).toBe(200);
      expect(res.json()).toEqual(notIssuable([openedThatDay({ id: stockMaterial, name }, openingBalance.id, openingBalance.number)]));
    });

    // F013-T9 (#342 R8): with the Opening Balance voided, that day ends below nothing until the Material Receipt of the
    // next: the Material Issue carries the Negative Running Balance acknowledgement.
    it('I30: waits for the Opening Balance in effect being voided and then issues on its As-of Date from a later Material Receipt', async () => {
      const stockMaterial = await stocked(null, null);
      const openingBalance = await openingBalances.confirmed([openingBalances.line(stockMaterial, ream, '10')], { as_of_date: requestDay() });
      await receipts.received([receipts.line(stockMaterial, ream, '5')], { received_date: dayAfter(requestDay()) });
      const { id, version, items } = await allowedRequest(stockMaterial, [['2', '2']]);
      const { version: openingVersion } = await openingBalances.openingBalanceOf(openingBalance.id);

      const [voided, res] = await issueAfter('stock_materials', stockMaterial, () => openingBalances.voidOpeningBalance(openingBalance.id, openingVersion), () =>
        issue(id, [[items[0], stockMaterial, '2']], { version, issueDate: requestDay(), extra: { acknowledge_negative_running_balance: true } })
      );

      expect(voided.statusCode).toBe(200);
      expect(res.statusCode).toBe(201);
      expect((await materials.materialOf(stockMaterial)).current_stock).toBe('3');
    });
  });

  // F012-T4 (#308, start decision 7435646449, lock plan L1–L11): a Decision Revision of a Requested Item with something
  // issued, against a Material Issue and against the writes that read what such a revise changes.
  describe('Decision Revision after a Material Issue (L1–L11)', () => {
    const notDecidable = (problems: Record<string, unknown>[]) => ({
      statusCode: 409,
      code: 'NOT_DECIDABLE',
      error: 'NOT_DECIDABLE',
      message: `The Decision cannot be saved: ${problems.map(({ message }) => message).join('; ')}`,
      problems,
    });
    const NOT_CANCELLABLE_REQUEST = 'The Material Request has no Requested Item that can be Cancelled';
    const NOT_PENDING = 'The Requested Item is not Pending';

    // A Material Request of one Requested Item asking for 5 รีม, ให้จ่าย `allowed` from `stockMaterial` and `issuedQuantity`
    // of it issued: its id, version and Requested Item.
    const issuedRequest = async (stockMaterial: string, allowed: string, issuedQuantity: string) => {
      const { id, version, items } = await allowedRequest(stockMaterial, [['5', allowed]]);
      await issued(id, [[items[0], stockMaterial, issuedQuantity]], { version });
      return { id, version: version + 1, itemId: items[0] };
    };

    describe('a revise queued behind a Material Issue (L1–L3)', () => {
      it('L1: waits for a Material Issue of another Requested Item and then is refused as stale', async () => {
        const stockMaterial = await stocked(null, '10');
        const { id, version, items } = await allowedRequest(stockMaterial, [['2', '2'], ['2', '2']]);

        const [first, second] = await inTurn(id, issueAt(id, version, [[items[0], stockMaterial, '1']]), () => reviseAllow(id, items[1], [[stockMaterial, '1']], { version }));

        expect(first.statusCode).toBe(201);
        expect(second.json()).toEqual(stale({ version: version + 1, state: 'PARTLY_ISSUED', requested_item_state: 'ALLOWED' }, version));
      });

      it('L2: waits for a Material Issue of the same Requested Item and then refuses an Allowed Quantity below the Issued Quantity it left', async () => {
        const stockMaterial = await stocked(null, '10');
        const { id, version, itemId } = await issuedRequest(stockMaterial, '5', '1');

        const [first, second] = await inTurn(id, issueAt(id, version, [[itemId, stockMaterial, '2']]), () => reviseAllow(id, itemId, [[stockMaterial, '2']], { version: version + 1 }));

        expect(first.statusCode).toBe(201);
        expect(second.json()).toEqual(
          notDecidable([
            {
              field: 'planned_allocations',
              message: 'planned_allocations add up to 2, below the Issued Quantity 3',
              code: 'BELOW_ISSUED_QUANTITY',
              allowed_quantity: '2',
              issued_quantity: '3',
              ...inRequestUnit(),
            },
          ])
        );
      });

      it('L3: a revise of a Cancelled Requested Item waits for a Material Issue of another and then is refused as not revisable, naming the Material Request จ่ายบางส่วน', async () => {
        const stockMaterial = await stocked(null, '10');
        const { id, version, items } = await allowedRequest(stockMaterial, [['2', '2'], ['2', '2']]);
        expect((await cancelItem(id, items[1], { version })).statusCode).toBe(200);

        const [first, second] = await inTurn(id, issueAt(id, version + 1, [[items[0], stockMaterial, '1']]), () =>
          reviseAllow(id, items[1], [[stockMaterial, '1']], { version: version + 2 })
        );

        expect(first.statusCode).toBe(201);
        expect(second.json()).toEqual(
          refused('NOT_REVISABLE', 'The Requested Item is neither allowed nor denied', { version: version + 2, state: 'PARTLY_ISSUED', requested_item_state: 'CANCELLED' })
        );
      });
    });

    describe('a write queued behind a revise raising a Requested Item that is จ่ายเสร็จแล้ว (L4, L9–L11)', () => {
      // จ่ายเสร็จแล้ว at 3 of 5 รีม, raised to 5: จ่ายบางส่วน once the revise commits.
      const raised = async () => {
        const stockMaterial = await stocked(null, '10');
        const { id, version, itemId } = await issuedRequest(stockMaterial, '3', '3');
        return { stockMaterial, id, version, itemId, raise: () => reviseAllow(id, itemId, [[stockMaterial, '5']], { version }) };
      };

      it('L4: a Material Issue waits for it and then issues, its line keeping Decision 2', async () => {
        const { stockMaterial, id, version, itemId, raise } = await raised();

        const [first, second] = await inTurn(id, raise, issueAt(id, version + 1, [[itemId, stockMaterial, '2']]));

        expect(first.statusCode).toBe(200);
        expect(second.statusCode, JSON.stringify(second.json())).toBe(201);
        const decision = await api.pool.query('SELECT d.number FROM material_issue_lines l JOIN requested_item_decisions d ON d.id = l.decision_id WHERE l.material_issue_id = $1', [
          second.json().material_issue_id,
        ]);
        expect(decision.rows).toEqual([{ number: 2 }]);
      });

      // F012-T5 (#309 P2, P6): a Requested Item that is จ่ายบางส่วน is Cancellable, so L9 and L10 cancel the remainder the
      // revise left; read ahead of the lock, the Requested Item is still จ่ายเสร็จแล้ว and the Cancel is refused.
      it('L9 (P2): a Requested Item Cancel waits for it and then cancels the remainder it left', async () => {
        const { id, version, itemId, raise } = await raised();

        const [first, second] = await inTurn(id, raise, () => cancelItem(id, itemId, { version: version + 1 }));

        expect(first.statusCode).toBe(200);
        expect(second.json()).toEqual({ material_request_id: id, version: version + 2 });
        expect((await requestOf(id)).requested_items[0]).toMatchObject({ state: 'ISSUE_COMPLETE', is_remainder_cancelled: true, issued_quantity: '3', remaining_to_issue: '0' });
      });

      it('L10 (P6): a Material Request Cancel waits for it and then cancels the remainder it left, naming it', async () => {
        const { id, version, itemId, raise } = await raised();

        const [first, second] = await inTurn(id, raise, () => cancelRequest(id, { version: version + 1 }));

        expect(first.statusCode).toBe(200);
        expect(second.json()).toEqual({ material_request_id: id, version: version + 2 });
        const page = await requestOf(id);
        expect(page.requested_items[0]).toMatchObject({ state: 'ISSUE_COMPLETE', is_remainder_cancelled: true });
        expect(page.history.at(-1)).toMatchObject({ kind: 'MATERIAL_REQUEST_CANCELLED', requested_item_ids: [itemId] });
      });

      it('L11: a decide waits for it and then is refused as not Pending, naming จ่ายบางส่วน', async () => {
        const { id, version, itemId, raise } = await raised();

        const [first, second] = await inTurn(id, raise, () => decide(id, itemId, { version: version + 1 }));

        expect(first.statusCode).toBe(200);
        expect(second.json()).toEqual(refused('NOT_PENDING', NOT_PENDING, { version: version + 1, state: 'PARTLY_ISSUED', requested_item_state: 'PARTLY_ISSUED' }));
      });
    });

    describe('a write queued behind a revise lowering a Requested Item that is จ่ายบางส่วน to its Issued Quantity (L5–L8)', () => {
      // จ่ายบางส่วน at 2 of 5 รีม, lowered to 2: จ่ายเสร็จแล้ว once the revise commits.
      const lowered = async () => {
        const stockMaterial = await stocked(null, '10');
        const { id, version, itemId } = await issuedRequest(stockMaterial, '5', '2');
        return { stockMaterial, id, version, itemId, lower: () => reviseAllow(id, itemId, [[stockMaterial, '2']], { version }) };
      };

      it('L5: a Material Issue waits for it and then refuses the Requested Item as จ่ายเสร็จแล้ว', async () => {
        const { stockMaterial, id, version, itemId, lower } = await lowered();

        const [first, second] = await inTurn(id, lower, issueAt(id, version + 1, [[itemId, stockMaterial, '1']]));

        expect(first.statusCode).toBe(200);
        expect(second.json()).toEqual(notIssuable([noRemaining('ISSUE_COMPLETE')]));
      });

      it('L6: a Requested Item Cancel waits for it and then is refused as not cancellable, naming จ่ายเสร็จแล้ว', async () => {
        const { id, version, itemId, lower } = await lowered();

        const [first, second] = await inTurn(id, lower, () => cancelItem(id, itemId, { version: version + 1 }));

        expect(first.statusCode).toBe(200);
        expect(second.json()).toEqual(
          refused('NOT_CANCELLABLE', 'The Requested Item is ISSUE_COMPLETE and cannot be Cancelled', { version: version + 1, state: 'ISSUE_COMPLETE', requested_item_state: 'ISSUE_COMPLETE' })
        );
      });

      it('L7: a Material Request Cancel waits for it and then is refused as not cancellable, naming the Material Request จ่ายเสร็จแล้ว', async () => {
        const { id, version, lower } = await lowered();

        const [first, second] = await inTurn(id, lower, () => cancelRequest(id, { version: version + 1 }));

        expect(first.statusCode).toBe(200);
        expect(second.json()).toEqual(refused('NOT_CANCELLABLE', NOT_CANCELLABLE_REQUEST, { version: version + 1, state: 'ISSUE_COMPLETE' }));
      });

      it('L8: a decide waits for it and then is refused as not Pending, naming จ่ายเสร็จแล้ว', async () => {
        const { id, version, itemId, lower } = await lowered();

        const [first, second] = await inTurn(id, lower, () => decide(id, itemId, { version: version + 1 }));

        expect(first.statusCode).toBe(200);
        expect(second.json()).toEqual(refused('NOT_PENDING', NOT_PENDING, { version: version + 1, state: 'ISSUE_COMPLETE', requested_item_state: 'ISSUE_COMPLETE' }));
      });
    });

    // F012-T5 (#309, start decision 7456753384, lock plan P1–P12; P2 and P6 are L9 and L10 above): a Cancel of a remainder
    // against the writes that change whether a Requested Item is Cancellable, and the writes that read whether its
    // remainder was Cancelled. Each queued write expects the version the held one leaves, so only the rule under test
    // decides, and each refusal names the state the held write left.
    describe('Cancel of a remainder (P1, P3–P5, P7–P12)', () => {
      const ITEM_NOT_CANCELLABLE = 'The Requested Item is ISSUE_COMPLETE and cannot be Cancelled';
      const complete = { state: 'ISSUE_COMPLETE', requested_item_state: 'ISSUE_COMPLETE' };
      // จ่ายบางส่วน at 2 of 5 รีม: the remainder is 3.
      const partly = async () => {
        const stockMaterial = await stocked(null, '10');
        const { id, version, itemId } = await issuedRequest(stockMaterial, '5', '2');
        return {
          stockMaterial,
          id,
          version,
          itemId,
          cancelRemainder: () => cancelItem(id, itemId, { version }),
          cancelWhole: () => cancelRequest(id, { version }),
          issueRest: issueAt(id, version, [[itemId, stockMaterial, '3']]),
        };
      };

      it('P1: a Requested Item Cancel waits for a Material Issue of its whole remainder and then is refused, naming จ่ายเสร็จแล้ว', async () => {
        const { id, version, itemId, issueRest } = await partly();

        const [first, second] = await inTurn(id, issueRest, () => cancelItem(id, itemId, { version: version + 1 }));

        expect(first.statusCode).toBe(201);
        expect(second.json()).toEqual(refused('NOT_CANCELLABLE', ITEM_NOT_CANCELLABLE, { version: version + 1, ...complete }));
      });

      it('P3: a Requested Item Cancel waits for a Cancel of the same remainder and then is refused, naming จ่ายเสร็จแล้ว', async () => {
        const { id, version, itemId, cancelRemainder } = await partly();

        const [first, second] = await inTurn(id, cancelRemainder, () => cancelItem(id, itemId, { version: version + 1 }));

        expect(first.statusCode).toBe(200);
        expect(second.json()).toEqual(refused('NOT_CANCELLABLE', ITEM_NOT_CANCELLABLE, { version: version + 1, ...complete }));
      });

      it('P4: a Requested Item Cancel waits for a Material Request Cancel of its remainder and then is refused, naming จ่ายเสร็จแล้ว', async () => {
        const { id, version, itemId, cancelWhole } = await partly();

        const [first, second] = await inTurn(id, cancelWhole, () => cancelItem(id, itemId, { version: version + 1 }));

        expect(first.statusCode).toBe(200);
        expect(second.json()).toEqual(refused('NOT_CANCELLABLE', ITEM_NOT_CANCELLABLE, { version: version + 1, ...complete }));
      });

      it('P5: a Material Request Cancel waits for a Material Issue of its one remainder and then is refused, naming the Material Request จ่ายเสร็จแล้ว', async () => {
        const { id, version, issueRest } = await partly();

        const [first, second] = await inTurn(id, issueRest, () => cancelRequest(id, { version: version + 1 }));

        expect(first.statusCode).toBe(201);
        expect(second.json()).toEqual(refused('NOT_CANCELLABLE', NOT_CANCELLABLE_REQUEST, { version: version + 1, state: 'ISSUE_COMPLETE' }));
      });

      it('P7: a Material Request Cancel waits for a Cancel of its one remainder and then is refused, naming the Material Request จ่ายเสร็จแล้ว', async () => {
        const { id, version, cancelRemainder } = await partly();

        const [first, second] = await inTurn(id, cancelRemainder, () => cancelRequest(id, { version: version + 1 }));

        expect(first.statusCode).toBe(200);
        expect(second.json()).toEqual(refused('NOT_CANCELLABLE', NOT_CANCELLABLE_REQUEST, { version: version + 1, state: 'ISSUE_COMPLETE' }));
      });

      it('P8: a Material Request Cancel waits for another Material Request Cancel of the remainder and then is refused, naming the Material Request จ่ายเสร็จแล้ว', async () => {
        const { id, version, cancelWhole } = await partly();

        const [first, second] = await inTurn(id, cancelWhole, () => cancelRequest(id, { version: version + 1 }));

        expect(first.statusCode).toBe(200);
        expect(second.json()).toEqual(refused('NOT_CANCELLABLE', NOT_CANCELLABLE_REQUEST, { version: version + 1, state: 'ISSUE_COMPLETE' }));
      });

      it('P9: a Material Issue waits for a Cancel of the remainder and then refuses the Requested Item as จ่ายเสร็จแล้ว', async () => {
        const { stockMaterial, id, version, itemId, cancelRemainder } = await partly();

        const [first, second] = await inTurn(id, cancelRemainder, issueAt(id, version + 1, [[itemId, stockMaterial, '1']]));

        expect(first.statusCode).toBe(200);
        expect(second.json()).toEqual(notIssuable([noRemaining('ISSUE_COMPLETE')]));
      });

      it('P10: a Material Issue waits for a Material Request Cancel of the remainder and then refuses the Requested Item as จ่ายเสร็จแล้ว', async () => {
        const { stockMaterial, id, version, itemId, cancelWhole } = await partly();

        const [first, second] = await inTurn(id, cancelWhole, issueAt(id, version + 1, [[itemId, stockMaterial, '1']]));

        expect(first.statusCode).toBe(200);
        expect(second.json()).toEqual(notIssuable([noRemaining('ISSUE_COMPLETE')]));
      });

      it('P11: a revise waits for a Cancel of the remainder and then is refused as not revisable, naming จ่ายเสร็จแล้ว', async () => {
        const { stockMaterial, id, version, itemId, cancelRemainder } = await partly();

        const [first, second] = await inTurn(id, cancelRemainder, () => reviseAllow(id, itemId, [[stockMaterial, '4']], { version: version + 1 }));

        expect(first.statusCode).toBe(200);
        expect(second.json()).toEqual(refused('NOT_REVISABLE', "The Requested Item's remainder was Cancelled", { version: version + 1, ...complete }));
      });

      it('P12: a revise waits for a Material Request Cancel of the remainder and then is refused as not revisable, naming จ่ายเสร็จแล้ว', async () => {
        const { stockMaterial, id, version, itemId, cancelWhole } = await partly();

        const [first, second] = await inTurn(id, cancelWhole, () => reviseAllow(id, itemId, [[stockMaterial, '4']], { version: version + 1 }));

        expect(first.statusCode).toBe(200);
        expect(second.json()).toEqual(refused('NOT_REVISABLE', "The Requested Item's remainder was Cancelled", { version: version + 1, ...complete }));
      });
    });
  });
});
