-- Intermediate: align hourly air-quality and rainfall on the same (place, hour) grid.
-- This join is the physical link between the two risk products:
-- rainfall -> landslide/flood hazard AND rainfall -> PM2.5 washout.
-- Quarantined records from either source are excluded from the analytical layer.

with aq as (
    select *
    from {{ ref('stg_open_meteo_air_quality') }}
    where not is_quarantined
),

wx as (
    select *
    from {{ ref('stg_open_meteo_weather_archive') }}
    where not is_quarantined
),

elev as (
    select latitude, longitude, min(elevation_m) as elevation_m
    from {{ ref('stg_open_meteo_elevation') }}
    where not is_quarantined
    group by latitude, longitude
),

aligned as (
    select
        coalesce(aq.latitude, wx.latitude) as latitude,
        coalesce(aq.longitude, wx.longitude) as longitude,
        coalesce(aq.observed_at_utc, wx.observed_at_utc) as observed_at_utc,
        greatest(coalesce(aq.fetched_at, wx.fetched_at),
                 coalesce(wx.fetched_at, aq.fetched_at)) as latest_fetched_at,
        aq.pm2_5,
        aq.pm10,
        aq.carbon_monoxide,
        aq.nitrogen_dioxide,
        aq.ozone,
        aq.sulphur_dioxide,
        aq.us_aqi,
        wx.precipitation_mm,
        wx.rain_mm,
        wx.temperature_2m_c,
        wx.relative_humidity_2m_pct,
        wx.wind_speed_10m_kmh,
        e.elevation_m,
        (aq.observed_at_utc is not null) as has_air_quality,
        (wx.observed_at_utc is not null) as has_weather
    from aq
    full outer join wx
      on aq.latitude = wx.latitude
     and aq.longitude = wx.longitude
     and aq.observed_at_utc = wx.observed_at_utc
    left join elev e
      on e.latitude = coalesce(aq.latitude, wx.latitude)
     and e.longitude = coalesce(aq.longitude, wx.longitude)
)

select
    'open_meteo:' || latitude::text || ':' || longitude::text as location_key,
    latitude,
    longitude,
    observed_at_utc,
    latest_fetched_at,
    pm2_5,
    pm10,
    carbon_monoxide,
    nitrogen_dioxide,
    ozone,
    sulphur_dioxide,
    us_aqi,
    precipitation_mm,
    rain_mm,
    temperature_2m_c,
    relative_humidity_2m_pct,
    wind_speed_10m_kmh,
    elevation_m,
    has_air_quality,
    has_weather
from aligned
