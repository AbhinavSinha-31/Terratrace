# TerraTrace → production: plan

Status: **updated 2026-11-24** (first written 2026-10-25). Plan only: nothing in sections 5–6 is built yet.
This file replaces the 2026-10-25 roadmap and takes over the decisions D1–D7 and the phase estimates from the untracked
draft `PLAN.md` (same date). `docs/COMMUNITY_PLAN.md` and the unmerged `community` branch (SQLite, email + password)
are superseded: the community is built on Supabase on `main`.

Rules that still hold: nothing is simulated; every figure comes from a stored Earth Engine run, a published dataset or
the research pipeline, and says which; "agreement, not accuracy" for comparisons with other land-cover products;
Earth Engine credentials and the Supabase secret key stay on the server.

## 1. Where things stand (2026-11-24)

| Item | State | Where |
|---|---|---|
| Quick scan (Dynamic World land cover, Landsat LST, ESA CCI carbon) | **Done, merged** into `main` (through `production` → `feat/complete`). Its land cover and LST parts are now being replaced (section 3) | `services/quickscan.py`, `features/quickscan/` |
| Production hardening (old Phase 2) | **Done** 2026-10-25: tile rate limit, Dockerfile + `/api/health/live` + `--proxy-headers`, lazy MapLibre/ECharts, Vitest, accessibility 100, hardcoded-number audit, Gemini tier switch | [LIGHTHOUSE_REPORT.md](LIGHTHOUSE_REPORT.md), [HARDCODED_NUMBERS_AUDIT.md](HARDCODED_NUMBERS_AUDIT.md) |
| Supabase auth | **Done, merged** (`auth-supabase` → `31b393a`). Google + email sign-in, backend JWT verification with **PyJWT** (`PyJWT[crypto]`, JWKS), profiles with RLS, `GET /api/me` | `backend/app/auth.py`, `frontend/src/state/auth.ts`, `supabase/migrations/` |
| Saved scans ("My scans") | **Done**: `saved_scans` table, owner-only RLS. The headline snapshot is written by the browser (see 5-F) | `features/account/` |
| Community core | **Done** on `main`: posts, threaded comments, votes with trigger-kept scores, tags, avatars. Hosted Supabase still answers `PGRST205` until the repair migration is run (5-D) | `features/community/`, `20261117130000_community.sql` |
| Any-city land cover (LULC) | **Done** on branch `feature/lulc-any-city` (not merged into `main`, not pushed): per-area Random Forest on Landsat 8, 5 classes, maps for 2014–2025, change between any two years, **3,000 km² limit**, agreement with WorldCover 67–75 % on three cities, benchmark mode | [LULC_ANY_CITY.md](LULC_ANY_CITY.md), `services/lulc.py`, `features/lulc/` |
| Land tab fix | **Done**, committed `23aa3bf` on `feature/lulc-any-city`: the drawer's Land tab is "Land cover & carbon" (one land-cover result, drawn on open, + carbon up to 3,000 km²); the quick-scan panel is no longer in the drawer; tests updated | `AnalysisView.tsx`, `LulcPanel.tsx`, `CarbonPanel.tsx` |
| Multi-period UHI | **Method decided** 2026-11-24; a command-line script exists, untracked, in worktree `../TERRATRACE-uhi` (branch `feature/uhi-periods`). Not in the app | `backend/scripts/uhi_periods.py` |
| Noida–Ghaziabad case study | v1.0.2 on `main` (single-year surface heat withdrawn) | `analysis/`, `features/casestudy/` |
| Deploy config | Backend `render.yaml` (Render **Free** plan, no disk, cache in `/tmp`). Frontend `frontend/vercel.json`, to be replaced by Netlify (section 2) | `render.yaml`, [../DEPLOY.md](../DEPLOY.md) |
| CI | None; tests run by hand | — |

## 2. Hosting

### 2.1 Frontend: Netlify (replaces Vercel)

To do in 5-D:

- **`frontend/netlify.toml`** with the site's base directory set to `frontend`:
  - `[build]`: `command = "npm run build"`, `publish = "dist"`; `[build.environment]`: `NODE_VERSION` pinned to the
    version used locally.
  - `[[headers]]` for `/*`: the four headers `frontend/vercel.json` sets today (`X-Content-Type-Options: nosniff`,
    `Referrer-Policy: strict-origin-when-cross-origin`, `X-Frame-Options: DENY`, `Permissions-Policy`), plus a
    Content-Security-Policy (5-I).
  - `[[headers]]` for `/assets/*`: `Cache-Control: public, max-age=31536000, immutable`.
- **Redirects:** none needed while the app uses hash routes (`#/analysis/…`). When path routes come (D3), add
  `frontend/public/_redirects` with `/* /index.html 200` (Vite copies it into `dist`), or the same rule as
  `[[redirects]]` in `netlify.toml`.
