# forest-worker — Forest Change on Cloudflare Workers Free

This folder runs the forest-js pipeline (`../forest-js`) as a Cloudflare Worker. It uses Queue-driven steps, SQLite-backed Durable Objects and R2 map tiles. It does no science of its own: all analysis code is forest-js `begin` / `advance` and `layers.js`, and those are byte-for-byte parity-checked against the Python backend.

Status: deployed. **Production** = the top level of `wrangler.jsonc` (Worker `terratrace-forest-worker`, deployed with `scripts/production_deploy.mjs`); **staging** = `env.staging` (`terratrace-forest-staging`). Both are reachable only on their workers.dev URLs, with their own API token, and only the TerraTrace backend calls them. The Python backend stays the scientific reference and the fallback: without `TT_FOREST_WORKER_URL` + `TT_FOREST_WORKER_TOKEN` it runs every analysis itself.

## Design

| Piece | File | Role |
|---|---|---|
| HTTP API | `src/http.js` | `POST /api/jobs/forest-change`, `GET /api/jobs/:id`, `POST /api/jobs/:id/cancel`, `GET /api/jobs/:id/result`, `GET /api/tiles/:aid/:kind/:year/:z/:x/:y[?baseline=]`, `PUT\|GET /api/store/:ns/:key`, `GET /api/health` |
| Queue consumer | `src/consumer.js` | One message is one step (`max_batch_size` 1). `{type:"step", jobId, version}` leases the job, runs one pipeline step and commits it. `{type:"layer", aid, key}` builds one map-layer request body. |
| `ForestJob` DO | `src/job.js` | One per job. Holds the state, the request text (as `wire_part` rows), status, an event log and usage counters. |
| `AoiLayers` DO | `src/layers.js` | One per analysed area. Holds the map-layer bodies, the EE map ids (3 h TTL, single-flight creation), and the READY event windows used for baseline inference. |
| Document store | `src/store.js` | The backend's durable results in private R2 (`store/v1/<ns>/<key>.json`): SHA-256 verified on write and on read, version-checked, provenance in the object's metadata. Always needs the bearer token; no delete, no listing. See `DEPLOY.md` → Durable result store. |
| EE REST | `src/ee.js` | Service-account auth and error classification from `../ee-rest-poc`. Posts pre-serialised bodies and never re-serialises them. |

- **State never travels in messages.** A message carries `{jobId, version}` only. The state stays in DO SQLite: 74 KB for Silent Valley, 121 KB at most for 1984–2025. The request text is stored as parts outside the state and joined only when it is sent.
- **Concurrency.** A consumer must lease `version` and then commit against `(version, lease token)`. Each commit is one SQLite transaction followed by the next message. Duplicate, stale, out-of-order and post-cancel messages, and commits from a consumer whose lease expired, are rejected and change nothing. Tests cover 12 simultaneous leases and 12 simultaneous commits.
- **Retries.**
  - Transient EE or auth failures (429, 5xx, network, token outage) retry the same version with exponential backoff, honouring `Retry-After`. After `MAX_EE_ATTEMPTS` the job becomes `ERROR`.
  - Definitive EE answers (memory limit, invalid request, permission) go to the pipeline, which decides exactly as Python does; for example, a memory limit triggers the per-year fallback.
  - An exception raised by the analysis ends the job in `ERROR` with Python's message. Failures outside the analysis (storage, RPC) are left to the Queue's own retry.
- **Recovery.** Every change re-arms a DO alarm. If no progress happens for `WATCHDOG_MS` and no lease is live, the alarm re-enqueues the current version. This covers lost messages, a dead consumer, or a restart between commit and send.
- **Tiles.**
  - Cache key: `{METHOD_VERSION}/s1/{aid}/{layer}/{year}/{z}/{x}/{y}`.
  - A cached R2 object is served only if its metadata (method, style, area, layer, year, tile) matches its key. The metadata also records the sha256 of the map request body and the map name.
  - Misses fetch the tile with Python's backoff rules. An expired map id gets one re-creation from the stored body.
  - A definitive `maps.create` refusal is held for `MAP_ERROR_HOLD_MS` (60 s) so tile traffic does not keep re-posting it.
