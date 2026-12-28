import { skipToken, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { SupabaseClient } from '@supabase/supabase-js';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../state/auth';
import type { AnalysisResult } from '../../data/contracts';

/** A row of public.saved_scans (supabase/migrations/20261117120000_saved_scans.sql). RLS: the owner only. */
export interface SavedScan {
  id: string;
  user_id: string;
  aoi_id: string;
  name: string;
  baseline: number;
  comparison: number;
  /** Headline figures at save time — a snapshot for the list. Reopening always reads the backend's stored result. */
  summary: ScanSummary;
  bbox: [number, number, number, number] | null;
  created_at: string;
}

export interface ScanSummary {
  status: string;
  forest_baseline_ha?: number | null;
  forest_latest_ha?: number | null;
  net_change_ha?: number | null;
  net_change_pct?: number | null;
  total_loss_ha?: number | null;
  total_gain_ha?: number | null;
  event_count?: number;
  area_km2?: number | null;
}

/** The figures a saved scan keeps: only measured values from the result itself (nothing computed here). */
export function scanSummary(res: AnalysisResult): ScanSummary {
  const k = res.bundle?.summary.kpis;
  return {
    status: res.status,
    ...(k ? {
      forest_baseline_ha: k.forest_baseline_ha, forest_latest_ha: k.forest_latest_ha, net_change_ha: k.net_change_ha,
      net_change_pct: k.net_change_pct, total_loss_ha: k.total_loss_ha, total_gain_ha: k.total_gain_ha, event_count: k.event_count,
    } : {}),
    area_km2: res.aoi.area_km2 ?? null,
  };
}

const userId = () => useAuth.getState().session?.user.id ?? null;

export function useSavedScans() {
  const uid = useAuth((s) => s.session?.user.id ?? null);
  return useQuery({
    queryKey: ['saved-scans', uid],
    queryFn: uid && supabase
      ? async () => {
        const { data, error } = await supabase!.from('saved_scans').select('*').order('created_at', { ascending: false }).limit(200);
        if (error) throw error;
        return data as SavedScan[];
      }
      : skipToken,
    staleTime: 30_000,
  });
}

// ---------------------------------------------------------------------------------------------------- saving
/*
 * Database contract (supabase/migrations/20261117120000_saved_scans.sql — never changed from here):
 *   unique (user_id, aoi_id, baseline, comparison); user_id defaults to auth.uid() and RLS requires it to equal auth.uid();
 *   `authenticated` may INSERT rows and UPDATE only (name, summary).
 * So a save is NOT an upsert: PostgREST's upsert is INSERT … ON CONFLICT DO UPDATE SET <every column sent>, which needs
 * UPDATE on aoi_id, baseline, comparison and bbox too and is refused with 42501 every time. Instead:
 *   1. look up the signed-in user's own row by the full unique key;
 *   2. found → UPDATE name and summary only (bbox, window, area and created_at stay as first saved);
 *   3. not found → INSERT (user_id left to its auth.uid() default, so a row can only ever be the caller's own);
 *   4. INSERT hits the unique key (the same scan saved at the same moment in another tab) → look up again and do 2.
 */

/** The unique key of a saved scan, apart from the owner (always the signed-in user). */
export const SCAN_KEY = ['aoi_id', 'baseline', 'comparison'] as const;
/** The only columns `authenticated` may UPDATE (column grants in the migration). */
export const SCAN_UPDATABLE = ['name', 'summary'] as const;

export interface ScanInput {
  aoi_id: string;
  name: string;
  baseline: number;
  comparison: number;
  summary: ScanSummary;
  bbox: [number, number, number, number] | null;
}

export function scanInput(res: AnalysisResult): ScanInput {
  return {
    aoi_id: res.id, name: res.aoi.name.slice(0, 120),
    baseline: res.window.baseline_year, comparison: res.window.comparison_year,
    summary: scanSummary(res), bbox: res.aoi.bbox ?? null,
  };
}

export type ScanSaveErrorKind = 'unauthenticated' | 'session-expired' | 'permission' | 'network' | 'unavailable' | 'invalid' | 'conflict' | 'unknown';

const SAVE_MESSAGES: Record<ScanSaveErrorKind, string> = {
  unauthenticated: 'Sign in to save scans.',
  'session-expired': 'Your session has expired. Sign in again to save this scan.',
  permission: 'Saving was refused: your account is not allowed to change this scan. Sign in again and retry.',
  network: 'Could not reach the saved-scans service. Check your connection and try again.',
  unavailable: 'Saved scans are not set up on this server yet.',
  invalid: 'This scan could not be saved: its details were not accepted.',
  conflict: 'This scan was being saved somewhere else at the same moment. Try again.',
  unknown: 'Could not save this scan. Try again.',
};

/** A failed save, with a sentence for the user (`message`) and what went wrong (`kind`, Supabase `code`). */
export class ScanSaveError extends Error {
  constructor(readonly kind: ScanSaveErrorKind, readonly code: string | null = null) {
    super(SAVE_MESSAGES[kind]);
    this.name = 'ScanSaveError';
  }
}

interface PgError { code?: string | null; message?: string | null }
interface PgResponse<T> { data: T | null; error: PgError | null; status: number }

const UNIQUE_VIOLATION = '23505';

/** Supabase / PostgREST response → ScanSaveError. status 0 = the request never reached the server (postgrest-js). */
export function classifySaveError(error: PgError, status: number): ScanSaveError {
  const code = error.code || null;
  const kind: ScanSaveErrorKind =
    status === 0 ? 'network'
      : code === 'PGRST301' || code === 'PGRST303' || status === 401 ? 'session-expired'
        : code === '42501' || status === 403 ? 'permission'
          : code === 'PGRST205' || code === 'PGRST202' || code === 'PGRST106' || code === '42P01' || status === 404 ? 'unavailable'
            : code === '23514' || code === '22P02' || code === '23502' || code === '22001' ? 'invalid'
              : code === UNIQUE_VIOLATION ? 'conflict'
                : 'unknown';
  return new ScanSaveError(kind, code);
}

const fail = <T>(r: PgResponse<T>): never => { throw classifySaveError(r.error!, r.status); };

/** The signed-in user's own row for this area + window, or null. (RLS hides every other user's rows as well.) */
async function findOwnScan(client: SupabaseClient, userId: string, input: ScanInput): Promise<SavedScan | null> {
  const r = await client.from('saved_scans').select('*')
    .eq('user_id', userId).eq('aoi_id', input.aoi_id).eq('baseline', input.baseline).eq('comparison', input.comparison)
    .maybeSingle() as PgResponse<SavedScan>;
  if (r.error) fail(r);
  return r.data;
}

/** UPDATE name and summary only — the columns `authenticated` may change. null when the row is no longer there. */
async function refreshOwnScan(client: SupabaseClient, userId: string, id: string, input: ScanInput): Promise<SavedScan | null> {
  const patch: Pick<ScanInput, (typeof SCAN_UPDATABLE)[number]> = { name: input.name, summary: input.summary };
  const r = await client.from('saved_scans').update(patch).eq('id', id).eq('user_id', userId).select().maybeSingle() as PgResponse<SavedScan>;
  if (r.error) fail(r);
  return r.data;
}

/** INSERT a new row. user_id is not sent: its default is auth.uid(), and RLS refuses any other owner anyway. */
async function insertOwnScan(client: SupabaseClient, input: ScanInput): Promise<PgResponse<SavedScan>> {
  return await client.from('saved_scans').insert(input).select().single() as PgResponse<SavedScan>;
}

/**
 * Save a scan to the signed-in user's My scans: insert it, or — when this area + window is already saved — refresh only
 * its name and headline figures. Never an upsert (see the contract above). Throws ScanSaveError.
 */
export async function saveScanForUser(client: SupabaseClient | null, userId: string | null, input: ScanInput): Promise<SavedScan> {
  if (!client || !userId) throw new ScanSaveError('unauthenticated');
  const existing = await findOwnScan(client, userId, input);
  if (existing) {
    const updated = await refreshOwnScan(client, userId, existing.id, input);
    if (updated) return updated;
    // Deleted in the meantime (e.g. in another tab): save it as new below.
  }
  const ins = await insertOwnScan(client, input);
  if (!ins.error) {
    if (ins.data) return ins.data;
    throw new ScanSaveError('unknown');   // inserted but not returned: never expected with the owner's read policy
  }
  if (ins.error.code !== UNIQUE_VIOLATION) return fail(ins);
  // Saved at the same moment elsewhere: that row now exists, so refresh it instead (once — no loop).
  const raced = await findOwnScan(client, userId, input);
  const updated = raced && await refreshOwnScan(client, userId, raced.id, input);
  if (updated) return updated;
  throw new ScanSaveError('conflict', UNIQUE_VIOLATION);
}

export function useSaveScan() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (res: AnalysisResult) => saveScanForUser(supabase, userId(), scanInput(res)),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['saved-scans'] }),
  });
}

export function useDeleteScan() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      if (!supabase) throw new Error('Not signed in.');
      const { error } = await supabase.from('saved_scans').delete().eq('id', id);
      if (error) throw error;
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['saved-scans'] }),
  });
}

/** Is this area + window already in My scans? */
export function useIsSaved(aoiId: string | undefined, b: number, c: number) {
  const { data } = useSavedScans();
  return !!data?.some((s) => s.aoi_id === aoiId && s.baseline === b && s.comparison === c);
}
