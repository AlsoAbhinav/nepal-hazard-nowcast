-- dbt singular test: monsoon daily fact grain must be unique.
select site_key, rain_date, count(*) as n
from {{ ref('fct_monsoon_daily_rainfall') }}
group by site_key, rain_date
having count(*) > 1
