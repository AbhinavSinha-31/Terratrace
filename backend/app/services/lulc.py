"""Any-city land use / land cover — background jobs, progress, cache and interpretation (providers/earth_engine/lulc.py).

A map is made only when a user asks (POST /api/lulc/{aid}?year=Y): a background job on its own worker (Earth Engine runs
one job at a time), in two stages with real progress — (1) Landsat scenes and reference labels, (2) training the forest
and measuring the map. A finished map is stored in cache_dir/lulc/<aid>-<year>-<method version>.json and opens instantly
afterwards; a change table between two stored years is stored the same way. A FAILURE is reported as UNAVAILABLE with a
public reason and never stored; a measured shortage (too few scenes) is a result and is stored.

Earth Engine runs ONE job at a time (land cover and quick scan together): a request while another job runs gets a
friendly "busy" answer (UNAVAILABLE, reason_code "ee_busy", retryable) instead of queueing or failing; an Earth Engine
"too many concurrent aggregations" refusal is retried with back-off, then reported the same way.

Wording rule: agreement with WorldCover is "agreement with reference maps", never "accuracy". Accuracy (overall accuracy,
kappa, producer's / user's accuracy) is reported ONLY in benchmark mode, from independent hand-labelled validation points.
"""

from __future__ import annotations

import concurrent.futures
import contextlib
import json
import logging
import re
import threading
import time
from datetime import date, datetime, timezone
from typing import Any, Callable

from .. import method_config as MC
from ..config import settings
from ..lru import LRUDict
from ..providers.earth_engine import lulc as L
from ..providers.earth_engine import provider as P
from ..providers.earth_engine import quickscan as Q
from . import analysis, quickscan

log = logging.getLogger("terratrace.lulc")

CACHE = settings.cache_dir / "lulc"
AGREEMENT_LABEL = "Agreement with reference maps"
DISCLAIMER = ("Agreement, not accuracy: this map was trained on, and compared with, other global maps (ESA WorldCover, "
              "Dynamic World). High agreement means the maps say the same thing — not that either is right on the ground. "
              "Accuracy needs independent ground-truth points.")
FAILURE_TTL_S = 120.0
BUSY_MESSAGE = ("Earth Engine is busy with another map right now (it runs one at a time on this server). "
                "Try again in a few minutes — finished maps open instantly.")
RETRY_DELAYS_S = (20.0, 60.0)          # back-off after an Earth Engine concurrency refusal (then: busy)
_sleep: Callable[[float], None] = time.sleep   # replaced in tests
STAGES = ("Checking Landsat scenes and reference labels", "Training the Random Forest and mapping land cover")

_memory: LRUDict = LRUDict(settings.memory_cache_entries)
_failures: LRUDict = LRUDict(settings.memory_cache_entries)
_running: dict[str, Any] = {}
_progress: dict[str, dict[str, Any]] = {}
_lock = threading.Lock()
_POOL = concurrent.futures.ThreadPoolExecutor(max_workers=1, thread_name_prefix="tt-lulc")
_submit: Callable[..., Any] = lambda fn, *a: _POOL.submit(fn, *a)   # noqa: E731 — replaced in tests


class LulcError(ValueError):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code, self.message = code, message


# ----------------------------------------------------------------------------- inputs
def first_year() -> int:
    return int(MC.lulc()["first_year"])


def years() -> list[int]:
    """The years offered: config.toml [lulc] years (complete calendar years only), else every complete year from first_year."""
    done = date.today().year - 1
    listed = MC.lulc().get("years")
    return sorted(int(y) for y in listed if int(y) <= done) if listed else list(range(first_year(), done + 1))


def last_year() -> int:
    return years()[-1]


def validate_year(year: int | None) -> int:
    y = last_year() if year is None else int(year)
    if y not in years():
        raise LulcError("invalid_year", f"Land-cover maps are made for {', '.join(map(str, years()))}.")
    return y


def version() -> str:
    return MC.lulc_version()


