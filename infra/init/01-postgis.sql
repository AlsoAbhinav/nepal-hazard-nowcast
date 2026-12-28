-- Phase 0 bootstrap. Runs ONCE, on the first start of an empty Postgres volume.
-- The postgis/postgis image already installs PostGIS; this file adds our roles
-- and a separate Airflow metadata database.

CREATE EXTENSION IF NOT EXISTS postgis;

-- Schemas: bronze (raw), silver (typed), gold (marts), quality (quarantine),
-- ml (Phase 4 nowcast predictions written back from local training).
CREATE SCHEMA IF NOT EXISTS bronze;
CREATE SCHEMA IF NOT EXISTS silver;
CREATE SCHEMA IF NOT EXISTS gold;
CREATE SCHEMA IF NOT EXISTS quality;
CREATE SCHEMA IF NOT EXISTS ml;

-- Local-only dev credentials. These values must match infra/.env.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'airflow') THEN
    CREATE ROLE airflow LOGIN PASSWORD 'airflow';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hazard_app') THEN
    CREATE ROLE hazard_app LOGIN PASSWORD 'hazard_app';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'analyst') THEN
    CREATE ROLE analyst LOGIN PASSWORD 'analyst';
  END IF;
END
$$;

-- Airflow's own metadata database (never mix it with our warehouse tables).
SELECT 'CREATE DATABASE airflow OWNER airflow'
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'airflow')\gexec

-- These roles will get table-level grants later, in the dbt/warehouse phase.
GRANT CONNECT ON DATABASE hazard TO hazard_app, analyst;
