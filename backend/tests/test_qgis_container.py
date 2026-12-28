"""Phase 1 of the QGIS stage: the QGIS backend image (backend/Dockerfile), local compose, secrets kept out, and the
headless qgis_process self-check (scripts/qgis_selfcheck.py).

- On the host: static checks of the Dockerfile / compose / ignore files, and the self-check against a fake qgis_process.
- Inside the image (`docker compose run --rm test`): the same file also runs the REAL qgis_process check; the host-file
  checks skip there because the repository files are not in the image.
"""

from __future__ import annotations

import importlib.util
import re
import shutil
import subprocess
from pathlib import Path

import pytest

BACKEND = Path(__file__).resolve().parents[1]
REPO = BACKEND.parent
DOCKERFILE = BACKEND / "Dockerfile"
COMPOSE = REPO / "docker-compose.yml"
ENV_EXAMPLE = REPO / ".env.docker.example"

spec = importlib.util.spec_from_file_location("qgis_selfcheck", BACKEND / "scripts" / "qgis_selfcheck.py")
selfcheck = importlib.util.module_from_spec(spec)
spec.loader.exec_module(selfcheck)

host_files = pytest.mark.skipif(not DOCKERFILE.exists(), reason="repository files are not present (running inside the image)")
SECRET_NAMES = ("EE_SERVICE_ACCOUNT_JSON", "GEMINI_API_KEY", "ANTHROPIC_API_KEY", "SUPABASE_JWT_SECRET")


# ----------------------------------------------------------------------------- the image definition
@host_files
def test_qgis_image_is_pinned_to_an_ltr_version_tag_and_digest():
    text = DOCKERFILE.read_text(encoding="utf-8")
    version = re.search(r"^ARG QGIS_VERSION=(\d+\.\d+\.\d+)$", text, re.M).group(1)
    image = re.search(r"^ARG QGIS_IMAGE=(\S+)$", text, re.M).group(1)
    m = re.fullmatch(r"qgis/qgis:(\d+\.\d+\.\d+)-[a-z]+@sha256:[0-9a-f]{64}", image)
    assert m, f"QGIS image must be pinned as qgis/qgis:<x.y.z>-<distro>@sha256:<digest>, got {image}"
    assert m.group(1) == version, "QGIS_VERSION and the QGIS_IMAGE tag must name the same release"
    assert not re.search(r"qgis/qgis:(latest|ltr|stable|nightly)\b", text), "no floating QGIS tags"
    assert "FROM ${QGIS_IMAGE} AS base" in text


@host_files
def test_image_runs_qgis_headless_and_checks_it_at_build_time():
    text = DOCKERFILE.read_text(encoding="utf-8")
    assert "QT_QPA_PLATFORM=offscreen" in text and "QGIS_EXPECTED_VERSION=${QGIS_VERSION}" in text
    base = text.split("FROM base AS test")[0]
    assert "RUN /opt/venv/bin/python scripts/qgis_selfcheck.py" in base, "the self-check must run in the shared base stage"
    assert base.index("USER terratrace") < base.index("scripts/qgis_selfcheck.py"), "checked as the non-root runtime user"
    stages = re.findall(r"^FROM \S+ AS (\w+)$", text, re.M)
    assert stages == ["base", "test", "runtime"], "runtime must be the last (default) stage"
    assert "PATH=/opt/venv" not in text, "the backend venv must not shadow the system Python that QGIS's GDAL scripts use"


@host_files
def test_no_secret_is_copied_into_the_image():
    text = DOCKERFILE.read_text(encoding="utf-8")
    copies = re.findall(r"^COPY\s+(.+)$", text, re.M)
    assert copies and not [c for c in copies if re.search(r"\.env|\.json|secret|credential|key", c, re.I)]
    assert not re.search(r"^ENV .*(API_KEY|SECRET|SERVICE_ACCOUNT)", text, re.M)
    ignore = (BACKEND / "Dockerfile.dockerignore").read_text(encoding="utf-8").splitlines()
    for pattern in (".env", ".env.*", "**/.env", "*service-account*.json", ".env.docker", "secrets/"):
        assert pattern in ignore, f"backend/Dockerfile.dockerignore must exclude {pattern}"
    assert "backend/tests/" not in ignore, "the test stage needs backend/tests"


# ----------------------------------------------------------------------------- compose and secrets
@host_files
def test_compose_takes_secrets_from_environment_only():
    text = COMPOSE.read_text(encoding="utf-8")
    assert "dockerfile: backend/Dockerfile" in text and "path: .env.docker" in text and "required: false" in text
    assert '"127.0.0.1:8002:8000"' in text, "loopback only, and not the run-dev.ps1 port 8001"
    for name in SECRET_NAMES:
        assert not re.search(rf"{name}\s*[:=]", text), f"{name} must not be set in docker-compose.yml"
    assert "secrets:" not in text and ".json:" not in text, "no key files are mounted: environment variables only"


