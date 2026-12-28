import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

vi.mock('../../lib/supabase', () => ({ supabase: null }));

const { saveScanForUser, classifySaveError, ScanSaveError, SCAN_UPDATABLE } = await import('./scans');
type Input = Parameters<typeof saveScanForUser>[2];
type Row = Awaited<ReturnType<typeof saveScanForUser>>;

/**
 * An in-memory public.saved_scans that enforces what the migration enforces for the `authenticated` role
 * (supabase/migrations/20261117120000_saved_scans.sql), answering like PostgREST ({ data, error, status }):
 *  - RLS: a user sees, updates and inserts only rows whose user_id is their own auth.uid();
 *  - column grants: UPDATE only (name, summary) — anything else is 42501, and so is any upsert (ON CONFLICT DO UPDATE
 *    SET every column sent), which is what the old code did;
 *  - unique (user_id, aoi_id, baseline, comparison) → 23505; user_id defaults to auth.uid().
 */
class FakeSavedScans {
  rows: Row[] = [];
  calls: { op: string; patch?: Record<string, unknown> }[] = [];
  /** Runs just before an INSERT is applied (to simulate another tab saving at the same moment). */
  beforeInsert: (() => void) | null = null;
  /** The next request fails like this instead of reaching the table. */
  failNext: { error: { code: string; message: string }; status: number } | null = null;
  private n = 0;
  constructor(public authUid: string | null) {}

  seed(row: Partial<Row> & Pick<Row, 'user_id' | 'aoi_id' | 'baseline' | 'comparison'>): Row {
    const r = { id: `seed-${++this.n}`, name: 'Seeded', summary: { status: 'READY' }, bbox: null, created_at: '2026-01-01T00:00:00Z', ...row } as Row;
    this.rows.push(r);
    return r;
  }

  client(): SupabaseClient {
    return { from: (table: string) => { expect(table).toBe('saved_scans'); return this.builder(); } } as unknown as SupabaseClient;
  }

  private visible = (r: Row) => this.authUid !== null && r.user_id === this.authUid;   // RLS "owner can …" policies

  private builder() {
    const db = this;
    let op: 'select' | 'update' | 'insert' | 'upsert' = 'select';
    let patch: Record<string, unknown> = {};
    const filters: [string, unknown][] = [];
    const done = (data: unknown, error: { code: string; message: string } | null = null, status = 200) => Promise.resolve({ data, error, status });
    const run = (single: boolean) => {
      db.calls.push({ op, ...(op === 'update' || op === 'insert' || op === 'upsert' ? { patch } : {}) });
      if (db.failNext) { const f = db.failNext; db.failNext = null; return done(null, f.error, f.status); }
      if (db.authUid === null) return done(null, { code: '42501', message: 'permission denied for table saved_scans' }, 401);
      const match = (r: Row) => db.visible(r) && filters.every(([c, v]) => (r as unknown as Record<string, unknown>)[c] === v);
      if (op === 'upsert') return done(null, { code: '42501', message: 'permission denied for table saved_scans' }, 403);
      if (op === 'select') {
        const found = db.rows.filter(match);
        return done(found[0] ?? null);
      }
      if (op === 'update') {
        if (Object.keys(patch).some((k) => !(SCAN_UPDATABLE as readonly string[]).includes(k))) {
          return done(null, { code: '42501', message: 'permission denied for table saved_scans' }, 403);
        }
        const hit = db.rows.filter(match);
        hit.forEach((r) => Object.assign(r, patch));
        return done(hit[0] ? { ...hit[0] } : null);
      }
      // insert
      db.beforeInsert?.(); db.beforeInsert = null;
      const row = { id: `row-${++db.n}`, created_at: '2026-12-27T00:00:00Z', user_id: db.authUid, ...patch } as unknown as Row;
      if (row.user_id !== db.authUid) return done(null, { code: '42501', message: 'new row violates row-level security policy for table "saved_scans"' }, 403);
      if (db.rows.some((r) => r.user_id === row.user_id && r.aoi_id === row.aoi_id && r.baseline === row.baseline && r.comparison === row.comparison)) {
        return done(null, { code: '23505', message: 'duplicate key value violates unique constraint "saved_scans_user_id_aoi_id_baseline_comparison_key"' }, 409);
      }
      db.rows.push(row);
      return single ? done({ ...row }) : done([{ ...row }]);
    };
    const b = {
      select: () => { if (op !== 'update' && op !== 'insert' && op !== 'upsert') op = 'select'; return b; },
      update: (p: Record<string, unknown>) => { op = 'update'; patch = p; return b; },
      insert: (p: Record<string, unknown>) => { op = 'insert'; patch = p; return b; },
      upsert: (p: Record<string, unknown>) => { op = 'upsert'; patch = p; return b; },
      eq: (c: string, v: unknown) => { filters.push([c, v]); return b; },
      maybeSingle: () => run(true),
      single: () => run(true),
    };
    return b;
  }
}

