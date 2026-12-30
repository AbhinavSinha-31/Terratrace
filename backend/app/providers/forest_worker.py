"""Forest Change on the Cloudflare Worker (cloudflare/forest-worker) — an alternative ENGINE behind the unchanged API.

When TT_FOREST_WORKER_URL and TT_FOREST_WORKER_TOKEN are both set, services/analysis.py sends the forest-change
computation to the Worker instead of running it on Earth Engine from this process, and the forest tile route serves
forest map tiles from the Worker's R2-cached tile endpoint. Nothing else changes: the browser keeps calling this backend
(/api/analysis-jobs, /api/analysis-result, /api/tiles/...), envelopes, caching, rate limits and sign-in are the same.

The Worker's result is the SAME document this backend's Earth Engine provider returns (byte-identical requests and
results, parity-tested against the Python implementation), so the scientific reference stays Python.

The Worker's bearer token is a server-side secret: it is sent only in the Authorization header of requests from this
process to the Worker, and is never logged, never put in an exception message and never returned to a client.
"""
from __future__ import annotations

import json
import logging
import re
import time
import uuid
from typing import Any, Callable

import httpx

from ..config import settings
from .earth_engine.provider import EarthEngineError

log = logging.getLogger("terratrace.forest_worker")
# httpcore (under httpx) logs failed header writes at DEBUG with the exception text, which quotes the offending header
# value — for a malformed Authorization header, the Worker token. Keep it to warnings in every process that can send
# the token (app/main.py already does the same for httpx's request-URL lines).
logging.getLogger("httpcore").setLevel(logging.WARNING)

# Worker job API (cloudflare/forest-worker/src/http.js)
JOB_PATH = "/api/jobs/forest-change"
TERMINAL = {"READY", "ERROR", "CANCELLED"}
TILE_KINDS = ("imagery", "forest", "change", "ndvi_change")
POLL_S = 1.5
POLL_NETWORK_RETRIES = 5          # consecutive failed status reads before the job is reported unreachable
REQUEST_TIMEOUT_S = 20.0
TILE_TIMEOUT_S = 100.0            # the Worker itself retries Earth Engine tile fetches (up to ~90 s observed)
_ORIGIN = re.compile(r"^https://[A-Za-z0-9.-]+$|^http://(127\.0\.0\.1|localhost)(:\d{1,5})?$")

# Worker step label → provider stage (services/analysis.py JOB_STAGES), in the order the Worker runs them.
_STAGE_BY_LABEL = (
    ("scene_metadata", "preparing_imagery"), ("assemble sizes", "preparing_imagery"),
    ("coverage+", "measuring_coverage"), ("assemble merged", "measuring_coverage"), ("assemble coverage", "measuring_coverage"),
    ("transitions", "measuring_forest"), ("forest_stats", "measuring_forest"), ("assemble missing", "measuring_forest"),
    ("assemble stats", "measuring_forest"),
    ("change_detection", "detecting_change"), ("assemble events", "detecting_change"),
)


def enabled() -> bool:
    """True when the Worker is configured (both URL and token) with an acceptable URL."""
    url, token = settings.forest_worker_url, settings.forest_worker_token
    if not url or not token:
        return False
    if not _ORIGIN.fullmatch(url):
        log.warning("TT_FOREST_WORKER_URL is not an https origin; the Worker is not used")
        return False
    return True


def stage_of(label: str | None) -> str | None:
    for prefix, stage in _STAGE_BY_LABEL:
        if label and label.startswith(prefix):
            return stage
    return None


def _headers(idempotency_key: str | None = None) -> dict[str, str]:
    h = {"authorization": f"Bearer {settings.forest_worker_token}", "content-type": "application/json",
         "user-agent": "terratrace-backend"}
    if idempotency_key:
        h["idempotency-key"] = idempotency_key
    return h


def _error_code(r: httpx.Response) -> tuple[str, str]:
    try:
        e = r.json().get("error") or {}
        return str(e.get("code") or f"http_{r.status_code}")[:64], str(e.get("message") or "")[:300]
    except (ValueError, AttributeError):
        return f"http_{r.status_code}", ""


