# Deploying TERRATRACE

| Part | Runs on | Production URL | Config in the repo |
|---|---|---|---|
| Frontend (React + Vite, static) | **Cloudflare Pages**, project `terratrace` | https://terratrace-7nm.pages.dev | `frontend/public/_headers` |
| Backend (FastAPI + Google Earth Engine) | **Render**, web service `terratrace-api` | https://terratrace-api-7phc.onrender.com | `render.yaml` (Blueprint) |
| Forest Change engine (optional) | **Cloudflare Worker** `terratrace-forest-worker` (Queues, Durable Objects, R2) | https://terratrace-forest-worker.terratrace-forest-worker.workers.dev (called by the backend only) | `cloudflare/forest-worker/` |
| Accounts, saved scans, community, avatars | **Supabase** (Auth, Postgres with Row Level Security, Storage) | `https://kmjranrbtlxbsvrtpxpl.supabase.co` | `supabase/migrations/` |

The browser talks to the frontend, the backend and Supabase only. The backend runs Forest Change analyses and serves
their map tiles through the Worker when `TT_FOREST_WORKER_URL` and `TT_FOREST_WORKER_TOKEN` are both set, and on Earth
Engine itself (the Python implementation, the scientific reference) when either is missing. Everything else (area
context, imagery, quick scans, land cover, carbon, chat) always runs in the backend.

Before going public, also read [docs/PRE_DEPLOYMENT.md](docs/PRE_DEPLOYMENT.md) (Gemini terms: free-tier review, EEA/UK/CH, 18+).

## Why the backend is a long-running service (not serverless)

