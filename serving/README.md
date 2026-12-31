# Redis cache, NestJS API, React + Leaflet map (Phases 4b, 5 & 6)

```
ml.fct_pm25_nowcast + ml.model_runs + gold.dim_location   (Postgres, Phase 4)
ml.fct_flood_risk + ml.flood_model_runs                   (Postgres, Phase 5, optional)
        │  python -m serving.cache_warmer
        ▼
Redis key hazard:nowcast:snapshot (TTL 3600s)
        │  GET /api/nowcast  (Redis first, Postgres fallback)
        ▼
NestJS API :3000  ← nginx /api proxy ← React + Leaflet :5173
```

## Start

```powershell
# from repo root
python -m serving.cache_warmer
docker compose --env-file infra\.env -f infra\docker-compose.yml --profile serving up -d --wait --build api web
```

Open **http://localhost:5173** (map) and **http://localhost:3000/health** (API).

The `api` and `web` services are behind the `serving` Compose profile so the
Phase 0–3 stack (`up -d --wait`) is unchanged. `api` connects to Postgres as
the read-only `hazard_app` role.

## Endpoints

| Endpoint | Returns |
|---|---|
| `GET /health` | `{status, redis, postgres, at}` — degrades gracefully if Redis is down |
| `GET /api/nowcast` | snapshot: `model`, `latest`, 48-hour `history`, `locations`, and `flood` (nullable) |
| `GET /api/history?hours=48` | chronological PM2.5 actual vs predicted series (capped 168) |
| `GET /api/locations` | `gold.dim_location` points for the Leaflet map |
| `GET /api/model` | latest `ml.model_runs` metadata and top SHAP features |
| `GET /api/flood` | `flood` block (`run`, 10 latest `sites`, ~150-day `timeline`); `{}` if Phase 5 not trained yet |
| `GET /api/brief.pdf` | `application/pdf` daily brief generated on demand with Node `pdfkit` (`Content-Disposition: inline; filename="nepal-safety-watch-brief.pdf"`) |

`flood` is guarded by `to_regclass(...)` in both `cache_warmer.py` and the NestJS
Postgres fallback (`loadFloodFromPostgres` also wraps flood queries in try/catch),
so the Phase 4 air-quality endpoints never 503 before `ml.train_flood` has run.
Both paths were tested live by deleting the Redis key and confirming the API
serves the flood payload straight from Postgres.

Local dev without Docker for the API/web: `npm install && npm run build` in
`serving/api` and `serving/web`, then `node dist/main.js` (API, port 3000) and
`npm run dev` (Vite, port 5173 with `/api` proxied to localhost:3000).

## Verified locally (2026-12-27)

- `python -m serving.cache_warmer`: `hazard:nowcast:snapshot` set,
  `ttl=3600s`, `bytes=31592`, run `de40d889890c4a66ac3d79b01d2612d8`.
- Both Docker images built (`hazard-nowcast-api:1.0`, `hazard-nowcast-web:1.0`);
  all four services healthy.
- `GET http://localhost:5173/api/nowcast` through nginx:
  `latest.predicted_pm25=117.35`, `category=unhealthy`, `history=48`,
  `locations=93`, `model.test_mae_pm25=5.397`, `baseline_mae_pm25=8.725`,
  `test_r2_pm25=0.916`.
- `GET http://localhost:5173/health`:
  `{"status":"ok","redis":true,"postgres":true,...}`.

The map's coloured circle is the Kathmandu nowcast point; grey circles are the
other `gold.dim_location` rows from OpenAQ / Open-Meteo. The side panel
shows holdout metrics and top SHAP drivers from the latest training run.

## Verified locally (2026-12-29 — Phase 5)

- `python -m serving.cache_warmer`: `hazard:nowcast:snapshot` set, `bytes=62797`.
- `docker compose ... --profile serving up -d --build api web` rebuilt cleanly;
  local `npm run build` in both `serving/api` and `serving/web` passed (`tsc`).
- Redis path through nginx (`http://localhost:5173`): `/api/nowcast` returns
  `flood.sites=10`, `flood.timeline=151` days, `run.cls_model_name=logreg`,
  `run.test_pr_auc=0.408`; `/api/flood` returns 10 sites (top Dolakha for
  `target_date=2026-12-28`); `/health` returns 200; `/` serves bundle
  `/assets/index-BI0JmaWv.js` containing the mode switch.
- Postgres fallback path (after `DEL hazard:nowcast:snapshot` in Redis):
  `http://localhost:3000/api/nowcast` still returns `flood` with 10 sites and
  151 timeline days.

