// AoiLayers — one SQLite-backed Durable Object per analysed area (analysis id): what its map layers are made of.
//
// Per layer it stores the exact projects.maps.create body (built once, by a Queue step — forest-js layers.js, byte-
// identical to the Python backend's getMapId request) and the current Earth Engine map name. Map names expire; a name
// older than MAPID_TTL (3 h, as provider.MAPID_TTL_S) or rejected by Earth Engine is replaced by re-posting the SAME
// stored body — no CPU-heavy graph work on the tile path. Concurrent requests for one layer share one maps.create
// (single flight). It also keeps the READY event windows of the area, to resolve a change layer requested without
// ?baseline= exactly as analysis.change_baselines does.
//
// Builds run as ONE chain per area: registering a result's layers queues only the first unbuilt layer, and each built
// layer queues the next (in registration order, which the consumer sorts by what the map shows first). Queuing all of
// them at once made the Queue run them concurrently on fresh isolates, where a single build cost up to 15 ms CPU (Free
// plan: 10 ms). A tile for a layer nobody has queued yet is queued at once, ahead of the chain. A tile whose layer is
// still being built waits for it (up to TILE_PENDING_WAIT_MS) instead of answering 503 straight away.
import { DurableObject } from "cloudflare:workers";
import { MAPID_TTL_MS, layerName } from "../../forest-js/src/forest/layers.js";
import { createMap, isTransient } from "./ee.js";

const layerKey = (kind, year, baseline) => `${layerName(kind, baseline)}/${year}`;
const BUILD_STALE_MS = 30_000;   // a queued build not finished by then is presumed lost and may be queued again