- **Layer readiness.** A READY result registers its layers — imagery and forest per year, the window's change layer **and the window's NDVI-change layer** (the frontend builds that URL itself, so it is not in the result). Their `maps.create` bodies are built by Queue `layer` steps as **one chain per area**, in the order the map needs them: change, NDVI change, the comparison year, the baseline year, then the other years newest first. Each built layer queues the next. Queuing all of them at once (as before 2026-12-31) made the Queue run them concurrently on fresh isolates, and single builds then cost up to 15 ms CPU against the Free plan's 10 ms. A tile for a layer nobody has queued yet is queued at once, ahead of the chain. A tile whose layer is still being built **waits for it** (`TILE_PENDING_WAIT_MS`, 8 s) and is then served; only when the build takes longer does it answer 503 with `Retry-After: 3` (retryable). Building a layer only prepares its Python-identical request body; no tile or value changes.
- **Content type.** Tiles are served as `image/png`, as the Python backend does (`routes.py`), even where Earth Engine returns JPEG bytes (`ndvi_change`); browsers decode by content.

## Running

```sh
# esbuild + miniflare come from ./node_modules or TT_TOOLS_DIR (a node_modules dir that has them)
npm test                              # build + all tests (Miniflare: DO SQLite, Queue, R2, fake Earth Engine)
EE_SA_KEY_PATH=<key file outside the repo> node scripts/live_sv.mjs   # LIVE Silent Valley run (real Earth Engine)
node scripts/compare_live.mjs         # replay the live answers through the unchanged Python analyze() and compare
```

The tests' fake Earth Engine computes nothing. It answers `value:compute` only when the request body's sha256 equals the next request Python sent in a recorded parity case, and it answers with Python's outcome. It accepts `maps.create` only for bodies equal to Python's `getMapId` bodies. Test suites: `parity` (every forest-js parity case end to end, 18 today), `do` (lease protocol, races, expiry, watchdog), `queue` (retries, give-up, duplicates, cancel in flight, restart mid-request), `http`, `tiles` (incl. layer-chain order and NDVI readiness), `readiness` (bounded wait, then 503), `config`, `hooks`, `budget`, `nor2` and `envelope_parity`.

`live_sv.mjs` reads the key into memory only and passes it to the local runtime as bindings. It never prints or writes it. Output goes to `out/live-sv/` (git-ignored): the report, the result, the raw EE answers and the Python replay.

## Production (Cloudflare)

The top level of `wrangler.jsonc`: Worker `terratrace-forest-worker` on `https://terratrace-forest-worker.terratrace-forest-worker.workers.dev`, Queues `tt-forest-steps` (+ `tt-forest-steps-dlq`), private R2 bucket `tt-forest-tiles` (no r2.dev URL, no custom domain), its own Durable Object namespaces and its own `TT_API_TOKEN`. `STEP_BUDGET` 2. Built **without** the staging test hooks; `LOG_STEPS` (one log line per Queue step: message body and outcome, never state or secrets) and the token-guarded `GET /api/jobs/:id/metrics` are kept for operations.

```sh
node scripts/production_deploy.mjs                    # PLAN: read-only
node scripts/production_deploy.mjs --apply            # create Queues + bucket, build (no hooks; checked), deploy, set secrets
node scripts/production_deploy.mjs --redeploy-only    # code change only
node scripts/production_deploy.mjs --apply --rotate-token   # new API token → update Render's TT_FOREST_WORKER_TOKEN
wrangler rollback <version-id>                        # previous Worker version (wrangler deployments list)
```

