"""LanceDB vector store node — in-process, serverless local vector store.

Implements VectorStoreInterface (D4/D16: write verb is upsert only).
LangChain and LangGraph must NEVER be imported here (D8).
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import threading
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, Field

from engine.contracts import (
    UNIDENTIFIED_ASSET_ID,
    EmbeddingFingerprint,
    FingerprintMismatchError,
    Modality,
    PortType,
    VectorStoreCapabilities,
    VectorStoreDeleteResult,
    VectorStoreDescriptor,
    VectorStoreDocumentSummary,
    VectorStoreInterface,
    VectorStoreStats,
)
from engine.events import RunEvent, RunEventType
from engine.manifest import NodeCategory, NodeManifest, PortDef
from engine.paths import resolve_lancedb_uri
from engine.registry import RunContext, lazy_import_attr
from engine.security import (
    assert_lancedb_uri_allowed,
    validate_filter_column,
    validate_resource_id,
)

logger = logging.getLogger(__name__)


def _get_lancedb() -> Any:
    return lazy_import_attr(globals(), "lancedb")


def __getattr__(name: str) -> Any:
    if name == "lancedb":
        return _get_lancedb()
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


def _parse_row_metadata(meta_raw: Any) -> dict[str, Any]:
    if isinstance(meta_raw, dict):
        return meta_raw
    if isinstance(meta_raw, str) and meta_raw.strip():
        try:
            parsed = json.loads(meta_raw)
            return parsed if isinstance(parsed, dict) else {}
        except (ValueError, TypeError, RecursionError):
            return {}
    return {}


def _extract_canonical_asset_id(row: dict[str, Any], meta: dict[str, Any]) -> str:
    """Return canonical ``asset_id`` from top-level column or metadata JSON, else empty."""
    top = row.get("asset_id")
    if isinstance(top, str) and top.strip():
        return top.strip()
    nested = meta.get("asset_id")
    if isinstance(nested, str) and nested.strip():
        return nested.strip()
    return ""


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
    norm_uri = os.path.normcase(os.path.abspath(uri))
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
        self._norm_uri = os.path.normcase(os.path.abspath(uri))
        self.table_name = validate_resource_id(table_name, label="table_name")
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

    def _ensure_fts_index_sync(self, tbl: Any, *, replace: bool = False) -> bool:
        """Create or refresh a native Rust LanceDB FTS index on the ``text`` column."""
        try:
            from lancedb.index import FTS

            available = {f.name for f in tbl.schema}
            if "text" not in available:
                return False
            tbl.create_index("text", config=FTS(with_position=False), replace=replace)
            return True
        except Exception as exc:
            logger.warning(
                "Could not build LanceDB FTS index on table '%s': %s",
                self.table_name,
                exc,
            )
            return False

    def _upsert_sync(self, rows: list[dict[str, Any]]) -> None:
        tbl = self._open_existing_table_sync(use_cache=False)
        if tbl is None:
            created = self._db.create_table(self.table_name, data=rows)
            self._ensure_fts_index_sync(created, replace=True)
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
            self._ensure_fts_index_sync(created, replace=True)
            _cache_table_handle(self._norm_uri, self.table_name, created)
            return

        (
            tbl.merge_insert("id")
            .when_matched_update_all()
            .when_not_matched_insert_all()
            .execute(rows)
        )
        self._ensure_fts_index_sync(tbl, replace=True)
        _cache_table_handle(self._norm_uri, self.table_name, tbl)

    async def upsert(self, rows: list[dict[str, Any]]) -> None:
        """Write rows to LanceDB (write verb is upsert only)."""
        if not rows:
            return
        await asyncio.to_thread(self._upsert_sync, rows)

    def _non_vector_columns(self, tbl: Any, *, extra: tuple[str, ...] = ()) -> list[str]:
        cols = [f.name for f in tbl.schema if f.name != "vector"]
        for name in extra:
            if name not in cols:
                cols.append(name)
        return cols

    def _query_sync(
        self,
        vector: list[float],
        k: int,
        filter: dict[str, Any] | None = None,
        metric: Literal["cosine", "l2", "dot"] = "cosine",
    ) -> list[dict[str, Any]]:
        tbl = self._open_existing_table_sync()
        if tbl is None:
            return []

        def _exec(active_tbl: Any) -> list[dict[str, Any]]:
            q = active_tbl.search(vector).metric(metric).limit(k)
            if filter:
                q = q.where(_build_filter_expr(filter))
            cols = self._non_vector_columns(active_tbl, extra=("_distance",))
            rows = q.select(cols).to_list()
            for r in rows:
                r.pop("vector", None)
            return rows

        try:
            return _exec(tbl)
        except Exception:
            _invalidate_table_handle(self._norm_uri, self.table_name)
            tbl = self._open_existing_table_sync(use_cache=False)
            if tbl is None:
                return []
            return _exec(tbl)

    async def query(
        self,
        vector: list[float],
        k: int,
        filter: dict[str, Any] | None = None,
        metric: Literal["cosine", "l2", "dot"] = "cosine",
    ) -> list[dict[str, Any]]:
        return await asyncio.to_thread(self._query_sync, vector, k, filter, metric)

    def search_fts_sync(
        self,
        query: str,
        k: int,
        filter: dict[str, Any] | None = None,
        *,
        allow_create_index: bool = True,
    ) -> list[dict[str, Any]]:
        """Run native Rust LanceDB full-text BM25 search across the entire table."""
        q_str = str(query or "").strip()
        if not q_str:
            return []
        tbl = self._open_existing_table_sync()
        if tbl is None:
            return []

        def _exec(active_tbl: Any) -> list[dict[str, Any]]:
            q = active_tbl.search(q_str, query_type="fts").limit(k)
            if filter:
                q = q.where(_build_filter_expr(filter))
            cols = self._non_vector_columns(active_tbl, extra=("_score",))
            rows = q.select(cols).to_list()
            for r in rows:
                r.pop("vector", None)
            return rows

        try:
            rows = _exec(tbl)
        except Exception as exc:
            msg = str(exc).lower()
            is_missing_fts = any(
                tok in msg
                for tok in (
                    "inverted index",
                    "fts index",
                    "no index",
                    "cannot perform full text",
                )
            )
            if not is_missing_fts:
                raise
            if not allow_create_index:
                raise RuntimeError(
                    f"Knowledge Base '{self.table_name}' does not have an FTS index for BM25 "
                    "search. Read-only queries cannot build indices on disk; unfreeze/re-index "
                    "the Knowledge Base first."
                ) from exc
            _invalidate_table_handle(self._norm_uri, self.table_name)
            tbl = self._open_existing_table_sync(use_cache=False)
            if tbl is None:
                return []
            # Lazily build FTS index for writable legacy tables that predate Stage 2.
            self._ensure_fts_index_sync(tbl, replace=True)
            rows = _exec(tbl)

        results: list[dict[str, Any]] = []
        for row in rows:
            item = dict(row)
            raw_score = float(item.get("_score") or 0.0)
            item["bm25_score"] = round(raw_score, 4)
            item["_distance"] = round(1.0 / (1.0 + max(0.0, raw_score)), 4)
            results.append(item)
        return results

    async def search_fts(
        self,
        query: str,
        k: int,
        filter: dict[str, Any] | None = None,
        *,
        allow_create_index: bool = True,
    ) -> list[dict[str, Any]]:
        return await asyncio.to_thread(
            self.search_fts_sync,
            query,
            k,
            filter,
            allow_create_index=allow_create_index,
        )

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

    def _iter_meta_rows_sync(
        self,
        tbl: Any,
        *,
        include_source: bool = False,
        max_rows: int | None = None,
        batch_size: int = 2048,
    ) -> tuple[list[dict[str, Any]], int, bool]:
        """Read non-vector metadata rows via Lance streaming batches (no silent truncation)."""
        available = {f.name for f in tbl.schema}
        wanted = ["id", "asset_id", "metadata"]
        if include_source:
            wanted.append("source")
        cols = [c for c in wanted if c in available]
        total_rows = int(tbl.count_rows())
        if total_rows == 0 or not cols:
            return [], total_rows, False

        collected: list[dict[str, Any]] = []
        truncated = False
        query = tbl.search().select(cols)
        if hasattr(query, "to_batches"):
            if max_rows is None:
                query = query.limit(None)
            else:
                query = query.limit(max(1, min(int(max_rows), total_rows)))
            reader = query.to_batches(batch_size=batch_size)
            for batch in reader:
                for row in batch.to_pylist():
                    if max_rows is not None and len(collected) >= max_rows:
                        truncated = True
                        return collected, total_rows, truncated
                    collected.append(row)
            if max_rows is not None and total_rows > len(collected):
                truncated = True
            return collected, total_rows, truncated

        cap = total_rows if max_rows is None else max(1, min(int(max_rows), total_rows))
        rows = query.limit(cap).to_list()
        return rows, total_rows, total_rows > cap

    def stats_sync(self) -> VectorStoreStats:
        """Compute exact live document/chunk counts directly from LanceDB without vectors."""
        tbl = self._open_existing_table_sync(use_cache=False)
        if tbl is None:
            return VectorStoreStats(
                table_exists=False,
                document_count=0,
                chunk_count=0,
                unidentified_chunk_count=0,
                dimension=0,
            )
        dim = self._table_dimension_sync(tbl)
        rows, total_rows, _truncated = self._iter_meta_rows_sync(
            tbl, include_source=False, max_rows=None
        )
        asset_ids: set[str] = set()
        unidentified = 0
        for row in rows:
            meta = _parse_row_metadata(row.get("metadata"))
            aid = _extract_canonical_asset_id(row, meta)
            if aid:
                asset_ids.add(aid)
            else:
                unidentified += 1
        return VectorStoreStats(
            table_exists=True,
            document_count=len(asset_ids),
            chunk_count=total_rows,
            unidentified_chunk_count=unidentified,
            dimension=dim,
        )

    async def stats(self) -> VectorStoreStats:
        return await asyncio.to_thread(self.stats_sync)

    def list_documents_sync(
        self, *, query: str = "", max_scan: int | None = 10_000
    ) -> tuple[list[VectorStoreDocumentSummary], int, int, bool]:
        """Group chunks strictly by canonical ``asset_id`` (legacy missing IDs separated)."""
        tbl = self._open_existing_table_sync(use_cache=False)
        if tbl is None:
            return [], 0, 0, False

        rows, total_rows, truncated = self._iter_meta_rows_sync(
            tbl, include_source=True, max_rows=max_scan
        )
        grouped: dict[str, dict[str, Any]] = {}
        unidentified_count = 0
        unidentified_sources: set[str] = set()

        for row in rows:
            meta = _parse_row_metadata(row.get("metadata"))
            aid = _extract_canonical_asset_id(row, meta)
            source = str(row.get("source") or meta.get("source") or "").strip()
            file_name = str(meta.get("file_name") or (Path(source).name if source else "")).strip()
            if not aid:
                unidentified_count += 1
                if source:
                    unidentified_sources.add(source)
                continue

            entry = grouped.get(aid)
            if entry is None:
                grouped[aid] = {
                    "asset_id": aid,
                    "file_name": file_name or source or aid,
                    "source": source,
                    "sources": {source} if source else set(),
                    "chunk_count": 1,
                }
            else:
                entry["chunk_count"] += 1
                if source:
                    entry["sources"].add(source)
                    if not entry["source"]:
                        entry["source"] = source
                if entry["file_name"] == aid and file_name:
                    entry["file_name"] = file_name

        summaries: list[VectorStoreDocumentSummary] = [
            VectorStoreDocumentSummary(
                asset_id=item["asset_id"],
                file_name=item["file_name"],
                source=item["source"],
                chunk_count=int(item["chunk_count"]),
                is_unidentified=False,
                sources=sorted(item["sources"]),
            )
            for item in grouped.values()
        ]
        summaries.sort(key=lambda d: (d.file_name.lower(), d.asset_id))

        if unidentified_count > 0:
            sorted_unid = sorted(unidentified_sources)
            summaries.append(
                VectorStoreDocumentSummary(
                    asset_id=UNIDENTIFIED_ASSET_ID,
                    file_name="Unidentified legacy chunks",
                    source=sorted_unid[0] if sorted_unid else "",
                    chunk_count=unidentified_count,
                    is_unidentified=True,
                    sources=sorted_unid,
                )
            )

        needle = (query or "").strip().lower()
        if needle:
            summaries = [
                d
                for d in summaries
                if needle in f"{d.file_name} {d.source} {' '.join(d.sources)} {d.asset_id}".lower()
            ]
        return summaries, total_rows, unidentified_count, truncated

    async def list_documents(
        self, *, query: str = "", max_scan: int | None = 10_000
    ) -> tuple[list[VectorStoreDocumentSummary], int, int, bool]:
        return await asyncio.to_thread(self.list_documents_sync, query=query, max_scan=max_scan)

    def sample_chunker_config_sync(self) -> dict[str, Any] | None:
        """Read one row's metadata to recover ``chunker_config`` during reconciliation."""
        tbl = self._open_existing_table_sync(use_cache=False)
        if tbl is None:
            return None
        available = {f.name for f in tbl.schema}
        if "metadata" not in available:
            return None
        rows = tbl.search().select(["metadata"]).limit(1).to_list()
        if not rows:
            return None
        meta = _parse_row_metadata(rows[0].get("metadata"))
        cfg = meta.get("chunker_config")
        return dict(cfg) if isinstance(cfg, dict) else None

    def _refresh_existing_fts_sync(self, tbl: Any) -> None:
        if not hasattr(tbl, "list_indices"):
            return
        try:
            indices = list(tbl.list_indices() or [])
        except Exception as exc:
            logger.warning(
                "Could not inspect FTS indices on '%s' after delete: %s",
                self.table_name,
                exc,
            )
            return
        has_text_fts = any(
            "text" in [str(c) for c in (getattr(idx, "columns", None) or [])]
            and "fts" in str(getattr(idx, "index_type", "")).lower()
            for idx in indices
        )
        if has_text_fts:
            self._ensure_fts_index_sync(tbl, replace=True)

    @staticmethod
    def _delete_column_values_in_batches(
        tbl: Any, column: str, values: list[str], *, batch_size: int = 200
    ) -> None:
        col = validate_filter_column(column)
        for i in range(0, len(values), batch_size):
            chunk = values[i : i + batch_size]
            escaped_list = ", ".join("'" + str(v).replace("'", "''") + "'" for v in chunk)
            tbl.delete(f"{col} IN ({escaped_list})")

    def delete_documents_sync(self, asset_ids: list[str]) -> VectorStoreDeleteResult:
        """Delete chunks matching exact canonical ``asset_id`` values (or legacy unidentified)."""
        cleaned: list[str] = []
        seen: set[str] = set()
        for raw in asset_ids:
            aid = str(raw or "").strip()
            if aid and aid not in seen:
                seen.add(aid)
                cleaned.append(aid)
        if not cleaned:
            raise ValueError("asset_ids must contain at least one non-empty identifier.")

        tbl = self._open_existing_table_sync(use_cache=False)
        if tbl is None:
            empty_stats = VectorStoreStats(
                table_exists=False,
                document_count=0,
                chunk_count=0,
                unidentified_chunk_count=0,
                dimension=0,
            )
            return VectorStoreDeleteResult(
                deleted_chunks=0,
                remaining_chunks=0,
                remaining_documents=0,
                remaining_unidentified_chunks=0,
                dropped_collection=False,
                stats=empty_stats,
            )

        before_count = int(tbl.count_rows())
        available = {f.name for f in tbl.schema}
        real_ids = [aid for aid in cleaned if aid != UNIDENTIFIED_ASSET_ID]
        want_unidentified = UNIDENTIFIED_ASSET_ID in seen

        _invalidate_table_handle(self._norm_uri, self.table_name)

        # 1. Batch-delete exact top-level asset_id matches safely via SQL IN (...).
        if real_ids and "asset_id" in available:
            self._delete_column_values_in_batches(tbl, "asset_id", real_ids)

        # 2. Scan ALL remaining metadata rows (no silent 50k cap) for metadata-only or
        #    unidentified legacy rows.
        target_set = set(real_ids)
        if want_unidentified or target_set:
            rows, _total, _trunc = self._iter_meta_rows_sync(
                tbl, include_source=False, max_rows=None
            )
            row_ids_to_delete: list[str] = []
            matched_without_id = 0
            for row in rows:
                meta = _parse_row_metadata(row.get("metadata"))
                aid = _extract_canonical_asset_id(row, meta)
                if (want_unidentified and not aid) or (aid and aid in target_set):
                    rid = str(row.get("id") or "").strip() if "id" in available else ""
                    if rid:
                        row_ids_to_delete.append(rid)
                    else:
                        matched_without_id += 1
            if matched_without_id > 0:
                raise RuntimeError(
                    f"Found {matched_without_id} legacy/unidentified row(s) matching deletion "
                    f"in '{self.table_name}' without a usable 'id' column."
                )
            if row_ids_to_delete:
                self._delete_column_values_in_batches(tbl, "id", row_ids_to_delete)

        _invalidate_table_handle(self._norm_uri, self.table_name)
        after_stats = self.stats_sync()
        dropped = False
        if after_stats.chunk_count == 0:
            dropped = self._drop_table_sync()
            after_stats = after_stats.model_copy(update={"table_exists": False})
        else:
            refreshed = self._open_existing_table_sync(use_cache=False)
            if refreshed is not None:
                self._refresh_existing_fts_sync(refreshed)

        return VectorStoreDeleteResult(
            deleted_chunks=max(0, before_count - after_stats.chunk_count),
            remaining_chunks=after_stats.chunk_count,
            remaining_documents=after_stats.document_count,
            remaining_unidentified_chunks=after_stats.unidentified_chunk_count,
            dropped_collection=dropped,
            stats=after_stats,
        )

    async def delete_documents(self, asset_ids: list[str]) -> VectorStoreDeleteResult:
        return await asyncio.to_thread(self.delete_documents_sync, asset_ids)

    async def browse_chunks(
        self, *, query: str = "", limit: int = 30, offset: int = 0
    ) -> dict[str, Any]:
        return await asyncio.to_thread(
            self.browse_chunks_sync, query=query, limit=limit, offset=offset
        )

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
        cols = [c for c in ("id", "asset_id", "text", "source", "metadata") if c in available]
        if not cols:
            return {"items": [], "total": 0, "truncated": False}

        total_rows = int(tbl.count_rows())
        scan_cap = max(1, min(int(max_scan), 10_000, max(total_rows, 1)))
        raw_rows = tbl.search().select(cols).limit(scan_cap).to_list()
        needle = (query or "").strip().lower()
        safe_offset = max(0, int(offset))
        safe_limit = max(1, min(100, int(limit)))
        need_matches = safe_offset + safe_limit

        matched: list[dict[str, Any]] = []
        scanned = 0
        for row in raw_rows:
            scanned += 1
            meta = _parse_row_metadata(row.get("metadata"))

            chunk_id = str(row.get("id") or "")
            text = str(row.get("text") or "")
            source = str(row.get("source") or meta.get("source") or "")
            file_name = str(meta.get("file_name") or (Path(source).name if source else ""))
            asset_id = _extract_canonical_asset_id(row, meta)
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
            if not needle and len(matched) >= need_matches:
                break

        return {
            "items": matched[safe_offset : safe_offset + safe_limit],
            "total": total_rows if not needle else len(matched),
            "truncated": (total_rows > scan_cap) or (bool(needle) and total_rows > scanned),
        }


