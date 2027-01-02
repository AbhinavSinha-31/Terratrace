"""Forest Change through the Cloudflare Worker (app/providers/forest_worker.py): off unless configured; the job runner
and the forest tile route use it with unchanged public behaviour; cancellation and the deadline reach the Worker job;
Worker failures map to the existing public codes; the bearer token never leaves the server side.
The Worker is replaced by an in-memory fake (httpx.MockTransport); no network."""

import json
import os
import tempfile
import threading
import time
from pathlib import Path
from types import SimpleNamespace

_tmp = tempfile.mkdtemp(prefix="tt-test-")
os.environ.setdefault("TT_CACHE_DIR", _tmp)
os.environ.setdefault("EARTHENGINE_CREDENTIALS", str(Path(_tmp) / "no-ee"))
os.environ.setdefault("TT_GEOCODER", "off")

import httpx  # noqa: E402
import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from app.api import routes  # noqa: E402
from app.config import settings  # noqa: E402
from app.main import app  # noqa: E402
from app.providers import forest_worker  # noqa: E402
from app.providers.earth_engine.provider import EarthEngineError  # noqa: E402
from app.services import analysis, tiles  # noqa: E402
from app.services.geometry import AoiError  # noqa: E402

TOKEN = "test-worker-token-" + "x" * 30
URL = "https://forest-worker.example.workers.dev"
client = TestClient(app, raise_server_exceptions=False)
AOI = SimpleNamespace(geometry={"type": "Polygon", "coordinates": [[[76.4, 11.1], [76.5, 11.1], [76.5, 11.2], [76.4, 11.1]]]})
RESULT = {"status": "READY", "reasonCode": None, "reason": None, "quality": {"method_version": "x", "issues": []},
          "summary": {"aoi": {"id": "silent-valley"}, "kpis": {"total_loss_ha": 2.5}}, "events": {"type": "FeatureCollection", "features": []},
          "layers": {"imagery": []}}
STEPS = ["scene_metadata [getInfo #1]", "assemble merged: parts comp:2018", "coverage+observation_medians [getInfo #2, 1 request]",
         "transitions skipping an unusable year [getInfo #3, 1 pair(s)]", "change_detection+vectorize+event_stats+persistence+hansen [getInfo #4]"]


@pytest.fixture
def configured(monkeypatch):
    monkeypatch.setattr(forest_worker, "settings", SimpleNamespace(forest_worker_url=URL, forest_worker_token=TOKEN))


class FakeWorker:
    """The Worker job API: POST → job; each status read advances one step; READY → result."""

    def __init__(self, steps=STEPS, final="READY", error=None, submit_status=202):
        self.steps, self.final, self.error, self.submit_status = list(steps), final, error, submit_status
        self.requests, self.cancelled, self.reads = [], False, 0

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        p = request.url.path
        if request.method == "POST" and p == forest_worker.JOB_PATH:
            if self.submit_status != 202:
                return httpx.Response(self.submit_status, json={"error": {"code": "invalid_aoi", "message": "Not a polygon."}})
            return httpx.Response(202, json={"jobId": "j-1", "status": "QUEUED"})
        if request.method == "POST" and p.endswith("/cancel"):
            self.cancelled = True
            return httpx.Response(200, json={"jobId": "j-1", "status": "CANCELLED"})
        if request.method == "GET" and p == "/api/jobs/j-1":
            if self.cancelled:
                return httpx.Response(200, json={"status": "CANCELLED", "step": None})
            if self.reads < len(self.steps):
                self.reads += 1
                return httpx.Response(200, json={"status": "RUNNING", "step": self.steps[self.reads - 1]})
            return httpx.Response(200, json={"status": self.final, "step": None, "error": self.error})
        if request.method == "GET" and p == "/api/jobs/j-1/result":
            return httpx.Response(200, content=json.dumps(RESULT).encode())
        return httpx.Response(404, json={"error": {"code": "not_found"}})

    def client(self, clock=time.monotonic):
        return forest_worker.WorkerClient(transport=httpx.MockTransport(self.handler), sleep=lambda s: None, clock=clock)


# ------------------------------------------------------------------------------------------------- configuration
def test_off_unless_both_url_and_token_are_set(monkeypatch):
    for url, token in ((None, None), (URL, None), (None, TOKEN), ("http://forest-worker.example.com", TOKEN), (URL + "/path", TOKEN)):
        monkeypatch.setattr(forest_worker, "settings", SimpleNamespace(forest_worker_url=url, forest_worker_token=token))
        assert not forest_worker.enabled(), (url, bool(token))
    monkeypatch.setattr(forest_worker, "settings", SimpleNamespace(forest_worker_url=URL, forest_worker_token=TOKEN))
    assert forest_worker.enabled()


