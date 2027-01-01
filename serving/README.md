# Redis cache, NestJS API, React + Leaflet dashboard (Phases 4b, 5, 6 & nationwide UI)

```
ml.fct_pm25_nowcast + ml.model_runs + gold.fct_hourly_air_quality (latest_observation)  (Postgres)
ml.fct_flood_risk + ml.flood_model_runs + gold.dim_location                              (Postgres)
        │  python -m serving.cache_warmer   (Airflow warm_cache task or manual)
        ▼
Redis key hazard:nowcast:snapshot (TTL 3600s, 168h history, coverage, flood block)
        │  GET /api/nowcast, /api/history, /api/model, /api/flood, /api/brief.pdf
        ▼
NestJS API :3000  ← nginx /api proxy ← React + Leaflet :5173 (Nepal Safety Watch)

Live on-demand endpoints (no warmer needed; cached in Redis by NestJS itself):
  Open-Meteo Air Quality API → GET /api/air/nepal  → Redis hazard:air:nepal:v1  (TTL 600s, 77 HQ points)
  Open-Meteo Forecast API   → GET /api/rain/nepal → Redis hazard:rain:nepal:v1 (TTL 600s, 77 HQ points)
```

## Start

```powershell
# from repo root (inside running Docker stack; or python -m serving.cache_warmer from host .venv)
docker exec -w /opt/airflow hazard-airflow python -m serving.cache_warmer
docker compose --env-file infra\.env -f infra\docker-compose.yml --profile serving up -d --wait --build api web
```

Open **http://localhost:5173** (dashboard) and **http://localhost:3000/health** (API).
Both ports are published on `127.0.0.1` only by default (`${BIND_ADDR:-127.0.0.1}`).

The `api` and `web` services are behind the `serving` Compose profile so the
Phase 0–3 stack (`up -d --wait`) is unchanged. `api` connects to Postgres as
the read-only `hazard_app` role.

## Endpoints

| Endpoint | Returns | Cache / validation |
|---|---|---|
| `GET /health` | `{status, redis, postgres, at}` — `status` is `ok` or `degraded` (`200` either way, never throws on Redis outage) | No Redis `no-store` body cache (`Cache-Control: no-store` header on all API responses) |
| `GET /api/nowcast` | snapshot: `model`, `latest`, **168-hour** `history`, `latest_observation` (latest measured pollutants from gold incl. `pm2_5`, raw `us_aqi`, `observed_at_utc`), `coverage` (`district_hq_air_points: 77`, `district_hq_rain_points: 77`, `air_nowcast_locations: 1`, `openaq_locations: 92`, `flood_sites: 10`, `flood_threshold_mm: 25`, scope notes), `locations`, and `flood` (nullable) | Redis-first (`hazard:nowcast:snapshot`, TTL 3600s), Postgres fallback on Redis miss/error; cached payload shape-checked |
| `GET /api/history?hours=48` | chronological `actual_pm25` / `predicted_pm25` / `actual_us_aqi` (raw) / `predicted_us_aqi` (raw smoothed target) array | Slices `snapshot.history.slice(-safe)` from the snapshot (`getSnapshot()` — Redis cache or Postgres fallback, no separate SQL); `hours` non-finite defaults to **48**, clamped to **1..168** |
| `GET /api/air/nepal` | `{generated_at_utc, units: {pm2_5:'µg/m³', pm10:'µg/m³', carbon_monoxide:'µg/m³', nitrogen_dioxide:'µg/m³', sulphur_dioxide:'µg/m³', ozone:'µg/m³', us_aqi:'USAQI'}, points: [77 items]}` — each item has canonical district identity (`id,name,hq,label,aliases,province,lat,lon,type:'district_hq'`), `observed_at_utc`, 6 pollutants, `us_aqi` (raw Open-Meteo 24h-smoothed source AQI), **`us_aqi_pm25` + `aqi_category`** (derived in API from PM2.5 using 2024 EPA breakpoints), `source` | Redis `hazard:air:nepal:v1` (`SETEX` TTL **600s**, cached `points.length === 77` validated), single-flight refresh, **12s** upstream timeout (`past_hours=48, forecast_hours=0, timezone=UTC` — picks the latest non-null hour per HQ), **`503 ServiceUnavailableException`** on upstream failure with no valid cache |
| `GET /api/rain/nepal` | `{generated_at_utc, date_npt, threshold_note?, units, points: [77 items]}` — each item has district identity, `date` (NPT calendar day, `Asia/Kathmandu`), `today_mm`, `today_prob_pct`, `tomorrow_mm`, `tomorrow_prob_pct`, `day_after_mm`, `past_7d_mm`, coords | Redis `hazard:rain:nepal:v1` (TTL **600s**, length-77 validated), single-flight, 12s timeout (`past_days=7, forecast_days=3, timezone=Asia/Kathmandu`), `503` on upstream failure |
| `GET /api/locations` | `gold.dim_location` points (up to 120; currently 93: 1 Open-Meteo Kathmandu + 92 OpenAQ context locations) for the warehouse context map | From snapshot `locations` (`ORDER BY location_key LIMIT 120`), Redis-first / Postgres fallback |
| `GET /api/model` | latest `ml.model_runs` metadata (from snapshot `model`) | Snapshot cache/fallback |
| `GET /api/flood` | `flood` block (`run`, 10 latest `sites` via `DISTINCT ON (site_key) ... ORDER BY site_key, target_date DESC`, `timeline` grouped over `target_date >= max(target_date) - interval '150 days'`); `{}` if Phase 5 not trained yet | Snapshot cache/fallback |
| `GET /api/brief.pdf` | `application/pdf` daily brief generated on demand with `pdfkit` (`Content-Disposition: inline; filename="nepal-safety-watch-brief.pdf"`) | Nest `10/min` limiter + nginx `10r/m` zone |

