"""Bronze raw writer.

Bronze rule: store the raw payload exactly as received, plus metadata.
Never "fix" bronze rows in place. If parsing was wrong, fix downstream.

This writer does three things:
1. Inserts the raw batch into Postgres (bronze.raw_ingest) — append-only.
2. Writes the same batch as a JSON file under data/bronze/... (local lake).
3. Optionally uploads that file to MinIO (S3-compatible object store).

Idempotency: we compute sha256 of the payload and use a unique constraint.
Re-running the same batch becomes a no-op (row_count_duplicate increments).
"""

from __future__ import annotations

import hashlib
import json
import os
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import psycopg2
import psycopg2.extras


BRONZE_DDL = """
CREATE SCHEMA IF NOT EXISTS bronze;
CREATE TABLE IF NOT EXISTS bronze.raw_ingest (
    id              bigserial PRIMARY KEY,
    source          text NOT NULL,
    endpoint        text NOT NULL,
    request_params  jsonb NOT NULL DEFAULT '{}'::jsonb,
    payload_sha256  text NOT NULL,
    payload         jsonb NOT NULL,
    row_count       integer,
    fetched_at      timestamptz NOT NULL DEFAULT now(),
    batch_date      date NOT NULL DEFAULT CURRENT_DATE,
    UNIQUE (source, endpoint, payload_sha256)
);
CREATE INDEX IF NOT EXISTS idx_raw_ingest_source_fetched
    ON bronze.raw_ingest (source, fetched_at DESC);
"""


@dataclass
class WriteResult:
    source: str
    endpoint: str
    payload_sha256: str
    inserted: bool
    local_path: Path
    row_count: int | None


# Fields that describe the *server's* execution, not the business data.
# Open-Meteo's generationtime_ms changes on every call even for identical data.
VOLATILE_FIELDS = frozenset({"generationtime_ms"})


def _strip_volatile(payload: Any) -> Any:
    """Recursively drop volatile response metadata before computing the dedupe hash."""
    if isinstance(payload, dict):
        return {k: _strip_volatile(v) for k, v in payload.items() if k not in VOLATILE_FIELDS}
    if isinstance(payload, list):
        return [_strip_volatile(v) for v in payload]
    return payload


def _sha256(payload: Any) -> str:
    canonical = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _dedupe_hash(payload: Any) -> str:
    """Fingerprint of the stable business content (used for idempotency)."""
    return _sha256(_strip_volatile(payload))


def _connect():
    return psycopg2.connect(
        host=os.getenv("POSTGRES_HOST", "localhost"),
        port=int(os.getenv("POSTGRES_PORT", "5432")),
        dbname=os.getenv("POSTGRES_DB", "hazard"),
        user=os.getenv("POSTGRES_USER", "hazard"),
        password=os.getenv("POSTGRES_PASSWORD", "hazard"),
    )


def ensure_bronze_table() -> None:
    with _connect() as conn:
        with conn.cursor() as cur:
            cur.execute(BRONZE_DDL)
        conn.commit()


def write_raw_batch(
    *,
    source: str,
    endpoint: str,
    request_params: dict[str, Any],
    payload: Any,
    row_count: int | None = None,
    bronze_dir: Path = Path("data/bronze"),
) -> WriteResult:
    fetched_at = datetime.now(timezone.utc)
    raw_digest = _sha256(payload)            # exact response (for file name / audit)
    digest = _dedupe_hash(payload)           # stable content (for dedupe key)
    batch_date = fetched_at.strftime("%Y-%m-%d")
    partition = bronze_dir / source / batch_date
    partition.mkdir(parents=True, exist_ok=True)
    local_path = partition / f"{fetched_at.strftime('%H%M%S')}_{raw_digest[:12]}.json"

    envelope = {
        "source": source,
        "endpoint": endpoint,
        "request_params": request_params,
        "payload_sha256": digest,
        "raw_sha256": raw_digest,
        "fetched_at": fetched_at.isoformat(),
        "row_count": row_count,
        "payload": payload,
    }
    local_path.write_text(json.dumps(envelope, ensure_ascii=False, indent=2), encoding="utf-8")

    ensure_bronze_table()
    with _connect() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO bronze.raw_ingest
                    (source, endpoint, request_params, payload_sha256, payload, row_count, fetched_at, batch_date)
                VALUES (%s, %s, %s::jsonb, %s, %s::jsonb, %s, %s, %s::date)
                ON CONFLICT (source, endpoint, payload_sha256) DO NOTHING
                RETURNING id
                """,
                (
                    source,
                    endpoint,
                    json.dumps(request_params),
                    digest,
                    json.dumps(payload),
                    row_count,
                    fetched_at,
                    batch_date,
                ),
            )
            inserted = cur.fetchone() is not None
        conn.commit()

    _try_upload_to_minio(local_path=local_path, source=source, batch_date=batch_date)

    return WriteResult(
        source=source,
        endpoint=endpoint,
        payload_sha256=digest,
        inserted=inserted,
        local_path=local_path,
        row_count=row_count,
    )


def _try_upload_to_minio(*, local_path: Path, source: str, batch_date: str) -> None:
    """Best-effort MinIO upload. Skips quietly if minio package/env is missing."""
    endpoint = os.getenv("MINIO_ENDPOINT")
    access_key = os.getenv("MINIO_ROOT_USER")
    secret_key = os.getenv("MINIO_ROOT_PASSWORD")
    bucket = os.getenv("MINIO_BUCKET", "hazard-bronze")
    if not endpoint or not access_key or not secret_key:
        return
    try:
        from minio import Minio  # type: ignore
    except Exception:
        print("[bronze] minio package not installed; skipping object-store upload")
        return

    client = Minio(endpoint, access_key=access_key, secret_key=secret_key, secure=False)
    if not client.bucket_exists(bucket):
        client.make_bucket(bucket)
    object_name = f"{source}/{batch_date}/{local_path.name}"
    client.fput_object(bucket, object_name, str(local_path))
    print(f"[bronze] uploaded s3://{bucket}/{object_name}")