class LanceDBBackend:
    """Pluggable registry adapter for local in-process LanceDB storage."""

    backend_id = "lancedb"
    display_name = "LanceDB (Local)"
    capabilities = VectorStoreCapabilities(
        list_documents=True,
        delete_documents=True,
        browse_chunks=True,
        drop_collection=True,
        reconcile=True,
        fts=True,
        metrics=["cosine", "l2", "dot"],
        requires_local_uri=True,
    )

    def validate_uri(self, raw_uri: str, *, store: Any, default_uri: str) -> str:
        effective = resolve_lancedb_uri(raw_uri, default_lancedb_uri=default_uri)
        return str(
            assert_lancedb_uri_allowed(effective, store=store, default_lancedb_uri=default_uri)
        )

    def list_collections(self, uri: str) -> set[str]:
        return list_tables_for_uri(uri)

    def open_store(self, uri: str, collection_name: str) -> LanceDBStore:
        return LanceDBStore(uri=uri, table_name=collection_name)

    async def drop_collection(self, uri: str, collection_name: str) -> bool:
        return await LanceDBStore(uri=uri, table_name=collection_name).drop_table()


class KnowledgeBaseSyncError(RuntimeError):
    """Raised when vector storage changed (or partially wrote) but SQLite sync failed."""

    def __init__(
        self,
        message: str,
        *,
        kb_id: str | None = None,
        collection_name: str,
        sync_error: str,
        actual_document_count: int | None = None,
        actual_chunk_count: int | None = None,
    ) -> None:
        super().__init__(message)
        self.kb_id = kb_id
        self.collection_name = collection_name
        self.sync_error = sync_error
        self.reconcile_available = True
        self.actual_document_count = actual_document_count
        self.actual_chunk_count = actual_chunk_count


