-- Silver: static elevation lookup (meters) for lat/lon points.
-- Used by the flood/landslide exposure layer and by the air-quality point metadata.
-- request_params holds scalar lat/lon; payload.elevation holds a parallel array.

with source as (
    select id as ingest_id, payload_sha256, fetched_at, request_params, payload
    from {{ source('bronze', 'raw_ingest') }}
    where source = 'open_meteo_elevation'
      and endpoint = '/v1/elevation'
),

expanded as (
    select
        s.ingest_id,
        s.payload_sha256,
        s.fetched_at,
        (s.request_params ->> 'lat')::double precision as latitude,
        (s.request_params ->> 'lon')::double precision as longitude,
        (elev.value #>> '{}')::double precision as elevation_m
    from source s
    cross join lateral jsonb_array_elements(s.payload -> 'elevation')
        with ordinality as elev(value, ord)
),

deduped as (
    select *,
        row_number() over (
            partition by latitude, longitude
            order by fetched_at desc, ingest_id desc
        ) as rn
    from expanded
),

flagged as (
    select *,
        array_remove(array[
            case when latitude is null or longitude is null then 'MISSING_COORDINATES' end,
            case when elevation_m::text in ('Infinity', '-Infinity', 'NaN') then 'NON_FINITE_MEASURE'
                 when elevation_m < -500 or elevation_m > 9000 then 'ELEVATION_OUT_OF_RANGE' end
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
    elevation_m,
    dq_flags,
    cardinality(dq_flags) > 0 as is_quarantined
from flagged