`flood` is guarded by `to_regclass(...)` in both `cache_warmer.py` and the NestJS
Postgres fallback (`loadFloodFromPostgres` also wraps flood queries in try/catch),
so the Phase 4 air-quality endpoints never 503 before `ml.train_flood` has run.
Both paths were tested live by deleting the Redis key and confirming the API
serves the flood payload straight from Postgres.

**US AQI helper (`serving/api/src/aqi.ts`)**: `usAqiFromPm25` applies the **2024 US EPA**
PM2.5 breakpoints (`0.0–9.0`→0–50 … `225.5–325.4`→301–500), truncates PM2.5 down to
`0.1 µg/m³`, caps above `325.4` at `aqi: 500` (`hazardous`), and returns `snake_case`
categories (`good`, `moderate`, `unhealthy_for_sensitive_groups`, `unhealthy`,
`very_unhealthy`, `hazardous`, `unknown`) matching `ml/features.py` and Postgres.
It is deliberately **not** labeled official EPA NowCast (EPA breakpoints are 24h-based
and NowCast-weighted for real-time reporting). `serving/web/src/aqi.ts` is the exact
client mirror of this file so client badges and charts compute identical numbers.

Local dev without Docker for the API/web: `npm install && npm run build` in
`serving/api` and `serving/web`, then `node dist/main.js` (API, port 3000) and
`npm run dev` (Vite, port 5173 with `/api` proxied to localhost:3000).

## Verified locally (2026-12-27 — historical run `de40d889`, superseded by later retrains)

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

## Verified locally (2026-12-29 — Phase 5 landing, historical metrics; see latest run metrics below)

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
- Explicit scope/limitation box: model/grid outputs, **not** official Nepal
  DHM/DFO/NDRRMA warnings, rainfall-trigger (not observed landslide) labels,
  ERA5-Land archive delay, gridded Open-Meteo AQ (not a reference station), NPT
  (UTC+05:45) and UTC timestamps.
- **Warehouse freshness and quarantine** queried live from Postgres by the
  `hazard_app` role: `gold.fct_daily_air_quality_summary` max `observed_date` /
  `last_ingested_at` / row count, `gold.fct_monsoon_daily_rainfall` max `rain_date`
  / `ingested_at` / row count, max `ml.fct_pm25_nowcast.scored_at_utc`, and
  `quality.quarantine_rows` count. (If any stat query fails, the brief renders
  from the snapshot with an explicit "unavailable" row rather than 500ing.)
- **Kathmandu PM2.5 nowcast (1 ML point; nationwide 77-HQ grid on dashboard)**:
  target/feature hour (NPT + UTC), latest measured PM2.5 and derived 2024 EPA AQI,
  predicted PM2.5 with **US AQI derived from predicted PM2.5 (2024 EPA)** shown next
  to explicitly labeled `Predicted source US AQI (smoothed target)`, WHO 2021 24h
  guideline `15 ug/m3` reference note explaining derived vs official NowCast AQI,
  persistence baseline, latest model name/run ID/trained time, holdout MAE vs
  persistence MAE, RMSE/R², train/test rows, top 5 SHAP features.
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

### Verified after the 2026-12-31 Airflow clean run (05:55 UTC historical snapshot; later 07:51 UTC retrains superseded run IDs — see next section)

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

