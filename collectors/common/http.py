"""Tiny HTTP helper for collectors.

Teaching points:
- Every external call can fail, so we retry with exponential backoff.
- OpenAQ has a hard rate limit (60 req/min, 2000/hr) so we throttle.
- We keep this small on purpose: requests + a token bucket, no heavy framework.
"""

from __future__ import annotations

import time
from dataclasses import dataclass, field
from typing import Any

import requests


class RateLimitError(RuntimeError):
    """Raised when the API tells us we are going too fast."""


@dataclass
class TokenBucket:
    """Simple token bucket.

    capacity=60, refill_per_second=1.0 means ~60 requests per minute.
    This is local to one process — enough for a single collector run.
    """

    capacity: float
    refill_per_second: float
    tokens: float = field(init=False)
    updated_at: float = field(init=False)

    def __post_init__(self) -> None:
        self.tokens = self.capacity
        self.updated_at = time.monotonic()

    def acquire(self) -> None:
        while True:
            now = time.monotonic()
            elapsed = now - self.updated_at
            self.tokens = min(self.capacity, self.tokens + elapsed * self.refill_per_second)
            self.updated_at = now
            if self.tokens >= 1:
                self.tokens -= 1
                return
            sleep_for = (1 - self.tokens) / self.refill_per_second
            time.sleep(max(0.05, sleep_for))


def get_json(
    url: str,
    *,
    params: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
    bucket: TokenBucket | None = None,
    timeout: int = 30,
    max_attempts: int = 4,
    backoff_seconds: float = 1.5,
) -> dict[str, Any]:
    """GET JSON with retry/backoff.

    Retries on 429/5xx/network errors. Does NOT retry 4xx (except 429) because
    those usually mean our request is wrong (bad key, bad params).
    """
    last_error: Exception | None = None
    for attempt in range(1, max_attempts + 1):
        if bucket is not None:
            bucket.acquire()
        try:
            response = requests.get(url, params=params, headers=headers, timeout=timeout)
        except requests.RequestException as exc:
            last_error = exc
            if attempt == max_attempts:
                break
            time.sleep(backoff_seconds ** attempt)
            continue

        if response.status_code == 429:
            retry_after = response.headers.get("Retry-After")
            wait = float(retry_after) if retry_after and retry_after.isdigit() else backoff_seconds ** attempt
            last_error = RateLimitError(f"429 rate limited: {url}")
            if attempt == max_attempts:
                break
            time.sleep(wait)
            continue

        if 500 <= response.status_code < 600:
            last_error = RuntimeError(f"HTTP {response.status_code} from {url}: {response.text[:300]}")
            if attempt == max_attempts:
                break
            time.sleep(backoff_seconds ** attempt)
            continue

        response.raise_for_status()
        return response.json()

    assert last_error is not None
    raise last_error
