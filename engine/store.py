"""SQLite run store — persists RUN and NODE_RUN records.

LangChain and LangGraph must NEVER be imported here (D8).
"""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import math
import os
import sqlite3
import threading
import time
import uuid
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
        # Non-text evidence coordinates & context-only token diagnostics (safe in redacted mode)
        "source_spans",
        "page",
        "start_char",
        "end_char",
        "start_ms",
        "end_ms",
        "frame_idx",
        "context_tokens",
        "context_char_count",
        "context_chunk_count",
        "context_token_source",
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


def redact_trace_payload(
    value: Any,
    *,
    key_name: str | None = None,
    _depth: int = 0,
    _max_depth: int = 32,
) -> Any:
    """Recursively strip raw text payloads while retaining IDs, hashes, lengths, and metrics."""
    if _depth >= _max_depth:
        return {"__redacted__": True, "reason": "max_depth"}
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if isinstance(value, str):
        if key_name in _SAFE_TRACE_METADATA_KEYS and len(value) <= 256:
            return value
        return _redact_string_value(value)
    if isinstance(value, (list, tuple)):
        return [
            redact_trace_payload(item, key_name=None, _depth=_depth + 1, _max_depth=_max_depth)
            for item in value
        ]
    if isinstance(value, dict):
        return {
            str(k): redact_trace_payload(
                v, key_name=str(k), _depth=_depth + 1, _max_depth=_max_depth
            )
            for k, v in value.items()
        }
    return _redact_string_value(str(value))


_OMIT_VECTOR_MIN_LEN = 16