class WorkerClient:
    """Synchronous client for analysis jobs (runs in the analysis thread pool)."""

    def __init__(self, transport: httpx.BaseTransport | None = None, sleep: Callable[[float], None] = time.sleep,
                 clock: Callable[[], float] = time.monotonic):
        self._transport, self._sleep, self._clock = transport, sleep, clock

    def _client(self) -> httpx.Client:
        return httpx.Client(base_url=settings.forest_worker_url or "", timeout=REQUEST_TIMEOUT_S, transport=self._transport,
                            follow_redirects=False)

    def analyze(self, aoi: Any, analysis_id: str, name: str, baseline_year: int, comparison_year: int, *,
                deadline: float | None = None, on_stage: Callable[[str], None] | None = None,
                cancelled: Callable[[], bool] | None = None, scope: str = "window", **_ignored: Any) -> dict[str, Any]:
        """Run one analysis on the Worker; return its result document (the Earth Engine provider's `analyze` result).

        Raises EarthEngineError (same codes the provider uses) for a failed, timed-out or unreachable job. If `on_stage`
        raises (the backend job was cancelled) or the deadline passes, the Worker job is cancelled first."""
        from ..services.geometry import AoiError   # local import: services import providers

        body = {"geometry": aoi.geometry, "name": (name or "Selected area")[:120], "analysisId": analysis_id,
                "baselineYear": baseline_year, "comparisonYear": comparison_year, "scope": scope}
        # One Worker job per backend job (the backend already joins identical concurrent requests).
        idem = f"tt-backend-{analysis_id}-{baseline_year}-{comparison_year}-{scope}-{uuid.uuid4().hex}"
        with self._client() as http:
            try:
                r = http.post(JOB_PATH, json=body, headers=_headers(idem))
            except httpx.HTTPError as e:
                raise EarthEngineError("worker_unreachable", f"Forest Worker unreachable: {type(e).__name__}") from None
            if r.status_code == 422:
                code, message = _error_code(r)
                raise AoiError(code, message or "The area could not be analysed.")
            if r.status_code not in (200, 202):
                code, _ = _error_code(r)
                raise EarthEngineError("worker_unavailable", f"Forest Worker refused the job ({r.status_code} {code})")
            job_id = r.json()["jobId"]
            log.info("Forest Worker job %s for %s %s-%s (%s)", job_id, analysis_id, baseline_year, comparison_year, scope)
            stage, failures = None, 0
            while True:
                if deadline is not None and self._clock() > deadline:
                    self._cancel(http, job_id)
                    raise EarthEngineError("analysis_timeout", "deadline passed while the Forest Worker job was running")
                if cancelled is not None and cancelled():
                    self._cancel(http, job_id)
                    if on_stage is not None:
                        on_stage(stage or "preparing_imagery")   # raises the backend's AnalysisCancelled
                    raise EarthEngineError("cancelled", "cancelled")
                try:
                    s = http.get(f"/api/jobs/{job_id}", headers=_headers())
                    s.raise_for_status()
                    st = s.json()
                    failures = 0
                except (httpx.HTTPError, ValueError) as e:
                    failures += 1
                    if failures >= POLL_NETWORK_RETRIES:
                        raise EarthEngineError("worker_unreachable", f"Forest Worker status unreachable: {type(e).__name__}") from None
                    self._sleep(POLL_S)
                    continue
                next_stage = stage_of(st.get("step"))
                if next_stage and next_stage != stage and on_stage is not None and st.get("status") not in TERMINAL:
                    try:
                        on_stage(next_stage)
                    except BaseException:
                        self._cancel(http, job_id)
                        raise
                    stage = next_stage
                if st.get("status") == "READY":
                    res = http.get(f"/api/jobs/{job_id}/result", headers=_headers())
                    if res.status_code != 200:
                        raise EarthEngineError("worker_unavailable", f"Forest Worker result unavailable ({res.status_code})")
                    return json.loads(res.content)
                if st.get("status") == "ERROR":
                    err = st.get("error") or {}
                    raise EarthEngineError(str(err.get("code") or "analysis_failed")[:64], str(err.get("message") or "Forest Worker job failed")[:300])
                if st.get("status") == "CANCELLED":
                    raise EarthEngineError("analysis_failed", "the Forest Worker job was cancelled")
                self._sleep(POLL_S)

    def _cancel(self, http: httpx.Client, job_id: str) -> None:
        try:
            http.post(f"/api/jobs/{job_id}/cancel", headers=_headers())
        except httpx.HTTPError as e:   # best effort: the Worker's own deadline stops the job anyway
            log.warning("Forest Worker cancel of %s failed: %s", job_id, type(e).__name__)


client = WorkerClient()


async def tile(aid: str, kind: str, year: int, z: int, x: int, y: int, baseline: int | None,
               transport: httpx.AsyncBaseTransport | None = None) -> tuple[int, bytes, dict[str, str]]:
    """One forest map tile from the Worker (R2-cached there). Returns (status, body, headers of interest)."""
    q = f"?baseline={baseline}" if baseline is not None else ""
    async with httpx.AsyncClient(base_url=settings.forest_worker_url or "", timeout=TILE_TIMEOUT_S, transport=transport,
                                 follow_redirects=False) as http:
        r = await http.get(f"/api/tiles/{aid}/{kind}/{year}/{z}/{x}/{y}{q}", headers=_headers())
    keep = {k: r.headers[k] for k in ("retry-after", "x-tt-tile-cache") if k in r.headers}
    return r.status_code, r.content, keep
