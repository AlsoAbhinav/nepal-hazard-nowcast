# Security posture (Nepal Safety Watch / nepal-hazard-nowcast)

Last reviewed and tested locally: **2026-12-31**.

This project is a **read-only public dashboard** backed by a Postgres warehouse,
Redis cache, a NestJS API, and an nginx-served React SPA. It stores **no personal
data** and has **no login, payments, or file-upload features**.

## What is protected and how

| Area | Control | Where |
|---|---|---|
| HTTP methods | API is read-only. Non-`GET`/`HEAD`/`OPTIONS` requests to `/api/*` return `405` in NestJS and are denied (`403` via `limit_except`) in nginx. | `serving/api/src/main.ts`, `serving/web/nginx.conf` |
| CORS | Disabled by default (same-origin nginx proxy). Cross-origin requests are only allowed from an explicit comma-separated allowlist set in `CORS_ORIGINS`. Credentials are never allowed. | `serving/api/src/main.ts` |
| Rate limiting | Two independent per-IP rate limiters in the API: `180 req/min` on `/api/*`, `10 req/min` on `/api/brief.pdf` (returns `429` + `Retry-After`). nginx also applies `limit_req` zones (`30r/m` general API with burst `60`, `10r/m` PDF with burst `5`). | `serving/api/src/main.ts`, `serving/web/nginx.conf` |
| Proxy trust | `trust proxy` is **off** unless `TRUST_PROXY=1`. Docker Compose sets `TRUST_PROXY=1` for `api` and binds the host port of `api` to `127.0.0.1` so only the local nginx proxy (or loopback) can reach it. `X-RateLimit-*` headers expose remaining budget without leaking internals. | `serving/api/src/main.ts`, `infra/docker-compose.yml` |
| Security headers | `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy`, `Permissions-Policy`, `Cross-Origin-Resource-Policy`, `Cross-Origin-Opener-Policy` (nginx), `Cache-Control: no-store` (API). Strict `Content-Security-Policy` (`default-src 'self'`, no inline scripts, `object-src 'none'`, `frame-ancestors 'none'`, images limited to `self` and OpenStreetMap tiles). `X-Powered-By` disabled, `server_tokens off`. | `serving/api/src/main.ts`, `serving/web/nginx.conf` |
| Database safety | API connects with the `hazard_app` role (read-only grants on `silver`/`gold`/`ml`). SQL queries are static strings with **zero user input concatenated into SQL**. Connection pool is capped (`max: 5`) with `connectionTimeoutMillis`, `statement_timeout`, and `query_timeout` limits. `/api/history?hours=` is validated (`NaN` defaults to `48`, clamped to `[1, 168]`). | `serving/api/src/nowcast.service.ts`, `scripts/grant_roles.sql` |
| Redis safety | Cached JSON from `hazard:nowcast:snapshot` is shape-checked (`latest` + `history` fields) before being served; malformed cache payloads fall back to Postgres. Redis errors fall back to Postgres without crashing requests. | `serving/api/src/nowcast.service.ts` |
| Network exposure | Postgres (`5432`), Redis (`6379`), MinIO (`9000`/`9001`), Airflow (`8080`), pgAdmin (`5050`), and the API (`3000`) are published on **`127.0.0.1` only** by default (`${BIND_ADDR:-127.0.0.1}`). Only the web UI (`5173`) listens on all interfaces so other devices on a LAN can view the dashboard. | `infra/docker-compose.yml` |
| Frontend build & deps | Lockfile-pinned `npm ci` in both `serving/api/Dockerfile` and `serving/web/Dockerfile`; multi-stage builds so dev dependencies are not shipped in the runtime image. | `serving/api/Dockerfile`, `serving/web/Dockerfile` |
| Secrets | `infra/.env` and `data/` are gitignored and never committed. `.env.example` contains local-only placeholder passwords, not real credentials. | `.gitignore` |

## Verified locally on 2026-12-31

- `npm audit` in `serving/api` → **found 0 vulnerabilities** (upgraded `@nestjs/common`, `@nestjs/core`, `@nestjs/platform-express` to `^11`).
- `npm audit` in `serving/web` → **found 0 vulnerabilities** (upgraded `vite` to `^6.4.6` to resolve the esbuild dev-server advisory; production bundle unaffected either way).
- `POST /api/nowcast` returned **405** on `:3000` and **403** through nginx on `:5173`.
- Requests with `Origin: https://evil.example` received **no** `Access-Control-Allow-Origin` header when `CORS_ORIGINS` was unset.
- 14 consecutive `GET /api/brief.pdf` calls to `:3000` returned **10 × 200 followed by 4 × 429**, confirming rate limiting.
- `GET /api/history?hours=abc` returned **200 with 48 rows** (no unhandled exception).
- `docker ps` confirmed `5432`, `6379`, `9000-9001`, `8080`, `5050`, `3000` bound to `127.0.0.1`; only `5173` bound to `0.0.0.0`.

## Remaining caveats (honest)

- **Change default passwords before any non-localhost deployment.** The local defaults (`hazard`/`hazard`, `airflow`/`airflow`, `hazard_app`/`hazard_app`, `minioadmin`/`minioadmin`) are local-development values in `.env.example` / `01-postgis.sql`. Loopback binding prevents LAN access to those ports, but if you ever expose Postgres/MinIO/Airflow publicly you must use strong secrets from `.env`.
- **HTTPS is required for public hosting.** Local Docker serves HTTP on `:5173`. Put public traffic behind Cloudflare Tunnel or a reverse proxy with HTTPS. In production nginx you would also enable HSTS (`Strict-Transport-Security`).
- **API is unauthenticated by design.** All data it serves is public model outputs and public-source metadata. Because `api` is loopback-only and fronted by nginx with rate limits and method restrictions, exposure of `:3000` to the open internet is avoided.
- **Data integrity guardrails are separate from network security.** Model outputs are not official warnings, and stale data is clearly labeled rather than fabricated. Never disable `data_quality` gates to make a public site look fresher.