def test_the_token_is_not_in_the_settings_repr():
    assert "forest_worker_token" not in repr(settings)


# ------------------------------------------------------------------------------------------------- job client
def test_analysis_runs_on_the_worker_with_the_token_and_reports_real_stages(configured):
    fake, stages = FakeWorker(), []
    out = fake.client().analyze(AOI, "silent-valley", "Silent Valley", 2018, 2025, on_stage=stages.append)
    assert out == RESULT
    assert stages == ["preparing_imagery", "measuring_coverage", "measuring_forest", "detecting_change"]
    post = fake.requests[0]
    assert post.headers["authorization"] == f"Bearer {TOKEN}" and post.headers["idempotency-key"].startswith("tt-backend-silent-valley-2018-2025-")
    assert json.loads(post.content) == {"geometry": AOI.geometry, "name": "Silent Valley", "analysisId": "silent-valley",
                                        "baselineYear": 2018, "comparisonYear": 2025, "scope": "window"}
    assert all(r.headers["authorization"] == f"Bearer {TOKEN}" for r in fake.requests)


def test_a_backend_cancel_cancels_the_worker_job(configured):
    fake, flag = FakeWorker(steps=STEPS * 3), {"n": 0}

    class Stop(Exception):
        pass

    def on_stage(s):
        if flag["n"] >= 2:
            raise Stop()

    def cancelled():
        flag["n"] += 1
        return flag["n"] > 2

    with pytest.raises(Stop):
        fake.client().analyze(AOI, "silent-valley", "SV", 2018, 2025, on_stage=on_stage, cancelled=cancelled)
    assert fake.cancelled, "the Worker job is cancelled, not left running"


def test_the_deadline_cancels_the_worker_job_and_times_out(configured):
    fake, t = FakeWorker(steps=STEPS * 50), {"now": 0.0}

    def clock():
        t["now"] += 1.0
        return t["now"]

    with pytest.raises(EarthEngineError) as e:
        fake.client(clock=clock).analyze(AOI, "silent-valley", "SV", 2018, 2025, deadline=5.0)
    assert e.value.code == "analysis_timeout" and fake.cancelled


def test_worker_failures_keep_their_code_and_never_carry_the_token(configured):
    fake = FakeWorker(final="ERROR", error={"code": "ee_permission_denied", "message": "denied"})
    with pytest.raises(EarthEngineError) as e:
        fake.client().analyze(AOI, "silent-valley", "SV", 2018, 2025)
    assert e.value.code == "ee_permission_denied" and TOKEN not in str(e.value)

    def down(request):
        raise httpx.ConnectError("connection refused")

    c = forest_worker.WorkerClient(transport=httpx.MockTransport(down), sleep=lambda s: None)
    with pytest.raises(EarthEngineError) as e:
        c.analyze(AOI, "silent-valley", "SV", 2018, 2025)
    assert e.value.code == "worker_unreachable" and TOKEN not in str(e.value)


def test_an_invalid_area_is_an_aoi_error(configured):
    with pytest.raises(AoiError) as e:
        FakeWorker(submit_status=422).client().analyze(AOI, "silent-valley", "SV", 2018, 2025)
    assert e.value.code == "invalid_aoi"


# ------------------------------------------------------------------------------------------------- job runner
@pytest.fixture
def runner(monkeypatch, configured):
    monkeypatch.setattr(analysis.ee_provider, "status", lambda: ("ready", None))
    monkeypatch.setattr(analysis, "_save_result", lambda *a, **k: None)
    monkeypatch.setattr(analysis.ee_provider, "analyze", lambda *a, **k: pytest.fail("Worker mode never computes on Earth Engine here"))
    analysis._results.clear()
    yield
    analysis._results.clear()


def _poll(job_id, timeout=10.0):
    t0 = time.time()
    while time.time() - t0 < timeout:
        j = client.get(f"/api/analysis-jobs/{job_id}").json()
        if j["status"] not in ("QUEUED", "PROCESSING"):
            return j
        time.sleep(0.02)
    raise AssertionError("job did not finish")


