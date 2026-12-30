// ForestJob — one SQLite-backed Durable Object per analysis job: the single source of truth for its state.
//
// Concurrency model. The pipeline state (up to ~120 KB) lives ONLY here; a Queue message carries { jobId, version }.
// A consumer must LEASE the current version before working on it and COMMIT against that version and lease token; a
// commit that does not match (duplicate message, stale version, lease taken over after expiry, job cancelled) is
// rejected and changes nothing. Every commit is one SQLite transaction (state, version, request text, status) and is
// followed by the next message. A Durable Object processes one call at a time between awaits and storage writes are
// atomic, so concurrent consumers cannot interleave partial updates.
//
// Recovery. Every change re-arms an alarm (the watchdog). If no progress was made for WATCHDOG_MS and no lease is live
// — a lost message, a consumer killed mid-step, a restart between commit and send — the alarm re-enqueues the current
// version. Duplicates are harmless (version check), so recovery can only add messages, never corrupt state.
import { DurableObject } from "cloudflare:workers";
import { joinWire } from "../../forest-js/src/forest/pipeline.js";

const TERMINAL = new Set(["READY", "ERROR", "CANCELLED"]);
const num = (v, d) => (v === undefined || v === null || v === "" ? d : Number(v));

export class ForestJob extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.cfg = {
      leaseLocalMs: num(env.LEASE_LOCAL_MS, 60_000),
      leaseEeMs: num(env.LEASE_EE_MS, num(env.EE_TIMEOUT_MS, 180_000) + 60_000),
      watchdogMs: num(env.WATCHDOG_MS, 5 * 60_000),
      maxEeAttempts: num(env.MAX_EE_ATTEMPTS, 6),
      retryBaseS: num(env.RETRY_BASE_S, 5),
    };
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(`CREATE TABLE IF NOT EXISTS job (
        id INTEGER PRIMARY KEY CHECK (id = 1), job_id TEXT NOT NULL, analysis_id TEXT, status TEXT NOT NULL,
        version INTEGER NOT NULL, next_kind TEXT, label TEXT, stages TEXT, request_no INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0, lease_token TEXT, lease_until INTEGER NOT NULL DEFAULT 0,
        input_hash TEXT, idem_key_hash TEXT, error_code TEXT, error_message TEXT, result_status TEXT,
        created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL, finished_ms INTEGER,
        ee_requests INTEGER NOT NULL DEFAULT 0, local_steps INTEGER NOT NULL DEFAULT 0, ee_ms INTEGER NOT NULL DEFAULT 0,
        ee_request_bytes INTEGER NOT NULL DEFAULT 0, ee_response_bytes INTEGER NOT NULL DEFAULT 0,
        messages_sent INTEGER NOT NULL DEFAULT 0, duplicates INTEGER NOT NULL DEFAULT 0, max_state_bytes INTEGER NOT NULL DEFAULT 0)`);
      this.sql.exec("CREATE TABLE IF NOT EXISTS blob (name TEXT PRIMARY KEY, data TEXT NOT NULL)");
      this.sql.exec("CREATE TABLE IF NOT EXISTS wire_part (request_no INTEGER NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (request_no, seq))");
      this.sql.exec("CREATE TABLE IF NOT EXISTS event (seq INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, version INTEGER, type TEXT NOT NULL, detail TEXT)");
    });
  }

  // ------------------------------------------------------------------------------------------------ helpers
  row() { return this.sql.exec("SELECT * FROM job WHERE id = 1").toArray()[0] || null; }
  blob(name) { return this.sql.exec("SELECT data FROM blob WHERE name = ?", name).toArray()[0]?.data ?? null; }
  setBlob(name, data) { this.sql.exec("INSERT INTO blob (name, data) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET data = excluded.data", name, data); }
  log(type, version, detail = null) {
    this.sql.exec("INSERT INTO event (ts, version, type, detail) VALUES (?, ?, ?, ?)", Date.now(), version, type, detail === null ? null : JSON.stringify(detail));
  }
  async send(jobId, version, delaySeconds = 0) {
    await this.env.FOREST_STEPS.send({ type: "step", jobId, version }, delaySeconds > 0 ? { delaySeconds } : undefined);
    this.sql.exec("UPDATE job SET messages_sent = messages_sent + 1 WHERE id = 1");
  }
  async arm(ms = this.cfg.watchdogMs) { await this.ctx.storage.setAlarm(Date.now() + ms); }

  // ------------------------------------------------------------------------------------------------ RPC: lifecycle
  /** Create the job (idempotent: the same id returns the existing job; different input under the same key → conflict). */
  async create({ jobId, analysisId, stateText, inputHash, idemKeyHash, label }) {
    const existing = this.row();
    if (existing) return { created: false, conflict: existing.input_hash !== inputHash, status: this.statusOf(existing) };
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(`INSERT INTO job (id, job_id, analysis_id, status, version, next_kind, label, stages, input_hash, idem_key_hash, created_ms, updated_ms, max_state_bytes)
        VALUES (1, ?, ?, 'QUEUED', 1, 'local', ?, ?, ?, ?, ?, ?, ?)`, jobId, analysisId, label, JSON.stringify(["preparing_imagery"]), inputHash, idemKeyHash, now, now, stateText.length);
      this.setBlob("state", stateText);
      this.log("created", 1, { analysisId });
    });
    await this.send(jobId, 1);
    await this.arm();
    return { created: true, conflict: false, status: this.statusOf(this.row()) };
  }

  /**
   * Lease `version` for one step. Returns { skip } for a message that must be dropped (stale / duplicate / terminal),
   * { busy, retryAfterS } while another consumer holds a live lease, else the step's inputs and a lease token.
   */
  async lease({ version }) {
    const j = this.row();
    if (!j) return { skip: "unknown_job" };
    if (TERMINAL.has(j.status)) return { skip: "terminal" };
    if (version !== j.version) {
      this.sql.exec("UPDATE job SET duplicates = duplicates + 1 WHERE id = 1");
      this.log("stale_message", version, { current: j.version });
      return { skip: "stale" };
    }
    const now = Date.now();
    if (j.lease_token && j.lease_until > now) {
      this.sql.exec("UPDATE job SET duplicates = duplicates + 1 WHERE id = 1");
      this.log("busy", version);
      return { busy: true, retryAfterS: Math.max(1, Math.ceil((j.lease_until - now) / 1000)) };
    }
    if (j.lease_token) this.log("lease_expired_takeover", version);
    const token = crypto.randomUUID();
    const ms = j.next_kind === "ee" ? this.cfg.leaseEeMs : this.cfg.leaseLocalMs;
    this.sql.exec("UPDATE job SET lease_token = ?, lease_until = ?, status = 'RUNNING', updated_ms = ? WHERE id = 1", token, now + ms, now);
    let wire = null;
    if (j.next_kind === "ee") {
      wire = joinWire(this.sql.exec("SELECT data FROM wire_part WHERE request_no = ? ORDER BY seq", j.request_no).toArray().map((r) => r.data));
    }
    // staging test hook (TT_ENABLE_TEST_HOOKS=1): the next Earth Engine attempt(s) fail with a synthetic transient error
    let inject = null;
    if (__TT_TEST_HOOKS__ && j.next_kind === "ee" && this.env.TT_ENABLE_TEST_HOOKS === "1") {
      const n = Number(this.blob("test_transient") || 0);
      if (n > 0) { this.setBlob("test_transient", String(n - 1)); inject = "transient"; this.log("test_fault_injected", version); }
    }
    return { token, kind: j.next_kind, label: j.label, stateText: this.blob("state"), wire, attempts: j.attempts, requestNo: j.request_no, inject };
  }

  /** Staging-only hook (built with --staging AND the staging variable set): arm injected EE faults; re-send copies of the current message. */
  async testHook({ transientFaults = 0, duplicates = 0 } = {}) {
    if (!__TT_TEST_HOOKS__ || this.env.TT_ENABLE_TEST_HOOKS !== "1") return null;   // compiled out of non-staging builds
    const j = this.row();
    if (!j) return null;
    if (transientFaults > 0) this.setBlob("test_transient", String(Math.min(5, transientFaults)));
    for (let i = 0; i < Math.min(10, duplicates); i++) await this.send(j.job_id, j.version);
    this.log("test_hook", j.version, { transientFaults, duplicates });
    return { ok: true, version: j.version, transientFaults, duplicates };
  }

  /**
   * Commit one step's outcome against (version, token). `step` = { stateText, label, stages, wirePart?, request?,
   * resultText?, resultStatus?, error? , metrics? }. Rejected (nothing written) unless the lease is still ours.
   */
  async commit({ version, token, step }) {
    const j = this.row();
    if (!j || TERMINAL.has(j.status)) return { ok: false, reason: j ? "terminal" : "unknown_job" };
    if (j.version !== version || j.lease_token !== token) {
      this.log("commit_rejected", version, { current: j.version, leaseMatches: j.lease_token === token });
      return { ok: false, reason: "lease_lost" };
    }
    const now = Date.now();
    const next = version + 1;
    let status = "RUNNING";
    let nextKind = null;
    const m = step.metrics || {};
    this.ctx.storage.transactionSync(() => {
      if (j.next_kind === "ee") {
        // the outcome of request #request_no has been consumed: its text is no longer needed
        this.sql.exec("DELETE FROM wire_part WHERE request_no = ?", j.request_no);
        this.sql.exec("UPDATE job SET request_no = request_no + 1, ee_requests = ee_requests + 1, ee_ms = ee_ms + ?, ee_request_bytes = ee_request_bytes + ?, ee_response_bytes = ee_response_bytes + ? WHERE id = 1",
          m.eeMs || 0, m.requestBytes || 0, m.responseBytes || 0);
      } else {
        this.sql.exec("UPDATE job SET local_steps = local_steps + 1 WHERE id = 1");
      }
      const reqNo = this.row().request_no;
      if (step.wirePart) {
        const seq = this.sql.exec("SELECT COUNT(*) AS n FROM wire_part WHERE request_no = ?", reqNo).one().n;
        this.sql.exec("INSERT INTO wire_part (request_no, seq, data) VALUES (?, ?, ?)", reqNo, seq, step.wirePart);
      }
      if (step.error) {
        status = "ERROR";
        this.sql.exec("UPDATE job SET error_code = ?, error_message = ? WHERE id = 1", step.error.code, step.error.message);
      } else if (step.resultText !== undefined) {
        status = "READY";
        this.setBlob("result", step.resultText);
        this.sql.exec("UPDATE job SET result_status = ? WHERE id = 1", step.resultStatus);
      } else {
        nextKind = step.request ? "ee" : "local";
        this.setBlob("state", step.stateText);
      }
      this.sql.exec(`UPDATE job SET version = ?, status = ?, next_kind = ?, label = ?, stages = ?, attempts = 0, lease_token = NULL, lease_until = 0,
        updated_ms = ?, finished_ms = ?, max_state_bytes = MAX(max_state_bytes, ?) WHERE id = 1`,
        next, status, nextKind, step.label ?? j.label, JSON.stringify(step.stages ?? JSON.parse(j.stages)), now, status === "RUNNING" ? null : now, step.stateText?.length || 0);
      if (status !== "RUNNING") this.sql.exec("DELETE FROM wire_part");
      this.log(status === "RUNNING" ? (j.next_kind === "ee" ? "ee_step" : "local_step") : status.toLowerCase(), version, { label: step.label, ...m });
    });
    if (status === "RUNNING") {
      await this.send(j.job_id, next);
      await this.arm();
    } else {
      await this.ctx.storage.deleteAlarm();
      if (status === "READY" && step.layers) await this.registerLayers(j, step.layers);
    }
    return { ok: true, status, version: next };
  }

  /** A transient failure (Earth Engine 429 / 5xx / network, auth outage): retry the same version later, bounded. */
  async fail({ version, token, error }) {
    const j = this.row();
    if (!j || TERMINAL.has(j.status) || j.version !== version || j.lease_token !== token) return { ok: false };
    const attempts = j.attempts + 1;
    const now = Date.now();
    if (attempts >= this.cfg.maxEeAttempts) {
      this.sql.exec(`UPDATE job SET status = 'ERROR', attempts = ?, error_code = ?, error_message = ?, lease_token = NULL, lease_until = 0,
        updated_ms = ?, finished_ms = ? WHERE id = 1`, attempts, error.code, `${error.message} (gave up after ${attempts} attempts)`, now, now);
      this.sql.exec("DELETE FROM wire_part");
      this.log("error", version, { ...error, attempts });
      await this.ctx.storage.deleteAlarm();
      return { ok: true, status: "ERROR" };
    }
    const delayS = Math.min(300, Math.max(error.retryAfterS || 0, this.cfg.retryBaseS * 2 ** (attempts - 1)));
    this.sql.exec("UPDATE job SET attempts = ?, lease_token = NULL, lease_until = 0, updated_ms = ? WHERE id = 1", attempts, now);
    this.log("retry_scheduled", version, { code: error.code, attempts, delayS });
    await this.send(j.job_id, version, delayS);
    await this.arm(delayS * 1000 + this.cfg.watchdogMs);
    return { ok: true, status: "RUNNING", delayS };
  }

  /** Cancel: terminal at once; a step still in flight cannot commit afterwards (its lease no longer matches). */
  async cancel() {
    const j = this.row();
    if (!j) return null;
    if (!TERMINAL.has(j.status)) {
      const now = Date.now();
      this.sql.exec("UPDATE job SET status = 'CANCELLED', lease_token = NULL, lease_until = 0, updated_ms = ?, finished_ms = ? WHERE id = 1", now, now);
      this.sql.exec("DELETE FROM wire_part");
      this.log("cancelled", j.version);
      await this.ctx.storage.deleteAlarm();
    }
    return this.statusOf(this.row());
  }

  async alarm() {
    const j = this.row();
    if (!j || TERMINAL.has(j.status)) return;
    const now = Date.now();
    if (j.lease_token && j.lease_until > now) { await this.ctx.storage.setAlarm(j.lease_until + 1000); return; }
    if (now - j.updated_ms < this.cfg.watchdogMs - 1000) { await this.ctx.storage.setAlarm(j.updated_ms + this.cfg.watchdogMs); return; }
    this.sql.exec("UPDATE job SET lease_token = NULL, lease_until = 0, updated_ms = ? WHERE id = 1", now);
    this.log("watchdog_requeue", j.version, { idleMs: now - j.updated_ms });
    await this.send(j.job_id, j.version);
    await this.arm();
  }

  // ------------------------------------------------------------------------------------------------ RPC: reads
  statusOf(j) {
    if (!j) return null;
    return {
      jobId: j.job_id, analysisId: j.analysis_id, status: j.status, resultStatus: j.result_status,
      stage: JSON.parse(j.stages).at(-1), stages: JSON.parse(j.stages), step: j.label, version: j.version,
      attempts: j.attempts, error: j.error_code ? { code: j.error_code, message: j.error_message } : null,
      createdAt: new Date(j.created_ms).toISOString(), updatedAt: new Date(j.updated_ms).toISOString(),
      finishedAt: j.finished_ms ? new Date(j.finished_ms).toISOString() : null,
    };
  }
  async status() { return this.statusOf(this.row()); }
  async result() {
    const j = this.row();
    if (!j) return null;
    return { status: this.statusOf(j), resultText: j.status === "READY" ? this.blob("result") : null };
  }
  /** Usage of this job (Phase 5 measurements). */
  async metrics() {
    const j = this.row();
    if (!j) return null;
    const events = this.sql.exec("SELECT type, COUNT(*) AS n FROM event GROUP BY type").toArray();
    return {
      eeRequests: j.ee_requests, localSteps: j.local_steps, eeMs: j.ee_ms, eeRequestBytes: j.ee_request_bytes, eeResponseBytes: j.ee_response_bytes,
      messagesSent: j.messages_sent, duplicatesDropped: j.duplicates, maxStateBytes: j.max_state_bytes,
      databaseBytes: this.ctx.storage.sql.databaseSize, events: Object.fromEntries(events.map((e) => [e.type, e.n])),
    };
  }
  async eventLog() { return this.sql.exec("SELECT seq, ts, version, type, detail FROM event ORDER BY seq").toArray(); }

  async registerLayers(j, layers) {
    const stub = this.env.AOI_LAYERS.get(this.env.AOI_LAYERS.idFromName(j.analysis_id));
    await stub.register(layers);
  }
}
