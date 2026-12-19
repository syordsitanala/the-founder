"""
============================================================================
mt5_lock.py — Process-Wide Re-Entrant Terminal Lock & Order Idempotency Guard
============================================================================
MetaTrader 5's Python IPC binding shares a single global terminal connection
per Python process. Concurrent FastAPI threadpool requests calling
`mt5.initialize()` / `mt5.shutdown()` without a lock will sever in-flight
`order_send()` or `copy_rates_from_pos()` calls.

This module provides:
  1. `MT5_TERMINAL_LOCK` (`threading.RLock()`) — serializes all MT5 IPC calls.
  2. `ORDER_IDEMPOTENCY_GUARD` — thread-safe TTL cache preventing duplicate
     live order execution on retries or overlapping Cloud Run invocations.
============================================================================
"""

import threading
import time
from typing import Any, Dict, Optional

MT5_TERMINAL_LOCK = threading.RLock()


class OrderIdempotencyGuard:
    def __init__(self, ttl_seconds: int = 900, max_entries: int = 512):
        self._ttl = ttl_seconds
        self._max_entries = max_entries
        self._lock = threading.Lock()
        self._store: Dict[str, tuple[float, Dict[str, Any]]] = {}

    def _prune_unlocked(self, now: float) -> None:
        expired = [k for k, (exp, _) in self._store.items() if exp <= now]
        for k in expired:
            self._store.pop(k, None)
        while len(self._store) > self._max_entries:
            oldest_key = next(iter(self._store))
            self._store.pop(oldest_key, None)

    def get(self, key: Optional[str]) -> Optional[Dict[str, Any]]:
        if not key:
            return None
        now = time.monotonic()
        with self._lock:
            self._prune_unlocked(now)
            item = self._store.get(key)
            if item is None:
                return None
            exp, result = item
            if exp <= now:
                self._store.pop(key, None)
                return None
            return dict(result)

    def record(self, key: Optional[str], result: Dict[str, Any]) -> None:
        if not key:
            return
        now = time.monotonic()
        with self._lock:
            self._prune_unlocked(now)
            self._store[key] = (now + self._ttl, dict(result))

    def clear(self) -> None:
        with self._lock:
            self._store.clear()


ORDER_IDEMPOTENCY_GUARD = OrderIdempotencyGuard()
