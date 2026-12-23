"""LanceDB vector store node — in-process, serverless local vector store.

Implements VectorStoreInterface (D4/D16: write verb is upsert only).
LangChain and LangGraph must NEVER be imported here (D8).
"""

from __future__ import annotations

import asyncio
import json
import os
import threading
from pathlib import Path
from typing import Any

from pydantic import BaseModel, Field

from engine.contracts import PortType, VectorStoreDescriptor, VectorStoreInterface
from engine.manifest import NodeCategory, NodeManifest, PortDef
from engine.paths import resolve_lancedb_uri
from engine.registry import RunContext, lazy_import_attr
from engine.security import (
    assert_lancedb_uri_allowed,
    validate_filter_column,
    validate_resource_id,
)


def _get_lancedb() -> Any:
    return lazy_import_attr(globals(), "lancedb")


def __getattr__(name: str) -> Any:
    if name == "lancedb":
        return _get_lancedb()
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


def _build_filter_expr(filter_dict: dict[str, Any]) -> str:
    """Safely format a LanceDB SQL predicate validating keys & escaping single quotes."""
    parts: list[str] = []
    for k, v in filter_dict.items():
        col = validate_filter_column(str(k))
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            parts.append(f"{col} = {v}")
        else:
            escaped = str(v).replace("'", "''")
            parts.append(f"{col} = '{escaped}'")
    return " AND ".join(parts)


_LANCEDB_CONN_CACHE: dict[str, Any] = {}
_LANCEDB_TABLE_CACHE: dict[tuple[str, str], Any] = {}
_LANCEDB_CONN_LOCK = threading.Lock()
_LANCEDB_CONN_CACHE_MAX = 16
_LANCEDB_TABLE_CACHE_MAX = 64


def _cache_table_handle(norm_uri: str, table_name: str, tbl: Any) -> None:
    key = (norm_uri, table_name)
    with _LANCEDB_CONN_LOCK:
        if (
            len(_LANCEDB_TABLE_CACHE) >= _LANCEDB_TABLE_CACHE_MAX
            and key not in _LANCEDB_TABLE_CACHE
        ):
            _LANCEDB_TABLE_CACHE.pop(next(iter(_LANCEDB_TABLE_CACHE)))
        _LANCEDB_TABLE_CACHE[key] = tbl


def _invalidate_table_handle(norm_uri: str, table_name: str) -> None:
    with _LANCEDB_CONN_LOCK:
        _LANCEDB_TABLE_CACHE.pop((norm_uri, table_name), None)


def list_tables_for_uri(uri: str) -> set[str]:
    """Return existing LanceDB table names at *uri* cleanly in one call."""
    db = _get_lancedb_connection(uri)
    if hasattr(db, "list_tables"):
        tables_resp = db.list_tables()
        names = getattr(tables_resp, "tables", tables_resp)
        return {str(n) for n in list(names)}
    return {str(n) for n in db.table_names()}


def _get_lancedb_connection(uri: str) -> Any:
    norm_uri = os.path.abspath(uri)
    with _LANCEDB_CONN_LOCK:
        cached = _LANCEDB_CONN_CACHE.get(norm_uri)
        if cached is not None and os.path.isdir(norm_uri):
            return cached
        Path(norm_uri).mkdir(parents=True, exist_ok=True)
        conn = _get_lancedb().connect(norm_uri)
        if len(_LANCEDB_CONN_CACHE) >= _LANCEDB_CONN_CACHE_MAX:
            _LANCEDB_CONN_CACHE.pop(next(iter(_LANCEDB_CONN_CACHE)))
        _LANCEDB_CONN_CACHE[norm_uri] = conn
        return conn


