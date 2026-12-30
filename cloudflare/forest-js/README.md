# forest-js — Forest Change Analysis in JavaScript (Cloudflare Workers Free POC)

This is a JavaScript port of TerraTrace's Forest Change Analysis. It covers the Earth Engine request building in `provider.analyze()` and the post-processing in `science.py`, written as resumable steps for Cloudflare Workers and Queues. **The Python implementation in `backend/` is the scientific source of truth and is not modified.** Every claim below is checked against it.

Status: in production behind the TerraTrace backend, run by `../forest-worker` (Cloudflare Worker `terratrace-forest-worker`). The Python backend remains the reference: every change here must keep `npm run parity`, `npm run parity:split` and `npm run parity:tiles` byte-identical.

## Layout

| Path | What it is |
|---|---|
| `src/py.js` | Python-exact numerics: `round()` (ties-to-even on the exact binary value), `.nf` / `+.1f` / `.0%` / `,.0f` formatting, and CPython 3.14 `sum()` (Neumaier compensated summation). |
| `src/ee/serializer.js` | Port of `ee/serializer.py`: compound encoding, structural dedup, and `_ExpressionOptimizer`. Its staged section (`packScope`, `resumeScope`, `addUses`, `numberExpression`, `emitValues`) builds one request over several invocations from a compact packed scope, with incremental reference counts, and emits the wire text in bounded chunks. |
| `src/ee/pyjson.js` | `pyDumps` = Python `json.dumps` byte for byte, which is what the Python client sends on the wire. |
| `src/ee/graph.js` | The subset of the EE client object model that the forest pipeline uses, with Python's argument promotion. |
| `src/forest/science.js` | Port of the `science.py` functions used by forest change, including the `METHOD` text. |
| `src/forest/geometry.js` | Port of `validate_aoi`. |
| `src/forest/graphs.js` | Composites, the change rule, and every request graph. |
| `src/forest/pipeline.js` | `analyze()` as pure steps over JSON state: `begin(input)`, then `advance(state, outcome)`. With `splitBuild`, every request is assembled in budgeted stages (discover → parts → root → number → emit). |
| `src/forest/layers.js` | The map layers of `services/tiles.py` / `provider._render` (imagery, forest, change, ndvi_change), their visualisation parameters, the exact `getMapId` request body, the tile route rules and the R2 cache key. |
| `src/warmup.js`, `src/warmup_input.json` | Isolate start-up warm-up: one full staged synthetic analysis (case 02 outcomes, result discarded) and one map-layer body of each kind, so the first real step or layer build runs at warm speed (about 75 ms at start-up on this PC). `scripts/make_warmup.mjs` regenerates the input. |
| `parity/py_replay.py` | Runs the unchanged Python `analyze()` offline, records every expression, its wire SHA-256, and the result. |
| `parity/run_parity.mjs` | Drives the JS pipeline with Python's EE outcomes, compares canonical JSON, wire bytes, and the final result. |
| `parity/fixture_recompute.py`, `parity/compare_fixtures.mjs` | Post-processing check against the trusted historical results in `backend/.cache/results` (read-only). |
| `tests/` | `node:test` suites. `tests/gen_py_fixtures.py` generates the golden values from the Python code. |
| `parity/py_tiles.py`, `parity/run_tiles.mjs`, `parity/tile_cases/` | Records the Python backend's `getMapId` bodies offline and compares the JS bodies byte for byte (22 Silent Valley layers). |
| `bench/steps.mjs` | Per-step CPU of the staged pipeline: warm, pure cold (fresh process), second run, and warmed (after the start-up warm-up), with p50 / p95 / max. |
| `bench/cpu.mjs` | The one-pass baseline (before staged assembly), kept for comparison. |

## Step model (for Queues)

```
begin(input)                        → { state, request | local }
advance(state, null)                → { state, local, wirePart? }    CPU-only step (staged assembly), no EE call
                                    → { state, request: {label, wireParts: true}, wirePart }   last stage: the request is complete
advance(state, {ok, value|error})   → …                               the outcome of the request just sent
…                                   → { state, result }              done (READY / INVALID_ANALYSIS / UNAVAILABLE / HISTORY)
```

`input = { geometry, analysisId, name, baselineYear, comparisonYear, scope: "window"|"history", today: "YYYY-MM-DD", splitBuild?, compsPerStep? }`.

