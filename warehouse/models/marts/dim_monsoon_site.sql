-- Gold dimension: 10 Nepal monsoon monitoring sites with PostGIS geometry.

select
    site_key,
    min(district) as district,
    min(latitude) as latitude,
    min(longitude) as longitude,
    min(elevation_m) as elevation_m,
    'open_meteo_monsoon' as location_source,
    st_setsrid(st_makepoint(min(longitude), min(latitude)), 4326) as geom
from {{ ref('stg_open_meteo_monsoon_archive') }}
where not is_quarantined
group by site_key
