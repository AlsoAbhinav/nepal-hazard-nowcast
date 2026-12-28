# Phase 4b — Redis cache, NestJS API, React + Leaflet map

```
ml.fct_pm25_nowcast + ml.model_runs + gold.dim_location   (Postgres)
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
| `GET /api/nowcast` | Redis snapshot: `model`, `latest`, 48-hour `history`, `locations` |
| `GET /api/history?hours=48` | chronological PM2.5 actual vs predicted series (capped 168) |
| `GET /api/locations` | `gold.dim_location` points for the Leaflet map |
| `GET /api/model` | latest `ml.model_runs` metadata and top SHAP features |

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
