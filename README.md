# Nepal Hazard Nowcast (public name: **Nepal Safety Watch**)

> A $0 near-real-time ELT + PostGIS warehouse, **nationwide current air quality and
> rainfall for all 77 Nepal districts** (Open-Meteo gridded estimates at district
> headquarters reference coordinates), **two clearly separated ML models**
> (1-point Kathmandu PM2.5 nowcast and 10-site heavy-rain trigger), and a data-quality
> gate, wrapped in a beginner-friendly React dashboard, PDF brief, and "Learn
> pollutants & AQI" guide.

## The architecture in one sentence

APIs → immutable bronze raw files → dbt builds silver/gold tables in Postgres →
Airflow schedules runs → ML writes risk scores back to Postgres → Redis → API → React dashboard.

## Four products, four scopes (never mixed)

A common dashboard failure is mixing a ground sensor, a weather-model grid cell, and
a machine-learning forecast under one label. Nepal Safety Watch keeps them separate
in the UI (4 tabs: **Air quality**, **Rain & landslide risk**, **Learn pollutants & AQI**,
**How to read this**), in the API, and in this document:

| Product | Coverage | Source & method | ML forecast? | Key limitation |
|---|---|---|---|---|
| **77-district current air quality** (`/api/air/nepal`) | All **77** districts at **district headquarters (HQ) town** reference coordinates | Open-Meteo Air Quality API (CAMS gridded, model-assimilated estimates): PM2.5, PM10, O₃, NO₂, SO₂, CO + derived US AQI | **No** — direct Open-Meteo grid values. Only the displayed PM2.5 US AQI is computed by us (2024 EPA breakpoints) | **Not** a physical sensor in every town. Air quality varies across a district (valleys vs hills, street canyons, local smoke) |
| **77-district rainfall** (`/api/rain/nepal`) | All **77** districts at HQ reference coordinates | Open-Meteo Forecast API (`Asia/Kathmandu` daily buckets): today/tomorrow/day-after precipitation mm, max precipitation probability %, and past 7-day precipitation mm | **No** — Open-Meteo gridded model rain estimate & probability | **Not** rain-gauge measurements. Mountain districts vary strongly between HQ town and higher elevations |
| **Kathmandu PM2.5 next-hour forecast** (`/api/nowcast`, `/api/history`) | **1** grid point: `open_meteo:27.7172:85.324` (`27.7172, 85.3240`) | Our ML model (selected by holdout MAE among LightGBM / Ridge / persistence) on gated Open-Meteo hourly history | **Yes** — next-hour PM2.5 point forecast | Only 1 point in Kathmandu Valley; pipeline runs on a schedule and Open-Meteo hourly feed lags wall clock by ~1h |
| **Heavy-rain trigger probabilities** (`/api/flood`) | **10** fixed `MONSOON_SITES` (`collectors/sources/monsoon_sites.py`) | Our classifier (selected by holdout PR-AUC, `logreg` in latest runs) on ERA5-Land daily archive features: `P(next UTC day rain ≥ 25 mm)` (dynamic `threshold_mm`, default 25) | **Yes** — rainfall-trigger probability | Daily totals miss short bursts; **ERA5-Land archive lags real time by days** so the target UTC date can already be in the past; probability ≠ observed landslide |

- **77-HQ reference dataset**: canonical file `serving/api/src/data/nepal_districts.json`
  (loaded in Python via `collectors/sources/nepal_locations.py`; `.gitignore` has an
  explicit `!serving/api/src/data/` negation so this non-raw JSON is committed).
  Province counts verified: Koshi 14, Madhesh 8, Bagmati 13, Gandaki 11, Lumbini 12,
  Karnali 10, Sudurpashchim 9 = **77** unique districts with 77 unique coordinates
  inside Nepal bounds. Coordinates were checked against OpenStreetMap Nominatim
  administrative district/province records and headquarters town placements; known
  name/capital cases are encoded explicitly (e.g. `kavrepalanchok` HQ **Dhulikhel**
  with aliases `Kavre`/`Kavrepalanchok`; `dang` HQ **Ghorahi**; Sunsari HQ **Inaruwa**,
  so Itahari and Dharan are not listed as separate districts).
- **OpenAQ context points**: `gold.dim_location` holds **93** rows — **1** Open-Meteo
  Kathmandu point (`open_meteo`) plus **92** OpenAQ context locations (`openaq`).
  `coverage.openaq_locations` is therefore `92` (context metadata on the warehouse
  map, not 77-district sensor coverage and not ML-scored points).

## Public name and $0 hosting plan

**Public name: Nepal Safety Watch.** The React dashboard, page title, and PDF brief
use this public name; the GitHub repository slug (`nepal-hazard-nowcast`) and
Python/npm package names are unchanged so links and imports keep working.

### $0 hosting options (recommendations - not yet deployed to a public URL)

We have not published a public URL yet, so no public link is claimed here. Two
honest ways to host it for **$0**:

1. **Full live site (live API, Redis, Postgres, on-demand PDF) - recommended if your laptop stays on:**
   run the `serving` Docker profile locally and put a free **Cloudflare Tunnel**
   in front of the web container only (`http://localhost:5173`).
   - Start: `docker compose --env-file infra/.env -f infra/docker-compose.yml --profile serving up -d --build`
   - Warm the snapshot cache once if Airflow's `warm_cache` task has not run yet:
     `docker exec -w /opt/airflow hazard-airflow python -m serving.cache_warmer`
     (or `python -m serving.cache_warmer` in a local `.venv`).
   - Quick free test tunnel (gives a temporary `https://*.trycloudflare.com` URL):
     `cloudflared tunnel --url http://localhost:5173`
   - Named subdomain on your own domain: configure a Cloudflare Tunnel ingress
     rule pointing e.g. `safetywatch.yourdomain.com` to `http://localhost:5173`.
   - Why this works cleanly here: nginx inside `web` proxies `/api/*` and
     `/health` to the API container, and serves the app + `demo-*.json` files
     from the same origin - **no CORS needed, HTTPS provided by Cloudflare**.
   - Never expose Postgres, Redis, MinIO, or Airflow through the tunnel. All
     published host ports, including web `5173`, are bound to `127.0.0.1` by
     default (see `SECURITY.md`).
   - Limitation: if your laptop is off or asleep, the site goes offline.

2. **Always-on static site ($0, independent of your laptop): Cloudflare Pages or GitHub Pages.**
   - Build the SPA: `cd serving/web && npm ci && npm run build` (`base: './'` is
     configured in `vite.config.ts` so it works on both root domains and GitHub
     project subpaths like `/nepal-hazard-nowcast/`).
   - Publish `serving/web/dist` on **Cloudflare Pages** (suggested hostname:
     `nepal-safety-watch.pages.dev`) or **GitHub Pages** (suggested URL:
     `https://alsoabhinav.github.io/nepal-hazard-nowcast/`).
   - How data works on static hosting: `/api/nowcast`, `/api/air/nepal`, and
     `/api/rain/nepal` are not present, so each feed independently falls back to
     its bundled real-data file from `serving/web/public/`:
     - `demo-snapshot.json` (Kathmandu ML snapshot + `flood` block + 168h history)
     - `demo-nepal-air.json` (77-HQ air points)
     - `demo-rain-nepal.json` (77-HQ rain points)

     and labels them **"Saved demo snapshot"** with their **original real timestamps**
     (status strip says `Demo / fallback mode (saved snapshots)`). No fake "live"
     claim is shown. This exact static-only setup was verified by serving
     `serving/web/dist` with Python's plain `http.server` (no `/api` routes): all
     three feeds rendered with **zero uncaught page errors**.
   - PDF brief on static hosting: `GET /api/brief.pdf` is generated on demand by
     NestJS. When `VITE_API_BASE` is empty and the Kathmandu snapshot is not served
     live, the topbar renders a non-clickable badge **"PDF brief (needs live API)"**
     (with an explanatory tooltip) instead of a link that would 404. On a live API
     deployment it is a working `PDF brief ↗` link to `${API_BASE}/api/brief.pdf`.
   - To refresh a static site: re-fetch the three endpoints from a running local
     API (`/api/nowcast`, `/api/air/nepal`, `/api/rain/nepal`), save them as the
     three `demo-*.json` files in `serving/web/public/`, and redeploy.
   - **Hybrid option (static frontend + remote live API) - read CSP caveat first:**
     setting `VITE_API_BASE=https://your-api-host` at build time and `CORS_ORIGINS=https://your-pages-origin`
     on the API is **not sufficient by itself** when served by our bundled
     `nginx.conf`: its `Content-Security-Policy` includes `connect-src 'self'`,
     which blocks browser `fetch()` calls to a cross-origin `VITE_API_BASE`.
     If you self-host nginx and want cross-origin `VITE_API_BASE`, you must also
     add your API origin to `connect-src` in `serving/web/nginx.conf` (rebuild
     `web`), or put a same-origin reverse proxy / Cloudflare Worker in front of
     `/api/*`. On pure static hosts (GitHub Pages / Cloudflare Pages static
     assets) there is no nginx CSP header, so CORS alone applies there — leave
     `VITE_API_BASE` empty unless you actually run a reachable remote API.

## Stack (all $0, runs locally on your laptop via Docker)

| Layer | Tool | Where it lives |
|---|---|---|
| Ingestion | Python collectors: OpenAQ + Open-Meteo (GDACS, NASA EONET, OSM Overpass are **planned**, not yet wired) | your laptop + Airflow container (Python) |
| Bronze (raw lake) | Envelope JSON files partitioned by `source/date` | MinIO object store (local Docker, bucket `hazard-bronze`) + `data/bronze/` mirror |
| Ingest + source of truth | `bronze.raw_ingest` (JSONB `payload` + `payload_sha256` + metadata) — **what dbt reads** | Postgres |
| Warehouse (silver/gold) | Typed dbt models / star schema (PostGIS) | PostgreSQL 15 + PostGIS (local Docker) |
| Quality | dbt tests + `data_quality_probe.sql` (41 checks) + `monsoon_probe.sql` (6 checks) + `check_freshness.py` poll-freshness gate | runs against Postgres / watermark state |
| Orchestration | Airflow (standalone, LocalExecutor; `warehouse_dbt` 1-slot pool + Postgres advisory lock on dbt builds) | local Docker (metadata in its own Postgres DB) |
| ML | LightGBM + scikit-learn baselines, MLflow tracking, SHAP (retrained in Airflow after gates) | Airflow container + local `.venv` |
| Serving | Redis, NestJS (`pdfkit` daily brief `GET /api/brief.pdf`), React + Leaflet | local Docker (`serving` profile) |

