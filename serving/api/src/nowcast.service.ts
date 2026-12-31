import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import Redis from 'ioredis';
import { Pool } from 'pg';
import { BriefWarehouseStats, buildDailyBriefPdf } from './brief';

const CACHE_KEY = 'hazard:nowcast:snapshot';

export interface NowcastSnapshot {
  generated_at_utc: string;
  model: Record<string, unknown>;
  latest: Record<string, unknown>;
  history: Record<string, unknown>[];
  locations: Record<string, unknown>[];
  flood?: Record<string, unknown> | null;
}

@Injectable()
export class NowcastService {
  private readonly redis: Redis;
  private readonly pool: Pool;
  private redisReadyPromise: Promise<unknown> | null = null;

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

  private async resolveSnapshot(): Promise<{
    snapshot: NowcastSnapshot;
    source: 'redis' | 'postgres';
  }> {
    try {
      await this.ensureRedisConnected();
      const cached = await this.redis.get(CACHE_KEY);
      if (cached) {
        const parsed: unknown = JSON.parse(cached);
        if (parsed && typeof parsed === 'object' && 'latest' in parsed && 'history' in parsed) {
          return { snapshot: parsed as NowcastSnapshot, source: 'redis' };
        }
      }
    } catch {
      // Redis unavailable - serve from Postgres instead.
    }
    const snapshot = await this.loadFromPostgres();
    try {
      await this.redis.setex(CACHE_KEY, 60, JSON.stringify(snapshot));
    } catch {
      // Cache write is best-effort.
    }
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
      const [runRes, nowcastRes, locRes] = await Promise.all([
        this.pool.query('SELECT * FROM ml.model_runs ORDER BY trained_at_utc DESC LIMIT 1'),
        this.pool.query(
          `SELECT location_key, observed_at_utc, target_at_utc, actual_pm25,
                  predicted_pm25, predicted_us_aqi, predicted_aqi_category,
                  baseline_pm25, model_name, run_id
           FROM ml.fct_pm25_nowcast ORDER BY target_at_utc DESC LIMIT 168`,
        ),
        this.pool.query(
          `SELECT location_key, location_source, latitude, longitude, elevation_m
           FROM gold.dim_location ORDER BY location_key LIMIT 120`,
        ),
      ]);
      if (nowcastRes.rows.length === 0) {
        throw new Error('ml.fct_pm25_nowcast is empty; run python -m ml.train');
      }
      const flood = await this.loadFloodFromPostgres();
      return {
        generated_at_utc: new Date().toISOString(),
        model: runRes.rows[0] ?? {},
        latest: nowcastRes.rows[0],
        history: [...nowcastRes.rows.slice(0, 48)].reverse(),
        locations: locRes.rows,
        flood,
      };
    } catch (err) {
      throw new ServiceUnavailableException(
        `Postgres nowcast unavailable: ${(err as Error).message}`,
      );
    }
  }
}
