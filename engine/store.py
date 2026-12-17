"""SQLite run store — persists RUN and NODE_RUN records.

LangChain and LangGraph must NEVER be imported here (D8).
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import sqlite3
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from engine.contracts import CONTROL_BYPASSED_KEY, CONTROL_ROUTE_KEY, CONTROL_SKIPPED_KEY

logger = logging.getLogger(__name__)

_TRACE_PAYLOAD_MODES = frozenset({"full", "redacted", "off"})
_SAFE_TRACE_METADATA_KEYS = frozenset(
    {
        "id",
        "chunk_id",
        "asset_id",
        "collection_name",
        "index_name",
        "model",
        "provider",
        "provider_profile",
        "node_id",
        "node_type",
        "source_node",
        "source_port",
        "target_node",
        "target_port",
        CONTROL_ROUTE_KEY,
        CONTROL_SKIPPED_KEY,
        CONTROL_BYPASSED_KEY,
        "__bypass_port_map__",
        "role",
        "method",
        "mode",
        "status",
    }
)


def get_trace_payload_mode(explicit: str | None = None) -> str:
    """Resolve persisted trace payload verbosity (`full`, `redacted`, or `off`)."""
    raw = (
        explicit
        if explicit is not None
        else os.environ.get("RAGSHELL_STORE_TRACE_PAYLOADS", "full")
    )
    normalized = str(raw).strip().lower() or "full"
    if normalized not in _TRACE_PAYLOAD_MODES:
        raise ValueError(
            f"Invalid RAGSHELL_STORE_TRACE_PAYLOADS value '{raw}'; "
            "expected 'full', 'redacted', or 'off'."
        )
    return normalized


def _redact_string_value(text: str) -> dict[str, Any]:
    encoded = text.encode("utf-8", errors="replace")
    return {
        "__redacted__": True,
        "sha256": hashlib.sha256(encoded).hexdigest(),
        "bytes": len(encoded),
    }


def redact_trace_payload(value: Any, *, key_name: str | None = None) -> Any:
    """Recursively strip raw text payloads while retaining IDs, hashes, lengths, and metrics."""
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if isinstance(value, str):
        if key_name in _SAFE_TRACE_METADATA_KEYS and len(value) <= 256:
            return value
        return _redact_string_value(value)
    if isinstance(value, list):
        return [redact_trace_payload(item, key_name=key_name) for item in value]
    if isinstance(value, tuple):
        return [redact_trace_payload(item, key_name=key_name) for item in value]
    if isinstance(value, dict):
        return {str(k): redact_trace_payload(v, key_name=str(k)) for k, v in value.items()}
    return _redact_string_value(str(value))


def _serialize_trace_blob(
    payload: Any,
    *,
    mode: str,
    pre_json: str | None = None,
    decode_fallback: Any = None,
) -> str | None:
    """Serialize *payload* for persisted ``run`` / ``node_run`` traces honoring *mode*."""
    if mode == "off":
        return None
    if mode == "redacted":
        obj = payload
        if obj is None and pre_json:
            try:
                obj = json.loads(pre_json)
            except Exception:
                obj = decode_fallback
        if obj is None and decode_fallback is None:
            return None
        return json.dumps(redact_trace_payload(obj), separators=(",", ":"), default=str)
    if pre_json is not None:
        return pre_json
    if payload is None:
        return None
    return json.dumps(payload, separators=(",", ":"), default=str)


def _chunked(seq: list[str], size: int = 900) -> list[list[str]]:
    return [seq[idx : idx + size] for idx in range(0, len(seq), size)]


_NODE_RUN_COLS_DDL = """(
    id                           TEXT PRIMARY KEY,
    run_id                       TEXT NOT NULL REFERENCES run(id) ON DELETE CASCADE,
    node_id                      TEXT NOT NULL,
    cache_key                    TEXT,
    inputs                       TEXT,
    outputs                      TEXT,
    duration_ms                  REAL,
    error                        TEXT,
    iteration                    INTEGER NOT NULL DEFAULT 1,
    cache_hit                    INTEGER NOT NULL DEFAULT 0,
    original_duration_ms         REAL,
    prompt_tokens                INTEGER,
    completion_tokens            INTEGER,
    total_tokens                 INTEGER,
    tokens_partial               INTEGER NOT NULL DEFAULT 0,
    cost_usd                     REAL,
    cost_source                  TEXT,
    request_count                INTEGER NOT NULL DEFAULT 0,
    cached_original_cost_usd     REAL,
    cached_original_cost_source  TEXT
)"""

_NODE_RUN_INDEXES = """
CREATE INDEX IF NOT EXISTS idx_node_run_run_id ON node_run(run_id);
CREATE INDEX IF NOT EXISTS idx_node_run_run_iter ON node_run(run_id, iteration);
CREATE INDEX IF NOT EXISTS idx_node_run_run_node_iter ON node_run(run_id, node_id, iteration);
"""

_SCHEMA = (
    """
CREATE TABLE IF NOT EXISTS run (
    id                  TEXT PRIMARY KEY,
    workflow_id         TEXT,
    status              TEXT NOT NULL DEFAULT 'pending',
    started_at          TEXT,
    finished_at         TEXT,
    graph_snapshot      TEXT,
    variant_id          TEXT,
    compare_group_id    TEXT,
    request_fingerprint TEXT,
    wall_ms             REAL
);

CREATE TABLE IF NOT EXISTS node_run """
    + _NODE_RUN_COLS_DDL
    + """;

