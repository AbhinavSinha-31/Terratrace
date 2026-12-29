"""Earth Engine "User memory limit exceeded": ONE per-year fallback, identical calculations, honest failure.

Real case (2026-12-29): a 100.7 km² custom AOI, 2018–2025, 523 Sentinel-2 scenes in 2025. The merged request
(coverage + medians + forest statistics + transitions + means for all eight composites in one reduceRegion) failed
twice with "User memory limit exceeded." after 24–33 s; the job ended as a generic, "retryable" analysis_failed.

Earth Engine is replaced by a SYMBOLIC fake: every reduced value is a hash of the band's computation
(expression, reducer, scale, tileScale, geometry) — never of its band NAME. The merged and the per-year paths
can therefore only produce equal results if they reduce exactly the same calculations with the same reducers,
scale, tile scale and geometry, and map them onto the same outputs. The fake raises the memory error for any
request that touches more than two composite years (the merged request), as Earth Engine did.
No credentials and no network are needed.
"""

import copy
import hashlib
import json
import os
import shutil
import tempfile
import time as _time
from pathlib import Path

_tmp = tempfile.mkdtemp(prefix="tt-test-")
os.environ.setdefault("TT_CACHE_DIR", _tmp)
os.environ.setdefault("EARTHENGINE_CREDENTIALS", str(Path(_tmp) / "no-ee"))
os.environ.setdefault("TT_GEOCODER", "off")
for k in ("EE_PROJECT", "EE_SERVICE_ACCOUNT_KEY"):
    os.environ.pop(k, None)

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from app import errors  # noqa: E402
from app.main import app  # noqa: E402
from app.providers.earth_engine import provider as p  # noqa: E402
from app.services import analysis, imagery  # noqa: E402
from app.services import science as sc  # noqa: E402
from app.services.geometry import bbox_polygon, validate_aoi  # noqa: E402

client = TestClient(app)
MEMORY = "User memory limit exceeded."


class EEException(Exception):
    """Stands in for ee.ee_exception.EEException (same message as the real failure)."""


# ----------------------------------------------------------------------------- symbolic Earth Engine
class Img:
    """A multi-band image whose bands are (name, expression). Operations build expressions; names follow EE rules."""

    def __init__(self, bands):
        self.bands = list(bands)

    def _arg(self, x):
        return x.bands[0][1] if isinstance(x, Img) else repr(x)

    def _op(self, op, x=None):
        return Img([(n, f"{op}({e}{'' if x is None else ',' + self._arg(x)})") for n, e in self.bands])

    def select(self, sel, new=None):
        names = [sel] if isinstance(sel, str) else list(sel)
        by = dict(self.bands)
        out = [(n, by[n]) for n in names]
        if new is not None:
            out = [(m, e) for m, (_, e) in zip([new] if isinstance(new, str) else new, out)]
        return Img(out)

    def rename(self, *names):
        names = names[0] if len(names) == 1 and isinstance(names[0], list) else list(names)
        return Img([(m, e) for m, (_, e) in zip(names, self.bands)])

    def multiply(self, x): return self._op("mul", x)
    def divide(self, x): return self._op("div", x)
    def updateMask(self, x): return self._op("mask", x)
    def And(self, x): return self._op("and", x)
    def gte(self, x): return self._op("gte", x)
    def Not(self): return self._op("not")

    def reduceRegion(self, reducer, geometry=None, scale=None, maxPixels=None, tileScale=None):
        return Computed(("reduce", self.bands, reducer.name, scale, tileScale, geometry.key, maxPixels))


class Computed:
    """A deferred value. getInfo() on the top-level object is ONE Earth Engine request (recorded by the fake)."""

    def __init__(self, node):
        self.node = node

    def getInfo(self):
        return FakeEE.request(self)