- **Environment variables** (Netlify → Site configuration → Environment variables; all are baked into the public
  bundle, so never a secret): `VITE_API_BASE` (or `VITE_API_URL`), `VITE_SITE_URL`, `VITE_SUPABASE_URL`,
  `VITE_SUPABASE_ANON_KEY` (or `VITE_SUPABASE_PUBLISHABLE_KEY`), `VITE_AUTH_GOOGLE`.
- **Changes outside Netlify:**
  - Render: put the Netlify origin in the backend's allowed CORS origins. Origins are exact, so deploy previews can only
    call the backend if their origin is added too.
  - Supabase → Authentication → URL configuration: Site URL = the Netlify domain; add the deploy-preview pattern to the
    redirect URLs.
  - Delete `frontend/vercel.json` and `.vercelignore`; update `README.md`, `DEPLOY.md`, `docs/AUTH_SETUP.md` and the
    `VITE_SITE_URL` example in `frontend/.env.example`.

### 2.2 Backend: Render now, Cloud Run later

- **Now: Render** (`render.yaml`, root directory `backend`, Earth Engine key as a Secret File).
  - The Free plan sleeps after 15 minutes without traffic (about a minute to wake). That kills running jobs, which
    live in memory, and the `/tmp` cache is lost on every restart or deploy.
  - It is fine for a preview. Before real users: a paid instance with a disk at `TT_CACHE_DIR` (steps in `DEPLOY.md`),
    or jobs and records in Postgres (5-G), or both.
- **Later: Google Cloud Run**, in the same GCP project as Earth Engine, so the service can run *as* the service account
  with no key file. Needs:
  - a backend change, because `provider.initialize` accepts only a key file or user credentials today;
  - instance-based billing with min = max = 1 instance;
  - results and jobs in Postgres or Cloud Storage, since Cloud Run has no block disk;
  - the tile cache in memory (`TT_TILE_CACHE_DIR`).

