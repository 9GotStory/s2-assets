import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { materialHelpers } from './support/material-helpers.ts';
import { materialReceiptHelpers } from './support/material-receipt-helpers.ts';
import { materialRequestHelpers } from './support/material-request-helpers.ts';
import { openingBalanceHelpers } from './support/opening-balance-helpers.ts';
import { requestableMaterialHelpers } from './support/requestable-material-helpers.ts';

// F011-T3 (#273, #270): while deciding, the Supply Officer reads each Compatible Stock Material's Current Stock
// (คงเหลือ), whether it has a Stock Movement and Low Stock (ต่ำกว่าขั้นต่ำ) on the decide form, from Feature 010's one
// source; none of them takes part in the decide (MRQ-12, MRQ-14, MRQ-22, Q6, Q7, Q20, Q21, P6; start decisions SQ1–SQ4,
// comment 7335636936). The form read's permissions are tested in material-request-decision-plan.test.ts.
describe('Stock context of the decide form (Seam A - F011-T3)', () => {
  let api: ApiHarness;
  let requester: Actor;
  let officer: Actor;
  let readonly: Actor;
  // The Unit the Requestable Materials here are asked for in, and a smaller one some Stock Materials count in.
  let ream: string;
  let sheet: string;

  const materials = materialHelpers(() => ({ api, officer, reader: readonly }));
  const { item, created, requestOf, allow } = materialRequestHelpers(() => ({ api, requester, officer, reader: readonly, requestUnit: ream }));
  const { requestableIn, add } = requestableMaterialHelpers(() => ({ api, officer, reader: readonly }));
  const openingBalances = openingBalanceHelpers(() => ({ api, officer, reader: readonly }));
  const receipts = materialReceiptHelpers(() => ({ api, officer, reader: readonly }));

  const contextOf = (id: string, itemId: string) => api.get(officer, `/material-requests/${id}/requested-items/${itemId}/decision-context`);

  // A Stock Material named `name`, counted in รีม unless `overrides` says otherwise, added as a Compatible Stock Material
  // of `requestable`: its id.
  const compatible = async (requestable: string, name: string, overrides: Record<string, unknown> = {}) => {
    const stockMaterial = await materials.created({ name, base_unit: { unit_id: ream }, ...overrides });
    expect((await add(requestable, stockMaterial)).statusCode).toBe(200);
    return stockMaterial;
  };

  // A Material Request of one Requested Item asking for `quantity` of `requestable`: its id and the Requested Item's.
  const requestFor = async (requestable: string, quantity: string) => {
    const { material_request_id: id } = await created([item(requestable, quantity)]);
    return { id, itemId: (await requestOf(id)).requested_items[0].id as string };
  };

  // What the Stock Material page shows of `stockMaterial`'s stock (Feature 010).
  const figuresOnPage = async (stockMaterial: string) => {
    const { current_stock, has_stock_movement, low_stock } = await materials.materialOf(stockMaterial);
    return { current_stock, has_stock_movement, low_stock };
  };

  beforeAll(async () => {
    api = await startApiHarness();
    requester = await api.actor('requester_stock_context', 'REQUESTER');
    officer = await api.actor('officer_stock_context', 'SUPPLY_OFFICER');
    readonly = await api.actor('readonly_stock_context', 'READ_ONLY');
    ream = await materials.unitNamed('รีม');
    sheet = await materials.unitNamed('แผ่น');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  it('gives each Compatible Stock Material its Current Stock in the Base Unit, whether it has a Stock Movement and Low Stock, as the Stock Material page does, and no Current Stock at all with no Stock Movement (MRQ-12, MRQ-14, Q6, Q20)', async () => {
    const requestable = await requestableIn(ream, `กระดาษ A4 ${crypto.randomUUID().slice(0, 6)}`);
    // An Opening Balance of 2 รีม, counted in แผ่น at 500 to the รีม.
    const opened = await compatible(requestable, 'ก กระดาษถ่ายเอกสาร', {
      base_unit: { unit_id: sheet },
      alternate_units: [{ unit_id: ream, conversion_factor: '500' }],
    });
    await openingBalances.confirmed([openingBalances.line(opened, ream, '2')]);
    // Two Material Receipts, of 3 and 4 รีม.
    const received = await compatible(requestable, 'ข กระดาษ A4 (คลัง)');
    await receipts.received([receipts.line(received, ream, '3')]);
    await receipts.received([receipts.line(received, ream, '4')]);
    // 4 รีม, below its Minimum Stock of 10.
    const low = await compatible(requestable, 'ค กระดาษ A4 (สำรอง)', { minimum_stock: '10' });
    await openingBalances.confirmed([openingBalances.line(low, ream, '4')]);
    // No Stock Movement, though a Minimum Stock is set.
    const none = await compatible(requestable, 'ง กระดาษ A4 (ใหม่)', { minimum_stock: '5' });
    const { id, itemId } = await requestFor(requestable, '3');

    const res = await contextOf(id, itemId);

    expect(res.statusCode).toBe(200);
    const figures = res.json().compatible_stock_materials.map(({ stock_material_id, current_stock, has_stock_movement, low_stock }: any) => ({
      stock_material_id,
      current_stock,
      has_stock_movement,
      low_stock,
    }));
    expect(figures).toEqual([
      { stock_material_id: opened, current_stock: '1000', has_stock_movement: true, low_stock: false },
      { stock_material_id: received, current_stock: '7', has_stock_movement: true, low_stock: false },
      { stock_material_id: low, current_stock: '4', has_stock_movement: true, low_stock: true },
      { stock_material_id: none, current_stock: null, has_stock_movement: false, low_stock: false },
    ]);
    for (const { stock_material_id, ...onForm } of figures) {
      expect(onForm).toEqual(await figuresOnPage(stock_material_id));
    }
  });

  it('saves a Decision above the Current Stock at the version the form read after a Material Receipt changed that Current Stock, and the form then reads the new Current Stock (Q7, Q21)', async () => {
    const requestable = await requestableIn(ream);
    const stockMaterial = await compatible(requestable, `กระดาษ A4 ${crypto.randomUUID().slice(0, 6)}`);
    await openingBalances.confirmed([openingBalances.line(stockMaterial, ream, '2')]);
    const { id, itemId } = await requestFor(requestable, '5');
    const read = (await contextOf(id, itemId)).json();
    expect(read).toMatchObject({ version: 1, compatible_stock_materials: [{ stock_material_id: stockMaterial, current_stock: '2' }] });

    await receipts.received([receipts.line(stockMaterial, ream, '1')]);
    const saved = await allow(id, itemId, [[stockMaterial, '5']], { version: read.version });

    expect(saved.statusCode).toBe(200);
    expect(saved.json().requested_items[0]).toMatchObject({ state: 'ALLOWED', decision: { allowed_quantity: '5', is_partial: false } });
    expect((await contextOf(id, itemId)).json()).toMatchObject({ version: 2, compatible_stock_materials: [{ stock_material_id: stockMaterial, current_stock: '3' }] });
  });
});