class LanceDBStore(VectorStoreInterface):
    """In-process LanceDB vector storage implementing VectorStoreInterface."""

    def __init__(self, uri: str = ".ragshell/lancedb", table_name: str = "default_table") -> None:
        self.uri = uri
        self._norm_uri = os.path.abspath(uri)
        self.table_name = table_name
        self._db = _get_lancedb_connection(uri)

    def _table_exists(self) -> bool:
        if hasattr(self._db, "list_tables"):
            tables_resp = self._db.list_tables()
            names = getattr(tables_resp, "tables", tables_resp)
            return self.table_name in list(names)
        return self.table_name in self._db.table_names()

    def _table_dimension_sync(self, tbl: Any) -> int:
        schema = tbl.schema
        for field in schema:
            if field.name == "vector" and hasattr(field.type, "list_size"):
                return field.type.list_size
        return 0

    def _open_existing_table_sync(self, *, use_cache: bool = True) -> Any | None:
        key = (self._norm_uri, self.table_name)
        if use_cache and os.path.isdir(self._norm_uri):
            with _LANCEDB_CONN_LOCK:
                cached_tbl = _LANCEDB_TABLE_CACHE.get(key)
            if cached_tbl is not None:
                return cached_tbl
        try:
            tbl = self._db.open_table(self.table_name)
            _cache_table_handle(self._norm_uri, self.table_name, tbl)
            return tbl
        except Exception:
            _invalidate_table_handle(self._norm_uri, self.table_name)
            if not self._table_exists():
                return None
            raise

    def _drop_table_sync(self) -> bool:
        _invalidate_table_handle(self._norm_uri, self.table_name)
        if not self._table_exists():
            return False
        self._db.drop_table(self.table_name)
        return True

    async def drop_table(self) -> bool:
        """Drop the backing LanceDB table if it exists."""
        return await asyncio.to_thread(self._drop_table_sync)

    def _upsert_sync(self, rows: list[dict[str, Any]]) -> None:
        tbl = self._open_existing_table_sync(use_cache=False)
        if tbl is None:
            created = self._db.create_table(self.table_name, data=rows)
            _cache_table_handle(self._norm_uri, self.table_name, created)
            return

        existing_dim = self._table_dimension_sync(tbl)
        sample_vec = rows[0].get("vector") if rows else None
        incoming_dim = len(sample_vec) if isinstance(sample_vec, list) else 0
        # Recreate table cleanly if re-indexing switches vector dimensions
        if existing_dim > 0 and incoming_dim > 0 and existing_dim != incoming_dim:
            created = self._db.create_table(
                self.table_name,
                data=rows,
                mode="overwrite",
            )
            _cache_table_handle(self._norm_uri, self.table_name, created)
            return

        (
            tbl.merge_insert("id")
            .when_matched_update_all()
            .when_not_matched_insert_all()
            .execute(rows)
        )
        _cache_table_handle(self._norm_uri, self.table_name, tbl)

    async def upsert(self, rows: list[dict[str, Any]]) -> None:
        """Write rows to LanceDB (write verb is upsert only)."""
        if not rows:
            return
        await asyncio.to_thread(self._upsert_sync, rows)

    def _query_sync(
        self,
        vector: list[float],
        k: int,
        filter: dict[str, Any] | None = None,
    ) -> list[dict[str, Any]]:
        tbl = self._open_existing_table_sync()
        if tbl is None:
            return []
        try:
            q = tbl.search(vector).limit(k)
            if filter:
                q = q.where(_build_filter_expr(filter))
            return q.to_list()
        except Exception:
            _invalidate_table_handle(self._norm_uri, self.table_name)
            tbl = self._open_existing_table_sync(use_cache=False)
            if tbl is None:
                return []
            q = tbl.search(vector).limit(k)
            if filter:
                q = q.where(_build_filter_expr(filter))
            return q.to_list()

    async def query(
        self,
        vector: list[float],
        k: int,
        filter: dict[str, Any] | None = None,
    ) -> list[dict[str, Any]]:
        return await asyncio.to_thread(self._query_sync, vector, k, filter)

    def _delete_sync(self, filter: dict[str, Any]) -> None:
        tbl = self._open_existing_table_sync()
        if tbl is None:
            return
        tbl.delete(_build_filter_expr(filter))

    async def delete(self, filter: dict[str, Any]) -> None:
        await asyncio.to_thread(self._delete_sync, filter)

    def _describe_sync(self) -> VectorStoreDescriptor:
        tbl = self._open_existing_table_sync()
        if tbl is None:
            return VectorStoreDescriptor(dimension=0, metric="cosine", row_count=0)
        count = tbl.count_rows()
        dim = self._table_dimension_sync(tbl)
        return VectorStoreDescriptor(dimension=dim, metric="cosine", row_count=count)

    async def describe(self) -> VectorStoreDescriptor:
        return await asyncio.to_thread(self._describe_sync)

    def browse_chunks_sync(
        self,
        *,
        query: str = "",
        limit: int = 30,
        offset: int = 0,
        max_scan: int = 5000,
    ) -> dict[str, Any]:
        """Return lightweight chunk metadata/previews without reading float vectors."""
        tbl = self._open_existing_table_sync()
        if tbl is None:
            return {"items": [], "total": 0, "truncated": False}

        available = {f.name for f in tbl.schema}
        cols = [c for c in ("id", "text", "source", "metadata") if c in available]
        if not cols:
            return {"items": [], "total": 0, "truncated": False}

        total_rows = int(tbl.count_rows())
        scan_cap = max(1, min(int(max_scan), max(total_rows, 1)))
        raw_rows = tbl.search().select(cols).limit(scan_cap).to_list()
        needle = (query or "").strip().lower()

        matched: list[dict[str, Any]] = []
        for row in raw_rows:
            meta_raw = row.get("metadata")
            if isinstance(meta_raw, dict):
                meta = meta_raw
            elif isinstance(meta_raw, str) and meta_raw.strip():
                try:
                    parsed = json.loads(meta_raw)
                    meta = parsed if isinstance(parsed, dict) else {}
                except (ValueError, TypeError):
                    meta = {}
            else:
                meta = {}

            chunk_id = str(row.get("id") or "")
            text = str(row.get("text") or "")
            source = str(row.get("source") or meta.get("source") or "")
            file_name = str(meta.get("file_name") or (Path(source).name if source else ""))
            asset_id = str(meta.get("asset_id") or "")
            raw_page = meta.get("page")
            page = (
                int(raw_page)
                if isinstance(raw_page, int) and not isinstance(raw_page, bool) and raw_page >= 1
                else None
            )
            raw_spans = meta.get("source_spans")
            source_spans = raw_spans if isinstance(raw_spans, list) else None

            if needle:
                haystack = f"{file_name} {source} {asset_id} {chunk_id} {text}".lower()
                if needle not in haystack:
                    continue

            snippet = " ".join(text.split())
            if len(snippet) > 220:
                snippet = f"{snippet[:220]}..."
            matched.append(
                {
                    "chunk_id": chunk_id,
                    "asset_id": asset_id,
                    "file_name": file_name or source or chunk_id,
                    "source": source,
                    "page": page,
                    "source_spans": source_spans,
                    "text_preview": snippet,
                }
            )

        safe_offset = max(0, int(offset))
        safe_limit = max(1, min(100, int(limit)))
        return {
            "items": matched[safe_offset : safe_offset + safe_limit],
            "total": len(matched),
            "truncated": total_rows > scan_cap,
        }