class LanceDBStoreConfig(BaseModel):
    uri: str = Field(default=".ragshell/lancedb", description="Local folder for LanceDB data")
    table_name: str = Field(
        default="default_table",
        description="Knowledge Base / table name for vector storage",
        json_schema_extra={"format": "knowledge_base"},
    )
    knowledge_base_id: str = Field(
        default="",
        description="Optional logical Knowledge Base ID override",
    )
    top_k: int = Field(default=4, ge=1, le=50)
    metric: Literal["cosine", "l2", "dot"] = Field(
        default="cosine",
        description="Distance metric for query mode",
    )


def validate_index_fingerprint(
    table_name: str,
    index_record: dict[str, Any] | None,
    query_fp: dict[str, Any],
    *,
    query_dim: int,
    ctx: RunContext,
    operation: Literal["query", "ingest"] = "query",
    check_chunker: bool = True,
) -> None:
    """Validate dimension, model, prefix_scheme (blocking), and chunker_hash (advisory)."""
    if not index_record:
        return

    q_model = query_fp.get("embedder_model")
    q_dim = query_fp.get("dimension") or query_dim
    q_chunker = query_fp.get("chunker_hash") or ""
    q_prefix = query_fp.get("prefix_scheme") or ""

    idx_model = index_record.get("embedder_model")
    idx_dim = index_record.get("dimension")
    idx_chunker = index_record.get("chunker_hash") or ""
    idx_prefix = index_record.get("prefix_scheme") or ""

    expected_fp = EmbeddingFingerprint(
        modality=Modality.TEXT,
        embedder_model=idx_model or "unknown",
        dimension=idx_dim or 0,
        chunker_hash=idx_chunker,
        prefix_scheme=idx_prefix,
    )
    actual_fp = EmbeddingFingerprint(
        modality=Modality.TEXT,
        embedder_model=q_model or "unknown",
        dimension=q_dim or 0,
        chunker_hash=q_chunker,
        prefix_scheme=q_prefix,
    )

    action_msg = (
        f"Delete index '{table_name}' and re-ingest all documents."
        if operation == "ingest"
        else "Please re-index your documents or match the query embedder."
    )
    subject = "incoming embeddings use" if operation == "ingest" else "query uses"

    # 1. Dimension mismatch
    if idx_dim and q_dim and idx_dim != q_dim:
        raise FingerprintMismatchError(
            f"Embedding dimension mismatch on index '{table_name}': "
            f"index was created with dimension {idx_dim} ({idx_model}), "
            f"but {subject} dimension {q_dim} ({q_model}). "
            f"{action_msg}",
            expected=expected_fp,
            actual=actual_fp,
        )

    # 1b. On ingest, protect explicitly registered legacy KBs with unknown model
    if (
        operation == "ingest"
        and index_record.get("status") == "legacy"
        and str(idx_model or "").lower() == "unknown"
    ):
        raise FingerprintMismatchError(
            f"Knowledge Base '{table_name}' is a legacy index with unknown historical embedding "
            f"model metadata. Create a new Knowledge Base (e.g. '{table_name}_v2') instead of "
            "mixing new embeddings into legacy vector data.",
            expected=expected_fp,
            actual=actual_fp,
        )

    # 2. Model mismatch (strict on ingest when idx_model is known and incoming is empty)
    if operation == "ingest" and idx_model and (not q_model or str(q_model).lower() == "unknown"):
        raise FingerprintMismatchError(
            f"Embedding model mismatch on index '{table_name}': "
            f"index requires model '{idx_model}' (dim {idx_dim}), "
            f"but incoming embeddings did not specify a model. {action_msg}",
            expected=expected_fp,
            actual=actual_fp,
        )
    if idx_model and q_model and idx_model != q_model:
        raise FingerprintMismatchError(
            f"Embedding model mismatch on index '{table_name}': "
            f"index was created with model '{idx_model}' (dim {idx_dim}), "
            f"but {subject} '{q_model}' (dim {q_dim}). "
            f"{action_msg}",
            expected=expected_fp,
            actual=actual_fp,
        )

    # 3. Prefix scheme mismatch (e.g. legacy unprefixed Nomic vs nomic_search_v1)
    if idx_prefix != q_prefix:
        raise FingerprintMismatchError(
            f"Embedding prefix scheme mismatch on index '{table_name}': "
            f"index was created with prefix_scheme='{idx_prefix or 'none'}' ({idx_model}), "
            f"but {subject} prefix_scheme='{q_prefix or 'none'}' ({q_model}). "
            f"Delete index '{table_name}' and re-ingest all documents.",
            expected=expected_fp,
            actual=actual_fp,
        )

    # 3b. On ingest, protect orphan legacy tables (empty embedder_model) even when prefix matches
    if operation == "ingest" and index_record.get("status") == "legacy" and not idx_model:
        raise FingerprintMismatchError(
            f"Knowledge Base '{table_name}' is a legacy index with unknown historical embedding "
            f"model metadata. Create a new Knowledge Base (e.g. '{table_name}_v2') instead of "
            "mixing new embeddings into legacy vector data.",
            expected=expected_fp,
            actual=actual_fp,
        )

    # 4. Chunker hash: blocking on ingest (1 KB = 1 chunking config), advisory on query
    if check_chunker and idx_chunker and operation == "ingest" and not q_chunker:
        raise ValueError(
            f"Chunking configuration mismatch on Knowledge Base '{table_name}': "
            f"existing KB requires chunker_hash '{idx_chunker}', "
            f"but incoming chunks did not supply a chunker_hash. "
            f"Create a new Knowledge Base (e.g. '{table_name}_v2') to keep manifests accurate."
        )
    if check_chunker and idx_chunker and q_chunker and idx_chunker != q_chunker:
        if operation == "ingest":
            raise ValueError(
                f"Chunking configuration mismatch on Knowledge Base '{table_name}': "
                f"existing chunker_hash '{idx_chunker}' differs from incoming '{q_chunker}'. "
                f"Create a new Knowledge Base (e.g. '{table_name}_v2') to keep manifests accurate."
            )
        ctx.emit(
            RunEvent(
                type=RunEventType.PROGRESS,
                node_id=ctx.node_id,
                data=(
                    f"Index '{table_name}' chunker_hash ({idx_chunker}) differs "
                    f"from active query chunker_hash ({q_chunker}); consider "
                    "re-indexing for consistent chunk boundaries and citations."
                ),
            )
        )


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