def classes() -> list[dict[str, Any]]:
    return [{"code": c.code, "key": c.key, "name": c.name, "color": c.color} for c in MC.lulc_classes()]


def public_config() -> dict[str, Any]:
    c = MC.lulc()
    return {"classes": classes(), "years": years(), "first_year": years()[0], "last_year": last_year(),
            "reference_year": int(c["reference_year"]), "sensors": [s.split("/")[1] for s in c["landsat"]["collections"]],
            "max_aoi_km2": float(c["max_aoi_km2"]), "min_aoi_km2": float(c["min_aoi_km2"]), "scale_m": int(c["scale_m"]),
            "confidence": {"low": float(c["confidence"]["low"]), "palette": list(c["confidence"]["palette"])},
            "agreement_label": AGREEMENT_LABEL, "disclaimer": DISCLAIMER, "method_version": version()}


# ----------------------------------------------------------------------------- benchmark mode
BENCH_ID = re.compile(r"^[A-Za-z0-9_-]{1,80}$")


def benchmark_assets(aid: str, year: int) -> tuple[str, str] | None:
    """(training, validation) asset ids for an area and year, when BOTH exist in Earth Engine; else None."""
    b = MC.lulc()["benchmark"]
    area = (b.get("areas") or {}).get(aid) or aid
    if not BENCH_ID.fullmatch(area):
        return None
    root = b["asset_root"].rstrip("/")
    tr, va = (f"{root}/{b[k].format(area=area, year=year)}" for k in ("training", "validation"))
    try:
        return (tr, va) if L.asset_exists(tr) and L.asset_exists(va) else None
    except P.EarthEngineError:
        return None


# ----------------------------------------------------------------------------- interpretation (pure)
def _r(v: float | None, n: int = 3) -> float | None:
    return None if v is None else round(float(v), n)


def _groups(d: dict[str, Any] | None, field: str) -> dict[int, Any]:
    return {int(g[field]): g["sum"] for g in ((d or {}).get("groups") or [])}


def agreement_from_pairs(pairs: dict[int, float], k: int) -> dict[str, Any]:
    """Area-weighted confusion (rows = this map, columns = WorldCover) → overall and per-class agreement."""
    m = [[0.0] * k for _ in range(k)]
    for code, km2 in pairs.items():
        i, j = divmod(int(code), k)
        if 0 <= i < k and 0 <= j < k:
            m[i][j] += float(km2 or 0.0)
    total = sum(map(sum, m))
    if total <= 0:
        return {"status": "UNAVAILABLE", "reason": "No pixel is mapped by both this map and WorldCover."}
    names = classes()
    per = []
    for c in range(k):
        mapped, ref = sum(m[c]), sum(row[c] for row in m)
        per.append({"code": c, "key": names[c]["key"], "name": names[c]["name"],
                    "reference_agreement": _r(m[c][c] / ref, 4) if ref > 0 else None,   # share of WorldCover's class we also mapped
                    "map_agreement": _r(m[c][c] / mapped, 4) if mapped > 0 else None,    # share of our class WorldCover also maps
                    "map_km2": _r(mapped), "reference_km2": _r(ref)})
    return {"status": "READY", "label": AGREEMENT_LABEL, "overall": _r(sum(m[i][i] for i in range(k)) / total, 4),
            "compared_km2": _r(total), "per_class": per, "matrix_km2": [[_r(v) for v in row] for row in m]}