## Historical UI modes (Phases 4-5; superseded 2026-12-31 - see below)

Header buttons toggle between **Air quality (PM2.5)** (Kathmandu zoom 11) and
**Flood / rainfall risk** (Nepal-wide zoom 7, recentered via a `useMap` effect
since Leaflet ignores `center` prop changes after mount). The flood view shows:
- 10 district markers coloured by probability band (`low`/`moderate`/`high`/`extreme`),
  sized by `prob_heavy_rain`, with popups showing target date, observed rain,
  7-day antecedent rain and grid elevation.
- Holdout metrics (PR-AUC vs prior, ROC-AUC, Brier, rain MAE vs persistence).
- Sortable site table + ~150-day mean-probability timeline chart (shows the
  contrast between monsoon and current dry-season scores).
- Explicit notice that scores are rainfall-trigger model outputs, not official
  DFO warnings or landslide occurrence predictions, and that the latest archive
  dates are winter (dry).

## Phase 6: PDF daily brief (`GET /api/brief.pdf`) and cache warm

In Airflow's `nepal_hazard_daily`, the final task `warm_cache`
(`python -m serving.cache_warmer`) runs after both model retrains and
`grant_roles`, overwriting `hazard:nowcast:snapshot` with `TTL 3600s`. A new
model run is visible in `/api/nowcast`, `/api/flood` and the PDF brief immediately
without manual cache clearing.

The **Download PDF brief** link in the React topbar opens `/api/brief.pdf` (proxied by
nginx to NestJS on `:3000`). `serving/api/src/brief.ts` builds the PDF in memory
with `pdfkit` (A4, multi-page with repeated table headers and `Page X of Y`
footers) and `NowcastController` returns it as a NestJS `StreamableFile`.

Contents (all real data, no mock numbers):
- Header with generation time, snapshot `generated_at_utc` and whether the
  snapshot came from `REDIS` or `POSTGRES` fallback.
- Explicit scope/limitation box: model outputs, **not** official Nepal DFO
  warnings, rainfall-trigger (not observed landslide) labels, ERA5-Land archive
  delay, gridded Open-Meteo AQ (not a reference station), UTC timestamps.
- **Warehouse freshness and quarantine** queried live from Postgres by the
  `hazard_app` role: `gold.fct_daily_air_quality_summary` max `observed_date` /
  `last_ingested_at` / row count, `gold.fct_monsoon_daily_rainfall` max `rain_date`
  / `ingested_at` / row count, max `ml.fct_pm25_nowcast.scored_at_utc`, and
  `quality.quarantine_rows` count. (If any stat query fails, the brief renders
  from the snapshot with an explicit "unavailable" row rather than 500ing.)
- **Kathmandu PM2.5 nowcast**: target/feature hour, predicted PM2.5 and US AQI
  category, persistence baseline, latest model name/run ID/trained time,
  holdout MAE vs persistence MAE, RMSE/R², train/test rows, top 5 SHAP features.
- **Monsoon heavy-rain trigger**: threshold mm, classifier/regressor names,
  holdout window, PR-AUC vs prior base rate, Brier/skill, 24h rain MAE vs
  persistence, and all 10 district sites sorted by `prob_heavy_rain` with target
  date, expected mm, observed rain, soil moisture and probability band
  (low <0.20, moderate 0.20–0.49, high 0.50–0.79, extreme ≥0.80).

### Cold-start Redis fix and reproducible API builds

- Previously `ioredis` used `lazyConnect: true` + `enableOfflineQueue: false`, so
  the *first* request right after API process start failed its Redis command
  while the socket was still connecting and silently fell back to Postgres
  (`/health` returned `redis:false` on call 1 and `redis:true` on call 2).
  `NowcastService.ensureRedisConnected()` now awaits the initial connection
  handshake once before `get`/`ping`, so the very first `/health` and
  `/api/brief.pdf` calls after a container restart use Redis (`redis:true`).
  Postgres fallback still works when Redis is genuinely unreachable.
- `serving/api/Dockerfile` now copies `package-lock.json` and runs `npm ci`
  (lockfile-pinned `pdfkit` + `@types/pdfkit`). Host `tsc` build (`npm run build`
  in `serving/api`) and Docker builds both pass.

### Verified after the 2026-12-31 Airflow clean run

- `warm_cache` from `manual__2026-12-31T05:54:37+00:00` wrote
  `hazard:nowcast:snapshot` (`TTL 3600s`, `bytes=63397`, model run
  `161c85fab32c4cef85aeffbd13a7bfcb`). `/api/nowcast` and `/api/brief.pdf` then
  served that exact run ID from Redis (`Snapshot source: REDIS`).
