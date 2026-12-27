import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { ValidationProblem } from '../../src/services/refusal-reason.ts';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';

// #366 T1 and T2 (#382, #383): what a refused write of a catalog list or of a Stock Material answers beside its English message, as
// the web app's Thai text needs it: `problems`, with the one field refused, its code and its figures. That each rule
// refuses, and writes nothing, is tested where the rule is (F008, F009-T3, F010-T1).
describe('Catalog list and Stock Material refusals (Seam A - #382, #383)', () => {
  let api: ApiHarness;
  let officer: Actor;

  const { unitNamed, createMaterial, created, replaceUnits, changeDetails, correct, inactivate } = materialHelpers(() => ({ api, officer, reader: officer }));
  const { requestableIn, add } = requestableMaterialHelpers(() => ({ api, officer, reader: officer }));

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

    // The ids of `count` Units of their own, so that nothing but their number refuses the request that names them.
    const newUnits = async (count: number): Promise<string[]> => {
      const res = await api.pool.query(
        `INSERT INTO units (name, created_by, updated_by) SELECT 'ห่อที่ ' || g || ' ' || $2, $1, $1 FROM generate_series(1, $3::int) g RETURNING id`,
        [officer.id, crypto.randomUUID().slice(0, 8), count]
      );
      return res.rows.map(({ id }: { id: string }) => id);
    };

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
      const alternates = (await newUnits(101)).map((unitId) => ({ unit_id: unitId, conversion_factor: '5' }));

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

    // #366 T2 (#383, start decision 8108657502).
    describe('the Units write', () => {
      // An Alternate Unit as a Units write states it: active, whole-number-only and of 5, unless `overrides` says otherwise.
      const alternate = (unitId: string, overrides: Record<string, unknown> = {}) => ({ unit_id: unitId, conversion_factor: '5', whole_number_only: true, is_active: true, ...overrides });

      // A Units write at version 1 whose Base Unit `baseUnitId` is whole-number-only, unless `overrides` says otherwise.
      const units = (id: string, baseUnitId: string, alternates: Record<string, unknown>[], overrides: Record<string, unknown> = {}) =>
        replaceUnits(id, { expected_version: 1, base_unit: { unit_id: baseUnitId, whole_number_only: true }, alternate_units: alternates, ...overrides });

      it('names the Alternate Unit and the reason of a Conversion Factor refused, an Inactive one’s included', async () => {
        const id = await created(paper({ alternate_units: [{ unit_id: box, conversion_factor: '5' }] }));
        const bag = await unitNamed('ถุงเล็ก');
        for (const [factor, reason, code] of AMOUNTS) {
          const added = 'alternate_units[1].conversion_factor';
          expectRefused(await units(id, ream, [alternate(box), alternate(bag, { conversion_factor: factor })]), `${added} ${reason}`, { field: added, code });
          const inactive = 'alternate_units[0].conversion_factor';
          expectRefused(await units(id, ream, [alternate(box, { conversion_factor: factor, is_active: false })]), `${inactive} ${reason}`, { field: inactive, code });
        }
      });

      it('names the reason of a Minimum Stock refused that is stated for a new Base Unit', async () => {
        const id = await created(paper({ minimum_stock: '10' }));
        for (const [amount, reason, code] of AMOUNTS) {
          expectRefused(await units(id, box, [alternate(ream)], { minimum_stock: amount }), `minimum_stock ${reason}`, { field: 'minimum_stock', code });
        }
      });

      it('names the Minimum Stock with a fraction that keeps the Base Unit from being whole-number-only', async () => {
        const id = await created(paper({ base_unit: { unit_id: ream, whole_number_only: false }, minimum_stock: '2.50' }));
        expectRefused(await units(id, ream, []), 'base_unit.whole_number_only cannot be set while the Minimum Stock 2.5 has a fraction', {
          field: 'base_unit.whole_number_only',
          code: 'MINIMUM_STOCK_WITH_FRACTION',
          minimum_stock: '2.5',
        });
      });

      it('names the Inactive Alternate Unit whose known Conversion Factor is left blank', async () => {
        const bag = await unitNamed('ถุงใหญ่');
        const id = await created(paper({ alternate_units: [box, bag].map((unit_id) => ({ unit_id, conversion_factor: '5' })) }));
        const field = 'alternate_units[1].conversion_factor';
        expectRefused(
          await units(id, ream, [alternate(box), alternate(bag, { conversion_factor: null, is_active: false })]),
          `${field} must stay known: only a Base Unit change leaves a factor unknown`,
          { field, code: 'REQUIRED' }
        );
      });

      it('says that a Units write changes nothing', async () => {
        const id = await created(paper({ alternate_units: [{ unit_id: box, conversion_factor: '5' }] }));
        expectRefused(await units(id, ream, [alternate(box)]), 'This Units write changes nothing', { field: null, code: 'CHANGES_NOTHING' });
      });

      it('names the first Alternate Unit made Inactive that is a Request Unit, and each Requestable Material that asks for it', async () => {
        const bag = await unitNamed('ถุงกลาง');
        const id = await created(paper({ alternate_units: [box, bag].map((unit_id) => ({ unit_id, conversion_factor: '5' })) }));
        const [second, first, inBags] = [unique('ขอเบิก ข'), unique('ขอเบิก ก'), unique('ขอเบิก ค')];
        const requestables: Record<string, string> = {};
        for (const [name, unitId] of [
          [second, box],
          [first, box],
          [inBags, bag],
        ]) {
          requestables[name] = await requestableIn(unitId, name);
          expect((await add(requestables[name], id)).statusCode).toBe(200);
        }
        expectRefused(
          await units(id, ream, [alternate(box, { is_active: false }), alternate(bag, { is_active: false })]),
          `alternate_units[0].is_active must stay true: the Unit is the Request Unit of the Requestable Materials "${first}", "${second}", for which this Stock Material is a current Compatible Stock Material; end that compatibility first`,
          {
            field: 'alternate_units[0].is_active',
            code: 'REQUEST_UNIT_OF_REQUESTABLE_MATERIALS',
            requestable_materials: [first, second].map((name) => ({ id: requestables[name], name })),
          }
        );
      });

      it('names the Unit made Inactive in the Unit list that is added, made active again or chosen as the Base Unit', async () => {
        const bagName = unique('ถุง');
        const bag = await unitNamed(bagName);
        const plain = await created(paper());
        const withInactiveBag = await created(paper({ alternate_units: [{ unit_id: bag, conversion_factor: '5' }] }));
        expect((await units(withInactiveBag, ream, [alternate(bag, { is_active: false })])).statusCode).toBe(200);
        expect((await post(`/units/${bag}/inactivate`, { expected_version: 1 })).statusCode).toBe(200);

        for (const [res, field] of [
          [await units(plain, ream, [alternate(bag)]), 'alternate_units[0].unit_id'],
          [await units(withInactiveBag, ream, [alternate(bag)], { expected_version: 2 }), 'alternate_units[0].unit_id'],
          [await units(plain, bag, [alternate(ream)]), 'base_unit.unit_id'],
        ] as const) {
          expectRefused(res, `${field} must name an active Unit of the list`, { field, code: 'INACTIVE_LIST_ENTRY', list_entry: { id: bag, name: bagName } });
        }
      });

      it('names the most Alternate Units it may carry when it carries more', async () => {
        const id = await created(paper());
        const alternates = (await newUnits(101)).map((unitId) => alternate(unitId));
        expectRefused(await units(id, ream, alternates), 'Invalid request payload: alternate_units: Too big: expected array to have <=100 items', {
          field: 'alternate_units',
          code: 'TOO_MANY_LINES',
          max_lines: 100,
        });
        // Another fault of the request's shape has no problem to name.
        expectRefused(await units(id, ream, alternates.slice(0, 100), { code: 'M-1' }), 'Invalid request payload: : Unrecognized key: "code"');
      });

      it('names no problem for what no form sends', async () => {
        const id = await created(paper({ alternate_units: [{ unit_id: box, conversion_factor: '5' }], minimum_stock: '10' }));
        const bag = await unitNamed('ถุงผ้า');
        expectRefused(await units(id, ream, []), `alternate_units must keep the Unit ${box}: a Unit of a Stock Material is never removed, only made Inactive`);
        expectRefused(await units(id, ream, [alternate(box), alternate(box)]), 'alternate_units[1].unit_id names a Unit already in the set');
        expectRefused(await units(id, ream, [alternate(box), alternate(ream)]), 'alternate_units[1].unit_id is the Base Unit, which cannot also be an Alternate Unit');
        expectRefused(await units(id, ream, [alternate(box, { conversion_factor: null })]), 'alternate_units[0].conversion_factor is required for an active Alternate Unit');
        expectRefused(await units(id, ream, [alternate(box), alternate('ถุงผ้า')]), 'alternate_units[1].unit_id must be a valid UUID');
        expectRefused(await units(id, bag, [alternate(ream), alternate(box)]), 'minimum_stock must be stated again in the new Base Unit, as the Minimum Stock 10 counts the old one');
        expectRefused(await units(id, ream, [alternate(box), alternate(bag)], { minimum_stock: '20' }), 'minimum_stock changes through other details unless the Base Unit changes');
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