def test_the_unchanged_job_api_returns_the_worker_result(runner, monkeypatch):
    calls = []

    def analyze(aoi, aid, name, b, c, *, deadline=None, on_stage=None, cancelled=None, scope="window"):
        calls.append((aid, b, c, scope, callable(cancelled)))
        on_stage("preparing_imagery")
        on_stage("detecting_change")
        return RESULT

    monkeypatch.setattr(forest_worker.client, "analyze", analyze)
    j = _poll(client.post("/api/analysis-jobs", json={"aoi_id": "silent-valley", "baseline": 2018, "comparison": 2025}).json()["job_id"])
    assert j["status"] == "READY" and j["result"]["summary"]["kpis"]["total_loss_ha"] == 2.5
    assert calls == [("silent-valley", 2018, 2025, "window", True)]
    assert "DETECTING_CHANGE" in [s["stage"] for s in j["stages"]]


def test_an_unreachable_worker_is_reported_as_unavailable(runner, monkeypatch):
    def down(*a, **k):
        raise EarthEngineError("worker_unreachable", "Forest Worker unreachable: ConnectError")

    monkeypatch.setattr(forest_worker.client, "analyze", down)
    j = _poll(client.post("/api/analysis-jobs", json={"aoi_id": "silent-valley", "baseline": 2018, "comparison": 2023}).json()["job_id"])
    assert j["status"] == "UNAVAILABLE" and j["result"]["reasonCode"] == "service_unavailable"
    assert TOKEN not in json.dumps(j)


def test_backend_cancel_reaches_the_worker_client(runner, monkeypatch):
    seen = {}
    gate = threading.Event()

    def analyze(aoi, aid, name, b, c, *, deadline=None, on_stage=None, cancelled=None, scope="window"):
        on_stage("preparing_imagery")
        gate.wait(3)
        seen["cancelled"] = cancelled()
        on_stage("measuring_coverage")   # raises AnalysisCancelled
        return RESULT

    monkeypatch.setattr(forest_worker.client, "analyze", analyze)
    job = client.post("/api/analysis-jobs", json={"aoi_id": "silent-valley", "baseline": 2019, "comparison": 2024}).json()
    time.sleep(0.1)
    assert client.post(f"/api/analysis-jobs/{job['job_id']}/cancel").json()["status"] == "CANCELLED"
    gate.set()
    time.sleep(0.2)
    assert seen == {"cancelled": True}


# ------------------------------------------------------------------------------------------------- tiles
PNG = b"\x89PNG\r\n\x1a\n" + b"worker-tile"


@pytest.fixture
def tile_env(monkeypatch, configured):
    monkeypatch.setattr(routes.analysis, "aoi_doc", lambda aid: {"name": "SV", "geometry": AOI.geometry, "bbox": [76.4, 11.1, 76.5, 11.2]})
    monkeypatch.setattr(routes.analysis, "analysis_target", lambda doc: {"geometry": AOI.geometry})
    monkeypatch.setattr(routes.ee_provider, "tile_url", lambda *a, **k: pytest.fail("served by the Worker, not Earth Engine"))
    monkeypatch.setattr(routes.ratelimit.limiter, "check", lambda *a, **k: None)
    calls = []
    return calls


def _uniq():
    return 100 + int(time.time() * 1000) % 900


def test_forest_tiles_come_from_the_worker_then_from_the_backend_cache(tile_env, monkeypatch):
    async def tile(aid, kind, year, z, x, y, baseline):
        tile_env.append((aid, kind, year, z, x, y, baseline))
        return 200, PNG, {"x-tt-tile-cache": "miss"}

    monkeypatch.setattr(forest_worker, "tile", tile)
    x = _uniq()
    r = client.get(f"/api/tiles/silent-valley/forest/2025/12/{x}/1922")
    assert r.status_code == 200 and r.content == PNG and r.headers["content-type"] == "image/png"
    assert "x-tt-tile-cache" not in r.headers and TOKEN not in r.text
    r2 = client.get(f"/api/tiles/silent-valley/forest/2025/12/{x}/1922")
    assert r2.status_code == 200 and r2.content == PNG
    assert len(tile_env) == 1, "the second request is served from the backend's tile cache"
    assert tiles.cached(tiles.cache_key("forest", "silent-valley", 2025, 12, x, 1922)) == PNG


def test_change_tiles_pass_the_baseline(tile_env, monkeypatch):
    async def tile(aid, kind, year, z, x, y, baseline):
        tile_env.append(baseline)
        return 200, PNG, {}

    monkeypatch.setattr(forest_worker, "tile", tile)
    assert client.get(f"/api/tiles/silent-valley/change/2025/12/{_uniq()}/1923?baseline=2019").status_code == 200
    assert tile_env == [2019]