def accuracy_from_matrix(matrix: list[list[float]]) -> dict[str, Any]:
    """True accuracy from an error matrix of independent validation points (rows = reference, columns = mapped)."""
    k = len(matrix)
    n = sum(map(sum, matrix))
    if n <= 0:
        return {"status": "UNAVAILABLE", "reason": "No validation point fell on a mapped pixel."}
    diag = sum(matrix[i][i] for i in range(k))
    rows = [sum(matrix[i]) for i in range(k)]
    cols = [sum(matrix[i][j] for i in range(k)) for j in range(k)]
    po = diag / n
    pe = sum(rows[i] * cols[i] for i in range(k)) / (n * n)
    names = classes()
    return {"status": "READY", "label": "Accuracy on independent validation points", "points": int(n),
            "overall_accuracy": _r(po, 4), "kappa": _r((po - pe) / (1 - pe), 4) if pe < 1 else None,
            "per_class": [{"code": i, "name": names[i]["name"], "points": int(rows[i]),
                           "producers_accuracy": _r(matrix[i][i] / rows[i], 4) if rows[i] else None,
                           "users_accuracy": _r(matrix[i][i] / cols[i], 4) if cols[i] else None} for i in range(k)],
            "matrix": matrix}


def label_areas(pre: dict[str, Any]) -> tuple[dict[int, float], float]:
    """({class: consensus-label km²}, area km²) from stage 1 (the 'no label' group counts towards the area only)."""
    k = len(classes())
    groups = {int(g["class"]): float(g["sum"] or 0.0) for g in ((pre.get("label_km2") or {}).get("groups") or [])}
    return {c: groups.get(c, 0.0) for c in range(k)}, sum(groups.values())


def fallback_classes(pre: dict[str, Any]) -> list[int]:
    """Classes whose consensus labels cannot supply min_samples_per_class points (labelled km² ÷ pixel area at scale_m):
    they are trained on WorldCover-only labels instead."""
    c = MC.lulc()
    px_km2 = int(c["scale_m"]) ** 2 / 1e6
    need = int(c["labels"]["min_samples_per_class"])
    areas, _ = label_areas(pre)
    return [code for code, km2_ in areas.items() if km2_ / px_km2 < need]


