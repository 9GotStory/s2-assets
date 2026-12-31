import type pg from 'pg';
import { containsPattern } from './asset-lookups.ts';

export interface AcquisitionListFilters {
  // Text found in the type, the source reference or the notes.
  search?: string;
  // Only those no Asset is linked to.
  withoutAsset: boolean;
  // Whether the reader may know how many Assets are linked.
  showAssetCount: boolean;
  limit: number;
  offset: number;
}

export interface AcquisitionListItem {
  id: string;
  acquisition_type: string | null;
  acquisition_date: string | null;
  total_amount: string | null;
  currency: string | null;
  source_reference: string | null;
  notes: string | null;
  recorded_at: string;
  // How many Assets are linked to it; null for a reader who may not know.
  asset_count: number | null;
}

export interface AcquisitionList {
  items: AcquisitionListItem[];
  limit: number;
  offset: number;
  total_count: number;
  has_more: boolean;
}

/** #420: the Acquisitions, so that a saved one can be opened or chosen again. */
export class AcquisitionReadService {
  private readonly db: pg.Pool | any;

  constructor(options: { db: pg.Pool | any }) {
    this.db = options.db;
  }

  /** The Acquisitions, last recorded first, a page at a time, with how many pass the filters. */
  async list({ search, withoutAsset, showAssetCount, limit, offset }: AcquisitionListFilters): Promise<AcquisitionList> {
    const params: unknown[] = [limit, offset];
    const conditions: string[] = [];
    if (search !== undefined) {
      params.push(containsPattern(search));
      conditions.push(`(acquisition_type ILIKE $3 ESCAPE '\\' OR source_reference ILIKE $3 ESCAPE '\\' OR notes ILIKE $3 ESCAPE '\\')`);
    }
    if (withoutAsset) {
      conditions.push('asset_count = 0');
    }
    // The count joins the page, so a page past the end still says how many pass.
    const res = await this.db.query(
      `WITH filtered AS (
         SELECT *
         FROM (SELECT id, acquisition_type, acquisition_date::text AS acquisition_date, total_amount::text AS total_amount, currency, source_reference, notes, recorded_at,
                      (SELECT count(*)::int FROM assets WHERE assets.acquisition_id = acquisitions.id) AS asset_count
               FROM acquisitions) counted_acquisitions
         ${conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''}
       ),
       counted AS (SELECT count(*)::int AS total_count FROM filtered),
       paged AS (SELECT * FROM filtered ORDER BY recorded_at DESC, id DESC LIMIT $1 OFFSET $2)
       SELECT p.*, c.total_count
       FROM counted c
       LEFT JOIN paged p ON true
       ORDER BY p.recorded_at DESC, p.id DESC`,
      params
    );
    // counted gives one row however many pass.
    const totalCount: number = res.rows[0].total_count;
    const items = res.rows
      .filter((row: any) => row.id !== null)
      .map((row: any) => ({
        id: row.id,
        acquisition_type: row.acquisition_type,
        acquisition_date: row.acquisition_date,
        total_amount: row.total_amount,
        currency: row.currency,
        source_reference: row.source_reference,
        notes: row.notes,
        recorded_at: new Date(row.recorded_at).toISOString(),
        asset_count: showAssetCount ? row.asset_count : null,
      }));
    return { items, limit, offset, total_count: totalCount, has_more: offset + items.length < totalCount };
  }
}
