import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { ValidationProblem } from '../../src/services/refusal-reason.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialRequestHelpers } from './support/material-request-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';

// #366 T3 (#384): what a refused write of a Requestable Material or of a Material Request answers beside its English
// message, as the web app's Thai text needs it: `problems`, with the one field refused, its code and its figures. That
// each rule refuses, and writes nothing, is tested where the rule is (F009).
describe('Requestable Material and Material Request refusals (Seam A - #384)', () => {
  let api: ApiHarness;
  let officer: Actor;
  let requester: Actor;
  let ream: string;

  const { unitNamed, created: stockMaterial, materialOf, replaceUnits, unitsAsRead, inactivate } = materialHelpers(() => ({ api, officer, reader: officer }));
  const { requestableIn, add, rename, changeDetails } = requestableMaterialHelpers(() => ({ api, officer, reader: officer }));
  const { offered, createRequest, item, created, requestOf, cancelItem, cancelRequest } = materialRequestHelpers(() => ({ api, requester, officer, reader: officer, requestUnit: ream }));

  const post = (url: string, payload: Record<string, unknown>) => api.post(officer, url, payload, { 'x-retry-token': crypto.randomUUID() });

  type Answer = Awaited<ReturnType<typeof post>>;

  // The whole 400 answer: `message`, and its one problem, or no `problems` when no form causes it.
  const expectRefused = (res: Answer, message: string, problem?: ValidationProblem) => {
    expect(res.statusCode, message).toBe(400);
    expect(res.json()).toEqual({
      statusCode: 400,
      code: 'VALIDATION_FAILED',
      error: 'VALIDATION_FAILED',
      message,
      ...(problem === undefined ? {} : { problems: [{ ...problem, message }] }),
    });
  };

  const unique = (name: string) => `${name} ${crypto.randomUUID().slice(0, 8)}`;

  // `write` refused for `field`, called `name` in its message, when its text holds a control character, or is one
  // character over `maxLength`.
  const expectTextRefused = async (write: (text: string) => Promise<Answer>, field: string, maxLength: number) => {
    expectRefused(await write('สี\u0007ขาว'), `${field} must not contain control characters`, { field, code: 'CONTROL_CHARACTERS' });
    expectRefused(await write('ก'.repeat(maxLength + 1)), `${field} must be at most ${maxLength} characters`, { field, code: 'TOO_LONG', max_length: maxLength });
  };

  beforeAll(async () => {
    api = await startApiHarness();
    officer = await api.actor('officer_request_refusal', 'SUPPLY_OFFICER');
    requester = await api.actor('requester_request_refusal', 'REQUESTER');
    ream = await unitNamed('รีม');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  describe('Requestable Material', () => {
    const create = (overrides: Record<string, unknown>) => post('/requestable-materials', { name: unique('กระดาษ'), request_unit_id: ream, ...overrides });

    // A Unit named `name` that is Inactive in the Unit list.
    const inactiveUnit = async (name: string): Promise<string> => {
      const id = await unitNamed(name);
      expect((await post(`/units/${id}/inactivate`, { expected_version: 1 })).statusCode).toBe(200);
      return id;
    };

    // A Stock Material named `name` whose Alternate Units are `alternates`.
    const stockMaterialWith = async (alternates: string[], name = unique('วัสดุ')): Promise<string> => {
      const id = await stockMaterial({ name });
      const res = await replaceUnits(id, {
        ...unitsAsRead(await materialOf(id)),
        alternate_units: alternates.map((unit_id) => ({ unit_id, conversion_factor: '500', whole_number_only: true, is_active: true })),
      });
      expect(res.statusCode, res.body).toBe(200);
      return id;
    };

    // Makes every Alternate Unit of the Stock Material `id` Inactive.
    const withoutAlternates = async (id: string) => {
      const write = unitsAsRead(await materialOf(id));
      const res = await replaceUnits(id, { ...write, alternate_units: write.alternate_units.map((unit) => ({ ...unit, is_active: false })) });
      expect(res.statusCode, res.body).toBe(200);
    };

    it('names the field and the reason of a text refused on create, rename and other details', async () => {
      const id = await requestableIn(ream);

      await expectTextRefused((name) => create({ name }), 'name', 200);
      await expectTextRefused((description) => create({ description }), 'description', 2000);
      await expectTextRefused((name) => rename(id, name), 'name', 200);
      await expectTextRefused((description) => changeDetails(id, { description }), 'description', 2000);
    });

    it('names a Request Unit that is Inactive in the Unit list, on create and on other details', async () => {
      const name = unique('กล่องเลิกใช้');
      const box = await inactiveUnit(name);
      const id = await requestableIn(ream);
      const message = 'request_unit_id must name an active Unit of the list';

      for (const write of [() => create({ request_unit_id: box }), () => changeDetails(id, { request_unit_id: box })]) {
        expectRefused(await write(), message, { field: 'request_unit_id', code: 'INACTIVE_LIST_ENTRY', list_entry: { id: box, name } });
      }
    });

    it('says that Requested Items use the Requestable Material whose Request Unit would change', async () => {
      const id = await offered();
      await created([item(id)]);

      expectRefused(await changeDetails(id, { request_unit_id: await unitNamed() }), 'request_unit_id cannot change while Requested Items use this Requestable Material', {
        field: 'request_unit_id',
        code: 'REQUEST_UNIT_USED_BY_REQUESTED_ITEMS',
      });
    });

    it('names the new Request Unit and each current Compatible Stock Material that does not have it active, by name', async () => {
      const boxName = unique('กล่อง');
      const box = await unitNamed(boxName);
      const names = { lacks: unique('ข ไม่มีหน่วย'), stopped: unique('ก หยุดใช้หน่วย'), has: unique('ค มีหน่วย') };
      const lacks = await stockMaterialWith([ream], names.lacks);
      const stopped = await stockMaterialWith([box, ream], names.stopped);
      const write = unitsAsRead(await materialOf(stopped));
      const res = await replaceUnits(stopped, { ...write, alternate_units: write.alternate_units.map((unit) => ({ ...unit, is_active: unit.unit_id === ream })) });
      expect(res.statusCode, res.body).toBe(200);
      const id = await requestableIn(ream);
      for (const compatible of [await stockMaterialWith([ream, box], names.has), lacks, stopped]) {
        expect((await add(id, compatible)).statusCode).toBe(200);
      }

      expectRefused(
        await changeDetails(id, { request_unit_id: box }),
        `request_unit_id names a Unit that is not an active Unit of the current Compatible Stock Materials "${names.stopped}", "${names.lacks}"; add it to their Units or end them first`,
        {
          field: 'request_unit_id',
          code: 'REQUEST_UNIT_NOT_OF_COMPATIBLE_STOCK_MATERIALS',
          request_unit: { unit_id: box, name: boxName },
          stock_materials: [
            { id: stopped, name: names.stopped },
            { id: lacks, name: names.lacks },
          ],
        }
      );
    });

    it('names an Inactive Stock Material, and the Request Unit another lost, when it is added as a Compatible Stock Material', async () => {
      const id = await requestableIn(ream);
      const name = unique('กระดาษเลิกใช้');
      const stopped = await stockMaterialWith([ream], name);
      expect((await inactivate(stopped, { expected_version: 2 })).statusCode).toBe(200);
      const lost = await stockMaterialWith([ream]);
      await withoutAlternates(lost);

      expectRefused(await add(id, stopped), 'stock_material_id names an Inactive Stock Material, which cannot become a Compatible Stock Material', {
        field: 'stock_material_id',
        code: 'INACTIVE_STOCK_MATERIAL',
        stock_material: { id: stopped, name },
      });
      expectRefused(await add(id, lost), 'stock_material_id names a Stock Material whose active Units do not include the Request Unit', {
        field: 'stock_material_id',
        code: 'REQUEST_UNIT_NOT_ACTIVE',
        request_unit: { unit_id: ream, name: 'รีม' },
      });
    });

    it('gives no problems where no form causes the refusal', async () => {
      const name = unique('วัสดุขอเบิก');
      const id = await requestableIn(ream, name);
      const compatible = await stockMaterialWith([ream]);
      expect((await add(id, compatible)).statusCode).toBe(200);
      const nowhere = crypto.randomUUID();

      expectRefused(await create({ name: ' ' }), 'name must not be blank');
      expectRefused(await create({ request_unit_id: 'รีม' }), 'request_unit_id must be a valid UUID');
      expectRefused(await rename(id, name), 'This Rename changes nothing');
      expectRefused(await create({ request_unit_id: nowhere }), 'request_unit_id must name an active Unit of the list');
      expectRefused(await changeDetails(id, { request_unit_id: nowhere }), 'request_unit_id must name an active Unit of the list');
      expectRefused(await changeDetails(id, {}), 'This Other Details change changes nothing');
      expectRefused(await add(id, nowhere), 'stock_material_id must name a Stock Material');
      expectRefused(await add(id, compatible), 'stock_material_id is already a current Compatible Stock Material');
    });
  });

  describe('Material Request', () => {
    // A Material Request of one Requested Item that no rule refuses and a second one, `quantity` of a Requestable
    // Material that counts in whole numbers unless told otherwise.
    const createSecond = async (quantity: string, { note, wholeNumberOnly = true }: { note?: string; wholeNumberOnly?: boolean } = {}) =>
      createRequest({ requested_items: [item(await offered()), item(await offered({ wholeNumberOnly }), quantity, { note })] });

    it('names the Requested Item and the reason of each Requested Quantity refused', async () => {
      const field = 'requested_items[1].requested_quantity';

      for (const [quantity, reason, code] of [
        ['สิบ', 'must be a decimal number', 'NOT_A_DECIMAL'],
        ['1.23456', 'must have at most four decimal places', 'TOO_MANY_DECIMAL_PLACES'],
        ['100000000000000', 'is too large', 'OUT_OF_RANGE'],
        ['0', 'must be greater than 0', 'NOT_GREATER_THAN_ZERO'],
      ] as const) {
        expectRefused(await createSecond(quantity, { wholeNumberOnly: false }), `${field} ${reason}`, { field, code });
      }
      expectRefused(await createSecond('1.5'), `${field} must be a whole number, as its Requestable Material counts in whole numbers`, {
        field,
        code: 'FRACTION_OF_WHOLE_NUMBER_REQUESTABLE_MATERIAL',
        request_unit: { unit_id: ream, name: 'รีม' },
      });
    });

    it('names the note refused: the Material Request’s, or the Requested Item’s it is', async () => {
      const requestable = await offered();

      await expectTextRefused((note) => createRequest({ note, requested_items: [item(requestable)] }), 'note', 2000);
      await expectTextRefused((note) => createSecond('1', { note }), 'requested_items[1].note', 500);
    });

    it('names the note refused on each Cancel', async () => {
      const { material_request_id: id } = await created([item(await offered()), item(await offered())]);
      const [{ id: itemId }] = (await requestOf(id)).requested_items;

      await expectTextRefused((note) => cancelItem(id, itemId, { note }), 'note', 500);
      await expectTextRefused((note) => cancelRequest(id, { note }), 'note', 500);
    });

    it('gives no problems where no form causes the refusal, and names a Requestable Material not offered by its position alone', async () => {
      const requestable = await offered();
      const nowhere = crypto.randomUUID();
      const notOffered = await requestableIn(ream);

      expectRefused(await createRequest({ requested_items: [] }), 'requested_items must hold at least one Requested Item');
      const fiftyOne = Array.from({ length: 51 }, () => item(crypto.randomUUID()));
      expectRefused(await createRequest({ requested_items: fiftyOne }), 'requested_items must hold at most 50 Requested Items');
      expectRefused(await createRequest({ requested_items: [item('ปากกา')] }), 'requested_items[0].requestable_material_id must be a valid UUID');
      expectRefused(await createRequest({ requested_items: [item(nowhere)] }), 'requested_items[0].requestable_material_id must name a Requestable Material');
      expectRefused(await createRequest({ requested_items: [item(requestable), item(requestable)] }), 'requested_items[1].requestable_material_id repeats the Requestable Material of requested_items[0]');
      const res = await createRequest({ requested_items: [item(requestable), item(notOffered)] });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({
        statusCode: 409,
        code: 'NOT_OFFERED',
        error: 'NOT_OFFERED',
        message: 'requested_items[1] asks for a Requestable Material that is not offered: it is Inactive or has no Compatible Stock Material',
        position: 1,
      });
    });
  });
});