The token and `production.json` (URL, last version) are kept outside the repository in `%LOCALAPPDATA%\TerraTrace\forest-prod\`. Render's `TT_FOREST_WORKER_URL` / `TT_FOREST_WORKER_TOKEN` select the Worker; removing either switches the backend back to its own Earth Engine path (no redeploy of the Worker needed).

**Free-plan budget.** An uncached 2018–2025 analysis with its 1984–2017 history request costs about 62 Queue messages plus about 19 layer messages, each message 3 Queue operations (write, read, delete): roughly 240 of the 10,000 daily operations, so about 40 such analyses a day. Durable Object requests (100,000/day) and R2 (10 GB, 1 M writes/month) are far from their limits at that rate.

## Results compared with Python: observation-count medians

The Worker sends Earth Engine Python's request **byte for byte** (forest-js parity cases, including 16–18 for the Nagarhole rectangle: one-pass, budget 2, memory fallback and history). Every forest figure therefore matches the Python backend exactly. The only fields that can differ are `clear_obs_median` and `dw_obs_median` (per-year "median clear observations per pixel"), by at most 1. They come from `ee.Reducer.median()`, which is approximate (an adaptive histogram), and Earth Engine's answer for the same pixels changes with the request it is part of and over time. Measured 2026-12-30 on the Nagarhole rectangle: Python's exact request, sent twice, gave a 2023 median of 37.388 both times (rounds to 37, as the Worker reported); the per-year request of the same band gave 38.000; the Python run an hour earlier reported 38. These fields feed only the "cloud-limited" label (below 8) and descriptive text; the quality gate (`science.assess_year`) uses coverage and seasonal coverage. Making the median exact would change the method, so it is not done. `scripts/envelope_parity.mjs <reference> <candidate>` compares two envelopes: everything exact, except run timestamps and these medians (±1, with an identical `imagery_status`).

## Staging (Cloudflare)

`wrangler.jsonc` `env.staging` is a separate Worker (`terratrace-forest-staging`, workers.dev only) with its own Queues (`tt-forest-steps-staging`, `-dlq`), R2 bucket (`terratrace-forest-staging`, APAC, private: no r2.dev URL, no custom domain; reached only through the `TILES` binding) and Durable Object namespaces. It also has Workers Logs at 100 % sampling. Every route except `/api/health` requires `Authorization: Bearer <TT_API_TOKEN>`, and fails closed (503) if the token secret is missing.

```sh
wrangler login                                   # once (browser), or CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID
node scripts/staging_deploy.mjs                  # PLAN: read-only checks, lists what --apply would do
node scripts/staging_deploy.mjs --apply          # create Queues + bucket, build, deploy, set secrets (stdin, never printed)
node scripts/staging_e2e.mjs --redeploy          # real SV run on Cloudflare + tiles, errors, cancel, redeploy mid-run, CPU via wrangler tail
node scripts/staging_deploy.mjs --redeploy-only --no-warmup   # optional: CPU comparison without the start-up warm-up
```

### Staging-only test hooks

Some checks cannot be triggered from outside a deployed Worker: duplicate Queue deliveries, and a transient Earth Engine failure followed by a retry. Staging therefore has two hooks. Both sit behind the access token.

| Route | Effect |
|---|---|
| `POST /api/jobs/:id/_test {"transientFaults": n, "duplicates": k}` | The next n (≤ 5) Earth Engine attempts of the job fail with an injected 503, and Earth Engine is not called. Also sends k (≤ 10) extra copies of the job's current Queue message. |
| `GET /api/jobs/:id/events` | The job's event log. |

They exist only when BOTH of these hold:

1. **The bundle is built with `scripts/build.mjs --staging`.** `staging_deploy.mjs` and `npm test` do this. Every other build sets `__TT_TEST_HOOKS__ = false`, so esbuild removes the hook code.
2. **`TT_ENABLE_TEST_HOOKS=1` is set.** Only `env.staging` and `env.staging-no-r2` set it; the top-level (production) config does not.

`tests/hooks.test.mjs` builds the production bundle, runs it WITH `TT_ENABLE_TEST_HOOKS=1`, and checks that the routes answer 405, the Durable Object hook returns null, and no message is sent. Production must be deployed from a plain `node scripts/build.mjs` build, never from `--staging`.

Staging without R2: `--no-r2` deploys `env.staging-no-r2`, which is the same Worker without the R2 binding. Tiles are then served uncached (`x-tt-tile-cache: bypass`). Deploying `env.staging` (no flag) adds the binding to the same Worker and keeps all Durable Object state.

Tile cache states (`x-tt-tile-cache`): `hit` (served from R2, no Earth Engine call), `miss` (fetched from Earth Engine, stored), `unstored` (fetched, but the R2 write failed; served anyway), `bypass` (no R2 binding). R2 is only a cache: a failed R2 read counts as a miss, a failed write never fails the tile; both are logged (`op: r2.get` / `r2.put`). `staging_deploy.mjs` refuses to deploy if the bucket has an r2.dev URL or a custom domain. `tests/config.test.mjs` pins the binding and bucket names and checks that the top-level (production) config is unchanged.

The access token and the staging URL are kept outside the repository, in `%LOCALAPPDATA%\TerraTrace\forest-staging\`.

## Measured (this PC; see the milestone report for details)

- Per-step CPU at budget 3, Silent Valley plus 1984–2025 (84 steps), in ms:
  - warm: p50 0.98, p95 1.86, max 2.42
  - first request after the start-up warm-up: p50 1.98, p95 3.26, max 4.85
  - pure cold (no warm-up): p50 5.00, p95 7.46, max 9.45
- Silent Valley 2018–2025: 35 step messages (4 EE requests, 31 local), 16 layer messages, DO database 76 KB, longest EE request 7.8 s.

## Limitations

- Local workerd does not enforce `limits.cpuMs`. The CPU figures are Node proxies on this machine, not Cloudflare measurements.
- Not ported from `services/tiles.py`: the per-IP tile rate limit. Single-flight map creation applies per area DO; tile fetches themselves are not single-flight across isolates.
- Tiles keep the Python backend's `image/png` content type for every layer (see Tiles above).

## Backend integration (the browser never talks to the Worker)

The FastAPI backend can use this Worker as its Forest Change engine (`backend/app/providers/forest_worker.py`). The browser
API does not change: the frontend keeps calling `/api/analysis-jobs`, `/api/analysis-jobs/{id}` (poll), `/cancel`,
`/api/analysis-result`, and the `/api/tiles/...` templates in the result.

| Backend setting (server-side only) | Value |
|---|---|
| `TT_FOREST_WORKER_URL` | the Worker origin, `https://…workers.dev` (https only, no path) |
| `TT_FOREST_WORKER_TOKEN` | the Worker's `TT_API_TOKEN` — a **secret** (Render: Environment → secret); never a `VITE_*` variable |

