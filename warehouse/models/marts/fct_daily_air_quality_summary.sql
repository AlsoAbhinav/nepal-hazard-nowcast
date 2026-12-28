-- Gold fact: daily rollup used by the API, map and daily brief.
-- WHO 2021 24-hour PM2.5 AQG = 15 ug/m3; used here only as a reference
-- threshold for counting exceedance hours and flagging the daily mean.

with hourly as (
    select *
    from {{ ref('fct_hourly_air_quality') }}
    where pm2_5 is not null
),

daily as (
    select
        location_key,
        observed_date,
        count(*) as hours_with_pm25,
        round(avg(pm2_5)::numeric, 2) as pm2_5_mean,
        max(pm2_5) as pm2_5_max,
        round(avg(pm10)::numeric, 2) as pm10_mean,
        max(us_aqi) as us_aqi_max,
        coalesce(sum(rain_mm), 0) as rain_mm_total,
        count(*) filter (where pm2_5 > 15.0) as hours_above_who_24h_guide,
        min(ingested_at) as first_ingested_at,
        max(ingested_at) as last_ingested_at
    from hourly
    group by location_key, observed_date
)

select
    location_key,
    observed_date,
    hours_with_pm25,
    pm2_5_mean,
    pm2_5_max,
    pm10_mean,
    us_aqi_max,
    rain_mm_total,
    hours_above_who_24h_guide,
    (pm2_5_mean > 15.0) as daily_mean_above_who_24h_guide,
    first_ingested_at,
    last_ingested_at
from daily
