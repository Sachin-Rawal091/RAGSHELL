"""Per-Knowledge-Base async mutation lock registry.

Shared between HTTP management routes (``engine.server``) and ingestion nodes
(``nodes.vector_store``) so that ``frozen`` checks, writes, deletions, drops,
freezes, and reconciles on the same physical collection never race.

Lock ordering invariant:
- HTTP destructive routes may hold ``app.state.vector_mutation_lock`` +
  ``app.state.run_create_lock`` first to guard against run startup.
- ``lancedb_store_run`` ONLY acquires ``get_kb_mutation_lock(...)`` (never
  ``vector_mutation_lock``), preventing deadlocks with HTTP endpoints waiting
  on active runs.
"""

from __future__ import annotations

import asyncio
import os
import threading
import weakref
from pathlib import Path

_REGISTRY_LOCK = threading.Lock()
_LOOP_LOCKS: weakref.WeakKeyDictionary[
    asyncio.AbstractEventLoop, dict[tuple[str, str, str], asyncio.Lock]
] = weakref.WeakKeyDictionary()


def kb_lock_key(backend: str, uri: str, collection_name: str) -> tuple[str, str, str]:
    """Return canonical lock key for a physical ``(backend, uri, collection_name)``."""
    norm_backend = str(backend or "lancedb").strip().lower() or "lancedb"
    raw_uri = str(uri or "").strip()
    if raw_uri and norm_backend == "lancedb":
        try:
            norm_uri = os.path.normcase(str(Path(raw_uri).expanduser().resolve()))
        except OSError:
            norm_uri = os.path.normcase(os.path.normpath(raw_uri))
    else:
        norm_uri = raw_uri
    return (norm_backend, norm_uri, str(collection_name or "").strip())


def get_kb_mutation_lock(backend: str, uri: str, collection_name: str) -> asyncio.Lock:
    """Return the shared :class:`asyncio.Lock` for the running event loop and KB."""
    loop = asyncio.get_running_loop()
    key = kb_lock_key(backend, uri, collection_name)
    with _REGISTRY_LOCK:
        per_loop = _LOOP_LOCKS.get(loop)
        if per_loop is None:
            per_loop = {}
            _LOOP_LOCKS[loop] = per_loop
        lock = per_loop.get(key)
        if lock is None:
            lock = asyncio.Lock()
            per_loop[key] = lock
        return lock