class FakeEE:
    log: list = []        # one entry per request: the composite years it touches
    fail = staticmethod(lambda years, n: len(years) > 2)   # memory limit: the merged (all-years) request

    @classmethod
    def reset(cls, fail=None):
        cls.log = []
        cls.fail = staticmethod(fail or (lambda years, n: len(years) > 2))

    @staticmethod
    def years_of(node):
        out = set()
        if isinstance(node, Computed):
            return FakeEE.years_of(node.node)
        if isinstance(node, dict):
            for v in node.values():
                out |= FakeEE.years_of(v)
        elif isinstance(node, tuple) and node and node[0] == "reduce":
            for _, e in node[1]:
                out |= {int(t.split("@")[1][:4]) for t in e.replace("(", " ").replace(")", " ").replace(",", " ").split() if "@" in t}
        return out

    @staticmethod
    def resolve(node):
        if isinstance(node, Computed):
            return FakeEE.resolve(node.node)
        if isinstance(node, dict):
            return {k: FakeEE.resolve(v) for k, v in node.items()}
        if isinstance(node, tuple) and node and node[0] == "reduce":
            _, bands, reducer, scale, tile, geom, max_px = node
            out = {}
            for name, expr in bands:
                h = int(hashlib.sha256(f"{expr}|{reducer}|{scale}|{tile}|{geom}|{max_px}".encode()).hexdigest(), 16)
                # Plausible, quality-passing magnitudes, but DIFFERENT for every distinct calculation.
                out[name] = {"sum": 1000.0 + h % 97, "median": 40.0 + h % 9, "mean": (h % 1000) / 1000}[reducer]
            return out
        return node

    @classmethod
    def request(cls, top):
        years = cls.years_of(top)
        cls.log.append(sorted(years))
        if cls.fail(years, len(cls.log)):
            raise EEException(MEMORY)
        return cls.resolve(top)

    class Geometry:
        def __init__(self, g):
            self.key = json.dumps(g, sort_keys=True)

    class Reducer:
        class _R:
            def __init__(self, name):
                self.name = name

        sum = staticmethod(lambda: FakeEE.Reducer._R("sum"))
        median = staticmethod(lambda: FakeEE.Reducer._R("median"))
        mean = staticmethod(lambda: FakeEE.Reducer._R("mean"))

    class Image:
        @staticmethod
        def pixelArea():
            return Img([("area", "pixelArea")])

        @staticmethod
        def cat(images):
            return Img([b for im in images for b in im.bands])

    @staticmethod
    def Dictionary(d):
        return Computed(dict(d))


COMPOSITE_BANDS = ["forest", "forest_c_tree", "forest_c_ndvi", "valid", "clear", "dw_obs",
                   "obs_q1", "obs_q2", "obs_q3", "obs_q4", "ndvi", "nbr"]
COUNTS = {str(y): {"sentinel2": 523, "dynamicWorld": 150} for y in range(2016, 2031)}


class _Captured(Exception):
    pass


@pytest.fixture
def prov(monkeypatch):
    pr = p.EarthEngineProvider()
    monkeypatch.setattr(pr, "initialize", lambda: None)
    monkeypatch.setattr(p, "_ee", lambda: FakeEE)
    monkeypatch.setattr(pr, "source_sizes", lambda geom, years: Computed({str(y): COUNTS[str(y)] for y in years}))
    monkeypatch.setattr(pr, "_composite", lambda geom, y: (Img([(b, f"{b}@{y}") for b in COMPOSITE_BANDS]), None))
    pr.captured = None

    def capture(rows, sums, means):   # the measured inputs of everything downstream; stop before events
        pr.captured = (copy.deepcopy(rows), dict(sums), dict(means))
        raise _Captured()

    monkeypatch.setattr(p, "apply_statistics", capture)
    FakeEE.reset()
    return pr


def aoi():
    return validate_aoi(bbox_polygon((85.06, 25.58, 85.15, 25.66)))   # ≈ 10 km square


def run(pr, **kw):
    with pytest.raises(_Captured):
        pr.analyze(aoi(), "aoi-mem", "Test", 2019, 2023, **kw)
    return pr.captured


# ----------------------------------------------------------------------------- detection
@pytest.mark.parametrize("exc,expected", [
    (EEException("User memory limit exceeded."), True),
    (RuntimeError("Earth Engine: user memory limit exceeded"), True),
    (EEException("Computation timed out."), False),
    (RuntimeError("Too Many Requests: Exceeded Earth Engine concurrency limit."), False),
    (RuntimeError("HTTPSConnectionPool: Max retries exceeded (NameResolutionError)"), False),
    (RuntimeError("Image.select: Pattern 'x' did not match any bands."), False),
])
def test_memory_limit_is_detected_and_nothing_else(exc, expected):
    assert p.is_memory_limit(exc) is expected


