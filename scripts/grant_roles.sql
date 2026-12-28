-- Phase 2: least-privilege grants for the app and analyst roles created in
-- infra/init/01-postgis.sql. Run AFTER `dbt build` (schemas/tables must exist).
--   docker compose --env-file infra/.env -f infra/docker-compose.yml exec -T postgres `
--     psql -U hazard -d hazard -f scripts/grant_roles.sql
-- operator `hazard` (dbt/collectors) keeps DDL + write rights on bronze/silver/gold.

CREATE SCHEMA IF NOT EXISTS ml;

GRANT USAGE ON SCHEMA bronze, silver, gold, quality, ml TO hazard_app, analyst;

-- Runtime app role: read warehouse + model scores, write quarantine only.
GRANT SELECT ON ALL TABLES IN SCHEMA silver, gold, ml TO hazard_app;
GRANT SELECT, INSERT ON quality.quarantine_rows TO hazard_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA quality TO hazard_app;

-- Analyst role: read-only across warehouse + quarantine + model scores.
GRANT SELECT ON ALL TABLES IN SCHEMA bronze, silver, gold, quality, ml TO analyst;

-- Future dbt-built relations inherit the same baseline (re-run grants after adding models).
ALTER DEFAULT PRIVILEGES FOR ROLE hazard IN SCHEMA silver, gold, ml
    GRANT SELECT ON TABLES TO hazard_app, analyst;
ALTER DEFAULT PRIVILEGES FOR ROLE hazard IN SCHEMA quality
    GRANT SELECT ON TABLES TO hazard_app, analyst;