def parse(pre: dict[str, Any], raw: dict[str, Any] | None, *, year: int, benchmark: bool = False,
          fallback: list[int] | None = None) -> dict[str, Any]:
    """Interpret the two stages' raw sums. A value that was not measured is null with a reason, never 0."""
    c = MC.lulc()
    names = classes()
    k = len(names)
    n_scenes = int(pre.get("scenes") or 0)
    min_scenes = int(c["landsat"]["min_scenes"])
    label_km2, aoi_km2 = label_areas(pre)
    fallback = sorted(fallback or [])
    labels = {"rule": (f"WorldCover {int(c['reference_year'])} class where Dynamic World's own label is the same class in at least "
                       f"{float(c['labels']['dw_min_agreement_frequency']) * 100:.0f} % of the year's clear Dynamic World images"),
              "consensus_km2": {names[i]["key"]: _r(label_km2.get(i, 0.0)) for i in range(k)},
              "fallback_classes": [names[i]["name"] for i in fallback],
              "fallback_rule": (f"Fewer than {int(c['labels']['min_samples_per_class'])} consensus samples available: trained on "
                                "WorldCover-only labels for this class." if fallback else None)}
    inputs = {"landsat_scenes": n_scenes, "spacecraft": pre.get("spacecraft") or {}, "dynamic_world_images": int(pre.get("dw_images") or 0),
              "reference_label_km2": labels["consensus_km2"]}
    if n_scenes < min_scenes:
        return {"status": "UNAVAILABLE", "reason_code": "too_few_scenes", "inputs": inputs, "labels": labels,
                "reason": f"Only {n_scenes} Landsat scene{'s' if n_scenes != 1 else ''} over this area in {year}; at least {min_scenes} are needed."}
    if raw is None:
        return {"status": "UNAVAILABLE", "reason_code": "not_measured", "inputs": inputs, "labels": labels, "reason": "The map was not measured."}
    k1 = k + 1
    by = [[0.0] * 4 for _ in range(k)]                 # per map class: km², low km², confidence × km², stable km²
    pairs: dict[int, float] = {}                        # (map class × 5 + WorldCover class) → km², WorldCover known
    for code, sums in _groups(raw.get("pairs"), "pair").items():
        i, j = divmod(int(code), k1)
        if not 0 <= i < k:
            continue
        vals = [float(v or 0.0) for v in sums]
        for n in range(4):
            by[i][n] += vals[n]
        if j < k:
            pairs[i * k + j] = pairs.get(i * k + j, 0.0) + vals[0]
    classified = sum(r[0] for r in by)
    if classified <= 0:
        return {"status": "UNAVAILABLE", "reason_code": "no_clear_pixels", "inputs": inputs, "labels": labels,
                "reason": f"No pixel of this area had a clear Landsat observation in {year}."}
    sample = {int(float(kk)): int(v) for kk, v in (raw.get("sample") or {}).items()}
    min_pts = int(c["labels"]["min_samples_per_class"])
    out_classes = []
    for i, n in enumerate(names):
        a, low, conf, _st = by[i]
        out_classes.append({**n, "area_km2": _r(a), "share": _r(a / classified, 4), "training_points": sample.get(i, 0),
                            "label_source": "WorldCover only (fallback)" if i in fallback else "WorldCover + Dynamic World",
                            "low_confidence_share": _r(low / a, 4) if a > 0 else None, "mean_confidence": _r(conf / a, 4) if a > 0 else None})
    flags = [f"{names[i]['name']}: too few consensus labels; trained on WorldCover-only labels (fallback)." for i in fallback]
    flags += [f"{n['name']}: only {sample.get(i, 0)} training points (fewer than {min_pts}); its area is less certain."
              for i, n in enumerate(names) if sample.get(i, 0) < min_pts]
    doc: dict[str, Any] = {
        "status": "READY", "year": year, "inputs": inputs, "labels": labels, "flags": flags,
        "aoi_km2": _r(aoi_km2 or classified), "classified_km2": _r(classified), "stats_scale_m": int(c.get("stats_scale_m") or c["scale_m"]),
        "low_confidence_share": _r(sum(r[1] for r in by) / classified, 4),
        "mean_confidence": _r(sum(r[2] for r in by) / classified, 4),
        "classes": out_classes,
        "agreement": {**agreement_from_pairs(pairs, k),
                      "reference": f"ESA WorldCover v200 ({int(c['agreement']['reference_year'])})",
                      "note": ("Agreement with another map, not accuracy." + (
                          f" WorldCover shows {int(c['agreement']['reference_year'])}; for {year}, real change since then also lowers it."
                          if year != int(c["agreement"]["reference_year"]) else ""))},
        "training": {"mode": "benchmark" if benchmark else ("label_transfer" if year != int(c["reference_year"]) else "reference_agreement"),
                     "points": sum(sample.values()), "points_per_class": {names[i]["key"]: sample.get(i, 0) for i in range(k)}},
    }
    if raw.get("threshold") is not None:
        stable = sum(r[3] for r in by)
        doc["training"]["transfer"] = {"threshold": _r(raw["threshold"], 4), "stable_km2": _r(stable),
                                       "stable_share": _r(stable / classified, 4), "reference_year": int(c["reference_year"])}
    if raw.get("validation") is not None:
        doc["accuracy"] = accuracy_from_matrix([[float(v) for v in row] for row in raw["validation"]])
    return doc


def parse_transitions(raw: dict[str, Any]) -> dict[str, Any]:
    names = classes()
    k = len(names)
    m = [[0.0] * k for _ in range(k)]
    for code, km2 in _groups(raw, "pair").items():
        i, j = divmod(code, k)
        if 0 <= i < k and 0 <= j < k:
            m[i][j] += float(km2 or 0.0)
    total = sum(map(sum, m))
    net = [{"key": names[c]["key"], "name": names[c]["name"], "color": names[c]["color"],
            "from_km2": _r(sum(m[c])), "to_km2": _r(sum(row[c] for row in m)),
            "net_km2": _r(sum(row[c] for row in m) - sum(m[c])),
            "stable_km2": _r(m[c][c])} for c in range(k)]
    changed = total - sum(m[i][i] for i in range(k))
    top = sorted(((m[i][j], i, j) for i in range(k) for j in range(k) if i != j), reverse=True)[:5]
    return {"compared_km2": _r(total), "changed_km2": _r(changed), "changed_share": _r(changed / total, 4) if total else None,
            "matrix_km2": [[_r(v) for v in row] for row in m], "classes": net,
            "top": [{"from": names[i]["name"], "to": names[j]["name"], "km2": _r(v)} for v, i, j in top if v > 0]}