const ME = '11111111-1111-1111-1111-111111111111';
const OTHER = '22222222-2222-2222-2222-222222222222';
const BBOX: [number, number, number, number] = [86.0, 21.5, 86.6, 22.1];
const input = (over: Partial<Input> = {}): Input => ({
  aoi_id: 'similipal', name: 'Similipal Biosphere Reserve', baseline: 2018, comparison: 2025,
  summary: { status: 'READY', net_change_ha: -120.5, event_count: 7 }, bbox: BBOX, ...over,
});
const ops = (db: FakeSavedScans) => db.calls.map((c) => c.op);

describe('saving a scan (insert, or update name + summary only — never an upsert)', () => {
  it('first-time save: inserts a new row owned by the signed-in user', async () => {
    const db = new FakeSavedScans(ME);
    const row = await saveScanForUser(db.client(), ME, input());
    expect(row).toMatchObject({ user_id: ME, aoi_id: 'similipal', baseline: 2018, comparison: 2025, name: 'Similipal Biosphere Reserve', bbox: BBOX });
    expect(db.rows).toHaveLength(1);
    expect(ops(db)).toEqual(['select', 'insert']);
    expect(db.calls[1].patch).not.toHaveProperty('user_id');   // the owner comes from auth.uid(), never from the client
  });

  it('re-saving the same area and window updates that row instead of adding another', async () => {
    const db = new FakeSavedScans(ME);
    const first = await saveScanForUser(db.client(), ME, input());
    const again = await saveScanForUser(db.client(), ME, input({ summary: { status: 'READY', net_change_ha: -99 } }));
    expect(again.id).toBe(first.id);
    expect(db.rows).toHaveLength(1);
    expect(ops(db)).toEqual(['select', 'insert', 'select', 'update']);
    expect(again.summary).toEqual({ status: 'READY', net_change_ha: -99 });
  });

  it('an update sends name and summary only', async () => {
    const db = new FakeSavedScans(ME);
    db.seed({ user_id: ME, aoi_id: 'similipal', baseline: 2018, comparison: 2025, name: 'Old name' });
    await saveScanForUser(db.client(), ME, input({ name: 'New name' }));
    const update = db.calls.find((c) => c.op === 'update')!;
    expect(Object.keys(update.patch!).sort()).toEqual(['name', 'summary']);
    expect(db.rows[0].name).toBe('New name');
    expect(db.calls.some((c) => c.op === 'upsert')).toBe(false);
  });

  it('keeps bbox, the window, the area and created_at as first saved', async () => {
    const db = new FakeSavedScans(ME);
    const original = db.seed({ user_id: ME, aoi_id: 'similipal', baseline: 2018, comparison: 2025, bbox: [1, 2, 3, 4], created_at: '2026-01-01T00:00:00Z' });
    const before = { ...original };
    const saved = await saveScanForUser(db.client(), ME, input({ bbox: [9, 9, 9, 9], name: 'Renamed' }));
    expect(saved).toMatchObject({ id: before.id, user_id: ME, aoi_id: 'similipal', baseline: 2018, comparison: 2025, bbox: [1, 2, 3, 4], created_at: before.created_at, name: 'Renamed' });
  });

  it('the database contract really refuses the old broad upsert and any update beyond name + summary', async () => {
    const db = new FakeSavedScans(ME);
    const c = db.client();
    const up = await (c.from('saved_scans') as any).upsert(input(), { onConflict: 'user_id,aoi_id,baseline,comparison' }).select().single();
    expect(up.error.code).toBe('42501');
    db.seed({ user_id: ME, aoi_id: 'similipal', baseline: 2018, comparison: 2025 });
    const wide = await (c.from('saved_scans') as any).update({ name: 'x', bbox: [0, 0, 1, 1] }).eq('aoi_id', 'similipal').select().maybeSingle();
    expect(wide.error.code).toBe('42501');
  });

  it('duplicate-insert race: the row saved elsewhere meanwhile is updated, not duplicated', async () => {
    const db = new FakeSavedScans(ME);
    db.beforeInsert = () => db.seed({ user_id: ME, aoi_id: 'similipal', baseline: 2018, comparison: 2025, name: 'From the other tab', bbox: [1, 2, 3, 4] });
    const saved = await saveScanForUser(db.client(), ME, input({ name: 'From this tab' }));
    expect(ops(db)).toEqual(['select', 'insert', 'select', 'update']);
    expect(db.rows).toHaveLength(1);
    expect(saved).toMatchObject({ name: 'From this tab', bbox: [1, 2, 3, 4] });   // other metadata kept from the row that won
  });

  it('duplicate-insert race where the winning row is gone again: a clear "try again" error, no loop', async () => {
    const db = new FakeSavedScans(ME);
    db.failNext = null;
    db.beforeInsert = () => { db.seed({ user_id: ME, aoi_id: 'similipal', baseline: 2018, comparison: 2025 }); };
    const original = db.client();
    // After the conflict the row disappears before the second lookup.
    const client = { from: (t: string) => { const b = original.from(t) as any; const ms = b.maybeSingle; b.maybeSingle = () => { if (db.calls.some((c) => c.op === 'insert')) db.rows = []; return ms(); }; return b; } } as unknown as SupabaseClient;
    const err = await saveScanForUser(client, ME, input()).catch((e) => e);
    expect(err).toBeInstanceOf(ScanSaveError);
    expect(err.kind).toBe('conflict');
    expect(db.calls.length).toBeLessThanOrEqual(3);
  });

  it("another user's scan of the same area and window is never read or changed", async () => {
    const db = new FakeSavedScans(ME);
    const theirs = db.seed({ user_id: OTHER, aoi_id: 'similipal', baseline: 2018, comparison: 2025, name: 'Theirs', bbox: [5, 5, 6, 6] });
    const snapshot = JSON.stringify(theirs);
    const mine = await saveScanForUser(db.client(), ME, input({ name: 'Mine' }));
    expect(mine.user_id).toBe(ME);
    expect(mine.id).not.toBe(theirs.id);
    expect(JSON.stringify(db.rows.find((r) => r.id === theirs.id))).toBe(snapshot);
    expect(db.calls.some((c) => c.op === 'update')).toBe(false);
  });

  it("passing someone else's user id cannot target their row: RLS hides it and the new row is the caller's own", async () => {
    const db = new FakeSavedScans(ME);   // signed in as ME
    const theirs = db.seed({ user_id: OTHER, aoi_id: 'similipal', baseline: 2018, comparison: 2025, name: 'Theirs' });
    const saved = await saveScanForUser(db.client(), OTHER, input({ name: 'Hijack' }));
    expect(saved.user_id).toBe(ME);
    expect(db.rows.find((r) => r.id === theirs.id)!.name).toBe('Theirs');
    expect(db.rows.filter((r) => r.user_id === OTHER)).toHaveLength(1);
  });
});

