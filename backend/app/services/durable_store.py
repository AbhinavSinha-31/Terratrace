"""Durable copies of the backend's computed documents, kept in the Forest Worker's private R2 store.

The backend keeps its method-versioned results on local disk (settings.cache_dir). On Render's free plan that disk is
emptied on every restart and wake, so every featured result was lost each time the service slept. With the Worker
configured (TT_FOREST_WORKER_URL + TT_FOREST_WORKER_TOKEN), each document the backend COMPUTES is also written to the
Worker's document store (cloudflare/forest-worker/src/store.js), and a local miss is answered from there.

Rules (the Python backend stays the scientific source of truth — this module only keeps bytes safe):
  - Only freshly computed documents are written (the same callers that write the local file, right after computing).
    A document read back from the store is never written again, and nothing is ever uploaded from an old local file.
  - Every document carries its version (method_version / context_version) in its key and body; the Worker refuses a
    mismatch and any method other than its own, and the callers re-check the version after reading.
  - End-to-end integrity: the body's SHA-256 is sent with the write (the Worker verifies it) and returned with the read
    (verified here before the document is used). A failed check is a miss: the analysis is computed again.
  - Best effort: a store failure never fails or delays an analysis (writes run in a background thread); a miss is
    remembered for MISS_TTL_S so a page of cards does not ask the Worker again and again.
  - TT_RESULT_STORE=off switches it off without a deploy (rollback).
Nothing here calls Earth Engine or computes anything.
"""

from __future__ import annotations

import concurrent.futures
import hashlib
import json
import logging
import os
import re
import threading
import time
from datetime import datetime, timezone
from typing import Any

import httpx

from ..config import settings
from ..providers import forest_worker

log = logging.getLogger("terratrace.store")

NAMESPACES = ("results", "history", "context", "availability")
KEY = re.compile(r"^[a-z0-9][a-z0-9._-]{0,159}$")
GET_TIMEOUT_S = 8.0
PUT_TIMEOUT_S = 20.0
MISS_TTL_S = 600.0          # a document not in the store: not asked for again for 10 min (it is written when computed)
ERROR_TTL_S = 60.0          # the store could not answer: back off for a minute
_miss: dict[tuple[str, str], float] = {}
_lock = threading.Lock()
_writer = concurrent.futures.ThreadPoolExecutor(max_workers=1, thread_name_prefix="tt-store")
_pending: list[concurrent.futures.Future] = []
_transport: httpx.BaseTransport | None = None   # tests inject an httpx.MockTransport


def enabled() -> bool:
    return settings.result_store != "off" and forest_worker.enabled()


def _client(timeout: float) -> httpx.Client:
    return httpx.Client(base_url=forest_worker.settings.forest_worker_url or "", timeout=timeout, transport=_transport,
                        follow_redirects=False)


def _path(ns: str, key: str) -> str:
    if ns not in NAMESPACES or not KEY.fullmatch(key):
        raise ValueError(f"invalid store document {ns}/{key}")
    return f"/api/store/{ns}/{key}"


def _remember_miss(ns: str, key: str, ttl: float) -> None:
    with _lock:
        _miss[(ns, key)] = time.monotonic() + ttl
        if len(_miss) > 2000:   # bounded
            for k in list(_miss)[:500]:
                _miss.pop(k, None)


def get(ns: str, key: str) -> dict[str, Any] | None:
    """The stored document, integrity-checked, or None (not stored, store unavailable or failed check)."""
    entry = get_entry(ns, key)
    return entry[0] if entry else None


