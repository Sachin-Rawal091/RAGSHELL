"""Pluggable vector store backend registry.

Allows additional vector databases (Qdrant, Chroma, pgvector, FAISS, …) to be
registered without modifying API routes, SQLite schemas, or the Settings UI.

Strictly adheres to D8 (no LangChain/LangGraph imports).
"""

from __future__ import annotations

import threading
from typing import Any, Protocol, runtime_checkable

from engine.contracts import VectorStoreCapabilities, VectorStoreInterface

DEFAULT_VECTOR_STORE_BACKEND = "lancedb"


@runtime_checkable
class VectorStoreBackend(Protocol):
    """Adapter contract for a pluggable vector database backend."""

    backend_id: str
    display_name: str
    capabilities: VectorStoreCapabilities

    def validate_uri(self, raw_uri: str, *, store: Any, default_uri: str) -> str: ...

    def list_collections(self, uri: str) -> set[str]: ...

    def open_store(self, uri: str, collection_name: str) -> VectorStoreInterface: ...

    async def drop_collection(self, uri: str, collection_name: str) -> bool: ...


_LOCK = threading.Lock()
_INIT_LOCK = threading.Lock()
_BACKENDS: dict[str, VectorStoreBackend] = {}
_BUILTINS_LOADED = False


def register_vector_store_backend(backend: VectorStoreBackend, *, replace: bool = False) -> None:
    """Register a vector store backend adapter by its unique ``backend_id``."""
    bid = str(backend.backend_id or "").strip().lower()
    if not bid:
        raise ValueError("Vector store backend_id must be a non-empty string.")
    with _LOCK:
        if bid in _BACKENDS and not replace:
            raise ValueError(f"Vector store backend '{bid}' is already registered.")
        _BACKENDS[bid] = backend


def unregister_vector_store_backend(backend_id: str) -> bool:
    """Remove a registered backend adapter (primarily for tests/plugins)."""
    bid = str(backend_id or "").strip().lower()
    with _LOCK:
        return _BACKENDS.pop(bid, None) is not None


def ensure_builtin_vector_store_backends() -> None:
    """Lazily register built-in vector store backends without importing heavy drivers."""
    global _BUILTINS_LOADED
    with _LOCK:
        if _BUILTINS_LOADED:
            return
    with _INIT_LOCK:
        with _LOCK:
            if _BUILTINS_LOADED:
                return
        # Lazy import inside registration keeps cold boot fast (no top-level lancedb import).
        from nodes.vector_store import LanceDBBackend

        backend = LanceDBBackend()
        with _LOCK:
            if DEFAULT_VECTOR_STORE_BACKEND not in _BACKENDS:
                _BACKENDS[DEFAULT_VECTOR_STORE_BACKEND] = backend
            _BUILTINS_LOADED = True


def get_vector_store_backend(backend_id: str | None = None) -> VectorStoreBackend:
    """Look up a registered backend adapter (defaults to ``lancedb`` only when blank)."""
    ensure_builtin_vector_store_backends()
    bid = str(backend_id or "").strip().lower() or DEFAULT_VECTOR_STORE_BACKEND
    with _LOCK:
        backend = _BACKENDS.get(bid)
    if backend is None:
        raise KeyError(f"Unknown vector store backend '{bid}'.")
    return backend


def list_vector_store_backends() -> list[dict[str, Any]]:
    """Return serializable metadata for all registered vector store backends."""
    ensure_builtin_vector_store_backends()
    with _LOCK:
        items = list(_BACKENDS.values())
    return [
        {
            "id": b.backend_id,
            "display_name": b.display_name,
            "capabilities": b.capabilities.model_dump(mode="json"),
        }
        for b in items
    ]