Sources (read 2026-10-25; check prices again before choosing): [Render disks](https://render.com/docs/disks),
[Cloud Run billing settings](https://docs.cloud.google.com/run/docs/configuring/cpu-allocation),
[Cloud Run Cloud Storage volumes](https://docs.cloud.google.com/run/docs/configuring/services/cloud-storage-volume-mounts).

## 3. Analysis features: what replaces the quick scan

| Layer | Was (quick scan) | Now | State |
|---|---|---|---|
| Land cover | Dynamic World annual composite, 9 classes, one year, 1,500 km² limit | **Any-city LULC**: per-area Random Forest on Landsat 8 percentiles, trained on Dynamic World + WorldCover consensus labels. 5 classes (water, built-up, tree cover, cropland, open land), years 2014–2025, change between any two years, **3,000 km²** limit (`backend/config.toml` `[lulc] max_aoi_km2`) | Built; merge in 5-A |
| Surface heat | One season's Landsat LST map + "built − non-built" UHI | **Multi-period surface UHI**. Landsat 8 only, April–June (primary) and November–February (secondary), periods 2014–2016 and 2023–2025. Urban core and an equal-area rural ring come from the LULC map of the period's middle year. UHI is computed per image date; the period value is the mean over dates; change = later − earlier period. Raw LST is shown for context only, never as warming or cooling | Method + script; app in 5-B |
| Carbon | ESA CCI above-ground biomass × 0.47 (t C/ha) | Unchanged; now shown beside land cover in the Land tab | Built |

When 5-B is done, quick-scan land cover and LST are retired: backend paths, chat facts and validator rules, and tests.
The forest-change area limit (1,500 km²) stays as it is; since 2026-11-28 it is one shared constant, `MAX_FOREST_CHANGE_AREA_KM2` in `shared/limits.json`, read by the backend and the frontend (no `TT_INTERACTIVE_MAX_KM2` override).

## 4. Decisions (made 2026-11-24)

| # | Question | Decision |
|---|---|---|
| D1 | Email sign-in: magic link / code, or password? | **Magic link / one-time code.** The password sign-in in `state/auth.ts` is removed in 5-E |
| D2 | Require sign-in for new live analyses? | **Yes**, for new forest analyses and for **LULC runs** too. Stored and cached results stay public |
| D3 | Path routes with `react-router`? | **Later.** Hash routes stay; Netlify needs no redirect until then |
| D4 | PostGIS for areas? | **Later** (jsonb + bbox for now) |
| D5 | Backend host | **Render now, Cloud Run later** (2.2) |
| D6 | Daily limits | Per user per day: **5 quick scans, 3 forest analyses, 5 LULC runs**. Global per day: **100 quick scans, 30 live forest analyses, 50 LULC runs**. **Opening a stored or cached result is free and never counts toward any limit**; only a run that starts Earth Engine work counts. Every run logs its Earth Engine compute (EECU) so the limits can be tuned later |
| D7 | Community start | **After 4 December 2026** |
| D8 | Gemini 18+ (decided 2026-11-24) | **The chat requires sign-in**, with a one-time "I confirm I am 18 or older" checkbox at sign-up, stored on the profile |

## 5. What is left, in order

Estimates are working days and approximate. Each step ends with the tests green, a commit, and your review.

| Step | Work | Days |
|---|---|---|
| **A. Land the LULC branch** | Your review of the branch (incl. the Land tab fix); merge `feature/lulc-any-city` into `main`; push with your OK | 0.5–1 |
| **B. Multi-period UHI in the app** | Move `uhi_periods.py` into a backend service with a cache and routes (zone masks, per-date UHI, period summary); a heat panel in the Land tab; chat facts; tests. Then retire quick-scan land cover and LST (section 3) | 4–6 |
| **C. Foundations left from 2026-10-25** | GitHub Actions CI (backend pytest, analysis pytest, frontend typecheck + build + Vitest). Derive the year constants from the date (`frontend/src/lib/time.ts` ends at 2025/2026, so it goes stale in January 2027). Dataset-version config for Hansen and the EOX mosaic year. Fix `check-data-integrity.mjs` (stale against `main`). Make `/api/chat/stats` admin-only. Re-check the other leftovers from the 2026-10-25 list | 2–3 |
| **D. Netlify** | Section 2.1: `netlify.toml`, environment variables, CORS on Render, Supabase URLs, docs, remove the Vercel files. Your step: run `20261118090000_repair_data_api.sql` and `20261120090000_avatars_storage.sql` on the hosted project (`PGRST205`) | 1 |
| **E. Sign-in and daily limits** | D1: magic link / code only. D2: sign-in required for new forest analyses, LULC runs and quick scans. D6: a `usage_daily` table written only by the backend (secret key), per-user limits and the global caps, enforced before any Earth Engine call; stored and cached results bypass the counters. EECU per run logged with the run (kind, area, km², user) for tuning. D8: the chat requires sign-in; an 18+ confirmation checkbox at sign-up, stored on the profile and checked by the backend before a chat answer. A `user_roles` table (admin). Frontend sign-in prompt and "n of 5 left today". Tests: anonymous, user, over the user limit, over the global cap, cached result not counted, chat without 18+ refused, admin | 4–5 |
| **F. Backend-written snapshots** | Today the browser writes the `saved_scans` summary. Move it to a backend route that reads its own stored result, so a saved or shared number cannot be forged. Extend saving to LULC and UHI results | 1–2 |
| **G. Production backend on Render** | Jobs and saved records in Postgres (no longer in memory or `/tmp`), so a restart or a sleep loses nothing; paid instance + disk if you choose; `DEPLOY.md` updated; first deploy with your OK | 3–4 |
| **H. Community, from 4 Dec** | On top of the existing core: reports and an admin moderation queue (hide / remove / ban, logged); Hot / New / Top ranking and full-text search; accepted answers and reputation on profiles; discussion threads on the case study and on analyses; per-user write limits; profanity and spam rules; legal pages (privacy, terms, content policy). Community text never enters chat facts | 8–11 |
| **I. Hardening and launch** | CSP in `netlify.toml`; Sentry; structured logs; nightly database backup and a keep-alive (Supabase free projects pause after 7 idle days); Gemini paid tier; Playwright end-to-end tests against a test Supabase project; a short load test | 3–4 |
| | **Total before launch** | **≈ 27–37** |
| **J. Cloud Run (later)** | Section 2.2: keyless Earth Engine initialisation, instance settings, results in Postgres or Cloud Storage | 2–3 |

Order notes:
- A–D fit roughly before 4 December.
- E must come before any public link, because it protects the Earth Engine quota.
- H starts after 4 December (D7), whatever the state of B–G.

Not part of this plan: the LULC Phase 6 urban-growth scenario for Noida–Ghaziabad (queued separately), and the
IIT Kharagpur abstract work.

## 6. Risks

- **Earth Engine quota.** The Community tier will not carry public traffic, even with sign-in and daily limits (E). A
  Contributor or Partner tier will be needed before launch.
- **Render Free plan.** Sleep and an ephemeral cache make long jobs unreliable until G.
- **Supabase free tier.** Projects pause after 7 days without activity, there are no backups, and the built-in email
  has low limits (custom SMTP is needed for magic links at scale).
- **Gemini terms.** They require 18+ users and a paid tier for EU/UK users. 18+ is handled by D8 (sign-in + a one-time
  confirmation, step E); the paid tier is still to buy (I).
- **EECU per run.** The global caps (D6) are first guesses; the per-run EECU log is what tunes them.
- **Scientific trust.** Published analyses must show their method version and stay frozen snapshots (F), so a method
  change never silently alters a published post.
- **Moderation load.** You are the only admin; spam usually arrives within days of open sign-up.
