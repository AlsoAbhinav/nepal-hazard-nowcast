import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import Redis from 'ioredis';
import { Pool } from 'pg';
import { BriefWarehouseStats, buildDailyBriefPdf } from './brief';
import { usAqiFromPm25 } from './aqi';
import districtsJson from './data/nepal_districts.json';

function num(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function toIsoUtc(t: string): string {
  // Open-Meteo UTC times come as '2026-12-31T08:00'
  if (!t) return t;
  return t.endsWith('Z') ? t : (t.length === 16 ? t + ':00Z' : t + 'Z');
}

function todayNptDate(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kathmandu',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function normUnit(u: unknown, fallback: string): string {
  // Open-Meteo returns Greek small letter mu (U+03BC); normalize to micro sign U+00B5.
  return typeof u === 'string' && u ? u.replace('μ', 'µ') : fallback;
}

interface DistrictMeta {
  id: string;
  name: string;
  hq: string;
  label: string;
  aliases: string[];
  province: string;
  lat: number;
  lon: number;
}

const NEPAL_DISTRICTS = districtsJson as DistrictMeta[];

const CACHE_KEY = 'hazard:nowcast:snapshot';
const NEPAL_AIR_CACHE_KEY = 'hazard:air:nepal:v1';
const NEPAL_RAIN_CACHE_KEY = 'hazard:rain:nepal:v1';
const NEPAL_AIR_TTL_SECONDS = 10 * 60;
const NEPAL_RAIN_TTL_SECONDS = 10 * 60;
const UPSTREAM_TIMEOUT_MS = 12000;

export interface NowcastSnapshot {
  generated_at_utc: string;
  model: Record<string, unknown>;
  latest: Record<string, unknown>;
  history: Record<string, unknown>[];
  locations: Record<string, unknown>[];
  flood?: Record<string, unknown> | null;
  latest_observation?: Record<string, unknown>;
  coverage?: Record<string, unknown>;
}

export interface NepalAirPoint {
  id: string;
  name: string;
  hq: string;
  label: string;
  aliases: string[];
  province: string;
  lat: number;
  lon: number;
  type: 'district_hq';
  observed_at_utc: string | null;
  pm2_5: number | null;
  pm10: number | null;
  nitrogen_dioxide: number | null;
  ozone: number | null;
  sulphur_dioxide: number | null;
  carbon_monoxide: number | null;
  us_aqi: number | null;
  us_aqi_pm25: number | null;
  aqi_category: string;
  source: string;
}

export interface NepalAirPayload {
  generated_at_utc: string;
  source: string;
  note: string;
  units: Record<string, string>;
  points: NepalAirPoint[];
}

export interface NepalRainPoint {
  id: string;
  name: string;
  hq: string;
  label: string;
  aliases: string[];
  province: string;
  lat: number;
  lon: number;
  type: 'district_hq';
  date: string;
  rain_today_mm: number | null;
  rain_prob_today_pct: number | null;
  rain_tomorrow_mm: number | null;
  rain_prob_tomorrow_pct: number | null;
  rain_past_7d_mm: number | null;
  rain_day_after_tomorrow_mm: number | null;
  rain_prob_day_after_tomorrow_pct: number | null;
  source: string;
}

export interface NepalRainPayload {
  generated_at_utc: string;
  date_npt: string;
  source: string;
  note: string;
  units: { precipitation: string; probability: string };
  points: NepalRainPoint[];
}

function buildCoverage(openaqCount: number, flood: Record<string, unknown> | null): Record<string, unknown> {
  const sites = Array.isArray(flood?.sites) ? (flood?.sites as unknown[]) : [];
  const run = (flood?.run ?? {}) as Record<string, unknown>;
  const threshold = num(run.threshold_mm) ?? 25;
  return {
    air_nowcast_locations: 1,
    air_nowcast_note:
      'The ML PM2.5 next-hour forecast is scored for 1 Kathmandu Open-Meteo grid point (27.7172, 85.3240). OpenAQ locations are context metadata.',
    openaq_locations: openaqCount,
    district_hq_air_points: NEPAL_DISTRICTS.length,
    district_hq_rain_points: NEPAL_DISTRICTS.length,
    district_note:
      'Nationwide current air quality and rainfall for all 77 districts are Open-Meteo gridded/model estimates at district-headquarters reference coordinates (not physical sensors or rain gauges in every town).',
    flood_sites: sites.length,
    flood_threshold_mm: threshold,
    flood_note: `The ML heavy-rain trigger model is scored for ${sites.length} reference sites (daily rain >= ${threshold} mm threshold). Rainfall-trigger probabilities are not observed landslides.`,
  };
}

@Injectable()
export class NowcastService {
  private readonly redis: Redis;
  private readonly pool: Pool;
  private redisReadyPromise: Promise<unknown> | null = null;
  private airInflight: Promise<NepalAirPayload> | null = null;
  private rainInflight: Promise<NepalRainPayload> | null = null;

  constructor() {
    this.redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379/0', {
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      retryStrategy: () => null,
    });
    this.redis.on('error', () => undefined); // graceful fallback to Postgres

    this.pool = new Pool({
      connectionString:
        process.env.DATABASE_URL ??
        'postgres://hazard:hazard@localhost:5432/hazard',
      max: 5,
      connectionTimeoutMillis: 5000,
      idleTimeoutMillis: 30000,
      statement_timeout: 10000,
      query_timeout: 12000,
    });
  }

  async health(): Promise<{ status: string; redis: boolean; postgres: boolean; at: string }> {
    const [redisOk, pgOk] = await Promise.all([this.pingRedis(), this.pingPostgres()]);
    return {
      status: redisOk && pgOk ? 'ok' : 'degraded',
      redis: redisOk,
      postgres: pgOk,
      at: new Date().toISOString(),
    };
  }

  // With lazyConnect + enableOfflineQueue=false, the first command right after
  // process start is rejected while ioredis is still connecting. Await the
  // initial handshake once so Redis-first reads work from the very first call.
  private async ensureRedisConnected(): Promise<void> {
    if (this.redis.status === 'ready') return;
    if (!this.redisReadyPromise) {
      this.redisReadyPromise = this.redis.connect().finally(() => {
        this.redisReadyPromise = null;
      });
    }
    await this.redisReadyPromise;
  }

  private async getCached<T>(key: string): Promise<T | null> {
    try {
      await this.ensureRedisConnected();
      const cached = await this.redis.get(key);
      if (!cached) return null;
      return JSON.parse(cached) as T;
    } catch {
      return null;
    }
  }

  private async setCached(key: string, ttlSeconds: number, value: unknown): Promise<void> {
    try {
      await this.ensureRedisConnected();
      await this.redis.setex(key, ttlSeconds, JSON.stringify(value));
    } catch {
      // Cache writes are best-effort.
    }
  }

  private async resolveSnapshot(): Promise<{
    snapshot: NowcastSnapshot;
    source: 'redis' | 'postgres';
  }> {
    try {
      const cached = await this.getCached<NowcastSnapshot>(CACHE_KEY);
      if (cached && typeof cached === 'object' && 'latest' in cached && 'history' in cached) {
        return { snapshot: cached, source: 'redis' };
      }
    } catch {
      // Redis unavailable - serve from Postgres instead.
    }
    const snapshot = await this.loadFromPostgres();
    await this.setCached(CACHE_KEY, 60, snapshot);
    return { snapshot, source: 'postgres' };
  }

  async getSnapshot(): Promise<NowcastSnapshot> {
    return (await this.resolveSnapshot()).snapshot;
  }

  async getDailyBriefPdf(): Promise<Buffer> {
    const { snapshot, source } = await this.resolveSnapshot();
    const warehouse = await this.loadBriefWarehouseStats();
    return buildDailyBriefPdf({
      generatedAtUtc: new Date().toISOString(),
      cacheSource: source,
      snapshot: snapshot as unknown as Record<string, unknown>,
      warehouse,
    });
  }

  private async loadBriefWarehouseStats(): Promise<BriefWarehouseStats | null> {
    try {
      const [aq, monsoon, quar, scored] = await Promise.all([
        this.pool.query(
          `SELECT max(observed_date)::text AS max_date,
                  max(last_ingested_at) AS last_ingested_at,
                  count(*)::int AS n_rows
           FROM gold.fct_daily_air_quality_summary`,
        ),
        this.pool.query(
          `SELECT max(rain_date)::text AS max_date,
                  max(ingested_at) AS last_ingested_at,
                  count(*)::int AS n_rows
           FROM gold.fct_monsoon_daily_rainfall`,
        ),
        this.pool.query(`SELECT count(*)::int AS n FROM quality.quarantine_rows`),
        this.pool.query(`SELECT max(scored_at_utc) AS ts FROM ml.fct_pm25_nowcast`),
      ]);
      return {
        aqMaxObservedDate: aq.rows[0]?.max_date ?? null,
        aqLastIngestedAt: aq.rows[0]?.last_ingested_at
          ? new Date(aq.rows[0].last_ingested_at).toISOString()
          : null,
        aqDailyRows: aq.rows[0]?.n_rows ?? null,
        monsoonMaxRainDate: monsoon.rows[0]?.max_date ?? null,
        monsoonLastIngestedAt: monsoon.rows[0]?.last_ingested_at
          ? new Date(monsoon.rows[0].last_ingested_at).toISOString()
          : null,
        monsoonDailyRows: monsoon.rows[0]?.n_rows ?? null,
        quarantinedRows: quar.rows[0]?.n ?? null,
        pm25LastScoredAt: scored.rows[0]?.ts
          ? new Date(scored.rows[0].ts).toISOString()
          : null,
      };
    } catch {
      // Brief still renders model sections from cache even if one stat table is missing.
      return null;
    }
  }

  async getHistory(hours: number): Promise<Record<string, unknown>[]> {
    const snapshot = await this.getSnapshot();
    const finite = Number.isFinite(hours) ? hours : 48;
    const safe = Math.min(Math.max(Math.trunc(finite), 1), 168);
    return snapshot.history.slice(-safe);
  }

  async getLocations(): Promise<Record<string, unknown>[]> {
    return (await this.getSnapshot()).locations;
  }

  async getFlood(): Promise<Record<string, unknown> | null> {
    return (await this.getSnapshot()).flood ?? null;
  }

  async getNepalAir(): Promise<NepalAirPayload> {
    const cached = await this.getCached<NepalAirPayload>(NEPAL_AIR_CACHE_KEY);
    if (cached && Array.isArray(cached.points) && cached.points.length === NEPAL_DISTRICTS.length) {
      return cached;
    }
    if (!this.airInflight) {
      this.airInflight = this.fetchNepalAir().finally(() => {
        this.airInflight = null;
      });
    }
    return this.airInflight;
  }

  private async fetchNepalAir(): Promise<NepalAirPayload> {
    const url = new URL('https://air-quality-api.open-meteo.com/v1/air-quality');
    url.searchParams.set('latitude', NEPAL_DISTRICTS.map((d) => d.lat).join(','));
    url.searchParams.set('longitude', NEPAL_DISTRICTS.map((d) => d.lon).join(','));
    url.searchParams.set(
      'hourly',
      'pm2_5,pm10,carbon_monoxide,nitrogen_dioxide,sulphur_dioxide,ozone,us_aqi',
    );
    url.searchParams.set('past_hours', '48');
    url.searchParams.set('forecast_hours', '0');
    url.searchParams.set('timezone', 'UTC');

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
    try {
      const res = await fetch(url.toString(), {
        signal: controller.signal,
        headers: { accept: 'application/json' },
      });
      if (!res.ok) throw new Error(`upstream status ${res.status}`);
      const raw: unknown = await res.json();
      const arr = Array.isArray(raw) ? raw : [raw];
      if (arr.length !== NEPAL_DISTRICTS.length) {
        throw new Error(`expected ${NEPAL_DISTRICTS.length} locations, got ${arr.length}`);
      }

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const firstUnits: Record<string, unknown> = (arr[0] as any)?.hourly_units ?? {};
      const units: Record<string, string> = {
        pm2_5: normUnit(firstUnits.pm2_5, 'µg/m³'),
        pm10: normUnit(firstUnits.pm10, 'µg/m³'),
        carbon_monoxide: normUnit(firstUnits.carbon_monoxide, 'µg/m³'),
        nitrogen_dioxide: normUnit(firstUnits.nitrogen_dioxide, 'µg/m³'),
        sulphur_dioxide: normUnit(firstUnits.sulphur_dioxide, 'µg/m³'),
        ozone: normUnit(firstUnits.ozone, 'µg/m³'),
        us_aqi: normUnit(firstUnits.us_aqi, 'USAQI'),
      };

      const points: NepalAirPoint[] = NEPAL_DISTRICTS.map((loc, j) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const h: Record<string, any> = (arr[j] as any)?.hourly ?? {};
        const times: string[] = Array.isArray(h.time) ? h.time : [];
        let idx = -1;
        for (let k = times.length - 1; k >= 0; k--) {
          if (num(h.pm2_5?.[k]) !== null) {
            idx = k;
            break;
          }
        }
        const at = (key: string): number | null => (idx >= 0 ? num(h[key]?.[idx]) : null);
        const pm25 = at('pm2_5');
        const derived = usAqiFromPm25(pm25);
        return {
          id: loc.id,
          name: loc.name,
          hq: loc.hq,
          label: loc.label,
          aliases: loc.aliases,
          province: loc.province,
          lat: loc.lat,
          lon: loc.lon,
          type: 'district_hq',
          observed_at_utc: idx >= 0 ? toIsoUtc(times[idx]) : null,
          pm2_5: pm25,
          pm10: at('pm10'),
          nitrogen_dioxide: at('nitrogen_dioxide'),
          ozone: at('ozone'),
          sulphur_dioxide: at('sulphur_dioxide'),
          carbon_monoxide: at('carbon_monoxide'),
          us_aqi: at('us_aqi'),
          us_aqi_pm25: derived ? derived.aqi : null,
          aqi_category: derived ? derived.category : 'unknown',
          source: 'open-meteo-air-quality',
        };
      });

      const payload: NepalAirPayload = {
        generated_at_utc: new Date().toISOString(),
        source: 'open-meteo-air-quality',
        note:
          'Current air-quality estimates for all 77 Nepal district headquarters from Open-Meteo (gridded, model-assimilated dataset). Values are at district HQ reference coordinates, not physical sensors in every town. US AQI badge is derived from current-hour PM2.5 using 2024 EPA breakpoints (not official EPA NowCast); raw Open-Meteo us_aqi (~24h-smoothed) is shown separately.',
        units,
        points,
      };
      await this.setCached(NEPAL_AIR_CACHE_KEY, NEPAL_AIR_TTL_SECONDS, payload);
      return payload;
    } catch {
      throw new ServiceUnavailableException(
        'Open-Meteo air-quality grid feed is temporarily unavailable or timed out. Please retry shortly.',
      );
    } finally {
      clearTimeout(timeout);
    }
  }

  async getNepalRain(): Promise<NepalRainPayload> {
    const cached = await this.getCached<NepalRainPayload>(NEPAL_RAIN_CACHE_KEY);
    if (cached && Array.isArray(cached.points) && cached.points.length === NEPAL_DISTRICTS.length) {
      return cached;
    }
    if (!this.rainInflight) {
      this.rainInflight = this.fetchNepalRain().finally(() => {
        this.rainInflight = null;
      });
    }
    return this.rainInflight;
  }

  private async fetchNepalRain(): Promise<NepalRainPayload> {
    const url = new URL('https://api.open-meteo.com/v1/forecast');
    url.searchParams.set('latitude', NEPAL_DISTRICTS.map((d) => d.lat).join(','));
    url.searchParams.set('longitude', NEPAL_DISTRICTS.map((d) => d.lon).join(','));
    url.searchParams.set('daily', 'precipitation_sum,rain_sum,precipitation_probability_max');
    url.searchParams.set('timezone', 'Asia/Kathmandu');
    url.searchParams.set('past_days', '7');
    url.searchParams.set('forecast_days', '3');

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
    try {
      const res = await fetch(url.toString(), {
        signal: controller.signal,
        headers: { accept: 'application/json' },
      });
      if (!res.ok) throw new Error(`upstream status ${res.status}`);
      const raw: unknown = await res.json();
      const arr = Array.isArray(raw) ? raw : [raw];
      if (arr.length !== NEPAL_DISTRICTS.length) {
        throw new Error(`expected ${NEPAL_DISTRICTS.length} locations, got ${arr.length}`);
      }

      const dateNpt = todayNptDate();

      const sumWindow = (arrVals: unknown, from: number, toExclusive: number): number | null => {
        if (!Array.isArray(arrVals)) return null;
        let sum = 0;
        let count = 0;
        for (let i = Math.max(0, from); i < Math.min(arrVals.length, toExclusive); i++) {
          const v = num(arrVals[i]);
          if (v !== null) {
            sum += v;
            count += 1;
          }
        }
        return count > 0 ? Math.round(sum * 10) / 10 : null;
      };

      const points: NepalRainPoint[] = NEPAL_DISTRICTS.map((loc, j) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const d: Record<string, any> = (arr[j] as any)?.daily ?? {};
        const times: string[] = Array.isArray(d.time) ? d.time : [];
        let todayIdx = times.indexOf(dateNpt);
        if (todayIdx < 0) todayIdx = times.length >= 10 ? 7 : 0;

        const at = (key: string, i: number): number | null =>
          i >= 0 && i < times.length ? num(d[key]?.[i]) : null;

        return {
          id: loc.id,
          name: loc.name,
          hq: loc.hq,
          label: loc.label,
          aliases: loc.aliases,
          province: loc.province,
          lat: loc.lat,
          lon: loc.lon,
          type: 'district_hq',
          date: times[todayIdx] ?? dateNpt,
          rain_today_mm: at('precipitation_sum', todayIdx),
          rain_prob_today_pct: at('precipitation_probability_max', todayIdx),
          rain_tomorrow_mm: at('precipitation_sum', todayIdx + 1),
          rain_prob_tomorrow_pct: at('precipitation_probability_max', todayIdx + 1),
          rain_past_7d_mm: sumWindow(d.precipitation_sum, todayIdx - 7, todayIdx),
          rain_day_after_tomorrow_mm: at('precipitation_sum', todayIdx + 2),
          rain_prob_day_after_tomorrow_pct: at('precipitation_probability_max', todayIdx + 2),
          source: 'open-meteo-forecast',
        };
      });

      const payload: NepalRainPayload = {
        generated_at_utc: new Date().toISOString(),
        date_npt: points[0]?.date ?? dateNpt,
        source: 'open-meteo-forecast',
        note:
          'Daily precipitation estimates for all 77 Nepal district headquarters from Open-Meteo (gridded model data, not rain gauges). Past 7 days are gridded model/reanalysis-like estimates; today and next 2 days are model forecasts in Nepal time (UTC+05:45). Separate from the 10-site ML heavy-rain trigger model.',
        units: { precipitation: 'mm', probability: '%' },
        points,
      };
      await this.setCached(NEPAL_RAIN_CACHE_KEY, NEPAL_RAIN_TTL_SECONDS, payload);
      return payload;
    } catch {
      throw new ServiceUnavailableException(
        'Open-Meteo precipitation forecast feed is temporarily unavailable or timed out. Please retry shortly.',
      );
    } finally {
      clearTimeout(timeout);
    }
  }

  private async loadFloodFromPostgres(): Promise<Record<string, unknown> | null> {
    try {
      const exists = await this.pool.query(
        `SELECT to_regclass('ml.fct_flood_risk') AS f, to_regclass('ml.flood_model_runs') AS r`,
      );
      if (!exists.rows[0]?.f || !exists.rows[0]?.r) return null;
      const [runRes, sitesRes, timeRes] = await Promise.all([
        this.pool.query('SELECT * FROM ml.flood_model_runs ORDER BY trained_at_utc DESC LIMIT 1'),
        this.pool.query(
          `SELECT DISTINCT ON (site_key)
                  site_key, district, observed_date, target_date, latitude, longitude,
                  elevation_m, rain_today_mm, rain_sum_7d_mm, soil_moisture_surface,
                  prob_heavy_rain, expected_rain_mm, actual_rain_next_mm, risk_band,
                  threshold_mm, cls_model_name, reg_model_name
           FROM ml.fct_flood_risk ORDER BY site_key, target_date DESC`,
        ),
        this.pool.query(
          `SELECT target_date,
                  avg(prob_heavy_rain) AS mean_prob,
                  max(prob_heavy_rain) AS max_prob,
                  count(*) FILTER (WHERE risk_band IN ('high', 'extreme')) AS sites_high_plus,
                  avg(expected_rain_mm) AS mean_expected_mm
           FROM ml.fct_flood_risk
           WHERE target_date >= (SELECT max(target_date) - interval '150 days' FROM ml.fct_flood_risk)
           GROUP BY target_date ORDER BY target_date`,
        ),
      ]);
      if (!runRes.rows[0]) return null;
      return { run: runRes.rows[0], sites: sitesRes.rows, timeline: timeRes.rows };
    } catch {
      // Flood product is optional; never fail the air-quality snapshot because of it.
      return null;
    }
  }

  private async pingRedis(): Promise<boolean> {
    try {
      await this.ensureRedisConnected();
      return (await this.redis.ping()) === 'PONG';
    } catch {
      return false;
    }
  }

  private async pingPostgres(): Promise<boolean> {
    try {
      await this.pool.query('SELECT 1');
      return true;
    } catch {
      return false;
    }
  }

  private async loadFromPostgres(): Promise<NowcastSnapshot> {
    try {
      const [runRes, nowcastRes, locRes, obsRes] = await Promise.all([
        this.pool.query('SELECT * FROM ml.model_runs ORDER BY trained_at_utc DESC LIMIT 1'),
        this.pool.query(
          `SELECT location_key, observed_at_utc, target_at_utc, actual_pm25, actual_us_aqi,
                  predicted_pm25, predicted_us_aqi, predicted_aqi_category,
                  baseline_pm25, model_name, run_id
           FROM ml.fct_pm25_nowcast ORDER BY target_at_utc DESC LIMIT 168`,
        ),
        this.pool.query(
          `SELECT location_key, location_source, latitude, longitude, elevation_m
           FROM gold.dim_location ORDER BY location_key LIMIT 120`,
        ),
        this.pool
          .query(
            `SELECT location_key, observed_at_utc, pm2_5, pm10, carbon_monoxide, nitrogen_dioxide,
                    ozone, sulphur_dioxide, us_aqi, aqi_category, temperature_2m_c,
                    relative_humidity_2m_pct, wind_speed_10m_kmh, rain_mm
             FROM gold.fct_hourly_air_quality
             WHERE location_key = (SELECT location_key FROM ml.fct_pm25_nowcast ORDER BY target_at_utc DESC LIMIT 1)
               AND pm2_5 IS NOT NULL
             ORDER BY observed_at_utc DESC LIMIT 1`,
          )
          .catch(() => ({ rows: [] as Record<string, unknown>[] })),
      ]);
      if (nowcastRes.rows.length === 0) {
        throw new Error('ml.fct_pm25_nowcast is empty; run python -m ml.train');
      }
      const flood = await this.loadFloodFromPostgres();
      return {
        generated_at_utc: new Date().toISOString(),
        model: runRes.rows[0] ?? {},
        latest: nowcastRes.rows[0],
        latest_observation: obsRes.rows[0] ?? {},
        history: nowcastRes.rows.slice(0, 168).reverse(),
        locations: locRes.rows,
        flood,
        coverage: buildCoverage(
          locRes.rows.filter((l) => l.location_source === 'openaq').length,
          flood,
        ),
      };
    } catch (err) {
      throw new ServiceUnavailableException('Nowcast data is temporarily unavailable. Please retry shortly.');
    }
  }
}