## Current dashboard UI and security settings (verified 2026-12-31, nationwide + Learn release)

The public display name is **Nepal Safety Watch** (repository slug unchanged).
The frontend lives in modular TypeScript files under `serving/web/src/`:

- `App.tsx` — compact sticky-nav shell, 4 sections synced to `?tab=` (`air` default removes param;
  `rain`, `learn`, `about` set it via `history.replaceState`), status strip, topbar
  actions, guardrail footer.
- `types.ts` — TypeScript interfaces for `Snapshot`, `FloodRun`, `NepalAirPayload`,
  `NepalRainPayload`, `Mode`, `RangeKey` (`'24h'|'48h'|'7d'`), `AirMetric`
  (`'pm25'|'aqi'`), `LoadSource` (`'live'|'demo'|null`).
- `aqi.ts` — client mirror of `serving/api/src/aqi.ts` (`usAqiFromPm25`,
  `PM25_2024_BREAKPOINTS`).
- `utils.ts` — `API_BASE`, `PROVINCES` (7 provinces), `AQI_META` and `BAND_META`
  (WCAG AA ≥ 4.5:1 verified text/background pairs; labels `Low`, `Watch`, `High`,
  `Very high` for risk bands), `fmtNpt` / `fmtUtc` / `fmtDay`, `fmtNum`, `ageLabel`,
  `toNum` (guards `pg` numeric strings), `niceFeature` plain-language feature names,
  color scales (`pm25Color`, `rainMmColor`, `rainProbColor`), `aqiBandClass`, and
  multi-term `matchesDistrict` across name/HQ/label/province/id/aliases.
- `hooks.ts` — `useResource<T>(livePath, demoFile, isValid)`: live-first fetch with
  `AbortController`, response JSON shape validation (`isValid`), graceful fallback
  to bundled `demoFile` (`source: 'live' | 'demo' | null`, `loading`, `error`,
  stable `reload`).
- `components/`:
  - `DistrictAirCard.tsx` — nationwide 77-HQ air search, province chips, quick-select
    district chips, Leaflet `CircleMarker` map, detail card (band ring with
    `.aqi-anim` pulse disabled under `prefers-reduced-motion`, all 6 pollutants,
    derived PM2.5 AQI + raw 24h-smoothed source AQI labeled separately, NPT+UTC
    times, hidden-by-filter note when applicable), clickable 77-row table.
  - `DistrictRainCard.tsx` — nationwide 77-HQ rain search, province chips,
    `rain_today_mm` (mm) vs `rain_prob_today_pct` (%) color mode with matching
    legend, detail card (today / tomorrow / day-after / past-7d), clickable
    77-row table.
  - `MapFocus.tsx` — `useMap()` + `useRef` previous key: calls `setView` **only**
    when `focusKey` (selected district/site id) changes. Typing search or changing
    province filters never re-centers the map or resets user pan/zoom.
  - `KathmanduSection.tsx` — clearly separated **1-point Kathmandu ML** section:
    measured PM2.5 (`latest_observation.pm2_5` fallback last non-null `actual_pm25`)
    and next-hour `predicted_pm25` each with derived `usAqiFromPm25` badge; raw
    `predicted_us_aqi` shown separately as 24h-smoothed target; `24h` / `48h` /
    `7 days` (168) and `PM2.5` / `US AQI (from PM2.5)` toggles; SHAP chips; warehouse
    context map (`locations`).
  - `RainMlSection.tsx` — clearly separated **10 `MONSOON_SITES` ML heavy-rain**
    section: `threshold_mm` (default 25, never hardcoded 50), `BAND_META` probability
    bands, archive-lag note (target date can be in the past), PR-AUC vs base rate and
    precision/recall@0.5 explanation from
    `run.metrics.classification.models[run.cls_model_name]`, LGBM reference SHAP
    labeled as reference (serving model is `logreg`), clickable site rows, 10-site
    map with `MapFocus` keyed on `activeSite.site_key`.
  - `Charts.tsx` — `AirChart` (gap-aware SVG path that breaks on null values;
    `aqi` metric uses `usAqiFromPm25` on **both** `actual_pm25` and `predicted_pm25`
    so the AQI line moves with PM2.5) and `FloodTimelineChart` (last 30 target dates,
    mean vs max probability).
  - `LearnSection.tsx` — 12 `.learn-card` blocks (6 pollutant cards + 1 US AQI card +
    5 deep-dive blocks) covering all 6 pollutants + US AQI,
    self-hosted public-domain EPA `pm25-size.jpg` (400×300, Commons credit),
    2024 EPA breakpoint table + 0.1 truncation + 500 cap + 2024-05-06 change + WHO
    `15 µg/m³` reference, full flat-AQI explanation with real run numbers, interactive
    ÷22 cigarette-equivalent calculator (with mortality-risk caveats and BBC /
    Berkeley Earth references), Nepal pollution sources & practical prevention,
    verified reference links (`200` checked). No Nepal NAAQS numbers are cited
    (unverified primary table stated explicitly).
  - `AboutSection.tsx` — 4-product coverage matrix, live freshness NPT/UTC rows,
    model cards from `snapshot.model` and `flood.run`, non-official/medical guardrails
    with verified official links (`dhm.gov.np` with `www`, `bipadportal.gov.np`,
    `ndrrma.gov.np`), and live-vs-`Saved demo snapshot` explanation.