def test_memory_limit_has_its_own_public_code():
    assert analysis.classify_failure(EEException(MEMORY)) == "earth_engine_memory_limit"
    assert analysis.classify_failure(RuntimeError("Too Many Requests: concurrency limit")) == "earth_engine_throttled"
    assert analysis.classify_failure(RuntimeError("Image.select: no band")) == "analysis_failed"
    msg, retryable = errors.PUBLIC_MESSAGES["earth_engine_memory_limit"]
    assert retryable is False, "the same request fails the same way: never offered as a plain retry"
    assert "No forest-change measurements were generated" in msg and "Earth Engine" in msg


# ----------------------------------------------------------------------------- analysis fallback
def test_merged_path_runs_one_request_when_memory_suffices(prov):
    FakeEE.reset(fail=lambda years, n: False)
    run(prov, workers=1)
    assert len(FakeEE.log) == 2, "metadata + ONE merged request"
    assert FakeEE.log[1] == [2019, 2020, 2021, 2022, 2023, 2024]


def test_memory_error_falls_back_exactly_once_to_per_year_requests(prov):
    run(prov, workers=1)
    merged = [r for r in FakeEE.log if len(r) > 2]
    assert len(merged) == 1, "the merged request is tried once and never repeated"
    per_year = FakeEE.log[2:]
    assert per_year and all(len(r) <= 2 for r in per_year), "every fallback request covers one year (or one pair)"


def test_per_year_fallback_gives_identical_results_to_the_merged_request(prov):
    FakeEE.reset(fail=lambda years, n: False)
    merged = run(prov, workers=1)
    FakeEE.reset()                                   # the merged request now exceeds the memory limit
    fallback = run(prov, workers=1)
    assert fallback[0] == merged[0], "coverage, observation medians and quality decisions are identical"
    assert fallback[1] == merged[1], "forest areas, components and every transition are identical"
    assert fallback[2] == merged[2], "mean NDVI / NBR are identical"
    assert merged[1] and merged[2] and all(r["passes_quality"] for r in merged[0])


def test_fallback_equals_the_existing_concurrent_per_year_path(prov):
    FakeEE.reset(fail=lambda years, n: False)
    concurrent = run(prov, workers=2)
    FakeEE.reset()
    assert run(prov, workers=1) == concurrent


def test_fallback_that_also_exceeds_memory_raises_after_exactly_one_fallback(prov):
    FakeEE.reset(fail=lambda years, n: n >= 2)        # every request after the metadata fails
    with pytest.raises(EEException, match="memory limit"):
        prov.analyze(aoi(), "aoi-mem", "Test", 2019, 2023, workers=1)
    assert len(FakeEE.log) == 3, "metadata, merged request, ONE per-year request — then it stops (no loop)"


def test_fallback_never_starts_after_the_deadline(prov, monkeypatch):
    clock = {"t": 1000.0}
    monkeypatch.setattr(p.time, "monotonic", lambda: clock["t"])

    def fail_and_pass_deadline(years, n):
        if len(years) > 2:
            clock["t"] += 10_000                       # the merged request used up the job budget
            return True
        return False

    FakeEE.reset(fail=fail_and_pass_deadline)
    with pytest.raises(p.EarthEngineError) as e:
        prov.analyze(aoi(), "aoi-mem", "Test", 2019, 2023, workers=1, deadline=1300.0)
    assert e.value.code == "analysis_timeout"
    assert len(FakeEE.log) == 2, "no per-year request is sent once the deadline has passed"


def test_fallback_stops_between_per_year_requests_at_the_deadline(prov, monkeypatch):
    clock = {"t": 1000.0}
    monkeypatch.setattr(p.time, "monotonic", lambda: clock["t"])

    starts = []

    def slow(years, n):
        starts.append(clock["t"])
        clock["t"] += 60                               # every request takes 60 s
        return len(years) > 2

    FakeEE.reset(fail=slow)
    with pytest.raises(p.EarthEngineError) as e:
        prov.analyze(aoi(), "aoi-mem", "Test", 2019, 2023, workers=1, deadline=1300.0)
    assert e.value.code == "analysis_timeout"
    assert all(s <= 1300.0 for s in starts), "no request is started after the deadline"
    assert len(starts) < 2 + 1 + 6, "the per-year sequence stopped before its end"


