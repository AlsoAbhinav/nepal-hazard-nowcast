-- dbt singular test: fails if the daily rollup grain is duplicated.
select location_key, observed_date, count(*) as n
from {{ ref('fct_daily_air_quality_summary') }}
group by location_key, observed_date
having count(*) > 1
