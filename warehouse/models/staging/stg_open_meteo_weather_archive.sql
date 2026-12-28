-- Silver: typed hourly weather/archive rows from Open-Meteo.
-- Grain: (latitude, longitude, observed_at_utc). Rainfall is the bridge between
-- the flood/landslide model and the air-quality model (rain washout of PM2.5).

with source as (
    select id as ingest_id, payload_sha256, fetched_at, request_params, payload
    from {{ source('bronze', 'raw_ingest') }}
    where source = 'open_meteo_weather_archive'
      and endpoint = '/v1/archive'
),

expanded as (
    select
        s.ingest_id,
        s.payload_sha256,
        s.fetched_at,
        (s.request_params ->> 'lat')::double precision as latitude,
        (s.request_params ->> 'lon')::double precision as longitude,
        ((t.time_value #>> '{}') || ':00Z')::timestamptz as observed_at_utc,
        nullif(s.payload #>> array['hourly', 'precipitation', (t.ord - 1)::text], '')::double precision as precipitation_mm,
        nullif(s.payload #>> array['hourly', 'rain', (t.ord - 1)::text], '')::double precision as rain_mm,
        nullif(s.payload #>> array['hourly', 'temperature_2m', (t.ord - 1)::text], '')::double precision as temperature_2m_c,
        nullif(s.payload #>> array['hourly', 'relative_humidity_2m', (t.ord - 1)::text], '')::double precision as relative_humidity_2m_pct,
        nullif(s.payload #>> array['hourly', 'wind_speed_10m', (t.ord - 1)::text], '')::double precision as wind_speed_10m_kmh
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
            case when observed_at_utc > fetched_at + interval '2 hours' then 'FUTURE_OBSERVED_AT' end,
            case when rain_mm::text in ('Infinity', '-Infinity', 'NaN') then 'NON_FINITE_MEASURE'
                 when rain_mm < 0 then 'NEGATIVE_RAINFALL'
                 when rain_mm > 1000 then 'RAINFALL_OUT_OF_RANGE' end,
            case when precipitation_mm::text in ('Infinity', '-Infinity', 'NaN') then 'NON_FINITE_MEASURE'
                 when precipitation_mm < 0 then 'NEGATIVE_RAINFALL'
                 when precipitation_mm > 1000 then 'RAINFALL_OUT_OF_RANGE' end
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
    precipitation_mm,
    rain_mm,
    temperature_2m_c,
    relative_humidity_2m_pct,
    wind_speed_10m_kmh,
    dq_flags,
    cardinality(dq_flags) > 0 as is_quarantined
from flagged
