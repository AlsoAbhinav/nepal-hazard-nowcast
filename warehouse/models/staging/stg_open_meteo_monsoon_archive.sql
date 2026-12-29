-- Silver: typed hourly rainfall / soil moisture for Nepal monsoon sites.
-- Grain: (site_key, observed_at_utc). Multi-point Open-Meteo payload is a JSON
-- array ordered identically to request_params->sites; we map site_key by array
-- ordinal and verify the snapped grid coordinate is close to the requested one.
-- Materialized as a silver TABLE (not a view): exploding 50k hourly rows from
-- multi-MB JSONB via #>> is expensive, and materialized CTEs compute each field
-- once per row instead of re-evaluating JSONB lookups per reference.

{{ config(materialized='table', schema='silver') }}

with source as materialized (
    select id as ingest_id, payload_sha256, fetched_at, request_params, payload
    from {{ source('bronze', 'raw_ingest') }}
    where source = 'open_meteo_monsoon_archive'
      and endpoint = '/v1/archive'
),

elements as materialized (
    select
        s.ingest_id,
        s.payload_sha256,
        s.fetched_at,
        coalesce(
            s.request_params #>> array['sites', (p.ord - 1)::text, 'site_key'],
            'unknown_site_' || p.ord::text
        ) as site_key,
        coalesce(
            s.request_params #>> array['sites', (p.ord - 1)::text, 'district'],
            'unknown'
        ) as district,
        (s.request_params #>> array['sites', (p.ord - 1)::text, 'lat'])::double precision as req_lat,
        (s.request_params #>> array['sites', (p.ord - 1)::text, 'lon'])::double precision as req_lon,
        (p.item ->> 'latitude')::double precision as latitude,
        (p.item ->> 'longitude')::double precision as longitude,
        (p.item ->> 'elevation')::double precision as elevation_m,
        p.item -> 'hourly' as hourly
    from source s
    cross join lateral jsonb_array_elements(s.payload) with ordinality as p(item, ord)
),

expanded as materialized (
    select
        e.ingest_id,
        e.payload_sha256,
        e.fetched_at,
        e.site_key,
        e.district,
        e.latitude,
        e.longitude,
        e.req_lat,
        e.req_lon,
        e.elevation_m,
        ((t.time_value #>> '{}') || ':00Z')::timestamptz as observed_at_utc,
        nullif(e.hourly #>> array['precipitation', (t.ord - 1)::text], '')::double precision as precipitation_mm,
        nullif(e.hourly #>> array['rain', (t.ord - 1)::text], '')::double precision as rain_mm,
        nullif(e.hourly #>> array['temperature_2m', (t.ord - 1)::text], '')::double precision as temperature_2m_c,
        nullif(e.hourly #>> array['soil_moisture_0_to_7cm', (t.ord - 1)::text], '')::double precision as soil_moisture_surface,
        nullif(e.hourly #>> array['soil_moisture_7_to_28cm', (t.ord - 1)::text], '')::double precision as soil_moisture_subsurface
    from elements e
    cross join lateral jsonb_array_elements(e.hourly -> 'time') with ordinality as t(time_value, ord)
),

deduped as materialized (
    select *,
        row_number() over (
            partition by site_key, observed_at_utc
            order by fetched_at desc, ingest_id desc
        ) as rn
    from expanded
),

flagged as materialized (
    select
        *,
        array_remove(array[
            case when observed_at_utc is null then 'NULL_OBSERVED_AT' end,
            case when observed_at_utc > fetched_at + interval '2 hours' then 'FUTURE_OBSERVED_AT' end,
            case when rain_mm::text in ('Infinity', '-Infinity', 'NaN')
                   or precipitation_mm::text in ('Infinity', '-Infinity', 'NaN') then 'NON_FINITE_MEASURE'
                 when rain_mm < 0 or precipitation_mm < 0 then 'NEGATIVE_RAINFALL'
                 when rain_mm > 1000 or precipitation_mm > 1000 then 'RAINFALL_OUT_OF_RANGE' end,
            case when soil_moisture_surface < 0 or soil_moisture_surface > 1
                   or soil_moisture_subsurface < 0 or soil_moisture_subsurface > 1
                 then 'SOIL_MOISTURE_OUT_OF_RANGE' end,
            case when latitude is null or longitude is null then 'MISSING_COORDINATES'
                 when abs(latitude - req_lat) > 0.5 or abs(longitude - req_lon) > 0.5
                 then 'GRID_SNAP_TOO_FAR' end
        ], null)::text[] as dq_flags
    from deduped
    where rn = 1
)

select
    ingest_id,
    payload_sha256,
    fetched_at,
    site_key,
    district,
    latitude,
    longitude,
    elevation_m,
    observed_at_utc,
    precipitation_mm,
    rain_mm,
    temperature_2m_c,
    soil_moisture_surface,
    soil_moisture_subsurface,
    dq_flags,
    cardinality(dq_flags) > 0 as is_quarantined
from flagged