class LanceDBStoreConfig(BaseModel):
    uri: str = Field(default=".ragshell/lancedb", description="Local folder for LanceDB data")
    table_name: str = Field(default="default_table", description="Table name for vector storage")
    top_k: int = Field(default=4, ge=1, le=50)


LANCEDB_STORE_MANIFEST = NodeManifest(
    id="lancedb_store",
    category=NodeCategory.STORE,
    inputs=[
        PortDef(name="embeddings", type=PortType.EMBEDDINGS, required=False),
        PortDef(name="chunks", type=PortType.CHUNKS, required=False),
    ],
    outputs=[
        PortDef(name="context", type=PortType.CONTEXT),
    ],
    config_schema=LanceDBStoreConfig.model_json_schema(),
    capabilities=["local-first", "vector-storage", "ingestion"],
    cacheable=False,
)


def open_confined_lancedb_store(
    raw_uri: str | None,
    table_name: str,
    ctx: RunContext,
) -> tuple[LanceDBStore, str]:
    """Resolve, confine, and open a :class:`LanceDBStore` using *ctx* runtime roots."""
    effective_uri = resolve_lancedb_uri(raw_uri, default_lancedb_uri=ctx.default_lancedb_uri)
    canon_uri = str(
        assert_lancedb_uri_allowed(
            effective_uri, store=ctx.store, default_lancedb_uri=ctx.default_lancedb_uri
        )
    )
    return LanceDBStore(uri=canon_uri, table_name=table_name), canon_uri


async def lancedb_store_run(
    inputs: dict[str, Any], config: dict[str, Any], ctx: RunContext
) -> dict[str, Any]:
    cfg = LanceDBStoreConfig.model_validate(config)
    validate_resource_id(cfg.table_name, label="table_name")
    store, canon_uri = open_confined_lancedb_store(cfg.uri, cfg.table_name, ctx)

    embeddings_data = inputs.get("embeddings") or {}
    vectors = embeddings_data.get("vectors") if isinstance(embeddings_data, dict) else None

    # Guard empty ingestion explicitly so an empty folder does not fall back to query mode.
    if "chunks" in inputs:
        chunks = inputs.get("chunks") or []
        if not chunks or not vectors:
            return {"context": []}

        rows: list[dict[str, Any]] = []
        for i, chunk in enumerate(chunks):
            c_dict = chunk if isinstance(chunk, dict) else chunk.model_dump()
            meta = c_dict.get("metadata") or {}
            vec = vectors[i] if i < len(vectors) else vectors[0]
            row_id = meta.get("chunk_id") or f"{c_dict.get('asset_id', 'chunk')}_{i}"
            rows.append(
                {
                    "id": row_id,
                    "vector": vec,
                    "text": c_dict.get("text") or "",
                    "asset_id": c_dict.get("asset_id") or "",
                    "source": meta.get("source") or "",
                    "metadata": json.dumps(meta, separators=(",", ":")),
                }
            )

        await store.upsert(rows)

        # Record index fingerprint in SQLite store (D10, Hard Rule 7)
        fp = embeddings_data.get("fingerprint") or {}
        if ctx.store:
            doc_count = len({r.get("asset_id") for r in rows if r.get("asset_id")})
            ctx.store.save_index_record(
                collection_name=cfg.table_name,
                embedder_model=fp.get("embedder_model", "unknown"),
                dimension=fp.get("dimension", len(vectors[0]) if vectors else 0),
                chunker_hash=fp.get("chunker_hash", ""),
                status="fresh",
                document_count=doc_count,
                chunk_count=len(rows),
                uri=canon_uri,
            )

        trace_rows = [
            {
                "id": r["id"],
                "text": r["text"],
                "asset_id": r["asset_id"],
                "source": r["source"],
                "metadata": r["metadata"],
            }
            for r in rows
        ]
        return {"context": trace_rows}

    # Query mode: incoming query embeddings exist
    if vectors and len(vectors) > 0:
        query_vector = vectors[0]
        results = await store.query(query_vector, k=cfg.top_k)
        return {"context": results}

    return {"context": []}
