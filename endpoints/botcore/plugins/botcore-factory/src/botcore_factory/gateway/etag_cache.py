"""Bounded conditional HTTP ETag cache for GitHub REST polling (#3471).

Keeps ``(etag, body, next_url)`` entries in an LRU map under a lock so repeat REST reads
send ``If-None-Match`` and reuse a deep-copied cached payload on ``304 Not Modified`` without
spending GitHub REST rate-limit quota.
"""

from __future__ import annotations

import copy
import threading
from collections import OrderedDict
from typing import Any

#: Maximum conditional REST ETag entries kept in memory per GitHubApp instance (#3471).
ETAG_CACHE_MAX = 512

CacheKey = tuple[str, tuple[tuple[str, str], ...]]
CacheEntry = tuple[str, Any, str | None]


class ConditionalCache:
    """Thread-safe bounded LRU cache for REST ``ETag`` responses."""

    def __init__(self, max_entries: int = ETAG_CACHE_MAX) -> None:
        self._max = max(1, max_entries)
        self._lock = threading.Lock()
        self._entries: OrderedDict[CacheKey, CacheEntry] = OrderedDict()

    @staticmethod
    def key(url: str, params: dict[str, Any] | None) -> CacheKey:
        return (url, tuple(sorted((str(k), str(v)) for k, v in (params or {}).items())))

    def get(self, key: CacheKey) -> CacheEntry | None:
        with self._lock:
            found = self._entries.get(key)
            if found is not None:
                self._entries.move_to_end(key)
            return found

    def put(self, key: CacheKey, etag: str, body: Any, next_url: str | None) -> None:
        with self._lock:
            self._entries[key] = (etag, copy.deepcopy(body), next_url)
            self._entries.move_to_end(key)
            while len(self._entries) > self._max:
                self._entries.popitem(last=False)

    def drop(self, key: CacheKey) -> None:
        with self._lock:
            self._entries.pop(key, None)

    def __len__(self) -> int:
        with self._lock:
            return len(self._entries)
