import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { RefusalReason } from '../../src/services/refusal-reason.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { materialHelpers } from './support/material-helpers.ts';

// #366 T1 (#382): what a refused write of a catalog list or of a Stock Material answers beside its English message, as
// the web app's Thai text needs it: `problems`, with the one field refused, its code and its figures. That each rule
// refuses, and writes nothing, is tested where the rule is (F008, F010-T1).
describe('Catalog list and Stock Material refusals (Seam A - #382)', () => {
  let api: ApiHarness;
  let officer: Actor;

  const { unitNamed, createMaterial, created, replaceUnits, changeDetails, correct, inactivate } = materialHelpers(() => ({ api, officer, reader: officer }));

  const post = (url: string, payload: Record<string, unknown>) => api.post(officer, url, payload, { 'x-retry-token': crypto.randomUUID() });

  type Answer = Awaited<ReturnType<typeof post>>;

  // The whole 400 answer: `message`, and `field` refused for `reason`, or no `problems` when no form causes it.
  const expectRefused = (res: Answer, message: string, problem?: { field: string } & RefusalReason) => {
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

  beforeAll(async () => {
    api = await startApiHarness();
    officer = await api.actor('officer_catalog_refusal', 'SUPPLY_OFFICER');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  describe.each(['/units', '/brands', '/material-categories', '/source-parties', '/source-types'])('the list %s', (path) => {
    const controlCharacters = ['name must not contain control characters', { field: 'name', code: 'CONTROL_CHARACTERS' }] as const;
    const tooLong = ['name must be at most 200 characters', { field: 'name', code: 'TOO_LONG', max_length: 200 }] as const;

    it('names the field and the reason of a name refused on add', async () => {
      expectRefused(await post(path, { name: 'ตรา\u0007นก' }), ...controlCharacters);
      expectRefused(await post(path, { name: 'ก'.repeat(201) }), ...tooLong);
      expectRefused(await post(path, { name: ' ' }), 'name must not be blank');
    });

    it('names the field and the reason of a name refused on rename', async () => {
      const name = unique('รายการ');
      const added = await post(path, { name });
      expect(added.statusCode).toBe(201);
      const rename = (to: string) => post(`${path}/${added.json().id}/rename`, { expected_version: 1, name: to });

      expectRefused(await rename('ตรา\u0007นก'), ...controlCharacters);
      expectRefused(await rename('ก'.repeat(201)), ...tooLong);
      expectRefused(await rename(name), 'This rename changes nothing');
    });
  });

  it('names the field and the reason of a Source Party’s note refused on add and on its change', async () => {
    const added = await post('/source-parties', { name: unique('ร้าน'), note: 'เดิม' });
    expect(added.statusCode).toBe(201);
    const writes = [
      (note: string) => post('/source-parties', { name: unique('ร้าน'), note }),
      (note: string) => post(`/source-parties/${added.json().id}/note`, { expected_version: 1, note }),
    ];
    for (const write of writes) {
      expectRefused(await write('โทร\u0007'), 'note must not contain control characters', { field: 'note', code: 'CONTROL_CHARACTERS' });
      expectRefused(await write('ก'.repeat(2001)), 'note must be at most 2000 characters', { field: 'note', code: 'TOO_LONG', max_length: 2000 });
    }
    expectRefused(await writes[1]('เดิม'), 'This note change changes nothing');
  });

  describe('Stock Material', () => {
    let ream: string;
    let box: string;

    // A valid creation: counted in รีม, unless `overrides` says otherwise.
    const paper = (overrides: Record<string, unknown> = {}) => ({ name: unique('กระดาษ'), base_unit: { unit_id: ream }, ...overrides });

    // Each text field of a write, and how long it may be.
    const TEXTS = {
      name: 200,
      model: 200,
      specification: 500,
      note: 2000,
      reason: 2000,
    };

    // `write` refused for `field` when its text holds a control character, or is one character too long.
    const expectTextRefused = async (write: (text: string) => Promise<Answer>, field: keyof typeof TEXTS) => {
      const maxLength = TEXTS[field];
      expectRefused(await write('สี\u0007ขาว'), `${field} must not contain control characters`, { field, code: 'CONTROL_CHARACTERS' });
      expectRefused(await write('ก'.repeat(maxLength + 1)), `${field} must be at most ${maxLength} characters`, { field, code: 'TOO_LONG', max_length: maxLength });
    };

    // What an amount of the Base Unit is refused for, while the Base Unit is whole-number-only.
    const AMOUNTS = [
      ['0', 'must be greater than 0', 'NOT_GREATER_THAN_ZERO'],
      ['สิบ', 'must be a decimal number such as "5" or "2.5"', 'NOT_A_DECIMAL'],
      ['1.23456', 'must have at most four decimal places', 'TOO_MANY_DECIMAL_PLACES'],
      ['100000000000000', 'is too large', 'OUT_OF_RANGE'],
      ['2.5', 'must be a whole number while the Base Unit is whole-number-only', 'FRACTION_WITH_WHOLE_NUMBER_BASE_UNIT'],
    ] as const;

    beforeAll(async () => {
      ream = await unitNamed('รีม');
      box = await unitNamed('กล่อง');
    });

    it('names the field and the reason of a text refused on create', async () => {
      for (const field of ['name', 'model', 'specification', 'note'] as const) {
        await expectTextRefused((text) => createMaterial(paper({ [field]: text })), field);
      }
      expectRefused(await createMaterial(paper({ name: ' ' })), 'name must not be blank');
    });

    it('names the field and the reason of a Minimum Stock refused on create and on other details', async () => {
      const id = await created(paper());
      for (const [amount, reason, code] of AMOUNTS) {
        const refusal = [`minimum_stock ${reason}`, { field: 'minimum_stock', code }] as const;
        expectRefused(await createMaterial(paper({ minimum_stock: amount })), ...refusal);
        expectRefused(await changeDetails(id, { expected_version: 1, material_category_id: null, note: null, minimum_stock: amount }), ...refusal);
      }
    });

    it('names the Alternate Unit and the reason of a Conversion Factor refused on create', async () => {
      const bag = await unitNamed('ถุง');
      for (const [factor, reason, code] of AMOUNTS) {
        const field = 'alternate_units[1].conversion_factor';
        const alternates = [{ unit_id: box, conversion_factor: '5' }, { unit_id: bag, conversion_factor: factor }];
        expectRefused(await createMaterial(paper({ alternate_units: alternates })), `${field} ${reason}`, { field, code });
      }
    });

    it('names the most Alternate Units a create may carry when it carries more', async () => {
      // 101 Units of their own, so that nothing but their number refuses the request.
      const res = await api.pool.query(
        `INSERT INTO units (name, created_by, updated_by) SELECT 'ห่อที่ ' || g || ' ' || $2, $1, $1 FROM generate_series(1, 101) g RETURNING id`,
        [officer.id, crypto.randomUUID().slice(0, 8)]
      );
      const alternates = res.rows.map(({ id }: { id: string }) => ({ unit_id: id, conversion_factor: '5' }));

      expectRefused(await createMaterial(paper({ alternate_units: alternates })), 'Invalid request payload: alternate_units: Too big: expected array to have <=100 items', {
        field: 'alternate_units',
        code: 'TOO_MANY_LINES',
        max_lines: 100,
      });
      // Another fault of the request's shape has no problem to name.
      expectRefused(
        await createMaterial(paper({ alternate_units: alternates.slice(0, 100), code: 'M-1' })),
        'Invalid request payload: : Unrecognized key: "code"'
      );
    });

    it('names no problem for a Unit twice in the set or an id that is not one, which no form sends', async () => {
      const twice = { unit_id: box, conversion_factor: '5' };
      expectRefused(await createMaterial(paper({ alternate_units: [twice, twice] })), 'alternate_units[1].unit_id names a Unit already in the set');
      expectRefused(await createMaterial(paper({ alternate_units: [{ unit_id: ream, conversion_factor: '5' }] })), 'alternate_units[0].unit_id is the Base Unit, which cannot also be an Alternate Unit');
      expectRefused(await createMaterial(paper({ brand_id: 'ตราม้า' })), 'brand_id must be a valid UUID');
      expectRefused(await createMaterial(paper({ base_unit: { unit_id: 'รีม' } })), 'base_unit.unit_id must be a valid UUID');
    });

    it('names the Alternate Unit and the reason of an amount or an Inactive Unit refused on a Units write too', async () => {
      const id = await created(paper());
      const bagName = unique('ถุง');
      const bag = await unitNamed(bagName);
      const units = (unitId: string, factor: string) =>
        replaceUnits(id, {
          expected_version: 1,
          base_unit: { unit_id: ream, whole_number_only: true },
          alternate_units: [{ unit_id: unitId, conversion_factor: factor, whole_number_only: true, is_active: true }],
        });
      expectRefused(await units(box, '0'), 'alternate_units[0].conversion_factor must be greater than 0', { field: 'alternate_units[0].conversion_factor', code: 'NOT_GREATER_THAN_ZERO' });

      expect((await post(`/units/${bag}/inactivate`, { expected_version: 1 })).statusCode).toBe(200);
      expectRefused(await units(bag, '5'), 'alternate_units[0].unit_id must name an active Unit of the list', {
        field: 'alternate_units[0].unit_id',
        code: 'INACTIVE_LIST_ENTRY',
        list_entry: { id: bag, name: bagName },
      });
    });

    it('names the field and the reason of a text refused on other details, a Material Correction and หยุดใช้', async () => {
      const id = await created(paper());
      await expectTextRefused((note) => changeDetails(id, { expected_version: 1, material_category_id: null, note, minimum_stock: null }), 'note');
      await expectTextRefused((note) => inactivate(id, { expected_version: 1, note }), 'note');
      const correction = { expected_version: 1, name: unique('กระดาษ'), brand_id: null, model: null, specification: null, reason: 'พิมพ์ผิด' };
      for (const field of ['name', 'model', 'specification', 'reason'] as const) {
        await expectTextRefused((text) => correct(id, { ...correction, [field]: text }), field);
      }
      expectRefused(await correct(id, { ...correction, reason: ' ' }), 'reason must not be blank');
    });

    it('names the entry of a list made Inactive that a write chooses, under its name now, and none for an id on no list', async () => {
      // An entry added to the list at `path`, renamed `name` and then made Inactive: its id.
      const inactiveEntry = async (path: string, name: string) => {
        const added = await post(path, { name: `${name} (เดิม)` });
        expect(added.statusCode).toBe(201);
        const { id } = added.json();
        expect((await post(`${path}/${id}/rename`, { expected_version: 1, name })).statusCode).toBe(200);
        expect((await post(`${path}/${id}/inactivate`, { expected_version: 2 })).statusCode).toBe(200);
        return id;
      };
      const [brandName, categoryName, unitName] = [unique('ตราม้า'), unique('กระดาษ'), unique('โหล')];
      const brand = await inactiveEntry('/brands', brandName);
      const category = await inactiveEntry('/material-categories', categoryName);
      const unit = await inactiveEntry('/units', unitName);
      const id = await created(paper());
      const details = (categoryId: string) => changeDetails(id, { expected_version: 1, material_category_id: categoryId, note: null, minimum_stock: null });
      const correction = (brandId: string) =>
        correct(id, { expected_version: 1, name: unique('กระดาษ'), brand_id: brandId, model: null, specification: null, reason: 'พิมพ์ผิด' });
      const alternates = (unitId: string) => paper({ alternate_units: [{ unit_id: box, conversion_factor: '5' }, { unit_id: unitId, conversion_factor: '12' }] });

      const brandRefusal = ['brand_id must name an active Brand of the list', { field: 'brand_id', code: 'INACTIVE_LIST_ENTRY', list_entry: { id: brand, name: brandName } }] as const;
      expectRefused(await createMaterial(paper({ brand_id: brand })), ...brandRefusal);
      expectRefused(await correction(brand), ...brandRefusal);
      const categoryRefusal = [
        'material_category_id must name an active Material Category of the list',
        { field: 'material_category_id', code: 'INACTIVE_LIST_ENTRY', list_entry: { id: category, name: categoryName } },
      ] as const;
      expectRefused(await createMaterial(paper({ material_category_id: category })), ...categoryRefusal);
      expectRefused(await details(category), ...categoryRefusal);
      for (const [payload, field] of [
        [paper({ base_unit: { unit_id: unit } }), 'base_unit.unit_id'],
        [alternates(unit), 'alternate_units[1].unit_id'],
      ] as const) {
        expectRefused(await createMaterial(payload), `${field} must name an active Unit of the list`, { field, code: 'INACTIVE_LIST_ENTRY', list_entry: { id: unit, name: unitName } });
      }

      const unknown = crypto.randomUUID();
      expectRefused(await createMaterial(paper({ brand_id: unknown })), brandRefusal[0]);
      expectRefused(await details(unknown), categoryRefusal[0]);
      expectRefused(await createMaterial(alternates(unknown)), 'alternate_units[1].unit_id must name an active Unit of the list');
    });
  });
});
