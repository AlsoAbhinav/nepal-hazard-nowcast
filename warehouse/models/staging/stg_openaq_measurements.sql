-- Silver: raw sensor measurements from OpenAQ v3 /sensors/{id}/measurements.
-- Grain: (native_sensor_id, parameter_name, observed_at_utc).

with source as (
    select id as ingest_id, payload_sha256, fetched_at, request_params, payload
    from {{ source('bronze', 'raw_ingest') }}
    where source = 'openaq_measurements'
),

expanded as (
    select
        s.ingest_id,
        s.payload_sha256,
        s.fetched_at,
        (s.request_params ->> 'sensor_id')::bigint as request_sensor_id,
        coalesce(r ->> 'sensors_id', r ->> 'sensor_id')::bigint as native_sensor_id,
        coalesce(r ->> 'locations_id', r ->> 'location_id')::bigint as native_location_id,
        r -> 'parameter' ->> 'name' as parameter_name,
        r -> 'parameter' ->> 'units' as parameter_units,
        nullif(r ->> 'value', '')::double precision as value,
        (rtrim(r -> 'datetime' ->> 'utc', 'Z') || 'Z')::timestamptz as observed_at_utc,
        r -> 'coordinates' ->> 'latitude' as latitude_raw,
        r -> 'coordinates' ->> 'longitude' as longitude_raw
    from source s
    cross join lateral jsonb_array_elements(s.payload -> 'results') as r
),

deduped as (
    select *,
        row_number() over (
            partition by coalesce(native_sensor_id, request_sensor_id),
                         parameter_name, observed_at_utc
            order by fetched_at desc, ingest_id desc
        ) as rn
    from expanded
),

flagged as (
    select *,
        array_remove(array[
            case when observed_at_utc is null then 'NULL_OBSERVED_AT' end,
            case when observed_at_utc > fetched_at + interval '2 hours' then 'FUTURE_OBSERVED_AT' end,
            case when value::text in ('Infinity', '-Infinity', 'NaN') then 'NON_FINITE_MEASURE'
                 when value < 0 then 'NEGATIVE_MEASUREMENT' end
        ], null)::text[] as dq_flags
    from deduped
    where rn = 1
)

select
    ingest_id,
    payload_sha256,
    fetched_at,
    coalesce(native_sensor_id, request_sensor_id) as native_sensor_id,
    native_location_id,
    parameter_name,
    parameter_units,
    value,
    observed_at_utc,
    nullif(latitude_raw, '')::double precision as latitude,
    nullif(longitude_raw, '')::double precision as longitude,
    dq_flags,
    cardinality(dq_flags) > 0 as is_quarantined
from flagged
