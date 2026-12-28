-- dbt singular test: no observation timestamp may be more than 2h in the future.
select location_key, observed_at_utc
from {{ ref('fct_hourly_air_quality') }}
where observed_at_utc > now() + interval '2 hours'