## Quickstart

Prerequisite: **Docker Desktop** running. No local Python `.venv`, Node, or dbt
install is needed to run the stack.

**Windows (PowerShell):**
```powershell
powershell -ExecutionPolicy Bypass -File scripts\bootstrap.ps1
```

**macOS / Linux (or Windows without `bootstrap.ps1`):**
```sh
cp infra/.env.example infra/.env   # skip if infra/.env already exists
docker compose --env-file infra/.env -f infra/docker-compose.yml up -d --wait
```

`bootstrap.ps1` does the same thing (creates `infra/.env` from `.env.example` only
if missing, runs `docker compose ... up -d --wait`, and verifies PostGIS with
`SELECT PostGIS_Version();`). Compose builds `hazard-airflow:2.10.5` from
`infra/airflow/Dockerfile` automatically on first `up` if the image is absent.
Both are safe to re-run. Every published host port binds `127.0.0.1` by default.

### Start the API and dashboard (Docker-only)

Run from the repo root (same command on PowerShell, bash, and zsh):

```sh
docker compose --env-file infra/.env -f infra/docker-compose.yml --profile serving up -d --wait --build api web
```

- Dashboard: **http://localhost:5173** — 4 tabs: **Air quality (77 districts +
  Kathmandu ML)** (default), **Rain & landslide risk (77 + 10 sites)**
  (`?tab=rain`), **Learn pollutants & AQI** (`?tab=learn`), and **How to read
  this** (`?tab=about`).
- API health: **http://localhost:3000/health** (returns HTTP 200 with `status`
  `ok` or `degraded`; the dashboard is also served through nginx on `5173` which
  proxies `/api/*` to `api:3000`).

**Works immediately, even on a brand-new empty database:**
- `/api/air/nepal` and `/api/rain/nepal` query Open-Meteo directly and cache in
  Redis — they need no dbt models and no ML tables.
- While `ml.fct_pm25_nowcast` has no rows (or its table does not exist yet),
  `/api/nowcast` and `/api/brief.pdf` (plus `/api/history`, `/api/locations`,
  `/api/model`, `/api/flood`, which also read the snapshot) return HTTP **503**
  (`Nowcast data is temporarily unavailable. Please retry shortly.`).
- The UI handles that cleanly: `useResource` falls back to the bundled
  `public/demo-snapshot.json`, renders the Kathmandu ML and flood cards labeled
  **`Saved demo snapshot`** with original timestamps, shows a banner explaining
  that live API is not reachable and a **`Refresh data`** header button to retry
  all three feeds. Because `snap.source === 'demo'` and default `VITE_API_BASE`
  is empty (`""`, same-origin nginx proxy), `pdfAvailable` is false and the PDF
  control renders as non-clickable **`PDF brief (needs live API)`** (so users
  never click a link that would 503). Learn and About tabs work normally too.

### Populating a fresh, empty database (so the ML models train on real history)

Skipping this on a brand-new DB causes training to fail — here is the exact why
and the exact fix from the code:

1. **Daily windows are small on purpose**: `nepal_hazard_daily` pulls `--days 2`
   for Open-Meteo AQ/weather and `--days 14` for monsoon rain.
   - PM2.5 `chronological_split` (`ml/features.py`) requires at least **24 rows**
     in each of train and test after a 24-hour lag warm-up, so 2 days of hourly
     data is not enough.
   - Flood `supervised_frame` (`ml/flood_features.py`) drops rows with null
     `rain_sum_14d` (first **13** days per site) and caps **feature date**
     `rain_date <= --supervised-end-date` (default **`2026-09-30`**, fixed so the
     holdout stays in monsoon 2026 rather than dry winter). `chronological_split`
     then requires at least **10 distinct feature dates** and non-empty train/test.
     On a fresh DB today, a rolling `--days 14` pull contains **zero** feature
     dates `<= 2026-09-30` (and `nepal_hazard_backfill` caps `days` at 30 relative
     to today), so supervised training yields 0 rows.
2. **DAGs start paused**: `dags_are_paused_at_creation` is `True` in this stack
   (verified via `airflow config get-value core dags_are_paused_at_creation`).
   Open **http://localhost:8080**, log in as `admin` (generated password printed
   by `docker compose --env-file infra/.env -f infra/docker-compose.yml logs airflow`),
   and click **Trigger DAG** (runs manually even while paused) or toggle the DAG
   switch On for `@daily` runs. The `warehouse_dbt` 1-slot pool is created
   automatically by `infra/airflow/standalone-entrypoint.sh`.
3. **Option A — collect history once, then let Airflow do the rest (recommended)**:
   Run these single-line commands from the repo root (identical in PowerShell and
   bash/zsh). They execute inside the `airflow` container where `POSTGRES_HOST=postgres`,
   `MLFLOW_TRACKING_URI=file:///opt/airflow/ml/mlruns-airflow`, and bind mounts
   (`/opt/airflow/data`, `ml`, `infra`, `scripts`) are already configured:
   ```sh
   # (a) 30 days of hourly AQ + weather (or 92 for our full Dec 27 span -> ~2,232 gated hourly rows):
   docker compose --env-file infra/.env -f infra/docker-compose.yml exec -T -w /opt/airflow airflow python -m collectors.run_collect --source open_meteo_aq --days 30
   docker compose --env-file infra/.env -f infra/docker-compose.yml exec -T -w /opt/airflow airflow python -m collectors.run_collect --source open_meteo_weather --days 30

   # (b) Monsoon ERA5-Land history covering the supervised window through 2026-09-30
   #     (explicit start_date/end_date are inclusive and chunked <=120 days per API call):
   docker compose --env-file infra/.env -f infra/docker-compose.yml exec -T -w /opt/airflow airflow python -m collectors.run_collect --source nepal_monsoon --start-date 2025-06-01 --end-date 2026-09-30
   ```
   (UI alternative for (a): run DAG **`nepal_hazard_backfill`** twice with JSON
   config `{"source": "open_meteo_aq", "days": 30}` and
   `{"source": "open_meteo_weather", "days": 30}` — note that backfill DAG runs
   dbt + quality gate after each run; step (b)'s explicit 2025–2026 window must
   use the CLI command above or `python -m ml.train_flood --supervised-end-date <date>`).
   Then in the Airflow UI trigger **`nepal_hazard_daily`** (13 tasks, verified):
   `collect_*` (5 tasks, incl. optional OpenAQ and elevation) → `dbt_build` →
   `load_quarantine` → `quality_gate` (`data_quality_probe.sql` 41 checks +
   `monsoon_probe.sql` 6 checks, 0-FAIL required) → `freshness_check` (`--max-age-hours 6`
   on all 4 required sources: AQ, weather, elevation, monsoon) → `train_pm25` →
   `train_flood` → `grant_roles` → `warm_cache`. Because steps (a)/(b) already
   wrote the historical raw batches into shared `data/bronze` and Postgres, the
   daily DAG's overlapping 2-day/14-day pulls dedupe cleanly and training succeeds.

4. **Option B — run every step manually from the shell** (no Airflow UI clicks):
   ```sh
   # (a)+(b) collectors: same 3 commands as Option A above
   docker compose --env-file infra/.env -f infra/docker-compose.yml exec -T -w /opt/airflow airflow python -m collectors.run_collect --source open_meteo_aq --days 30
   docker compose --env-file infra/.env -f infra/docker-compose.yml exec -T -w /opt/airflow airflow python -m collectors.run_collect --source open_meteo_weather --days 30
   docker compose --env-file infra/.env -f infra/docker-compose.yml exec -T -w /opt/airflow airflow python -m collectors.run_collect --source nepal_monsoon --start-date 2025-06-01 --end-date 2026-09-30

   # (c) dbt build (advisory-locked) + quarantine table loader:
   docker compose --env-file infra/.env -f infra/docker-compose.yml exec -T -w /opt/airflow airflow python /opt/airflow/scripts/run_dbt.py --target docker
   docker compose --env-file infra/.env -f infra/docker-compose.yml exec -T -w /opt/airflow airflow python -m data_quality.load_quarantine

   # (d) Least-privilege grants for API role hazard_app (must run AFTER load_quarantine
   #     creates quality.quarantine_rows; also sets ALTER DEFAULT PRIVILEGES for future
   #     tables created by role hazard, so running it before ML training is safe):
   docker compose --env-file infra/.env -f infra/docker-compose.yml exec -T -w /opt/airflow airflow psql -h postgres -U hazard -d hazard -v ON_ERROR_STOP=1 -f /opt/airflow/scripts/grant_roles.sql

   # (e) Train both models + warm Redis (train.py re-checks the 41-check probe;
   #     train_flood.py re-checks both the 41-check and 6-check monsoon probes):
   docker compose --env-file infra/.env -f infra/docker-compose.yml exec -T -w /opt/airflow airflow python -m ml.train
   docker compose --env-file infra/.env -f infra/docker-compose.yml exec -T -w /opt/airflow airflow python -m ml.train_flood
   docker compose --env-file infra/.env -f infra/docker-compose.yml exec -T -w /opt/airflow airflow python -m serving.cache_warmer
   ```