CREATE TABLE IF NOT EXISTS variant (
    id          TEXT PRIMARY KEY,
    workflow_id TEXT NOT NULL,
    name        TEXT NOT NULL,
    overrides   TEXT NOT NULL,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS wrapped_worker (
    id                  TEXT PRIMARY KEY,
    name                TEXT NOT NULL,
    repo_path           TEXT NOT NULL,
    command_json        TEXT NOT NULL,
    cwd                 TEXT,
    secret_refs_json    TEXT NOT NULL DEFAULT '[]',
    env_passthrough_json TEXT NOT NULL DEFAULT '[]',
    allow_proxy_env     INTEGER NOT NULL DEFAULT 0,
    manifest_json       TEXT NOT NULL,
    command_hash        TEXT NOT NULL,
    approved_hash       TEXT NOT NULL,
    cacheable           INTEGER NOT NULL DEFAULT 0,
    updated_at          TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workflow (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    graph       TEXT NOT NULL,
    mode        TEXT NOT NULL DEFAULT 'query',
    trust_level TEXT NOT NULL DEFAULT 'trusted',
    trust_hash  TEXT,
    updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS authorized_path (
    path_canon  TEXT PRIMARY KEY,
    kind        TEXT NOT NULL DEFAULT 'directory',
    added_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS provider_profile (
    id          TEXT PRIMARY KEY,
    provider    TEXT NOT NULL,
    base_url    TEXT,
    secret_ref  TEXT
);

CREATE TABLE IF NOT EXISTS index_record (
    id              TEXT PRIMARY KEY,
    workflow_id     TEXT,
    collection_name TEXT NOT NULL UNIQUE,
    embedder_model  TEXT NOT NULL,
    dimension       INTEGER NOT NULL,
    chunker_hash    TEXT NOT NULL,
    uri             TEXT,
    status          TEXT NOT NULL DEFAULT 'fresh',
    document_count  INTEGER DEFAULT 0,
    chunk_count     INTEGER DEFAULT 0,
    updated_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_node_run_run_id ON node_run(run_id);
CREATE INDEX IF NOT EXISTS idx_run_workflow_id ON run(workflow_id);
CREATE INDEX IF NOT EXISTS idx_workflow_updated_at ON workflow(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_index_record_updated_at ON index_record(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_variant_workflow_id ON variant(workflow_id);
"""
)

_POST_MIGRATION_INDEXES = """
CREATE INDEX IF NOT EXISTS idx_node_run_run_iter ON node_run(run_id, iteration);
CREATE INDEX IF NOT EXISTS idx_node_run_run_node_iter ON node_run(run_id, node_id, iteration);
CREATE INDEX IF NOT EXISTS idx_run_compare_group_id ON run(compare_group_id);
CREATE INDEX IF NOT EXISTS idx_run_started_at ON run(started_at DESC);
CREATE INDEX IF NOT EXISTS idx_run_status_started_at ON run(status, started_at DESC);
"""


class RunStore:
    """Synchronous SQLite store for run and per-node trace data.

    The store uses blocking I/O (stdlib ``sqlite3``).  For Phase 0 the
    CLI and tests run synchronously; async wrappers come in Phase 1
    with FastAPI.
    """

    def __init__(
        self,
        db_path: Path | str = ":memory:",
        *,
        default_lancedb_uri: Path | str | None = None,
        trace_payload_mode: str | None = None,
    ) -> None:
        self._lock = threading.RLock()
        self._db_path = str(db_path)
        self._default_lancedb_uri = default_lancedb_uri
        self._trace_payload_mode = trace_payload_mode
        db_str = self._db_path
        self._conn = sqlite3.connect(db_str, check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        is_memory = db_str == ":memory:" or db_str.startswith("file::memory:")
        self._is_memory = is_memory
        with self._lock:
            if not is_memory:
                self._conn.execute("PRAGMA journal_mode=WAL")
                self._conn.execute("PRAGMA synchronous=NORMAL")
                self._conn.execute("PRAGMA busy_timeout=5000")
                self._conn.execute("PRAGMA mmap_size=67108864")
            self._conn.execute("PRAGMA temp_store=MEMORY")
            self._conn.execute("PRAGMA cache_size=-16000")
            self._conn.executescript(_SCHEMA)
            self._migrate_schema()
            self._conn.executescript(_POST_MIGRATION_INDEXES)
            self._conn.execute("PRAGMA foreign_keys = ON")
            fk_violations = self._conn.execute("PRAGMA foreign_key_check").fetchall()
            if fk_violations:
                raise RuntimeError(
                    f"SQLite foreign_key_check failed with {len(fk_violations)} violation(s)."
                )

    def _create_pre_fk_backup(self) -> None:
        """Take a consistent backup before rebuilding node_run for foreign-key cascade."""
        if self._is_memory:
            return
        db_file = Path(self._db_path)
        if not db_file.exists():
            return
        bak_path = db_file.with_name(f"{db_file.name}.pre-fk.bak")
        if bak_path.exists():
            bak_path = db_file.with_name(f"{db_file.name}.pre-fk.{int(time.time())}.bak")
        if self._conn.in_transaction:
            self._conn.commit()
        bak_conn = sqlite3.connect(str(bak_path))
        try:
            self._conn.backup(bak_conn)
        finally:
            bak_conn.close()

    def _copy_legacy_node_run_rows(self) -> None:
        nr_cols = {r["name"] for r in self._conn.execute("PRAGMA table_info(node_run)").fetchall()}

        def _col_or_default(col: str, fallback: str) -> str:
            return col if col in nr_cols else fallback

        self._conn.execute(
            f"""
            INSERT INTO node_run_new (
                id, run_id, node_id, cache_key, inputs, outputs,
                duration_ms, error, iteration, cache_hit, original_duration_ms,
                prompt_tokens, completion_tokens, total_tokens, tokens_partial,
                cost_usd, cost_source, request_count,
                cached_original_cost_usd, cached_original_cost_source
            )
            SELECT
                id, run_id, node_id, cache_key, inputs, outputs,
                duration_ms, error,
                COALESCE(iteration, 1),
                COALESCE(cache_hit, 0),
                original_duration_ms,
                {_col_or_default("prompt_tokens", "NULL")},
                {_col_or_default("completion_tokens", "NULL")},
                {_col_or_default("total_tokens", "NULL")},
                {_col_or_default("tokens_partial", "0")},
                {_col_or_default("cost_usd", "NULL")},
                {_col_or_default("cost_source", "NULL")},
                {_col_or_default("request_count", "0")},
                {_col_or_default("cached_original_cost_usd", "NULL")},
                {_col_or_default("cached_original_cost_source", "NULL")}
            FROM node_run
            """
        )

    def _rebuild_node_run_with_cascade_if_needed(self) -> None:
        """Rebuild legacy `node_run` table cleanly when `ON DELETE CASCADE` is missing."""
        row = self._conn.execute(
            "SELECT sql FROM sqlite_master WHERE type='table' AND name='node_run'"
        ).fetchone()
        ddl = str(row["sql"] or "") if row else ""
        if "ON DELETE CASCADE" in ddl.upper():
            return

        self._create_pre_fk_backup()
        if self._conn.in_transaction:
            self._conn.commit()
        self._conn.execute("PRAGMA foreign_keys = OFF")
        self._conn.execute("BEGIN")
        try:
            orphan_row = self._conn.execute(
                "SELECT COUNT(*) AS cnt FROM node_run WHERE run_id NOT IN (SELECT id FROM run)"
            ).fetchone()
            orphan_count = int(orphan_row["cnt"]) if orphan_row else 0
            if orphan_count > 0:
                logger.warning(
                    "Cleaned %d orphaned node_run row(s) during SQLite FK cascade migration.",
                    orphan_count,
                )
                self._conn.execute("DELETE FROM node_run WHERE run_id NOT IN (SELECT id FROM run)")

            self._conn.execute(f"CREATE TABLE node_run_new {_NODE_RUN_COLS_DDL}")
            self._copy_legacy_node_run_rows()
            self._conn.execute("DROP TABLE node_run")
            self._conn.execute("ALTER TABLE node_run_new RENAME TO node_run")
            self._conn.executescript(_NODE_RUN_INDEXES)
            self._conn.commit()
        except Exception:
            if self._conn.in_transaction:
                self._conn.rollback()
            raise

    def _migrate_schema(self) -> None:
        """Idempotently add Phase 4 columns when opening legacy SQLite databases."""
        run_cols = {r["name"] for r in self._conn.execute("PRAGMA table_info(run)").fetchall()}
        if "variant_id" not in run_cols:
            self._conn.execute("ALTER TABLE run ADD COLUMN variant_id TEXT")
        if "compare_group_id" not in run_cols:
            self._conn.execute("ALTER TABLE run ADD COLUMN compare_group_id TEXT")
        if "request_fingerprint" not in run_cols:
            self._conn.execute("ALTER TABLE run ADD COLUMN request_fingerprint TEXT")
        if "wall_ms" not in run_cols:
            self._conn.execute("ALTER TABLE run ADD COLUMN wall_ms REAL")

        nr_cols = {r["name"] for r in self._conn.execute("PRAGMA table_info(node_run)").fetchall()}
        if "iteration" not in nr_cols:
            self._conn.execute(
                "ALTER TABLE node_run ADD COLUMN iteration INTEGER NOT NULL DEFAULT 1"
            )
        if "cache_hit" not in nr_cols:
            self._conn.execute(
                "ALTER TABLE node_run ADD COLUMN cache_hit INTEGER NOT NULL DEFAULT 0"
            )
        if "original_duration_ms" not in nr_cols:
            self._conn.execute("ALTER TABLE node_run ADD COLUMN original_duration_ms REAL")
        for col_name, col_ddl in (
            ("prompt_tokens", "INTEGER"),
            ("completion_tokens", "INTEGER"),
            ("total_tokens", "INTEGER"),
            ("tokens_partial", "INTEGER NOT NULL DEFAULT 0"),
            ("cost_usd", "REAL"),
            ("cost_source", "TEXT"),
            ("request_count", "INTEGER NOT NULL DEFAULT 0"),
            ("cached_original_cost_usd", "REAL"),
            ("cached_original_cost_source", "TEXT"),
        ):
            if col_name not in nr_cols:
                self._conn.execute(f"ALTER TABLE node_run ADD COLUMN {col_name} {col_ddl}")

        wf_cols = {r["name"] for r in self._conn.execute("PRAGMA table_info(workflow)").fetchall()}
        if "trust_level" not in wf_cols:
            self._conn.execute(
                "ALTER TABLE workflow ADD COLUMN trust_level TEXT NOT NULL DEFAULT 'trusted'"
            )
        if "trust_hash" not in wf_cols:
            self._conn.execute("ALTER TABLE workflow ADD COLUMN trust_hash TEXT")

        rows_needing_hash = self._conn.execute(
            "SELECT id, graph FROM workflow WHERE trust_hash IS NULL OR trust_hash = ''"
        ).fetchall()
        if rows_needing_hash:
            from engine.security import compute_workflow_trust_hash

            worker_rows = self._conn.execute(
                "SELECT id, command_hash FROM wrapped_worker"
            ).fetchall()
            worker_hashes = {str(r["id"]): str(r["command_hash"]) for r in worker_rows}
            for wf_row in rows_needing_hash:
                try:
                    graph_obj = json.loads(wf_row["graph"])
                    digest = compute_workflow_trust_hash(
                        graph_obj, worker_command_hashes=worker_hashes
                    )
                except Exception:
                    digest = ""
                self._conn.execute(
                    "UPDATE workflow SET trust_hash = ? WHERE id = ?",
                    (digest, wf_row["id"]),
                )

        idx_cols = {
            r["name"] for r in self._conn.execute("PRAGMA table_info(index_record)").fetchall()
        }
        if "uri" not in idx_cols:
            self._conn.execute("ALTER TABLE index_record ADD COLUMN uri TEXT")
            canon_default_uri = str(
                Path(self._default_lancedb_uri or ".ragshell/lancedb").expanduser().resolve()
            )
            self._conn.execute(
                "UPDATE index_record SET uri = ?, status = 'legacy' WHERE uri IS NULL OR uri = ''",
                (canon_default_uri,),
            )

        ww_cols = {
            r["name"] for r in self._conn.execute("PRAGMA table_info(wrapped_worker)").fetchall()
        }
        if "env_passthrough_json" not in ww_cols:
            self._conn.execute(
                "ALTER TABLE wrapped_worker ADD COLUMN env_passthrough_json "
                "TEXT NOT NULL DEFAULT '[]'"
            )
        if "allow_proxy_env" not in ww_cols:
            self._conn.execute(
                "ALTER TABLE wrapped_worker ADD COLUMN allow_proxy_env INTEGER NOT NULL DEFAULT 0"
            )
        self._conn.commit()
        self._rebuild_node_run_with_cascade_if_needed()

    # -- Run lifecycle ---------------------------------------------------------

    def create_run(
        self,
        run_id: str,
        graph_snapshot: dict[str, Any],
        workflow_id: str | None = None,
        *,
        variant_id: str | None = None,
        compare_group_id: str | None = None,
        request_fingerprint: str | None = None,
    ) -> None:
        mode = get_trace_payload_mode(self._trace_payload_mode)
        snapshot_blob = _serialize_trace_blob(graph_snapshot, mode=mode)
        with self._lock:
            self._conn.execute(
                "INSERT INTO run "
                "(id, workflow_id, status, started_at, graph_snapshot, variant_id, "
                "compare_group_id, request_fingerprint) "
                "VALUES (?, ?, 'running', ?, ?, ?, ?, ?)",
                (
                    run_id,
                    workflow_id,
                    datetime.now(timezone.utc).isoformat(),
                    snapshot_blob,
                    variant_id,
                    compare_group_id,
                    request_fingerprint,
                ),
            )
            self._conn.commit()

    def finish_run(
        self,
        run_id: str,
        status: str = "finished",
        *,
        wall_ms: float | None = None,
    ) -> None:
        with self._lock:
            now_iso = datetime.now(timezone.utc).isoformat()
            if wall_ms is None:
                self._conn.execute(
                    "UPDATE run SET status = ?, finished_at = ? WHERE id = ?",
                    (status, now_iso, run_id),
                )
            else:
                self._conn.execute(
                    "UPDATE run SET status = ?, finished_at = ?, wall_ms = ? WHERE id = ?",
                    (status, now_iso, float(wall_ms), run_id),
                )
            self._conn.commit()

    def get_run(self, run_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute("SELECT * FROM run WHERE id = ?", (run_id,)).fetchone()
            return dict(row) if row else None

    # -- NODE_RUN records ------------------------------------------------------

    def write_node_run(
        self,
        *,
        node_run_id: str,
        run_id: str,
        node_id: str,
        cache_key: str,
        inputs: dict[str, Any],
        outputs: dict[str, Any] | None = None,
        duration_ms: float | None = None,
        error: str | None = None,
        iteration: int = 1,
        cache_hit: bool = False,
        original_duration_ms: float | None = None,
        inputs_json: str | None = None,
        outputs_json: str | None = None,
        prompt_tokens: int | None = None,
        completion_tokens: int | None = None,
        total_tokens: int | None = None,
        tokens_partial: bool = False,
        cost_usd: float | None = None,
        cost_source: str | None = None,
        request_count: int = 0,
        cached_original_cost_usd: float | None = None,
        cached_original_cost_source: str | None = None,
    ) -> None:
        """Write (or upsert) a NODE_RUN record honoring RAGSHELL_STORE_TRACE_PAYLOADS."""
        mode = get_trace_payload_mode(self._trace_payload_mode)
        in_blob = _serialize_trace_blob(
            inputs, mode=mode, pre_json=inputs_json, decode_fallback={}
        )
        out_blob = _serialize_trace_blob(
            outputs, mode=mode, pre_json=outputs_json, decode_fallback=None
        )
        with self._lock:
            self._conn.execute(
                "INSERT OR REPLACE INTO node_run "
                "(id, run_id, node_id, cache_key, inputs, outputs, duration_ms, error, "
                "iteration, cache_hit, original_duration_ms, prompt_tokens, completion_tokens, "
                "total_tokens, tokens_partial, cost_usd, cost_source, request_count, "
                "cached_original_cost_usd, cached_original_cost_source) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    node_run_id,
                    run_id,
                    node_id,
                    cache_key,
                    in_blob,
                    out_blob,
                    duration_ms,
                    error,
                    max(1, int(iteration)),
                    1 if cache_hit else 0,
                    original_duration_ms,
                    prompt_tokens,
                    completion_tokens,
                    total_tokens,
                    1 if tokens_partial else 0,
                    cost_usd,
                    cost_source,
                    max(0, int(request_count)),
                    cached_original_cost_usd,
                    cached_original_cost_source,
                ),
            )
            self._conn.commit()

    def get_runs_by_compare_group(self, compare_group_id: str) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM run WHERE compare_group_id = ? ORDER BY rowid",
                (compare_group_id,),
            ).fetchall()
            return [dict(r) for r in rows]

    def get_node_runs(self, run_id: str) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM node_run WHERE run_id = ? ORDER BY rowid", (run_id,)
            ).fetchall()
            return [dict(r) for r in rows]

    def recover_stale_runs(self, active_run_ids: set[str] | None = None) -> int:
        """Mark stale `running` or `pending` runs left by prior crashes as `interrupted`."""
        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            rows = self._conn.execute(
                "SELECT id FROM run WHERE status IN ('running', 'pending')"
            ).fetchall()
            skip = active_run_ids or set()
            stale_ids = [str(r["id"]) for r in rows if str(r["id"]) not in skip]
            if not stale_ids:
                return 0
            placeholders = ",".join("?" for _ in stale_ids)
            cur = self._conn.execute(
                f"UPDATE run SET status = 'interrupted', finished_at = COALESCE(finished_at, ?) "
                f"WHERE id IN ({placeholders})",
                (now, *stale_ids),
            )
            self._conn.commit()
            return int(cur.rowcount)

    def list_runs(
        self,
        *,
        limit: int = 100,
        offset: int = 0,
        status: str | None = None,
    ) -> list[dict[str, Any]]:
        """List stored runs newest-first with child counts and estimated payload sizes."""
        safe_limit = max(1, min(int(limit), 500))
        safe_offset = max(0, int(offset))
        sql = (
            "SELECT id, workflow_id, status, started_at, finished_at, "
            "variant_id, compare_group_id, "
            "LENGTH(COALESCE(graph_snapshot, '')) AS snap_bytes "
            "FROM run "
        )
        params: list[Any] = []
        if status:
            sql += "WHERE status = ? "
            params.append(status)
        sql += "ORDER BY started_at DESC, rowid DESC LIMIT ? OFFSET ?"
        params.extend([safe_limit, safe_offset])
        with self._lock:
            rows = self._conn.execute(sql, params).fetchall()
            if not rows:
                return []
            run_ids = [str(r["id"]) for r in rows]
            placeholders = ",".join("?" for _ in run_ids)
            stat_rows = self._conn.execute(
                f"SELECT run_id, COUNT(*) AS node_run_count, "
                f"COALESCE(SUM(LENGTH(COALESCE(inputs, '')) + "
                f"LENGTH(COALESCE(outputs, ''))), 0) AS nr_bytes "
                f"FROM node_run WHERE run_id IN ({placeholders}) GROUP BY run_id",
                run_ids,
            ).fetchall()
            stats = {str(sr["run_id"]): sr for sr in stat_rows}
            out: list[dict[str, Any]] = []
            for r in rows:
                rid = str(r["id"])
                sr = stats.get(rid)
                nr_cnt = int(sr["node_run_count"]) if sr else 0
                nr_bytes = int(sr["nr_bytes"]) if sr else 0
                out.append(
                    {
                        "id": rid,
                        "workflow_id": r["workflow_id"],
                        "status": r["status"],
                        "started_at": r["started_at"],
                        "finished_at": r["finished_at"],
                        "variant_id": r["variant_id"],
                        "compare_group_id": r["compare_group_id"],
                        "node_run_count": nr_cnt,
                        "payload_bytes": int(r["snap_bytes"] or 0) + nr_bytes,
                    }
                )
            return out

    def delete_run(self, run_id: str) -> dict[str, Any]:
        """Delete a run cleanly; compare-group members delete the entire group atomically."""
        with self._lock:
            row = self._conn.execute(
                "SELECT id, compare_group_id FROM run WHERE id = ?", (run_id,)
            ).fetchone()
            if not row:
                return {"deleted": False, "run_ids": [], "compare_group_id": None}
            cg_id = row["compare_group_id"]
            if cg_id:
                group_rows = self._conn.execute(
                    "SELECT id FROM run WHERE compare_group_id = ?", (cg_id,)
                ).fetchall()
                deleted_ids = [str(r["id"]) for r in group_rows]
                self._conn.execute("DELETE FROM run WHERE compare_group_id = ?", (cg_id,))
            else:
                deleted_ids = [str(row["id"])]
                self._conn.execute("DELETE FROM run WHERE id = ?", (run_id,))
            self._conn.commit()
            return {
                "deleted": True,
                "run_ids": deleted_ids,
                "compare_group_id": str(cg_id) if cg_id else None,
            }

    def purge_runs(
        self,
        *,
        older_than_days: float | None = None,
        keep_latest: int | None = None,
        status: str | None = None,
        exclude_run_ids: set[str] | None = None,
        dry_run: bool = True,
    ) -> dict[str, Any]:
        """Preview (`dry_run=True`) or delete stored runs and cascading `node_run` rows."""
        with self._lock:
            all_rows = self._conn.execute(
                "SELECT id, status, started_at, compare_group_id "
                "FROM run ORDER BY started_at DESC, rowid DESC"
            ).fetchall()

            excluded = set(exclude_run_ids or ())
            # Protect active running/pending runs and their compare-group siblings
            protected_groups = {
                str(r["compare_group_id"])
                for r in all_rows
                if r["compare_group_id"]
                and (r["id"] in excluded or r["status"] in ("running", "pending"))
            }

            if keep_latest is not None and int(keep_latest) > 0:
                kept_rows = all_rows[: int(keep_latest)]
                for kr in kept_rows:
                    excluded.add(str(kr["id"]))
                    if kr["compare_group_id"]:
                        protected_groups.add(str(kr["compare_group_id"]))

            cutoff: datetime | None = None
            if older_than_days is not None and older_than_days >= 0:
                cutoff = datetime.now(timezone.utc) - timedelta(days=float(older_than_days))

            candidate_id_set: set[str] = set()
            candidate_groups: set[str] = set()
            for r in all_rows:
                rid = str(r["id"])
                cg_id = str(r["compare_group_id"]) if r["compare_group_id"] else None
                if rid in excluded or r["status"] in ("running", "pending"):
                    continue
                if cg_id and cg_id in protected_groups:
                    continue
                if status and r["status"] != status:
                    continue
                if cutoff is not None:
                    started_raw = r["started_at"]
                    if not started_raw:
                        continue
                    try:
                        iso_str = str(started_raw).replace("Z", "+00:00")
                        started_dt = datetime.fromisoformat(iso_str)
                        if started_dt.tzinfo is None:
                            started_dt = started_dt.replace(tzinfo=timezone.utc)
                    except ValueError:
                        continue
                    if started_dt >= cutoff:
                        continue
                candidate_id_set.add(rid)
                if cg_id:
                    candidate_groups.add(cg_id)

            # Expand candidate selection across any selected compare group so pairs stay intact
            final_ids = [
                str(r["id"])
                for r in all_rows
                if (
                    str(r["id"]) in candidate_id_set
                    or (r["compare_group_id"] and str(r["compare_group_id"]) in candidate_groups)
                )
                and str(r["id"]) not in excluded
                and r["status"] not in ("running", "pending")
                and not (r["compare_group_id"] and str(r["compare_group_id"]) in protected_groups)
            ]

            total_nr = 0
            total_bytes = 0
            if final_ids:
                for batch in _chunked(final_ids):
                    placeholders = ",".join("?" for _ in batch)
                    nr_stat = self._conn.execute(
                        f"SELECT COUNT(*) AS cnt, COALESCE(SUM(LENGTH(COALESCE(inputs, '')) + "
                        f"LENGTH(COALESCE(outputs, ''))), 0) AS nr_bytes "
                        f"FROM node_run WHERE run_id IN ({placeholders})",
                        batch,
                    ).fetchone()
                    snap_stat = self._conn.execute(
                        f"SELECT COALESCE(SUM(LENGTH(COALESCE(graph_snapshot, ''))), 0) "
                        f"AS snap_bytes FROM run WHERE id IN ({placeholders})",
                        batch,
                    ).fetchone()
                    if nr_stat:
                        total_nr += int(nr_stat["cnt"] or 0)
                        total_bytes += int(nr_stat["nr_bytes"] or 0)
                    if snap_stat:
                        total_bytes += int(snap_stat["snap_bytes"] or 0)

            if dry_run or not final_ids:
                return {
                    "dry_run": bool(dry_run),
                    "candidate_count": len(final_ids),
                    "candidate_run_ids": final_ids,
                    "node_run_count": total_nr,
                    "estimated_bytes": total_bytes,
                    "deleted_count": 0,
                    "deleted_run_ids": [],
                }

            for batch in _chunked(final_ids):
                placeholders = ",".join("?" for _ in batch)
                self._conn.execute(f"DELETE FROM run WHERE id IN ({placeholders})", batch)
            self._conn.commit()
            return {
                "dry_run": False,
                "candidate_count": len(final_ids),
                "candidate_run_ids": final_ids,
                "node_run_count": total_nr,
                "estimated_bytes": total_bytes,
                "deleted_count": len(final_ids),
                "deleted_run_ids": final_ids,
            }

    def apply_retention_policy(self) -> list[str]:
        """Apply optional automatic retention if opted in via env vars; OFF by default."""
        raw_days = (os.environ.get("RAGSHELL_RETENTION_DAYS") or "").strip()
        raw_max = (os.environ.get("RAGSHELL_MAX_RUNS") or "").strip()

        older_than_days: float | None = None
        keep_latest: int | None = None
        if raw_days:
            try:
                val = float(raw_days)
                if val > 0:
                    older_than_days = val
            except ValueError:
                logger.warning("Ignoring invalid RAGSHELL_RETENTION_DAYS=%r", raw_days)
        if raw_max:
            try:
                val_int = int(raw_max)
                if val_int > 0:
                    keep_latest = val_int
            except ValueError:
                logger.warning("Ignoring invalid RAGSHELL_MAX_RUNS=%r", raw_max)

        if older_than_days is None and keep_latest is None:
            return []

        pruned_ids: list[str] = []
        if older_than_days is not None:
            res_days = self.purge_runs(older_than_days=older_than_days, dry_run=False)
            pruned_ids.extend(res_days["deleted_run_ids"])
        if keep_latest is not None:
            res_max = self.purge_runs(keep_latest=keep_latest, dry_run=False)
            pruned_ids.extend(res_max["deleted_run_ids"])

        if pruned_ids:
            logger.info("Retention pruned %d run(s): %s", len(pruned_ids), pruned_ids)
        return pruned_ids

    # -- Workflow CRUD ---------------------------------------------------------

    def save_workflow(
        self,
        workflow_id: str,
        name: str,
        graph: dict[str, Any],
        mode: str = "query",
        *,
        trust_level: str = "trusted",
        trust_hash: str | None = None,
    ) -> dict[str, Any]:
        """Create or update a workflow."""
        from engine.security import TRUSTED, UNTRUSTED, compute_workflow_trust_hash

        now = datetime.now(timezone.utc).isoformat()
        eff_trust = trust_level if trust_level in (TRUSTED, UNTRUSTED) else UNTRUSTED
        eff_hash = trust_hash
        with self._lock:
            if eff_hash is None:
                worker_rows = self._conn.execute(
                    "SELECT id, command_hash FROM wrapped_worker"
                ).fetchall()
                worker_hashes = {str(r["id"]): str(r["command_hash"]) for r in worker_rows}
                eff_hash = compute_workflow_trust_hash(graph, worker_command_hashes=worker_hashes)

            self._conn.execute(
                "INSERT OR REPLACE INTO workflow "
                "(id, name, graph, mode, trust_level, trust_hash, updated_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?)",
                (
                    workflow_id,
                    name,
                    json.dumps(graph, separators=(",", ":")),
                    mode,
                    eff_trust,
                    eff_hash,
                    now,
                ),
            )
            self._conn.commit()
            return {
                "id": workflow_id,
                "name": name,
                "mode": mode,
                "trust_level": eff_trust,
                "trust_hash": eff_hash,
                "updated_at": now,
            }

    def set_workflow_trust(self, workflow_id: str, trust_level: str, trust_hash: str) -> bool:
        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            cur = self._conn.execute(
                "UPDATE workflow SET trust_level = ?, trust_hash = ?, updated_at = ? WHERE id = ?",
                (trust_level, trust_hash, now, workflow_id),
            )
            self._conn.commit()
            return cur.rowcount > 0

    def get_workflow(self, workflow_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM workflow WHERE id = ?", (workflow_id,)
            ).fetchone()
            if not row:
                return None
            data = dict(row)
            data["graph"] = json.loads(data["graph"])
            return data

    def get_workflow_trust_meta(self, workflow_id: str) -> dict[str, Any] | None:
        """Return lightweight trust metadata without decoding stored workflow graph JSON."""
        with self._lock:
            row = self._conn.execute(
                "SELECT id, trust_level, trust_hash FROM workflow WHERE id = ?",
                (workflow_id,),
            ).fetchone()
            return dict(row) if row else None

    def list_workflows(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT id, name, mode, trust_level, trust_hash, updated_at "
                "FROM workflow ORDER BY updated_at DESC"
            ).fetchall()
            return [dict(r) for r in rows]

    def rename_workflow(self, workflow_id: str, name: str) -> dict[str, Any] | None:
        """Update only a workflow's display name cleanly without altering trust metadata."""
        clean_name = " ".join(name.split())
        if not clean_name:
            raise ValueError("Workflow name cannot be empty.")
        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            row = self._conn.execute(
                "SELECT id, graph, mode, trust_level, trust_hash FROM workflow WHERE id = ?",
                (workflow_id,),
            ).fetchone()
            if not row:
                return None
            try:
                graph_obj = json.loads(row["graph"])
                if isinstance(graph_obj, dict):
                    graph_obj["name"] = clean_name
                    next_graph_json = json.dumps(graph_obj, separators=(",", ":"))
                else:
                    next_graph_json = str(row["graph"])
            except Exception:
                next_graph_json = str(row["graph"])
            self._conn.execute(
                "UPDATE workflow SET name = ?, graph = ?, updated_at = ? WHERE id = ?",
                (clean_name, next_graph_json, now, workflow_id),
            )
            self._conn.commit()
            return {
                "id": str(row["id"]),
                "name": clean_name,
                "mode": str(row["mode"]),
                "trust_level": str(row["trust_level"]),
                "trust_hash": row["trust_hash"],
                "updated_at": now,
            }

    def delete_workflow(self, workflow_id: str) -> bool:
        with self._lock:
            cur = self._conn.execute("DELETE FROM workflow WHERE id = ?", (workflow_id,))
            self._conn.commit()
            return cur.rowcount > 0

    # -- Authorized Local Filesystem Roots (Batch 0 / 1b) ----------------------

    def save_authorized_path(self, path_canon: str, kind: str = "directory") -> dict[str, Any]:
        now = datetime.now(timezone.utc).isoformat()
        eff_kind = kind if kind in ("directory", "file") else "directory"
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO authorized_path (path_canon, kind, added_at)
                VALUES (?, ?, ?)
                ON CONFLICT(path_canon) DO UPDATE SET
                    kind = excluded.kind,
                    added_at = excluded.added_at
                """,
                (path_canon, eff_kind, now),
            )
            self._conn.commit()
            return {"path_canon": path_canon, "kind": eff_kind, "added_at": now}

    def list_authorized_paths(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT path_canon, kind, added_at FROM authorized_path ORDER BY added_at DESC"
            ).fetchall()
            return [dict(r) for r in rows]

    # -- Provider Profile CRUD -------------------------------------------------

    def save_provider_profile(
        self,
        profile_id: str,
        provider: str,
        base_url: str | None = None,
        secret_ref: str | None = None,
    ) -> None:
        with self._lock:
            self._conn.execute(
                "INSERT OR REPLACE INTO provider_profile (id, provider, base_url, secret_ref) "
                "VALUES (?, ?, ?, ?)",
                (profile_id, provider, base_url, secret_ref),
            )
            self._conn.commit()

    def get_provider_profile(self, profile_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM provider_profile WHERE id = ?", (profile_id,)
            ).fetchone()
            return dict(row) if row else None

    def list_provider_profiles(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute("SELECT * FROM provider_profile ORDER BY id").fetchall()
            return [dict(r) for r in rows]

    def delete_provider_profile(self, profile_id: str) -> bool:
        with self._lock:
            cur = self._conn.execute("DELETE FROM provider_profile WHERE id = ?", (profile_id,))
            self._conn.commit()
            return cur.rowcount > 0

    # -- Index Fingerprint & Stale Tracking (D10, Hard Rule 7) -----------------

    def save_index_record(
        self,
        collection_name: str,
        embedder_model: str,
        dimension: int,
        chunker_hash: str,
        workflow_id: str | None = None,
        status: str = "fresh",
        document_count: int = 0,
        chunk_count: int = 0,
        record_id: str | None = None,
        uri: str | None = None,
    ) -> None:
        rec_id = record_id or collection_name
        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO index_record (
                    id, workflow_id, collection_name, embedder_model, dimension,
                    chunker_hash, uri, status, document_count, chunk_count, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(collection_name) DO UPDATE SET
                    embedder_model=excluded.embedder_model,
                    dimension=excluded.dimension,
                    chunker_hash=excluded.chunker_hash,
                    uri=COALESCE(excluded.uri, index_record.uri),
                    status=excluded.status,
                    document_count=excluded.document_count,
                    chunk_count=excluded.chunk_count,
                    updated_at=excluded.updated_at
                """,
                (
                    rec_id,
                    workflow_id,
                    collection_name,
                    embedder_model,
                    dimension,
                    chunker_hash,
                    uri,
                    status,
                    document_count,
                    chunk_count,
                    now,
                ),
            )
            self._conn.commit()

    def get_index_record(self, collection_name: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM index_record WHERE collection_name = ?", (collection_name,)
            ).fetchone()
            return dict(row) if row else None

    def list_index_records(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM index_record ORDER BY updated_at DESC"
            ).fetchall()
            return [dict(r) for r in rows]

    def update_index_status(self, collection_name: str, status: str) -> bool:
        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            cur = self._conn.execute(
                "UPDATE index_record SET status = ?, updated_at = ? WHERE collection_name = ?",
                (status, now, collection_name),
            )
            self._conn.commit()
            return cur.rowcount > 0

    def delete_index_record(self, collection_name: str) -> bool:
        with self._lock:
            cur = self._conn.execute(
                "DELETE FROM index_record WHERE collection_name = ?", (collection_name,)
            )
            self._conn.commit()
            return cur.rowcount > 0

    # -- Wrapped Worker CRUD (Phase 4 Milestone 2a) ----------------------------

    def save_wrapped_worker(
        self,
        *,
        worker_id: str,
        name: str,
        repo_path: str,
        command: list[str],
        cwd: str | None,
        secret_refs: list[str],
        manifest: dict[str, Any],
        command_hash: str,
        approved_hash: str | None,
        cacheable: bool = False,
        env_passthrough: list[str] | None = None,
        allow_proxy_env: bool = False,
    ) -> dict[str, Any]:
        now = datetime.now(timezone.utc).isoformat()
        clean_passthrough = [str(v).strip() for v in (env_passthrough or []) if str(v).strip()]
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO wrapped_worker (
                    id, name, repo_path, command_json, cwd, secret_refs_json,
                    env_passthrough_json, allow_proxy_env,
                    manifest_json, command_hash, approved_hash, cacheable, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    name=excluded.name,
                    repo_path=excluded.repo_path,
                    command_json=excluded.command_json,
                    cwd=excluded.cwd,
                    secret_refs_json=excluded.secret_refs_json,
                    env_passthrough_json=excluded.env_passthrough_json,
                    allow_proxy_env=excluded.allow_proxy_env,
                    manifest_json=excluded.manifest_json,
                    command_hash=excluded.command_hash,
                    approved_hash=excluded.approved_hash,
                    cacheable=excluded.cacheable,
                    updated_at=excluded.updated_at
                """,
                (
                    worker_id,
                    name,
                    repo_path,
                    json.dumps(command, separators=(",", ":")),
                    cwd,
                    json.dumps(secret_refs, separators=(",", ":")),
                    json.dumps(clean_passthrough, separators=(",", ":")),
                    1 if allow_proxy_env else 0,
                    json.dumps(manifest, separators=(",", ":")),
                    command_hash,
                    approved_hash or "",
                    1 if cacheable else 0,
                    now,
                ),
            )
            self._conn.commit()
            row = self._conn.execute(
                "SELECT * FROM wrapped_worker WHERE id = ?", (worker_id,)
            ).fetchone()
            return self._decode_wrapped_worker_row(row)

    @staticmethod
    def _decode_wrapped_worker_row(row: sqlite3.Row) -> dict[str, Any]:
        data = dict(row)
        data["command"] = json.loads(data.pop("command_json"))
        data["secret_refs"] = json.loads(data.pop("secret_refs_json"))
        data["env_passthrough"] = json.loads(data.pop("env_passthrough_json", "[]") or "[]")
        data["allow_proxy_env"] = bool(data.get("allow_proxy_env", 0))
        data["manifest"] = json.loads(data.pop("manifest_json"))
        data["cacheable"] = bool(data.get("cacheable", 0))
        if data.get("approved_hash") == "":
            data["approved_hash"] = None
        return data

    def get_wrapped_worker(self, worker_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM wrapped_worker WHERE id = ?", (worker_id,)
            ).fetchone()
            return self._decode_wrapped_worker_row(row) if row else None

    def list_wrapped_workers(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM wrapped_worker ORDER BY updated_at DESC"
            ).fetchall()
            return [self._decode_wrapped_worker_row(r) for r in rows]

    def delete_wrapped_worker(self, worker_id: str) -> bool:
        with self._lock:
            cur = self._conn.execute("DELETE FROM wrapped_worker WHERE id = ?", (worker_id,))
            self._conn.commit()
            return cur.rowcount > 0

    def close(self) -> None:
        with self._lock:
            self._conn.close()
