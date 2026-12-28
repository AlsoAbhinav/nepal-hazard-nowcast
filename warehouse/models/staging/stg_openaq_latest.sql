-- Silver: latest value per sensor at each OpenAQ location.
-- Grain: (native_location_id, native_sensor_id, parameter_name).
-- Unlike hourly satellite/model grids, these are sparse ground-station snapshots.
--
-- OpenAQ v3 /locations/{id}/latest returns sensor IDs + values but NOT the
-- parameter name/units; those live in the /v3/locations discovery payload under
-- results[].sensors[]. We resolve that sensor->parameter catalog here (real
-- dimensional enrichment, no fabricated values).

with sensor_catalog as (
    select
        (l ->> 'id')::bigint as native_location_id,
        (s ->> 'id')::bigint as native_sensor_id,
        s -> 'parameter' ->> 'name' as catalog_parameter_name,
        coalesce(
            s -> 'parameter' ->> 'units',
            nullif(split_part(s ->> 'name', ' ', 2), '')
        ) as catalog_parameter_units
    from {{ source('bronze', 'raw_ingest') }} cl
    cross join lateral jsonb_array_elements(cl.payload -> 'results') as l
    cross join lateral jsonb_array_elements(coalesce(l -> 'sensors', '[]'::jsonb)) as s
    where cl.source = 'openaq_locations'
),

latest_raw as (
    select
        s.id as ingest_id,
        s.payload_sha256,
        s.fetched_at,
        (s.request_params ->> 'location_id')::bigint as request_location_id,
        coalesce(r ->> 'locationsId', r ->> 'locations_id', r ->> 'location_id')::bigint as native_location_id,
        coalesce(r ->> 'sensorsId', r ->> 'sensors_id', r ->> 'sensor_id')::bigint as native_sensor_id,
        r -> 'parameter' ->> 'name' as inline_parameter_name,
        r -> 'parameter' ->> 'units' as inline_parameter_units,
        nullif(r ->> 'value', '')::double precision as value,
        (rtrim(r -> 'datetime' ->> 'utc', 'Z') || 'Z')::timestamptz as observed_at_utc,
        r -> 'coordinates' ->> 'latitude' as latitude_raw,
        r -> 'coordinates' ->> 'longitude' as longitude_raw
    from {{ source('bronze', 'raw_ingest') }} s
    cross join lateral jsonb_array_elements(s.payload -> 'results') as r
    where s.source = 'openaq_latest'
),

expanded as (
    select
        lr.ingest_id,
        lr.payload_sha256,
        lr.fetched_at,
        lr.request_location_id,
        lr.native_location_id,
        lr.native_sensor_id,
        coalesce(lr.inline_parameter_name, sc.catalog_parameter_name) as parameter_name,
        coalesce(lr.inline_parameter_units, sc.catalog_parameter_units) as parameter_units,
        lr.value,
        lr.observed_at_utc,
        lr.latitude_raw,
        lr.longitude_raw
    from latest_raw lr
    left join sensor_catalog sc
        on sc.native_sensor_id = lr.native_sensor_id
       and sc.native_location_id = coalesce(lr.native_location_id, lr.request_location_id)
),

deduped as (
    select *,
        row_number() over (
            partition by coalesce(native_location_id, request_location_id),
                         native_sensor_id, parameter_name, observed_at_utc
            order by fetched_at desc, ingest_id desc
        ) as rn
    from expanded
),

flagged as (
    select *,
        array_remove(array[
            case when observed_at_utc is null then 'NULL_OBSERVED_AT' end,
            case when parameter_name is null then 'MISSING_PARAMETER' end,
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
    coalesce(native_location_id, request_location_id) as native_location_id,
    native_sensor_id,
    parameter_name,
    parameter_units,
    value,
    observed_at_utc,
    nullif(latitude_raw, '')::double precision as latitude,
    nullif(longitude_raw, '')::double precision as longitude,
    dq_flags,
    cardinality(dq_flags) > 0 as is_quarantined
from flagged