- **OpenAQ context locations are optional**: `OPENAQ_API_KEY` defaults to empty in
  `.env.example`; `collect_openaq` uses `--optional`, so without a free OpenAQ key
  it logs `[openaq] skipped: OPENAQ_API_KEY is missing...` and the DAG continues.
  On a fresh DB without OpenAQ, `gold.dim_location` has **1** row (the Open-Meteo
  Kathmandu point) and `coverage.openaq_locations = 0` instead of our local `92`
  context locations (`93` total `dim_location` rows on this machine). Neither the
  77-HQ grids nor the Kathmandu ML nor the 10-site rainfall models depend on OpenAQ.

### Host `.venv` developer workflow

Root `requirements.txt` includes collectors, `dbt-postgres`, ML (`scikit-learn`,
`lightgbm`, `shap`, `mlflow`), `redis`, and `pytest`. To run dbt, tests, or
training on your host against the Docker Postgres/Redis (bound on `127.0.0.1`):

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
$env:POSTGRES_HOST = "localhost"
$env:POSTGRES_DB = "hazard"; $env:POSTGRES_USER = "hazard"; $env:POSTGRES_PASSWORD = "hazard"
$env:REDIS_URL = "redis://localhost:6379/0"
python scripts\run_dbt.py --target dev
python -m data_quality.load_quarantine
pytest -q
```

Still run `scripts/grant_roles.sql` once after `load_quarantine` (see the SQL
grants block in `Warehouse build & quality gate` below) and run the one-time
historical collectors (`--days 30` / `--start-date ... --end-date ...`) before
training on a fresh DB. MLflow host runs write to `ml/mlruns` (gitignored), separate
from the Airflow container's `ml/mlruns-airflow` store (see `ml/README.md` Phase 6).

### Ports (defaults)

| Service | Host port |
|---|---|
| Postgres + PostGIS | 5432 |
| Redis | 6379 |
| MinIO/S3 API / console | 9000 / 9001 |
| Airflow UI | 8080 |
| pgAdmin (optional) | 5050 |
| NestJS API (Phase 4, `serving` profile) | 3000 |
| Nepal Safety Watch dashboard — React + Leaflet (`serving` profile) | 5173 |

**All** published host ports — Postgres `5432`, Redis `6379`, MinIO `9000/9001`,
Airflow `8080`, pgAdmin `5050`, API `3000`, **and web UI `5173`** — are bound to
`127.0.0.1` only by default (`${BIND_ADDR:-127.0.0.1}` in `infra/docker-compose.yml`;
override `BIND_ADDR` only if you deliberately want LAN exposure). Verified with
`docker ps` on 2026-12-31: every published port showed `127.0.0.1:<port>->...`.
See `SECURITY.md`.

Airflow `standalone` prints a generated admin password in its logs:
`docker compose --env-file infra\.env -f infra\docker-compose.yml logs airflow`

## Project status

- [x] **Foundation** — Docker Compose stack, PostGIS, least-privilege DB roles, bootstrap script
- [x] **Bronze ingestion** — OpenAQ + Open-Meteo collectors, payload SHA-256 dedupe, watermarks, regression tests
- [x] **dbt warehouse + quality gates** — PostGIS silver/gold models, quarantine loader, 41-check SQL quality probe
- [x] **Airflow orchestration** — custom Airflow image, daily DAG + bounded backfill DAG, hard quality-gate task
- [x] **Air-quality nowcast + serving** — PM2.5/AQI models, MLflow tracking, Redis snapshot, NestJS API, React/Leaflet map
- [x] **Monsoon heavy-rain model** — rainfall-trigger classification and rainfall regression for 10 Nepal sites (not official warnings or direct landslide labels)
- [x] **Phase 6 integration + serving brief** — gated automated retraining of both models in Airflow (13-task `nepal_hazard_daily`), dbt pool + advisory-lock serialization, poll-freshness gate, `pdfkit` daily brief (`GET /api/brief.pdf` + UI link), expanded docs
- [x] **Nepal Safety Watch nationwide expansion** — 77-district HQ air quality (`/api/air/nepal`) and rainfall (`/api/rain/nepal`) endpoints with Redis caching and `demo-*.json` fallbacks, search + province filters, color-coded Leaflet maps with explicit selection/pan rules, derived PM2.5→US AQI (2024 EPA) fixing the flat AQI line, "Learn pollutants & AQI" education tab, loopback binding on all ports (including `5173`), non-root API container, security header & rate-limit verification, browser E2E checks

## Repo map (where everything lives — beginner guide)

| Path | What it does |
|---|---|
| `collectors/` | Python API collectors (`collectors/sources/` — Open-Meteo AQ, Open-Meteo weather, Open-Meteo ERA5-Land monsoon archive, OpenAQ, plus canonical `nepal_locations.py` and fixed `monsoon_sites.py`). Writes immutable raw batches to `data/bronze/` (gitignored) with SHA-256 dedupe and watermarks. |
| `warehouse/` | dbt project: `models/staging` (clean/typed `stg_*`), `models/intermediate`, `models/marts` (`gold.fct_hourly_air_quality`, `gold.dim_location`, `gold.fct_monsoon_daily_rainfall`, etc.). |
| `data_quality/` | SQL probes (`data_quality_probe.sql` 41 checks, `monsoon_probe.sql` 6 checks), `check_gate.py` hard-fail gate, `load_quarantine.py`, `check_freshness.py`. |
| `orchestration/dags/` | Airflow DAG definitions (daily `nepal_hazard_daily` 13-task pipeline and bounded backfill DAG). |
| `ml/` | `train.py` (PM2.5 + smoothed AQI target candidates/selection), `train_flood.py` (heavy-rain trigger classifier + rain regression), `features.py` / `flood_features.py` (causal features & category/band helpers), `writer.py` / `flood_writer.py` (idempotent Postgres upserts), `README.md` (run-by-run metrics and limitations). |
| `serving/cache_warmer.py` | Builds the Redis `hazard:nowcast:snapshot` JSON (168h history, `latest_observation`, `coverage`, 10-site flood block, 93 context locations, TTL 3600s) from Postgres. |
| `serving/api/` | NestJS 11 read-only API (`src/main.ts` security headers/CORS/method guard/rate limiters, `src/nowcast.controller.ts` routes, `src/nowcast.service.ts` Redis/Postgres/Open-Meteo data access, `src/aqi.ts` 2024 EPA PM2.5→AQI helper, `src/brief.ts` `pdfkit` PDF brief, `src/data/nepal_districts.json` canonical 77-HQ dataset). |
| `serving/web/` | Vite + React + TypeScript SPA (`src/App.tsx` shell/tabs, `src/aqi.ts` mirror of API AQI helper, `src/utils.ts` colors/formatting/search, `src/hooks.ts` live-first `useResource` hook, `src/types.ts`, `src/components/*` section components, `src/styles.css`), `public/` (bundled `demo-*.json` + `pm25-size.jpg`), `nginx.conf` (production security headers/CSP/rate limits/API proxy). |
| `infra/` | `docker-compose.yml` (`${BIND_ADDR:-127.0.0.1}` ports, `TRUST_PROXY`, build args), `init/` (DB roles/schemas init), `airflow/` (custom Airflow Dockerfile/requirements), `.env.example`. |
| `scripts/` | `bootstrap.ps1`, `run_dbt.py` (advisory-lock dbt wrapper), `grant_roles.sql` (`hazard_app`/`analyst` SELECT grants). |
| `tests/` | Pytest unit tests (features causality, flood leakage, Phase 6 locks/watermarks, 77-district dataset guardrails). |

## Warehouse build & quality gate

All commands from the repo root with `.venv` active:

```powershell
dbt debug --project-dir warehouse --profiles-dir warehouse
# Prefer the advisory-lock wrapper for builds so a host build can never collide
# with an Airflow dbt_build on <model>__dbt_tmp relations:
python scripts\run_dbt.py --target dev
python -m data_quality.load_quarantine
Get-Content data_quality\data_quality_probe.sql -Raw | `
  docker compose --env-file infra\.env -f infra\docker-compose.yml exec -T postgres `
  psql -U hazard -d hazard
Get-Content scripts\grant_roles.sql -Raw | `
  docker compose --env-file infra\.env -f infra\docker-compose.yml exec -T postgres `
  psql -U hazard -d hazard
```

What gets built in Postgres (Phase 2 scope — Phase 5 adds a 7th `stg_` model as a materialized silver table):
- `silver.stg_*` (6 views in Phase 2): typed rows from raw JSONB, natural-key dedupe, `dq_flags` + `is_quarantined`.
- `silver.int_*` (2 views): hourly rain↔PM2.5 alignment and unified OpenAQ PostGIS observations.
- `gold.dim_location`, `gold.fct_hourly_air_quality`, `gold.fct_daily_air_quality_summary` (3 tables).
- `quality.quarantine_rows`: rejected silver rows copied with reason codes (bronze stays immutable).
- `data_quality_probe.sql`: 41 checks → `N PASS / M SKIP / 0 FAIL` gate; `SKIP` means an optional
  source (weather archive / OpenAQ key) has not been pulled yet.
- Open-Meteo's `/v1/air-quality` returns **forecast hours for the rest of today**
  when `end_date=today`. Those future hours are flagged `FUTURE_OBSERVED_AT`,
  copied to `quality.quarantine_rows`, and excluded from gold — that's the quality
  gate doing its job on real vendor behaviour.

## Airflow orchestration (end-to-end gated ML in Phase 6)

All Docker commands from the repo root:

```powershell
docker compose --env-file infra\.env -f infra\docker-compose.yml build airflow
docker compose --env-file infra\.env -f infra\docker-compose.yml up -d --wait airflow
# Real scheduler run (uses warehouse_dbt pool + LocalExecutor):
docker compose --env-file infra\.env -f infra\docker-compose.yml exec -T airflow `
  airflow dags trigger nepal_hazard_daily
```

`orchestration/dags/nepal_hazard_daily.py` runs **13 tasks**: 5 parallel collectors →
`dbt_build` (via `scripts/run_dbt.py`, Postgres advisory lock, `warehouse_dbt` 1-slot
pool) → `load_quarantine` → `quality_gate` (41-check + 6-check monsoon probes) →
`freshness_check` (poll timestamps in `data/state/watermarks.json`, not
`max(fetched_at)` which stalls on deduplicated payloads) → `train_pm25` →
`train_flood` → `grant_roles` → `warm_cache` (Redis snapshot TTL 3600s).

`nepal_hazard_backfill.py` is a manual, 30-day-capped backfill supporting
`open_meteo_aq`, `open_meteo_weather`, `openaq` and `nepal_monsoon`, sharing the
same dbt pool + advisory lock. Details: `orchestration/README.md`.

## Air-quality nowcast model & serving

Real 92/90-day history was collected through the Phase 1 collectors so the model
trains on **2,226 gated hourly rows** (93 days).

```powershell
python -m collectors.run_collect --source open_meteo_aq --days 92
python -m collectors.run_collect --source open_meteo_weather --days 90
dbt build --project-dir warehouse --profiles-dir warehouse
python -m data_quality.load_quarantine
python -m data_quality.check_gate
python -m ml.train
python -m serving.cache_warmer
docker compose --env-file infra\.env -f infra\docker-compose.yml --profile serving up -d --wait --build api web
```

`ml.train` refuses to run unless `check_gate` reports `0 FAIL`, uses causal
features + a chronological 80/20 split, compares persistence / Ridge / LightGBM,
tracks everything in local MLflow, explains PM2.5 with SHAP, and writes scores
back to `ml.fct_pm25_nowcast` + `ml.model_runs`. Details and real holdout
metrics: `ml/README.md` and `serving/README.md`.

Latest verified training run (served live in Redis/Postgres on 2026-12-31, MLflow run
**`a181a2df6f5f489ca7d8880547c2da7f`**, trained `2026-12-31T07:51:27Z`, **1,849 train /
462 test rows**, gate `41 PASS / 0 SKIP / 0 FAIL`):

| Target | Persistence MAE | Ridge MAE | LightGBM MAE | Selected | LightGBM RMSE / R² |
|---|---|---|---|---|---|
| `pm2_5_next` (µg/m³) | 8.768 | 7.138 | **5.501** | `lgbm` | RMSE **9.213**, R² **0.911** |
| `us_aqi_next` (smoothed source AQI target — see flat-AQI note) | 0.444 | 0.950 | **0.360** | `lgbm` | RMSE **0.481**, R² **0.996** |

Earlier Dec 27 run `de40d889890c4a66ac3d79b01d2612d8` (1,780 / 445 rows) had PM2.5 MAE
**5.397** vs persistence **8.725** (RMSE 9.087, R² 0.916) and **persistence** won
`us_aqi_next` (`0.438` vs LightGBM `0.467`, Ridge `1.423`) — proof that model selection
is by real holdout MAE, not forced to LightGBM. Current `pytest -q` is **41 passed**
(includes `tests/test_nepal_districts.py`).

## Monsoon heavy-rain model

Phase 5 adds the **rainfall-trigger flood/landslide product**:
10 monsoon-prone Nepal district reference points (Kathmandu, Sindhupalchok,
Dolakha, Rasuwa, Gorkha, Lamjung, Kaski, Ilam, Taplejung, Sindhuli) from the
Open-Meteo ERA5-Land archive (`precipitation`, `rain`, `temperature_2m`, two
soil-moisture depths). It predicts **next-day (t+1 UTC) heavy rain `>= 25 mm`**
and **expected 24h rainfall mm** — real future archive rainfall labels, not
invented landslide labels and not official DFO warnings.

```powershell
# One-time history backfill so holdout covers monsoon 2026 (not Nov-Dec dry season):
python -m collectors.run_collect --source nepal_monsoon --start-date 2025-06-01 --end-date 2026-05-30
# Daily rolling pull (also wired into Airflow DAG as task 5 of collectors):
python -m collectors.run_collect --source nepal_monsoon --days 14
dbt build --project-dir warehouse --profiles-dir warehouse
python -m data_quality.load_quarantine
python -m data_quality.check_gate
python -m data_quality.check_gate --probe data_quality\monsoon_probe.sql
python -m ml.train_flood
python -m serving.cache_warmer
docker compose --env-file infra\.env -f infra\docker-compose.yml --profile serving up -d --wait --build api web
# Open http://localhost:5173 and click "Rain & landslide risk (77 + 10 sites)"
```

Latest verified model run in Postgres/Redis (2026-12-31):
- `ml.flood_model_runs` `run_id` **`12caee90354b`** (MLflow run
  `6246738419bf48f1a559f73563f85258`, trained `2026-12-31T07:51:40Z`), threshold
  `25.0 mm`, **3,780 train / 950 test** rows. DB window columns span first feature
  date to last target date: `train_start..train_end` = `2025-06-14`→`2026-06-27`
  (train feature dates end `2026-06-26`), `test_start..test_end` =
  `2026-06-28`→`2026-10-01` (test feature dates `2026-06-28`→`2026-09-30`).
- Classification: **`logreg` selected** by max holdout PR-AUC — PR-AUC **0.4075**
  vs prior base rate **0.2432** (`lgbm` 0.3682, `prior` 0.2432), ROC-AUC **0.6918**,
  Brier **0.1712** (skill **+0.2098** vs prior Brier 0.2167). At fixed `0.5` cutoff:
  precision **0.583** (21 TP / 15 FP), recall **0.091** (21 TP / 210 FN of 231
  positives). Why PR-AUC and base rate matter more than accuracy: a model that
  always predicts "no heavy rain" scores ~76% accuracy here but 0 skill.
- 24h rain regression: **`ridge` selected** by min MAE — **10.06 mm** vs
  persistence **11.93 mm** and `lgbm` 10.56 mm.
- Latest scored archive feature day is `2026-12-29` → target UTC day **`2026-12-30`**
  (already in the past on 2026-12-31). This is the **ERA5-Land publication lag**,
  not a live tomorrow forecast; the UI states this explicitly next to the dates.

Historical warehouse / pipeline verification (2026-12-29, Phase 5 landing):
- `silver.stg_open_meteo_monsoon_archive`: materialized **table** in `silver`
  (**138,000** hourly rows, 0 quarantined), grain `(site_key, observed_at_utc)`,
  `dq_flags` + `is_quarantined` (including `GRID_SNAP_TOO_FAR` >0.5° and
  soil-moisture bounds). Materialized table + `materialized` CTEs instead of a
  view because exploding multi-MB JSONB via `#>>` in a view re-evaluates
  expressions per reference and took >100s (initial 50,640-row table built in
  **0.62s**; full 60-item Airflow `dbt build` at 138k rows takes **11.92s**).
- `gold.fct_monsoon_daily_rainfall` (+ `gold.dim_monsoon_site`): **5,750** daily
  rows, **575** days (`2025-06-01` → `2026-12-27`), 10 sites, 0 partial 24h days.
  `dbt build` → **PASS=60 WARN=0 ERROR=0 SKIP=0** (14 models, 46 data tests).
- Gates: 41-check `data_quality_probe.sql` → `41 PASS / 0 SKIP / 0 FAIL` and
  6-check `monsoon_probe.sql` (`MN-01..06`) → `6 PASS / 0 SKIP / 0 FAIL`.
- Chronological split by global date with 1-day target embargo (supervised
  window capped at `2026-09-30` so holdout is monsoon, not dry winter):
  train **3,780 rows** (`2025-06-14..2026-06-26` features), test **950 rows**
  (`2026-06-28..2026-09-30` features).
- Heavy-rain classification (`>= 25 mm/24h`, base rate train 6.24% → test 24.32%):
  **`logreg` selected** — PR-AUC **0.408** vs prior **0.243** and LGBM **0.368**,
  ROC-AUC **0.692**, Brier **0.1712** (skill **+0.210** vs train-prior Brier 0.2167).
  Precision 0.583 / recall 0.091 at fixed 0.5 cutoff (conservative cutoff).
- 24h rainfall regression: **`ridge` selected** — MAE **10.064 mm** vs
  persistence **11.927 mm** (-15.6%) and LGBM 10.557 mm; RMSE 15.663 mm, R² **0.123**
  (persistence R² -0.321).
- Published **5,620** site-day rows to `ml.fct_flood_risk` at that time (PK
  `(site_key, target_date)`; now **5,640** rows after archive days advanced)
  + run metrics to `ml.flood_model_runs`; MLflow run `5a2a955bf39b417fbb8b698b19953f6b`.
- `pytest -q` at Phase 5 → **24 passed** (causality/future-tamper, target gap safety,
  global-date split non-overlap, risk band boundaries; Phase 6 brings suite total to **37**).
- Airflow `nepal_hazard_daily` (9 tasks, unpaused): **9/9 tasks SUCCESS** on run
  `scheduled__2026-12-28T00:00:00+00:00` (all 9 finished 15:29–15:35 UTC on
  2026-12-29 after clearing an earlier concurrent-dbt retry; `dbt build --target
  docker` → **PASS=60**, `quality_gate` ran both 41-check and 6-check probes
  green, `grant_roles` succeeded).
- Serving at Phase 5 landing: `cache_warmer` snapshot `bytes=62797`; `/api/nowcast`
  and new `/api/flood` verified on **both** Redis and Postgres fallback (10 sites,
  ~151-day timeline); React UI at that time had an early 2-view Air/Flood toggle
  (superseded by the current 4-tab nationwide UI described below), risk-band
  markers/table, timeline chart and explicit non-official-warning disclaimer.
- Full model details and limitations: `ml/README.md`, `serving/README.md`.

## Phase 6 — Integration + serving proof (verified 2026-12-31)

All Phase 6 features run locally in Docker for $0 against live Open-Meteo / OpenAQ
APIs and the existing Postgres/Redis/MinIO services.

### 1. Gated automated retraining + cache refresh in Airflow

`nepal_hazard_daily` grew from 9 to **13 tasks**: the original 5 collectors →
`dbt_build` → `load_quarantine` → `quality_gate` (41-check + 6-check monsoon
probes) → **`freshness_check`** → **`train_pm25`** → **`train_flood`** →
`grant_roles` → **`warm_cache`**, with `max_active_runs=1` and `retries=2`
(`retry_delay=5m`).

- **Poll-freshness gate (`data_quality/check_freshness.py`)**: gates on
  `_polled_at[source]` in `data/state/watermarks.json` (stamped on every
  successful poll, even when bronze dedupes an unchanged payload), not
  `max(fetched_at)` which stalls on deduplicated batches. Default budget 6h;
  4 Open-Meteo sources required, `openaq` optional (`SKIP`, never `FAIL`).
  Watermark writes now use an inter-process lock file + unique temp file +
  `os.replace` so parallel collectors cannot lose each other's keys.
- **dbt serialization (two layers)**:
  - Airflow 1-slot pool `warehouse_dbt` on `dbt_build` in both daily and backfill
    DAGs, auto-provisioned by `infra/airflow/standalone-entrypoint.sh`.
  - Postgres session-level advisory lock in `scripts/run_dbt.py`
    (`hashtext('nepal_hazard_dbt_build')`, 600s default timeout, exit code `2`
    on timeout, lock released in `finally`), which also covers host builds run
    via `python scripts/run_dbt.py --target dev` and `airflow dags test`.
- **Backfill DAG**: supports `nepal_monsoon` alongside `open_meteo_aq`,
  `open_meteo_weather`, `openaq` (1–30 day cap), runs `run_dbt.py` under the
  `warehouse_dbt` pool, and includes the monsoon probe when backfilling monsoon.

### 2. Daily brief PDF (`GET /api/brief.pdf` + UI link)

- NestJS generates an A4 multi-page PDF on demand with `pdfkit` (`serving/api/src/brief.ts`),
  returned via `StreamableFile` (`application/pdf`, inline filename). The React
  topbar has a **Daily brief PDF** link to `/api/brief.pdf` (served on `:5173`
  through nginx and directly on `:3000`).
- Contents are real and live (verified with `pypdf` text extraction on the live
  2-page, ~7.2 KB PDF: `Nepal Safety Watch - Daily Brief`, `2024 EPA`, `smoothed`,
  `WHO`, `77`, `DFO` all present):
  snapshot source badge (`REDIS` or `POSTGRES` fallback) + NPT and UTC generation
  timestamps, explicit scope/limitations box (not DFO/DHM/NDRRMA warnings,
  rainfall-trigger not observed landslides, gridded Open-Meteo AQ, dashboard
  carries the 77-HQ grid), live Postgres warehouse/quarantine freshness table
  (queried as `hazard_app`), PM2.5 nowcast with **US AQI derived from predicted and
  measured PM2.5 (2024 EPA)** shown alongside the explicitly labeled
  `Predicted source US AQI (smoothed target)`, WHO 15 µg/m³ reference note, holdout
  metrics + top 5 SHAP features, and monsoon trigger metrics + all 10 district
  probabilities with risk-band cutoffs and ERA5-Land archive-lag note.
- **Cold-start Redis fix**: `NowcastService.ensureRedisConnected()` awaits the
  `ioredis` handshake once (`lazyConnect: true` + `enableOfflineQueue: false`
  previously rejected the very first command after container start, causing a
  spurious Postgres fallback on request 1). Verified: first `/health` call after
  fresh `api` container start returns `{"status":"ok","redis":true,"postgres":true}`.
- **Reproducible API image**: `serving/api/Dockerfile` copies `package-lock.json`
  and runs `npm ci`.

### Verified end-to-end results from the Phase 6 clean Airflow run (2026-12-31 05:54 UTC run — historical proof; later 07:51 UTC retrain runs `a181a2df` / `12caee90` are the ones currently served, listed above)

- Custom Airflow image (`infra/airflow/Dockerfile`) builds cleanly: `libgomp1`
  for LightGBM OpenMP, `dbt-core 1.12.8` / `dbt-postgres 1.11.0` matching host
  `.venv`, `scikit-learn 1.7.2`, `lightgbm 4.7.0`, `shap 0.49.1`, `mlflow 2.22.5`.
  `warehouse_dbt` pool present (`1` slot), `airflow dags list-import-errors` empty,
  `/health` healthy.
- **Advisory lock mutual exclusion verified**: holding
  `pg_advisory_lock(hashtext('nepal_hazard_dbt_build'))` from a separate Postgres
  session made `scripts/run_dbt.py --lock-timeout-seconds 3` wait and exit `2`
  after **3.18s** without starting dbt; lock was immediately re-acquirable after
  release.
- **Freshness gate verified**: live run state → exit `0` (`5 PASS / 0 SKIP / 0 FAIL`);
  synthetic 10h-old `_polled_at` temp file → exit `1` (`0 PASS / 1 SKIP / 4 FAIL`),
  confirming `openaq` degrades to `SKIP` while the 4 required sources `FAIL`.
- **Clean unassisted scheduler run (`LocalExecutor`, pools active)**:
  `manual__2026-12-31T05:54:37+00:00` → **`success`** with **13/13 tasks `success`
  on attempt 1** (log dirs contain only `attempt=1.log` for every task, 0 retries,
  0 manual intervention). Wall clock `05:54:38.657` → `05:55:47.335` UTC =
  **68.7s total**. Task durations: parallel collectors 1.9–5.6s → `dbt_build`
  **11.8s** (`Done. PASS=60 WARN=0 ERROR=0 SKIP=0`, log lines `[dbt-guard] acquired
  advisory lock 'nepal_hazard_dbt_build'` … `released advisory lock`) →
  `load_quarantine` 4.1s → `quality_gate` 7.4s (`41 PASS / 0 SKIP / 0 FAIL` and
  `6 PASS / 0 SKIP / 0 FAIL`) → `freshness_check` 0.43s (`5 PASS / 0 SKIP / 0 FAIL`,
  poll ages 0.01h) → `train_pm25` 13.9s → `train_flood` 16.2s → `grant_roles` 0.2s
  → `warm_cache` 1.2s.
- **Cross-OS MLflow store issue found & fixed during first live run**: an earlier
  run (`manual__2026-12-31T05:48:09+00:00`) had `train_pm25` attempt 1 pass data
  gates and fit the model, then fail at `mlflow.log_artifact` with
  `PermissionError: '/R:'` — experiments in `ml/mlruns` were created on Windows
  (`artifact_location: file:///R:/...`). Fixed by pointing Airflow trainers at a
  separate MLflow store on the same bind mount
  (`MLFLOW_TRACKING_URI=file:///opt/airflow/ml/mlruns-airflow`, gitignored) while
  keeping `ml/artifacts` and Postgres tables shared. That run also completed with
  13/13 final `success` after clearing `train_pm25` (validating retry/clear
  recovery), and then the clean 68.7s run above confirmed unassisted execution.
- **New model outputs from the clean Airflow run** (measured in Postgres / host mounts):
  - `ml.model_runs` run `161c85fab32c4cef85aeffbd13a7bfcb` at `2026-12-31 05:55:26 UTC`:
    **1,849 train / 462 test rows** (up from 1,780/445 on Dec 27 after fresh
    collection), PM2.5 holdout MAE **5.501** vs persistence **8.768** µg/m³
    (RMSE 9.213, R² 0.911); US AQI also selected `lgbm` (MAE **0.360** vs persistence
    **0.444**). Trainer upserted 168 scored hours; total `ml.fct_pm25_nowcast` stayed
    **254** rows (idempotent `ON CONFLICT DO UPDATE`, no duplicate growth across
    consecutive runs), max target hour `2026-12-31 08:00 UTC` (replacing Dec 27).
  - `ml.flood_model_runs` run `2e09463e1653` (MLflow run `2206051b4bb745328a9f7810cf37d0b1`)
    at `05:55:41 UTC`: `logreg` PR-AUC **0.408** vs prior **0.243**, `ridge` MAE
    **10.064 mm** vs persistence **11.927 mm**; trainer upserted **5,640** site-day
    rows into `ml.fct_flood_risk` (total stayed **5,640**, idempotent) with latest
    `target_date` advanced `2026-12-28` → **`2026-12-30`**.
  - Host bind mounts updated by Airflow: `ml/artifacts/metrics.json`,
    `ml/artifacts/lgbm_*.joblib`, SHAP files, `ml/artifacts/flood/metrics.json`,
    and complete MLflow run artifacts in `ml/mlruns-airflow` (`status: 3` FINISHED).
  - Redis `hazard:nowcast:snapshot` rewritten by `warm_cache` (`ttl=3600s bytes=63397`
    log line, `TTL` observed `3566s` on read, `generated_at` `2026-12-31T05:55:46Z`)
    with `model.run_id = 161c85fab32c4cef85aeffbd13a7bfcb`; `/api/nowcast` served
    the same run ID from Redis.
- **PDF verified byte-level**: `GET http://localhost:3000/api/brief.pdf` and
  `GET http://localhost:5173/api/brief.pdf` both return `200 application/pdf`
  starting with `%PDF-1.3`, exactly **2 pages** (fixed pdfkit bottom-margin footer
  spillover so footers render on the 2 content pages, no footer-only pages).
  Decompressed FlateDecode streams confirm `Snapshot source: REDIS`, model run
  `161c85fab32c4cef85aeffbd13a7bfcb`, holdout MAE `5.50 vs 8.77 ug/m3`, `25.0 mm`
  threshold, `55` quarantine rows, and all 10 real monsoon districts in
  probability-sorted order for `2026-12-30` (`Ilam, Lamjung, Sindhupalchok,
  Taplejung, Kaski, Dolakha, Rasuwa, Gorkha, Sindhuli, Kathmandu`, probabilities
  0.5%–0.2%), with zero broken/non-ASCII glyphs. Live nginx bundle on `:5173`
  contains the `Daily brief PDF` link and `.brief-link` CSS (at that build; the
  current bundle labels the topbar link `PDF brief ↗`).
- `pytest -q` at Phase 6 landing → **37 passed** (`tests/test_phase6.py` adds 13 tests: multi-process
  watermark lock / no lost updates, `_polled_at` & monotonic freshness rules,
  OpenAQ SKIP behavior, `run_dbt.py` lock acquire/release/timeout logic on fake
  cursors, and DAG wiring checks). (`ml/README.md` / earlier phase sections cite
  their original historical `16`/`24` test counts from when those phases landed.)

### Bronze storage: where the data actually lives (and how MinIO is used)

Three copies are written for each **newly inserted** batch and kept **1:1 by
`payload_sha256`** (sha256 of the payload only, after recursively stripping
volatile server fields like `generationtime_ms` — never hashing `fetched_at`,
`request_params` or IDs into the dedupe key):
1. **Postgres `bronze.raw_ingest.payload` (JSONB)** — **source of truth; this is
   what dbt reads** in every `stg_*` model. Survives container restarts in the
   `pg_data` Docker volume. Deduplicated by `UNIQUE (source, endpoint, payload_sha256)`.
2. **MinIO bucket `hazard-bronze`** (S3-compatible object store, `pgsty/silo`
   image, persisted in Docker volume `minio_data`, console on `:9001`) — stores
   the exact raw envelope JSON per batch at `<source>/<batch_date>/<HHMMSS>_<sha12>.json`.
   Why it exists alongside Postgres: demonstrates object-store data-lake
   patterns (`s3://` URIs, bucket layout, immutability, replay without hitting
   rate-limited APIs) and keeps raw responses outside the relational table
   lifecycle. Currently dbt reads from Postgres JSONB rather than MinIO directly.
3. **Local `data/bronze/` mirror** (gitignored, plain host folder or
   bind-mounted `/opt/airflow/data` in Airflow) — same envelope JSON, for offline
   inspection without MinIO credentials.

Two writer bugs found and fixed (2026-12-29):
- Previously MinIO uploads and local file writes happened **even when Postgres
  said `inserted=False`**, and filenames used `raw_sha256` (which includes
  `generationtime_ms`), so re-pulls with identical business data created extra
  MinIO objects and local files for a single `bronze.raw_ingest` row. Fixed in
  `collectors/common/raw_writer.py`: local write + MinIO upload only run when
  `inserted=True`, and filenames use the dedupe `payload_sha256` prefix.
  Verified live: re-pulling an identical window logs `duplicate payload ...
  local file + MinIO upload skipped` (`inserted=False`).
- Previously default `bronze_dir=Path("data/bronze")` was relative to **cwd**.
  Airflow `BashOperator` runs tasks in `/tmp/airflowtmp*`, so container mirror
  files were written to `/tmp/airflowtmp.../data/bronze` (ephemeral tmp dir inside
  the container) instead of the bind-mounted `/opt/airflow/data`. Fixed by
  anchoring `ROOT = Path(__file__).resolve().parents[2]` and defaulting
  `bronze_dir` to `ROOT / "data" / "bronze"`. Verified: Airflow's
  `collect_monsoon_rain` wrote into host `data/bronze/open_meteo_monsoon_archive/`.

MinIO reconciliation after fixing the writer (verified 2026-12-29):
- Before: Postgres had **37** batches while MinIO had **79** objects (legacy
  duplicates uploaded on `inserted=False` plus 2 Dec 24 envelopes hashed before
  `generationtime_ms` stripping). A guarded cleanup script matched every MinIO
  object by **recomputed `_dedupe_hash(payload)`** (canonical, strips volatile
  fields) to a `bronze.raw_ingest` triple, verified a readable keeper per triple,
  and deleted **only redundant copies**: MinIO is now **37 objects ↔ 37 Postgres
  batches (exact 1:1), zero unique payloads lost**.
- Local mirror `data/bronze/` was also deduped (**13 distinct batch files** on
  host). It has fewer than 37 files because batches pulled by Airflow *before*
  the mirror-path fix wrote into `/tmp/airflowtmp*` inside the container instead
  of the host bind mount. That is fine: `bronze.raw_ingest` (and MinIO) hold all
  37, and all post-fix Airflow runs mirror into host `data/bronze/`.
- End-to-end Airflow idempotency verified: `collect_monsoon_rain` ran at 15:13 and
  again at 15:29 UTC inside Docker; the second run pulled the same 14-day window
  and kept `bronze.raw_ingest` at 8 monsoon batches, MinIO monsoon objects at 8,
  and host monsoon mirror files at 8.

Note: MinIO/Postgres dedupe is at the **batch payload** level. Two overlapping
pulls with different date ranges (or slightly revised hours) have different
`payload_sha256`, so both are kept in bronze — silver then dedupes individual
rows on their natural key (`site_key, observed_at_utc` or
`latitude, longitude, observed_at_utc`) keeping `fetched_at` latest. Both layers
were observed live during Phase 5 backfill.

## Serving, nationwide dashboard & security verification (updated 2026-12-31)

All items below were run and verified locally on 2026-12-31 against the live Docker
stack (`api`, `web`, `postgres`, `redis`, `airflow`) and, where noted, a plain static
HTTP server serving `serving/web/dist`.

### API endpoints and caching

| Endpoint | Returns | Cache / limits |
|---|---|---|
| `GET /health` | `{status, redis, postgres, at}` | no-store; security headers |
| `GET /api/nowcast` | Kathmandu ML snapshot: `model`, `latest`, **168-hour** `history`, `latest_observation` (latest measured pollutants from gold, including `pm2_5` and raw `us_aqi`), `coverage` (`district_hq_air_points: 77`, `district_hq_rain_points: 77`, `openaq_locations: 92`, `air_nowcast_locations: 1`, `flood_sites: 10`, `flood_threshold_mm: 25`, scope notes), and `flood` (`run` + `sites` + `timeline`, nullable before Phase 5) | Redis `hazard:nowcast:snapshot` (TTL **3600s**, written by `serving/cache_warmer.py` / Airflow `warm_cache`), Postgres fallback if Redis is down |
| `GET /api/history?hours=48` | Chronological array of `{actual_pm25, predicted_pm25, actual_us_aqi (raw), predicted_us_aqi (raw smoothed target), ...}` sliced from the snapshot's 168h history (`snapshot.history.slice(-safe)`, Redis snapshot cache or Postgres fallback) | `hours` non-finite (`abc` → `NaN`) defaults to **48**, clamped to **1..168** (`9999` → 168) |
| `GET /api/air/nepal` | `{generated_at_utc, source, note, units, points: [77]}` — `points` items have `id`, `name`, `hq`, `label`, `aliases`, `province`, `lat`, `lon`, `type: 'district_hq'`, `observed_at_utc` (latest non-null PM2.5 hour within 48h lookback), `pm2_5`, `pm10`, `ozone`, `nitrogen_dioxide`, `sulphur_dioxide`, `carbon_monoxide`, `us_aqi` (raw 24h-smoothed source AQI), **`us_aqi_pm25` + `aqi_category`** (derived in API from PM2.5 with 2024 EPA breakpoints); `units` normalized to `µg/m³` for all 6 pollutants (`USAQI` for AQI) | Redis `hazard:air:nepal:v1` (TTL **600s**, cached `points.length === 77` validated), single-flight fetch, **12s** upstream timeout (`setTimeout` + `AbortController` abort), clean **`503` `ServiceUnavailableException`** if upstream and cache both unavailable |
| `GET /api/rain/nepal` | `{generated_at_utc, date_npt, source, note, units, points: [77]}` — `points` items have district identity, `date` (NPT calendar day, `Asia/Kathmandu`), `rain_today_mm`, `rain_prob_today_pct`, `rain_tomorrow_mm`, `rain_prob_tomorrow_pct`, `rain_day_after_tomorrow_mm`, `rain_prob_day_after_tomorrow_pct`, `rain_past_7d_mm` (sum over the 7 NPT days before today), HQ coords | Redis `hazard:rain:nepal:v1` (TTL **600s**, `points.length === 77` validated), single-flight, 12s timeout, `503` on upstream failure |
| `GET /api/locations` | `gold.dim_location` context points from snapshot `locations` (93 returned: 1 Open-Meteo + 92 OpenAQ; query `LIMIT 120`) | Snapshot cache/Postgres fallback (`hazard_app` read-only role) |
| `GET /api/model` | Latest `ml.model_runs` metadata + SHAP features | — |
| `GET /api/flood` | `flood` block from snapshot (`run`, 10 latest `sites` via `DISTINCT ON (site_key)` ordered by `target_date DESC`, `timeline` grouped over `target_date >= max(target_date) - 150 days`); `{}` if Phase 5 not trained yet | Snapshot cache/Postgres fallback |
| `GET /api/brief.pdf` | On-demand A4 2-page PDF (`application/pdf`, `Content-Disposition: inline; filename="nepal-safety-watch-brief.pdf"`) | Nest rate limit `10 req/min` per IP (`429` + `Retry-After`); nginx `10r/m` burst 5 |

All 77 air `us_aqi_pm25` values and `aqi_category` strings were checked in an HTTP
verification run against an independent reference implementation of the 2024 EPA
formula: **0 mismatches across all 77 points**. Province counts in the live payload
matched `{Koshi:14, Madhesh:8, Bagmati:13, Gandaki:11, Lumbini:12, Karnali:10, Sudurpashchim:9}`.

### Why the US AQI chart used to be "almost a linear line" (root cause + fix)

We verified this from the real data and `ml/train.py` rather than hiding the series:

1. **Open-Meteo's `us_aqi` field behaves like a ~24-hour rolling mean of PM2.5 mapped
   to AQI, not an instantaneous hourly AQI.** Measured on 121 live hours for the
   Kathmandu point: implied concentration from `us_aqi` had **MAE 1.07 µg/m³**
   against a 24h PM2.5 rolling mean, and computed AQI matched source `us_aqi`
   **within 2 AQI points for 100% of the 121 hours**. During
   `2026-12-30T21:00Z` → `2026-12-31T08:00Z`, Kathmandu hourly PM2.5 fell from
   **102.2 → 29.0 µg/m³**, while Open-Meteo's raw `us_aqi` barely moved
   (**153..159**). That is source behavior — not a rendering bug — and it makes
   any series trained on `us_aqi` very smooth.
2. **`us_aqi_next` in `ml/train.py` trains on that smoothed target.** Model selection
   is min holdout MAE across persistence / Ridge / LightGBM:
   - Dec 27 run `de40d889…`: persistence won (`0.438` vs LightGBM `0.467`, Ridge `1.423`).
   - Dec 31 run `a181a2df…` (currently served): LightGBM won (`0.360` vs persistence
     `0.444`, Ridge `0.950`) — yet its predictions still look flat compared with PM2.5
     because the **target itself** is 24h-smoothed (`predicted_us_aqi ≈ 157` next hour
     while predicted PM2.5 is `~29.5`).

**Fix now live (raw values kept transparent, never fabricated):**
- Badges and the AQI chart compute **US AQI from PM2.5** via `usAqiFromPm25` for
  **both** measured (`latest_observation.pm2_5` / `actual_pm25`) and predicted
  (`predicted_pm25`) series. Both lines therefore respond to real PM2.5 changes
  (Playwright measured a **162.6-unit vertical span** across the AQI history line).
- Formula lives in `serving/api/src/aqi.ts` and `serving/web/src/aqi.ts` (kept in
  sync): **2024 US EPA PM2.5 breakpoints** effective 2024-05-06
  (`0.0–9.0`→0–50, `9.1–35.4`→51–100, `35.5–55.4`→101–150, `55.5–125.4`→151–200,
  `125.5–225.4`→201–300, `225.5–325.4`→301–500; the Good upper bound changed from
  `12.0` to `9.0 µg/m³` on 2024-05-06), PM2.5 **truncated down to 0.1 µg/m³** before
  linear interpolation, **capped at AQI 500 (`hazardous`)** above `325.4 µg/m³`,
  negative/non-finite input → `null`, category keys `snake_case` matching
  `ml/features.py` and Postgres.
- Honest labels everywhere: derived badges say **"US AQI (from PM2.5, 2024 EPA)"** and
  explain that EPA defines these breakpoints on 24-hour averages (with NowCast
  weighting for official real-time reporting), so applying them to 1-hour values is
  **responsive and transparent, not official EPA NowCast / AirNow**. Raw Open-Meteo
  `us_aqi` and `predicted_us_aqi` remain visible and are explicitly labeled
  **"Open-Meteo source US AQI (24h-smoothed)"** / **"Predicted source US AQI target
  (24h-smoothed)"**. The PDF brief shows both side by side with the same note.

### Dashboard UX, maps, education & accessibility

- **Sticky nav bar + four deep-linkable sections** via `?tab=` (`air` default removes
  the param; `rain`, `learn`, `about` set it; synced with `history.replaceState`):
  **Air quality**, **Rain & landslide risk**, **Learn pollutants & AQI**,
  **How to read this**. The header keeps brand, section navigation, PDF brief, and
  **Refresh data** in one clear place; the page content stays focused on the
  selected section.
- **77-district air card (first on Air tab)**:
  - Search matches district name, HQ town, label, province, id, and aliases
    (case-insensitive, multi-term AND): `Kavre` or `Dhulikhel` finds
    Kavrepalanchok (`1` of 77), `Parasi` finds Nawalparasi on the rain tab.
  - **All + 7 province** filter chips with `aria-pressed` and live province counts
    (Karnali → 10 rows; Koshi → 14 rows), plus up to **14** matching district
    quick-select chips showing PM2.5-derived AQI band pills.
  - Color-coded **Leaflet** map (OpenStreetMap tiles; `CircleMarker` only — no
    external marker icon images, so CSP `img-src` stays strict) with tooltips and
    popups, plus a clickable **full 77-district table** (collapsed by default to
    keep the page readable; expand when needed) and a detail card showing **all 6
    pollutants** with `µg/m³` units, derived PM2.5 AQI badge, raw 24h-smoothed
    source AQI labeled separately, and NPT + UTC timestamps under a “More details”
    disclosure.
  - **Explicit selection and pan contract** (verified in Chromium): clicking a
    marker, chip, or table row selects that district and re-centers the map on it
    (Darchula and Morang verified centered within `0.5%` of map center). Typing in
    the search box or switching province filters **never** silently changes the
    selected district and **never** moves or re-zooms the map — manual panning is
    preserved (`MapFocus` calls `setView` only when `selectedId` changes, tracked via
    `useRef`; province changes keep selection even if filtered out of the table,
    with a small note explaining that the selected district is currently hidden by
    the filter).
- **77-district rain card (first on Rain tab)**:
  - Search + province chips + a collapsed-on-demand clickable 77-row table with the
    same explicit selection/pan rules.
  - Segmented map color scale switch: **Daily rain (mm)** vs **Rain probability
    today (%)** with matching color legend; detail card shows today mm/%, tomorrow
    mm/%, day-after mm, past-7-day mm, NPT date and NPT+UTC fetch time.
  - Followed by a clearly separated **10-site ML heavy-rain section** with dynamic
    `threshold_mm` (default 25), probability bands (`Low`/`Watch`/`High`/`Very high`),
    archive-lag explanation when `target_date` is already in the past, honest model
    card (PR-AUC 0.408 vs base 0.243, precision@0.5 58.3% / recall@0.5 9.1% explained),
    and LGBM reference SHAP drivers labeled as reference (not the `logreg` winner).
- **Kathmandu ML section on Air tab** is visually separated below a
  `.section-divider` and states it is **1 grid point** (`open_meteo:27.7172:85.324`),
  not all of Nepal and not ground-station truth. Measured and next-hour cards each
  show derived PM2.5→US AQI; `24h` / `48h` / `7 days` (168 points, Playwright verified)
  and `PM2.5` / `US AQI (from PM2.5)` toggles; gap-aware SVG paths break on missing
  values rather than bridging nulls.
- **Color & motion safety**: AQI colors follow the standard 6 US AQI bands. Every
  text-bearing badge/pill uses dark-on-bright or white-on-deep text pairs verified in
  Chromium to pass **WCAG AA ≥ 4.5:1** (`0` contrast failures across all 4 tabs on
  badges, pills, and band chips). The selected-district AQI ring has a gentle pulse
  (`.aqi-anim-ring`) that is **disabled under `@media (prefers-reduced-motion: reduce)`**
  (Playwright with `reduced_motion="reduce"` confirmed computed `animation-name: none`
  vs `aqiPulse` normally).
  Layout has **zero horizontal overflow** at 1366px desktop and 375px mobile widths.
- **Learn pollutants & AQI tab** (**12 `.learn-card` blocks**: 6 pollutant cards +
  1 US AQI card in `.learn-grid`, plus 5 deep-dive cards), presented as readable
  content cards:
  - Plain-language meaning, typical sources, size/behavior, and health context of
    **PM2.5, PM10, O₃ (ground-level ozone, vs good stratospheric ozone), NO₂, SO₂,
    CO**, and **US AQI** (an index, not a concentration; don't average AQI numbers).
  - **PM size-comparison image** self-hosted at `serving/web/public/pm25-size.jpg`
    (`src="pm25-size.jpg"` — 400×300 JPEG, public-domain US EPA graphic via Wikimedia
    Commons [`File:PM2.5_size.jpg`](https://commons.wikimedia.org/wiki/File:PM2.5_size.jpg),
    credited with link to Commons file page and [EPA PM basics](https://www.epa.gov/pm-pollution/particulate-matter-pm-basics)).
    Self-hosting keeps CSP `img-src` tight (no external image hotlinking; loads with
    `naturalWidth === 400` and zero 404s).
  - Full **2024 EPA PM2.5 breakpoint table** rendered from `PM25_2024_BREAKPOINTS`,
    noting 0.1 truncation, 500 cap, 2024-05-06 `12.0 → 9.0` Good threshold tightening,
    24h-average basis vs official NowCast, **WHO 2021** 24h PM2.5 guideline
    **15 µg/m³** (annual **5 µg/m³**), and an explicit statement that Nepal NAAQS
    numbers are not quoted because we did not verify a primary official table.
  - **Interactive cigarette-equivalence calculator** (defaults to current Kathmandu
    measured PM2.5 from the snapshot, editable input, verified `44 → 2.00 cigarette(s)/day`):
    `cigarettes/day ≈ 24h PM2.5 (µg/m³) ÷ 22`, from Berkeley Earth (Muller & Muller
    2015, PM2.5 mortality-risk equivalence — **not** tar mass or nicotine in lungs).
    Caveats stated: assumes PM2.5 ≈ tobacco-smoke harm weight, uses 24h exposure,
    hourly values are approximate, real cigarettes differ by ventilation/smoking
    pattern, not a clinical dose calculator. Links verified reachable (HTTP 200):
    [BBC air-quality cigarette calculator](https://www.bbc.com/news/resources/idt-f0dd0cc0-1e47-417c-9b44-802c24e63c28),
    [EPA PM2.5 NAAQS AQI fact sheet PDF](https://www.epa.gov/system/files/documents/2024-02/pm-naaqs-air-quality-index-fact-sheet.pdf),
    [EPA AQS AQI breakpoints table](https://aqs.epa.gov/aqsweb/documents/codetables/aqi_breakpoints.html),
    [AirNow AQI basics](https://www.airnow.gov/aqi/aqi-basics),
    [EPA PM basics](https://www.epa.gov/pm-pollution/particulate-matter-pm-basics),
    [WHO 2021 global air quality guidelines](https://www.who.int/publications/i/item/9789240034228),
    [Open-Meteo Air Quality API docs](https://open-meteo.com/en/docs/air-quality-api).
    (Note: `https://cfpub.epa.gov/airnow/index.cfm?action=aqibasics.particle` returns
    404 and is deliberately not used; `https://www.dhm.gov.np/` uses `www`.)
  - **Nepal-specific pollution sources & practical prevention**: winter temperature
    inversions in Kathmandu Valley bowls, brick kilns, vehicle exhaust and road dust,
    agricultural/residential biomass and waste burning, diesel generators, and
    cross-border winter haze. Practical steps grounded in public guidance: check
    trends before outdoor workouts, N95/KN95 respirators outdoors on smoky days
    (cloth/surgical masks do not seal against fine PM), HEPA filtration indoors with
    windows closed during peak smoke, avoid indoor incense/biomass smoke where
    possible, never burn waste, maintain vehicle engines, and follow **official**
    alerts from [DHM](https://www.dhm.gov.np/), [Bipad Portal](https://bipadportal.gov.np),
    and [NDRRMA](https://ndrrma.gov.np). Medical guardrail stated (general education,
    not medical advice).
- **Freshness & demo transparency**:
  - Status strip shows live feed count (`Live API connected (all 3 feeds)` or
    `Partial live API (N/3 live)` or `Demo / fallback mode`), relative age pills
    with hover NPT+UTC timestamps, NPT rain date, and a permanent
    `Not an official DHM / DFO / NDRRMA warning` guardrail pill.
  - Each feed independently tries `${API_BASE}/api/...` (live) first and falls back
    to its bundled `demo-*.json` file on network error, non-2xx, or invalid payload
    shape (`useResource` hook). Badge shows `Live API` (green) vs `Saved demo
    snapshot` (amber) with the original saved timestamp; feed errors never crash
    other tabs and offer a `Retry live` button.
  - `vite.config.ts` uses `base: './'` and relative demo/image URLs so builds work
    at domain root or under `/nepal-hazard-nowcast/`.

### Why ML timestamps can look "behind real time" (NPT vs UTC + source lag)

- Nepal Standard Time is **UTC+05:45** (no daylight saving). For example
  `08:00 UTC` is **`1:45 pm NPT`** — showing only UTC made earlier forecasts look
  mis-timed. Every timestamp in the dashboard and PDF now shows **NPT and UTC**.
- `predicted_pm25` for `target_at_utc` is a **next-hour forecast** computed from
  features at `observed_at_utc` (one hour earlier). Open-Meteo's hourly air feed
  itself publishes with ~1h lag and our pipeline runs on a schedule, so the target
  hour's measured `actual_pm25` can still be `null` — the UI shows
  `"not observed yet at forecast time (source lags behind real time)"` in supporting
  detail and puts **latest measured PM2.5** (from `latest_observation` in gold) next
  to the **next-hour forecast** as separate cards, never a bare `pending` headline.
- Likewise for heavy rain: ERA5-Land archive days lag wall-clock time by days, so
  `target_date = observed_date + 1` can be a past UTC calendar day.

### Security hardening & test evidence (all run 2026-12-31)

- **Dependencies & container runtime**:
  - `npm audit` and `npm audit --omit=dev` in `serving/api` and `serving/web` →
    **found 0 vulnerabilities** (all, including dev dependencies). NestJS 11,
    Vite 6.4.6, lockfile-pinned `npm ci` in Dockerfiles.
  - API runtime image (`serving/api/Dockerfile`) runs `npm prune --omit=dev` and
    `USER node` — verified inside running `hazard-api`: process user `node` and
    `typescript` absent from runtime `node_modules`.
- **Network exposure**: `docker ps` confirmed **all** published ports — `5432`,
  `6379`, `9000-9001`, `8080`, `5050`, `3000`, and **`5173`** — bound to `127.0.0.1`
  only.
- **HTTP methods & CORS**:
  - Direct Nest API (`:3000`): non-GET/HEAD/OPTIONS to `/api/*` → `405` with full
    security headers and `Cache-Control: no-store`.
  - Through nginx (`:5173`): `limit_except` denies non-GET/HEAD/OPTIONS → `403`
    (`limit_req_status 429` makes rate-limit rejections `429` rather than nginx's
    default `503`), and `403` responses still carry CSP and all security headers.
  - `Origin: https://evil.example` receives **no** `Access-Control-Allow-Origin`.
- **Security headers (single canonical value, including errors and 429s)**:
  - Nest sets `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`,
    `Referrer-Policy: no-referrer` (direct; nginx overrides to
    `strict-origin-when-cross-origin`), `Permissions-Policy`,
    `Cross-Origin-Resource-Policy: same-origin`, `Cross-Origin-Opener-Policy` (nginx),
    CSP, and `Cache-Control: no-store` on API responses **before** Nest rate-limiters
    run, so `429`/`405` responses also carry them.
  - nginx declares 7 server-level `add_header ... always` headers (including CSP
    `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://*.tile.openstreetmap.org https://tile.openstreetmap.org; connect-src 'self'; font-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'`)
    and `proxy_hide_header` on **exactly the 6 overlapping security headers**
    (never `add_header` inside `location` blocks, which would drop parent headers).
    `Cache-Control` is **not** hidden by nginx, so `/api/*` and `/health` pass
    through exactly one `Cache-Control: no-store` from Nest. Static `index.html` /
    `demo-*.json` files are served by nginx directly without an explicit
    `Cache-Control` header.
- **Rate limits verified live**:
  - Nest general limiter (`180/min`) returns `429` with `Retry-After` and full
    security headers. (Tested on loopback with a distinct synthetic
    `X-Forwarded-For` because Compose sets `TRUST_PROXY=1`; see `SECURITY.md` for
    why loopback binding matters here.)
  - Nest PDF limiter: 14 rapid `GET /api/brief.pdf` calls → `[200×10, 429×4]`, every
    429 with `Retry-After` and `nosniff`.
  - nginx PDF `limit_req` (`10r/m`, burst 5, `nodelay`): burst of 25 → `200` then
    `429`s (not `503`), all carrying CSP (`limit_req_status 429`).
- **Automated HTTP/security suite**: **59/59 checks passed** covering direct `:3000`
  and nginx `:5173` endpoints, 2024 EPA formula cross-check on all 77 points, units,
  province counts, history clamping, PDF `%PDF-` magic and content, method guards,
  CORS denial, single canonical headers on `200`/`403`/`405`/`429`, CSP on errors,
  static `demo-*.json` and `pm25-size.jpg` MIME types, SPA query routes, and all three
  rate limiters.
- **Real-browser E2E (Playwright Chromium)**:
  - All 4 tabs loaded with live data, OSM tiles, and Leaflet maps (`height` 430px
    desktop / 320px mobile). **Zero uncaught page exceptions, zero CSP violation
    console messages, zero unexpected console errors.**
  - Non-flat derived US AQI line verified from SVG path coordinates; 168-point 7-day
    range verified; rain legend toggle, search aliases (`Kavre`, `Parasi`), province
    filters, clickable tables, and Learn calculator (`44 → 2.00`) all verified.
  - Selection/pan behavior verified with real mouse drags and map-relative marker
    coordinates (search typing and province filter changes never reset manual pan).
  - Static-only test serving `dist/` with Python `http.server` (no `/api`): all 3
    feeds fell back to `demo-*.json` (`Saved demo snapshot`, original timestamps
    preserved), PDF control became non-clickable, **0 page errors**.
  - Accessibility/layout checks: **0 badge contrast failures** (WCAG AA ≥ 4.5:1),
    **0 horizontal overflow** on desktop (1366px) and mobile (375px).
- **Python tests**: `pytest -q` → **41 passed** (includes 4 new district-dataset
  guardrail tests in `tests/test_nepal_districts.py`; earlier sections of this README
  cite historical `16`/`24`/`37` counts from when those phases landed).
- **PDF verified**: `GET /api/brief.pdf` via both `:3000` and `:5173` → `200
  application/pdf`, starts with `%PDF-`, 2 A4 pages with `Page X of 2` footers and no
  footer-only extra page, `pypdf` text extraction confirms `Nepal Safety Watch -
  Daily Brief`, `2024 EPA`, `smoothed`, `WHO`, `77`, `DFO`, NPT + UTC timestamps, and
  ASCII-safe `ug/m3` (no broken glyphs).

See `SECURITY.md` for the full security checklist and remaining caveats.

## Data sources & reproducibility

All metrics and row counts in this README are measured from local pipeline runs against live **OpenAQ** and **Open-Meteo** APIs (no synthetic data). Data and reference credits:
- **Open-Meteo** (Air Quality API, Forecast API, ERA5-Land archive) and **OpenAQ** contributors — weather and air-quality inputs.
- **OpenStreetMap** contributors — map tiles (Leaflet) and Nominatim administrative/place lookups used to verify district HQ coordinates.
- **US EPA** — 2024 PM2.5 NAAQS/AQI breakpoints and fact sheet; public-domain PM2.5 size-comparison graphic (`serving/web/public/pm25-size.jpg`, via [Wikimedia Commons `File:PM2.5_size.jpg`](https://commons.wikimedia.org/wiki/File:PM2.5_size.jpg)).
- **World Health Organization (WHO)** — 2021 Global Air Quality Guidelines (PM2.5 24h `15 µg/m³`, annual `5 µg/m³`).
- **Berkeley Earth** (Muller & Muller 2015) and **BBC** — ~22 µg/m³ PM2.5/day ≈ 1 cigarette/day mortality-risk equivalence context and calculator reference.
- **Official Nepal sources for real warnings** (linked for users, never claimed as our affiliation): Department of Hydrology and Meteorology ([dhm.gov.np](https://www.dhm.gov.np/)), Bipad Portal ([bipadportal.gov.np](https://bipadportal.gov.np)), National Disaster Risk Reduction and Management Authority ([ndrrma.gov.np](https://ndrrma.gov.np)), and Department of Forests and Soil Conservation / DFO district offices.

GDACS, NASA EONET and OSM Overpass collectors are planned and not yet implemented.


**Never commit `infra/.env`.**