# ----------------------------------------------------------------------------- job outcome + caching
@pytest.fixture
def jobs(monkeypatch):
    monkeypatch.setattr(analysis.ee_provider, "status", lambda: ("ready", None))
    monkeypatch.setattr(analysis, "_ee_reachable", lambda: True)
    saved = []
    monkeypatch.setattr(analysis, "_save_result", lambda *a, **k: saved.append(a))
    analysis._results.clear()
    yield saved
    analysis._results.clear()


def poll(job_id, timeout=10.0):
    t0 = _time.time()
    while _time.time() - t0 < timeout:
        j = client.get(f"/api/analysis-jobs/{job_id}").json()
        if j["status"] in ("READY", "INVALID_ANALYSIS", "UNAVAILABLE", "ERROR", "CANCELLED"):
            return j
        _time.sleep(0.02)
    raise AssertionError("job did not finish")


def test_memory_failure_after_fallback_is_an_honest_error_and_is_not_cached(jobs, monkeypatch):
    attempts = []

    def out_of_memory(*a, on_stage=None, **k):
        on_stage("measuring_coverage")
        attempts.append(1)
        raise EEException(MEMORY)

    monkeypatch.setattr(analysis.ee_provider, "analyze", out_of_memory)
    final = poll(client.post("/api/analysis-jobs", json={"aoi_id": "silent-valley", "baseline": 2020, "comparison": 2025}).json()["job_id"])
    env = final["result"]
    assert final["status"] == "ERROR" and env["reasonCode"] == "earth_engine_memory_limit"
    assert env["error"]["retryable"] is False and "memory" in env["error"]["user_message"]
    assert MEMORY not in json.dumps(env), "the raw Earth Engine text stays in the log"
    assert not env.get("summary") and not env.get("events"), "no measurement on failure"
    assert jobs == [] and analysis._key("silent-valley", 2020, 2025) not in analysis._results, "a failure is never cached"
    assert attempts == [1], "the job itself does not retry: the provider's single fallback is the only retry"


# ----------------------------------------------------------------------------- imagery availability fallback
@pytest.fixture
def img_prov(prov):
    return prov


def test_imagery_coverage_falls_back_once_per_year_with_identical_values(img_prov):
    years = [2019, 2020, 2021]
    FakeEE.reset(fail=lambda ys, n: False)
    whole = img_prov.measure_imagery(aoi().geometry, years)
    FakeEE.reset()
    split = img_prov.measure_imagery(aoi().geometry, years)
    assert split == whole
    assert sum(1 for r in FakeEE.log if len(r) > 2) == 1 and len(FakeEE.log) == 1 + 1 + len(years)


def test_imagery_coverage_fallback_failure_propagates_without_a_loop(img_prov):
    FakeEE.reset(fail=lambda ys, n: n >= 2)
    with pytest.raises(EEException):
        img_prov.measure_imagery(aoi().geometry, [2019, 2020, 2021])
    assert len(FakeEE.log) == 3


def test_imagery_coverage_fallback_respects_the_deadline(img_prov, monkeypatch):
    clock = {"t": 1000.0}
    monkeypatch.setattr(p.time, "monotonic", lambda: clock["t"])

    def fail_and_pass_deadline(ys, n):
        if len(ys) > 2:
            clock["t"] += 10_000
            return True
        return False

    FakeEE.reset(fail=fail_and_pass_deadline)
    with pytest.raises(p.EarthEngineError) as e:
        img_prov.measure_imagery(aoi().geometry, [2019, 2020, 2021], deadline=1300.0)
    assert e.value.code == "analysis_timeout" and len(FakeEE.log) == 2


def test_availability_memory_failure_is_reported_honestly(monkeypatch):
    imagery._availability.clear()
    shutil.rmtree(imagery.CACHE, ignore_errors=True)
    monkeypatch.setattr(imagery, "_service_unavailable", lambda: False)

    def out_of_memory(geometry, years, deadline=None):
        raise EEException(MEMORY)

    monkeypatch.setattr(imagery.ee_provider, "measure_imagery", out_of_memory)
    r = client.get("/api/imagery/availability", params={"aoi": "silent-valley"})
    d = r.json()["detail"]
    assert r.status_code == 502 and d["code"] == "earth_engine_memory_limit" and d["retryable"] is False
    assert MEMORY not in json.dumps(r.json())
    imagery._availability.clear()