@host_files
def test_env_example_names_every_secret_with_an_empty_value():
    lines = [l for l in ENV_EXAMPLE.read_text(encoding="utf-8").splitlines() if l and not l.startswith("#")]
    values = dict(l.split("=", 1) for l in lines)
    for name in SECRET_NAMES:
        assert name in values and values[name] == "", f"{name} must be listed with an empty value"


@host_files
@pytest.mark.skipif(not shutil.which("git") or not (REPO / ".git").exists(), reason="needs git and the repository")
def test_local_secret_files_are_git_ignored():
    def ignored(path: str) -> bool:
        return subprocess.run(["git", "check-ignore", "-q", path], cwd=REPO).returncode == 0
    for path in (".env.docker", "secrets/ee-service-account.json", "backend/.env", "my-service-account.json"):
        assert ignored(path), f"{path} must be git-ignored"
    assert not ignored(".env.docker.example"), "the template itself is committed"


# ----------------------------------------------------------------------------- the self-check (fake qgis_process)
VERSION_OUT = "QGIS 3.44.16-Solothurn 'Solothurn' (abc123)\nQGIS code revision abc123\nPython version 3.14.0\nGDAL/OGR version 3.11.0\n"
LIST_OUT = "Available algorithms\n\ngdal\tGDAL\n\tgdal:sieve\tSieve\n\tgdal:translate\tTranslate (convert format)\n" \
           "native\tQGIS (native c++)\n\tnative:rasterlayeruniquevaluesreport\tRaster layer unique values report\n" \
           "\tnative:zonalstatisticsfb\tZonal statistics\n\tnative:buffer\tBuffer\n"


def fake(version=VERSION_OUT, listing=LIST_OUT, codes=(0, 0), timeout_on=None, calls=None):
    def run(cmd, **kw):
        if calls is not None:
            calls.append((cmd, kw))
        arg = cmd[1]
        if timeout_on == arg:
            raise subprocess.TimeoutExpired(cmd, kw.get("timeout"))
        i = 0 if arg == "--version" else 1
        return subprocess.CompletedProcess(cmd, codes[i], version if i == 0 else listing, "boom" if codes[i] else "")
    return run


def test_selfcheck_passes_and_reports_version_and_algorithms():
    calls = []
    r = selfcheck.check(exe="/usr/bin/qgis_process", run=fake(calls=calls), expected_version="3.44.16")
    assert r["ok"] is True and r["error"] is None and r["qgis_version"] == "3.44.16" and r["algorithm_count"] == 5
    assert all(r["required"].values())
    for cmd, kw in calls:   # always headless, never with the backend's virtualenv
        assert kw["env"]["QT_QPA_PLATFORM"] == "offscreen" and "VIRTUAL_ENV" not in kw["env"] and kw["timeout"] > 0


def test_selfcheck_refuses_a_different_qgis_version():
    r = selfcheck.check(exe="q", run=fake(), expected_version="3.44.15")
    assert r["ok"] is False and r["error"]["code"] == "qgis_version_mismatch" and "3.44.16" in r["error"]["message"]


def test_selfcheck_names_missing_algorithms():
    r = selfcheck.check(exe="q", run=fake(listing=LIST_OUT.replace("\tgdal:sieve\tSieve\n", "")), expected_version="")
    assert r["error"]["code"] == "qgis_algorithms_missing" and "gdal:sieve" in r["error"]["message"]
    assert r["required"]["gdal:sieve"] is False


@pytest.mark.parametrize("case, code", [
    ({"timeout_on": "--version"}, "qgis_process_timeout"),
    ({"timeout_on": "list"}, "qgis_process_timeout"),
    ({"codes": (1, 0)}, "qgis_process_failed"),
    ({"codes": (0, 2)}, "qgis_process_failed"),
    ({"version": "garbage\n"}, "qgis_version_unparsed"),
])
def test_selfcheck_failures_are_structured_errors(case, code):
    r = selfcheck.check(exe="q", run=fake(**case), expected_version="")
    assert r["ok"] is False and r["error"]["code"] == code and r["error"]["message"]


def test_selfcheck_without_qgis_installed(monkeypatch):
    monkeypatch.setattr(selfcheck.shutil, "which", lambda name: None)
    assert selfcheck.check()["error"]["code"] == "qgis_process_not_found"


# ----------------------------------------------------------------------------- the real thing (inside the image)
@pytest.mark.skipif(not shutil.which("qgis_process"), reason="QGIS is not installed here (runs inside the QGIS image)")
def test_real_qgis_process_runs_headless():
    r = selfcheck.check()
    assert r["ok"], r["error"]
