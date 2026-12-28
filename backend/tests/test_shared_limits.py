"""The forest-change area limit is ONE value (shared/limits.json), read by the backend and the frontend alike."""

import json
import re
from pathlib import Path

from app.config import MAX_FOREST_CHANGE_AREA_KM2, settings

REPO = Path(__file__).resolve().parents[2]
SHARED = REPO / "shared" / "limits.json"


def test_backend_limit_is_the_shared_value():
    assert MAX_FOREST_CHANGE_AREA_KM2 == json.loads(SHARED.read_text(encoding="utf-8"))["MAX_FOREST_CHANGE_AREA_KM2"] == 1500
    assert settings.interactive_max_km2 == MAX_FOREST_CHANGE_AREA_KM2


def test_frontend_reads_the_same_file():
    src = (REPO / "frontend" / "src" / "lib" / "limits.ts").read_text(encoding="utf-8")
    assert "from '../../../shared/limits.json'" in src and "shared.MAX_FOREST_CHANGE_AREA_KM2" in src


def test_no_hardcoded_forest_limit_left_in_code():
    """The number itself appears in no backend service or frontend source file (tests and the shared file excepted)."""
    pattern = re.compile(r"(?<![\d.])1[,_]?500(?:\.0)?(?![\d])")
    allowed = re.compile(r"retryDelay|RETRY_DELAY|waitForTimeout|MAX_SEGMENT_CHARS|area_ha'\], 0, 7, 1500")   # unrelated 1500s
    offenders = []
    files = [*(REPO / "backend" / "app").rglob("*.py"), *(p for p in (REPO / "frontend" / "src").rglob("*.ts*") if ".test." not in p.name)]
    for f in files:
        for i, line in enumerate(f.read_text(encoding="utf-8").splitlines(), 1):
            if pattern.search(line) and not allowed.search(line) and ("km²" in line or "km2" in line.lower()):
                offenders.append(f"{f.relative_to(REPO)}:{i}: {line.strip()[:120]}")
    assert not offenders, "\n".join(offenders)
