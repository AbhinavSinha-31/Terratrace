"""Durable results (app/services/durable_store.py + the Worker's /api/store): computed documents survive a restart that
empties the local cache (Render free plan), without recomputing and without ever serving a corrupt, foreign-method or
non-deterministic document. The Worker store is an in-memory fake with the Worker's integrity rules; no network, no
Earth Engine."""

import hashlib
import json
import re
import time
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
from fastapi.testclient import TestClient

from app.main import app
from app.providers import forest_worker
from app.services import analysis, context, durable_store, featured, imagery
from app.services import science as sc

TOKEN = "test-worker-token-" + "s" * 30
URL = "https://forest-worker.example.workers.dev"
MV = sc.METHOD_VERSION
AID, B, C = "silent-valley", 2018, 2025
client = TestClient(app, raise_server_exceptions=False)
VERSION_FIELD = {"results": "method_version", "history": "method_version", "availability": "method_version", "context": "context_version"}


class FakeStore:
    """The Worker document store: bearer auth, SHA-256 verified on write and returned on read, key must end with the
    document's version (the Worker's rule). `objects[(ns, key)] = [body, meta]`; tests can corrupt a body in place."""

    def __init__(self):
        self.objects: dict[tuple[str, str], list] = {}
        self.requests: list[httpx.Request] = []
        self.down = False
        self.status_override: int | None = None

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if request.headers.get("authorization") != f"Bearer {TOKEN}":
            return httpx.Response(401, json={"error": {"code": "unauthorized"}})
        if self.down:
            return httpx.Response(503, json={"error": {"code": "store_unavailable"}})
        m = re.fullmatch(r"/api/store/([a-z]+)/([^/]+)", request.url.path)
        assert m, request.url.path
        ns, key = m.groups()
        if request.method == "PUT":
            body = request.content
            if hashlib.sha256(body).hexdigest() != request.headers.get("x-tt-sha256"):
                return httpx.Response(422, json={"error": {"code": "integrity_mismatch"}})
            doc = json.loads(body)
            assert key.endswith("-" + doc[VERSION_FIELD[ns]]), "the Worker refuses a key that does not carry the document's version"
            if ns != "context":
                assert doc["method_version"] == MV
            if ns == "results":
                assert doc["status"] in ("READY", "UNAVAILABLE", "INVALID_ANALYSIS") and not doc.get("diagnostic")
            meta = {h: request.headers.get(h) for h in ("x-tt-producer", "x-tt-engine", "x-tt-computed-at", "x-tt-source-commit")}
            meta["x-tt-sha256"] = request.headers["x-tt-sha256"]
            meta["x-tt-stored-at"] = "2027-01-02T10:00:00.000Z"
            same = (ns, key) in self.objects and self.objects[(ns, key)][0] == body
            self.objects[(ns, key)] = [body, meta]
            return httpx.Response(200 if same else 201, json={"stored": True})
        if self.status_override:
            return httpx.Response(self.status_override, json={"error": {"code": "store_corrupt"}})
        if (ns, key) not in self.objects:
            return httpx.Response(404, json={"error": {"code": "not_found"}})
        body, meta = self.objects[(ns, key)]
        return httpx.Response(200, content=body, headers={"content-type": "application/json",
                                                           **{k: v for k, v in meta.items() if v}})

    def gets(self, ns=None):
        return [r for r in self.requests if r.method == "GET" and (ns is None or f"/api/store/{ns}/" in r.url.path)]

    def puts(self, ns=None):
        return [r for r in self.requests if r.method == "PUT" and (ns is None or f"/api/store/{ns}/" in r.url.path)]


RESULT = {"status": "READY", "reasonCode": None, "reason": None, "quality": {"method_version": MV, "issues": []},
          "summary": {"aoi": {"id": AID}, "kpis": {"baseline_year": B, "latest_year": C, "gross_loss_ha": 12.0, "gross_gain_ha": 3.0,
                                                "net_change_ha": -9.0, "total_loss_ha": 12.0, "total_gain_ha": 3.0}, "years": []},
          "events": {"type": "FeatureCollection", "features": [{"id": "TT-SV-2025-01", "properties": {"area_ha": 4.5}}]},
          "layers": {"imagery": []}}