def test_a_layer_the_worker_does_not_have_falls_back_to_earth_engine(tile_env, monkeypatch):
    async def tile(*a):
        return 404, b"", {}

    async def ee_path(request, key, z, x, y, template, forget):
        return routes._tile_response(b"ee-tile")

    monkeypatch.setattr(forest_worker, "tile", tile)
    monkeypatch.setattr(routes, "_serve_tile", ee_path)
    r = client.get(f"/api/tiles/silent-valley/forest/2025/12/{_uniq()}/1924")
    assert r.status_code == 200 and r.content == b"ee-tile"


def test_worker_tile_unavailable_is_a_retryable_503(tile_env, monkeypatch):
    async def tile(*a):
        return 503, b'{"error":{}}', {"retry-after": "3"}

    monkeypatch.setattr(forest_worker, "tile", tile)
    r = client.get(f"/api/tiles/silent-valley/forest/2025/12/{_uniq()}/1925")
    assert r.status_code == 503 and r.headers.get("retry-after") == "3" and r.json()["detail"]["code"] == "tiles_unavailable"


def test_the_tile_rate_limit_still_applies_before_the_worker(tile_env, monkeypatch):
    async def tile(*a):
        pytest.fail("a rate-limited client never reaches the Worker")

    monkeypatch.setattr(forest_worker, "tile", tile)
    monkeypatch.setattr(routes.ratelimit.limiter, "check", lambda *a, **k: 7.0)
    r = client.get(f"/api/tiles/silent-valley/forest/2025/12/{_uniq()}/1926")
    assert r.status_code == 429 and r.headers["retry-after"] == "7"


def test_worker_tile_client_sends_the_token_only_to_the_worker(configured):
    import asyncio
    seen = []

    def handler(request):
        seen.append((str(request.url), request.headers.get("authorization")))
        return httpx.Response(200, content=PNG, headers={"x-tt-tile-cache": "hit"})

    status, body, h = asyncio.run(forest_worker.tile("silent-valley", "change", 2025, 12, 1, 2, 2019, transport=httpx.MockTransport(handler)))
    assert (status, body, h) == (200, PNG, {"x-tt-tile-cache": "hit"})
    assert seen == [(f"{URL}/api/tiles/silent-valley/change/2025/12/1/2?baseline=2019", f"Bearer {TOKEN}")]


# ------------------------------------------------------------------------------------------------- token handling
# A token pasted into a hosting dashboard often ends in a newline or space. It is stripped when read; a malformed
# header that still reached the client must never put the token in a log line, an error message or a response.
GOOD = "good-token-" + "y" * 30
PASTED = (GOOD + "\n", GOOD + " ", "  " + GOOD + "\r\n", "\t" + GOOD)


def test_the_token_is_read_without_surrounding_whitespace(monkeypatch):
    from app import config
    for raw in PASTED:
        monkeypatch.setenv("TT_FOREST_WORKER_TOKEN", raw)
        assert config._secret("TT_FOREST_WORKER_TOKEN") == GOOD, repr(raw)
    for blank in ("", "   ", "\n"):
        monkeypatch.setenv("TT_FOREST_WORKER_TOKEN", blank)
        assert config._secret("TT_FOREST_WORKER_TOKEN") is None
    monkeypatch.delenv("TT_FOREST_WORKER_TOKEN")
    assert config._secret("TT_FOREST_WORKER_TOKEN") is None


def test_settings_strip_a_pasted_token_and_enable_the_worker():
    """The real settings object, in a fresh process, from an environment value ending in a newline."""
    import subprocess
    import sys
    code = ("from app.config import settings; from app.providers import forest_worker as fw; "
            f"print(settings.forest_worker_token == {GOOD!r}, fw.enabled(), {GOOD!r} in repr(settings))")
    env = {**os.environ, "TT_FOREST_WORKER_TOKEN": GOOD + " \n", "TT_FOREST_WORKER_URL": URL}
    out = subprocess.run([sys.executable, "-c", code], cwd=Path(__file__).resolve().parents[1], env=env,
                         capture_output=True, text=True, timeout=120)
    assert out.stdout.strip().splitlines()[-1] == "True True False", out.stderr[-500:]