describe('save errors', () => {
  it('signed out: refuses before any request', async () => {
    const db = new FakeSavedScans(null);
    for (const [client, uid] of [[null, ME], [db.client(), null]] as const) {
      const err = await saveScanForUser(client, uid, input()).catch((e) => e);
      expect(err).toBeInstanceOf(ScanSaveError);
      expect(err.kind).toBe('unauthenticated');
      expect(err.message).toBe('Sign in to save scans.');
    }
    expect(db.calls).toHaveLength(0);
  });

  it('network failure (postgrest-js status 0) → a connection message', async () => {
    const db = new FakeSavedScans(ME);
    db.failNext = { error: { code: '', message: 'TypeError: Failed to fetch' }, status: 0 };
    const err = await saveScanForUser(db.client(), ME, input()).catch((e) => e);
    expect(err.kind).toBe('network');
    expect(err.message).toMatch(/Could not reach/);
    expect(db.rows).toHaveLength(0);
  });

  it('permission failure on the insert → a permission message, nothing written', async () => {
    const db = new FakeSavedScans(ME);
    const c = db.client();
    const client = { from: (t: string) => { const b = c.from(t) as any; const ins = b.insert; b.insert = (p: any) => { db.failNext = { error: { code: '42501', message: 'new row violates row-level security policy' }, status: 403 }; return ins(p); }; return b; } } as unknown as SupabaseClient;
    const err = await saveScanForUser(client, ME, input()).catch((e) => e);
    expect(err.kind).toBe('permission');
    expect(err.code).toBe('42501');
    expect(db.rows).toHaveLength(0);
  });

  it('permission failure on the update → a permission message, the row unchanged', async () => {
    const db = new FakeSavedScans(ME);
    db.seed({ user_id: ME, aoi_id: 'similipal', baseline: 2018, comparison: 2025, name: 'Kept' });
    const c = db.client();
    const client = { from: (t: string) => { const b = c.from(t) as any; const up = b.update; b.update = (p: any) => { db.failNext = { error: { code: '42501', message: 'permission denied for table saved_scans' }, status: 403 }; return up(p); }; return b; } } as unknown as SupabaseClient;
    const err = await saveScanForUser(client, ME, input({ name: 'Changed' })).catch((e) => e);
    expect(err.kind).toBe('permission');
    expect(db.rows[0].name).toBe('Kept');
  });

  it('maps Supabase errors to a kind and a user sentence', () => {
    const k = (code: string, status: number) => classifySaveError({ code, message: 'x' }, status).kind;
    expect(k('', 0)).toBe('network');
    expect(k('PGRST301', 401)).toBe('session-expired');
    expect(k('', 401)).toBe('session-expired');
    expect(k('42501', 403)).toBe('permission');
    expect(k('PGRST205', 404)).toBe('unavailable');
    expect(k('23514', 400)).toBe('invalid');
    expect(k('23505', 409)).toBe('conflict');
    expect(k('XX000', 500)).toBe('unknown');
    const e = classifySaveError({ code: '42501', message: 'permission denied for table saved_scans' }, 403);
    expect(e.message).not.toMatch(/saved_scans|42501/);   // the raw database text is not shown to users
  });
});