def resolve_knowledge_base_binding(
    *,
    knowledge_base_id: str | None,
    raw_uri: str | None,
    table_name: str,
    ctx: RunContext,
) -> tuple[str | None, str, dict[str, Any] | None]:
    """Resolve optional ``knowledge_base_id`` to ``(raw_uri, collection_name, kb_row)``.

    Never creates or modifies a Knowledge Base; raises ``FileNotFoundError`` if an
    explicit ``knowledge_base_id`` does not exist.
    """
    kb_id = str(knowledge_base_id or "").strip()
    if kb_id:
        if not ctx.store:
            raise FileNotFoundError(
                f"Cannot resolve Knowledge Base '{kb_id}': no backing store available."
            )
        kb = ctx.store.get_knowledge_base(kb_id)
        if kb is None:
            raise FileNotFoundError(
                f"Knowledge Base '{kb_id}' does not exist. "
                "Select an existing Knowledge Base or run an Ingestion Pipeline first."
            )
        if str(kb.get("backend") or "lancedb").lower() != "lancedb":
            raise ValueError(
                f"Knowledge Base '{kb_id}' uses backend '{kb.get('backend')}', "
                "which is not supported by this LanceDB node."
            )
        return str(kb.get("uri") or raw_uri or ""), str(kb["collection_name"]), kb
    return raw_uri, table_name, None