# ----------------------------------------------------------------------------- cache and jobs
def _key(aid: str, year: int, bench: bool = False) -> str:
    return f"{aid}-{year}-{version()}{'-bench' if bench else ''}"


def _change_key(aid: str, a: int, b: int) -> str:
    return f"{aid}-{a}-{b}-change-{version()}"


def _read(key: str) -> dict[str, Any] | None:
    doc = _memory.get(key)
    if doc is not None:
        return doc
    try:
        doc = json.loads((CACHE / f"{key}.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if doc.get("method_version") != version():
        return None
    _memory[key] = doc
    return doc


def _write(key: str, doc: dict[str, Any]) -> None:
    _memory[key] = doc
    try:
        CACHE.mkdir(parents=True, exist_ok=True)
        (CACHE / f"{key}.json").write_text(json.dumps(doc, ensure_ascii=False), encoding="utf-8")
    except OSError as e:
        log.warning("[lulc] cache write failed: %s", e)


def stored(aid: str, year: int) -> dict[str, Any] | None:
    """The stored map of an area and year (benchmark result first, when one exists), or None. Never computes."""
    return _read(_key(aid, year, True)) or _read(_key(aid, year))


def _envelope(aid: str, status: str, **extra: Any) -> dict[str, Any]:
    return {"aoi_id": aid, "status": status, "method_version": version(), "first_year": first_year(), "last_year": last_year(),
            "agreement_label": AGREEMENT_LABEL, "disclaimer": DISCLAIMER, **extra}


def layers_for(aid: str, doc: dict[str, Any]) -> list[dict[str, Any]]:
    y = doc["year"]
    base = f"/api/tiles/{aid}/lulc"
    conf = MC.lulc()["confidence"]
    return [
        {"id": "lulc", "label": f"Land cover {y}", "tiles": [f"{base}/lulc/{y}/{{z}}/{{x}}/{{y}}"],
         "legend": {"type": "classes", "classes": classes()}},
        {"id": "confidence", "label": f"Map confidence {y}", "tiles": [f"{base}/confidence/{y}/{{z}}/{{x}}/{{y}}"],
         "legend": {"type": "gradient", "min": round(1 / len(classes()), 2), "max": 1.0, "palette": list(conf["palette"]),
                    "unit": "share of votes", "note": f"Share of the forest's trees voting for the mapped class; below {conf['low']} is low confidence."}},
    ]


def present(aid: str, doc: dict[str, Any]) -> dict[str, Any]:
    out = {**_envelope(aid, doc["status"]), **doc}
    if doc.get("status") == "READY":
        out["layers"] = layers_for(aid, doc)
    return out


def _refusal(aid: str, target: dict[str, Any]) -> dict[str, Any] | None:
    c = MC.lulc()
    area = target.get("area_km2")
    if area is not None and area > float(c["max_aoi_km2"]):
        return _envelope(aid, "UNAVAILABLE", reason_code="area_too_large", retryable=False,
                         reason=(f"This area is {area:,.0f} km²; land-cover mapping is limited to {float(c['max_aoi_km2']):,.0f} km² per run "
                                 "(Earth Engine time and quota). Pick a smaller administrative area or draw a part of the city."))
    if area is not None and area < float(c["min_aoi_km2"]):
        return _envelope(aid, "UNAVAILABLE", reason_code="area_too_small", retryable=False,
                         reason=f"This area is {area:.2f} km²; land-cover mapping needs at least {float(c['min_aoi_km2']):g} km².")
    if not P.provider.credentials_configured():
        return _envelope(aid, "UNAVAILABLE", reason_code="ee_unconfigured", retryable=False,
                         reason="Google Earth Engine is not configured on this server, so land-cover maps cannot be made.")
    return None


def busy() -> bool:
    """Another Earth Engine job (a land-cover map or change, or a quick scan) is running on this server."""
    from . import carbon_series as cs, quickscan as qs   # noqa: PLC0415
    return any(not f.done() for f in list(_running.values()) + list(qs._running.values()) + list(cs._running.values()))


def _is_busy_error(e: Exception) -> bool:
    t = str(e).lower()
    return "concurrent aggregations" in t or "too many concurrent" in t


def _ee_call(fn: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
    """An Earth Engine request, retried with back-off when Earth Engine refuses it for concurrency."""
    for delay in (*RETRY_DELAYS_S, None):
        try:
            return fn(*args, **kwargs)
        except Exception as e:  # noqa: BLE001
            if delay is None or not _is_busy_error(e):
                raise
            log.info("[lulc] Earth Engine busy (%s); retrying in %.0f s", str(e)[:80], delay)
            _sleep(delay)
    raise AssertionError("unreachable")


def status(aid: str, year: int | None = None) -> dict[str, Any]:
    """Stored map, PROCESSING (with progress), a recent failure, or NOT_RUN. Never computes."""
    aoi = analysis.aoi_doc(aid)
    y = validate_year(year)
    doc = stored(aid, y)
    if doc is not None:
        return present(aid, doc)
    key = _key(aid, y)
    fut = _running.get(key)
    if fut is not None and not fut.done():
        return _envelope(aid, "PROCESSING", year=y, progress=_progress.get(key) or {"stage": 0, "stages": len(STAGES), "label": "Queued"})
    fail = _failures.get(key)
    if fail and time.monotonic() - fail[2] < FAILURE_TTL_S:
        return _envelope(aid, "UNAVAILABLE", year=y, reason=fail[0], reason_code=fail[1], retryable=True)
    blocked = _refusal(aid, analysis.analysis_target(aoi))
    return _envelope(aid, "NOT_RUN", year=y, restricted_mode=quickscan.restricted_mode(),
                     **({"blocked": {k: blocked[k] for k in ("reason_code", "reason", "retryable")}} if blocked else {}))


def start(aid: str, year: int | None = None) -> dict[str, Any]:
    aoi = analysis.aoi_doc(aid)
    y = validate_year(year)
    doc = stored(aid, y)
    # A stored reference-label map is re-run once hand-labelled benchmark assets exist for the area and year.
    if doc is not None and (doc.get("benchmark_assets") or not benchmark_assets(aid, y)):
        return present(aid, doc)
    target = analysis.analysis_target(aoi)
    refused = _refusal(aid, target)
    if refused is not None:
        return {**refused, "year": y}
    key = _key(aid, y, doc is not None)
    with _lock:
        fut = _running.get(key)
        if fut is None or fut.done():
            if busy():
                return _envelope(aid, "UNAVAILABLE", year=y, reason=BUSY_MESSAGE, reason_code="ee_busy", retryable=True)
            _failures.pop(key, None)
            _progress[key] = {"stage": 0, "stages": len(STAGES), "label": "Queued", "queued_at": time.time()}
            log.info("[lulc] QUEUED aoi=%s year=%s area_km2=%s", aid, y, target.get("area_km2"))
            _running[key] = _submit(_run, aid, y, key, target["geometry"], target.get("area_km2"))
    return status(aid, y)


def _stage(key: str, i: int, t0: float) -> None:
    _progress[key] = {"stage": i + 1, "stages": len(STAGES), "label": STAGES[i], "started_at": time.time() - (time.monotonic() - t0),
                      "elapsed_s": round(time.monotonic() - t0, 1)}


def _public_failure(e: Exception, slow: dict[str, Any] | None) -> tuple[str, str]:
    text = str(e)
    if isinstance(e, P.EarthEngineError) and e.code in ("ee_unconfigured",):
        return e.message, e.code
    if _is_busy_error(e):
        return BUSY_MESSAGE, "ee_busy"
    if "Too Many Requests" in text or "429" in text:
        return "Earth Engine is throttling requests right now; run the map again in a few minutes.", "ee_throttled"
    if any(w in text.lower() for w in ("deadline", "timed out", "timeout")):
        return "Earth Engine took too long to answer; run the map again, or choose a smaller area.", "ee_timeout"
    if "quota" in text.lower() or "restricted" in text.lower():
        return "Earth Engine's free compute quota is used up right now; run the map again later.", "quota_restricted"
    if "memory" in text.lower():
        return "Earth Engine ran out of memory for this area; choose a smaller area.", "ee_memory"
    return "The land-cover map could not be computed right now.", "lulc_failed"


def _run(aid: str, y: int, key: str, geometry: dict[str, Any], area_km2: float | None) -> None:
    t0 = time.monotonic()
    slow = quickscan.restricted_mode()
    try:
        with Q.request_deadline(slow["deadline_s"]) if slow else contextlib.nullcontext():
            _stage(key, 0, t0)
            pre = _ee_call(L.precheck, geometry, y)
            fallback = fallback_classes(pre)
            raw = None
            bench = None
            if int(pre.get("scenes") or 0) >= int(MC.lulc()["landsat"]["min_scenes"]):
                _stage(key, 1, t0)
                bench = benchmark_assets(aid, y)
                if bench:
                    ee = P._ee()
                    raw = _ee_call(L.measure, geometry, y, ee.FeatureCollection(bench[0]), ee.FeatureCollection(bench[1]))
                else:
                    raw = _ee_call(L.measure, geometry, y, fallback=fallback)
        doc = parse(pre, raw, year=y, benchmark=bool(bench), fallback=fallback)
    except Exception as e:  # noqa: BLE001 — Earth Engine / network; public reason only
        reason, code = _public_failure(e, slow)
        log.warning("[lulc] FAILED aoi=%s year=%s after %.1fs: %s: %s", aid, y, time.monotonic() - t0, type(e).__name__, str(e)[:300])
        _failures[key] = (reason, code, time.monotonic())
        _progress.pop(key, None)
        return
    doc = {**doc, "year": y, "aoi_id": aid, "method_version": version(), "benchmark_assets": list(bench) if bench else None,
           "fallback_codes": fallback,
           "computed_at": datetime.now(timezone.utc).isoformat(timespec="seconds"), "elapsed_s": round(time.monotonic() - t0, 1),
           "analysed_area_km2": area_km2, "restricted_mode": bool(slow)}
    _write(_key(aid, y, bool(bench)), doc)
    _progress.pop(key, None)
    log.info("[lulc] %s aoi=%s year=%s in %.1fs%s", doc["status"], aid, y, doc["elapsed_s"], " (benchmark)" if bench else "")


# ----------------------------------------------------------------------------- change between two stored years
def change_status(aid: str, from_year: int, to_year: int) -> dict[str, Any]:
    analysis.aoi_doc(aid)
    a, b = validate_year(from_year), validate_year(to_year)
    if a >= b:
        raise LulcError("invalid_request", "The second year must be after the first.")
    key = _change_key(aid, a, b)
    base = {"from_year": a, "to_year": b}
    doc = _read(key)
    if doc is not None:
        return {**_envelope(aid, "READY"), **doc, "layers": [{"id": "change", "label": f"Change {a} → {b}",
                "tiles": [f"/api/tiles/{aid}/lulcchange/{a}/{b}/{{z}}/{{x}}/{{y}}"],
                "legend": {"type": "classes", "classes": classes(), "note": "Only pixels whose class changed, coloured by their new class."}}]}
    fut = _running.get(key)
    if fut is not None and not fut.done():
        return _envelope(aid, "PROCESSING", **base, progress=_progress.get(key))
    fail = _failures.get(key)
    if fail and time.monotonic() - fail[2] < FAILURE_TTL_S:
        return _envelope(aid, "UNAVAILABLE", **base, reason=fail[0], reason_code=fail[1], retryable=True)
    missing = [y for y in (a, b) if (stored(aid, y) or {}).get("status") != "READY"]
    if missing:
        return _envelope(aid, "NOT_RUN", **base, missing_years=missing,
                         reason=f"Map {' and '.join(map(str, missing))} first, then compare.")
    return _envelope(aid, "NOT_RUN", **base)


def change_start(aid: str, from_year: int, to_year: int) -> dict[str, Any]:
    st = change_status(aid, from_year, to_year)
    if st["status"] != "NOT_RUN" or st.get("missing_years"):
        return st
    a, b = st["from_year"], st["to_year"]
    key = _change_key(aid, a, b)
    geometry = analysis.analysis_target(analysis.aoi_doc(aid))["geometry"]
    fa, fb = fallback_for(aid, a), fallback_for(aid, b)

    def run() -> None:
        t0 = time.monotonic()
        _progress[key] = {"stage": 1, "stages": 1, "label": f"Comparing the {a} and {b} maps", "elapsed_s": 0}
        try:
            doc = parse_transitions(_ee_call(L.transitions, geometry, a, b, fa, fb))
        except Exception as e:  # noqa: BLE001
            reason, code = _public_failure(e, None)
            log.warning("[lulc] change FAILED aoi=%s %s-%s: %s", aid, a, b, str(e)[:300])
            _failures[key] = (reason, code, time.monotonic())
            _progress.pop(key, None)
            return
        _write(key, {**doc, "from_year": a, "to_year": b, "method_version": version(), "elapsed_s": round(time.monotonic() - t0, 1),
                     "computed_at": datetime.now(timezone.utc).isoformat(timespec="seconds")})
        _progress.pop(key, None)
    with _lock:
        fut = _running.get(key)
        if fut is None or fut.done():
            if busy():
                return _envelope(aid, "UNAVAILABLE", from_year=a, to_year=b, reason=BUSY_MESSAGE, reason_code="ee_busy", retryable=True)
            _failures.pop(key, None)
            _running[key] = _submit(run)
    return change_status(aid, a, b)


def fallback_for(aid: str, year: int) -> tuple[int, ...]:
    """The fallback classes a stored map was trained with (tiles and change tables rebuild the same forest)."""
    return tuple((stored(aid, year) or {}).get("fallback_codes") or ())


def series(aid: str) -> dict[str, Any]:
    """Every offered year of an area: its stored map's class areas, scene count and agreement, or its state (NOT_RUN /
    PROCESSING / UNAVAILABLE). Read-only — never computes."""
    analysis.aoi_doc(aid)
    out = []
    for y in years():
        d = stored(aid, y)
        if d and d.get("status") == "READY":
            out.append({"year": y, "status": "READY", "classes": [{"key": c["key"], "area_km2": c["area_km2"], "share": c["share"]} for c in d["classes"]],
                        "landsat_scenes": d["inputs"]["landsat_scenes"], "agreement": (d.get("agreement") or {}).get("overall"),
                        "training_mode": d["training"]["mode"]})
        else:
            st = status(aid, y)
            out.append({"year": y, "status": st["status"], "landsat_scenes": (st.get("inputs") or {}).get("landsat_scenes"),
                        "reason": st.get("reason")})
    return {"aoi_id": aid, "method_version": version(), "classes": classes(), "years": out}


def training_loader(aid: str, year: int) -> Callable[[], Any] | None:
    """For tiles of a benchmark-mode map: rebuild its hand-labelled training collection (same forest as measured)."""
    doc = stored(aid, year) or {}
    assets = doc.get("benchmark_assets")
    if not assets:
        return None
    return lambda: P._ee().FeatureCollection(assets[0])