### Why the derived AQI fix matters here (and raw values stay visible)

Open-Meteo's `us_aqi` is ~24h-smoothed (verified: 1.07 µg/m³ MAE vs 24h rolling mean,
AQI within 2 on 100% of 121 hours; hourly PM2.5 dropped `102.2 → 29.0 µg/m³` while
`us_aqi` stayed `153..159`). `ml/train.py` trains `us_aqi_next` on that target, so
`predicted_us_aqi` (`~157`) barely moves even when `predicted_pm25` (`~29.5`) moves
strongly — true for both Dec 27 run `de40d889` (persistence selected, AQI MAE `0.438`)
and Dec 31 run `a181a2df` (LightGBM selected, AQI MAE `0.360` vs persistence `0.444`).
The UI and PDF therefore derive AQI from PM2.5 on both actual and predicted sides
using 2024 EPA breakpoints (labeled "US AQI (from PM2.5, 2024 EPA)", not official
NowCast) while keeping raw `us_aqi` / `predicted_us_aqi` visible and labeled
24h-smoothed.

### Bundled demo snapshots and PDF link behavior

Three files in `serving/web/public/` are baked into the `web` image and `dist/`:
- `demo-snapshot.json` — real response from `/api/nowcast` (168h history, `model`,
  `latest_observation`, `coverage`, `flood` block).
- `demo-nepal-air.json` — real response from `/api/air/nepal` (77 points).
- `demo-rain-nepal.json` — real response from `/api/rain/nepal` (77 points).

If a live endpoint fails (network error, non-2xx including `503`/`404`, or failed
shape validator), that feed switches to its `demo-*.json` file, displays
**`Saved demo snapshot`** and the file's original `generated_at_utc` / `date_npt`,
and offers a `Retry live` button. A pure static host with no `/api` (verified by
serving `dist/` with Python `http.server`) renders all three feeds this way with
**zero page errors**.

The **PDF brief ↗** link points to `${API_BASE}/api/brief.pdf`. Because PDF is
generated on demand by NestJS, when `API_BASE` is empty and the snapshot is not
`live` (i.e. static/demo-only hosting), `App.tsx` renders a non-clickable span
**`PDF brief (needs live API)`** with an explanatory tooltip instead of a broken link.

`vite.config.ts` sets `base: './'` and components use relative `demo-*.json` /
`pm25-size.jpg` paths so everything resolves at domain root or under a repository
subpath such as `/nepal-hazard-nowcast/`.

### Environment variables (`serving/api/src/main.ts` and Compose)

| Variable | Default | Effect |
|---|---|---|
| `PORT` | `3000` | API listen port (inside container; container listens on `0.0.0.0` on the Docker network, host mapping is loopback-only). |
| `CORS_ORIGINS` | unset (CORS disabled) | Comma-separated allowed origins (e.g. `https://nepal-safety-watch.pages.dev`). `credentials` is always `false`. |
| `TRUST_PROXY` | unset (off) | Set to `"1"` only when API sits behind nginx (Compose sets `"1"` for `api`, published on `127.0.0.1` so only loopback/nginx can reach it). |
| `DATABASE_URL` | local default | Postgres connection string; Compose uses read-only `hazard_app` via `${API_DATABASE_URL:-...}` (pool capped at 5 connections with `statement_timeout`/`query_timeout`). |
| `REDIS_URL` | local default | Redis connection URL; snapshot endpoints fall back to Postgres on failure; `/api/air/nepal` & `/api/rain/nepal` use Redis as cache in front of Open-Meteo. |
| `BIND_ADDR` (Compose) | `127.0.0.1` | Host bind address for **all** published ports: Postgres, Redis, MinIO, Airflow, pgAdmin, API **and web `5173`**. |
| `VITE_API_BASE` (web build arg / env) | `""` | Build-time base URL of a remote API (leave empty for same-origin nginx proxy). **Note:** our `nginx.conf` CSP has `connect-src 'self'`; when served by that nginx config, a cross-origin `VITE_API_BASE` requires adding its origin to `connect-src` (or a same-origin reverse proxy). On static hosts without our nginx CSP, CORS on the API applies instead. |

