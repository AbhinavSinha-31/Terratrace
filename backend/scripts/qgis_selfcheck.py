"""Check that QGIS processing works headless in this environment, and print the result as JSON.

    python scripts/qgis_selfcheck.py            # exit 0 when QGIS is usable, 1 otherwise (JSON on stdout either way)

Runs `qgis_process --version` and `qgis_process list` with QT_QPA_PLATFORM=offscreen (no display), checks the version
against QGIS_EXPECTED_VERSION when that is set (the Docker image sets it from its pinned tag), and checks that every
algorithm the land-cover post-processing needs is installed. Standard library only, so it also runs during the image
build before any application code is involved. Every failure is a structured error {code, message}, never a traceback.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import time
from typing import Any, Callable

# Algorithms the land-cover post-processing (models/lulc_postprocess.model3) uses: speckle removal, class-area table,
# zonal statistics per polygon, and the GeoTIFF/COG writer.
REQUIRED_ALGORITHMS = ("gdal:sieve", "native:rasterlayeruniquevaluesreport", "native:zonalstatisticsfb", "gdal:translate")
TIMEOUT_S = 180.0
_VERSION = re.compile(r"^QGIS (\d+\.\d+\.\d+)", re.M)
_ALGORITHM = re.compile(r"^\s+([a-z0-9_]+:[a-z0-9_]+)\s", re.I | re.M)

Runner = Callable[..., subprocess.CompletedProcess]


def headless_env(base: dict[str, str] | None = None) -> dict[str, str]:
    """The environment qgis_process runs with: no display, and none of this application's virtualenv settings (QGIS
    embeds the SYSTEM Python, which must not pick up the backend's packages)."""
    env = dict(os.environ if base is None else base)
    env.setdefault("QT_QPA_PLATFORM", "offscreen")
    for k in ("VIRTUAL_ENV", "PYTHONHOME"):
        env.pop(k, None)
    return env


def _error(code: str, message: str, **extra: Any) -> dict[str, Any]:
    return {"ok": False, "error": {"code": code, "message": message}, **extra}


def _run(run: Runner, exe: str, args: list[str], timeout: float) -> subprocess.CompletedProcess:
    return run([exe, *args], capture_output=True, text=True, timeout=timeout, env=headless_env(), check=False)


def check(*, exe: str | None = None, run: Runner = subprocess.run, expected_version: str | None = None,
          required: tuple[str, ...] = REQUIRED_ALGORITHMS, timeout: float = TIMEOUT_S) -> dict[str, Any]:
    t0 = time.monotonic()
    exe = exe or shutil.which("qgis_process")
    if not exe:
        return _error("qgis_process_not_found", "qgis_process is not on PATH: QGIS is not installed in this environment.")
    expected_version = expected_version if expected_version is not None else (os.environ.get("QGIS_EXPECTED_VERSION") or None)
    out: dict[str, Any] = {"ok": False, "qgis_process": exe, "expected_version": expected_version}
    try:
        v = _run(run, exe, ["--version"], timeout)
    except subprocess.TimeoutExpired:
        return _error("qgis_process_timeout", f"`qgis_process --version` did not finish within {timeout:.0f} s.", **out)
    if v.returncode != 0:
        return _error("qgis_process_failed", f"`qgis_process --version` exited with status {v.returncode}.",
                      stderr=(v.stderr or "")[-2000:], **out)
    m = _VERSION.search(v.stdout or "")
    if not m:
        return _error("qgis_version_unparsed", "`qgis_process --version` printed no 'QGIS x.y.z' line.", stdout=(v.stdout or "")[:2000], **out)
    out["qgis_version"] = m.group(1)
    out["version_text"] = [line.strip() for line in (v.stdout or "").splitlines() if line.strip()][:12]
    if expected_version and m.group(1) != expected_version:
        return _error("qgis_version_mismatch", f"QGIS {m.group(1)} is installed but the image is pinned to {expected_version}.", **out)
    try:
        lst = _run(run, exe, ["list"], timeout)
    except subprocess.TimeoutExpired:
        return _error("qgis_process_timeout", f"`qgis_process list` did not finish within {timeout:.0f} s.", **out)
    if lst.returncode != 0:
        return _error("qgis_process_failed", f"`qgis_process list` exited with status {lst.returncode}.",
                      stderr=(lst.stderr or "")[-2000:], **out)
    algorithms = set(_ALGORITHM.findall(lst.stdout or ""))
    out["algorithm_count"] = len(algorithms)
    out["required"] = {a: a in algorithms for a in required}
    missing = [a for a in required if a not in algorithms]
    if missing:
        return _error("qgis_algorithms_missing", f"Required processing algorithms are missing: {', '.join(missing)}.", **out)
    out["ok"] = True
    out["error"] = None
    out["elapsed_s"] = round(time.monotonic() - t0, 2)
    return out


def main() -> int:
    result = check()
    print(json.dumps(result, indent=1))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
