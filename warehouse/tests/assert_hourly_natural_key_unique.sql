-- dbt singular test: fails if the hourly fact grain is duplicated.
select location_key, observed_at_utc, count(*) as n
from {{ ref('fct_hourly_air_quality') }}
group by location_key, observed_at_utc
having count(*) > 1