CONTEXT = {"context_version": context.CONTEXT_VERSION, "aoi_id": AID, "measured_at": "2027-01-01T00:00:00Z"}


def wipe_local():
    """What a Render restart does: every in-memory cache and every local cache file is gone."""
    analysis._results.clear()
    analysis._history.clear()
    analysis._active.clear()
    imagery._availability.clear()
    context._memory.clear()
    context._failures.clear()
    for d in (analysis.RESULTS, imagery.CACHE, context.CACHE):
        for f in list(d.glob("*.json")) if d.exists() else []:
            f.unlink()
    durable_store.reset()


@pytest.fixture
def store(monkeypatch):
    fake = FakeStore()
    monkeypatch.setattr(forest_worker, "settings", SimpleNamespace(forest_worker_url=URL, forest_worker_token=TOKEN))
    monkeypatch.setattr(durable_store, "settings", SimpleNamespace(result_store="worker"))
    monkeypatch.setattr(durable_store, "_transport", httpx.MockTransport(fake.handler))
    monkeypatch.setattr(analysis.ee_provider, "status", lambda: ("ready", None))
    monkeypatch.setattr(analysis.ee_provider, "analyze", lambda *a, **k: pytest.fail("Worker mode never computes on Earth Engine"))
    monkeypatch.setattr(context.P.provider, "area_context", lambda g: pytest.fail("the stored context is never measured again"))
    wipe_local()
    yield fake
    durable_store.flush(5)
    wipe_local()


@pytest.fixture
def worker_compute(monkeypatch):
    calls = []

    def analyze(aoi, aid, name, b, c, *, deadline=None, on_stage=None, cancelled=None, scope="window"):
        calls.append((aid, b, c, scope))
        return json.loads(json.dumps(RESULT))

    monkeypatch.setattr(forest_worker.client, "analyze", analyze)
    return calls


def poll(job_id, timeout=10.0):
    t0 = time.time()
    while time.time() - t0 < timeout:
        j = client.get(f"/api/analysis-jobs/{job_id}").json()
        if j["status"] not in ("QUEUED", "PROCESSING"):
            return j
        time.sleep(0.02)
    raise AssertionError("job did not finish")


def compute_once(store):
    """One real job run (Worker compute stubbed) with the area context already measured, then background writes done."""
    context._memory[AID] = dict(CONTEXT)
    j = poll(client.post("/api/analysis-jobs", json={"aoi_id": AID, "baseline": B, "comparison": C}).json()["job_id"])
    assert j["status"] == "READY"
    durable_store.flush(5)
    return j


# ---------------------------------------------------------------------------------------------------- persistence
def test_a_computed_result_is_stored_with_integrity_and_provenance(store, worker_compute, monkeypatch):
    monkeypatch.setenv("RENDER_GIT_COMMIT", "82d3529abcdef0123456789abcdef0123456789a")
    compute_once(store)
    key = analysis._key(AID, B, C)
    (put,) = store.puts("results")
    assert put.url.path == f"/api/store/results/{key}" and key.endswith(f"-{MV}")
    body, meta = store.objects[("results", key)]
    assert meta["x-tt-sha256"] == hashlib.sha256(body).hexdigest()
    assert meta["x-tt-producer"] == "terratrace-backend" and meta["x-tt-engine"] == "worker"
    assert meta["x-tt-source-commit"] == "82d3529abcdef0123456789abcdef0123456789a"
    assert re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", meta["x-tt-computed-at"])
    # The stored bytes are exactly the local result document (same fields, method version, geometry).
    local = json.loads((analysis.RESULTS / f"{key}.json").read_text(encoding="utf-8"))
    assert json.loads(body) == local and local["method_version"] == MV and local["summary"]["kpis"]["gross_loss_ha"] == 12.0
    assert worker_compute == [(AID, B, C, "window")]


