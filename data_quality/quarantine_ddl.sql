-- Phase 2 quality gate: quarantine table.
-- Bad rows are COPIED here with a reason code; bronze stays immutable and
-- silver keeps the dq_flags column so the two layers stay auditable.
-- Re-running load_quarantine.py is idempotent via (source, record_key, reason_code).

CREATE SCHEMA IF NOT EXISTS quality;

CREATE TABLE IF NOT EXISTS quality.quarantine_rows (
    id              bigserial PRIMARY KEY,
    source          text NOT NULL,
    record_key      text NOT NULL,
    reason_code     text NOT NULL,
    reason_detail   text,
    raw_record      jsonb NOT NULL DEFAULT '{}'::jsonb,
    ingest_id       bigint,
    quarantined_at  timestamptz NOT NULL DEFAULT now(),
    UNIQUE (source, record_key, reason_code)
);

CREATE INDEX IF NOT EXISTS idx_quarantine_reason
    ON quality.quarantine_rows (reason_code, quarantined_at DESC);

COMMENT ON TABLE quality.quarantine_rows IS
    'Rejected silver records with machine-readable reason codes; immutable bronze is never modified.';