def _is_numeric_vector(value: Any) -> bool:
    if not isinstance(value, (list, tuple)) or len(value) < _OMIT_VECTOR_MIN_LEN:
        return False
    sample = value if len(value) <= 4096 else (*value[:8], value[len(value) // 2], *value[-8:])
    return all(isinstance(x, (int, float)) and not isinstance(x, bool) for x in sample)


def _omit_vectors_from_trace(value: Any, *, _depth: int = 0, _max_depth: int = 32) -> Any:
    """Replace bulky embedding float arrays with lightweight summaries in persisted traces."""
    if _depth >= _max_depth:
        return value
    if isinstance(value, dict):
        out: dict[str, Any] = {}
        for k, v in value.items():
            ks = str(k)
            if ks == "vector" and _is_numeric_vector(v):
                out[ks] = {"__vector_omitted__": True, "dimension": len(v)}
            elif (
                ks == "vectors" and isinstance(v, (list, tuple)) and v and _is_numeric_vector(v[0])
            ):
                out[ks] = {
                    "__vectors_omitted__": True,
                    "count": len(v),
                    "dimension": len(v[0]),
                }
            else:
                out[ks] = _omit_vectors_from_trace(v, _depth=_depth + 1, _max_depth=_max_depth)
        return out
    if isinstance(value, (list, tuple)):
        return [
            _omit_vectors_from_trace(item, _depth=_depth + 1, _max_depth=_max_depth)
            for item in value
        ]
    return value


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
        return json.dumps(
            redact_trace_payload(_omit_vectors_from_trace(obj)),
            separators=(",", ":"),
            default=str,
        )
    if pre_json is not None and '"vector"' not in pre_json and '"vectors"' not in pre_json:
        return pre_json
    obj = payload
    if obj is None and pre_json is not None:
        try:
            obj = json.loads(pre_json)
        except Exception:
            return pre_json
    if obj is None:
        return None
    return json.dumps(_omit_vectors_from_trace(obj), separators=(",", ":"), default=str)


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
    prefix_scheme   TEXT NOT NULL DEFAULT '',
    backend         TEXT NOT NULL DEFAULT 'lancedb',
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

CREATE TABLE IF NOT EXISTS knowledge_base (
    id                     TEXT PRIMARY KEY,
    display_name           TEXT NOT NULL,
    description            TEXT NOT NULL DEFAULT '',
    backend                TEXT NOT NULL DEFAULT 'lancedb',
    uri                    TEXT NOT NULL,
    collection_name        TEXT NOT NULL,
    created_by_pipeline_id TEXT,
    active_revision        INTEGER NOT NULL DEFAULT 0,
    frozen                 INTEGER NOT NULL DEFAULT 0,
    sync_status            TEXT NOT NULL DEFAULT 'ok',
    last_sync_error        TEXT,
    created_at             TEXT NOT NULL,
    updated_at             TEXT NOT NULL,
    UNIQUE(backend, uri, collection_name)
);

CREATE TABLE IF NOT EXISTS knowledge_base_revision (
    kb_id                  TEXT NOT NULL REFERENCES knowledge_base(id) ON DELETE CASCADE,
    revision               INTEGER NOT NULL,
    manifest_hash          TEXT NOT NULL,
    ingestion_pipeline_id  TEXT,
    embedding_json         TEXT NOT NULL,
    chunking_json          TEXT NOT NULL,
    documents_json         TEXT NOT NULL,
    document_count         INTEGER NOT NULL DEFAULT 0,
    chunk_count            INTEGER NOT NULL DEFAULT 0,
    change_reason          TEXT NOT NULL DEFAULT 'ingest',
    source_run_id          TEXT,
    created_at             TEXT NOT NULL,
    PRIMARY KEY (kb_id, revision)
);
CREATE INDEX IF NOT EXISTS idx_kb_rev_hash ON knowledge_base_revision(manifest_hash);
CREATE INDEX IF NOT EXISTS idx_kb_updated_at ON knowledge_base(updated_at DESC);

CREATE TABLE IF NOT EXISTS workflow_comparison (
    id                        TEXT PRIMARY KEY,
    workflow_a_ref            TEXT NOT NULL,
    workflow_b_ref            TEXT NOT NULL,
    name_a                    TEXT NOT NULL,
    name_b                    TEXT NOT NULL,
    graph_a_json              TEXT NOT NULL,
    graph_b_json              TEXT NOT NULL,
    graph_a_hash              TEXT NOT NULL,
    graph_b_hash              TEXT NOT NULL,
    template_a_version        TEXT,
    template_b_version        TEXT,
    protocol_json             TEXT NOT NULL,
    protocol_hash             TEXT NOT NULL,
    index_snapshots_json      TEXT NOT NULL,
    snapshot_manifest_hash    TEXT NOT NULL,
    cases_input_hash          TEXT NOT NULL,
    scoring_version           TEXT NOT NULL,
    alignment_version         TEXT NOT NULL,
    judge_config_json         TEXT,
    judge_prompt_version      TEXT,
    judge_schema_version      TEXT,
    client_request_id         TEXT UNIQUE,
    request_fingerprint       TEXT,
    status                    TEXT NOT NULL DEFAULT 'queued',
    index_compatibility       TEXT NOT NULL DEFAULT 'unknown',
    corpus_snapshot_consistent INTEGER NOT NULL DEFAULT 0,
    corpus_snapshot_state     TEXT NOT NULL DEFAULT 'unverified',
    snapshot_policy           TEXT NOT NULL DEFAULT 'warn_and_qualify',
    has_side_effects          INTEGER NOT NULL DEFAULT 0,
    alignment_json            TEXT,
    summary_json              TEXT,
    error                     TEXT,
    created_at                TEXT NOT NULL,
    finished_at               TEXT
);

CREATE TABLE IF NOT EXISTS workflow_comparison_case (
    id                    TEXT PRIMARY KEY,
    comparison_id         TEXT NOT NULL REFERENCES workflow_comparison(id) ON DELETE CASCADE,
    case_index            INTEGER NOT NULL,
    query                 TEXT NOT NULL,
    expected_answer       TEXT,
    status                TEXT NOT NULL DEFAULT 'pending',
    deterministic_a_json  TEXT,
    deterministic_b_json  TEXT,
    judge_json            TEXT,
    operational_a_json    TEXT,
    operational_b_json    TEXT,
    error                 TEXT
);

CREATE TABLE IF NOT EXISTS workflow_comparison_trial (
    id               TEXT PRIMARY KEY,
    comparison_id    TEXT NOT NULL REFERENCES workflow_comparison(id) ON DELETE CASCADE,
    case_id          TEXT NOT NULL REFERENCES workflow_comparison_case(id) ON DELETE CASCADE,
    case_index       INTEGER NOT NULL,
    trial_index      INTEGER NOT NULL,
    side             TEXT NOT NULL,
    execution_order  TEXT NOT NULL,
    run_id           TEXT NOT NULL,
    status           TEXT NOT NULL DEFAULT 'pending',
    elapsed_ms       REAL,
    cache_mode       TEXT NOT NULL,
    cache_hits       INTEGER NOT NULL DEFAULT 0,
    warmup_excluded  INTEGER NOT NULL DEFAULT 0,
    traces_json      TEXT,
    result_json      TEXT,
    error            TEXT,
    created_at       TEXT NOT NULL,
    finished_at      TEXT
);

CREATE TABLE IF NOT EXISTS workflow_comparison_swap (
    id                       TEXT PRIMARY KEY,
    comparison_id            TEXT NOT NULL REFERENCES workflow_comparison(id) ON DELETE CASCADE,
    case_id                  TEXT NOT NULL REFERENCES workflow_comparison_case(id)
                             ON DELETE CASCADE,
    client_request_id        TEXT,
    request_fingerprint      TEXT,
    base_side                TEXT NOT NULL,
    operation_json           TEXT NOT NULL,
    transformation_diff_json TEXT NOT NULL,
    base_graph_hash          TEXT NOT NULL,
    swapped_graph_hash       TEXT NOT NULL,
    protocol_json            TEXT NOT NULL,
    swapped_run_id           TEXT NOT NULL,
    status                   TEXT NOT NULL DEFAULT 'queued',
    baseline_snapshot_json   TEXT,
    swapped_snapshot_json    TEXT,
    attribution_json         TEXT,
    error                    TEXT,
    created_at               TEXT NOT NULL,
    finished_at              TEXT
);

CREATE INDEX IF NOT EXISTS idx_wf_cmp_created_at ON workflow_comparison(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_wf_cmp_case_cmp
    ON workflow_comparison_case(comparison_id, case_index);
CREATE INDEX IF NOT EXISTS idx_wf_cmp_trial_case
    ON workflow_comparison_trial(case_id, trial_index);
CREATE INDEX IF NOT EXISTS idx_wf_cmp_trial_cmp
    ON workflow_comparison_trial(comparison_id);
CREATE INDEX IF NOT EXISTS idx_wf_cmp_swap_cmp
    ON workflow_comparison_swap(comparison_id, created_at);
CREATE INDEX IF NOT EXISTS idx_wf_cmp_swap_cmp_status
    ON workflow_comparison_swap(comparison_id, status);

CREATE TABLE IF NOT EXISTS chat_session (
    id            TEXT PRIMARY KEY,
    workflow_id   TEXT NOT NULL,
    workflow_name TEXT NOT NULL DEFAULT '',
    title         TEXT NOT NULL DEFAULT 'New chat',
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chat_message (
    id                     TEXT PRIMARY KEY,
    session_id             TEXT NOT NULL REFERENCES chat_session(id) ON DELETE CASCADE,
    run_id                 TEXT,
    client_request_id      TEXT,
    workflow_id            TEXT NOT NULL,
    workflow_name_snapshot TEXT NOT NULL DEFAULT '',
    query                  TEXT NOT NULL,
    answer                 TEXT NOT NULL DEFAULT '',
    status                 TEXT NOT NULL DEFAULT 'streaming'
                           CHECK (
                               status IN (
                                   'streaming', 'done', 'error', 'cancelled', 'interrupted'
                               )
                           ),
    error                  TEXT,
    sources_count          INTEGER NOT NULL DEFAULT 0,
    cached_count           INTEGER NOT NULL DEFAULT 0,
    duration_ms            REAL,
    created_at             TEXT NOT NULL,
    updated_at             TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_message_run_id_unique
    ON chat_message(run_id)
    WHERE run_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_message_client_req_unique
    ON chat_message(session_id, client_request_id)
    WHERE client_request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_chat_session_workflow_updated
    ON chat_session(workflow_id, updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_chat_session_updated
    ON chat_session(updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_chat_message_session_created
    ON chat_message(session_id, created_at ASC, id ASC);
CREATE INDEX IF NOT EXISTS idx_chat_message_streaming
    ON chat_message(id)
    WHERE status = 'streaming';
"""
)

_POST_MIGRATION_INDEXES = """
CREATE INDEX IF NOT EXISTS idx_node_run_run_iter ON node_run(run_id, iteration);
CREATE INDEX IF NOT EXISTS idx_node_run_run_node_iter ON node_run(run_id, node_id, iteration);
CREATE INDEX IF NOT EXISTS idx_run_compare_group_id ON run(compare_group_id);
CREATE INDEX IF NOT EXISTS idx_run_started_at ON run(started_at DESC);
CREATE INDEX IF NOT EXISTS idx_run_workflow_started_at ON run(workflow_id, started_at DESC);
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
                self._tighten_db_permissions()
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
        """Take a consistent owner-only backup before rebuilding node_run for FK cascade."""
        if self._is_memory:
            return
        db_file = Path(self._db_path)
        if not db_file.exists():
            return
        bak_path = db_file.with_name(f"{db_file.name}.pre-fk.bak")
        if bak_path.exists():
            bak_path = db_file.with_name(f"{db_file.name}.pre-fk.{int(time.time())}.bak")
        if os.name != "nt":
            fd = os.open(
                str(bak_path),
                os.O_CREAT | os.O_EXCL | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0),
                0o600,
            )
            os.close(fd)
        if self._conn.in_transaction:
            self._conn.commit()
        bak_conn = sqlite3.connect(str(bak_path))
        try:
            self._conn.backup(bak_conn)
        finally:
            bak_conn.close()
        if os.name != "nt":
            try:
                os.chmod(bak_path, 0o600)
            except OSError:
                pass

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
        if "prefix_scheme" not in idx_cols:
            self._conn.execute(
                "ALTER TABLE index_record ADD COLUMN prefix_scheme TEXT NOT NULL DEFAULT ''"
            )
        if "backend" not in idx_cols:
            self._conn.execute(
                "ALTER TABLE index_record ADD COLUMN backend TEXT NOT NULL DEFAULT 'lancedb'"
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
        wc_cols = {
            r["name"]
            for r in self._conn.execute("PRAGMA table_info(workflow_comparison)").fetchall()
        }
        if "dataset_name" not in wc_cols:
            self._conn.execute("ALTER TABLE workflow_comparison ADD COLUMN dataset_name TEXT")
        wcc_cols = {
            r["name"]
            for r in self._conn.execute("PRAGMA table_info(workflow_comparison_case)").fetchall()
        }
        if "relevance_judgments_json" not in wcc_cols:
            self._conn.execute(
                "ALTER TABLE workflow_comparison_case ADD COLUMN relevance_judgments_json TEXT"
            )
        if "evaluator_results_json" not in wcc_cols:
            self._conn.execute(
                "ALTER TABLE workflow_comparison_case ADD COLUMN evaluator_results_json TEXT"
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
        stored_error: str | None = error
        if error is not None:
            if mode == "off":
                stored_error = None
            elif mode == "redacted":
                stored_error = json.dumps(_redact_string_value(error), separators=(",", ":"))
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
                    stored_error,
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
            total_updated = 0
            for batch in _chunked(stale_ids):
                placeholders = ",".join("?" for _ in batch)
                cur = self._conn.execute(
                    f"UPDATE run SET status = 'interrupted', "
                    f"finished_at = COALESCE(finished_at, ?) "
                    f"WHERE id IN ({placeholders})",
                    (now, *batch),
                )
                total_updated += int(cur.rowcount)
            self._conn.commit()
            return total_updated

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

    def delete_run(
        self, run_id: str, *, exclude_run_ids: set[str] | None = None
    ) -> dict[str, Any]:
        """Delete a run cleanly; reject if the run or any compare-group sibling is active."""
        blocked_ids = exclude_run_ids or set()
        with self._lock:
            row = self._conn.execute(
                "SELECT id, compare_group_id, status FROM run WHERE id = ?", (run_id,)
            ).fetchone()
            if not row:
                return {"deleted": False, "run_ids": [], "compare_group_id": None}
            cg_id = row["compare_group_id"]
            if cg_id:
                group_rows = self._conn.execute(
                    "SELECT id, status FROM run WHERE compare_group_id = ?", (cg_id,)
                ).fetchall()
                for gr in group_rows:
                    gid = str(gr["id"])
                    if gid in blocked_ids or str(gr["status"]) in ("running", "pending"):
                        return {
                            "deleted": False,
                            "blocked": "active_sibling",
                            "run_ids": [],
                            "compare_group_id": str(cg_id),
                        }
                deleted_ids = [str(r["id"]) for r in group_rows]
                self._conn.execute("DELETE FROM run WHERE compare_group_id = ?", (cg_id,))
            else:
                if str(row["id"]) in blocked_ids or str(row["status"]) in ("running", "pending"):
                    return {
                        "deleted": False,
                        "blocked": "active",
                        "run_ids": [],
                        "compare_group_id": None,
                    }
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
            try:
                self._conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            except sqlite3.Error as exc:
                logger.debug("WAL checkpoint after purge skipped: %s", exc)
            return {
                "dry_run": False,
                "candidate_count": len(final_ids),
                "candidate_run_ids": final_ids,
                "node_run_count": total_nr,
                "estimated_bytes": total_bytes,
                "deleted_count": len(final_ids),
                "deleted_run_ids": final_ids,
            }

    def _db_and_wal_bytes(self) -> int:
        if self._is_memory:
            return 0
        total = 0
        for candidate in (Path(self._db_path), Path(f"{self._db_path}-wal")):
            try:
                if candidate.exists():
                    total += candidate.stat().st_size
            except OSError:
                continue
        return total

    def compact_database(self) -> dict[str, Any]:
        """Truncate WAL and VACUUM SQLite database to reclaim freed disk pages."""
        with self._lock:
            before_bytes = self._db_and_wal_bytes()
            self._conn.commit()
            cp_row = self._conn.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
            checkpoint_busy = bool(cp_row[0]) if cp_row else False
            if not self._is_memory:
                self._conn.execute("VACUUM")
                cp_row2 = self._conn.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
                checkpoint_busy = checkpoint_busy or (bool(cp_row2[0]) if cp_row2 else False)
            after_bytes = self._db_and_wal_bytes()
            return {
                "before_bytes": before_bytes,
                "after_bytes": after_bytes,
                "reclaimed_bytes": max(0, before_bytes - after_bytes),
                "checkpoint_busy": checkpoint_busy,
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
        prefix_scheme: str = "",
        backend: str = "lancedb",
    ) -> None:
        rec_id = record_id or collection_name
        clean_backend = str(backend or "lancedb").strip().lower() or "lancedb"
        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO index_record (
                    id, workflow_id, collection_name, embedder_model, dimension,
                    chunker_hash, prefix_scheme, backend, uri, status, document_count,
                    chunk_count, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(collection_name) DO UPDATE SET
                    embedder_model=excluded.embedder_model,
                    dimension=excluded.dimension,
                    chunker_hash=excluded.chunker_hash,
                    prefix_scheme=excluded.prefix_scheme,
                    workflow_id=COALESCE(excluded.workflow_id, index_record.workflow_id),
                    backend=excluded.backend,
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
                    prefix_scheme,
                    clean_backend,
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

    def get_index_record_by_binding(
        self, backend: str, uri: str | None, collection_name: str
    ) -> dict[str, Any] | None:
        """Return ``index_record`` only when ``(backend, uri, collection_name)`` all match."""
        rec = self.get_index_record(collection_name)
        if rec is None:
            return None
        clean_backend = str(backend or "lancedb").strip().lower() or "lancedb"
        rec_backend = str(rec.get("backend") or "lancedb").strip().lower() or "lancedb"
        if rec_backend != clean_backend:
            return None
        norm_req_uri = self._normalize_kb_uri(
            uri, backend=clean_backend, default_uri=self._default_lancedb_uri
        )
        norm_rec_uri = self._normalize_kb_uri(
            rec.get("uri"), backend=rec_backend, default_uri=self._default_lancedb_uri
        )
        if clean_backend == "lancedb":
            if os.path.normcase(norm_req_uri) != os.path.normcase(norm_rec_uri):
                return None
        elif norm_req_uri != norm_rec_uri:
            return None
        return rec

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

    def update_index_counts(
        self,
        collection_name: str,
        *,
        document_count: int,
        chunk_count: int,
        status: str = "fresh",
    ) -> bool:
        """Update document/chunk counts and status without overwriting fingerprint metadata."""
        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            cur = self._conn.execute(
                """
                UPDATE index_record
                SET document_count = ?, chunk_count = ?, status = ?, updated_at = ?
                WHERE collection_name = ?
                """,
                (int(document_count), int(chunk_count), status, now, collection_name),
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

    # -- Logical Knowledge Bases & Immutable Revision Manifests ----------------

    @staticmethod
    def _normalize_kb_uri(uri: str | None, *, backend: str, default_uri: str) -> str:
        raw = str(uri or "").strip() or str(default_uri or ".ragshell/lancedb")
        if backend == "lancedb":
            try:
                return str(Path(raw).expanduser().resolve())
            except OSError:
                return raw
        return raw

    @staticmethod
    def _compute_kb_manifest_hash(
        *,
        embedding: dict[str, Any],
        chunking: dict[str, Any],
        documents: list[dict[str, Any]],
    ) -> str:
        sorted_docs = sorted(
            documents,
            key=lambda d: (
                str(d.get("asset_id") or ""),
                str(d.get("file_name") or ""),
                str(d.get("source") or ""),
                int(d.get("chunk_count") or 0),
            ),
        )
        payload = {
            "embedding": embedding,
            "chunking": chunking,
            "documents": sorted_docs,
        }
        canonical = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=True)
        return hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:24]

    @staticmethod
    def _hydrate_kb_row(row: sqlite3.Row | dict[str, Any]) -> dict[str, Any]:
        d = dict(row)
        d["frozen"] = bool(d.get("frozen"))
        return d

    @staticmethod
    def _hydrate_kb_rev_row(row: sqlite3.Row | dict[str, Any]) -> dict[str, Any]:
        d = dict(row)
        for col, fallback in (
            ("embedding_json", {}),
            ("chunking_json", {}),
            ("documents_json", []),
        ):
            raw = d.pop(col, None)
            key = col[:-5]  # strip _json
            try:
                d[key] = json.loads(raw) if isinstance(raw, str) and raw else fallback
            except Exception:
                d[key] = fallback
        return d

    def _allocate_kb_id_locked(self, base_name: str, *, backend: str, uri: str) -> str:
        candidate = str(base_name or "").strip() or "knowledge_base"
        row = self._conn.execute(
            "SELECT id FROM knowledge_base WHERE id = ?", (candidate,)
        ).fetchone()
        if row is None:
            return candidate
        digest = hashlib.sha256(f"{backend}:{uri}:{candidate}".encode()).hexdigest()[:8]
        suffixed = f"{candidate}_{digest}"
        row2 = self._conn.execute(
            "SELECT id FROM knowledge_base WHERE id = ?", (suffixed,)
        ).fetchone()
        if row2 is None:
            return suffixed
        return f"{candidate}_{uuid.uuid4().hex[:8]}"

    def ensure_knowledge_base(
        self,
        backend: str,
        uri: str | None,
        collection_name: str,
        *,
        kb_id: str | None = None,
        display_name: str | None = None,
        description: str = "",
        created_by_pipeline_id: str | None = None,
    ) -> dict[str, Any]:
        """Idempotently find or create a KB bound to ``(backend, uri, collection_name)``."""
        clean_backend = str(backend or "lancedb").strip().lower() or "lancedb"
        canon_uri = self._normalize_kb_uri(
            uri, backend=clean_backend, default_uri=self._default_lancedb_uri
        )
        clean_coll = str(collection_name or "").strip()
        if not clean_coll:
            raise ValueError("collection_name must be non-empty.")

        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            existing = self._conn.execute(
                """
                SELECT * FROM knowledge_base
                WHERE backend = ? AND uri = ? AND collection_name = ?
                """,
                (clean_backend, canon_uri, clean_coll),
            ).fetchone()
            if existing is not None:
                return self._hydrate_kb_row(existing)

            new_id = (
                str(kb_id).strip()
                if kb_id and str(kb_id).strip()
                else self._allocate_kb_id_locked(clean_coll, backend=clean_backend, uri=canon_uri)
            )
            label = str(display_name or "").strip() or clean_coll
            self._conn.execute(
                """
                INSERT INTO knowledge_base (
                    id, display_name, description, backend, uri, collection_name,
                    created_by_pipeline_id, active_revision, frozen, sync_status,
                    last_sync_error, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 'ok', NULL, ?, ?)
                """,
                (
                    new_id,
                    label,
                    str(description or ""),
                    clean_backend,
                    canon_uri,
                    clean_coll,
                    created_by_pipeline_id,
                    now,
                    now,
                ),
            )
            self._conn.commit()
            row = self._conn.execute(
                "SELECT * FROM knowledge_base WHERE id = ?", (new_id,)
            ).fetchone()
            return self._hydrate_kb_row(row)

    def get_knowledge_base(self, kb_id: str) -> dict[str, Any] | None:
        clean_id = str(kb_id or "").strip()
        if not clean_id:
            return None
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM knowledge_base WHERE id = ?", (clean_id,)
            ).fetchone()
            return self._hydrate_kb_row(row) if row else None

    def get_knowledge_base_by_binding(
        self, backend: str, uri: str | None, collection_name: str
    ) -> dict[str, Any] | None:
        clean_backend = str(backend or "lancedb").strip().lower() or "lancedb"
        canon_uri = self._normalize_kb_uri(
            uri, backend=clean_backend, default_uri=self._default_lancedb_uri
        )
        clean_coll = str(collection_name or "").strip()
        with self._lock:
            row = self._conn.execute(
                """
                SELECT * FROM knowledge_base
                WHERE backend = ? AND uri = ? AND collection_name = ?
                """,
                (clean_backend, canon_uri, clean_coll),
            ).fetchone()
            return self._hydrate_kb_row(row) if row else None

    def get_latest_knowledge_base_revision(self, kb_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                """
                SELECT * FROM knowledge_base_revision
                WHERE kb_id = ?
                ORDER BY revision DESC
                LIMIT 1
                """,
                (kb_id,),
            ).fetchone()
            return self._hydrate_kb_rev_row(row) if row else None

    def list_knowledge_base_revisions(
        self, kb_id: str, *, limit: int = 50
    ) -> list[dict[str, Any]]:
        safe_limit = max(1, min(int(limit), 200))
        with self._lock:
            rows = self._conn.execute(
                """
                SELECT * FROM knowledge_base_revision
                WHERE kb_id = ?
                ORDER BY revision DESC
                LIMIT ?
                """,
                (kb_id, safe_limit),
            ).fetchall()
            return [self._hydrate_kb_rev_row(r) for r in rows]

    def list_knowledge_bases(self) -> list[dict[str, Any]]:
        """List all logical KBs enriched with their latest revision manifest summary."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM knowledge_base ORDER BY updated_at DESC"
            ).fetchall()
            items: list[dict[str, Any]] = []
            for r in rows:
                kb = self._hydrate_kb_row(r)
                rev_row = self._conn.execute(
                    """
                    SELECT * FROM knowledge_base_revision
                    WHERE kb_id = ?
                    ORDER BY revision DESC
                    LIMIT 1
                    """,
                    (kb["id"],),
                ).fetchone()
                kb["latest_manifest"] = self._hydrate_kb_rev_row(rev_row) if rev_row else None
                kb["is_legacy"] = bool(
                    kb["latest_manifest"]
                    and isinstance(kb["latest_manifest"].get("chunking"), dict)
                    and kb["latest_manifest"]["chunking"].get("legacy") is True
                )
                items.append(kb)
            return items

    def update_knowledge_base(
        self,
        kb_id: str,
        *,
        display_name: str | None = None,
        description: str | None = None,
        frozen: bool | None = None,
    ) -> dict[str, Any] | None:
        sets: list[str] = []
        params: list[Any] = []
        if display_name is not None:
            clean_name = str(display_name).strip()
            if not clean_name:
                raise ValueError("display_name cannot be empty.")
            sets.append("display_name = ?")
            params.append(clean_name[:120])
        if description is not None:
            sets.append("description = ?")
            params.append(str(description)[:500])
        if frozen is not None:
            sets.append("frozen = ?")
            params.append(1 if frozen else 0)
        if not sets:
            return self.get_knowledge_base(kb_id)

        now = datetime.now(timezone.utc).isoformat()
        sets.append("updated_at = ?")
        params.append(now)
        params.append(kb_id)
        with self._lock:
            cur = self._conn.execute(
                f"UPDATE knowledge_base SET {', '.join(sets)} WHERE id = ?",
                tuple(params),
            )
            self._conn.commit()
            if cur.rowcount == 0:
                return None
            row = self._conn.execute(
                "SELECT * FROM knowledge_base WHERE id = ?", (kb_id,)
            ).fetchone()
            return self._hydrate_kb_row(row) if row else None

    def set_knowledge_base_sync_status(
        self,
        kb_id: str,
        *,
        sync_status: str,
        last_sync_error: str | None = None,
    ) -> bool:
        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            cur = self._conn.execute(
                """
                UPDATE knowledge_base
                SET sync_status = ?, last_sync_error = ?, updated_at = ?
                WHERE id = ?
                """,
                (sync_status, last_sync_error, now, kb_id),
            )
            self._conn.commit()
            return cur.rowcount > 0

    def record_knowledge_base_revision(
        self,
        kb_id: str,
        *,
        embedding: dict[str, Any],
        chunking: dict[str, Any],
        documents: list[dict[str, Any]],
        document_count: int,
        chunk_count: int,
        change_reason: str = "ingest",
        source_run_id: str | None = None,
        ingestion_pipeline_id: str | None = None,
    ) -> dict[str, Any]:
        """Append a new revision ONLY when manifest content/config changed.

        If the latest revision already matches the canonical ``manifest_hash``,
        returns that revision with ``revision_created=False`` and clears any
        pending ``needs_reconcile`` flag without creating a noisy duplicate revision.
        """
        sorted_docs = sorted(
            documents,
            key=lambda d: (
                str(d.get("asset_id") or ""),
                str(d.get("file_name") or ""),
                str(d.get("source") or ""),
                int(d.get("chunk_count") or 0),
            ),
        )
        manifest_hash = self._compute_kb_manifest_hash(
            embedding=embedding,
            chunking=chunking,
            documents=sorted_docs,
        )
        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            kb_row = self._conn.execute(
                "SELECT * FROM knowledge_base WHERE id = ?", (kb_id,)
            ).fetchone()
            if kb_row is None:
                raise KeyError(f"Unknown knowledge_base '{kb_id}'.")

            latest = self._conn.execute(
                """
                SELECT * FROM knowledge_base_revision
                WHERE kb_id = ?
                ORDER BY revision DESC
                LIMIT 1
                """,
                (kb_id,),
            ).fetchone()
            if (
                latest is not None
                and str(latest["manifest_hash"]) == manifest_hash
                and int(latest["document_count"]) == int(document_count)
                and int(latest["chunk_count"]) == int(chunk_count)
            ):
                if kb_row["sync_status"] != "ok" or kb_row["last_sync_error"] is not None:
                    self._conn.execute(
                        """
                        UPDATE knowledge_base
                        SET sync_status = 'ok', last_sync_error = NULL, updated_at = ?
                        WHERE id = ?
                        """,
                        (now, kb_id),
                    )
                    self._conn.commit()
                res = self._hydrate_kb_rev_row(latest)
                res["revision_created"] = False
                return res

            next_rev = int(kb_row["active_revision"] or 0) + 1
            if latest is not None:
                next_rev = max(next_rev, int(latest["revision"]) + 1)

            self._conn.execute(
                """
                INSERT INTO knowledge_base_revision (
                    kb_id, revision, manifest_hash, ingestion_pipeline_id,
                    embedding_json, chunking_json, documents_json,
                    document_count, chunk_count, change_reason, source_run_id, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    kb_id,
                    next_rev,
                    manifest_hash,
                    ingestion_pipeline_id,
                    json.dumps(embedding, sort_keys=True, separators=(",", ":")),
                    json.dumps(chunking, sort_keys=True, separators=(",", ":")),
                    json.dumps(sorted_docs, sort_keys=True, separators=(",", ":")),
                    int(document_count),
                    int(chunk_count),
                    str(change_reason or "ingest"),
                    source_run_id,
                    now,
                ),
            )
            self._conn.execute(
                """
                UPDATE knowledge_base
                SET active_revision = ?, sync_status = 'ok', last_sync_error = NULL, updated_at = ?
                WHERE id = ?
                """,
                (next_rev, now, kb_id),
            )
            self._conn.commit()
            created = self._conn.execute(
                """
                SELECT * FROM knowledge_base_revision
                WHERE kb_id = ? AND revision = ?
                """,
                (kb_id, next_rev),
            ).fetchone()
            res = self._hydrate_kb_rev_row(created)
            res["revision_created"] = True
            return res

    def delete_knowledge_base_if_empty(self, kb_id: str) -> bool:
        with self._lock:
            cur = self._conn.execute("DELETE FROM knowledge_base WHERE id = ?", (kb_id,))
            self._conn.commit()
            return cur.rowcount > 0

    def sync_legacy_knowledge_bases(self, default_uri: str | None = None) -> int:
        """Register metadata-only Legacy KBs for existing ``index_record`` rows.

        Never re-ingests, modifies, or deletes vector data; honestly records
        unknown historical parameters as ``null`` / ``legacy: true``.
        """
        created_count = 0
        fallback_uri = default_uri or self._default_lancedb_uri
        for rec in self.list_index_records():
            backend = str(rec.get("backend") or "lancedb").strip().lower() or "lancedb"
            uri = str(rec.get("uri") or fallback_uri)
            coll = str(rec.get("collection_name") or "").strip()
            if not coll:
                continue
            existing = self.get_knowledge_base_by_binding(backend, uri, coll)
            if existing is not None and int(existing.get("active_revision") or 0) > 0:
                continue
            kb = existing or self.ensure_knowledge_base(
                backend,
                uri,
                coll,
                display_name=coll,
                created_by_pipeline_id=None,
            )
            raw_model = str(rec.get("embedder_model") or "").strip()
            known_model = raw_model if raw_model and raw_model.lower() != "unknown" else None
            raw_chunker = str(rec.get("chunker_hash") or "").strip()
            raw_prefix = str(rec.get("prefix_scheme") or "").strip()
            self.record_knowledge_base_revision(
                kb["id"],
                ingestion_pipeline_id=None,
                embedding={
                    "provider": None,
                    "model": known_model,
                    "dimension": int(rec.get("dimension") or 0) or None,
                    "prefix_scheme": raw_prefix or None,
                    "legacy": True,
                },
                chunking={
                    "legacy": True,
                    "chunker_hash": raw_chunker or None,
                    "parameters_unknown": True,
                },
                documents=[],
                document_count=int(rec.get("document_count") or 0),
                chunk_count=int(rec.get("chunk_count") or 0),
                change_reason="legacy_import",
                source_run_id=None,
            )
            created_count += 1
        return created_count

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

    # -- Workflow Comparisons CRUD & Recovery Locks -----------------------------

    @staticmethod
    def _decode_json_field(raw: Any, default: Any = None) -> Any:
        if raw is None or raw == "":
            return default
        try:
            return json.loads(raw)
        except Exception:
            return default

    def _decode_comparison_row(self, row: sqlite3.Row) -> dict[str, Any]:
        d = dict(row)
        d["graph_a"] = self._decode_json_field(d.pop("graph_a_json", None), {})
        d["graph_b"] = self._decode_json_field(d.pop("graph_b_json", None), {})
        d["protocol"] = self._decode_json_field(d.pop("protocol_json", None), {})
        d["index_snapshots"] = self._decode_json_field(d.pop("index_snapshots_json", None), {})
        d["judge_config"] = self._decode_json_field(d.pop("judge_config_json", None), None)
        d["alignment"] = self._decode_json_field(d.pop("alignment_json", None), {})
        d["summary"] = self._decode_json_field(d.pop("summary_json", None), None)
        d["corpus_snapshot_consistent"] = bool(d.get("corpus_snapshot_consistent", 0))
        d["has_side_effects"] = bool(d.get("has_side_effects", 0))
        return d

    def _decode_case_row(self, row: sqlite3.Row) -> dict[str, Any]:
        d = dict(row)
        d["deterministic_a"] = self._decode_json_field(d.pop("deterministic_a_json", None), None)
        d["deterministic_b"] = self._decode_json_field(d.pop("deterministic_b_json", None), None)
        d["judge"] = self._decode_json_field(d.pop("judge_json", None), None)
        d["operational_a"] = self._decode_json_field(d.pop("operational_a_json", None), None)
        d["operational_b"] = self._decode_json_field(d.pop("operational_b_json", None), None)
        d["relevance_judgments"] = self._decode_json_field(
            d.pop("relevance_judgments_json", None), None
        )
        d["evaluator_results"] = self._decode_json_field(
            d.pop("evaluator_results_json", None), None
        )
        return d

    def _decode_trial_row(self, row: sqlite3.Row) -> dict[str, Any]:
        d = dict(row)
        d["warmup_excluded"] = bool(d.get("warmup_excluded", 0))
        d["traces"] = self._decode_json_field(d.pop("traces_json", None), [])
        d["result"] = self._decode_json_field(d.pop("result_json", None), None)
        return d

    def _decode_swap_row(self, row: sqlite3.Row) -> dict[str, Any]:
        d = dict(row)
        d["operation"] = self._decode_json_field(d.pop("operation_json", None), {})
        d["transformation_diff"] = self._decode_json_field(
            d.pop("transformation_diff_json", None), {}
        )
        d["protocol"] = self._decode_json_field(d.pop("protocol_json", None), {})
        d["baseline_snapshot"] = self._decode_json_field(
            d.pop("baseline_snapshot_json", None), None
        )
        d["swapped_snapshot"] = self._decode_json_field(d.pop("swapped_snapshot_json", None), None)
        d["attribution"] = self._decode_json_field(d.pop("attribution_json", None), None)
        return d

    def create_comparison(
        self,
        *,
        comparison_id: str,
        workflow_a_ref: str,
        workflow_b_ref: str,
        name_a: str,
        name_b: str,
        graph_a: dict[str, Any],
        graph_b: dict[str, Any],
        graph_a_hash: str,
        graph_b_hash: str,
        template_a_version: str | None,
        template_b_version: str | None,
        protocol: dict[str, Any],
        protocol_hash: str,
        index_snapshots: dict[str, Any],
        snapshot_manifest_hash: str,
        cases_input_hash: str,
        scoring_version: str,
        alignment_version: str,
        judge_config: dict[str, Any] | None,
        judge_prompt_version: str | None,
        judge_schema_version: str | None,
        client_request_id: str | None,
        request_fingerprint: str | None,
        index_compatibility: str,
        corpus_snapshot_consistent: bool,
        corpus_snapshot_state: str,
        snapshot_policy: str,
        has_side_effects: bool,
        alignment: dict[str, Any],
        cases: list[dict[str, Any]],
        dataset_name: str | None = None,
    ) -> dict[str, Any]:
        now = datetime.now(timezone.utc).isoformat()
        mode = get_trace_payload_mode(self._trace_payload_mode)
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO workflow_comparison (
                    id, workflow_a_ref, workflow_b_ref, name_a, name_b,
                    graph_a_json, graph_b_json, graph_a_hash, graph_b_hash,
                    template_a_version, template_b_version, protocol_json, protocol_hash,
                    index_snapshots_json, snapshot_manifest_hash, cases_input_hash,
                    scoring_version, alignment_version, judge_config_json,
                    judge_prompt_version, judge_schema_version, client_request_id,
                    request_fingerprint, status, index_compatibility,
                    corpus_snapshot_consistent, corpus_snapshot_state, snapshot_policy,
                    has_side_effects, alignment_json, dataset_name, created_at
                )
                VALUES (
                    ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                    ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?
                )
                """,
                (
                    comparison_id,
                    workflow_a_ref,
                    workflow_b_ref,
                    name_a,
                    name_b,
                    json.dumps(graph_a, separators=(",", ":"), default=str),
                    json.dumps(graph_b, separators=(",", ":"), default=str),
                    graph_a_hash,
                    graph_b_hash,
                    template_a_version,
                    template_b_version,
                    json.dumps(protocol, separators=(",", ":"), default=str),
                    protocol_hash,
                    json.dumps(index_snapshots, separators=(",", ":"), default=str),
                    snapshot_manifest_hash,
                    cases_input_hash,
                    scoring_version,
                    alignment_version,
                    json.dumps(judge_config, separators=(",", ":"), default=str)
                    if judge_config is not None
                    else None,
                    judge_prompt_version,
                    judge_schema_version,
                    client_request_id,
                    request_fingerprint,
                    index_compatibility,
                    1 if corpus_snapshot_consistent else 0,
                    corpus_snapshot_state,
                    snapshot_policy,
                    1 if has_side_effects else 0,
                    json.dumps(alignment, separators=(",", ":"), default=str),
                    dataset_name,
                    now,
                ),
            )
            for idx, c in enumerate(cases):
                rel_j = c.get("relevance_judgments")
                stored_query = (
                    c["query"]
                    if mode == "full"
                    else (
                        json.dumps(_redact_string_value(str(c["query"])), separators=(",", ":"))
                        if mode == "redacted"
                        else ""
                    )
                )
                stored_expected = (
                    c.get("expected_answer")
                    if mode == "full" or c.get("expected_answer") is None
                    else (
                        json.dumps(
                            _redact_string_value(str(c["expected_answer"])),
                            separators=(",", ":"),
                        )
                        if mode == "redacted"
                        else None
                    )
                )
                self._conn.execute(
                    """
                    INSERT INTO workflow_comparison_case (
                        id, comparison_id, case_index, query, expected_answer,
                        relevance_judgments_json, status
                    )
                    VALUES (?, ?, ?, ?, ?, ?, 'pending')
                    """,
                    (
                        c["id"],
                        comparison_id,
                        idx,
                        stored_query,
                        stored_expected,
                        _serialize_trace_blob(rel_j, mode=mode) if rel_j is not None else None,
                    ),
                )
            self._conn.commit()
            row = self._conn.execute(
                "SELECT * FROM workflow_comparison WHERE id = ?", (comparison_id,)
            ).fetchone()
            return self._decode_comparison_row(row)

    def get_comparison(self, comparison_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM workflow_comparison WHERE id = ?", (comparison_id,)
            ).fetchone()
            return self._decode_comparison_row(row) if row else None

    def get_comparison_by_client_request(self, client_request_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM workflow_comparison WHERE client_request_id = ?",
                (client_request_id,),
            ).fetchone()
            return self._decode_comparison_row(row) if row else None

    def list_comparisons(self, *, limit: int = 20, offset: int = 0) -> list[dict[str, Any]]:
        safe_limit = max(1, min(100, int(limit)))
        safe_offset = max(0, int(offset))
        with self._lock:
            rows = self._conn.execute(
                """
                SELECT id, workflow_a_ref, workflow_b_ref, name_a, name_b, status,
                       index_compatibility, corpus_snapshot_consistent,
                       corpus_snapshot_state, snapshot_policy, summary_json,
                       error, created_at, finished_at
                FROM workflow_comparison
                ORDER BY created_at DESC
                LIMIT ? OFFSET ?
                """,
                (safe_limit, safe_offset),
            ).fetchall()
            out: list[dict[str, Any]] = []
            for r in rows:
                d = dict(r)
                d["corpus_snapshot_consistent"] = bool(d.get("corpus_snapshot_consistent", 0))
                d["summary"] = self._decode_json_field(d.pop("summary_json", None), None)
                out.append(d)
            return out

    def list_unfinished_comparisons(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM workflow_comparison "
                "WHERE status IN ('queued', 'running', 'cancelling')"
            ).fetchall()
            return [self._decode_comparison_row(r) for r in rows]

    def list_unfinished_swaps(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM workflow_comparison_swap "
                "WHERE status IN ('queued', 'running', 'cancelling')"
            ).fetchall()
            return [self._decode_swap_row(r) for r in rows]

    def update_comparison_parent_status(
        self,
        comparison_id: str,
        *,
        status: str,
        summary: dict[str, Any] | None = None,
        error: str | None = None,
        mark_finished: bool = False,
        corpus_snapshot_consistent: bool | None = None,
        corpus_snapshot_state: str | None = None,
        index_snapshots: dict[str, Any] | None = None,
    ) -> None:
        now = datetime.now(timezone.utc).isoformat()
        mode = get_trace_payload_mode(self._trace_payload_mode)
        with self._lock:
            sets = ["status = ?"]
            params: list[Any] = [status]
            if summary is not None:
                sets.append("summary_json = ?")
                params.append(json.dumps(summary, separators=(",", ":"), default=str))
            if error is not None:
                sets.append("error = ?")
                if mode == "off":
                    params.append(None)
                elif mode == "redacted":
                    params.append(json.dumps(_redact_string_value(error), separators=(",", ":")))
                else:
                    params.append(error)
            if corpus_snapshot_consistent is not None:
                sets.append("corpus_snapshot_consistent = ?")
                params.append(1 if corpus_snapshot_consistent else 0)
            if corpus_snapshot_state is not None:
                sets.append("corpus_snapshot_state = ?")
                params.append(corpus_snapshot_state)
            if index_snapshots is not None:
                sets.append("index_snapshots_json = ?")
                params.append(json.dumps(index_snapshots, separators=(",", ":"), default=str))
            if mark_finished:
                sets.append("finished_at = COALESCE(finished_at, ?)")
                params.append(now)
            params.append(comparison_id)
            self._conn.execute(
                f"UPDATE workflow_comparison SET {', '.join(sets)} WHERE id = ?",
                params,
            )
            self._conn.commit()

    def get_comparison_cases(self, comparison_id: str) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM workflow_comparison_case WHERE comparison_id = ? "
                "ORDER BY case_index",
                (comparison_id,),
            ).fetchall()
            return [self._decode_case_row(r) for r in rows]

    def update_comparison_case_status(
        self, case_id: str, *, status: str, error: str | None = None
    ) -> None:
        with self._lock:
            if error is not None:
                self._conn.execute(
                    "UPDATE workflow_comparison_case SET status = ?, error = ? WHERE id = ?",
                    (status, error, case_id),
                )
            else:
                self._conn.execute(
                    "UPDATE workflow_comparison_case SET status = ? WHERE id = ?",
                    (status, case_id),
                )
            self._conn.commit()

    def update_comparison_case_results(
        self,
        case_id: str,
        *,
        status: str,
        deterministic_a: dict[str, Any] | None = None,
        deterministic_b: dict[str, Any] | None = None,
        judge: dict[str, Any] | None = None,
        operational_a: dict[str, Any] | None = None,
        operational_b: dict[str, Any] | None = None,
        evaluator_results: dict[str, Any] | None = None,
        error: str | None = None,
    ) -> None:
        mode = get_trace_payload_mode(self._trace_payload_mode)
        with self._lock:
            stored_error = (
                None
                if mode == "off"
                else (
                    json.dumps(_redact_string_value(error), separators=(",", ":"))
                    if (mode == "redacted" and error is not None)
                    else error
                )
            )
            self._conn.execute(
                """
                UPDATE workflow_comparison_case
                SET status = ?,
                    deterministic_a_json = ?,
                    deterministic_b_json = ?,
                    judge_json = ?,
                    operational_a_json = ?,
                    operational_b_json = ?,
                    evaluator_results_json = ?,
                    error = ?
                WHERE id = ?
                """,
                (
                    status,
                    json.dumps(deterministic_a, separators=(",", ":"), default=str)
                    if deterministic_a is not None
                    else None,
                    json.dumps(deterministic_b, separators=(",", ":"), default=str)
                    if deterministic_b is not None
                    else None,
                    _serialize_trace_blob(judge, mode=mode) if judge is not None else None,
                    json.dumps(operational_a, separators=(",", ":"), default=str)
                    if operational_a is not None
                    else None,
                    json.dumps(operational_b, separators=(",", ":"), default=str)
                    if operational_b is not None
                    else None,
                    json.dumps(evaluator_results, separators=(",", ":"), default=str)
                    if evaluator_results is not None
                    else None,
                    stored_error,
                    case_id,
                ),
            )
            self._conn.commit()

    def try_launch_comparison_trial(
        self,
        *,
        trial_id: str,
        comparison_id: str,
        case_id: str,
        case_index: int,
        trial_index: int,
        side: str,
        execution_order: str,
        run_id: str,
        cache_mode: str,
        warmup_excluded: bool = False,
    ) -> dict[str, Any]:
        """Atomically persist trial + deterministic run_id BEFORE Executor launch."""
        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            parent = self._conn.execute(
                "SELECT status FROM workflow_comparison WHERE id = ?", (comparison_id,)
            ).fetchone()
            if not parent:
                raise RuntimeError(f"Comparison '{comparison_id}' no longer exists")
            p_status = str(parent["status"])
            if p_status not in ("queued", "running"):
                raise RuntimeError(
                    f"Cannot launch trial when parent comparison status is {p_status!r}"
                )
            existing = self._conn.execute(
                "SELECT * FROM workflow_comparison_trial WHERE id = ?", (trial_id,)
            ).fetchone()
            if existing:
                return self._decode_trial_row(existing)
            self._conn.execute(
                """
                INSERT INTO workflow_comparison_trial (
                    id, comparison_id, case_id, case_index, trial_index, side,
                    execution_order, run_id, status, cache_mode, warmup_excluded, created_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?)
                """,
                (
                    trial_id,
                    comparison_id,
                    case_id,
                    case_index,
                    trial_index,
                    side,
                    execution_order,
                    run_id,
                    cache_mode,
                    1 if warmup_excluded else 0,
                    now,
                ),
            )
            self._conn.commit()
            row = self._conn.execute(
                "SELECT * FROM workflow_comparison_trial WHERE id = ?", (trial_id,)
            ).fetchone()
            return self._decode_trial_row(row)

    def update_comparison_trial(
        self,
        trial_id: str,
        *,
        status: str,
        elapsed_ms: float | None = None,
        cache_hits: int | None = None,
        traces: list[dict[str, Any]] | None = None,
        result: dict[str, Any] | None = None,
        error: str | None = None,
    ) -> None:
        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            sets = ["status = ?"]
            params: list[Any] = [status]
            if elapsed_ms is not None:
                sets.append("elapsed_ms = ?")
                params.append(float(elapsed_ms))
            if cache_hits is not None:
                sets.append("cache_hits = ?")
                params.append(int(cache_hits))
            mode = get_trace_payload_mode(self._trace_payload_mode)
            if traces is not None:
                sets.append("traces_json = ?")
                params.append(_serialize_trace_blob(traces, mode=mode))
            if result is not None:
                sets.append("result_json = ?")
                params.append(_serialize_trace_blob(result, mode=mode))
            if error is not None:
                sets.append("error = ?")
                if mode == "off":
                    params.append(None)
                elif mode == "redacted":
                    params.append(json.dumps(_redact_string_value(error), separators=(",", ":")))
                else:
                    params.append(error)
            if status in ("finished", "failed", "cancelled", "interrupted"):
                sets.append("finished_at = COALESCE(finished_at, ?)")
                params.append(now)
            params.append(trial_id)
            self._conn.execute(
                f"UPDATE workflow_comparison_trial SET {', '.join(sets)} WHERE id = ?",
                params,
            )
            self._conn.commit()

    def get_case_trials(self, case_id: str) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM workflow_comparison_trial WHERE case_id = ? "
                "ORDER BY warmup_excluded DESC, trial_index, side",
                (case_id,),
            ).fetchall()
            return [self._decode_trial_row(r) for r in rows]

    def get_comparison_trials(self, comparison_id: str) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM workflow_comparison_trial WHERE comparison_id = ? "
                "ORDER BY case_index, warmup_excluded DESC, trial_index, side",
                (comparison_id,),
            ).fetchall()
            return [self._decode_trial_row(r) for r in rows]

    def try_launch_comparison_swap(
        self,
        *,
        swap_id: str,
        comparison_id: str,
        case_id: str,
        client_request_id: str | None,
        request_fingerprint: str | None,
        base_side: str,
        operation: dict[str, Any],
        transformation_diff: dict[str, Any],
        base_graph_hash: str,
        swapped_graph_hash: str,
        protocol: dict[str, Any],
        swapped_run_id: str,
    ) -> tuple[dict[str, Any], bool]:
        """Atomically persist swap intent under parent-status guard (idempotent)."""
        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            if client_request_id:
                dup = self._conn.execute(
                    "SELECT * FROM workflow_comparison_swap "
                    "WHERE comparison_id = ? AND client_request_id = ?",
                    (comparison_id, client_request_id),
                ).fetchone()
                if dup is not None:
                    return self._decode_swap_row(dup), True

            parent = self._conn.execute(
                "SELECT status FROM workflow_comparison WHERE id = ?", (comparison_id,)
            ).fetchone()
            if not parent:
                raise RuntimeError("Comparison not found")
            p_status = str(parent["status"])
            if p_status in ("queued", "running", "cancelling"):
                raise RuntimeError(
                    f"Cannot run counterfactual swap while comparison status is {p_status!r}"
                )

            case_row = self._conn.execute(
                "SELECT id FROM workflow_comparison_case WHERE id = ? AND comparison_id = ?",
                (case_id, comparison_id),
            ).fetchone()
            if not case_row:
                raise KeyError(f"Case '{case_id}' not found on comparison '{comparison_id}'")

            self._conn.execute(
                """
                INSERT INTO workflow_comparison_swap (
                    id, comparison_id, case_id, client_request_id, request_fingerprint,
                    base_side, operation_json, transformation_diff_json,
                    base_graph_hash, swapped_graph_hash, protocol_json,
                    swapped_run_id, status, created_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?)
                """,
                (
                    swap_id,
                    comparison_id,
                    case_id,
                    client_request_id,
                    request_fingerprint,
                    base_side,
                    json.dumps(operation, separators=(",", ":"), default=str),
                    json.dumps(transformation_diff, separators=(",", ":"), default=str),
                    base_graph_hash,
                    swapped_graph_hash,
                    json.dumps(protocol, separators=(",", ":"), default=str),
                    swapped_run_id,
                    now,
                ),
            )
            self._conn.commit()
            row = self._conn.execute(
                "SELECT * FROM workflow_comparison_swap WHERE id = ?", (swap_id,)
            ).fetchone()
            return self._decode_swap_row(row), False

    def update_comparison_swap(
        self,
        swap_id: str,
        *,
        status: str,
        baseline_snapshot: dict[str, Any] | None = None,
        swapped_snapshot: dict[str, Any] | None = None,
        attribution: dict[str, Any] | None = None,
        error: str | None = None,
    ) -> None:
        now = datetime.now(timezone.utc).isoformat()
        mode = get_trace_payload_mode(self._trace_payload_mode)
        with self._lock:
            sets = ["status = ?"]
            params: list[Any] = [status]
            if baseline_snapshot is not None:
                sets.append("baseline_snapshot_json = ?")
                params.append(_serialize_trace_blob(baseline_snapshot, mode=mode))
            if swapped_snapshot is not None:
                sets.append("swapped_snapshot_json = ?")
                params.append(_serialize_trace_blob(swapped_snapshot, mode=mode))
            if attribution is not None:
                sets.append("attribution_json = ?")
                params.append(_serialize_trace_blob(attribution, mode=mode))
            if error is not None:
                sets.append("error = ?")
                if mode == "off":
                    params.append(None)
                elif mode == "redacted":
                    params.append(json.dumps(_redact_string_value(error), separators=(",", ":")))
                else:
                    params.append(error)
            if status in ("finished", "failed", "cancelled", "interrupted"):
                sets.append("finished_at = COALESCE(finished_at, ?)")
                params.append(now)
            params.append(swap_id)
            self._conn.execute(
                f"UPDATE workflow_comparison_swap SET {', '.join(sets)} WHERE id = ?",
                params,
            )
            self._conn.commit()

    def get_comparison_swaps(self, comparison_id: str) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM workflow_comparison_swap WHERE comparison_id = ? "
                "ORDER BY created_at",
                (comparison_id,),
            ).fetchall()
            return [self._decode_swap_row(r) for r in rows]

    def get_comparison_swap(self, swap_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM workflow_comparison_swap WHERE id = ?", (swap_id,)
            ).fetchone()
            return self._decode_swap_row(row) if row else None

    def try_delete_comparison(self, comparison_id: str) -> tuple[bool, str | None]:
        """Atomically reject deletion while parent, trials, or swaps remain active."""
        with self._lock:
            parent = self._conn.execute(
                "SELECT status FROM workflow_comparison WHERE id = ?", (comparison_id,)
            ).fetchone()
            if not parent:
                return False, "not_found"
            if str(parent["status"]) in ("queued", "running", "cancelling"):
                return False, "active"

            active_trial = self._conn.execute(
                "SELECT 1 FROM workflow_comparison_trial "
                "WHERE comparison_id = ? AND status IN ('pending', 'running') LIMIT 1",
                (comparison_id,),
            ).fetchone()
            if active_trial is not None:
                return False, "active"

            active_swap = self._conn.execute(
                "SELECT 1 FROM workflow_comparison_swap "
                "WHERE comparison_id = ? AND status IN ('queued', 'running', 'cancelling') "
                "LIMIT 1",
                (comparison_id,),
            ).fetchone()
            if active_swap is not None:
                return False, "active"

            self._conn.execute("DELETE FROM workflow_comparison WHERE id = ?", (comparison_id,))
            self._conn.commit()
            return True, None

    # ------------------------------------------------------------------
    # Multi-Session Chat Threads & Messages
    # ------------------------------------------------------------------

    _VALID_CHAT_STATUSES = frozenset({"streaming", "done", "error", "cancelled", "interrupted"})

    @staticmethod
    def _encode_chat_cursor(ts: str, row_id: str) -> str:
        raw = json.dumps([ts, row_id], separators=(",", ":")).encode("utf-8")
        return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")

    @staticmethod
    def _decode_chat_cursor(cursor: str) -> tuple[str, str]:
        padded = cursor + "=" * ((4 - len(cursor) % 4) % 4)
        try:
            decoded = json.loads(base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8"))
        except Exception as exc:
            raise ValueError("Invalid pagination cursor") from exc
        if (
            not isinstance(decoded, list)
            or len(decoded) != 2
            or not isinstance(decoded[0], str)
            or not isinstance(decoded[1], str)
        ):
            raise ValueError("Invalid pagination cursor")
        return decoded[0], decoded[1]

    @staticmethod
    def _decode_chat_session_row(row: sqlite3.Row) -> dict[str, Any]:
        keys = row.keys()
        return {
            "id": str(row["id"]),
            "workflow_id": str(row["workflow_id"]),
            "workflow_name": str(row["workflow_name"] or ""),
            "title": str(row["title"] or "New chat"),
            "created_at": str(row["created_at"]),
            "updated_at": str(row["updated_at"]),
            "message_count": int(row["message_count"]) if "message_count" in keys else 0,
            "last_message_preview": (
                str(row["last_message_preview"] or "") if "last_message_preview" in keys else ""
            ),
        }

    @staticmethod
    def _decode_chat_message_row(row: sqlite3.Row) -> dict[str, Any]:
        keys = row.keys()
        run_id = str(row["run_id"]) if row["run_id"] is not None else None
        trace_avail = bool(row["trace_available"]) if "trace_available" in keys else False
        return {
            "id": str(row["id"]),
            "session_id": str(row["session_id"]),
            "run_id": run_id,
            "client_request_id": (
                str(row["client_request_id"]) if row["client_request_id"] is not None else None
            ),
            "workflow_id": str(row["workflow_id"]),
            "workflow_name_snapshot": str(row["workflow_name_snapshot"] or ""),
            "query": str(row["query"]),
            "answer": str(row["answer"] or ""),
            "status": str(row["status"]),
            "error": str(row["error"]) if row["error"] is not None else None,
            "sources_count": int(row["sources_count"] or 0),
            "cached_count": int(row["cached_count"] or 0),
            "duration_ms": float(row["duration_ms"]) if row["duration_ms"] is not None else None,
            "trace_available": trace_avail,
            "created_at": str(row["created_at"]),
            "updated_at": str(row["updated_at"]),
        }

    @staticmethod
    def _extract_recovered_answer(node_runs: list[sqlite3.Row]) -> tuple[str | None, str | None]:
        """Extract best final answer and last node error from stored `node_run` rows."""
        final_answer: str | None = None
        last_error: str | None = None
        for nr in node_runs:
            err = nr["error"]
            if err:
                last_error = str(err)
            raw_out = nr["outputs"]
            if not raw_out:
                continue
            try:
                parsed = json.loads(raw_out) if isinstance(raw_out, str) else raw_out
            except Exception:
                continue
            if isinstance(parsed, dict):
                ans = parsed.get("answer")
                if isinstance(ans, str) and ans.strip():
                    final_answer = ans
        return final_answer, last_error

    def create_chat_session(
        self,
        *,
        workflow_id: str,
        workflow_name: str = "",
        title: str = "New chat",
        session_id: str | None = None,
    ) -> dict[str, Any]:
        sid = session_id or f"chat_{uuid.uuid4().hex[:12]}"
        clean_title = (title or "New chat").strip()[:120] or "New chat"
        clean_wf_name = (workflow_name or "").strip()[:160]
        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO chat_session (
                    id, workflow_id, workflow_name, title, created_at, updated_at
                )
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (sid, workflow_id, clean_wf_name, clean_title, now, now),
            )
            self._conn.commit()
            return {
                "id": sid,
                "workflow_id": workflow_id,
                "workflow_name": clean_wf_name,
                "title": clean_title,
                "created_at": now,
                "updated_at": now,
                "message_count": 0,
                "last_message_preview": "",
            }

    def get_chat_session(self, session_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                """
                SELECT s.*,
                       (SELECT COUNT(*) FROM chat_message m WHERE m.session_id = s.id)
                           AS message_count,
                       COALESCE((
                           SELECT SUBSTR(m2.query, 1, 120)
                           FROM chat_message m2
                           WHERE m2.session_id = s.id
                           ORDER BY m2.created_at DESC, m2.id DESC
                           LIMIT 1
                       ), '') AS last_message_preview
                FROM chat_session s
                WHERE s.id = ?
                """,
                (session_id,),
            ).fetchone()
            return self._decode_chat_session_row(row) if row else None

    def list_chat_sessions(
        self,
        *,
        workflow_id: str | None = None,
        limit: int = 50,
        cursor: str | None = None,
    ) -> dict[str, Any]:
        safe_limit = max(1, min(int(limit), 200))
        clauses: list[str] = []
        params: list[Any] = []
        if workflow_id is not None and workflow_id.strip():
            clauses.append("s.workflow_id = ?")
            params.append(workflow_id.strip())
        if cursor:
            cur_ts, cur_id = self._decode_chat_cursor(cursor)
            clauses.append("(s.updated_at < ? OR (s.updated_at = ? AND s.id < ?))")
            params.extend([cur_ts, cur_ts, cur_id])
        where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        sql = f"""
            SELECT s.*,
                   (SELECT COUNT(*) FROM chat_message m WHERE m.session_id = s.id)
                       AS message_count,
                   COALESCE((
                       SELECT SUBSTR(m2.query, 1, 120)
                       FROM chat_message m2
                       WHERE m2.session_id = s.id
                       ORDER BY m2.created_at DESC, m2.id DESC
                       LIMIT 1
                   ), '') AS last_message_preview
            FROM chat_session s
            {where_sql}
            ORDER BY s.updated_at DESC, s.id DESC
            LIMIT ?
        """
        params.append(safe_limit + 1)
        with self._lock:
            rows = self._conn.execute(sql, params).fetchall()
        has_more = len(rows) > safe_limit
        page = [self._decode_chat_session_row(r) for r in rows[:safe_limit]]
        next_cursor = (
            self._encode_chat_cursor(page[-1]["updated_at"], page[-1]["id"])
            if has_more and page
            else None
        )
        return {"sessions": page, "next_cursor": next_cursor}

    def rename_chat_session(self, session_id: str, title: str) -> dict[str, Any] | None:
        clean_title = (title or "").strip()[:120]
        if not clean_title:
            raise ValueError("Session title must not be empty")
        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            cur = self._conn.execute(
                "UPDATE chat_session SET title = ?, updated_at = ? WHERE id = ?",
                (clean_title, now, session_id),
            )
            if cur.rowcount == 0:
                return None
            self._conn.commit()
        return self.get_chat_session(session_id)

    def get_chat_session_run_ids(self, session_id: str) -> list[str]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT run_id FROM chat_message WHERE session_id = ? AND run_id IS NOT NULL",
                (session_id,),
            ).fetchall()
            return [str(r["run_id"]) for r in rows if r["run_id"]]

    def delete_chat_session(
        self,
        session_id: str,
        *,
        active_run_ids: set[str] | None = None,
    ) -> dict[str, Any]:
        active = active_run_ids or set()
        with self._lock:
            if self._conn.in_transaction:
                self._conn.rollback()
            self._conn.execute("BEGIN IMMEDIATE")
            try:
                exists = self._conn.execute(
                    "SELECT id FROM chat_session WHERE id = ?", (session_id,)
                ).fetchone()
                if not exists:
                    self._conn.rollback()
                    return {"deleted": False, "blocked": False, "reason": "not_found"}

                run_rows = self._conn.execute(
                    "SELECT run_id FROM chat_message WHERE session_id = ? AND run_id IS NOT NULL",
                    (session_id,),
                ).fetchall()
                msg_run_ids = {str(r["run_id"]) for r in run_rows if r["run_id"]}
                if msg_run_ids & active:
                    self._conn.rollback()
                    return {"deleted": False, "blocked": True, "reason": "active_run"}

                self._conn.execute("DELETE FROM chat_session WHERE id = ?", (session_id,))
                self._conn.commit()
                return {"deleted": True, "blocked": False, "id": session_id}
            except Exception:
                if self._conn.in_transaction:
                    self._conn.rollback()
                raise

    def list_chat_messages(
        self,
        session_id: str,
        *,
        limit: int = 50,
        before: str | None = None,
    ) -> dict[str, Any]:
        safe_limit = max(1, min(int(limit), 200))
        clauses = ["m.session_id = ?"]
        params: list[Any] = [session_id]
        if before:
            cur_ts, cur_id = self._decode_chat_cursor(before)
            clauses.append("(m.created_at < ? OR (m.created_at = ? AND m.id < ?))")
            params.extend([cur_ts, cur_ts, cur_id])
        where_sql = " AND ".join(clauses)
        # Fetch newest slice descending, then reverse so callers get chronological order
        sql = f"""
            SELECT m.*,
                   CASE WHEN r.id IS NOT NULL THEN 1 ELSE 0 END AS trace_available
            FROM chat_message m
            LEFT JOIN run r ON r.id = m.run_id
            WHERE {where_sql}
            ORDER BY m.created_at DESC, m.id DESC
            LIMIT ?
        """
        params.append(safe_limit + 1)
        with self._lock:
            rows = self._conn.execute(sql, params).fetchall()
        has_more = len(rows) > safe_limit
        slice_rows = list(reversed(rows[:safe_limit]))
        messages = [self._decode_chat_message_row(r) for r in slice_rows]
        next_before = (
            self._encode_chat_cursor(messages[0]["created_at"], messages[0]["id"])
            if has_more and messages
            else None
        )
        return {"messages": messages, "has_more": has_more, "next_before": next_before}

    def get_chat_message(self, message_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                """
                SELECT m.*,
                       CASE WHEN r.id IS NOT NULL THEN 1 ELSE 0 END AS trace_available
                FROM chat_message m
                LEFT JOIN run r ON r.id = m.run_id
                WHERE m.id = ?
                """,
                (message_id,),
            ).fetchone()
            return self._decode_chat_message_row(row) if row else None

    def upsert_chat_message(
        self,
        *,
        session_id: str,
        workflow_id: str,
        query: str,
        workflow_name_snapshot: str = "",
        message_id: str | None = None,
        run_id: str | None = None,
        client_request_id: str | None = None,
        answer: str = "",
        status: str = "streaming",
        replace_message_id: str | None = None,
        error: str | None = None,
        sources_count: int = 0,
        cached_count: int = 0,
        duration_ms: float | None = None,
    ) -> dict[str, Any]:
        if status not in self._VALID_CHAT_STATUSES:
            raise ValueError(f"Invalid chat message status '{status}'")
        now = datetime.now(timezone.utc).isoformat()
        clean_wf_name = (workflow_name_snapshot or "").strip()[:160]
        clean_req_id = client_request_id.strip()[:128] if client_request_id else None

        with self._lock:
            sess = self._conn.execute(
                "SELECT id FROM chat_session WHERE id = ?", (session_id,)
            ).fetchone()
            if not sess:
                raise KeyError(f"Chat session '{session_id}' not found")

            # Idempotency check 1: (session_id, client_request_id)
            if clean_req_id:
                existing_req = self._conn.execute(
                    "SELECT id FROM chat_message WHERE session_id = ? AND client_request_id = ?",
                    (session_id, clean_req_id),
                ).fetchone()
                if existing_req:
                    found = self.get_chat_message(str(existing_req["id"]))
                    if found:
                        return found

            # Idempotency check 2: global unique run_id
            if run_id:
                existing_run = self._conn.execute(
                    "SELECT id, session_id FROM chat_message WHERE run_id = ?",
                    (run_id,),
                ).fetchone()
                if existing_run:
                    if str(existing_run["session_id"]) != session_id:
                        raise ValueError(
                            f"run_id '{run_id}' already belongs to a different chat session"
                        )
                    found = self.get_chat_message(str(existing_run["id"]))
                    if found:
                        return found

            # Explicit Edit-in-place action
            if replace_message_id:
                target = self._conn.execute(
                    "SELECT id, session_id FROM chat_message WHERE id = ?",
                    (replace_message_id,),
                ).fetchone()
                if not target or str(target["session_id"]) != session_id:
                    raise KeyError(f"Chat message '{replace_message_id}' not found in session")
                self._conn.execute(
                    """
                    UPDATE chat_message
                    SET run_id = ?, client_request_id = ?, workflow_id = ?,
                        workflow_name_snapshot = ?, query = ?, answer = ?, status = ?,
                        error = ?, sources_count = ?, cached_count = ?, duration_ms = ?,
                        updated_at = ?
                    WHERE id = ?
                    """,
                    (
                        run_id,
                        clean_req_id,
                        workflow_id,
                        clean_wf_name,
                        query,
                        answer,
                        status,
                        error,
                        int(sources_count),
                        int(cached_count),
                        duration_ms,
                        now,
                        replace_message_id,
                    ),
                )
                self._conn.execute(
                    "UPDATE chat_session SET updated_at = ? WHERE id = ?",
                    (now, session_id),
                )
                self._conn.commit()
                updated = self.get_chat_message(replace_message_id)
                assert updated is not None
                return updated

            mid = message_id or f"msg_{uuid.uuid4().hex[:12]}"
            self._conn.execute(
                """
                INSERT INTO chat_message (
                    id, session_id, run_id, client_request_id, workflow_id,
                    workflow_name_snapshot, query, answer, status, error,
                    sources_count, cached_count, duration_ms, created_at, updated_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    mid,
                    session_id,
                    run_id,
                    clean_req_id,
                    workflow_id,
                    clean_wf_name,
                    query,
                    answer,
                    status,
                    error,
                    int(sources_count),
                    int(cached_count),
                    duration_ms,
                    now,
                    now,
                ),
            )
            self._conn.execute(
                "UPDATE chat_session SET updated_at = ? WHERE id = ?",
                (now, session_id),
            )
            self._conn.commit()
            created = self.get_chat_message(mid)
            assert created is not None
            return created

    def update_chat_message(
        self,
        message_id: str,
        *,
        answer: str | None = None,
        status: str | None = None,
        error: str | None = None,
        clear_error: bool = False,
        sources_count: int | None = None,
        cached_count: int | None = None,
        duration_ms: float | None = None,
    ) -> dict[str, Any] | None:
        if status is not None and status not in self._VALID_CHAT_STATUSES:
            raise ValueError(f"Invalid chat message status '{status}'")
        sets: list[str] = []
        params: list[Any] = []
        if answer is not None:
            sets.append("answer = ?")
            params.append(answer)
        if status is not None:
            sets.append("status = ?")
            params.append(status)
        if clear_error:
            sets.append("error = NULL")
        elif error is not None:
            sets.append("error = ?")
            params.append(error)
        if sources_count is not None:
            sets.append("sources_count = ?")
            params.append(int(sources_count))
        if cached_count is not None:
            sets.append("cached_count = ?")
            params.append(int(cached_count))
        if duration_ms is not None:
            sets.append("duration_ms = ?")
            params.append(float(duration_ms))
        if not sets:
            return self.get_chat_message(message_id)

        now = datetime.now(timezone.utc).isoformat()
        sets.append("updated_at = ?")
        params.append(now)
        params.append(message_id)
        with self._lock:
            row = self._conn.execute(
                "SELECT session_id FROM chat_message WHERE id = ?", (message_id,)
            ).fetchone()
            if not row:
                return None
            self._conn.execute(f"UPDATE chat_message SET {', '.join(sets)} WHERE id = ?", params)
            self._conn.execute(
                "UPDATE chat_session SET updated_at = ? WHERE id = ?",
                (now, str(row["session_id"])),
            )
            self._conn.commit()
        return self.get_chat_message(message_id)

    def reconcile_interrupted_chat_messages(
        self, active_run_ids: set[str] | None = None
    ) -> dict[str, int]:
        """Reconcile leftover `streaming` chat messages against actual `run` records."""
        active = active_run_ids or set()
        now = datetime.now(timezone.utc).isoformat()
        counts = {"done": 0, "error": 0, "cancelled": 0, "interrupted": 0, "skipped_active": 0}
        with self._lock:
            rows = self._conn.execute(
                "SELECT id, session_id, run_id, answer, duration_ms "
                "FROM chat_message WHERE status = 'streaming'"
            ).fetchall()
            if not rows:
                return counts
            touched_sessions: set[str] = set()
            for msg in rows:
                msg_id = str(msg["id"])
                sess_id = str(msg["session_id"])
                run_id = str(msg["run_id"]) if msg["run_id"] is not None else None
                if run_id and run_id in active:
                    counts["skipped_active"] += 1
                    continue

                if not run_id:
                    self._conn.execute(
                        "UPDATE chat_message SET status = 'interrupted', updated_at = ? "
                        "WHERE id = ?",
                        (now, msg_id),
                    )
                    counts["interrupted"] += 1
                    touched_sessions.add(sess_id)
                    continue

                run_row = self._conn.execute(
                    "SELECT status, wall_ms FROM run WHERE id = ?", (run_id,)
                ).fetchone()
                if not run_row:
                    self._conn.execute(
                        "UPDATE chat_message SET status = 'interrupted', updated_at = ? "
                        "WHERE id = ?",
                        (now, msg_id),
                    )
                    counts["interrupted"] += 1
                    touched_sessions.add(sess_id)
                    continue

                r_status = str(run_row["status"] or "")
                existing_ans = str(msg["answer"] or "")
                existing_dur = msg["duration_ms"]
                wall_ms = run_row["wall_ms"]
                dur_to_save = existing_dur if existing_dur is not None else wall_ms

                if r_status == "finished":
                    nr_rows = self._conn.execute(
                        "SELECT outputs, error FROM node_run WHERE run_id = ? ORDER BY rowid",
                        (run_id,),
                    ).fetchall()
                    recovered_ans, _ = self._extract_recovered_answer(nr_rows)
                    ans_to_save = (
                        recovered_ans
                        if recovered_ans and len(recovered_ans) >= len(existing_ans)
                        else existing_ans
                    )
                    self._conn.execute(
                        "UPDATE chat_message "
                        "SET status = 'done', answer = ?, duration_ms = ?, updated_at = ? "
                        "WHERE id = ?",
                        (ans_to_save, dur_to_save, now, msg_id),
                    )
                    counts["done"] += 1
                    touched_sessions.add(sess_id)
                elif r_status == "error":
                    nr_rows = self._conn.execute(
                        "SELECT outputs, error FROM node_run WHERE run_id = ? ORDER BY rowid",
                        (run_id,),
                    ).fetchall()
                    _, last_err = self._extract_recovered_answer(nr_rows)
                    self._conn.execute(
                        "UPDATE chat_message "
                        "SET status = 'error', error = COALESCE(error, ?), "
                        "duration_ms = ?, updated_at = ? "
                        "WHERE id = ?",
                        (last_err, dur_to_save, now, msg_id),
                    )
                    counts["error"] += 1
                    touched_sessions.add(sess_id)
                elif r_status == "cancelled":
                    self._conn.execute(
                        "UPDATE chat_message "
                        "SET status = 'cancelled', duration_ms = ?, updated_at = ? "
                        "WHERE id = ?",
                        (dur_to_save, now, msg_id),
                    )
                    counts["cancelled"] += 1
                    touched_sessions.add(sess_id)
                else:
                    # Stale 'running', 'pending', or 'interrupted' run that is no longer alive
                    self._conn.execute(
                        "UPDATE chat_message "
                        "SET status = 'interrupted', duration_ms = ?, updated_at = ? "
                        "WHERE id = ?",
                        (dur_to_save, now, msg_id),
                    )
                    counts["interrupted"] += 1
                    touched_sessions.add(sess_id)

            for sid in touched_sessions:
                self._conn.execute(
                    "UPDATE chat_session SET updated_at = ? WHERE id = ?", (now, sid)
                )
            self._conn.commit()
        return counts

    def import_legacy_chat_turns(
        self,
        *,
        workflow_id: str,
        workflow_name: str,
        turns: list[dict[str, Any]],
    ) -> dict[str, Any] | None:
        """Transactional one-time migration from legacy localStorage chatTurns."""
        clean_turns = [
            t for t in turns if isinstance(t, dict) and str(t.get("query") or "").strip()
        ]
        if not clean_turns:
            return None
        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            if self._conn.in_transaction:
                self._conn.rollback()
            self._conn.execute("BEGIN IMMEDIATE")
            try:
                existing_row = self._conn.execute(
                    "SELECT COUNT(*) AS cnt FROM chat_session"
                ).fetchone()
                if existing_row and int(existing_row["cnt"]) > 0:
                    self._conn.rollback()
                    return None

                first_query = str(clean_turns[0].get("query") or "").strip()
                title = (
                    (first_query[:45].rstrip() + "...") if len(first_query) > 48 else first_query
                )
                title = title.replace("\n", " ")[:120] or "Previous chat"
                sid = f"chat_{uuid.uuid4().hex[:12]}"
                clean_wf_name = (workflow_name or "").strip()[:160]
                self._conn.execute(
                    """
                    INSERT INTO chat_session (
                        id, workflow_id, workflow_name, title, created_at, updated_at
                    )
                    VALUES (?, ?, ?, ?, ?, ?)
                    """,
                    (sid, workflow_id, clean_wf_name, title, now, now),
                )

                seen_runs: set[str] = set()
                inserted = 0
                for idx, turn in enumerate(clean_turns):
                    raw_run = turn.get("run_id") or turn.get("runId")
                    run_id = str(raw_run).strip() if raw_run is not None else ""
                    run_id = run_id or None
                    if run_id:
                        if run_id in seen_runs:
                            continue
                        seen_runs.add(run_id)
                    raw_status = str(turn.get("status") or "done").lower()
                    status = raw_status if raw_status in self._VALID_CHAT_STATUSES else "done"
                    if status == "streaming":
                        status = "interrupted"
                    created_raw = turn.get("created_at") or turn.get("createdAt")
                    ts: str
                    if isinstance(created_raw, (int, float)) and not isinstance(created_raw, bool):
                        try:
                            ts = datetime.fromtimestamp(
                                float(created_raw) / 1000.0, tz=timezone.utc
                            ).isoformat()
                        except (OSError, OverflowError, ValueError):
                            ts = (
                                datetime.now(timezone.utc) + timedelta(milliseconds=idx)
                            ).isoformat()
                    elif isinstance(created_raw, str) and created_raw.strip():
                        ts = created_raw.strip()[:64]
                    else:
                        ts = (datetime.now(timezone.utc) + timedelta(milliseconds=idx)).isoformat()
                    raw_err = turn.get("error")
                    clean_err = str(raw_err)[:4000] if raw_err else None
                    try:
                        sources_count = max(
                            0, int(turn.get("sources_count") or turn.get("sourcesCount") or 0)
                        )
                    except (TypeError, ValueError):
                        sources_count = 0
                    try:
                        cached_count = max(
                            0, int(turn.get("cached_count") or turn.get("cachedCount") or 0)
                        )
                    except (TypeError, ValueError):
                        cached_count = 0
                    raw_dur = (
                        turn.get("duration_ms")
                        if turn.get("duration_ms") is not None
                        else turn.get("durationMs")
                    )
                    duration_ms: float | None = None
                    if raw_dur is not None and not isinstance(raw_dur, bool):
                        try:
                            parsed_dur = float(raw_dur)
                            if math.isfinite(parsed_dur) and parsed_dur >= 0:
                                duration_ms = parsed_dur
                        except (TypeError, ValueError):
                            duration_ms = None
                    mid = f"msg_{uuid.uuid4().hex[:12]}"
                    self._conn.execute(
                        """
                        INSERT INTO chat_message (
                            id, session_id, run_id, client_request_id, workflow_id,
                            workflow_name_snapshot, query, answer, status, error,
                            sources_count, cached_count, duration_ms, created_at, updated_at
                        )
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            mid,
                            sid,
                            run_id,
                            None,
                            workflow_id,
                            clean_wf_name,
                            str(turn.get("query") or "")[:16_000],
                            str(turn.get("answer") or "")[:128_000],
                            status,
                            clean_err,
                            sources_count,
                            cached_count,
                            duration_ms,
                            ts,
                            ts,
                        ),
                    )
                    inserted += 1

                self._conn.commit()
                return {
                    "session_id": sid,
                    "title": title,
                    "imported_count": inserted,
                }
            except Exception:
                if self._conn.in_transaction:
                    self._conn.rollback()
                raise

    def _tighten_db_permissions(self) -> None:
        """Restrict SQLite DB and sidecar files to owner-only (0o600) on POSIX hosts."""
        if os.name == "nt" or self._is_memory:
            return
        for suffix in ("", "-wal", "-shm"):
            candidate = f"{self._db_path}{suffix}"
            if os.path.exists(candidate):
                try:
                    os.chmod(candidate, 0o600)
                except OSError:
                    pass

    def __enter__(self) -> "RunStore":
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()

    def close(self) -> None:
        with self._lock:
            self._conn.close()