### Latest verified model runs served by API/Redis (2026-12-31 07:51 UTC retrains)

- PM2.5 run `a181a2df6f5f489ca7d8880547c2da7f` (trained `2026-12-31T07:51:27Z`,
  1,849 train / 462 test rows): `pm2_5_next` LightGBM selected — MAE **5.501** vs
  persistence **8.768** µg/m³ (Ridge 7.138), RMSE **9.213**, R² **0.911**.
  `us_aqi_next` LightGBM selected — MAE **0.360** vs persistence **0.444**, Ridge
  `0.950` (target is 24h-smoothed source AQI).
- Flood run `12caee90354b` (trained `2026-12-31T07:51:40Z`, MLflow run
  `6246738419bf48f1a559f73563f85258`, 3,780 / 950 rows): `logreg` PR-AUC **0.4075**
  vs base **0.2432** (ROC-AUC **0.6918**, Brier **0.1712**, skill **0.2098**,
  precision@0.5 **0.583**, recall@0.5 **0.091**); `ridge` rain MAE **10.06 mm** vs
  persistence **11.93 mm**. Threshold `25 mm`. Latest archive feature day
  `2026-12-29` → target date `2026-12-30` (archive lag noted in UI).
- Redis `hazard:nowcast:snapshot` refreshed via
  `docker exec -w /opt/airflow hazard-airflow python -m serving.cache_warmer`
  (`run_id = a181a2df…`, 168 history rows, `coverage` populated, TTL 3600s).

### Verification evidence on 2026-12-31

- Docker rebuilds of `api` (NestJS 11) and `web` (Vite 6.4.6) pass; local
  `npm run build` passes in both packages; `npm audit` and `npm audit --omit=dev`
  report **`found 0 vulnerabilities`** in API and **`0`** in web.
- Both build contexts carry `.dockerignore` (`node_modules`, `dist`, `.env*`, logs) —
  build context transfer measured in kB range instead of `node_modules` trees.
- API container runs as `USER node` with `npm prune --omit=dev` (verified: `node`
  user, `typescript` absent from runtime `node_modules`).
- `docker ps` confirmed every published port on `127.0.0.1`, including `5173`.
- **59/59 HTTP & security checks passed**: all endpoints 200 with expected shapes,
  0/77 formula mismatches vs independent 2024 EPA reference, 0/77 category mismatches,
  `µg/m³` units, history default/clamp (`48` for `abc`, `168` for `9999`), PDF
  `%PDF-` magic (7,183 B, 2 pages via `pypdf`, contains `2024 EPA`, `smoothed`,
  `WHO`, `77`, `DFO`), `POST` → `405` direct / `403` nginx with full headers, evil
  `Origin` blocked, single canonical security headers (incl. CSP `connect-src 'self'`)
  on 200/403/405/429, single `Cache-Control: no-store` on API, Nest general and PDF
  limiters returning `429` + `Retry-After` + security headers (`[200×10, 429×4]` on
  PDF direct), nginx `limit_req` returning `429` with CSP (`limit_req_status 429`).
- **Playwright Chromium E2E**: all 4 tabs live with OSM tiles under CSP and **0 page
  errors / 0 CSP violations / 0 unexpected console errors**; non-flat derived AQI
  line verified (162.6 y-span on SVG path); 168-point 7d slice; Kavre alias →
  Kavrepalanchok/Dhulikhel; Karnali filter → 10 rows (Koshi → 14); rain mm/prob legend
  toggle; Parasi → Nawalparasi; PM image loads (`400×300`, 0 external Wikimedia imgs);
  cigarette calculator `44 → 2.00`; map pan/zoom untouched by search typing or
  province filter changes (marker map-relative positions identical) while explicit
  row clicks center Morang/Darchula/Biratnagar at map center; static-only `dist/`
  serving falls back to all 3 `demo-*.json` files with `Saved demo snapshot` and 0
  page errors; WCAG AA contrast audit 0 failures on badges across all 4 tabs; 0
  horizontal overflow at 1366px and 375px.
- `pytest -q` → **41 passed**.