def test_after_a_restart_the_stored_result_is_served_without_recomputing_or_reuploading(store, worker_compute, monkeypatch):
    compute_once(store)
    key = analysis._key(AID, B, C)
    computed_at = store.objects[("results", key)][1]["x-tt-computed-at"]
    context._memory.clear()
    durable_store.put("context", f"{AID}-{context.CONTEXT_VERSION}", dict(CONTEXT), engine="python")
    durable_store.flush(5)
    puts_before = len(store.puts())

    wipe_local()   # the service restarts: local disk and memory are empty
    monkeypatch.setattr(forest_worker.client, "analyze", lambda *a, **k: pytest.fail("a stored result is never recomputed"))

    st = analysis.stored_status(AID, B, C)
    assert st["status"] == "READY" and st["kpis"]["event_count"] == 1 and st["kpis"]["event_area_ha"] == 4.5
    # Provenance: stored_at is the time it was COMPUTED, not the time it was restored.
    assert st["stored_at"] == computed_at.replace("Z", "+00:00")
    # The job API answers at once from the restored result (fast path: result + context restored).
    j = client.post("/api/analysis-jobs", json={"aoi_id": AID, "baseline": B, "comparison": C}).json()
    j = poll(j["job_id"])
    assert j["status"] == "READY" and j["result"]["summary"]["kpis"]["gross_loss_ha"] == 12.0
    durable_store.flush(5)
    assert len(store.puts()) == puts_before, "restored documents are never uploaded again"
    # Compatibility: the restored local file is the same document the previous process wrote.
    assert json.loads((analysis.RESULTS / f"{key}.json").read_text(encoding="utf-8")) == json.loads(store.objects[("results", key)][0])


def test_the_featured_summary_reads_the_stored_result_after_a_restart(store, worker_compute, monkeypatch):
    b, c = featured.default_window(AID)
    context._memory[AID] = dict(CONTEXT)
    poll(client.post("/api/analysis-jobs", json={"aoi_id": AID, "baseline": b, "comparison": c}).json()["job_id"])
    durable_store.flush(5)
    wipe_local()
    items = {i["id"]: i for i in client.get("/api/featured/summary").json()["items"]}
    assert items[AID]["status"] == "READY" and items[AID]["window"] == [b, c]
    assert items[AID]["kpis"]["event_area_ha"] == 4.5


# ---------------------------------------------------------------------------------------------------- retrieval failures
def test_a_missing_object_is_not_run_and_the_miss_is_remembered(store):
    assert analysis.stored_status(AID, B, C)["status"] == "NOT_RUN"
    assert analysis.stored_status(AID, B, C)["status"] == "NOT_RUN"
    assert len(store.gets("results")) == 1, "a miss is not asked for again within MISS_TTL_S"
    assert not (analysis.RESULTS / f"{analysis._key(AID, B, C)}.json").exists()


def test_a_write_clears_a_remembered_miss(store, worker_compute):
    assert analysis.stored_status(AID, B, C)["status"] == "NOT_RUN"
    compute_once(store)
    wipe_local()
    assert analysis.stored_status(AID, B, C)["status"] == "READY"


def test_a_corrupted_object_is_never_served(store, worker_compute, caplog):
    compute_once(store)
    key = analysis._key(AID, B, C)
    body = store.objects[("results", key)][0]
    store.objects[("results", key)][0] = body.replace(b'"gross_loss_ha": 12.0', b'"gross_loss_ha": 99.0')   # bytes altered
    wipe_local()
    assert analysis.stored_status(AID, B, C)["status"] == "NOT_RUN"
    assert not (analysis.RESULTS / f"{key}.json").exists()
    assert "SHA-256 mismatch" in caplog.text


def test_a_truncated_object_is_never_served(store, worker_compute):
    compute_once(store)
    key = analysis._key(AID, B, C)
    body = store.objects[("results", key)][0][:-40]
    store.objects[("results", key)] = [body, {**store.objects[("results", key)][1], "x-tt-sha256": hashlib.sha256(body).hexdigest()}]
    wipe_local()
    assert analysis.stored_status(AID, B, C)["status"] == "NOT_RUN"


def test_the_workers_corrupt_answer_is_a_miss(store):
    store.status_override = 409   # the Worker found the object corrupt (and kept it for inspection)
    assert analysis.stored_status(AID, B, C)["status"] == "NOT_RUN"


def test_a_stored_result_of_another_method_is_discarded(store):
    key = analysis._key(AID, B, C)
    old = {**RESULT, "method_version": "tt-ee-0.9", "geometry": {}}
    body = json.dumps(old).encode()
    store.objects[("results", key)] = [body, {"x-tt-sha256": hashlib.sha256(body).hexdigest()}]
    assert analysis.stored_status(AID, B, C)["status"] == "NOT_RUN"
    assert not (analysis.RESULTS / f"{key}.json").exists(), "a foreign-method document is deleted from the local cache"


