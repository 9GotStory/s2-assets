import { useQuery } from '@tanstack/react-query';
import type { CatalogList, UnitList } from './materialFacts';

// The reads the Stock Material form and the Units editor share (F008-T1, T3), and the Brand and Material Category
// lists (F008-T4).

// A read at `path`; a failed read carries its HTTP status. F012-T2 (#306): the "จ่ายวัสดุ" list and a Material Issue's
// page read through it too.
export const readJson = async (path: string, signal: AbortSignal) => {
  const res = await fetch(path, { credentials: 'include', signal });
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}`) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  return res.json();
};

/** The Unit list, Inactive entries included; a failed read carries its HTTP status. */
export const useUnitList = () => useQuery<UnitList, Error & { status?: number }>({ queryKey: ['units'], queryFn: ({ signal }) => readJson('/units', signal) });

/** The Brand list, Inactive entries included (F008-T4). */
export const useBrandList = () => useQuery<CatalogList, Error & { status?: number }>({ queryKey: ['brands'], queryFn: ({ signal }) => readJson('/brands', signal) });

/** The Material Category list, Inactive entries included (F008-T4). */
export const useMaterialCategoryList = () =>
  useQuery<CatalogList, Error & { status?: number }>({ queryKey: ['material-categories'], queryFn: ({ signal }) => readJson('/material-categories', signal) });

/** The Source Party list, Inactive entries included (F010-T1, #232). */
export const useSourcePartyList = () =>
  useQuery<CatalogList, Error & { status?: number }>({ queryKey: ['source-parties'], queryFn: ({ signal }) => readJson('/source-parties', signal) });

/** The Source Type list, Inactive entries included (F010-T1, #232). */
export const useSourceTypeList = () =>
  useQuery<CatalogList, Error & { status?: number }>({ queryKey: ['source-types'], queryFn: ({ signal }) => readJson('/source-types', signal) });

/**
 * The session's CSRF token for a write, read once `enabled`, or null when the session has none. A check of the session that
 * fails is a failed read, so the token read before it stays, and with it the form it is for and what is typed there; the
 * server refuses a save whose session has ended (F014-T5, #397 R11).
 */
export const useCsrfToken = (enabled: boolean) =>
  useQuery<string | null>({
    queryKey: ['stock-material-session'],
    queryFn: async ({ signal }) => (await readJson('/auth/session-check', signal)).csrfToken ?? null,
    enabled,
  });