An analysis is a background job polled by the browser and kept in the process's memory; a quick scan can take up to
15 minutes in Earth Engine restricted mode; results and map tiles are a file cache; rate limits are per process. So the
backend runs as **one instance with one worker**. It is set up for Render's **free plan** (no disk, sleeps when idle);
see [Switching to Starter + disk](#switching-to-starter--disk-later) to keep results across restarts.

## 0. Once

1. **Earth Engine service account** (a server cannot use your personal `earthengine authenticate` login):
   Google Cloud Console → project `terratrace-509821` → IAM & Admin → Service Accounts → Create (e.g. `terratrace-backend`)
   → roles **Earth Engine Resource Viewer** + **Service Usage Consumer**, plus `earthengine.maps.create` for map tiles
   → Keys → Add key → JSON. Keep the file outside the repository (it is git-ignored by name patterns, but never copy it
   into the repo).
2. **Supabase**: run every file in `supabase/migrations/` in order (section 4).

## 1. Backend on Render

1. Render → **New → Blueprint** → select the repository. Render reads `render.yaml` and creates `terratrace-api`
   (Python, root directory `backend`, **Free** plan, no disk, health check `/api/health/live`). Pushes to `main` deploy it.
2. **Environment → Secret Files → Add**: filename `ee-service-account.json`, contents = the JSON key. Render mounts it
   at `/etc/secrets/ee-service-account.json`, which `EE_SERVICE_ACCOUNT_KEY` points to.
3. Fill in the variables Render asks for (`sync: false`), deploy, then open `https://<service>.onrender.com/api/health`
   → `"analysis": {"status": "ready"}`.

**Build command:** `pip install -r requirements.txt`
**Start command:** `uvicorn app.main:app --host 0.0.0.0 --port $PORT --workers 1 --proxy-headers --forwarded-allow-ips="*"`
(equivalent: `python -m app`, which also reads `$PORT`).

### Render environment variables

| Name | What it is |
|---|---|
| `PYTHON_VERSION` | Python used for the build (`3.14.0`, set by `render.yaml`). |
| `EE_PROJECT` | Google Cloud project registered for Earth Engine (`terratrace-509821`). |
| `EE_SERVICE_ACCOUNT_KEY` | Path of the service-account JSON key — the Secret File `/etc/secrets/ee-service-account.json`. |
| `ALLOWED_ORIGINS` | Exact frontend origins allowed by CORS, comma-separated; no wildcards. Production: `https://terratrace-7nm.pages.dev`. |
| `TT_CACHE_DIR` | Where stored results, quick scans and tiles are kept. Free plan: `/tmp/terratrace-cache` (ephemeral, created at start). |
| `TT_TILE_CACHE_MB` | Map-tile cache budget in MB — `256` on the free plan's small ephemeral disk. |
| `TT_PRECOMPUTE_FEATURED` | `false` in production: featured investigations are computed when a visitor opens them, not after every start (saves Earth Engine quota). |
| `TT_FOREST_WORKER_URL` | Forest Change Worker origin (https, no path). Production: `https://terratrace-forest-worker.terratrace-forest-worker.workers.dev`. Unset = the backend runs Forest Change itself. |
| `TT_FOREST_WORKER_TOKEN` | **Secret.** That Worker's `TT_API_TOKEN` (section 3). Server-side only — never a `VITE_*` variable. Surrounding whitespace is ignored. |
| `TT_RESULT_STORE` | Optional. Unset (default) = computed results are also kept in the Worker's private R2 document store and survive restarts, whenever the two Worker variables are set. `off` = not used (rollback without a code deploy). |
| `SUPABASE_URL` | Supabase project URL; the backend verifies users' sign-in tokens with the project's public keys. |
| `GEMINI_API_KEY` | Google Gemini API key for Ask TerraTrace (secret; backend only). |
| `TT_CHAT_ENABLED` | `true` to switch Ask TerraTrace on. |
| `TT_LLM_TIER` | `free` or `paid` — which Gemini tier the key belongs to. |
| `DEV_DIAGNOSTICS` | Must stay `false` in production. |
| `TT_LLM_MODEL` | Optional: Gemini model override (e.g. when the default model is overloaded). |
| `ANTHROPIC_API_KEY` | Optional: AI-written analysis briefings (otherwise a deterministic briefing is used). |

`PORT` is set by Render itself. After changing a variable, use **Save, rebuild and deploy** (a plain save does not
restart the running instance).

### What the free plan means

- **Sleeps** after about 15 minutes without requests and takes up to a minute to wake. The site's nav badge shows
  "Waking up…" meanwhile, and turns grey ("Analysis offline") only if the backend still has not answered after its retries.
  An open tab checks every 60 s (paused while the tab is hidden), which keeps the backend awake while someone is using it.
- **The cache is empty on every start** (deploy, restart or wake): `TT_CACHE_DIR` is created then. Stored results,
  map tiles **and areas drawn by visitors** are gone; a drawn area must be drawn (or selected) again, and gets the same
  id. With the Forest Worker, its Forest Change map tiles stay cached in R2 across backend restarts, and so do the
  computed results, year histories, area contexts and imagery availability (the durable result store, below):
  after a wake the first request for a stored analysis reads it back instead of computing it again.
- **Running analyses are lost** if the service sleeps or restarts mid-run; the browser shows the analysis as failed and
  it can be run again.

### Switching to Starter + disk later

To keep stored results, quick scans and tiles across restarts and stop the sleeping:

1. In `render.yaml`, change `plan: free` to `plan: starter` and add under the service (same indent as `envVars`):
   ```yaml
       disk:
         name: terratrace-cache
         mountPath: /var/data
         sizeGB: 5
   ```
2. Set `TT_CACHE_DIR` to `/var/data/cache` and remove `TT_TILE_CACHE_MB` (the default, 1024 MB, fits the disk).
3. Commit and push; Render applies the Blueprint change (or do the same in the dashboard: Settings → Instance Type,
   Disks → Add Disk, Environment). A disk needs a paid instance and allows only one instance, which TERRATRACE needs anyway.
   The first start after the switch begins with an empty disk; results are computed and kept from then on.

## 2. Frontend on Cloudflare Pages

The site is built on this PC and uploaded with Wrangler (the Pages project has no Git connection). Every `VITE_`
variable is baked into the public bundle at build time: rebuild after changing one, and never put a secret in it.
`VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` come from `frontend/.env.local` (git-ignored); pass the others on the
command line:

```sh
cd frontend
npm ci
VITE_API_URL=https://terratrace-api-7phc.onrender.com VITE_SITE_URL=https://terratrace-7nm.pages.dev npm run build
wrangler pages deploy dist --project-name terratrace --branch main      # production deployment
```

| Name | What it is |
|---|---|
| `VITE_API_URL` | The backend's public origin, `https://terratrace-api-7phc.onrender.com` (`/api` is appended; no trailing `/api`). |
| `VITE_SUPABASE_URL` | Supabase project URL, `https://kmjranrbtlxbsvrtpxpl.supabase.co`. |
| `VITE_SUPABASE_ANON_KEY` | Supabase publishable (anon) key — public by design; never the secret / service_role key. |
| `VITE_SITE_URL` | The site's public URL, `https://terratrace-7nm.pages.dev` — makes the link-preview image URL absolute. |
| `VITE_AUTH_GOOGLE` | `true` only after Google sign-in is set up in Supabase (section 5); otherwise leave unset. |

`frontend/public/_headers` sets the security headers and the asset caching rules. After a deploy, the production URL
serves the new build within about a minute. The Vercel configuration (`frontend/vercel.json`) is kept as an alternative
host; set the same variables there.

## 3. Forest Change Worker (Cloudflare)

Optional: without it the backend runs Forest Change on Earth Engine itself. With it, analysis steps run on Cloudflare
Queues and Durable Objects (Free plan) and map tiles are cached in R2. The Worker sends Earth Engine the Python
backend's requests byte for byte; see [cloudflare/forest-worker/README.md](cloudflare/forest-worker/README.md) for the
design, tests, budgets and the one documented difference (Earth Engine's approximate observation-count medians, ±1).

```sh
cd cloudflare/forest-worker
wrangler login                                       # once
node scripts/production_deploy.mjs                   # plan (read-only)
EE_SA_KEY_PATH=<service-account key outside the repo> node scripts/production_deploy.mjs --apply
```

`--apply` creates the Queues `tt-forest-steps` and `tt-forest-steps-dlq` and the private R2 bucket `tt-forest-tiles`,
builds the Worker without the staging test hooks (and checks the bundle), deploys it, and sets the secrets
`EE_SA_EMAIL`, `EE_SA_PRIVATE_KEY` (piped from the key file, never printed) and `TT_API_TOKEN` (generated once, kept
in `%LOCALAPPDATA%\TerraTrace\forest-prod\api-token`). Then in Render set `TT_FOREST_WORKER_URL` to the Worker URL and
`TT_FOREST_WORKER_TOKEN` to the contents of that file, and **Save, rebuild and deploy**. A staging Worker
(`terratrace-forest-staging`, `scripts/staging_deploy.mjs`) is separate in every resource and token.

## 4. Supabase

1. **Migrations**, in order: `20261025120000_profiles.sql`, `20261117120000_saved_scans.sql`,
   `20261117130000_community.sql`, `20261118090000_repair_data_api.sql` (also reloads the API schema cache and shows a
   check table), `20261120090000_avatars_storage.sql` (profile-photo bucket).
2. **Authentication → URL Configuration**: Site URL = `https://terratrace-7nm.pages.dev`; Redirect URLs:
   `https://terratrace-7nm.pages.dev/**` and `http://localhost:5173/**` (plus a custom domain if any). The site asks
   Supabase to send people back to the page they signed up or reset their password on; a URL not on this list falls
   back to the Site URL.
3. **Authentication → Emails → SMTP**: set up custom SMTP before real users sign up (the built-in mailer only delivers
   to your own team and is rate-limited).

## 5. Google sign-in (optional)

Google Cloud → OAuth consent screen + OAuth client (Web): JavaScript origins = `https://terratrace-7nm.pages.dev` and
`http://localhost:5173`; redirect URI = `https://kmjranrbtlxbsvrtpxpl.supabase.co/auth/v1/callback`. Supabase →
Authentication → Providers → Google: paste the client ID and secret. Then rebuild the frontend with `VITE_AUTH_GOOGLE=true`.

## 6. After deploying — check

- `https://<backend>/api/health` → 200 with `analysis.status = ready`; `/api/me` without a token → 401.
- Worker: `GET <worker>/api/health` → `{"ok":true,…}`; any other route without the token → 401.
- The site's nav badge turns green ("Analysis service online"; "Waking up…" for up to a minute while a sleeping backend
  starts), Community lists the posts, Ask TerraTrace answers.
- One analysis of a small area: READY, forest / change / NDVI-change tiles load; with the Worker, `wrangler tail
  terratrace-forest-worker` shows the job's Queue steps.
- Browser dev tools → Network: no request carries a Gemini, Earth Engine or Worker key; Supabase requests carry only
  the anon key and the user's own token.

### Durable result store (Worker R2)

`backend/app/services/durable_store.py` ↔ `cloudflare/forest-worker/src/store.js` (`PUT|GET /api/store/:ns/:key`).

- **What is stored:** only documents the backend has just computed — `results` (READY / UNAVAILABLE / INVALID_ANALYSIS,
  never ERROR or diagnostic), `history`, `availability` (all keyed and checked by `method_version`) and `context`
  (by `context_version`). Old local files and documents read back from the store are never uploaded.
- **Where:** the production bucket `tt-forest-tiles`, prefix `store/v1/<ns>/<key>.json` (tiles use `<method>/s1/…`).
  The bucket stays private; only the Worker reads and writes it, and the store routes always need the Worker token.
  There is no delete and no listing route.
- **Integrity and provenance:** the SHA-256 of the body is checked by the Worker on write and by the backend on read;
  a mismatch, truncated JSON or metadata that does not match the key is a miss (the Worker answers 409 and keeps the
  object for inspection). Each object records its schema, version, producer, engine (`worker`/`python`), the backend
  commit (`RENDER_GIT_COMMIT`), computed and stored times. A restored result keeps its computed time as `stored_at`.
- **Method versions:** a Worker refuses documents of any method other than its own; the backend checks the version
  again after reading. After a method change, old objects are simply never asked for again (new keys).
- **Failure:** best effort — a store failure never fails or delays an analysis (writes run in the background); a miss is
  remembered for 10 minutes, an unavailable store for 1 minute.

## 7. Rollback

| What | How | Effect |
|---|---|---|
| Forest Change back to the Python backend | Render → Environment: delete `TT_FOREST_WORKER_URL` (or `TT_FOREST_WORKER_TOKEN`) → Save, rebuild and deploy | The backend runs analyses and tiles on Earth Engine itself, exactly as before the Worker. Nothing else changes. |
| Worker code | `wrangler deployments list --name terratrace-forest-worker`, then `wrangler rollback <version-id>` (in `cloudflare/forest-worker`) | The previous Worker version serves within seconds; Durable Object state and R2 tiles are kept. |
| Durable result store | Render → Environment: `TT_RESULT_STORE=off` → Save, rebuild and deploy (no code change) | The backend stops reading and writing the store and behaves as before (results on local disk only). Stored objects stay in R2 untouched; a Worker without the store route answers 404 to it, which the backend treats as a miss. |
| Frontend | Cloudflare dashboard → Workers & Pages → `terratrace` → Deployments → a previous production deployment → **Rollback** (or `wrangler pages deployment list --project-name terratrace` to find it) | The previous build is served at the production URL. |
| Backend code | Render → `terratrace-api` → Events / Manual Deploy → an earlier commit, or `git revert` on `main` | Render rebuilds and restarts (the free-plan cache starts empty). |

## Local development

```powershell
# backend/.env:         EE_PROJECT, SUPABASE_URL, GEMINI_API_KEY, TT_CHAT_ENABLED   (git-ignored)
# frontend/.env.local:  VITE_SUPABASE_URL, VITE_SUPABASE_ANON_KEY                   (git-ignored)
.\run-dev.ps1            # backend 127.0.0.1:8001 (new window) + Vite http://localhost:5173 (proxies /api)
```
