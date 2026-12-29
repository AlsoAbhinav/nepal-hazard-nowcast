-- Gold fact: daily rainfall + antecedent soil moisture per Nepal monsoon site.
-- Grain: (site_key, rain_date). Quarantined hourly rows are excluded; rain_sum_mm
-- sums rain_mm over non-quarantined hours (completeness tracked by hour_count).

select
    s.site_key,
    s.district,
    date_trunc('day', s.observed_at_utc at time zone 'UTC')::date as rain_date,
    count(*) as hour_count,
    count(s.rain_mm) as hours_with_rain,
    sum(s.rain_mm) as rain_sum_mm,
    max(s.rain_mm) as rain_max_hour_mm,
    count(*) filter (where s.rain_mm >= 1.0) as wet_hours,
    avg(s.temperature_2m_c) as temp_mean_c,
    avg(s.soil_moisture_surface) as soil_moisture_surface_mean,
    avg(s.soil_moisture_subsurface) as soil_moisture_subsurface_mean,
    s.latitude,
    s.longitude,
    d.elevation_m,
    d.geom,
    max(s.fetched_at) as ingested_at
from {{ ref('stg_open_meteo_monsoon_archive') }} s
left join {{ ref('dim_monsoon_site') }} d using (site_key)
where not s.is_quarantined
group by
    s.site_key, s.district,
    date_trunc('day', s.observed_at_utc at time zone 'UTC')::date,
    s.latitude, s.longitude, d.elevation_m, d.geom
