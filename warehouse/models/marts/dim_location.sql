-- Gold dimension: shared location registry for both risk products.
-- One row per monitored point; geometry in EPSG:4326 (WGS84) for PostGIS joins.
-- Points are discovered from any Open-Meteo source so the dimension is populated
-- even before the elevation lookup or the OpenAQ key is available.

with om_observed_points as (
    select latitude, longitude, fetched_at
    from {{ ref('stg_open_meteo_air_quality') }}
    where not is_quarantined
    union all
    select latitude, longitude, fetched_at
    from {{ ref('stg_open_meteo_weather_archive') }}
    where not is_quarantined
    union all
    select latitude, longitude, fetched_at
    from {{ ref('stg_open_meteo_elevation') }}
    where not is_quarantined
),

om_points as (
    select latitude, longitude, max(fetched_at) as last_seen_at
    from om_observed_points
    group by latitude, longitude
),

elev as (
    select latitude, longitude, min(elevation_m) as elevation_m
    from {{ ref('stg_open_meteo_elevation') }}
    where not is_quarantined
    group by latitude, longitude
),

open_meteo_points as (
    select
        'open_meteo:' || p.latitude::text || ':' || p.longitude::text as location_key,
        'open_meteo' as location_source,
        null::bigint as native_location_id,
        case when p.latitude = 27.7172 and p.longitude = 85.3240
             then 'Kathmandu (Open-Meteo grid)' else 'Open-Meteo grid point' end as location_name,
        p.latitude,
        p.longitude,
        e.elevation_m,
        null::text as timezone,
        p.last_seen_at
    from om_points p
    left join elev e
      on e.latitude = p.latitude and e.longitude = p.longitude
),

openaq_points as (
    select
        'openaq:' || native_location_id::text as location_key,
        'openaq' as location_source,
        native_location_id,
        coalesce(location_name, locality, 'OpenAQ site #' || native_location_id::text) as location_name,
        latitude,
        longitude,
        null::double precision as elevation_m,
        timezone,
        fetched_at as last_seen_at
    from {{ ref('stg_openaq_locations') }}
    where not is_quarantined
      and native_location_id is not null
),

unioned as (
    select * from open_meteo_points
    union all
    select * from openaq_points
)

select
    location_key,
    location_source,
    native_location_id,
    location_name,
    latitude,
    longitude,
    elevation_m,
    timezone,
    case when latitude is not null and longitude is not null
         then st_setsrid(st_makepoint(longitude, latitude), 4326)
    end as geom,
    last_seen_at
from unioned