def _when(value: str | None) -> float | None:
    try:
        return datetime.fromisoformat((value or "").replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def get_entry(ns: str, key: str) -> tuple[dict[str, Any], dict[str, Any]] | None:
    """(document, provenance) — provenance as recorded by the Worker: stored_at, computed_at (epoch seconds or None),
    producer, engine, source_commit, version, sha256."""
    if not enabled():
        return None
    try:
        path = _path(ns, key)
    except ValueError:
        log.warning("Store read skipped: %s/%s is not a valid document key", ns, key)
        return None
    with _lock:
        until = _miss.get((ns, key))
        if until and time.monotonic() < until:
            return None
    try:
        with _client(GET_TIMEOUT_S) as http:
            r = http.get(path, headers=forest_worker._headers())
    except httpx.HTTPError as e:
        log.warning("Store read %s/%s failed: %s", ns, key, type(e).__name__)
        _remember_miss(ns, key, ERROR_TTL_S)
        return None
    if r.status_code == 404:
        _remember_miss(ns, key, MISS_TTL_S)
        return None
    if r.status_code != 200:
        code, _ = forest_worker._error_code(r)
        log.warning("Store read %s/%s: HTTP %s %s", ns, key, r.status_code, code)
        _remember_miss(ns, key, ERROR_TTL_S if r.status_code >= 500 else MISS_TTL_S)
        return None
    body = r.content
    declared = (r.headers.get("x-tt-sha256") or "").lower()
    if hashlib.sha256(body).hexdigest() != declared:
        log.warning("Store read %s/%s: SHA-256 mismatch — ignored", ns, key)
        _remember_miss(ns, key, MISS_TTL_S)
        return None
    try:
        doc = json.loads(body)
    except ValueError:
        log.warning("Store read %s/%s: not JSON — ignored", ns, key)
        return None
    if not isinstance(doc, dict):
        return None
    h = r.headers
    meta = {"stored_at": _when(h.get("x-tt-stored-at")), "computed_at": _when(h.get("x-tt-computed-at")),
            "producer": h.get("x-tt-producer"), "engine": h.get("x-tt-engine"), "source_commit": h.get("x-tt-source-commit"),
            "version": h.get("x-tt-version"), "sha256": declared}
    log.info("Store read %s/%s (computed %s by %s/%s, commit %s)", ns, key, h.get("x-tt-computed-at"), meta["producer"],
             meta["engine"], meta["source_commit"] or "-")
    return doc, meta


def _put_now(ns: str, key: str, body: bytes, engine: str, computed_at: str) -> bool:
    headers = {**forest_worker._headers(), "x-tt-sha256": hashlib.sha256(body).hexdigest(), "x-tt-producer": "terratrace-backend",
               "x-tt-engine": engine, "x-tt-computed-at": computed_at}
    commit = (os.environ.get("RENDER_GIT_COMMIT") or "").strip().lower()   # set by Render for every deploy
    if re.fullmatch(r"[0-9a-f]{7,40}", commit):
        headers["x-tt-source-commit"] = commit
    try:
        with _client(PUT_TIMEOUT_S) as http:
            r = http.put(_path(ns, key), content=body, headers=headers)
    except httpx.HTTPError as e:
        log.warning("Store write %s/%s failed: %s", ns, key, type(e).__name__)
        return False
    if r.status_code in (200, 201):
        with _lock:
            _miss.pop((ns, key), None)
        log.info("Store write %s/%s: %s", ns, key, "unchanged" if r.status_code == 200 else "stored")
        return True
    code, _ = forest_worker._error_code(r)
    log.warning("Store write %s/%s refused: HTTP %s %s", ns, key, r.status_code, code)
    return False


def put(ns: str, key: str, doc: dict[str, Any], *, engine: str) -> concurrent.futures.Future | None:
    """Write a freshly COMPUTED document in the background (never blocks or fails the caller). `engine` records what
    computed it: "worker" (the Cloudflare Worker) or "python" (this backend, via the Earth Engine Python API)."""
    if not enabled():
        return None
    try:
        _path(ns, key)   # validate now, in the caller's stack
        body = json.dumps(doc, ensure_ascii=False).encode("utf-8")
    except (ValueError, TypeError) as e:
        log.warning("Store write skipped for %s/%s: %s", ns, key, e)
        return None
    computed_at = datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
    fut = _writer.submit(_put_now, ns, key, body, engine, computed_at)
    with _lock:
        _pending[:] = [f for f in _pending if not f.done()] + [fut]
    return fut


def flush(timeout: float = 30.0) -> None:
    """Wait for background writes (tests; graceful shutdown)."""
    with _lock:
        pending = list(_pending)
    concurrent.futures.wait(pending, timeout=timeout)


def reset() -> None:
    """Forget remembered misses (tests)."""
    with _lock:
        _miss.clear()