One-pass mode (no `splitBuild`) returns `request.wire` = `pyDumps(expression)`. With `splitBuild: true` (what the Worker uses; `compsPerStep` = cost-unit budget per step, default 3), every request is assembled over CPU-only steps and its body arrives as `wirePart` strings: the request body is `joinWire(parts)` (`{"expression": <that>}`), byte-identical to Python's. The request text is never part of the state: the caller stores the parts (the Worker keeps them in Durable Object SQLite). Measured state: 74 KB for Silent Valley 2018–2025, 124 KB maximum for 1984–2025 (42 years). Queue messages carry only `{ jobId, version }`.

## Running

Requires Node ≥ 20 and the backend virtualenv (`backend/.venv`). Commands run from this folder; `$PY` = `backend/.venv/Scripts/python.exe`, `$BACKEND` = the backend folder.

```sh
# 1. one-time: EE algorithm metadata cache (one read-only metadata request, user credentials)
#    → parity/.cache/ee_algorithms.json (py_replay.py --live also refreshes it)
# 2. record the Python side of every parity case (offline; no Earth Engine calls)
for c in parity/cases/*.json; do $PY -I parity/py_replay.py --backend $BACKEND --case $c --out parity/out/$(basename $c .json) --algorithms parity/.cache/ee_algorithms.json; done
# 3. golden unit-test fixtures (deterministic seed)
$PY -I tests/gen_py_fixtures.py --backend $BACKEND --algorithms parity/.cache/ee_algorithms.json
# 4. checks
npm test                                   # unit + parity + resumability + staged-assembly tests
npm run parity                             # one-pass parity → parity/out/parity_report.json
npm run parity:split                       # staged parity at budget 3 (node parity/run_parity.mjs --split N for others)
$PY -I parity/py_tiles.py --backend $BACKEND --case parity/tile_cases/sv-layers.json --algorithms parity/.cache/ee_algorithms.json --out parity/out/tiles-sv
npm run parity:tiles                       # map-layer bodies vs Python
$PY -I parity/fixture_recompute.py --backend $BACKEND --results $BACKEND/.cache/results --out parity/out/fixtures/py_recompute.json
node parity/compare_fixtures.mjs $BACKEND/.cache/results
npm run bench                              # node bench/steps.mjs --split 3 --reps 5 [--json out.json] [case …]
npm run bench:onepass                      # one-pass baseline
```

`tests/fixtures/` (about 18 MB) and `parity/out/` are generated and git-ignored. Regenerate them with steps 2–3.

## Known limitations

- **Scope.** Only `provider.analyze()` and the science functions it uses are ported. These are not ported:
  - diagnostic modes (`diag`). Map tiles: the layer definitions and request bodies are here (`src/forest/layers.js`); the tile endpoint, map-id cache and R2 tile cache are in `../forest-worker`
  - the job envelope, area context, open water, `upgrade_result` / `withhold_proxy` / `cautions` (service layer)
  - caching and persistence
  - the parallel-request path (`EE_PARALLEL_REQUESTS > 1`); the default merged path and its memory-limit fallback are ported
- **Geometry.** Only Polygon and MultiPolygon without `crs`, `geodesic` or `evenOdd`. Anything else throws rather than diverging.
- **AOI area.** `math.sin` (C runtime) and V8's `Math.sin` can differ by 1 ulp. Because the ring sum cancels heavily, `area_m2` can differ in the last bits: 354/400 random polygons were bit-identical, with a worst relative difference of 1.1e-13. Displayed hectares never differed. Other transcendental functions (`log10` in severity) matched on every tested value.
- **Number spelling in results.** Python results write floats as `1.0`; JS writes `1`. JSON consumers cannot tell them apart, and `-0.0` is preserved in values. Expressions sent to EE are byte-identical: floats are tracked with `PyFloat`.
- **Integer-like dict keys** of different digit lengths in a request dictionary throw instead of risking a different key order. The forest graphs never produce them.
- **`sum()`** reproduces CPython 3.14 for float items. A leading run of Python ints would be summed exactly by CPython first; no call site has that.
- **`-0.0` in results.** Preserved in the JS values; a result stored as JSON text by `JSON.stringify` would write `0`. No recorded result contains `-0.0`.
- **CPU figures are from this PC**, not from Cloudflare hardware. "Cold" is a fresh Node process per step (wall time of the synchronous step), a proxy for a first-request isolate. Workers' own start-up CPU accounting is not documented.