@pytest.fixture
def real_worker():
    """A real HTTP server on 127.0.0.1 that accepts exactly `Bearer GOOD` (anything else: 401)."""
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    seen = []

    class Handler(BaseHTTPRequestHandler):
        def _send(self, status, body, ctype="application/json"):
            data = body if isinstance(body, bytes) else json.dumps(body).encode()
            self.send_response(status)
            self.send_header("content-type", ctype)
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _route(self):
            seen.append(self.headers.get("authorization"))
            # Read the whole request body BEFORE answering — also for a 401, as a real HTTP server does. Answering and
            # closing with the body still unread makes Windows abort the socket (WinError 10053), and the client can
            # then lose the 401 that was already sent: ~6% of requests under load (flaky wrong-token test, 2027-01-02).
            self.rfile.read(int(self.headers.get("content-length") or 0))
            if self.headers.get("authorization") != f"Bearer {GOOD}":
                return self._send(401, {"error": {"code": "unauthorized", "message": "Missing or invalid bearer token."}})
            if self.command == "POST" and self.path == forest_worker.JOB_PATH:
                return self._send(202, {"jobId": "j-1", "status": "QUEUED"})
            if self.path == "/api/jobs/j-1":
                return self._send(200, {"status": "READY", "step": None})
            if self.path == "/api/jobs/j-1/result":
                return self._send(200, RESULT)
            if self.path.startswith("/api/tiles/"):
                return self._send(200, PNG, "image/png")
            return self._send(404, {"error": {"code": "not_found"}})

        do_GET = do_POST = _route

        def log_message(self, *a):
            pass

    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{srv.server_port}", seen
    srv.shutdown()


def _use(monkeypatch, url, token):
    monkeypatch.setattr(forest_worker, "settings", SimpleNamespace(forest_worker_url=url, forest_worker_token=token))


def test_a_correctly_formatted_token_authenticates_over_a_real_connection(real_worker, monkeypatch):
    import asyncio
    url, seen = real_worker
    _use(monkeypatch, url, GOOD)
    assert forest_worker.enabled()
    assert forest_worker.WorkerClient(sleep=lambda s: None).analyze(AOI, "silent-valley", "SV", 2018, 2025) == RESULT
    assert asyncio.run(forest_worker.tile("silent-valley", "forest", 2025, 12, 1, 2, None))[:2] == (200, PNG)
    assert seen and all(h == f"Bearer {GOOD}" for h in seen)


def test_a_pasted_token_authenticates_once_read(real_worker, monkeypatch):
    from app import config
    url, seen = real_worker
    for raw in PASTED:
        monkeypatch.setenv("TT_FOREST_WORKER_TOKEN", raw)
        _use(monkeypatch, url, config._secret("TT_FOREST_WORKER_TOKEN"))
        assert forest_worker.WorkerClient(sleep=lambda s: None).analyze(AOI, "silent-valley", "SV", 2018, 2025) == RESULT, repr(raw)
    assert all(h == f"Bearer {GOOD}" for h in seen)


def test_a_wrong_token_is_refused_without_echoing_it(real_worker, monkeypatch):
    url, _ = real_worker
    wrong = "wrong-token-" + "z" * 30
    _use(monkeypatch, url, wrong)
    with pytest.raises(EarthEngineError) as e:
        forest_worker.WorkerClient(sleep=lambda s: None).analyze(AOI, "silent-valley", "SV", 2018, 2025)
    assert e.value.code == "worker_unavailable" and "401" in e.value.message and wrong not in str(e.value)


def test_the_http_library_never_logs_authorization_details():
    """Set on the loggers themselves (not inherited from whatever the root logger happens to be)."""
    import logging
    assert logging.getLogger("httpcore").level >= logging.WARNING
    assert logging.getLogger("httpx").level >= logging.WARNING


def test_a_malformed_token_never_reaches_logs_messages_or_responses(real_worker, monkeypatch, caplog, tile_env):
    """Even with DEBUG logging, a token with a newline (were it to bypass the stripping) leaks nowhere."""
    import logging
    url, _ = real_worker
    for bad in (GOOD + "\n", GOOD + " "):
        _use(monkeypatch, url, bad)
        caplog.clear()
        caplog.set_level(logging.DEBUG)
        with pytest.raises(EarthEngineError) as e:
            forest_worker.WorkerClient(sleep=lambda s: None).analyze(AOI, "silent-valley", "SV", 2018, 2025)
        assert e.value.code == "worker_unreachable" and GOOD not in str(e.value)
        r = client.get(f"/api/tiles/silent-valley/forest/2025/12/{_uniq()}/1927")
        assert r.status_code == 503 and GOOD not in r.text and GOOD not in json.dumps(dict(r.headers))
        logged = "\n".join(f"{rec.name} {rec.getMessage()} {rec.exc_text or ''}" for rec in caplog.records)
        assert GOOD not in logged, "the token appeared in a log record"