def test_a_store_that_is_down_never_fails_or_blocks_an_analysis(store, worker_compute, caplog):
    store.down = True
    j = compute_once(store)
    assert j["result"]["summary"]["kpis"]["gross_loss_ha"] == 12.0
    assert (analysis.RESULTS / f"{analysis._key(AID, B, C)}.json").exists()
    assert store.objects == {} and "Store write results" in caplog.text
    assert TOKEN not in caplog.text


def test_non_deterministic_outcomes_are_never_stored(store, monkeypatch):
    def failing(*a, **k):
        return {**RESULT, "status": "ERROR", "reasonCode": "analysis_timeout"}

    monkeypatch.setattr(forest_worker.client, "analyze", failing)
    context._memory[AID] = dict(CONTEXT)
    poll(client.post("/api/analysis-jobs", json={"aoi_id": AID, "baseline": B, "comparison": C}).json()["job_id"])
    monkeypatch.setattr(forest_worker.client, "analyze", lambda *a, **k: {**RESULT, "diagnostic": {"step": "x"}})
    poll(client.post("/api/analysis-jobs", json={"aoi_id": AID, "baseline": B, "comparison": 2024}).json()["job_id"])
    durable_store.flush(5)
    assert store.puts("results") == []


# ---------------------------------------------------------------------------------------------------- switches
def test_off_switch_and_unconfigured_worker_send_nothing(store, worker_compute, monkeypatch):
    monkeypatch.setattr(durable_store, "settings", SimpleNamespace(result_store="off"))
    compute_once(store)
    assert analysis.stored_status(AID, B, 2024)["status"] == "NOT_RUN"
    monkeypatch.setattr(durable_store, "settings", SimpleNamespace(result_store="worker"))
    monkeypatch.setattr(forest_worker, "settings", SimpleNamespace(forest_worker_url=None, forest_worker_token=None))
    assert durable_store.enabled() is False and durable_store.get("results", "x-" + MV) is None
    assert durable_store.put("results", "x-" + MV, RESULT, engine="python") is None
    assert store.requests == []


def test_the_setting_parses_only_off_as_off():
    import os
    import subprocess
    import sys
    for raw, want in (("off", "off"), (" OFF ", "off"), ("worker", "worker"), ("", "worker"), ("anything", "worker")):
        out = subprocess.run([sys.executable, "-c", "from app.config import settings; print(settings.result_store)"],
                             cwd=Path(__file__).resolve().parents[1], env={**os.environ, "TT_RESULT_STORE": raw},
                             capture_output=True, text=True, timeout=60)
        assert out.stdout.strip() == want, (raw, out.stderr[-500:])


def test_an_invalid_key_is_refused_locally_without_a_request(store):
    assert durable_store.get("results", "../tiles/x") is None
    assert durable_store.get("results", "UPPER") is None
    assert durable_store.put("nope", "a-" + MV, RESULT, engine="python") is None
    assert store.requests == []


# ---------------------------------------------------------------------------------------------------- other documents
def test_history_round_trip(store, monkeypatch):
    raw = {"years": [2016, 2017], "periods": [], "history": [{"year": 2016}], "quality_years": []}
    monkeypatch.setattr(forest_worker.client, "analyze", lambda *a, **k: dict(raw))
    key = analysis._history_key(AID, B, C)
    doc = analysis._compute_history(AID, analysis.aoi_doc(AID), B, C, key)
    durable_store.flush(5)
    assert store.objects[("history", key)][1]["x-tt-engine"] == "worker"
    wipe_local()
    monkeypatch.setattr(forest_worker.client, "analyze", lambda *a, **k: pytest.fail("never recomputed"))
    assert analysis._load_history(key) == doc


