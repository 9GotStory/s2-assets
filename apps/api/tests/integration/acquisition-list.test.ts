import * as crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startApiHarness, type Actor, type ApiHarness } from './support/api-harness.ts';
import { withCapabilityAnswer } from './support/capability-helpers.ts';

// #420 (Product Owner decisions 8237468224): the Acquisition list, found by text and by having no Asset, so that a saved
// Acquisition can be opened or chosen again.
describe('The Acquisition list (Seam A - #420)', () => {
  let api: ApiHarness;
  let custodian: Actor;
  let admin: Actor;
  let readonly: Actor;

  beforeAll(async () => {
    api = await startApiHarness();
    custodian = await api.actor('custodian_acquisition_list', 'ASSET_CUSTODIAN');
    admin = await api.actor('admin_acquisition_list', 'ADMINISTRATOR');
    readonly = await api.actor('readonly_acquisition_list', 'READ_ONLY');
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  const tagged = (name: string) => `${name}-${crypto.randomUUID().slice(0, 8)}`;

  // An Acquisition recorded with `facts`: its id.
  const recorded = async (facts: Record<string, string>): Promise<string> => {
    const res = await api.post(custodian, '/acquisitions', facts, { 'x-retry-token': crypto.randomUUID() });
    expect(res.statusCode, res.body).toBe(201);
    return res.json().id;
  };

  // Registers an Asset linked to the Acquisition `acquisitionId`.
  const linkAsset = async (acquisitionId: string) => {
    const res = await api.post(custodian, '/assets', {
      name: `ครุภัณฑ์ ${crypto.randomUUID()}`,
      acquisition_id: acquisitionId,
      explicit_continuation: true,
      retry_token: crypto.randomUUID(),
    });
    expect(res.statusCode, res.body).toBe(201);
  };

  const list = async (query: Record<string, string> = {}, actor: Actor = readonly) => {
    const res = await api.get(actor, `/acquisitions?${new URLSearchParams(query)}`);
    expect(res.statusCode, res.body).toBe(200);
    return res.json();
  };
  const idsOf = async (query: Record<string, string>) => (await list(query)).items.map(({ id }: { id: string }) => id);

  describe('what a row shows', () => {
    it('gives each Acquisition its facts and how many Assets are linked to it', async () => {
      const tag = tagged('ครบ');
      const id = await recorded({ acquisition_type: 'รับบริจาค', acquisition_date: '2026-03-20', total_amount: '125000.50', currency: 'THB', source_reference: `สัญญา ${tag}`, notes: 'โต๊ะและเก้าอี้' });
      await linkAsset(id);
      await linkAsset(id);

      const { items, total_count: totalCount } = await list({ search: tag });

      expect(totalCount).toBe(1);
      expect(items).toEqual([
        {
          id,
          acquisition_type: 'รับบริจาค',
          acquisition_date: '2026-03-20',
          total_amount: '125000.50',
          currency: 'THB',
          source_reference: `สัญญา ${tag}`,
          notes: 'โต๊ะและเก้าอี้',
          recorded_at: expect.any(String),
          asset_count: 2,
        },
      ]);
      const { recorded_at: recordedAt } = (await api.get(readonly, `/acquisitions/${id}`)).json();
      expect(items[0].recorded_at).toBe(recordedAt);
    });

    it('gives none for a fact not recorded, and 0 with no Asset linked', async () => {
      const notes = tagged('มีแค่หมายเหตุ');
      const id = await recorded({ notes });

      expect((await list({ search: notes })).items).toEqual([
        { id, acquisition_type: null, acquisition_date: null, total_amount: null, currency: null, source_reference: null, notes, recorded_at: expect.any(String), asset_count: 0 },
      ]);
    });
  });

  describe('the search and the filter', () => {
    it('finds text in the type, the source reference or the notes, in any case and literally', async () => {
      const tag = tagged('Find');
      const byType = await recorded({ acquisition_type: `ซื้อ ${tag}_A%` });
      const byReference = await recorded({ source_reference: `PO ${tag}_B` });
      const byNotes = await recorded({ notes: `บรรทัดแรก\n${tag}_C` });
      const other = await recorded({ notes: tagged('อื่น') });

      expect((await idsOf({ search: tag.toUpperCase() })).sort()).toEqual([byType, byReference, byNotes].sort());
      expect(await idsOf({ search: ` ${tag}_a% ` })).toEqual([byType]);
      expect(await idsOf({ search: `${tag}_b` })).toEqual([byReference]);
      expect(await idsOf({ search: `แรก\n${tag}` })).toEqual([byNotes]);
      // "_" and "%" are themselves, not any text.
      expect(await idsOf({ search: `${tag}__` })).toEqual([]);
      expect(await idsOf({ search: `${tag}%B` })).toEqual([]);
      expect(await idsOf({ limit: '100' })).toContain(other);
    });

    it('keeps those with no Asset, alone and with a search, and counts them alone', async () => {
      const tag = tagged('ค้าง');
      const [linked, waiting] = [await recorded({ notes: `${tag} เชื่อมแล้ว` }), await recorded({ notes: `${tag} ยังไม่เชื่อม` })];
      await linkAsset(linked);

      expect(await idsOf({ search: tag })).toEqual([waiting, linked]);
      expect(await idsOf({ search: tag, without_asset: 'false' })).toEqual([waiting, linked]);
      expect(await list({ search: tag, without_asset: 'true' })).toMatchObject({ items: [{ id: waiting }], total_count: 1 });
      const all = await idsOf({ without_asset: 'true', limit: '100' });
      expect(all).toContain(waiting);
      expect(all).not.toContain(linked);

      await linkAsset(waiting);
      expect(await idsOf({ search: tag, without_asset: 'true' })).toEqual([]);
    });
  });

  describe('pages', () => {
    it('goes last recorded first, and says how many pass and whether more follow', async () => {
      const tag = tagged('หน้า');
      const [first, second, third, fourth] = [await recorded({ notes: `${tag} 1` }), await recorded({ notes: `${tag} 2` }), await recorded({ notes: `${tag} 3` }), await recorded({ notes: `${tag} 4` })];
      // The dates run the other way, and the second and the third are recorded at one moment: a tie across the page break.
      await api.pool.query(`UPDATE acquisitions SET acquisition_date = '2026-05-01' WHERE id = $1`, [first]);
      await api.pool.query('UPDATE acquisitions SET recorded_at = (SELECT recorded_at FROM acquisitions WHERE id = $1) WHERE id = $2', [second, third]);
      const [tiedFirst, tiedSecond] = [second, third].sort().reverse();

      expect(await idsOf({ search: tag })).toEqual([fourth, tiedFirst, tiedSecond, first]);

      const page = await list({ search: tag, limit: '2' });
      expect(page.items.map(({ id }: { id: string }) => id)).toEqual([fourth, tiedFirst]);
      expect(page).toMatchObject({ limit: 2, offset: 0, total_count: 4, has_more: true });

      const last = await list({ search: tag, limit: '2', offset: '2' });
      expect(last.items.map(({ id }: { id: string }) => id)).toEqual([tiedSecond, first]);
      expect(last).toMatchObject({ limit: 2, offset: 2, total_count: 4, has_more: false });

      expect(await list({ search: tag, offset: '10' })).toEqual({ items: [], limit: 25, offset: 10, total_count: 4, has_more: false });
    });

    it.each([
      ['limit=0', 'limit: must be a canonical positive integer'],
      ['limit=101', 'limit: must be between 1 and 100'],
      ['offset=-1', 'offset: must be a canonical non-negative integer'],
      ['search=', 'search: must not be blank'],
      ['search=a%00b', 'search: must not contain control characters'],
      [`search=${'ก'.repeat(501)}`, 'search: must be at most 500 characters'],
      ['without_asset=yes', 'without_asset: Invalid option: expected one of "true"|"false"'],
      ['q=x', 'query: Unrecognized key: "q"'],
    ])('refuses %s', async (query, message) => {
      const res = await api.get(readonly, `/acquisitions?${query}`);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: `Invalid query: ${message}` });
    });
  });

  describe('reading it', () => {
    const expectForbidden = (res: Awaited<ReturnType<ApiHarness['get']>>, capability: string) => {
      expect(res.statusCode, res.body).toBe(403);
      expect(res.json()).toMatchObject({ code: 'FORBIDDEN', message: `Forbidden: requires '${capability}' capability` });
      expect(res.json()).not.toHaveProperty('items');
    };

    it('is for every role that reads one Acquisition, and no one else', async () => {
      const maintainer = await api.actor('maintainer_acquisition_list', 'SYSTEM_MAINTAINER');
      const officer = await api.actor('officer_acquisition_list', 'SUPPLY_OFFICER');
      for (const reader of [custodian, admin, readonly]) {
        expect((await api.get(reader, '/acquisitions')).statusCode).toBe(200);
      }
      for (const other of [maintainer, officer]) {
        expectForbidden(await api.get(other, '/acquisitions'), 'acquisition:view');
      }
      const signedOut = await api.app.inject({ method: 'GET', url: '/acquisitions' });
      expect(signedOut.statusCode, signedOut.body).toBe(401);
      expect(signedOut.json().error).toMatchObject({ code: 'UNAUTHORIZED', message: 'Authentication required' });
    });

    it('needs acquisition:view itself', async () => {
      const notes = tagged('ไม่ควรเห็น');
      await recorded({ notes });
      expect((await api.get(custodian, '/acquisitions')).body).toContain(notes);

      const denied = await withCapabilityAnswer(api.app, 'acquisition:view', async () => false, () => api.get(custodian, '/acquisitions'));
      expectForbidden(denied, 'acquisition:view');
    });

    // One Acquisition's page tells its linked Assets, their number included, only to a holder of asset:view.
    it('says nothing of the linked Assets without asset:view', async () => {
      const notes = tagged('เชื่อม');
      await linkAsset(await recorded({ notes }));

      const [rows, filtered] = await withCapabilityAnswer(api.app, 'asset:view', async () => false, async () => [
        await api.get(custodian, `/acquisitions?${new URLSearchParams({ search: notes })}`),
        await api.get(custodian, '/acquisitions?without_asset=true'),
      ]);

      expect(rows.json()).toMatchObject({ items: [{ notes, asset_count: null }] });
      expectForbidden(filtered, 'asset:view');
    });
  });
});
