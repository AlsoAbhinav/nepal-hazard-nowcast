-- Silver: typed hourly air-quality rows from Open-Meteo's parallel JSON arrays.
-- Grain: (latitude, longitude, observed_at_utc).
-- Two layers of dedupe: bronze uses payload_sha256; silver uses the natural key
-- (place + instant) so overlapping backfill windows never create duplicate rows.
-- dq_flags drives the quarantine loader in data_quality/load_quarantine.py.

with source as (
    select id as ingest_id, payload_sha256, fetched_at, request_params, payload
    from {{ source('bronze', 'raw_ingest') }}
    where source = 'open_meteo_air_quality'
      and endpoint = '/v1/air-quality'
),

expanded as (
    select
        s.ingest_id,
        s.payload_sha256,
        s.fetched_at,
        (s.request_params ->> 'lat')::double precision as latitude,
        (s.request_params ->> 'lon')::double precision as longitude,
        -- Open-Meteo returns "YYYY-MM-DDTHH:MM" with timezone=UTC.
        ((t.time_value #>> '{}') || ':00Z')::timestamptz as observed_at_utc,
        -- jsonb #> path is 0-based; WITH ORDINALITY is 1-based, hence (ord - 1).
        nullif(s.payload #>> array['hourly', 'pm2_5', (t.ord - 1)::text], '')::double precision as pm2_5,
        nullif(s.payload #>> array['hourly', 'pm10', (t.ord - 1)::text], '')::double precision as pm10,
        nullif(s.payload #>> array['hourly', 'carbon_monoxide', (t.ord - 1)::text], '')::double precision as carbon_monoxide,
        nullif(s.payload #>> array['hourly', 'nitrogen_dioxide', (t.ord - 1)::text], '')::double precision as nitrogen_dioxide,
        nullif(s.payload #>> array['hourly', 'ozone', (t.ord - 1)::text], '')::double precision as ozone,
        nullif(s.payload #>> array['hourly', 'sulphur_dioxide', (t.ord - 1)::text], '')::double precision as sulphur_dioxide,
        nullif(s.payload #>> array['hourly', 'us_aqi', (t.ord - 1)::text], '')::double precision as us_aqi
    from source s
    cross join lateral jsonb_array_elements(s.payload -> 'hourly' -> 'time')
        with ordinality as t(time_value, ord)
),

deduped as (
    select *,
        row_number() over (
            partition by latitude, longitude, observed_at_utc
            order by fetched_at desc, ingest_id desc
        ) as rn
    from expanded
),

flagged as (
    select
        *,
        array_remove(array[
            case when observed_at_utc is null then 'NULL_OBSERVED_AT' end,
            -- Compare against fetched_at, not now(): a view must give the same
            -- answer tomorrow for the same bronze payload (deterministic pipeline).
            case when observed_at_utc > fetched_at + interval '2 hours' then 'FUTURE_OBSERVED_AT' end,
            case when pm2_5::text in ('Infinity', '-Infinity', 'NaN') then 'NON_FINITE_MEASURE'
                 when pm2_5 < 0 then 'NEGATIVE_PM25'
                 when pm2_5 > 1000 then 'PM25_OUT_OF_RANGE' end,
            case when pm10::text in ('Infinity', '-Infinity', 'NaN') then 'NON_FINITE_MEASURE'
                 when pm10 < 0 then 'NEGATIVE_PM10'
                 when pm10 > 2000 then 'PM10_OUT_OF_RANGE' end,
            case when us_aqi::text in ('Infinity', '-Infinity', 'NaN') then 'NON_FINITE_MEASURE'
                 when us_aqi < 0 or us_aqi > 500 then 'US_AQI_OUT_OF_RANGE' end
        ], null)::text[] as dq_flags
    from deduped
    where rn = 1
)

select
    ingest_id,
    payload_sha256,
    fetched_at,
    latitude,
    longitude,
    observed_at_utc,
    pm2_5,
    pm10,
    carbon_monoxide,
    nitrogen_dioxide,
    ozone,
    sulphur_dioxide,
    us_aqi,
    dq_flags,
    cardinality(dq_flags) > 0 as is_quarantined
from flagged
