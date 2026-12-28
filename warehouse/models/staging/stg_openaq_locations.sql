-- Silver: OpenAQ v3 monitoring locations in Nepal (iso=NP).
-- Grain: (source_system, native_location_id). No rows if no OpenAQ key is configured
-- yet — dbt still builds an empty typed view, so the warehouse stays runnable $0.

with source as (
    select id as ingest_id, payload_sha256, fetched_at, payload
    from {{ source('bronze', 'raw_ingest') }}
    where source = 'openaq_locations'
      and endpoint = '/v3/locations'
),

expanded as (
    select
        s.ingest_id,
        s.payload_sha256,
        s.fetched_at,
        (r ->> 'id')::bigint as native_location_id,
        r ->> 'name' as location_name,
        r ->> 'locality' as locality,
        r -> 'country' ->> 'code' as country_code,
        r -> 'coordinates' ->> 'latitude' as latitude_raw,
        r -> 'coordinates' ->> 'longitude' as longitude_raw,
        r ->> 'timezone' as timezone,
        coalesce(r ->> 'isMobile', 'false')::boolean as is_mobile
    from source s
    cross join lateral jsonb_array_elements(s.payload -> 'results') as r
),

deduped as (
    select *,
        row_number() over (
            partition by native_location_id
            order by fetched_at desc, ingest_id desc
        ) as rn
    from expanded
),

flagged as (
    select *,
        array_remove(array[
            case when native_location_id is null then 'MISSING_NATIVE_ID' end,
            case when latitude_raw is null or longitude_raw is null then 'MISSING_COORDINATES' end
        ], null)::text[] as dq_flags
    from deduped
    where rn = 1
)

select
    ingest_id,
    payload_sha256,
    fetched_at,
    native_location_id,
    location_name,
    locality,
    country_code,
    nullif(latitude_raw, '')::double precision as latitude,
    nullif(longitude_raw, '')::double precision as longitude,
    timezone,
    is_mobile,
    dq_flags,
    cardinality(dq_flags) > 0 as is_quarantined
from flagged
