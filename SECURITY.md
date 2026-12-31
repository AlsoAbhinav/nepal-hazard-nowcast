# Security posture (Nepal Safety Watch / nepal-hazard-nowcast)

Last reviewed and tested locally: **2026-12-31** (against the rebuilt live Docker
containers `hazard-api`, `hazard-web`, `hazard-postgres`, `hazard-redis`, and in
headless Chromium).

This project is a **read-only public dashboard** backed by a Postgres warehouse,
Redis cache, a NestJS API, and an nginx-served React SPA. It stores **no personal
data** and has **no login, payments, cookies/sessions, analytics trackers, or
file-upload forms**. Users type only into client-side search / calculator inputs
that never touch SQL and are never sent to our server.

## What is protected and how

| Area | Control | Where |
|---|---|---|
| HTTP methods | API is read-only. Non-`GET`/`HEAD`/`OPTIONS` requests to `/api/*` return `405` JSON in NestJS and are denied (`403` via `limit_except`) in nginx. `location = /health` and `location /` in nginx also restrict to `GET HEAD` (and `OPTIONS` for `/api/*`) via `limit_except`. `POST` to static files under `location /` returns `403` from nginx. | `serving/api/src/main.ts`, `serving/web/nginx.conf` |
| CORS | Disabled by default (`origin: false` when `CORS_ORIGINS` unset; same-origin nginx proxy). Cross-origin requests are allowed only from the explicit comma-separated allowlist in `CORS_ORIGINS`, limited to `GET, HEAD, OPTIONS`, with `credentials: false`. Evil `Origin` headers get **no** `Access-Control-Allow-Origin` header. | `serving/api/src/main.ts` |
| Rate limiting (two layers) | **NestJS in-memory per-IP buckets** (cleaned every 60s, map size capped at 5,000 keys with stale-entry pruning): `180 req/min` on all `/api/*` (including PDF, which also passes the general limiter because `/api/` is a prefix match) and an additional `10 req/min` on `/api/brief.pdf`. Exceeded buckets return `429` JSON with `Retry-After` and `X-RateLimit-Limit` / `X-RateLimit-Remaining` (`X-RateLimit-*` is set on the 2nd and later requests of each active window, so `429` responses always carry them). **nginx `limit_req` zones** add a second independent layer keyed by `$binary_remote_addr`: `nepal_api` `30r/m` (`burst=60 nodelay`) on `/api/` and `nepal_pdf` `10r/m` (`burst=5 nodelay`) on `/api/brief.pdf`. `limit_req_status 429;` ensures nginx rejects bursts with **429**, not its default 503. | `serving/api/src/main.ts`, `serving/web/nginx.conf` |
| Proxy trust & client IPs | `trust proxy` is **off** in NestJS unless `TRUST_PROXY=1`. Docker Compose sets `TRUST_PROXY=1` for `api` and binds `api`'s published host port to `127.0.0.1` so external clients cannot reach it directly; nginx sets `X-Real-IP`, `X-Forwarded-For` (`$proxy_add_x_forwarded_for`), and `X-Forwarded-Proto` on both `/api/` and `location = /api/brief.pdf`. nginx rate limiting uses its own direct peer `$binary_remote_addr` (not spoofable headers). See caveats below about local loopback `X-Forwarded-For` spoofing against Nest's limiter. | `serving/api/src/main.ts`, `serving/web/nginx.conf`, `infra/docker-compose.yml` |
| Security headers (single canonical values) | Nest sets `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy: camera=(), microphone=(), geolocation=()`, `Cross-Origin-Resource-Policy: same-origin`, `Cross-Origin-Opener-Policy: same-origin`, and `Cache-Control: no-store` in middleware registered **before** the rate limiters and method guard — so `200`, `404`, `405`, and `429` API responses all carry them. nginx sets 7 server-level `add_header ... always` headers: `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy`, `Cross-Origin-Resource-Policy: same-origin`, `Cross-Origin-Opener-Policy: same-origin`, and a strict **Content-Security-Policy** (`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://*.tile.openstreetmap.org https://tile.openstreetmap.org; connect-src 'self'; font-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'`). nginx hides **exactly those 6 upstream security headers** via `proxy_hide_header` (`Cache-Control` is intentionally not hidden and passes through from Nest; `proxy_hide_header` also applies on non-`200` upstream responses like Nest's `404`/`405`/`503` because `proxy_hide_header` is not status-restricted — verified by `404` returning a single `no-store` header and `nosniff`), so only one canonical value appears per response, with nginx's `Referrer-Policy` winning over Nest's `no-referrer`. No `add_header` appears inside `location` blocks (which in nginx would discard inherited server-level headers). `X-Powered-By` disabled in Nest, `server_tokens off` in nginx. | `serving/api/src/main.ts`, `serving/web/nginx.conf` |
| Cache-Control & CSP details | nginx does **not** hide `Cache-Control`: `/api/*` and `/health` pass through exactly one `Cache-Control: no-store` from Nest. nginx-served static files (`/`, `index.html`, `/demo-*.json`, `/assets/*`, `/pm25-size.jpg`) are served by nginx directly without an explicit `Cache-Control` header. CSP allows scripts only from `'self'` (no inline scripts, no external CDNs), `object-src 'none'`, `base-uri 'self'`, `frame-ancestors 'none'`, images only from `'self'`, `data:`, and OpenStreetMap tile hosts (Leaflet `CircleMarker` vectors need no external marker images; `pm25-size.jpg` is self-hosted), and `connect-src 'self'` so browser JS cannot exfiltrate data to arbitrary origins. CSP `style-src` allows `'unsafe-inline'` because React inline `style={{...}}` and Leaflet positioning styles require it. | `serving/api/src/main.ts`, `serving/web/nginx.conf`, `serving/web/src/` |
| Database safety | API connects with the `hazard_app` role (read-only `SELECT` grants on `silver`/`gold`/`ml`; `grant_roles.sql` re-applied by Airflow after training). SQL queries are static strings with **zero user input concatenated into SQL**. Pool capped at `max: 5` with `connectionTimeoutMillis`, `statement_timeout`, and `query_timeout` limits. `/api/history?hours=` validated: `Number('abc') = NaN` → default `48`, clamped to `[1, 168]`. Only fixed allowlisted fields from `nepal_districts.json` are used to build Open-Meteo query parameter strings (coordinates come from the committed canonical file, never from request input). | `serving/api/src/nowcast.service.ts`, `scripts/grant_roles.sql` |
| Redis & upstream safety | Cached snapshot from `hazard:nowcast:snapshot` is shape-checked (`latest` + `history`) before serving; malformed cache payloads fall back to Postgres. `/api/air/nepal` and `/api/rain/nepal` use Redis keys `hazard:air:nepal:v1` and `hazard:rain:nepal:v1` (`SETEX` TTL **600s**), validate cached payloads have `points` arrays with `points.length === 77` (`Array.isArray(cached.points)`), deduplicate concurrent upstream refreshes (single-flight), apply a **12s** `AbortSignal.timeout` to Open-Meteo fetches, and return a clean **`503 ServiceUnavailableException`** (`Service unavailable` JSON, never stack traces or unhandled rejections) when upstream fails and no valid cache exists. Upstream numbers are validated (`Number.isFinite`) and units normalized before caching/serving. Redis connection errors on the snapshot path fall back to Postgres without crashing. | `serving/api/src/nowcast.service.ts` |
| Frontend XSS / injection surface | React escapes all interpolated values by default; there is **no `dangerouslySetInnerHTML`**, `eval`, `new Function`, `document.write`, or string-built inline `<script>` anywhere in `serving/web/src`. Search inputs use `type="search"` and only filter in-memory arrays; URL query param `?tab=` is checked against a strict allowlist (`rain`, `learn`, `about`, else `air`) and written via `history.replaceState` (no open redirect, no DOM HTML sink). External links use `rel="noreferrer"` with `target="_blank"`. All displayed text/timestamps come from public API JSON with numeric guards (`toNum`/`Number.isFinite`) before `.toFixed()` or math. | `serving/web/src/` |
| Network exposure | **All** published Docker host ports — Postgres (`5432`), Redis (`6379`), MinIO (`9000`/`9001`), Airflow (`8080`), pgAdmin (`5050`), API (`3000`), **and web UI (`5173`)** — are published on **`127.0.0.1` only** by default via `${BIND_ADDR:-127.0.0.1}`. (Nest itself listens on `0.0.0.0:3000` *inside* the container so nginx on the Docker bridge network can reach it; Docker's host port mapping restricts host access to loopback.) No Redis password is set for local loopback Redis — keeping `6379` loopback-only (and never exposing it through a tunnel) is therefore essential. | `infra/docker-compose.yml` |
| Container build, least privilege & deps | Lockfile-pinned `npm ci --no-audit --no-fund` in build stages of both Dockerfiles. API Dockerfile runs `npm prune --omit=dev` after `tsc` build and copies only `package.json`, pruned `node_modules`, and `dist` into the runtime stage, which runs as non-root **`USER node`**. Verified inside running `hazard-api`: process runs as `node` and `typescript` is **absent** from runtime `node_modules`. Web runtime image is plain `nginx:1.27-alpine` serving static files (no Node runtime in the web container). `.dockerignore` keeps local files out of build contexts. | `serving/api/Dockerfile`, `serving/web/Dockerfile`, `serving/api/.dockerignore`, `serving/web/.dockerignore` |
| Secrets & raw data hygiene | `infra/.env` and `data/` are gitignored and never committed. `.gitignore` also excludes `ml/mlruns`, `ml/mlruns-airflow`, `ml/artifacts`, `node_modules`, `dist`, and `.venv*`; explicit negations `!serving/api/src/data/` and `!serving/api/src/data/*.json` allow **only** the non-secret canonical 77-district HQ coordinate JSON (`nepal_districts.json`) into git. `.env.example` contains local-only placeholder passwords. | `.gitignore` |

## Verified locally on 2026-12-31 (real tests, not assumptions)

- `npm audit` and `npm audit --omit=dev` in `serving/api`, and `npm audit` in `serving/web`
  → **found 0 vulnerabilities** in all three runs (NestJS `^11`, Vite `6.4.6`).
- `npm run build` (`tsc` / `tsc -b && vite build`) passed in `serving/api` and
  `serving/web` locally and inside Docker builds.
- `pytest -q` → **41 passed** (includes 4 canonical district-dataset tests).
- **HTTP & security verification script (59 assertions, 59 passed)** against live
  `:3000` and nginx `:5173`:
  - `GET /health` `200` (`redis: true, postgres: true`); `GET /api/nowcast` `200` with
    168 history points and `coverage` `77/77/10/25`.
  - All **77** `/api/air/nepal` points matched an independent reference 2024 EPA
    formula (`us_aqi_pm25` and `aqi_category` mismatches = **0**), `units` all
    `µg/m³` for pollutants (`USAQI` for AQI), province counts exact
    (`14/8/13/11/12/10/9`), `/api/rain/nepal` 77 valid numeric points with
    `date_npt` (`2026-12-31` at test time).
  - `GET /api/history?hours=abc` → `200` with 48 rows; `hours=9999` → 168 rows.
  - `GET /api/brief.pdf` → `200`, `%PDF-` magic, 2 pages, `application/pdf` on both
    `:3000` and `:5173` (7,183 bytes at test time).
  - `POST /api/nowcast` → **405** on `:3000` (with `nosniff`, `XFO DENY`,
    `Referrer-Policy: no-referrer`, single `Cache-Control: no-store`) and **403** via
    nginx (with CSP and all nginx headers present).
  - `Origin: https://evil.example` received **no** `Access-Control-Allow-Origin`.
  - Through nginx: every checked response (`/`, `/api/nowcast`, `/api/air/nepal`,
    `/api/rain/nepal`, `/health`, `/api/flood`, `/api/brief.pdf`, `403`, `429`) had
    **exactly 1** `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`
    (`strict-origin-when-cross-origin`), `Cross-Origin-Resource-Policy`,
    `Cross-Origin-Opener-Policy`, and **exactly 1** CSP containing `connect-src 'self'`;
    `/api/nowcast` had **exactly 1** `Cache-Control: no-store`.
  - Static files served via nginx: `demo-snapshot.json`, `demo-nepal-air.json`,
    `demo-rain-nepal.json` (`200`, `application/json`), `pm25-size.jpg` (`200`,
    `image/jpeg`); `/?tab=rain`, `/?tab=learn`, `/?tab=about` all `200` HTML.
  - Rate limits:
    - Nest general limiter (tested with a synthetic `X-Forwarded-For` IP on loopback
      because `TRUST_PROXY=1`) returned `429` responses carrying security headers and
      `Retry-After`.
    - Nest PDF limiter: 14 rapid calls to `:3000/api/brief.pdf` → **`[200×10, 429×4]`**,
      all `429`s with `Retry-After` and `nosniff`.
    - nginx PDF `limit_req`: burst of 25 calls to `:5173/api/brief.pdf` → `200`s then
      **`429`s** (not `503`), every `429` carrying CSP.
- `docker ps` confirmed `127.0.0.1` binding for `5173`, `3000`, `8080`, `5050`,
  `9000-9001`, `5432`, and `6379` (none published on `0.0.0.0`).
- Container runtime checks: `hazard-api` runs as user `node`; `typescript` is not in
  runtime `/app/node_modules`.
- Playwright Chromium checks against `http://127.0.0.1:5173`:
  - All 4 tabs rendered live data with OpenStreetMap tiles loading under CSP;
    **0 uncaught page errors**, **0 Content Security Policy violation messages**,
    **0 unexpected console errors**.
  - Static-only serving of `serving/web/dist` via Python `http.server` (no `/api`
    endpoints): fell back cleanly to all 3 `demo-*.json` files (`Saved demo snapshot`
    labels, original timestamps), rendered disabled non-link PDF badge, **0 page errors**.
  - Layout checks at 1366px and 375px: **0 horizontal overflow**, **0 WCAG AA contrast
    failures** on badges/pills (≥ 4.5:1).

## Remaining caveats (honest)

- **Change default passwords before any non-localhost deployment.** Local defaults
  (`hazard`/`hazard`, `airflow`/`airflow`, `hazard_app`/`hazard_app`, `minioadmin`/`minioadmin`)
  are local-development values. Loopback binding prevents LAN/internet access to those
  ports, but never expose Postgres, Redis (no password set locally), MinIO, pgAdmin,
  or Airflow through a tunnel or with `BIND_ADDR=0.0.0.0` using default credentials.
- **Local loopback clients can spoof `X-Forwarded-For` to Nest's limiter.** Because
  Compose sets `TRUST_PROXY=1` (so Nest honors nginx's `X-Forwarded-For`), any process
  already on your machine can bypass Nest's per-IP rate limit by sending arbitrary
  `X-Forwarded-For` headers directly to `127.0.0.1:3000`. External clients cannot do
  this through nginx because nginx overwrites/appends `X-Forwarded-For` with the real
  peer `$remote_addr` and enforces its own `$binary_remote_addr` `limit_req` zones.
  On a multi-tenant or publicly exposed host, only trust `X-Forwarded-For` from the
  specific reverse-proxy IP and never publish `:3000` beyond loopback.
- **In-memory Nest rate limits reset on restart and are per-process.** Fine for the
  single-container setup here; nginx `limit_req` provides a second layer for
  `/api/` and `/api/brief.pdf` (note: `/health` is not inside `/api/` in nginx, so
  nginx `limit_req` does not apply to `/health`, which only touches a lightweight
  `SELECT 1`/ping with short timeouts).
- **CSP `connect-src 'self'` blocks cross-origin `VITE_API_BASE` fetches from our nginx build.**
  This is an intentional anti-exfiltration control. If you build the frontend with a
  cross-origin `VITE_API_BASE` and serve it from our `nginx.conf`, add the exact API
  origin to `connect-src` in `serving/web/nginx.conf` (keep `'self'`, never use `*`).
  On pure static hosts (GitHub Pages / Cloudflare Pages), nginx headers don't apply;
  configure CORS via `CORS_ORIGINS` and don't rely on CSP there (or add CSP via
  host headers `_headers` / Pages rules if desired).
- **Static files have no explicit `Cache-Control` header from nginx.** HTML/JSON demo
  snapshots rely on browser/CDN default revalidation. If you put a caching CDN in
  front, configure short TTLs or revalidation for `index.html` and `demo-*.json` so
  "Saved demo snapshot" refreshes propagate promptly (they are already labeled with
  their original timestamps so users are never misled).
- **`X-Frame-Options: DENY` and CSP `frame-ancestors 'none'` intentionally prevent embedding.**
  The dashboard cannot be iframed into third-party sites (anti-clickjacking).
- **HTTPS is required for real public hosting.** Local Docker serves plain HTTP on
  loopback `:5173`. Put public traffic behind Cloudflare Tunnel, Cloudflare Pages,
  or a TLS-terminating reverse proxy with HTTPS and enable
  `Strict-Transport-Security` at the TLS edge (HSTS is deliberately not set on plain
  local HTTP, where browsers ignore it anyway).
- **API is unauthenticated by design.** Everything it serves is public model/grid
  outputs and public-source location metadata — no user records, no secrets, no
  write endpoints.
- **Data integrity guardrails are separate from network security.** Model outputs
  and Open-Meteo gridded estimates are not official Nepal DHM/DFO/NDRRMA warnings or
  medical advice; stale or demo data is explicitly labeled with original timestamps
  rather than fabricated. Never disable `data_quality` gates to make a public site
  look fresher.
