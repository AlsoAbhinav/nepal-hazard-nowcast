-- ============================================================================
-- Phase 2 data-quality gate: 41 checks across bronze / silver / gold / quarantine
-- Prerequisites (in order):
--   1. dbt build                (creates silver views + gold tables)
--   2. python -m data_quality.load_quarantine  (creates quality.quarantine_rows)
-- Usage (pipe from host; the SQL file is not mounted into the container):
--   Get-Content data_quality/data_quality_probe.sql -Raw | `
--     docker compose --env-file infra/.env -f infra\docker-compose.yml exec -T postgres `
--       psql -U hazard -d hazard
-- Status:
--   PASS = check satisfied
--   SKIP = optional source has no data yet (e.g. weather archive / OpenAQ key)
--   FAIL = gate violation; do NOT promote this batch to ML/serving
-- ============================================================================

CREATE OR REPLACE TEMP VIEW v_dq_checks AS
WITH
b AS (
    SELECT
        count(*) AS n_rows,
        count(DISTINCT source) AS n_sources,
        count(*) FILTER (WHERE payload IS NULL) AS n_null_payload,
        count(*) FILTER (WHERE payload_sha256 IS NULL OR btrim(payload_sha256) = '') AS n_bad_sha,
        count(*) - count(DISTINCT (source, endpoint, payload_sha256)) AS n_dup_keys,
        count(*) FILTER (WHERE fetched_at > now() + interval '2 hours') AS n_future_fetch,
        count(*) FILTER (WHERE row_count < 0) AS n_negative_rowcount,
        max(fetched_at) AS latest_fetch
    FROM bronze.raw_ingest
),
s AS (
    SELECT
        count(*) AS n_rows,
        count(*) FILTER (WHERE observed_at_utc IS NULL) AS n_null_ts,
        count(*) FILTER (WHERE pm2_5 < 0) AS n_neg_pm25,
        count(*) FILTER (WHERE pm2_5 > 1000) AS n_high_pm25,
        count(*) FILTER (WHERE pm10 < 0) AS n_neg_pm10,
        count(*) FILTER (WHERE pm10 > 2000) AS n_high_pm10,
        count(*) FILTER (WHERE us_aqi < 0 OR us_aqi > 500) AS n_bad_aqi,
        count(*) FILTER (
            WHERE latitude IS NULL OR longitude IS NULL
               OR latitude NOT BETWEEN 26.0 AND 31.0
               OR longitude NOT BETWEEN 79.5 AND 89.0
        ) AS n_outside_nepal,
        count(*) - count(DISTINCT (latitude, longitude, observed_at_utc)) AS n_dup_natural,
        -- Future timestamps are quarantined (FUTURE_OBSERVED_AT); the gate only
        -- fails if one of them escaped the is_quarantined filter into gold.
        count(*) FILTER (WHERE observed_at_utc > fetched_at + interval '2 hours' AND NOT is_quarantined) AS n_future_ts,
        count(*) FILTER (WHERE is_quarantined) AS n_quarantined,
        min(observed_at_utc) AS earliest_ts,
        max(observed_at_utc) AS latest_ts
    FROM silver.stg_open_meteo_air_quality
),
sf AS (
    SELECT count(*) AS n_unknown_flags
    FROM silver.stg_open_meteo_air_quality, unnest(dq_flags) AS f(code)
    WHERE code NOT IN (
        'NULL_OBSERVED_AT', 'FUTURE_OBSERVED_AT', 'NON_FINITE_MEASURE',
        'NEGATIVE_PM25', 'PM25_OUT_OF_RANGE', 'NEGATIVE_PM10', 'PM10_OUT_OF_RANGE',
        'US_AQI_OUT_OF_RANGE', 'NEGATIVE_RAINFALL', 'RAINFALL_OUT_OF_RANGE',
        'NEGATIVE_MEASUREMENT', 'ELEVATION_OUT_OF_RANGE',
        'MISSING_COORDINATES', 'MISSING_NATIVE_ID', 'MISSING_PARAMETER'
    )
),
tc AS (
    SELECT
        count(*) AS n_rows,
        count(DISTINCT observed_date) AS n_days,
        min(observed_at_utc) AS earliest_ts,
        max(observed_at_utc) AS latest_ts,
        (extract(epoch FROM (max(observed_at_utc) - min(observed_at_utc))) / 3600.0)::numeric AS span_hours,
        count(*) FILTER (WHERE rain_mm >= 1.0 AND pm2_5 IS NOT NULL) AS n_washout_hours
    FROM gold.fct_hourly_air_quality
),
tg AS (
    SELECT max(n) AS max_rows_per_day
    FROM (SELECT count(*) AS n FROM gold.fct_hourly_air_quality GROUP BY location_key, observed_date) x
),
tgap AS (
    SELECT max(epoch_diff / 3600.0) AS max_gap_hours
    FROM (
        SELECT extract(epoch FROM (observed_at_utc - lag(observed_at_utc) OVER (ORDER BY observed_at_utc))) AS epoch_diff
        FROM (SELECT DISTINCT observed_at_utc FROM gold.fct_hourly_air_quality) d
    ) y
),
w AS (
    SELECT
        count(*) AS n_rows,
        count(*) FILTER (WHERE rain_mm < 0 OR precipitation_mm < 0) AS n_neg_rain,
        count(*) FILTER (WHERE temperature_2m_c < -30 OR temperature_2m_c > 60) AS n_bad_temp,
        count(*) FILTER (WHERE observed_at_utc > fetched_at + interval '2 hours') AS n_future_ts
    FROM silver.stg_open_meteo_weather_archive
    WHERE NOT is_quarantined
),
d AS (
    SELECT
        count(*) AS n_rows,
        count(*) - count(DISTINCT location_key) AS n_dup_keys,
        count(*) FILTER (WHERE st_srid(geom) <> 4326) AS n_bad_srid,
        count(*) FILTER (WHERE latitude = 27.7172 AND longitude = 85.3240) AS n_kathmandu
    FROM gold.dim_location
),
g AS (
    SELECT
        count(*) AS n_rows,
        count(*) - count(DISTINCT (location_key, observed_at_utc)) AS n_dup_keys,
        count(*) FILTER (WHERE aqi_category NOT IN (
            'unknown', 'good', 'moderate', 'unhealthy_for_sensitive_groups',
            'unhealthy', 'very_unhealthy', 'hazardous'
        )) AS n_bad_aqi_cat
    FROM gold.fct_hourly_air_quality
),
dd AS (
    SELECT
        count(*) AS n_rows,
        count(*) FILTER (
            WHERE s.pm2_5_mean < h.hmin OR s.pm2_5_mean > h.hmax
               OR s.us_aqi_max IS DISTINCT FROM h.amax
        ) AS n_inconsistent
    FROM gold.fct_daily_air_quality_summary s
    JOIN (
        SELECT location_key, observed_date,
               min(pm2_5) AS hmin, max(pm2_5) AS hmax, max(us_aqi) AS amax
        FROM gold.fct_hourly_air_quality
        GROUP BY location_key, observed_date
    ) h USING (location_key, observed_date)
),
qq AS (
    SELECT
        to_regclass('quality.quarantine_rows') IS NOT NULL AS table_exists,
        (SELECT count(*) FROM quality.quarantine_rows) AS n_rows,
        (SELECT count(*) FROM quality.quarantine_rows WHERE raw_record IS NULL) AS n_null_raw,
        (SELECT count(*) FROM quality.quarantine_rows WHERE reason_code NOT IN (
            'NULL_OBSERVED_AT', 'FUTURE_OBSERVED_AT', 'NON_FINITE_MEASURE',
            'NEGATIVE_PM25', 'PM25_OUT_OF_RANGE', 'NEGATIVE_PM10', 'PM10_OUT_OF_RANGE',
            'US_AQI_OUT_OF_RANGE', 'NEGATIVE_RAINFALL', 'RAINFALL_OUT_OF_RANGE',
            'NEGATIVE_MEASUREMENT', 'ELEVATION_OUT_OF_RANGE',
            'MISSING_COORDINATES', 'MISSING_NATIVE_ID', 'MISSING_PARAMETER'
        )) AS n_unknown_reason,
        (SELECT count(*)
         FROM silver.stg_open_meteo_air_quality q
         JOIN gold.fct_hourly_air_quality f
           ON f.location_key = 'open_meteo:' || q.latitude::text || ':' || q.longitude::text
          AND f.observed_at_utc = q.observed_at_utc
         WHERE q.is_quarantined) AS n_leaked
),
checks AS (
    -- ---------- BRONZE (8) ----------
    SELECT 'BR-01'::text AS check_id, 'bronze'::text AS layer,
           'raw_ingest catalog exists'::text AS check_name,
           CASE WHEN to_regclass('bronze.raw_ingest') IS NOT NULL THEN 'PASS' ELSE 'FAIL' END::text AS status,
           coalesce(to_regclass('bronze.raw_ingest')::text, 'missing')::text AS observed,
           'bronze.raw_ingest'::text AS expected, 'critical'::text AS severity
    UNION ALL SELECT 'BR-02','bronze','raw batches > 0',
           CASE WHEN b.n_rows > 0 THEN 'PASS' ELSE 'FAIL' END, b.n_rows::text, '> 0', 'critical'
    FROM b
    UNION ALL SELECT 'BR-03','bronze','distinct sources >= 1',
           CASE WHEN b.n_sources >= 1 THEN 'PASS' ELSE 'FAIL' END, b.n_sources::text, '>= 1', 'critical'
    FROM b
    UNION ALL SELECT 'BR-04','bronze','no NULL payload',
           CASE WHEN b.n_null_payload = 0 THEN 'PASS' ELSE 'FAIL' END, b.n_null_payload::text, '0', 'critical'
    FROM b
    UNION ALL SELECT 'BR-05','bronze','no empty payload_sha256',
           CASE WHEN b.n_bad_sha = 0 THEN 'PASS' ELSE 'FAIL' END, b.n_bad_sha::text, '0', 'critical'
    FROM b
    UNION ALL SELECT 'BR-06','bronze','no duplicate (source,endpoint,sha)',
           CASE WHEN b.n_dup_keys = 0 THEN 'PASS' ELSE 'FAIL' END, b.n_dup_keys::text, '0', 'critical'
    FROM b
    UNION ALL SELECT 'BR-07','bronze','no future fetched_at',
           CASE WHEN b.n_future_fetch = 0 THEN 'PASS' ELSE 'FAIL' END, b.n_future_fetch::text, '0', 'major'
    FROM b
    UNION ALL SELECT 'BR-08','bronze','no negative row_count',
           CASE WHEN b.n_negative_rowcount = 0 THEN 'PASS' ELSE 'FAIL' END, b.n_negative_rowcount::text, '0', 'minor'
    FROM b

    -- ---------- SILVER / STAGING (10) ----------
    UNION ALL SELECT 'SV-01','silver','open_meteo AQ rows > 0',
           CASE WHEN s.n_rows > 0 THEN 'PASS' ELSE 'FAIL' END, s.n_rows::text, '> 0', 'critical'
    FROM s
    UNION ALL SELECT 'SV-02','silver','AQ natural key unique',
           CASE WHEN s.n_dup_natural = 0 THEN 'PASS' ELSE 'FAIL' END, s.n_dup_natural::text, '0', 'critical'
    FROM s
    UNION ALL SELECT 'SV-03','silver','AQ observed_at_utc not null',
           CASE WHEN s.n_null_ts = 0 THEN 'PASS' ELSE 'FAIL' END, s.n_null_ts::text, '0', 'critical'
    FROM s
    UNION ALL SELECT 'SV-04','silver','PM2.5 non-negative',
           CASE WHEN s.n_neg_pm25 = 0 THEN 'PASS' ELSE 'FAIL' END, s.n_neg_pm25::text, '0', 'major'
    FROM s
    UNION ALL SELECT 'SV-05','silver','PM2.5 <= 1000 ug/m3',
           CASE WHEN s.n_high_pm25 = 0 THEN 'PASS' ELSE 'FAIL' END, s.n_high_pm25::text, '0', 'major'
    FROM s
    UNION ALL SELECT 'SV-06','silver','PM10 non-negative',
           CASE WHEN s.n_neg_pm10 = 0 THEN 'PASS' ELSE 'FAIL' END, s.n_neg_pm10::text, '0', 'major'
    FROM s
    UNION ALL SELECT 'SV-07','silver','PM10 <= 2000 ug/m3',
           CASE WHEN s.n_high_pm10 = 0 THEN 'PASS' ELSE 'FAIL' END, s.n_high_pm10::text, '0', 'major'
    FROM s
    UNION ALL SELECT 'SV-08','silver','US AQI within [0,500]',
           CASE WHEN s.n_bad_aqi = 0 THEN 'PASS' ELSE 'FAIL' END, s.n_bad_aqi::text, '0', 'major'
    FROM s
    UNION ALL SELECT 'SV-09','silver','coordinates inside Nepal bbox',
           CASE WHEN s.n_outside_nepal = 0 THEN 'PASS' ELSE 'FAIL' END, s.n_outside_nepal::text, '0', 'major'
    FROM s
    UNION ALL SELECT 'SV-10','silver','dq_flags are known reason codes',
           CASE WHEN sf.n_unknown_flags = 0 THEN 'PASS' ELSE 'FAIL' END, sf.n_unknown_flags::text, '0', 'major'
    FROM sf

    -- ---------- TEMPORAL & COMPLETENESS (7) ----------
    UNION ALL SELECT 'TC-01','temporal','no future observations',
           CASE WHEN s.n_future_ts = 0 THEN 'PASS' ELSE 'FAIL' END, s.n_future_ts::text, '0', 'critical'
    FROM s
    UNION ALL SELECT 'TC-02','temporal','latest observation within 48h',
           CASE WHEN tc.n_rows = 0 THEN 'FAIL'
                WHEN now() - tc.latest_ts <= interval '48 hours' THEN 'PASS' ELSE 'FAIL' END,
           coalesce(round(extract(epoch FROM (now() - tc.latest_ts)) / 3600.0, 1)::text, 'no data'),
           '<= 48 hours', 'critical'
    FROM tc
    UNION ALL SELECT 'TC-03','completeness','hourly coverage >= 90% of window',
           CASE WHEN tc.n_rows = 0 THEN 'FAIL'
                WHEN tc.n_rows::numeric / nullif(tc.span_hours + 1, 0) >= 0.90 THEN 'PASS' ELSE 'FAIL' END,
           CASE WHEN tc.span_hours IS NULL THEN 'no data'
                ELSE round(100 * tc.n_rows::numeric / nullif(tc.span_hours + 1, 0), 1)::text || '%' END,
           '>= 90%', 'major'
    FROM tc
    UNION ALL SELECT 'TC-04','completeness','max gap between hours <= 3h',
           CASE WHEN tgap.max_gap_hours IS NULL THEN 'FAIL'
                WHEN tgap.max_gap_hours <= 3 THEN 'PASS' ELSE 'FAIL' END,
           coalesce(round(tgap.max_gap_hours, 1)::text || 'h', 'no data'), '<= 3h', 'major'
    FROM tgap
    UNION ALL SELECT 'TC-05','completeness','at least 24 hourly rows',
           CASE WHEN tc.n_rows >= 24 THEN 'PASS' ELSE 'FAIL' END, tc.n_rows::text, '>= 24', 'major'
    FROM tc
    UNION ALL SELECT 'TC-06','completeness','distinct observed dates >= 1',
           CASE WHEN tc.n_days >= 1 THEN 'PASS' ELSE 'FAIL' END, tc.n_days::text, '>= 1', 'critical'
    FROM tc
    UNION ALL SELECT 'TC-07','completeness','<= 24 rows per location-day',
           CASE WHEN tg.max_rows_per_day IS NULL THEN 'FAIL'
                WHEN tg.max_rows_per_day <= 24 THEN 'PASS' ELSE 'FAIL' END,
           coalesce(tg.max_rows_per_day::text, 'no data'), '<= 24', 'major'
    FROM tg

    -- ---------- WEATHER / RAINFALL BRIDGE (4; SKIP until archive pulled) ----------
    UNION ALL SELECT 'WX-01','weather','weather archive rows > 0',
           CASE WHEN w.n_rows = 0 THEN 'SKIP' WHEN w.n_rows > 0 THEN 'PASS' ELSE 'FAIL' END,
           w.n_rows::text, '> 0 (or SKIP if not pulled)', 'major'
    FROM w
    UNION ALL SELECT 'WX-02','weather','rainfall >= 0 mm',
           CASE WHEN w.n_rows = 0 THEN 'SKIP' WHEN w.n_neg_rain = 0 THEN 'PASS' ELSE 'FAIL' END,
           w.n_neg_rain::text, '0', 'major'
    FROM w
    UNION ALL SELECT 'WX-03','weather','temperature within [-30,60] C',
           CASE WHEN w.n_rows = 0 THEN 'SKIP' WHEN w.n_bad_temp = 0 THEN 'PASS' ELSE 'FAIL' END,
           w.n_bad_temp::text, '0', 'minor'
    FROM w
    UNION ALL SELECT 'WX-04','weather','no future weather observations',
           CASE WHEN w.n_rows = 0 THEN 'SKIP' WHEN w.n_future_ts = 0 THEN 'PASS' ELSE 'FAIL' END,
           w.n_future_ts::text, '0', 'major'
    FROM w

    -- ---------- GOLD MARTS (8) ----------
    UNION ALL SELECT 'GD-01','gold','dim_location rows > 0',
           CASE WHEN d.n_rows > 0 THEN 'PASS' ELSE 'FAIL' END, d.n_rows::text, '> 0', 'critical'
    FROM d
    UNION ALL SELECT 'GD-02','gold','dim_location key unique',
           CASE WHEN d.n_dup_keys = 0 THEN 'PASS' ELSE 'FAIL' END, d.n_dup_keys::text, '0', 'critical'
    FROM d
    UNION ALL SELECT 'GD-03','gold','dim_location geom SRID = 4326',
           CASE WHEN d.n_bad_srid = 0 THEN 'PASS' ELSE 'FAIL' END, d.n_bad_srid::text, '0', 'major'
    FROM d
    UNION ALL SELECT 'GD-04','gold','Kathmandu grid point present',
           CASE WHEN d.n_kathmandu > 0 THEN 'PASS' ELSE 'FAIL' END, d.n_kathmandu::text, '> 0', 'critical'
    FROM d
    UNION ALL SELECT 'GD-05','gold','hourly fact rows > 0',
           CASE WHEN g.n_rows > 0 THEN 'PASS' ELSE 'FAIL' END, g.n_rows::text, '> 0', 'critical'
    FROM g
    UNION ALL SELECT 'GD-06','gold','hourly fact grain unique',
           CASE WHEN g.n_dup_keys = 0 THEN 'PASS' ELSE 'FAIL' END, g.n_dup_keys::text, '0', 'critical'
    FROM g
    UNION ALL SELECT 'GD-07','gold','aqi_category in accepted bands',
           CASE WHEN g.n_bad_aqi_cat = 0 THEN 'PASS' ELSE 'FAIL' END, g.n_bad_aqi_cat::text, '0', 'major'
    FROM g
    UNION ALL SELECT 'GD-08','gold','daily rollup exists and matches hourly',
           CASE WHEN dd.n_rows > 0 AND dd.n_inconsistent = 0 THEN 'PASS' ELSE 'FAIL' END,
           dd.n_rows::text || ' rows / ' || dd.n_inconsistent::text || ' mismatches',
           '> 0 rows / 0 mismatches', 'major'
    FROM dd

    -- ---------- QUARANTINE / QUALITY (4) ----------
    UNION ALL SELECT 'QQ-01','quality','quarantine table exists',
           CASE WHEN qq.table_exists THEN 'PASS' ELSE 'FAIL' END,
           CASE WHEN qq.table_exists THEN 'quality.quarantine_rows' ELSE 'missing' END,
           'quality.quarantine_rows', 'critical'
    FROM qq
    UNION ALL SELECT 'QQ-02','quality','no quarantined row leaked into gold',
           CASE WHEN qq.n_leaked = 0 THEN 'PASS' ELSE 'FAIL' END, qq.n_leaked::text, '0', 'critical'
    FROM qq
    UNION ALL SELECT 'QQ-03','quality','quarantine rows keep raw_record',
           CASE WHEN qq.n_null_raw = 0 THEN 'PASS' ELSE 'FAIL' END, qq.n_null_raw::text, '0', 'major'
    FROM qq
    UNION ALL SELECT 'QQ-04','quality','quarantine reason_code is known',
           CASE WHEN qq.n_unknown_reason = 0 THEN 'PASS' ELSE 'FAIL' END, qq.n_unknown_reason::text, '0', 'major'
    FROM qq
)
SELECT * FROM checks;

-- Full report
SELECT check_id, layer, check_name, status, observed, expected, severity
FROM v_dq_checks
ORDER BY check_id;

-- Gate verdict (FAIL must be 0 before ML/serving consumes gold)
SELECT count(*) FILTER (WHERE status = 'PASS')::text || ' PASS / '
    || count(*) FILTER (WHERE status = 'SKIP')::text || ' SKIP / '
    || count(*) FILTER (WHERE status = 'FAIL')::text || ' FAIL' AS data_quality_gate
FROM v_dq_checks;