def test_context_round_trip(store, monkeypatch):
    measured = {"context_version": context.CONTEXT_VERSION, "aoi_id": AID, "forest": {"share": 0.5}}
    monkeypatch.setattr(context.P.provider, "area_context", lambda g: {"raw": True})
    monkeypatch.setattr(context, "parse", lambda raw: dict(measured))
    context.ensure(AID, analysis.aoi_doc(AID)["geometry"])
    durable_store.flush(5)
    key = f"{AID}-{context.CONTEXT_VERSION}"
    assert store.objects[("context", key)][1]["x-tt-engine"] == "python"
    wipe_local()
    monkeypatch.setattr(context.P.provider, "area_context", lambda g: pytest.fail("the stored context is never measured again"))
    restored = context.cached(AID)
    assert restored is not None and restored["forest"] == {"share": 0.5}
    assert context._path(AID).exists()


def test_a_context_of_another_version_is_ignored(store):
    key = f"{AID}-{context.CONTEXT_VERSION}"
    body = json.dumps({"context_version": "ctx-1-old", "aoi_id": AID}).encode()
    store.objects[("context", key)] = [body, {"x-tt-sha256": hashlib.sha256(body).hexdigest()}]
    assert context.cached(AID) is None


def test_availability_round_trip(store):
    years = imagery.candidate_years()
    key = imagery._cache_key(AID, years)
    doc = {"aoi_id": AID, "method_version": MV, "years": [{"year": y, "analysable": True} for y in years]}
    imagery._save(key, doc)
    durable_store.flush(5)
    wipe_local()
    assert imagery._load(key) == doc
    assert (imagery.CACHE / f"{key}.json").exists()


# ---------------------------------------------------------------------------------------------------- event loop
@pytest.fixture
def slow_store(store, monkeypatch):
    """A store that takes 0.5 s to answer (the Worker or R2 being slow)."""
    def handler(request):
        time.sleep(0.5)
        return store.handler(request)

    monkeypatch.setattr(durable_store, "_transport", httpx.MockTransport(handler))
    monkeypatch.setattr(analysis, "_service_unavailable", lambda: True)   # stop right after the cache lookup
    monkeypatch.setattr(imagery, "_service_unavailable", lambda: True)
    return store


def _loop_ticks_during(coro_factory) -> int:
    """How many 20 ms ticks another coroutine gets while `coro_factory()` runs (a blocked loop gets ~0)."""
    import asyncio

    async def main():
        ticks = 0
        task = asyncio.ensure_future(coro_factory())
        while not task.done():
            await asyncio.sleep(0.02)
            ticks += 1
        try:
            await task
        except Exception:  # noqa: BLE001 — the outcome is not under test here, only the loop
            pass
        return ticks

    return asyncio.run(main())


def test_a_slow_store_never_blocks_the_event_loop_for_history(slow_store):
    assert _loop_ticks_during(lambda: analysis.history(AID, B, C)) >= 10
    assert slow_store.gets("history"), "the store was consulted"


def test_a_slow_store_never_blocks_the_event_loop_for_availability(slow_store):
    assert _loop_ticks_during(lambda: imagery.availability(AID)) >= 10
    assert slow_store.gets("availability")


def test_a_slow_store_never_blocks_the_event_loop_for_a_run(slow_store):
    context._memory[AID] = dict(CONTEXT)
    assert _loop_ticks_during(lambda: analysis.run(AID, B, C)) >= 10
    assert slow_store.gets("results")


# ---------------------------------------------------------------------------------------------------- compatibility
def test_every_backend_key_is_a_valid_worker_store_key():
    js = (Path(__file__).resolve().parents[2] / "cloudflare" / "forest-worker" / "src" / "store.js").read_text(encoding="utf-8")
    js_key = re.search(r"const KEY = /(.+)/;", js).group(1)
    assert js_key == durable_store.KEY.pattern, "the backend and the Worker accept the same keys"
    assert set(re.findall(r"^  (\w+): \{ version", js, re.M)) == set(durable_store.NAMESPACES)
    ids = featured.featured_ids() + ["aoi-0123456789ab"]
    keys = [k for aid in ids for k in (analysis._key(aid, 1984, 2025), analysis._history_key(aid, 1984, 2015),
                                       f"{aid}-{context.CONTEXT_VERSION}", imagery._cache_key(aid, imagery.candidate_years()))]
    assert all(durable_store.KEY.fullmatch(k) for k in keys), [k for k in keys if not durable_store.KEY.fullmatch(k)]