Worker mode is used only when **both** are set; otherwise the backend runs the analysis on Earth Engine itself, as before.
In Worker mode:

- **Analysis jobs.** The backend creates one Worker job for each backend job, maps Worker steps to the existing public stages, and passes on cancellation and its 300 s budget (the Worker job is cancelled too). It returns the Worker's result document, which is the same document the Python provider returns (parity-tested). Envelope, result caching and rate limits are unchanged. A Worker that cannot be reached gives `UNAVAILABLE / service_unavailable` (retryable).
- **Forest tiles** (`imagery`, `forest`, `change`, `ndvi_change`) are handled in this order:
  1. The backend's own tile cache.
  2. The client's tile rate limit, the same as before.
  3. The Worker's R2-cached tile.
  4. If the Worker has no such layer (404, for an area never analysed there), the backend's Earth Engine path as before.
- **The token** is sent only in the `Authorization` header from the backend to the Worker. It is not in `repr(settings)`, in logs, in exceptions, in responses or in the frontend bundle. `tests/test_forest_worker.py` and `scripts/proxy_e2e.mjs` check this.

Staging and production stay separate. Each backend deployment has its own `TT_FOREST_WORKER_URL`/`TOKEN` (the staging Worker for a staging backend), and each frontend build has its own `VITE_API_URL` (its backend). The frontend never names a Worker.

`node scripts/proxy_e2e.mjs --backend http://127.0.0.1:8002 --backend-log <log> --tile z/x/y` runs the whole path end to end against a local backend in Worker mode (start the backend with an empty `TT_CACHE_DIR`, and pick a tile not yet in R2): the analysis, the Python-identical result, tile MISS through the backend then R2 HIT at the Worker, cancellation, CORS, token leakage, and Worker CPU. The backend keeps the last 512 tiles in memory, so deleting its disk file does not send it back to the Worker: to see the backend→Worker R2 HIT, restart the backend with an empty cache and request a tile that is already in R2 while `wrangler tail` runs (one Worker invocation, 200, sub-second wall time).