def _extract_chunker_config_from_chunks(chunks: list[Any], chunker_hash: str) -> dict[str, Any]:
    for chunk in chunks:
        c_dict = chunk if isinstance(chunk, dict) else chunk.model_dump()
        meta = c_dict.get("metadata") or {}
        if isinstance(meta, dict) and isinstance(meta.get("chunker_config"), dict):
            return dict(meta["chunker_config"])
    return {
        "chunker_hash": chunker_hash or None,
        "parameters_unknown": True,
    }


def _docs_manifest_from_summaries(docs: list[VectorStoreDocumentSummary]) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    for d in docs:
        items.append(
            {
                "asset_id": d.asset_id,
                "file_name": d.file_name,
                "source": d.source,
                "chunk_count": int(d.chunk_count),
                "content_hash": None if d.is_unidentified else d.asset_id,
                "is_unidentified": bool(d.is_unidentified),
            }
        )
    return items


async def lancedb_store_run(
    inputs: dict[str, Any], config: dict[str, Any], ctx: RunContext
) -> dict[str, Any]:
    from engine.kb_locks import get_kb_mutation_lock

    cfg = LanceDBStoreConfig.model_validate(config)
    eff_raw_uri, eff_table_name, resolved_kb = resolve_knowledge_base_binding(
        knowledge_base_id=cfg.knowledge_base_id,
        raw_uri=cfg.uri,
        table_name=cfg.table_name,
        ctx=ctx,
    )
    validate_resource_id(eff_table_name, label="table_name")
    store, canon_uri = open_confined_lancedb_store(eff_raw_uri, eff_table_name, ctx)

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

        fp = embeddings_data.get("fingerprint") or {}
        incoming_prefix_scheme = fp.get("prefix_scheme") or ""
        incoming_dim = int(fp.get("dimension") or (len(vectors[0]) if vectors else 0))
        incoming_model = fp.get("embedder_model") or "unknown"
        incoming_chunker_hash = fp.get("chunker_hash") or ""
        incoming_chunker_cfg = _extract_chunker_config_from_chunks(chunks, incoming_chunker_hash)

        async with get_kb_mutation_lock("lancedb", canon_uri, eff_table_name):
            kb = (
                ctx.store.get_knowledge_base_by_binding("lancedb", canon_uri, eff_table_name)
                if ctx.store
                else resolved_kb
            )
            if kb is not None and kb.get("frozen"):
                raise PermissionError(
                    f"Knowledge Base '{kb['display_name']}' is frozen "
                    f"(rev {kb['active_revision']}). Unfreeze it or target a new "
                    f"Knowledge Base (e.g. '{eff_table_name}_v2')."
                )

            # Block ingest across mismatched dimension, model, prefix_scheme, or chunker_hash
            # (including orphan LanceDB tables with no SQLite index_record).
            table_exists = await asyncio.to_thread(store._table_exists)
            existing_record = (
                ctx.store.get_index_record_by_binding("lancedb", canon_uri, eff_table_name)
                if ctx.store
                else None
            )
            if table_exists:
                if existing_record is not None:
                    effective_record = existing_record
                else:
                    orphan_tbl = await asyncio.to_thread(
                        store._open_existing_table_sync, use_cache=False
                    )
                    orphan_dim = (
                        await asyncio.to_thread(store._table_dimension_sync, orphan_tbl)
                        if orphan_tbl is not None
                        else 0
                    )
                    effective_record = {
                        "embedder_model": "",
                        "dimension": orphan_dim,
                        "chunker_hash": "",
                        "prefix_scheme": "",
                        "status": "legacy",
                    }
                validate_index_fingerprint(
                    eff_table_name,
                    effective_record,
                    fp,
                    query_dim=incoming_dim,
                    ctx=ctx,
                    operation="ingest",
                    check_chunker=True,
                )

            # Write to LanceDB — report actual storage state if write partially fails.
            try:
                await store.upsert(rows)
            except Exception as write_exc:
                actual_docs: int | None = None
                actual_chunks: int | None = None
                try:
                    live_after = await store.stats()
                    if live_after.table_exists:
                        actual_docs = live_after.document_count
                        actual_chunks = live_after.chunk_count
                except Exception:
                    pass
                if ctx.store and kb is not None:
                    try:
                        ctx.store.set_knowledge_base_sync_status(
                            kb["id"],
                            sync_status="needs_reconcile",
                            last_sync_error=f"Partial/failed vector write: {write_exc}",
                        )
                    except Exception:
                        pass
                if actual_chunks is not None and actual_chunks > 0:
                    raise KnowledgeBaseSyncError(
                        f"Ingestion into '{eff_table_name}' failed after vector storage reported "
                        f"{actual_docs} document(s) / {actual_chunks} chunk(s): {write_exc}. "
                        "Run Reconcile to synchronize Knowledge Base metadata.",
                        kb_id=kb["id"] if kb else None,
                        collection_name=eff_table_name,
                        sync_error=str(write_exc),
                        actual_document_count=actual_docs,
                        actual_chunk_count=actual_chunks,
                    ) from write_exc
                raise

            # Record index fingerprint + true live counts + revision manifest in SQLite
            if ctx.store:
                actual_docs = None
                actual_chunks = None
                try:
                    live_stats = await store.stats()
                    actual_docs = live_stats.document_count
                    actual_chunks = live_stats.chunk_count
                    live_docs, _, _, truncated = await store.list_documents(max_scan=None)
                    if truncated:
                        raise RuntimeError(
                            f"Document manifest scan for '{eff_table_name}' was truncated."
                        )
                    canonical_docs = _docs_manifest_from_summaries(live_docs)

                    if kb is None:
                        kb = ctx.store.ensure_knowledge_base(
                            "lancedb",
                            canon_uri,
                            eff_table_name,
                            display_name=eff_table_name,
                            created_by_pipeline_id=ctx.workflow_id,
                        )
                    ctx.store.save_index_record(
                        collection_name=eff_table_name,
                        embedder_model=incoming_model,
                        dimension=incoming_dim,
                        chunker_hash=incoming_chunker_hash,
                        workflow_id=ctx.workflow_id,
                        status="fresh",
                        document_count=live_stats.document_count,
                        chunk_count=live_stats.chunk_count,
                        uri=canon_uri,
                        prefix_scheme=incoming_prefix_scheme,
                        backend="lancedb",
                    )
                    ctx.store.record_knowledge_base_revision(
                        kb["id"],
                        ingestion_pipeline_id=ctx.workflow_id,
                        embedding={
                            "model": incoming_model,
                            "dimension": incoming_dim,
                            "prefix_scheme": incoming_prefix_scheme,
                        },
                        chunking=incoming_chunker_cfg,
                        documents=canonical_docs,
                        document_count=live_stats.document_count,
                        chunk_count=live_stats.chunk_count,
                        change_reason="ingest",
                        source_run_id=ctx.run_id,
                    )
                except Exception as sync_exc:
                    if kb is not None:
                        try:
                            ctx.store.set_knowledge_base_sync_status(
                                kb["id"],
                                sync_status="needs_reconcile",
                                last_sync_error=str(sync_exc),
                            )
                        except Exception:
                            pass
                    raise KnowledgeBaseSyncError(
                        f"Vector data was written to '{eff_table_name}' "
                        f"({actual_docs if actual_docs is not None else 'unknown'} doc(s), "
                        f"{actual_chunks if actual_chunks is not None else 'unknown'} chunk(s)), "
                        f"but SQLite Knowledge Base metadata/revision update failed ({sync_exc}). "
                        "Run Reconcile before querying.",
                        kb_id=kb["id"] if kb else None,
                        collection_name=eff_table_name,
                        sync_error=str(sync_exc),
                        actual_document_count=actual_docs,
                        actual_chunk_count=actual_chunks,
                    ) from sync_exc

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

    # Query mode: incoming query embeddings exist (strictly read-only; frozen KBs allowed)
    if vectors and len(vectors) > 0:
        query_vector = vectors[0]
        if ctx.store:
            index_record = ctx.store.get_index_record_by_binding(
                "lancedb", canon_uri, eff_table_name
            )
            if index_record is None:
                fallback = ctx.store.get_index_record(eff_table_name)
                if fallback is not None and not fallback.get("uri"):
                    index_record = fallback
            validate_index_fingerprint(
                eff_table_name,
                index_record,
                embeddings_data.get("fingerprint") or {},
                query_dim=len(query_vector),
                ctx=ctx,
            )
        results = await store.query(query_vector, k=cfg.top_k, metric=cfg.metric)
        return {"context": results}

    return {"context": []}
