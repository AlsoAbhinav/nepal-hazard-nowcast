-- Gold fact: hourly air quality + rainfall on one grid, ready for ML features.
-- US AQI bands follow the standard EPA categories (not model predictions).
-- rain_washout_flag is a documented heuristic: measurable rain (>= 1 mm/hour)
-- coinciding with a PM2.5 reading; it becomes a feature, never a claimed result.

select
    location_key,
    observed_at_utc,
    date_trunc('day', observed_at_utc at time zone 'UTC')::date as observed_date,
    extract(hour from observed_at_utc at time zone 'UTC')::int as observed_hour_utc,
    pm2_5,
    pm10,
    carbon_monoxide,
    nitrogen_dioxide,
    ozone,
    sulphur_dioxide,
    us_aqi,
    case
        when us_aqi is null then 'unknown'
        when us_aqi <= 50  then 'good'
        when us_aqi <= 100 then 'moderate'
        when us_aqi <= 150 then 'unhealthy_for_sensitive_groups'
        when us_aqi <= 200 then 'unhealthy'
        when us_aqi <= 300 then 'very_unhealthy'
        else 'hazardous'
    end as aqi_category,
    precipitation_mm,
    rain_mm,
    temperature_2m_c,
    relative_humidity_2m_pct,
    wind_speed_10m_kmh,
    elevation_m,
    (rain_mm >= 1.0 and pm2_5 is not null) as rain_washout_flag,
    has_air_quality,
    has_weather,
    latest_fetched_at as ingested_at
from {{ ref('int_kathmandu_hourly') }}