- `/api/brief.pdf` via both `:3000` and nginx `:5173` returned `200
  application/pdf`, 2 A4 pages with `Page 1 of 2` / `Page 2 of 2` footers (footer
  margin set to 0 during footer drawing so pdfkit does not append blank pages).
  FlateDecode stream inspection confirmed the new model run ID, `5.50 vs 8.77
  ug/m3` holdout MAE, `55` quarantine rows, all 10 districts sorted for
  `2026-12-30`, and no broken glyphs. Live `:5173` JS/CSS bundles include the
  `Daily brief PDF` link.

## Current dashboard UI and security settings (verified 2026-12-31)

The public display name is now **Nepal Safety Watch** (the repository slug is
unchanged). The React app was redesigned for non-technical readers:

- **Three tabs** (also shareable via `?tab=air` default, `?tab=rain`, `?tab=about`):
  - **Air quality**: hero card showing forecast PM2.5 and US AQI category badge,
    plain-language health advice, separate rows for **Forecast for**, **Latest
    measurement used**, and **Latest real measurement** (each in **NPT** with UTC
    below it - no bare `pending` as the headline), interactive SVG history chart
    with `24h` / `48h` / `7 days` and `PM2.5` / `US AQI` toggles, Leaflet map of
    `locations` with popups, and a **Data status** panel showing relative ages and
    explaining source + pipeline lag in plain language.
  - **Rain & landslide risk**: headline max heavy-rain probability and count of
    high/very-high districts, interactive Leaflet district map (click a marker or
    table row to select), per-district detail card (expected rain mm, today's rain,
    7-day rain, soil moisture, risk band explanation), mean vs max probability
    timeline chart, and a district table sorted by risk. Explicitly states these
    are **rainfall-trigger model probabilities, not observed landslides or DFO warnings**.
  - **How to read this**: plain-language explanation of data sources (Open-Meteo
    gridded AQ is not a reference station), PM2.5/US AQI meaning, why data can
    appear "behind real time", limits, and transparent model cards with top
    features translated into plain words.
- **Freshness labels**: status pills at the top compute relative age from
  `Date.now()` ("Latest measurement: N min ago", "Dashboard updated: M min ago")
  plus a source label. If `/api/nowcast` fails, the app falls back to
  `demo-snapshot.json` (in `serving/web/public/`, copied into the web Docker image)
  and labels it **"Source: Saved demo snapshot"** instead of pretending it is live.
- **Build-time API base**: `VITE_API_BASE` (default `""`, i.e. same-origin `/api`)
  lets a static build on GitHub Pages / Cloudflare Pages talk to a remote API.
  `vite.config.ts` sets `base: './'` so relative asset paths and
  `demo-snapshot.json` resolve both at domain root and under a repo subpath.

### Environment variables (`serving/api/src/main.ts` and Compose)

| Variable | Default | Effect |
|---|---|---|
| `PORT` | `3000` | API listen port (inside container). |
| `CORS_ORIGINS` | unset (CORS disabled) | Comma-separated allowed origins (e.g. `https://nepal-safety-watch.pages.dev`). Never `*` with credentials; `credentials` is `false`. |
| `TRUST_PROXY` | unset (off) | Set to `"1"` only when the API sits behind nginx (Compose sets `"1"` for `api`, which is bound to `127.0.0.1`). |
| `DATABASE_URL` | local default | Postgres connection string; Compose uses read-only `hazard_app` via `${API_DATABASE_URL:-...}` (pool capped at 5 connections with timeouts). |
| `REDIS_URL` | local default | Redis connection URL; falls back to Postgres on failure. |
| `BIND_ADDR` (Compose) | `127.0.0.1` | Host bind address for Postgres, Redis, MinIO, Airflow, pgAdmin, and API ports. Web `5173` stays published on `0.0.0.0`. |
| `VITE_API_BASE` (web build arg) | `""` | Build-time base URL of a remote API (leave empty for same-origin nginx proxy). |

Verified on 2026-12-31: Docker rebuilds of `api` (NestJS 11) and `web` (Vite 6.4.6)
pass; `npm audit` reports `0 vulnerabilities` in both packages; `/health`,
`/api/nowcast`, `/api/history`, `/api/locations`, `/api/model`, `/api/flood`,
`/api/brief.pdf` and `/demo-snapshot.json` all return `200`; `POST /api/nowcast`
returns `405` on `:3000` and `403` via nginx; PDF endpoint rate limit returns
`429` after 10 requests/min per IP directly on `:3000`.
