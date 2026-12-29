# syntax=docker/dockerfile:1.7
# TERRATRACE backend WITH QGIS processing (`qgis_process`), for the land-cover post-processing stage.
# The repository-root ./Dockerfile (python:3.14-slim, no QGIS) is unchanged and still builds the plain backend.
#
# Build from the REPOSITORY ROOT (the app also needs shared/ and two paths of analysis/):
#   docker compose build backend
#   docker build -f backend/Dockerfile -t terratrace-backend-qgis .
# Stages: base (QGIS + app + build-time QGIS self-check) → test (adds pytest and the tests) → runtime (default, last).
# Build context filter: backend/Dockerfile.dockerignore (used instead of ./.dockerignore for this Dockerfile).
#
# Secrets: NONE are copied into the image. Earth Engine (EE_SERVICE_ACCOUNT_JSON) and API keys come from environment
# variables at run time only (docker-compose.yml reads them from the git-ignored .env.docker).

# QGIS 3.44 LTR, pinned by version tag AND digest — a tag can be re-pushed, a digest cannot. 3.44.16-resolute (Ubuntu
# 26.04 variant) is what Docker Hub's floating "ltr" tag pointed to when this was written (pushed 2026-11-22).
# To upgrade: change QGIS_VERSION and QGIS_IMAGE together (tag + its new digest), rebuild; the self-check below fails the
# build if the installed QGIS is not QGIS_VERSION.
ARG QGIS_VERSION=3.44.16
ARG QGIS_IMAGE=qgis/qgis:3.44.16-resolute@sha256:9747181506ed024cd805532a2bb301abfb45a2b1a681902e259d5a9f9baaf66f

FROM ${QGIS_IMAGE} AS base
ARG QGIS_VERSION

# QT_QPA_PLATFORM=offscreen: QGIS runs without a display. HOME / XDG_RUNTIME_DIR: QGIS writes its profile there, so they
# must exist and belong to the (non-root) runtime user.
ENV DEBIAN_FRONTEND=noninteractive \
    QT_QPA_PLATFORM=offscreen \
    QGIS_EXPECTED_VERSION=${QGIS_VERSION} \
    HOME=/srv/home \
    XDG_RUNTIME_DIR=/srv/home/.runtime \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PORT=8000 \
    TT_CACHE_DIR=/data \
    TT_ANALYSIS_DIR=/srv/analysis

# The backend runs in its OWN virtualenv on the image's system Python (QGIS keeps the system Python and its packages for
# itself; the venv is deliberately NOT put on PATH, so QGIS's GDAL scripts never run with the backend's packages).
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3-venv \
    && rm -rf /var/lib/apt/lists/* \
    && python3 -c "import sys; assert sys.version_info >= (3, 12), 'the backend needs Python >= 3.12, the image has ' + sys.version" \
    && python3 -m venv /opt/venv

WORKDIR /srv/backend
COPY backend/requirements.txt ./requirements.txt
RUN grep -v '^pytest' requirements.txt > /tmp/requirements.txt \
    && /opt/venv/bin/pip install -r /tmp/requirements.txt \
    && rm /tmp/requirements.txt

# What the app needs at run time (same set as ./Dockerfile): the shared limits, the quick scan's Landsat code, the app.
COPY shared /srv/shared
COPY analysis/config.toml /srv/analysis/config.toml
COPY analysis/terratrace_analysis /srv/analysis/terratrace_analysis
COPY backend/app ./app
COPY backend/config.toml ./config.toml
COPY backend/scripts ./scripts

RUN useradd --system --uid 10001 --home-dir /srv/home --create-home terratrace \
    && mkdir -p /data "$XDG_RUNTIME_DIR" \
    && chmod 700 "$XDG_RUNTIME_DIR" \
    && chown -R terratrace /data /srv/home
USER terratrace

# Fails the build unless, headless and as the runtime user: `qgis_process --version` reports QGIS_VERSION and
# `qgis_process list` includes every algorithm the post-processing needs (scripts/qgis_selfcheck.py prints the JSON).
RUN /opt/venv/bin/python scripts/qgis_selfcheck.py


# ---------------------------------------------------------------------------------------------------------------------
FROM base AS test
USER root
RUN /opt/venv/bin/pip install "pytest>=8"
COPY backend/pytest.ini ./pytest.ini
COPY backend/tests ./tests
RUN chown -R terratrace /srv/backend/tests
USER terratrace
# Inside the image only the QGIS tests are meaningful (the full suite also reads frontend files): run them for real here.
CMD ["/opt/venv/bin/python", "-m", "pytest", "-q", "tests/test_qgis_container.py"]


# ---------------------------------------------------------------------------------------------------------------------
FROM base AS runtime
VOLUME ["/data"]
EXPOSE 8000

# Liveness only (no Earth Engine call), as in ./Dockerfile.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD /opt/venv/bin/python -c "import os, urllib.request; urllib.request.urlopen(f'http://127.0.0.1:{os.environ[\"PORT\"]}/api/health/live', timeout=4)"

# One process, one worker: analysis jobs, quick scans and rate limits live in this process's memory (see ./Dockerfile).
CMD ["sh", "-c", "exec /opt/venv/bin/uvicorn app.main:app --host 0.0.0.0 --port \"$PORT\" --workers 1 --proxy-headers --forwarded-allow-ips=\"${TT_FORWARDED_ALLOW_IPS:-*}\""]
