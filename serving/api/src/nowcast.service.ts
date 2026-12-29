import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import Redis from 'ioredis';
import { Pool } from 'pg';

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

  async getSnapshot(): Promise<NowcastSnapshot> {
    try {
      const cached = await this.redis.get(CACHE_KEY);
      if (cached) return JSON.parse(cached) as NowcastSnapshot;
    } catch {
      // Redis unavailable — serve from Postgres instead.
    }
    const snapshot = await this.loadFromPostgres();
    try {
      await this.redis.setex(CACHE_KEY, 60, JSON.stringify(snapshot));
    } catch {
      // Cache write is best-effort.
    }
    return snapshot;
  }

  async getHistory(hours: number): Promise<Record<string, unknown>[]> {
    const snapshot = await this.getSnapshot();
    const safe = Math.min(Math.max(Math.trunc(hours), 1), 168);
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