export class AoiLayers extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.inflight = new Map();
    this.ttlMs = Number(env.MAPID_TTL_MS || MAPID_TTL_MS);
    // A definitive maps.create failure (permission, invalid request) is remembered this long, so tile traffic does not
    // re-post the same failing request to Earth Engine (quota) — tiles answer 503 + Retry-After meanwhile.
    this.errorHoldMs = Number(env.MAP_ERROR_HOLD_MS || 60_000);
    this.pendingWaitMs = Number(env.TILE_PENDING_WAIT_MS ?? 8_000);
    this.waiters = new Map();   // layer key → { promise, resolve }: tile requests waiting for that layer's build
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec("CREATE TABLE IF NOT EXISTS aoi (id INTEGER PRIMARY KEY CHECK (id = 1), aid TEXT NOT NULL, geometry TEXT NOT NULL, updated_ms INTEGER NOT NULL)");
      this.sql.exec("CREATE TABLE IF NOT EXISTS ready_window (baseline INTEGER NOT NULL, comparison INTEGER NOT NULL, PRIMARY KEY (baseline, comparison))");
      this.sql.exec(`CREATE TABLE IF NOT EXISTS layer (key TEXT PRIMARY KEY, kind TEXT NOT NULL, year INTEGER NOT NULL, baseline INTEGER,
        wire TEXT, wire_sha256 TEXT, built_ms INTEGER, enqueued_ms INTEGER, map_name TEXT, map_created_ms INTEGER, map_creates INTEGER NOT NULL DEFAULT 0,
        map_error TEXT, map_error_ms INTEGER, map_failures INTEGER NOT NULL DEFAULT 0)`);
    });
  }

  aoi() { return this.sql.exec("SELECT * FROM aoi WHERE id = 1").toArray()[0] || null; }
  layer(key) { return this.sql.exec("SELECT * FROM layer WHERE key = ?", key).toArray()[0] || null; }

  async enqueueBuild(aid, key) {
    this.sql.exec("UPDATE layer SET enqueued_ms = ? WHERE key = ?", Date.now(), key);
    await this.env.FOREST_STEPS.send({ type: "layer", aid, key });
  }

  /** A build queued within BUILD_STALE_MS and not finished: the chain is running (a lost message expires). */
  buildActive(exceptKey = null) {
    return this.sql.exec("SELECT 1 FROM layer WHERE wire IS NULL AND enqueued_ms >= ? AND key IS NOT ? LIMIT 1", Date.now() - BUILD_STALE_MS, exceptKey).toArray().length > 0;
  }

  /** Queue the next unbuilt layer, unless a build is already running (one chain per area). */
  async continueChain(exceptKey = null) {
    const a = this.aoi();
    if (!a || this.buildActive(exceptKey)) return;
    const next = this.sql.exec("SELECT key FROM layer WHERE wire IS NULL AND (enqueued_ms IS NULL OR enqueued_ms < ?) ORDER BY rowid LIMIT 1", Date.now() - BUILD_STALE_MS).toArray()[0];
    if (next) await this.enqueueBuild(a.aid, next.key);
  }

  /** Wait (bounded) until `key` is built. Other requests, including the build's commit, run meanwhile. */
  async waitBuilt(key, ms) {
    if (!(ms > 0)) return;
    let w = this.waiters.get(key);
    if (!w) { let resolve; const promise = new Promise((r) => { resolve = r; }); w = { promise, resolve }; this.waiters.set(key, w); }
    let timer;
    await Promise.race([w.promise, new Promise((r) => { timer = setTimeout(r, ms); })]);
    clearTimeout(timer);
  }

  /** { aid, geometry, window?: [b, c] (a READY result's event window), layers?: [{ kind, year, baseline }] } */
  async register({ aid, geometry, window = null, layers = [] }) {
    const now = Date.now();
    this.sql.exec("INSERT INTO aoi (id, aid, geometry, updated_ms) VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET geometry = excluded.geometry, updated_ms = excluded.updated_ms",
      aid, JSON.stringify(geometry), now);
    if (window) this.sql.exec("INSERT OR IGNORE INTO ready_window (baseline, comparison) VALUES (?, ?)", window[0], window[1]);
    for (const l of layers) {
      const key = layerKey(l.kind, l.year, l.baseline ?? null);
      this.sql.exec("INSERT OR IGNORE INTO layer (key, kind, year, baseline) VALUES (?, ?, ?, ?)", key, l.kind, l.year, l.baseline ?? null);
    }
    if (layers.length) await this.continueChain();
    return { ok: true };
  }

  async info() {
    const a = this.aoi();
    if (!a) return null;
    return { aid: a.aid, geometry: JSON.parse(a.geometry), windows: this.sql.exec("SELECT baseline, comparison FROM ready_window").toArray().map((r) => [r.baseline, r.comparison]) };
  }

  /** Queue step: what to build for `key` (null when already built). */
  async layerLease(key) {
    const a = this.aoi();
    const l = this.layer(key);
    if (!a || !l || l.wire) {
      if (a) await this.continueChain();   // a duplicate message for a built layer still keeps the chain going
      return null;
    }
    return { geometry: JSON.parse(a.geometry), kind: l.kind, year: l.year, baseline: l.baseline };
  }
  async layerCommit(key, wire, wireSha256) {
    this.sql.exec("UPDATE layer SET wire = ?, wire_sha256 = ?, built_ms = ? WHERE key = ? AND wire IS NULL", wire, wireSha256, Date.now(), key);
    const w = this.waiters.get(key);
    if (w) { this.waiters.delete(key); w.resolve(); }
    await this.continueChain(key);
    return { ok: true };
  }

  /**
   * Map name for a layer: { name, wireSha256 } | { pending } (body not built yet — a build is queued) | { notFound }
   * | { unavailable, code, retryAfterS } (Earth Engine refused this layer's map recently; not re-posted until the hold ends).
   * With `wait`, a layer that is not built yet is waited for (up to TILE_PENDING_WAIT_MS) before answering { pending }.
   */
  async template({ kind, year, baseline = null, wait = false }) {
    const a = this.aoi();
    if (!a) return { notFound: true };
    const key = layerKey(kind, year, baseline);
    let l = this.layer(key);
    if (!l) {
      this.sql.exec("INSERT INTO layer (key, kind, year, baseline) VALUES (?, ?, ?, ?)", key, kind, year, baseline);
      l = this.layer(key);
    }
    if (!l.wire) {
      if (!l.enqueued_ms || Date.now() - l.enqueued_ms > BUILD_STALE_MS) await this.enqueueBuild(a.aid, key);
      if (wait) await this.waitBuilt(key, this.pendingWaitMs);
      l = this.layer(key);
      if (!l.wire) return { pending: true };
    }
    if (l.map_name && Date.now() - l.map_created_ms < this.ttlMs) return { name: l.map_name, wireSha256: l.wire_sha256, key };
    const held = l.map_error_ms ? this.errorHoldMs - (Date.now() - l.map_error_ms) : 0;
    if (held > 0) return { unavailable: true, code: l.map_error, retryAfterS: Math.ceil(held / 1000) };
    // single flight: every concurrent request for this layer awaits the same maps.create
    let p = this.inflight.get(key);
    if (!p) {
      const stats = { subrequests: 0, tokenRequests: 0, requestBytes: 0, responseBytes: 0 };
      p = createMap(this.env, l.wire, stats).then((name) => {
        this.sql.exec("UPDATE layer SET map_name = ?, map_created_ms = ?, map_creates = map_creates + 1, map_error = NULL, map_error_ms = NULL WHERE key = ?", name, Date.now(), key);
        return name;
      }, (e) => {
        this.sql.exec("UPDATE layer SET map_failures = map_failures + 1 WHERE key = ?", key);
        if (!isTransient(e)) this.sql.exec("UPDATE layer SET map_error = ?, map_error_ms = ? WHERE key = ?", e?.code || "ee_error", Date.now(), key);
        console.error(JSON.stringify({ do: "AoiLayers", op: "maps.create", key, code: e?.code ?? e?.name, transient: isTransient(e) }));
        throw e;
      }).finally(() => this.inflight.delete(key));
      this.inflight.set(key, p);
    }
    const name = await p;
    l = this.layer(key);
    return { name, wireSha256: l.wire_sha256, key, created: true };
  }

  /** Earth Engine rejected tiles of `name` (expired / unknown map): forget it so the next request re-creates it. */
  async expire({ key, name }) {
    this.sql.exec("UPDATE layer SET map_name = NULL, map_created_ms = NULL WHERE key = ? AND map_name = ?", key, name);
    return { ok: true };
  }

  async layers() {
    return this.sql.exec("SELECT key, kind, year, baseline, wire_sha256, built_ms IS NOT NULL AS built, built_ms, enqueued_ms, map_name IS NOT NULL AS has_map, map_creates, map_failures, map_error FROM layer ORDER BY key").toArray();
  }
}
