# Redis cache, NestJS API, React + Leaflet map (Phases 4b & 5)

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

## UI modes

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
