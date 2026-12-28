-- Intermediate: unify OpenAQ latest snapshots and sensor measurements into one
-- observation grain, with a PostGIS geography point for spatial exposure joins.
-- PostGIS gives us real distance queries (ST_DWithin / ST_Distance) in later phases.

with latest as (
    select
        native_location_id,
        native_sensor_id,
        parameter_name,
        parameter_units,
        value,
        observed_at_utc,
        latitude,
        longitude,
        fetched_at,
        'latest' as observation_origin
    from {{ ref('stg_openaq_latest') }}
    where not is_quarantined
),

measurements as (
    select
        native_location_id,
        native_sensor_id,
        parameter_name,
        parameter_units,
        value,
        observed_at_utc,
        latitude,
        longitude,
        fetched_at,
        'measurements' as observation_origin
    from {{ ref('stg_openaq_measurements') }}
    where not is_quarantined
),

unioned as (
    select * from latest
    union all
    select * from measurements
),

deduped as (
    select *,
        row_number() over (
            partition by native_location_id, native_sensor_id, parameter_name, observed_at_utc
            order by fetched_at desc,
                     case when observation_origin = 'measurements' then 0 else 1 end
        ) as rn
    from unioned
)

select
    native_location_id,
    native_sensor_id,
    parameter_name,
    parameter_units,
    value,
    observed_at_utc,
    latitude,
    longitude,
    case
        when latitude is not null and longitude is not null
        then st_setsrid(st_makepoint(longitude, latitude), 4326)::geography
    end as location_geog,
    observation_origin,
    fetched_at
from deduped
where rn = 1
