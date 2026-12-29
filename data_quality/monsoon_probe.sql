-- ============================================================================
-- Phase 5 domain quality gate: monsoon rainfall / soil-moisture pipeline.
-- Separate from data_quality_probe.sql (41 checks for the air-quality product)
-- so each product has its own explicit contract. ML training refuses to run if
-- either probe reports FAIL > 0.
-- Prerequisites: dbt build (monsoon models built).
-- Usage (PowerShell):
--   Get-Content data_quality/monsoon_probe.sql -Raw | `
--     docker compose --env-file infra/.env -f infra/docker-compose.yml exec -T postgres `
--       psql -U hazard -d hazard
-- ============================================================================

CREATE OR REPLACE TEMP VIEW v_monsoon_dq_checks AS
WITH s AS (
    SELECT
        count(*) AS n_rows,
        count(DISTINCT site_key) AS n_sites,
        count(*) FILTER (WHERE is_quarantined) AS n_quarantined,
        max(observed_at_utc) AS max_obs,
        max(fetched_at) AS max_fetch
    FROM silver.stg_open_meteo_monsoon_archive
),
f AS (
    SELECT
        count(*) AS n_rows,
        count(DISTINCT site_key) AS n_sites,
        count(*) FILTER (WHERE rain_sum_mm < 0) AS n_neg_rain,
        count(*) FILTER (WHERE rain_date > (SELECT max(fetched_at)::date FROM bronze.raw_ingest WHERE source = 'open_meteo_monsoon_archive')) AS n_future_days,
        count(*) FILTER (WHERE hour_count <> 24) AS n_partial_days,
        count(*) FILTER (WHERE soil_moisture_surface_mean IS NULL OR soil_moisture_subsurface_mean IS NULL) AS n_null_sm
    FROM gold.fct_monsoon_daily_rainfall
),
d AS (
    SELECT count(*) AS n_dup_keys
    FROM (
        SELECT site_key, rain_date
        FROM gold.fct_monsoon_daily_rainfall
        GROUP BY 1, 2
        HAVING count(*) > 1
    ) x
)
SELECT 'MN-01'::text AS check_id, 'silver'::text AS layer, 'monsoon silver rows > 0'::text AS description,
       CASE WHEN s.n_rows > 0 THEN 'PASS' ELSE 'FAIL' END AS status,
       s.n_rows::text AS actual, '> 0'::text AS expected, 'critical'::text AS severity
FROM s
UNION ALL SELECT 'MN-02','silver','all 10 monsoon sites present',
       CASE WHEN s.n_sites = 10 THEN 'PASS' WHEN s.n_sites = 0 THEN 'FAIL' ELSE 'FAIL' END,
       s.n_sites::text, '10', 'critical'
FROM s
UNION ALL SELECT 'MN-03','silver','no future hourly obs beyond fetch + 2h',
       CASE WHEN s.max_obs IS NOT NULL AND s.max_obs <= s.max_fetch + interval '2 hours' THEN 'PASS' ELSE 'FAIL' END,
       coalesce(s.max_obs::text, 'null'), '<= max(fetched_at) + 2h', 'critical'
FROM s
UNION ALL SELECT 'MN-04','gold','daily fact grain (site_key, rain_date) unique',
       CASE WHEN f.n_rows > 0 AND d.n_dup_keys = 0 THEN 'PASS' ELSE 'FAIL' END,
       d.n_dup_keys::text, '0 duplicates', 'critical'
FROM f, d
UNION ALL SELECT 'MN-05','gold','non-negative daily rainfall and complete 24h days',
       CASE WHEN f.n_rows > 0 AND f.n_neg_rain = 0 AND f.n_partial_days = 0 THEN 'PASS' ELSE 'FAIL' END,
       f.n_neg_rain::text || ' neg / ' || f.n_partial_days::text || ' partial', '0 / 0', 'major'
FROM f
UNION ALL SELECT 'MN-06','gold','daily fact has soil moisture + no future dates',
       CASE WHEN f.n_rows > 0 AND f.n_null_sm = 0 AND f.n_future_days = 0 THEN 'PASS' ELSE 'FAIL' END,
       f.n_null_sm::text || ' null_sm / ' || f.n_future_days::text || ' future_days', '0 / 0', 'major'
FROM f;

SELECT check_id, layer, description, status, actual, expected
FROM v_monsoon_dq_checks
ORDER BY check_id;

SELECT
    count(*) FILTER (WHERE status = 'PASS') AS pass,
    count(*) FILTER (WHERE status = 'SKIP') AS skip,
    count(*) FILTER (WHERE status = 'FAIL') AS fail,
    count(*) FILTER (WHERE status = 'PASS') || ' PASS / '
        || count(*) FILTER (WHERE status = 'SKIP') || ' SKIP / '
        || count(*) FILTER (WHERE status = 'FAIL') || ' FAIL' AS verdict
FROM v_monsoon_dq_checks;
