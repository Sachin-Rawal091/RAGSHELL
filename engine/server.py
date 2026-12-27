"""FastAPI Engine Server — API endpoints, WebSocket event streaming, and token security.

Hard rule 9: The engine binds to 127.0.0.1 on a random port and requires
the per-launch token from Electron main.
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import logging
import os
import secrets
import sqlite3
import sys
import threading
import time
import uuid
from collections import OrderedDict
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from fastapi import (
    Body,
    Depends,
    FastAPI,
    Header,
    HTTPException,
    Query,
    Request,
    Security,
    WebSocket,
    WebSocketDisconnect,
    status,
)
from fastapi.responses import JSONResponse, Response
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import BaseModel, Field

from engine.comparison_alignment import ALIGNMENT_VERSION, align_workflows
from engine.comparison_recovery import ComparisonRecoveryManager, graph_has_side_effects
from engine.comparison_scoring import (
    JUDGE_PROMPT_VERSION,
    JUDGE_SCHEMA_VERSION,
    SCORING_VERSION,
)
from engine.env_loader import get_loaded_env_file, load_project_env
from engine.events import RunEvent
from engine.executor import Executor
from engine.graph import GraphDefinition, compute_downstream_nodes
from engine.graph_transform import GraphTransformError, SwapOperation
from engine.kb_locks import get_kb_mutation_lock
from engine.logging_config import register_runtime_secret_provider
from engine.manifest import NodeManifest
from engine.paths import (
    DEFAULT_LANCEDB_SENTINEL,
    migrate_legacy_data_if_needed,
    resolve_runtime_paths,
)
from engine.providers import (
    BUILTIN_PROFILE_DEFAULTS,
    PROVIDER_SPECS,
    _collect_litellm_catalog_models,
    _get_stored_or_builtin_profile,
    _validate_provider_api_base,
    default_secret_ref,
    get_env_api_key,
    get_provider_catalog,
    list_effective_profiles,
    probe_provider_models,
)
from engine.registry import NodeRegistry
from engine.sdk_installer import (
    compute_worker_command_hash,
    detect_repo_python,
    format_sdk_install_command,
    install_bundled_sdk,
    probe_sdk_on_disk,
    scaffold_worker_file,
)
from engine.security import (
    TRUSTED,
    UNTRUSTED,
    assert_directory_confined,
    collect_authorized_roots,
    compute_workflow_trust_hash,
    find_graph_security_risks,
    is_path_within_roots,
    normalize_origin,
    reject_reparse_or_symlink,
    validate_resource_id,
)
from engine.store import RunStore
from engine.templates import ALL_TEMPLATES
from engine.vector_store_registry import (
    DEFAULT_VECTOR_STORE_BACKEND,
    get_vector_store_backend,
    list_vector_store_backends,
)
from engine.worker import WorkerManager
from engine.workflow_compare import (
    MAX_CASES,
    ComparisonProtocol,
    ComparisonTestCaseInput,
    JudgeAuthorizationError,
    JudgeConfigSpec,
    _stable_hash,
    evaluate_index_and_corpus_consistency,
    inspect_judge_requirement,
    resolve_workflow_reference,
    run_comparison_job,
    run_counterfactual_swap,
    validate_judge_grant,
)
from engine.wrapper import BoundedNodeCache
from nodes import register_stub_nodes

logger = logging.getLogger(__name__)


class WorkflowPayload(BaseModel):
    name: str
    graph: dict[str, Any]
    mode: str = "query"
    imported: bool = False


class WorkflowRenamePayload(BaseModel):
    name: str = Field(..., min_length=1, max_length=120)


class TrustHashPayload(BaseModel):
    trust_hash: str


class TrustWorkflowConfirmPayload(BaseModel):
    expected_trust_hash: str | None = None


class PathAuthorizePayload(BaseModel):
    path: str
    kind: str = "directory"


class RunRequest(BaseModel):
    graph: GraphDefinition
    inputs: dict[str, Any] = Field(default_factory=dict)
    workflow_id: str | None = None
    run_id: str | None = None
    chat_session_id: str | None = None
    mode: str | None = None
    wait: bool = True
    from_node_id: str | None = None
    bypass_cache: bool = False


class ChatSessionCreateRequest(BaseModel):
    workflow_id: str = Field(min_length=1, max_length=128)
    workflow_name: str = Field(default="", max_length=160)
    title: str = Field(default="New chat", max_length=120)


class ChatSessionRenameRequest(BaseModel):
    title: str = Field(min_length=1, max_length=120)


class ChatMessageUpsertRequest(BaseModel):
    run_id: str | None = Field(default=None, max_length=128)
    client_request_id: str | None = Field(default=None, max_length=128)
    workflow_id: str = Field(min_length=1, max_length=128)
    workflow_name_snapshot: str = Field(default="", max_length=160)
    query: str = Field(min_length=1, max_length=16_000)
    answer: str = Field(default="", max_length=128_000)
    status: str = Field(default="streaming", max_length=32)
    replace_message_id: str | None = Field(default=None, max_length=128)
    error: str | None = Field(default=None, max_length=8_000)
    sources_count: int = Field(default=0, ge=0, le=10_000)
    cached_count: int = Field(default=0, ge=0, le=10_000)
    duration_ms: float | None = Field(default=None, ge=0.0, allow_inf_nan=False)


class ChatMessageUpdateRequest(BaseModel):
    answer: str | None = Field(default=None, max_length=128_000)
    status: str | None = Field(default=None, max_length=32)
    error: str | None = Field(default=None, max_length=8_000)
    clear_error: bool = False
    sources_count: int | None = Field(default=None, ge=0, le=10_000)
    cached_count: int | None = Field(default=None, ge=0, le=10_000)
    duration_ms: float | None = Field(default=None, ge=0.0, allow_inf_nan=False)


class LegacyChatTurnInput(BaseModel):
    run_id: str | None = Field(default=None, max_length=128)
    runId: str | None = Field(default=None, max_length=128)
    query: str = Field(min_length=1, max_length=16_000)
    answer: str = Field(default="", max_length=128_000)
    status: str = Field(default="done", max_length=32)
    error: str | None = Field(default=None, max_length=8_000)
    sources_count: int = Field(default=0, ge=0, le=10_000)
    sourcesCount: int | None = Field(default=None, ge=0, le=10_000)
    cached_count: int = Field(default=0, ge=0, le=10_000)
    cachedCount: int | None = Field(default=None, ge=0, le=10_000)
    duration_ms: float | None = Field(default=None, ge=0.0, allow_inf_nan=False)
    durationMs: float | None = Field(default=None, ge=0.0, allow_inf_nan=False)
    created_at: str | float | int | None = None
    createdAt: str | float | int | None = None


class ChatLegacyImportRequest(BaseModel):
    workflow_id: str = Field(min_length=1, max_length=128)
    workflow_name: str = Field(default="", max_length=160)
    turns: list[LegacyChatTurnInput] = Field(default_factory=list, max_length=200)


class KnowledgeBasePatchRequest(BaseModel):
    display_name: str | None = Field(default=None, max_length=120)
    description: str | None = Field(default=None, max_length=500)


class KnowledgeBaseFreezeRequest(BaseModel):
    frozen: bool


def compute_run_request_fingerprint(payload: RunRequest) -> str:
    """Compute canonical SHA-256 fingerprint for idempotent POST /runs validation."""
    graph_data = payload.graph.model_dump(mode="json")
    nodes = sorted(
        graph_data.get("nodes", []),
        key=lambda n: str(n.get("id", "")),
    )
    edges = sorted(
        graph_data.get("edges", []),
        key=lambda e: (
            str(e.get("source_node", "")),
            str(e.get("source_port", "")),
            str(e.get("target_node", "")),
            str(e.get("target_port", "")),
        ),
    )
    canonical = {
        "graph": {
            "id": graph_data.get("id"),
            "name": graph_data.get("name"),
            "nodes": nodes,
            "edges": edges,
        },
        "inputs": payload.inputs,
        "workflow_id": payload.workflow_id,
        "from_node_id": payload.from_node_id,
        "bypass_cache": bool(payload.bypass_cache),
    }
    encoded = json.dumps(canonical, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


_UNCACHEABLE_NODE_TYPES = frozenset({"folder_loader", "file_loader", "lancedb_store"})
_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1", "[::1]"})


def _extract_host_without_port(host_header: str | None) -> str:
    """Extract normalized hostname from an HTTP Host header, rejecting malformed suffixes."""
    raw = (host_header or "").strip().lower()
    if not raw or any(ch.isspace() for ch in raw) or "@" in raw or "/" in raw:
        return ""
    if raw.startswith("["):
        end = raw.find("]")
        if end == -1:
            return ""
        rest = raw[end + 1 :]
        if rest:
            if not rest.startswith(":") or not rest[1:].isdigit():
                return ""
        return raw[: end + 1]
    if ":" in raw:
        host, port_part = raw.rsplit(":", 1)
        if not port_part.isdigit():
            return ""
        return host
    return raw


def _is_loopback_origin(origin_header: str | None) -> bool:
    """Validate optional Origin header on WebSockets to block cross-site/rebinding calls."""
    if not origin_header:
        return True
    low = origin_header.strip().lower()
    if low == "null" or low.startswith("file://"):
        return False
    if low == "app://bundle" or low.startswith("app://bundle/"):
        return True
    try:
        parsed = urlsplit(low)
    except Exception:
        return False
    if parsed.scheme not in ("http", "https"):
        return False
    if parsed.username is not None or parsed.password is not None:
        return False
    hostname = (parsed.hostname or "").lower()
    return hostname in ("127.0.0.1", "localhost", "::1")


class ProviderProfilePayload(BaseModel):
    provider: str
    base_url: str | None = None
    secret_ref: str | None = None


class ProviderTestRequest(BaseModel):
    provider: str
    base_url: str | None = None
    profile_id: str | None = None
    api_key: str | None = None


class SecretPayload(BaseModel):
    value: str


class SecretBatchPayload(BaseModel):
    secrets: dict[str, str] = Field(default_factory=dict)


class WorkerScaffoldRequest(BaseModel):
    repo_path: str
    filename: str = "ragshell_node.py"
    node_id: str | None = None
    overwrite: bool = False


class WorkerRegisterRequest(BaseModel):
    repo_path: str
    worker_id: str | None = None
    name: str | None = None
    entrypoint: str | None = None
    command: list[str] | None = None
    python_path: str | None = None
    cwd: str | None = None
    secret_refs: list[str] = Field(default_factory=list)
    env_passthrough: list[str] = Field(default_factory=list)
    allow_proxy_env: bool = False
    install_sdk: bool = False
    cacheable: bool | None = None
    startup_timeout: float = 15.0


class DeleteIndexDocumentsRequest(BaseModel):
    asset_ids: list[str] = Field(..., min_length=1, max_length=200)


class ClearVectorStoresRequest(BaseModel):
    confirm: bool = False
    backend: str | None = None
    uri: str | None = None
    include_unregistered: bool = True


class WorkerApprovePayload(BaseModel):
    install_sdk: bool = False
    startup_timeout: float = 15.0
    expected_command_hash: str | None = None


class BootVerifyPayload(BaseModel):
    client_challenge: str
    client_hmac: str


class JudgeGrantRequest(BaseModel):
    provider_profile: str = "auto"
    model: str = Field(max_length=256)
    api_base: str | None = Field(default=None, max_length=2048)
    ttl_seconds: int = Field(default=900, ge=30, le=1800)
    workflow_a_ref: str | None = None
    workflow_b_ref: str | None = None
    expected_origin: str | None = None
    expected_provider: str | None = None
    expected_model: str | None = None


class ComparisonPreviewRequest(BaseModel):
    workflow_a_ref: str
    workflow_b_ref: str
    judge_config: JudgeConfigSpec | None = None
    cases: list[ComparisonTestCaseInput] = Field(default_factory=list)


class ComparisonCreateRequest(BaseModel):
    workflow_a_ref: str
    workflow_b_ref: str
    cases: list[ComparisonTestCaseInput] = Field(min_length=1, max_length=MAX_CASES)
    protocol: ComparisonProtocol = Field(default_factory=ComparisonProtocol)
    judge_config: JudgeConfigSpec | None = None
    dataset_name: str | None = Field(default=None, max_length=120)
    expected_graph_a_hash: str | None = None
    expected_graph_b_hash: str | None = None
    client_request_id: str | None = None
    wait: bool = False


class ComparisonSwapRequest(BaseModel):
    case_id: str
    operation: SwapOperation
    client_request_id: str | None = None
    wait: bool = True


class WsTicketRequest(BaseModel):
    run_id: str


class RunPurgeRequest(BaseModel):
    dry_run: bool = True
    older_than_days: float | None = None
    keep_latest: int | None = None
    status: str | None = None


def create_app(
    store: RunStore | None = None,
    registry: NodeRegistry | None = None,
    auth_token: str | None = None,
    default_lancedb_uri: str | None = None,
    allow_test_hosts: bool | None = None,
    allowed_hosts: set[str] | list[str] | None = None,
    main_secret: str | None = None,
    boot_nonce: str | None = None,
    require_boot_nonce: bool = False,
    docs_enabled: bool | None = None,
    close_store_on_shutdown: bool | None = None,
) -> FastAPI:
    """Create and configure the FastAPI engine application."""
    runtime_paths = resolve_runtime_paths()
    owns_store = store is None
    should_close_store = (
        close_store_on_shutdown if close_store_on_shutdown is not None else owns_store
    )
    if store is None:
        if not os.environ.get("PYTEST_CURRENT_TEST") and not os.environ.get(
            "RAGSHELL_SKIP_LEGACY_MIGRATION"
        ):
            migrate_legacy_data_if_needed(
                target_db_path=runtime_paths.db_path,
                target_lancedb_uri=runtime_paths.lancedb_uri,
            )
        if str(runtime_paths.db_path) != ":memory:":
            runtime_paths.db_path.parent.mkdir(parents=True, exist_ok=True)
        resolved_lancedb_uri = default_lancedb_uri or str(runtime_paths.lancedb_uri)
        store = RunStore(runtime_paths.db_path, default_lancedb_uri=resolved_lancedb_uri)
    else:
        env_lance = (os.environ.get("RAGSHELL_LANCEDB_URI") or "").strip()
        if default_lancedb_uri is not None:
            resolved_lancedb_uri = default_lancedb_uri
        elif env_lance:
            resolved_lancedb_uri = env_lance
        elif (os.environ.get("RAGSHELL_DATA_DIR") or "").strip():
            resolved_lancedb_uri = str(runtime_paths.lancedb_uri)
        else:
            resolved_lancedb_uri = DEFAULT_LANCEDB_SENTINEL

    if registry is None:
        registry = NodeRegistry()
        register_stub_nodes(registry)

    # Resolve security token
    token = auth_token or os.environ.get("RAGSHELL_AUTH_TOKEN")
    if not token:
        token = secrets.token_urlsafe(32)

    @asynccontextmanager
    async def _lifespan(app_instance: FastAPI):
        try:
            yield
        finally:
            app_instance.state.worker_manager.stop_all()
            unregister = getattr(app_instance.state, "unregister_log_secret_provider", None)
            if callable(unregister):
                unregister()
            if should_close_store:
                store_obj = getattr(app_instance.state, "store", None)
                close_fn = getattr(store_obj, "close", None)
                if callable(close_fn):
                    try:
                        close_fn()
                    except Exception:
                        pass

    effective_boot_nonce = (
        boot_nonce
        if boot_nonce is not None
        else (os.environ.get("RAGSHELL_BOOT_NONCE") or "").strip()
    ) or None
    if require_boot_nonce and not effective_boot_nonce:
        raise ValueError("require_boot_nonce=True requires a non-empty boot_nonce.")

    enable_docs = (
        docs_enabled
        if docs_enabled is not None
        else (os.environ.get("RAGSHELL_ENABLE_DOCS") == "1")
    )
    app = FastAPI(
        title="Ragshell Engine",
        version="0.1.0",
        lifespan=_lifespan,
        docs_url="/docs" if enable_docs else None,
        redoc_url="/redoc" if enable_docs else None,
        openapi_url="/openapi.json" if enable_docs else None,
    )
    security = HTTPBearer(auto_error=False)
    resolved_hosts = set(allowed_hosts) if allowed_hosts is not None else set(_LOOPBACK_HOSTS)
    enable_test_hosts = (
        allow_test_hosts
        if allow_test_hosts is not None
        else bool(os.environ.get("PYTEST_CURRENT_TEST"))
    )
    if enable_test_hosts and allowed_hosts is None:
        resolved_hosts.add("testserver")
    allowed_hosts = resolved_hosts

    @app.middleware("http")
    async def enforce_loopback_host(request: Request, call_next: Any) -> Any:
        raw_host = request.headers.get("host")
        host = _extract_host_without_port(raw_host)
        if raw_host is not None and host not in allowed_hosts:
            return JSONResponse(
                status_code=status.HTTP_403_FORBIDDEN,
                content={"detail": f"Disallowed Host header: {raw_host!r}"},
            )
        if raw_host is None:
            return JSONResponse(
                status_code=status.HTTP_403_FORBIDDEN,
                content={"detail": "Missing Host header"},
            )

        origin = request.headers.get("origin")
        if origin is not None:
            if not _is_loopback_origin(origin):
                return JSONResponse(
                    status_code=status.HTTP_403_FORBIDDEN,
                    content={"detail": f"Disallowed Origin header: {origin!r}"},
                )
            if request.method == "OPTIONS":
                return Response(
                    status_code=status.HTTP_204_NO_CONTENT,
                    headers={
                        "Access-Control-Allow-Origin": origin,
                        "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
                        "Access-Control-Allow-Headers": "Authorization, Content-Type",
                        "Access-Control-Max-Age": "600",
                        "Vary": "Origin",
                    },
                )

        response = await call_next(request)
        if origin is not None:
            response.headers["Access-Control-Allow-Origin"] = origin
            response.headers["Vary"] = "Origin"
        return response

    async def verify_token(
        credentials: HTTPAuthorizationCredentials | None = Security(security),
    ) -> str:
        if not credentials or credentials.scheme.lower() != "bearer":
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Missing or invalid authentication scheme",
            )
        if not secrets.compare_digest(credentials.credentials, token):
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Invalid per-launch authentication token",
            )
        return credentials.credentials

    async def verify_main_secret(request: Request) -> None:
        presented = request.headers.get("x-ragshell-main-secret") or ""
        if not presented or not secrets.compare_digest(presented, app.state.main_secret):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Privileged confirmation requires Electron Main secret.",
            )

    def _validate_id_or_400(raw_id: str, *, label: str) -> str:
        try:
            return validate_resource_id(raw_id, label=label)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    def _assert_authorized_dir_or_4xx(raw_path: str) -> tuple[Path, list[Path]]:
        roots = collect_authorized_roots(app.state.store, include_workspace_data=False)
        try:
            return assert_directory_confined(raw_path, authorized_roots=roots), roots
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=str(exc))
        except FileNotFoundError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    def _get_event_stream_lock(run_id: str) -> threading.Lock:
        with app.state.event_locks_guard:
            lock = app.state.event_locks.get(run_id)
            if lock is None:
                lock = threading.Lock()
                app.state.event_locks[run_id] = lock
            return lock

    def _active_protected_run_ids() -> set[str]:
        protected = {rid for rid, t in app.state.active_tasks.items() if not t.done()}
        for rid, queues in app.state.active_event_queues.items():
            if queues:
                protected.add(rid)
        return protected

    def _cleanup_run_stream_state(run_id: str) -> None:
        app.state.event_history.pop(run_id, None)
        app.state.event_seq.pop(run_id, None)
        app.state.event_oldest_seq.pop(run_id, None)
        app.state.run_fingerprints.pop(run_id, None)
        with app.state.event_locks_guard:
            if not app.state.active_event_queues.get(run_id):
                app.state.event_locks.pop(run_id, None)

    _MAX_EVENT_HISTORY_RUNS = 12

    def _init_event_history(*run_ids: str) -> None:
        protected = set(run_ids) | _active_protected_run_ids()
        for rid in run_ids:
            with _get_event_stream_lock(rid):
                app.state.event_history[rid] = []
                app.state.event_seq[rid] = 0
                app.state.event_oldest_seq[rid] = 1
        if len(app.state.event_history) > _MAX_EVENT_HISTORY_RUNS:
            for oldest_key in list(app.state.event_history.keys()):
                if len(app.state.event_history) <= _MAX_EVENT_HISTORY_RUNS:
                    break
                if oldest_key in protected:
                    continue
                _cleanup_run_stream_state(oldest_key)

    def _remember_trusted_hash(digest: str) -> None:
        if len(app.state.trusted_inline_hashes) >= 256:
            app.state.trusted_inline_hashes.clear()
        app.state.trusted_inline_hashes.add(digest)

    def _current_worker_maps() -> tuple[dict[str, dict[str, Any]], dict[str, str]]:
        workers = app.state.store.list_wrapped_workers()
        by_id = {str(w["id"]): w for w in workers}
        hashes = {str(w["id"]): str(w.get("command_hash") or "") for w in workers}
        return by_id, hashes

    def _check_graph_trust_or_403(
        graph_obj: Any, *, workflow_id: str | None = None
    ) -> JSONResponse | None:
        worker_recs, worker_hashes = _current_worker_maps()
        graph_hash = compute_workflow_trust_hash(graph_obj, worker_command_hashes=worker_hashes)

        saved_untrusted = False
        is_trusted = graph_hash in app.state.trusted_inline_hashes
        if not is_trusted and workflow_id:
            wf = app.state.store.get_workflow_trust_meta(workflow_id)
            if wf and wf.get("trust_level") == TRUSTED and wf.get("trust_hash") == graph_hash:
                is_trusted = True
            elif wf and wf.get("trust_level") != TRUSTED:
                saved_untrusted = True

        if is_trusted:
            return None

        risks = find_graph_security_risks(
            graph_obj,
            builtin_node_ids=app.state.builtin_node_ids,
            worker_records=worker_recs,
            store=app.state.store,
            default_lancedb_uri=app.state.default_lancedb_uri,
            saved_untrusted=saved_untrusted,
        )
        if not risks:
            return None

        app.state.pending_trust_previews[graph_hash] = {
            "trust_hash": graph_hash,
            "workflow_id": workflow_id,
            "risks": risks,
        }
        app.state.pending_trust_previews.move_to_end(graph_hash)
        while len(app.state.pending_trust_previews) > 100:
            app.state.pending_trust_previews.popitem(last=False)

        return JSONResponse(
            status_code=status.HTTP_403_FORBIDDEN,
            content={
                "code": "WORKFLOW_UNTRUSTED",
                "detail": (
                    "This workflow contains privileged operations and requires explicit trust "
                    "confirmation before execution."
                ),
                "workflow_id": workflow_id,
                "trust_hash": graph_hash,
                "risks": risks,
            },
        )

    # Load .env before initializing app state so env vars are available immediately
    load_project_env()

    # Store state on app
    recovered_count = store.recover_stale_runs()
    if recovered_count:
        logger.warning(
            "Recovered %d stale running/pending run(s) -> interrupted.", recovered_count
        )
    chat_reconciled = store.reconcile_interrupted_chat_messages(active_run_ids=set())
    if any(chat_reconciled.values()):
        logger.warning("Reconciled interrupted chat messages on startup: %s", chat_reconciled)
    cmp_recovery = ComparisonRecoveryManager(store).recover_unfinished_comparisons()
    if cmp_recovery["comparisons_reconciled"] or cmp_recovery["swaps_reconciled"]:
        logger.warning(
            "Reconciled %d unfinished comparison(s) and %d swap(s) on startup.",
            cmp_recovery["comparisons_reconciled"],
            cmp_recovery["swaps_reconciled"],
        )
    store.apply_retention_policy()
    app.state.store = store
    app.state.registry = registry
    app.state.builtin_node_ids = frozenset(m.id for m in registry.all_manifests())
    app.state.token = token
    app.state.boot_nonce = effective_boot_nonce
    app.state.main_secret = (
        main_secret
        or (os.environ.get("RAGSHELL_MAIN_SECRET") or "").strip()
        or secrets.token_hex(32)
    )
    app.state.trusted_inline_hashes: set[str] = set()
    app.state.pending_trust_previews: OrderedDict[str, dict[str, Any]] = OrderedDict()
    app.state.ws_tickets: OrderedDict[str, tuple[str, float]] = OrderedDict()
    app.state.worker_manager = WorkerManager()
    app.state.default_lancedb_uri = resolved_lancedb_uri
    app.state.runtime_secrets: dict[str, str] = {}

    def _collect_all_engine_secrets() -> list[str]:
        vals: list[str] = list(app.state.runtime_secrets.values())
        for extra in (app.state.token, app.state.main_secret, app.state.boot_nonce):
            if extra:
                vals.append(str(extra))
        vals.extend(list(app.state.ws_tickets.keys()))
        for env_k, env_v in os.environ.items():
            if env_v and any(
                env_k.upper().endswith(sfx) for sfx in ("_API_KEY", "_SECRET", "_TOKEN")
            ):
                vals.append(env_v)
        return vals

    app.state.unregister_log_secret_provider = register_runtime_secret_provider(
        _collect_all_engine_secrets
    )
    app.state.node_cache: BoundedNodeCache = BoundedNodeCache()
    app.state.node_cache_timings: dict[str, float] = {}
    app.state.allowed_hosts = allowed_hosts
    app.state.active_event_queues: dict[
        str, list[tuple[asyncio.AbstractEventLoop, asyncio.Queue[RunEvent]]]
    ] = {}
    app.state.event_history: dict[str, list[RunEvent]] = {}
    app.state.event_locks: dict[str, threading.Lock] = {}
    app.state.event_locks_guard = threading.Lock()
    app.state.event_seq: dict[str, int] = {}
    app.state.event_oldest_seq: dict[str, int] = {}
    app.state.run_create_lock = asyncio.Lock()
    app.state.active_chat_session_runs: dict[str, set[str]] = {}
    app.state.vector_mutation_lock = asyncio.Lock()
    app.state.active_swap_starts = 0
    app.state.run_fingerprints: OrderedDict[str, str] = OrderedDict()
    app.state.active_tasks: dict[str, asyncio.Task[Any]] = {}
    app.state.judge_grants: OrderedDict[str, dict[str, Any]] = OrderedDict()
    app.state.comparison_create_lock = asyncio.Lock()
    app.state.comparison_tasks: dict[str, asyncio.Task[Any]] = {}
    app.state.comparison_swap_tasks: dict[str, asyncio.Task[Any]] = {}
    app.state.cancelled_comparisons: OrderedDict[str, None] = OrderedDict()

    def _resolve_worker_secret_env(secret_refs: list[str]) -> dict[str, str]:
        from engine.security import _is_reserved_control_env_name, _is_sensitive_env_name

        resolved: dict[str, str] = {}
        for ref in secret_refs:
            raw_ref = str(ref).strip()
            if not raw_ref:
                continue
            if ":" in raw_ref and not raw_ref.startswith(("provider:", "provider_key:")):
                env_name, secret_key = raw_ref.split(":", 1)
                env_name = env_name.strip()
                secret_key = secret_key.strip()
            else:
                secret_key = raw_ref
                env_name = raw_ref.split(":")[-1].strip().upper()
                if raw_ref.isidentifier():
                    env_name = raw_ref
            # Never allow injecting control-plane/loader env vars into workers.
            if not env_name.isidentifier() or _is_reserved_control_env_name(env_name):
                continue
            val = app.state.runtime_secrets.get(secret_key)
            if not val and not _is_sensitive_env_name(secret_key):
                val = os.environ.get(secret_key)
            if val:
                resolved[env_name] = val
        return resolved

    def _make_wrapped_worker_run_fn(target_worker_id: str):
        async def _run_wrapped(
            inputs: dict[str, Any], config: dict[str, Any], ctx: Any
        ) -> dict[str, Any]:
            rec = app.state.store.get_wrapped_worker(target_worker_id)
            if not rec:
                raise RuntimeError(f"Wrapped worker '{target_worker_id}' is not registered")

            live_hash = compute_worker_command_hash(
                rec["command"],
                rec.get("cwd"),
                rec.get("secret_refs") or [],
                env_passthrough=rec.get("env_passthrough") or [],
                allow_proxy_env=bool(rec.get("allow_proxy_env", False)),
            )
            approved_hash = rec.get("approved_hash")
            if not approved_hash or live_hash != approved_hash:
                raise PermissionError(
                    f"Wrapped worker '{target_worker_id}' command requires approval before "
                    f"execution: {rec['command']}"
                )

            wm: WorkerManager = app.state.worker_manager
            existing = wm.get_worker(target_worker_id)
            if existing is None or existing.process.poll() is not None:
                extra_env = _resolve_worker_secret_env(rec.get("secret_refs") or [])
                inst = await wm.start_worker(
                    target_worker_id,
                    rec["command"],
                    cwd=rec.get("cwd"),
                    extra_env=extra_env,
                    env_passthrough=rec.get("env_passthrough") or [],
                    allow_proxy_env=bool(rec.get("allow_proxy_env", False)),
                )
                if inst.manifest is not None:
                    updated_manifest = inst.manifest.model_copy(
                        update={
                            "id": target_worker_id,
                            "cacheable": bool(rec.get("cacheable", False)),
                        }
                    )
                    updated_manifest_dict = updated_manifest.model_dump(mode="json")
                    if updated_manifest_dict != rec.get("manifest"):
                        app.state.store.save_wrapped_worker(
                            worker_id=target_worker_id,
                            name=rec["name"],
                            repo_path=rec["repo_path"],
                            command=rec["command"],
                            cwd=rec.get("cwd"),
                            secret_refs=rec.get("secret_refs") or [],
                            env_passthrough=rec.get("env_passthrough") or [],
                            allow_proxy_env=bool(rec.get("allow_proxy_env", False)),
                            manifest=updated_manifest_dict,
                            command_hash=rec["command_hash"],
                            approved_hash=rec.get("approved_hash"),
                            cacheable=bool(rec.get("cacheable", False)),
                        )
                    app.state.registry.register(
                        updated_manifest,
                        _make_wrapped_worker_run_fn(target_worker_id),
                        overwrite=True,
                    )

            return await wm.call_worker(
                target_worker_id,
                inputs=inputs,
                config=config,
                run_id=ctx.run_id,
                node_id=ctx.node_id,
                emit=ctx.emit,
            )

        return _run_wrapped

    # Load ONLY previously approved persisted wrapped workers cleanly at boot (P4-D5 + H-05)
    for persisted_worker in app.state.store.list_wrapped_workers():
        wid = persisted_worker["id"]
        if wid in app.state.builtin_node_ids:
            continue
        approved_hash = persisted_worker.get("approved_hash")
        cmd_hash = persisted_worker.get("command_hash")
        manifest_raw = persisted_worker.get("manifest")
        if not approved_hash or not cmd_hash or approved_hash != cmd_hash or not manifest_raw:
            continue
        try:
            mf_dict = dict(manifest_raw)
            claimed_id = str(mf_dict.get("id") or "").strip()
            if claimed_id and claimed_id in app.state.builtin_node_ids:
                logger.warning(
                    "Refusing boot-time wrapped worker %r claiming built-in id %r",
                    wid,
                    claimed_id,
                )
                continue
            mf_dict["id"] = wid
            mf_dict["cacheable"] = bool(persisted_worker.get("cacheable", False))
            mf = NodeManifest(**mf_dict)
            app.state.registry.register(mf, _make_wrapped_worker_run_fn(wid), overwrite=True)
        except Exception:
            pass

    # --- Endpoints -----------------------------------------------------------

    @app.post("/boot/verify")
    async def verify_boot_challenge(payload: BootVerifyPayload) -> dict[str, str]:
        nonce = app.state.boot_nonce
        if not nonce:
            raise HTTPException(status_code=404, detail="Boot challenge is not enabled.")
        clean_chal = (payload.client_challenge or "").strip()
        if not clean_chal or len(clean_chal) > 256:
            raise HTTPException(status_code=400, detail="Invalid client_challenge")
        expected_client = hmac.new(
            nonce.encode("utf-8"),
            f"client:{clean_chal}".encode("utf-8"),
            hashlib.sha256,
        ).hexdigest()
        if not hmac.compare_digest((payload.client_hmac or "").strip().lower(), expected_client):
            raise HTTPException(status_code=403, detail="Invalid boot nonce proof")
        server_proof = hmac.new(
            nonce.encode("utf-8"),
            f"server:{clean_chal}".encode("utf-8"),
            hashlib.sha256,
        ).hexdigest()
        return {"status": "verified", "server_proof": server_proof}

    @app.post("/ws-ticket", dependencies=[Depends(verify_token)])
    async def issue_ws_ticket(payload: WsTicketRequest) -> dict[str, Any]:
        clean_run_id = _validate_id_or_400(payload.run_id, label="run_id")

        now = time.monotonic()
        tickets: OrderedDict[str, tuple[str, float]] = app.state.ws_tickets
        for k in [tk for tk, (_rid, exp) in tickets.items() if exp <= now]:
            tickets.pop(k, None)
        while len(tickets) >= 128:
            tickets.popitem(last=False)

        ticket = secrets.token_urlsafe(32)
        tickets[ticket] = (clean_run_id, now + 30.0)
        return {"ticket": ticket, "run_id": clean_run_id, "expires_in": 30}

    @app.get("/health", dependencies=[Depends(verify_token)])
    async def get_health() -> dict[str, str]:
        return {"status": "ok", "version": "0.1.0"}

    @app.get("/nodes", response_model=list[NodeManifest], dependencies=[Depends(verify_token)])
    async def list_nodes() -> list[NodeManifest]:
        return app.state.registry.all_manifests()

    # -- Indices & Vector Storage Management (D10, Hard Rule 7) ----------------

    def _invalidate_vector_cache() -> None:
        app.state.node_cache.clear()
        app.state.node_cache_timings.clear()

    def _has_active_vector_consumers() -> bool:
        if any(t is not None and not t.done() for t in list(app.state.active_tasks.values())):
            return True
        if any(t is not None and not t.done() for t in list(app.state.comparison_tasks.values())):
            return True
        if any(
            t is not None and not t.done() for t in list(app.state.comparison_swap_tasks.values())
        ):
            return True
        return int(getattr(app.state, "active_swap_starts", 0)) > 0

    def _assert_no_active_vector_consumers() -> None:
        if _has_active_vector_consumers():
            raise HTTPException(
                status_code=409,
                detail=(
                    "Cannot modify vector storage while a workflow run, ingestion, or "
                    "comparison is active."
                ),
            )

    def _resolve_backend_or_400(backend_id: str | None) -> Any:
        try:
            return get_vector_store_backend(backend_id)
        except KeyError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    def _resolve_backend_and_uri(
        *,
        backend_id: str | None,
        raw_uri: str | None,
    ) -> tuple[Any, str]:
        backend = _resolve_backend_or_400(backend_id)
        candidate = str(raw_uri or app.state.default_lancedb_uri or "")
        if not candidate:
            raise HTTPException(status_code=400, detail="No authorized vector storage URI.")
        try:
            canon_uri = backend.validate_uri(
                candidate,
                store=app.state.store,
                default_uri=app.state.default_lancedb_uri,
            )
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=str(exc))
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        return backend, canon_uri

    def _assert_capability_or_501(
        backend: Any, cap_name: str, store: Any = None, method: str = ""
    ) -> None:
        if not getattr(backend.capabilities, cap_name, False):
            raise HTTPException(
                status_code=501,
                detail=(
                    f"Vector store backend '{backend.backend_id}' does not support '{cap_name}'."
                ),
            )
        if store is not None and method and not callable(getattr(store, method, None)):
            raise HTTPException(
                status_code=501,
                detail=(
                    f"Vector store backend '{backend.backend_id}' does not implement '{method}'."
                ),
            )

    def _hydrate_all_indices_sync(
        records: list[dict[str, Any]], *, include_unregistered: bool = False
    ) -> list[dict[str, Any]]:
        collections_cache: dict[tuple[str, str], set[str] | None] = {}
        hydrated_list: list[dict[str, Any]] = []
        registered_keys: set[tuple[str, str, str]] = set()

        for rec in records:
            hydrated = dict(rec)
            bid = str(hydrated.get("backend") or DEFAULT_VECTOR_STORE_BACKEND).strip().lower()
            try:
                backend = get_vector_store_backend(bid)
            except KeyError:
                hydrated["backend"] = bid
                hydrated["backend_label"] = bid
                hydrated["capabilities"] = {}
                hydrated["record_state"] = "registered"
                hydrated["status"] = "missing"
                hydrated_list.append(hydrated)
                continue

            hydrated["backend"] = backend.backend_id
            hydrated["backend_label"] = backend.display_name
            hydrated["capabilities"] = backend.capabilities.model_dump(mode="json")
            hydrated["record_state"] = "registered"

            raw_uri = str(hydrated.get("uri") or app.state.default_lancedb_uri or "")
            if not raw_uri:
                hydrated["status"] = "missing"
                hydrated_list.append(hydrated)
                continue
            try:
                canon_uri = backend.validate_uri(
                    raw_uri,
                    store=app.state.store,
                    default_uri=app.state.default_lancedb_uri,
                )
            except (PermissionError, ValueError):
                hydrated["status"] = "missing"
                hydrated_list.append(hydrated)
                continue

            hydrated["uri"] = canon_uri
            cache_key = (backend.backend_id, canon_uri)
            if cache_key not in collections_cache:
                if backend.capabilities.requires_local_uri and not Path(canon_uri).is_dir():
                    collections_cache[cache_key] = None
                else:
                    try:
                        collections_cache[cache_key] = backend.list_collections(canon_uri)
                    except Exception:
                        collections_cache[cache_key] = None

            table_names = collections_cache[cache_key]
            coll_name = str(hydrated["collection_name"])
            registered_keys.add((backend.backend_id, canon_uri, coll_name))
            if table_names is None or coll_name not in table_names:
                hydrated["status"] = "missing"
            hydrated_list.append(hydrated)

        # Discover unregistered orphan collections ONLY at the authorized default URI
        # scoped strictly to the default backend (never hand LanceDB's dir to other DBs).
        if include_unregistered and app.state.default_lancedb_uri:
            for meta in list_vector_store_backends():
                bid = meta["id"]
                if bid != DEFAULT_VECTOR_STORE_BACKEND:
                    continue
                backend = get_vector_store_backend(bid)
                if not backend.capabilities.requires_local_uri:
                    continue
                try:
                    canon_default = backend.validate_uri(
                        app.state.default_lancedb_uri,
                        store=app.state.store,
                        default_uri=app.state.default_lancedb_uri,
                    )
                except (PermissionError, ValueError):
                    continue
                cache_key = (bid, canon_default)
                if cache_key not in collections_cache:
                    if not Path(canon_default).is_dir():
                        collections_cache[cache_key] = None
                    else:
                        try:
                            collections_cache[cache_key] = backend.list_collections(canon_default)
                        except Exception as exc:
                            logger.debug("Failed listing collections for '%s': %s", bid, exc)
                            collections_cache[cache_key] = None
                for coll_name in sorted(collections_cache[cache_key] or set()):
                    if (bid, canon_default, coll_name) in registered_keys:
                        continue
                    live_doc_count = 0
                    live_chunk_count = 0
                    live_dim = 0
                    try:
                        st_obj = backend.open_store(canon_default, coll_name)
                        if hasattr(st_obj, "stats_sync"):
                            st_val = st_obj.stats_sync()
                            live_doc_count = int(st_val.document_count)
                            live_chunk_count = int(st_val.chunk_count)
                            live_dim = int(st_val.dimension)
                    except Exception as exc:
                        logger.debug(
                            "Failed reading orphan stats for '%s/%s': %s", bid, coll_name, exc
                        )
                    hydrated_list.append(
                        {
                            "id": f"unregistered:{bid}:{coll_name}",
                            "workflow_id": None,
                            "collection_name": coll_name,
                            "embedder_model": "unknown",
                            "dimension": live_dim,
                            "chunker_hash": "",
                            "prefix_scheme": "",
                            "uri": canon_default,
                            "status": "legacy",
                            "document_count": live_doc_count,
                            "chunk_count": live_chunk_count,
                            "updated_at": "",
                            "backend": bid,
                            "backend_label": backend.display_name,
                            "capabilities": backend.capabilities.model_dump(mode="json"),
                            "record_state": "unregistered",
                            "unregistered": True,
                        }
                    )
        return hydrated_list

    def _hydrate_index_status(rec: dict[str, Any]) -> dict[str, Any]:
        return _hydrate_all_indices_sync([rec], include_unregistered=False)[0]

    @app.get("/vector-stores/backends", dependencies=[Depends(verify_token)])
    async def get_vector_store_backends() -> list[dict[str, Any]]:
        return list_vector_store_backends()

    @app.get("/indices", dependencies=[Depends(verify_token)])
    async def list_indices(
        include_unregistered: bool = Query(default=False),
    ) -> list[dict[str, Any]]:
        records = await asyncio.to_thread(app.state.store.list_index_records)
        return await asyncio.to_thread(
            _hydrate_all_indices_sync, records, include_unregistered=include_unregistered
        )

    @app.get("/indices/{collection_name}", dependencies=[Depends(verify_token)])
    async def get_index(collection_name: str) -> dict[str, Any]:
        clean_name = _validate_id_or_400(collection_name, label="collection_name")
        rec = app.state.store.get_index_record(clean_name)
        if not rec:
            raise HTTPException(status_code=404, detail="Index not found")
        return await asyncio.to_thread(_hydrate_index_status, rec)

    def _resolve_index_target(
        collection_name: str,
        *,
        backend: str | None = None,
        uri: str | None = None,
        capability: str,
        method: str = "",
    ) -> tuple[str, dict[str, Any] | None, Any, str, bool]:
        """Validate collection ID, resolve backend + URI, check capability, check local dir.

        Honors explicit caller ``backend``/``uri`` first so cross-backend or cross-URI
        collections sharing the same ``collection_name`` never misroute onto another KB.
        """
        clean_name = _validate_id_or_400(collection_name, label="collection_name")
        has_explicit_scope = bool((backend and backend.strip()) or (uri and uri.strip()))
        fallback_rec = None if has_explicit_scope else app.state.store.get_index_record(clean_name)
        target_backend_id = (backend.strip() if backend and backend.strip() else None) or (
            fallback_rec.get("backend") if fallback_rec else None
        )
        target_uri = (uri.strip() if uri and uri.strip() else None) or (
            fallback_rec.get("uri") if fallback_rec else None
        )
        adapter, canon_uri = _resolve_backend_and_uri(
            backend_id=target_backend_id, raw_uri=target_uri
        )
        _assert_capability_or_501(adapter, capability)
        rec = app.state.store.get_index_record_by_binding(
            adapter.backend_id, canon_uri, clean_name
        )
        local_dir_exists = (not adapter.capabilities.requires_local_uri) or Path(
            canon_uri
        ).is_dir()
        return clean_name, rec, adapter, canon_uri, local_dir_exists

    @staticmethod
    def _effective_status_after_sync(rec: dict[str, Any]) -> str:
        cur = str(rec.get("status") or "fresh")
        model = str(rec.get("embedder_model") or "").strip().lower()
        if cur == "legacy" or model in ("", "unknown"):
            return "legacy"
        return "fresh"

    @app.get("/indices/{collection_name}/chunks", dependencies=[Depends(verify_token)])
    async def browse_index_chunks(
        collection_name: str,
        q: str = Query(default="", max_length=512),
        limit: int = 30,
        offset: int = 0,
        backend: str | None = Query(default=None),
        uri: str | None = Query(default=None),
    ) -> dict[str, Any]:
        clean_name, rec, adapter, canon_uri, dir_ok = _resolve_index_target(
            collection_name,
            backend=backend,
            uri=uri,
            capability="browse_chunks",
        )
        if not dir_ok:
            if not rec:
                raise HTTPException(status_code=404, detail="Index not found")
            return {"items": [], "total": 0, "truncated": False}
        store_obj = adapter.open_store(canon_uri, clean_name)
        _assert_capability_or_501(
            adapter, "browse_chunks", store=store_obj, method="browse_chunks"
        )
        if not rec:
            existing_colls = await asyncio.to_thread(adapter.list_collections, canon_uri)
            if clean_name not in existing_colls:
                raise HTTPException(status_code=404, detail="Index not found")
        safe_limit = max(1, min(100, int(limit)))
        safe_offset = max(0, int(offset))
        return await store_obj.browse_chunks(query=q, limit=safe_limit, offset=safe_offset)

    @app.get("/indices/{collection_name}/documents", dependencies=[Depends(verify_token)])
    async def list_index_documents(
        collection_name: str,
        q: str = Query(default="", max_length=512),
        backend: str | None = Query(default=None),
        uri: str | None = Query(default=None),
    ) -> dict[str, Any]:
        clean_name, rec, adapter, canon_uri, dir_ok = _resolve_index_target(
            collection_name,
            backend=backend,
            uri=uri,
            capability="list_documents",
        )
        if not dir_ok:
            if not rec:
                raise HTTPException(status_code=404, detail="Index not found")
            return {
                "collection_name": clean_name,
                "backend": adapter.backend_id,
                "backend_label": adapter.display_name,
                "uri": canon_uri,
                "record_state": "registered",
                "documents": [],
                "total_documents": 0,
                "total_chunks": 0,
                "unidentified_chunk_count": 0,
                "recorded_document_count": int(rec.get("document_count") or 0),
                "recorded_chunk_count": int(rec.get("chunk_count") or 0),
                "drift_detected": int(rec.get("chunk_count") or 0) != 0
                or int(rec.get("document_count") or 0) != 0,
                "truncated": False,
            }
        store_obj = adapter.open_store(canon_uri, clean_name)
        _assert_capability_or_501(
            adapter, "list_documents", store=store_obj, method="list_documents"
        )
        if not rec:
            existing_colls = await asyncio.to_thread(adapter.list_collections, canon_uri)
            if clean_name not in existing_colls:
                raise HTTPException(status_code=404, detail="Index not found")
        docs, total_chunks, unidentified_chunks, truncated = await store_obj.list_documents(
            query=q
        )
        if callable(getattr(store_obj, "stats", None)):
            live_stats = await store_obj.stats()
            live_doc_count = int(live_stats.document_count)
            live_chunk_count = int(live_stats.chunk_count)
            live_unidentified = int(live_stats.unidentified_chunk_count)
        else:
            live_doc_count = sum(1 for d in docs if not d.is_unidentified)
            live_chunk_count = int(total_chunks)
            live_unidentified = int(unidentified_chunks)
        rec_docs = int(rec.get("document_count") or 0) if rec else 0
        rec_chunks = int(rec.get("chunk_count") or 0) if rec else 0
        drift = bool(rec is None or rec_docs != live_doc_count or rec_chunks != live_chunk_count)
        return {
            "collection_name": clean_name,
            "backend": adapter.backend_id,
            "backend_label": adapter.display_name,
            "uri": canon_uri,
            "record_state": "registered" if rec else "unregistered",
            "documents": [d.model_dump(mode="json") for d in docs],
            "total_documents": live_doc_count,
            "total_chunks": live_chunk_count,
            "unidentified_chunk_count": live_unidentified,
            "recorded_document_count": rec_docs if rec else None,
            "recorded_chunk_count": rec_chunks if rec else None,
            "drift_detected": drift,
            "truncated": bool(truncated),
        }

    def _raise_if_kb_frozen_409(backend: str, canon_uri: str, coll_name: str) -> None:
        kb = app.state.store.get_knowledge_base_by_binding(backend, canon_uri, coll_name)
        if kb is not None and kb.get("frozen"):
            raise HTTPException(
                status_code=409,
                detail=(
                    f"Knowledge Base '{kb['display_name']}' is frozen "
                    f"(rev {kb['active_revision']}). Unfreeze it before modifying or deleting."
                ),
            )

    async def _docs_manifest_for_store(
        store_obj: Any, *, collection_name: str
    ) -> list[dict[str, Any]]:
        if not hasattr(store_obj, "list_documents"):
            return []
        try:
            docs, _, _, truncated = await store_obj.list_documents(max_scan=None)
        except TypeError:
            # Support pluggable custom store adapters whose signature lacks max_scan.
            docs, _, _, truncated = await store_obj.list_documents()
        if truncated:
            raise RuntimeError(
                f"Document manifest scan for '{collection_name}' was truncated; "
                "refusing to persist an incomplete manifest."
            )
        return [
            {
                "asset_id": d.asset_id,
                "file_name": d.file_name,
                "source": d.source,
                "chunk_count": int(d.chunk_count),
                "content_hash": None if d.is_unidentified else d.asset_id,
                "is_unidentified": bool(d.is_unidentified),
            }
            for d in docs
        ]

    async def _sample_chunker_config(store_obj: Any) -> dict[str, Any] | None:
        fn = getattr(store_obj, "sample_chunker_config_sync", None)
        if not callable(fn):
            return None
        try:
            return await asyncio.to_thread(fn)
        except Exception as exc:
            logger.debug("Could not sample chunker_config from store: %s", exc)
            return None

    def _sync_kb_revision_after_mutation(
        *,
        backend: str,
        canon_uri: str,
        coll_name: str,
        rec: dict[str, Any] | None,
        document_count: int,
        chunk_count: int,
        dimension: int,
        documents: list[dict[str, Any]],
        change_reason: str,
        sampled_chunker_config: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        kb = app.state.store.ensure_knowledge_base(
            backend,
            canon_uri,
            coll_name,
            display_name=coll_name,
            created_by_pipeline_id=None,
        )
        prior = app.state.store.get_latest_knowledge_base_revision(kb["id"])
        rec_is_legacy = str((rec or {}).get("status") or "") == "legacy"
        if prior is not None:
            embedding = dict(prior.get("embedding") or {})
            chunking = dict(prior.get("chunking") or {})
            if dimension and not embedding.get("dimension"):
                embedding["dimension"] = int(dimension)
            if chunking.get("parameters_unknown") and sampled_chunker_config is not None:
                chunking = dict(sampled_chunker_config)
        else:
            raw_model = str((rec or {}).get("embedder_model") or "").strip()
            known_model = raw_model if raw_model and raw_model.lower() != "unknown" else None
            raw_prefix = str((rec or {}).get("prefix_scheme") or "").strip()
            raw_chunker = str((rec or {}).get("chunker_hash") or "").strip()
            is_legacy_emb = rec_is_legacy or known_model is None
            embedding = {
                "provider": None,
                "model": known_model,
                "dimension": int(dimension or (rec or {}).get("dimension") or 0) or None,
                "prefix_scheme": raw_prefix if not is_legacy_emb else (raw_prefix or None),
                **({"legacy": True} if is_legacy_emb else {}),
            }
            if sampled_chunker_config is not None:
                chunking = dict(sampled_chunker_config)
            elif rec_is_legacy or not raw_chunker:
                chunking = {
                    "legacy": True,
                    "chunker_hash": raw_chunker or None,
                    "parameters_unknown": True,
                }
            else:
                chunking = {
                    "chunker_hash": raw_chunker,
                    "parameters_unknown": True,
                }
        return app.state.store.record_knowledge_base_revision(
            kb["id"],
            ingestion_pipeline_id=None,
            embedding=embedding,
            chunking=chunking,
            documents=documents,
            document_count=document_count,
            chunk_count=chunk_count,
            change_reason=change_reason,
            source_run_id=None,
        )

    async def _reconcile_index_locked(
        clean_name: str,
        rec: dict[str, Any] | None,
        adapter: Any,
        canon_uri: str,
        dir_ok: bool,
    ) -> Any:
        kb = app.state.store.get_knowledge_base_by_binding(
            adapter.backend_id, canon_uri, clean_name
        )
        if not dir_ok:
            if kb is not None and kb.get("frozen"):
                raise HTTPException(
                    status_code=409,
                    detail=(
                        f"Knowledge Base '{kb['display_name']}' is frozen "
                        f"(rev {kb['active_revision']}) and its storage directory is missing. "
                        "Restore the storage path or explicitly unfreeze before removing."
                    ),
                )
            deleted_rec = app.state.store.delete_index_record(clean_name) if rec else False
            if kb is not None:
                app.state.store.delete_knowledge_base_if_empty(kb["id"])
            _invalidate_vector_cache()
            return {
                "status": "reconciled",
                "action": "removed_missing_or_empty",
                "collection_name": clean_name,
                "backend": adapter.backend_id,
                "uri": canon_uri,
                "dropped_collection": False,
                "deleted_record": deleted_rec,
                "document_count": 0,
                "chunk_count": 0,
            }
        store_obj = adapter.open_store(canon_uri, clean_name)
        _assert_capability_or_501(adapter, "reconcile", store=store_obj, method="stats")
        live_stats = await store_obj.stats()

        if not live_stats.table_exists or live_stats.chunk_count == 0:
            if kb is not None and kb.get("frozen"):
                raise HTTPException(
                    status_code=409,
                    detail=(
                        f"Knowledge Base '{kb['display_name']}' is frozen "
                        f"(rev {kb['active_revision']}) and appears missing or empty on disk. "
                        "Unfreeze it explicitly before dropping or deleting revision history."
                    ),
                )
            dropped = False
            if live_stats.table_exists and adapter.capabilities.drop_collection:
                dropped = await adapter.drop_collection(canon_uri, clean_name)
            deleted_rec = app.state.store.delete_index_record(clean_name) if rec else False
            if kb is not None:
                app.state.store.delete_knowledge_base_if_empty(kb["id"])
            _invalidate_vector_cache()
            return {
                "status": "reconciled",
                "action": "removed_missing_or_empty",
                "collection_name": clean_name,
                "backend": adapter.backend_id,
                "uri": canon_uri,
                "dropped_collection": dropped,
                "deleted_record": deleted_rec,
                "document_count": 0,
                "chunk_count": 0,
            }

        try:
            if rec is not None:
                app.state.store.update_index_counts(
                    clean_name,
                    document_count=live_stats.document_count,
                    chunk_count=live_stats.chunk_count,
                    status=_effective_status_after_sync(rec),
                )
                action = "updated_counts"
            else:
                app.state.store.save_index_record(
                    collection_name=clean_name,
                    embedder_model="unknown",
                    dimension=live_stats.dimension,
                    chunker_hash="",
                    status="legacy",
                    document_count=live_stats.document_count,
                    chunk_count=live_stats.chunk_count,
                    uri=canon_uri,
                    backend=adapter.backend_id,
                )
                rec = app.state.store.get_index_record_by_binding(
                    adapter.backend_id, canon_uri, clean_name
                )
                action = "registered_unregistered"

            docs_manifest = await _docs_manifest_for_store(store_obj, collection_name=clean_name)
            sampled_chunker = await _sample_chunker_config(store_obj)
            rev = _sync_kb_revision_after_mutation(
                backend=adapter.backend_id,
                canon_uri=canon_uri,
                coll_name=clean_name,
                rec=rec,
                document_count=live_stats.document_count,
                chunk_count=live_stats.chunk_count,
                dimension=live_stats.dimension,
                documents=docs_manifest,
                change_reason="reconcile",
                sampled_chunker_config=sampled_chunker,
            )
        except Exception as exc:
            if kb is not None:
                try:
                    app.state.store.set_knowledge_base_sync_status(
                        kb["id"], sync_status="needs_reconcile", last_sync_error=str(exc)
                    )
                except Exception:
                    pass
            return JSONResponse(
                status_code=500,
                content={
                    "success": False,
                    "status": "error",
                    "sync_status": "partial_failure",
                    "sync_error": str(exc),
                    "collection_name": clean_name,
                    "backend": adapter.backend_id,
                    "uri": canon_uri,
                    "kb_id": kb["id"] if kb else None,
                    "document_count": live_stats.document_count,
                    "chunk_count": live_stats.chunk_count,
                    "reconcile_available": bool(adapter.capabilities.reconcile),
                },
            )
        _invalidate_vector_cache()
        return {
            "status": "reconciled",
            "action": action,
            "collection_name": clean_name,
            "backend": adapter.backend_id,
            "uri": canon_uri,
            "kb_id": rev["kb_id"],
            "revision": rev["revision"],
            "revision_created": bool(rev.get("revision_created", False)),
            "document_count": live_stats.document_count,
            "chunk_count": live_stats.chunk_count,
            "unidentified_chunk_count": live_stats.unidentified_chunk_count,
        }

    @app.get("/knowledge-bases", dependencies=[Depends(verify_token)])
    async def list_knowledge_bases_route() -> list[dict[str, Any]]:
        app.state.store.sync_legacy_knowledge_bases(app.state.default_lancedb_uri)
        return app.state.store.list_knowledge_bases()

    @app.get("/knowledge-bases/{kb_id}", dependencies=[Depends(verify_token)])
    async def get_knowledge_base_route(kb_id: str) -> dict[str, Any]:
        app.state.store.sync_legacy_knowledge_bases(app.state.default_lancedb_uri)
        kb = app.state.store.get_knowledge_base(kb_id)
        if kb is None:
            raise HTTPException(status_code=404, detail=f"Knowledge Base '{kb_id}' not found.")
        revisions = app.state.store.list_knowledge_base_revisions(kb_id)
        kb["revisions"] = revisions
        kb["latest_manifest"] = revisions[0] if revisions else None
        kb["is_legacy"] = bool(
            kb["latest_manifest"]
            and isinstance(kb["latest_manifest"].get("chunking"), dict)
            and kb["latest_manifest"]["chunking"].get("legacy") is True
        )
        return kb

    @app.patch("/knowledge-bases/{kb_id}", dependencies=[Depends(verify_token)])
    async def patch_knowledge_base_route(
        kb_id: str, payload: KnowledgeBasePatchRequest
    ) -> dict[str, Any]:
        try:
            updated = app.state.store.update_knowledge_base(
                kb_id,
                display_name=payload.display_name,
                description=payload.description,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        if updated is None:
            raise HTTPException(status_code=404, detail=f"Knowledge Base '{kb_id}' not found.")
        return updated

    @app.post("/knowledge-bases/{kb_id}/freeze", dependencies=[Depends(verify_token)])
    async def freeze_knowledge_base_route(
        kb_id: str, payload: KnowledgeBaseFreezeRequest
    ) -> dict[str, Any]:
        kb = app.state.store.get_knowledge_base(kb_id)
        if kb is None:
            raise HTTPException(status_code=404, detail=f"Knowledge Base '{kb_id}' not found.")
        async with get_kb_mutation_lock(kb["backend"], kb["uri"], kb["collection_name"]):
            updated = app.state.store.update_knowledge_base(kb_id, frozen=payload.frozen)
        if updated is None:
            raise HTTPException(status_code=404, detail=f"Knowledge Base '{kb_id}' not found.")
        return updated

    @app.post("/knowledge-bases/{kb_id}/reconcile", dependencies=[Depends(verify_token)])
    async def reconcile_knowledge_base_route(kb_id: str) -> dict[str, Any]:
        kb = app.state.store.get_knowledge_base(kb_id)
        if kb is None:
            raise HTTPException(status_code=404, detail=f"Knowledge Base '{kb_id}' not found.")
        async with app.state.vector_mutation_lock:
            _assert_no_active_vector_consumers()
            clean_name, rec, adapter, canon_uri, dir_ok = _resolve_index_target(
                kb["collection_name"],
                backend=kb["backend"],
                uri=kb["uri"],
                capability="reconcile",
            )
            async with get_kb_mutation_lock(adapter.backend_id, canon_uri, clean_name):
                return await _reconcile_index_locked(clean_name, rec, adapter, canon_uri, dir_ok)

    @app.post(
        "/indices/{collection_name}/documents/delete",
        dependencies=[Depends(verify_token)],
    )
    async def delete_index_documents(
        collection_name: str,
        payload: DeleteIndexDocumentsRequest,
        backend: str | None = Query(default=None),
        uri: str | None = Query(default=None),
    ) -> Any:
        clean_ids = [str(a).strip() for a in payload.asset_ids if str(a).strip()]
        if not clean_ids:
            raise HTTPException(status_code=400, detail="asset_ids cannot be empty")
        if any(len(a) > 256 for a in clean_ids):
            raise HTTPException(status_code=400, detail="Invalid asset_id length")

        async with app.state.vector_mutation_lock:
            _assert_no_active_vector_consumers()
            clean_name, rec, adapter, canon_uri, dir_ok = _resolve_index_target(
                collection_name,
                backend=backend,
                uri=uri,
                capability="delete_documents",
            )
            async with get_kb_mutation_lock(adapter.backend_id, canon_uri, clean_name):
                _raise_if_kb_frozen_409(adapter.backend_id, canon_uri, clean_name)
                if not dir_ok:
                    raise HTTPException(
                        status_code=404,
                        detail=(
                            f"Backing collection '{clean_name}' is missing on disk. "
                            "Use reconcile to remove the orphaned index record."
                        ),
                    )
                store_obj = adapter.open_store(canon_uri, clean_name)
                _assert_capability_or_501(
                    adapter, "delete_documents", store=store_obj, method="delete_documents"
                )
                existing_colls = await asyncio.to_thread(adapter.list_collections, canon_uri)
                if clean_name not in existing_colls:
                    raise HTTPException(
                        status_code=404,
                        detail=(
                            f"Backing collection '{clean_name}' is missing. "
                            "Use reconcile to remove the orphaned index record."
                        ),
                    )
                del_res = await store_obj.delete_documents(clean_ids)
                _invalidate_vector_cache()

                deleted_record = False
                kb = app.state.store.get_knowledge_base_by_binding(
                    adapter.backend_id, canon_uri, clean_name
                )
                try:
                    if del_res.dropped_collection or not del_res.stats.table_exists:
                        if rec is not None:
                            deleted_record = app.state.store.delete_index_record(clean_name)
                        if kb is not None:
                            app.state.store.delete_knowledge_base_if_empty(kb["id"])
                    elif rec is not None or kb is not None:
                        if rec is not None:
                            app.state.store.update_index_counts(
                                clean_name,
                                document_count=del_res.stats.document_count,
                                chunk_count=del_res.stats.chunk_count,
                                status=_effective_status_after_sync(rec),
                            )
                        if del_res.deleted_chunks > 0:
                            docs_manifest = await _docs_manifest_for_store(
                                store_obj, collection_name=clean_name
                            )
                            _sync_kb_revision_after_mutation(
                                backend=adapter.backend_id,
                                canon_uri=canon_uri,
                                coll_name=clean_name,
                                rec=rec,
                                document_count=del_res.stats.document_count,
                                chunk_count=del_res.stats.chunk_count,
                                dimension=del_res.stats.dimension,
                                documents=docs_manifest,
                                change_reason="delete_documents",
                            )
                except Exception as exc:
                    if kb is not None:
                        try:
                            app.state.store.set_knowledge_base_sync_status(
                                kb["id"], sync_status="needs_reconcile", last_sync_error=str(exc)
                            )
                        except Exception:
                            pass
                    return JSONResponse(
                        status_code=500,
                        content={
                            "success": False,
                            "collection_name": clean_name,
                            "backend": adapter.backend_id,
                            "uri": canon_uri,
                            "deleted_chunks": del_res.deleted_chunks,
                            "remaining_chunks": del_res.remaining_chunks,
                            "remaining_documents": del_res.remaining_documents,
                            "remaining_unidentified_chunks": del_res.remaining_unidentified_chunks,
                            "dropped_collection": del_res.dropped_collection,
                            "deleted_record": deleted_record,
                            "sync_status": "partial_failure",
                            "sync_error": str(exc),
                            "reconcile_available": bool(adapter.capabilities.reconcile),
                        },
                    )

                return {
                    "success": True,
                    "collection_name": clean_name,
                    "backend": adapter.backend_id,
                    "uri": canon_uri,
                    "deleted_chunks": del_res.deleted_chunks,
                    "remaining_chunks": del_res.remaining_chunks,
                    "remaining_documents": del_res.remaining_documents,
                    "remaining_unidentified_chunks": del_res.remaining_unidentified_chunks,
                    "dropped_collection": del_res.dropped_collection,
                    "deleted_record": deleted_record,
                    "sync_status": "ok",
                }

    @app.post(
        "/indices/{collection_name}/reconcile",
        dependencies=[Depends(verify_token)],
    )
    async def reconcile_index(
        collection_name: str,
        backend: str | None = Query(default=None),
        uri: str | None = Query(default=None),
    ) -> dict[str, Any]:
        async with app.state.vector_mutation_lock:
            _assert_no_active_vector_consumers()
            clean_name, rec, adapter, canon_uri, dir_ok = _resolve_index_target(
                collection_name,
                backend=backend,
                uri=uri,
                capability="reconcile",
            )
            async with get_kb_mutation_lock(adapter.backend_id, canon_uri, clean_name):
                return await _reconcile_index_locked(clean_name, rec, adapter, canon_uri, dir_ok)

    @app.delete("/indices/{collection_name}", dependencies=[Depends(verify_token)])
    async def delete_index(
        collection_name: str,
        backend: str | None = Query(default=None),
        uri: str | None = Query(default=None),
    ) -> Any:
        async with app.state.vector_mutation_lock:
            _assert_no_active_vector_consumers()
            clean_name, existing, adapter, canon_uri, dir_ok = _resolve_index_target(
                collection_name,
                backend=backend,
                uri=uri,
                capability="drop_collection",
            )
            async with get_kb_mutation_lock(adapter.backend_id, canon_uri, clean_name):
                _raise_if_kb_frozen_409(adapter.backend_id, canon_uri, clean_name)

                dropped_table = False
                if dir_ok:
                    try:
                        dropped_table = await adapter.drop_collection(canon_uri, clean_name)
                    except Exception as exc:
                        return JSONResponse(
                            status_code=500,
                            content={
                                "success": False,
                                "collection_name": clean_name,
                                "backend": adapter.backend_id,
                                "uri": canon_uri,
                                "dropped_collection": False,
                                "sync_status": "partial_failure",
                                "sync_error": f"Vector drop failed: {exc}",
                                "reconcile_available": bool(adapter.capabilities.reconcile),
                            },
                        )
                _invalidate_vector_cache()

                kb = app.state.store.get_knowledge_base_by_binding(
                    adapter.backend_id, canon_uri, clean_name
                )
                try:
                    deleted_record = (
                        app.state.store.delete_index_record(clean_name) if existing else False
                    )
                    if kb is not None:
                        app.state.store.delete_knowledge_base_if_empty(kb["id"])
                except Exception as exc:
                    if kb is not None:
                        try:
                            app.state.store.set_knowledge_base_sync_status(
                                kb["id"], sync_status="needs_reconcile", last_sync_error=str(exc)
                            )
                        except Exception:
                            pass
                    return JSONResponse(
                        status_code=500,
                        content={
                            "success": False,
                            "collection_name": clean_name,
                            "backend": adapter.backend_id,
                            "uri": canon_uri,
                            "dropped_collection": dropped_table,
                            "sync_status": "partial_failure",
                            "sync_error": str(exc),
                            "reconcile_available": bool(adapter.capabilities.reconcile),
                        },
                    )

                return {
                    "success": bool(deleted_record or dropped_table),
                    "collection_name": clean_name,
                    "backend": adapter.backend_id,
                    "uri": canon_uri,
                    "dropped_collection": dropped_table,
                    "deleted_record": deleted_record,
                    "sync_status": "ok",
                }

    @app.post("/indices/clear", dependencies=[Depends(verify_token)])
    async def clear_vector_stores(payload: ClearVectorStoresRequest) -> Any:
        if not payload.confirm:
            raise HTTPException(
                status_code=400,
                detail="Explicit confirm=true is required to clear vector storage.",
            )
        target_backend_filter: str | None = None
        if payload.backend and payload.backend.strip():
            # Validate backend ID upfront (400 if unknown)
            adapter_check = _resolve_backend_or_400(payload.backend)
            target_backend_filter = adapter_check.backend_id

        uri_filter: str | None = None
        if payload.uri and payload.uri.strip():
            # Must validate strictly against target backend (or default backend).
            filter_adapter, uri_filter = _resolve_backend_and_uri(
                backend_id=target_backend_filter,
                raw_uri=payload.uri,
            )
            if not target_backend_filter:
                target_backend_filter = filter_adapter.backend_id

        async with app.state.vector_mutation_lock:
            _assert_no_active_vector_consumers()
            records = list(app.state.store.list_index_records())
            cleared: list[dict[str, Any]] = []
            partial_failures: list[dict[str, Any]] = []
            deleted_records = 0

            # Build explicit authorized target set (never scan arbitrary paths).
            targets: dict[tuple[str, str, str], dict[str, Any] | None] = {}
            for rec in records:
                bid = str(rec.get("backend") or DEFAULT_VECTOR_STORE_BACKEND).strip().lower()
                if target_backend_filter and bid != target_backend_filter:
                    continue
                try:
                    adapter = _resolve_backend_or_400(bid)
                except HTTPException as exc:
                    partial_failures.append(
                        {
                            "collection_name": rec["collection_name"],
                            "backend": bid,
                            "uri": rec.get("uri"),
                            "error": str(exc.detail),
                        }
                    )
                    continue
                raw_rec_uri = str(rec.get("uri") or app.state.default_lancedb_uri or "")
                # Skip records outside an explicit uri_filter BEFORE failing authorization.
                if uri_filter:
                    cmp_left = (
                        os.path.normcase(os.path.abspath(raw_rec_uri))
                        if adapter.capabilities.requires_local_uri and raw_rec_uri
                        else raw_rec_uri
                    )
                    cmp_right = (
                        os.path.normcase(os.path.abspath(uri_filter))
                        if adapter.capabilities.requires_local_uri
                        else uri_filter
                    )
                    if cmp_left != cmp_right:
                        continue
                try:
                    adapter, canon_uri = _resolve_backend_and_uri(
                        backend_id=bid,
                        raw_uri=raw_rec_uri,
                    )
                except HTTPException as exc:
                    partial_failures.append(
                        {
                            "collection_name": rec["collection_name"],
                            "backend": bid,
                            "uri": rec.get("uri"),
                            "error": str(exc.detail),
                        }
                    )
                    continue
                targets[(adapter.backend_id, canon_uri, str(rec["collection_name"]))] = rec

            # Unregistered orphan tables ONLY at the explicitly scoped authorized URI,
            # and never hand default_lancedb_uri to a non-default local backend.
            if payload.include_unregistered:
                scoped_backends = (
                    [target_backend_filter]
                    if target_backend_filter
                    else [DEFAULT_VECTOR_STORE_BACKEND]
                )
                for bid in scoped_backends:
                    adapter = get_vector_store_backend(bid)
                    if not adapter.capabilities.drop_collection:
                        continue
                    scope_uri = uri_filter or (
                        app.state.default_lancedb_uri
                        if (
                            bid == DEFAULT_VECTOR_STORE_BACKEND
                            and adapter.capabilities.requires_local_uri
                        )
                        else None
                    )
                    if not scope_uri:
                        continue
                    try:
                        canon_scope = adapter.validate_uri(
                            scope_uri,
                            store=app.state.store,
                            default_uri=app.state.default_lancedb_uri,
                        )
                    except (PermissionError, ValueError) as exc:
                        partial_failures.append(
                            {
                                "collection_name": None,
                                "backend": bid,
                                "uri": scope_uri,
                                "error": str(exc),
                            }
                        )
                        continue
                    if adapter.capabilities.requires_local_uri and not Path(canon_scope).is_dir():
                        continue
                    try:
                        found = await asyncio.to_thread(adapter.list_collections, canon_scope)
                    except Exception as exc:
                        partial_failures.append(
                            {
                                "collection_name": None,
                                "backend": bid,
                                "uri": canon_scope,
                                "error": str(exc),
                            }
                        )
                        continue
                    for coll_name in sorted(found):
                        key = (bid, canon_scope, coll_name)
                        if key not in targets:
                            targets[key] = None

            for (bid, canon_uri, coll_name), rec in targets.items():
                adapter = get_vector_store_backend(bid)
                if not adapter.capabilities.drop_collection:
                    partial_failures.append(
                        {
                            "collection_name": coll_name,
                            "backend": bid,
                            "uri": canon_uri,
                            "error": f"Backend '{bid}' does not support drop_collection.",
                        }
                    )
                    continue
                async with get_kb_mutation_lock(bid, canon_uri, coll_name):
                    kb = app.state.store.get_knowledge_base_by_binding(bid, canon_uri, coll_name)
                    if kb is not None and kb.get("frozen"):
                        partial_failures.append(
                            {
                                "collection_name": coll_name,
                                "backend": bid,
                                "uri": canon_uri,
                                "error": (
                                    f"Knowledge Base '{kb['display_name']}' is frozen "
                                    f"(rev {kb['active_revision']}). Unfreeze it before clearing."
                                ),
                            }
                        )
                        continue
                    dropped = False
                    try:
                        if not adapter.capabilities.requires_local_uri or Path(canon_uri).is_dir():
                            dropped = await adapter.drop_collection(canon_uri, coll_name)
                    except Exception as exc:
                        partial_failures.append(
                            {
                                "collection_name": coll_name,
                                "backend": bid,
                                "uri": canon_uri,
                                "error": f"Vector drop failed: {exc}",
                            }
                        )
                        continue

                    rec_deleted = False
                    if rec is not None:
                        try:
                            rec_deleted = app.state.store.delete_index_record(coll_name)
                            if rec_deleted:
                                deleted_records += 1
                            if kb is not None:
                                app.state.store.delete_knowledge_base_if_empty(kb["id"])
                        except Exception as exc:
                            partial_failures.append(
                                {
                                    "collection_name": coll_name,
                                    "backend": bid,
                                    "uri": canon_uri,
                                    "dropped_collection": dropped,
                                    "error": f"SQLite sync failed after vector drop: {exc}",
                                }
                            )
                            continue
                    elif kb is not None:
                        try:
                            app.state.store.delete_knowledge_base_if_empty(kb["id"])
                        except Exception as exc:
                            partial_failures.append(
                                {
                                    "collection_name": coll_name,
                                    "backend": bid,
                                    "uri": canon_uri,
                                    "dropped_collection": dropped,
                                    "error": f"SQLite KB sync failed after vector drop: {exc}",
                                }
                            )
                            continue
                    cleared.append(
                        {
                            "collection_name": coll_name,
                            "backend": bid,
                            "uri": canon_uri,
                            "record_state": "registered" if rec is not None else "unregistered",
                            "dropped_collection": dropped,
                            "deleted_record": rec_deleted,
                        }
                    )

            _invalidate_vector_cache()
            has_failures = len(partial_failures) > 0
            return JSONResponse(
                status_code=500 if has_failures else 200,
                content={
                    "success": not has_failures,
                    "sync_status": "partial_failure" if has_failures else "ok",
                    "cleared_collections": cleared,
                    "deleted_records": deleted_records,
                    "partial_failures": partial_failures,
                    "reconcile_available": has_failures,
                },
            )

    # -- Main-Only Path Authorization (Batch 1b) -------------------------------

    @app.post(
        "/internal/paths/authorize",
        dependencies=[Depends(verify_token), Depends(verify_main_secret)],
    )
    async def authorize_path_internal(payload: PathAuthorizePayload) -> dict[str, Any]:
        raw = (payload.path or "").strip()
        if not raw:
            raise HTTPException(status_code=400, detail="Path cannot be empty")
        if payload.kind not in ("directory", "file"):
            raise HTTPException(status_code=400, detail="kind must be 'directory' or 'file'")
        cand = Path(raw).expanduser()
        cand_abs = Path(os.path.abspath(str(cand)))
        try:
            reject_reparse_or_symlink(
                cand_abs,
                check_ancestors_within=[Path(cand_abs.anchor)] if cand_abs.anchor else None,
            )
        except PermissionError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        canon = str(cand_abs.resolve(strict=False))
        return app.state.store.save_authorized_path(canon, kind=payload.kind)

    # -- Workers (D6, Hard Rule 9, Phase 4 Milestone 2a) -----------------------

    @app.get("/workers", dependencies=[Depends(verify_token)])
    async def list_workers() -> list[dict[str, Any]]:
        live_by_id = {w["worker_id"]: w for w in app.state.worker_manager.list_workers()}
        persisted = app.state.store.list_wrapped_workers()
        result: list[dict[str, Any]] = []
        seen: set[str] = set()
        for rec in persisted:
            wid = rec["id"]
            seen.add(wid)
            live = live_by_id.get(wid)
            approved = bool(rec.get("approved_hash")) and (
                rec.get("approved_hash") == rec.get("command_hash")
            )
            result.append(
                {
                    "worker_id": wid,
                    "name": rec["name"],
                    "repo_path": rec["repo_path"],
                    "command": rec["command"],
                    "cwd": rec.get("cwd"),
                    "secret_refs": rec.get("secret_refs") or [],
                    "env_passthrough": rec.get("env_passthrough") or [],
                    "allow_proxy_env": bool(rec.get("allow_proxy_env", False)),
                    "manifest": rec["manifest"],
                    "cacheable": bool(rec.get("cacheable", False)),
                    "command_hash": rec["command_hash"],
                    "approved_hash": rec.get("approved_hash"),
                    "approved": approved,
                    "alive": bool(live and live["alive"]),
                    "port": live["port"] if live else None,
                    "base_url": live["base_url"] if live else None,
                    "log_count": live["log_count"] if live else 0,
                    "updated_at": rec["updated_at"],
                }
            )
        for wid, live in live_by_id.items():
            if wid not in seen:
                result.append({**live, "approved": True})
        return result

    @app.post(
        "/workers/scaffold",
        dependencies=[Depends(verify_token), Depends(verify_main_secret)],
    )
    async def scaffold_worker(payload: WorkerScaffoldRequest) -> dict[str, Any]:
        if payload.overwrite:
            raise HTTPException(
                status_code=409,
                detail=(
                    "Overwriting existing worker entrypoints via API is disabled "
                    "(overwrite=False)."
                ),
            )
        repo_dir, _ = _assert_authorized_dir_or_4xx(payload.repo_path)
        try:
            target, created = scaffold_worker_file(
                repo_dir,
                filename=payload.filename,
                node_id=payload.node_id,
                overwrite=False,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        return {"file_path": str(target), "filename": target.name, "created": created}

    def _derive_provisional_worker_id(
        requested_id: str | None, name: str | None, repo_dir: Path, entry_path: Path | None
    ) -> str:
        if requested_id:
            return validate_resource_id(requested_id.strip(), label="worker_id")
        raw = (
            name or repo_dir.name or (entry_path.stem if entry_path else "wrapped_worker")
        ).strip()
        slug = "".join(ch if ch.isalnum() or ch in "._-" else "_" for ch in raw.lower()).strip("_")
        return validate_resource_id(slug or "wrapped_worker", label="worker_id")

    def _validate_venv_python_path(py_raw: Path, allowed_roots: list[Path]) -> Path:
        """Validate a venv Python path without blocking POSIX interpreter symlinks.

        On Linux/macOS, ``uv venv`` and ``python -m venv`` create ``.venv/bin/python``
        as a symlink to the system interpreter. Validate ancestors of ``.venv/bin``
        strictly, while checking the binary itself directly on Windows.
        """
        resolved = py_raw.resolve(strict=False)
        if os.path.normcase(os.path.abspath(py_raw)) == os.path.normcase(
            os.path.abspath(sys.executable)
        ):
            return py_raw if os.name != "nt" else resolved
        if os.name == "nt":
            reject_reparse_or_symlink(py_raw, check_ancestors_within=allowed_roots)
        else:
            reject_reparse_or_symlink(py_raw.parent, check_ancestors_within=allowed_roots)
            if not is_path_within_roots(py_raw.parent.resolve(strict=False), allowed_roots):
                raise PermissionError(
                    f"python_path directory is outside authorized roots: {py_raw}"
                )
        if os.name == "nt" and not is_path_within_roots(resolved, allowed_roots):
            raise PermissionError(f"python_path is outside authorized roots: {resolved}")
        return py_raw if os.name != "nt" else resolved

    @app.post("/workers/register", dependencies=[Depends(verify_token)])
    async def register_worker(payload: WorkerRegisterRequest) -> Any:
        repo_dir, roots = _assert_authorized_dir_or_4xx(payload.repo_path)

        if payload.worker_id is not None and not payload.worker_id.strip():
            raise HTTPException(status_code=400, detail="worker_id cannot be blank")

        cwd_raw = (
            Path(os.path.abspath(str(Path(payload.cwd).expanduser()))) if payload.cwd else repo_dir
        )
        try:
            reject_reparse_or_symlink(cwd_raw, check_ancestors_within=roots)
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=str(exc))
        cwd_candidate = cwd_raw.resolve()
        if (
            not is_path_within_roots(cwd_candidate, [*roots, repo_dir])
            or not cwd_candidate.is_dir()
        ):
            raise HTTPException(
                status_code=400,
                detail=f"Worker cwd is invalid or outside authorized roots: {cwd_candidate}",
            )
        cwd = str(cwd_candidate)

        entry_path: Path | None = None
        py_exe: Path | None = None
        sdk_installed = True
        install_command: list[str] | None = None

        if payload.command:
            command = [str(part) for part in payload.command]
        else:
            if payload.python_path:
                py_raw = Path(os.path.abspath(str(Path(payload.python_path).expanduser())))
                try:
                    py_exe = _validate_venv_python_path(py_raw, [repo_dir, *roots])
                except PermissionError as exc:
                    raise HTTPException(status_code=403, detail=str(exc))
                if not py_exe.resolve(strict=False).is_file():
                    raise HTTPException(
                        status_code=400, detail=f"Python interpreter not found: {py_exe}"
                    )
            else:
                detected = detect_repo_python(repo_dir)
                if detected is None:
                    raise HTTPException(
                        status_code=400,
                        detail=(
                            f"No virtual environment (.venv/venv) found in {repo_dir}. "
                            "Specify python_path or custom command."
                        ),
                    )
                py_exe = detected

            entry_rel = payload.entrypoint or "ragshell_node.py"
            entry_raw_in = Path(entry_rel)
            entry_candidate = (
                repo_dir / entry_raw_in if not entry_raw_in.is_absolute() else entry_raw_in
            )
            entry_abs = Path(os.path.abspath(str(entry_candidate)))
            try:
                reject_reparse_or_symlink(entry_abs, check_ancestors_within=[repo_dir, *roots])
            except PermissionError as exc:
                raise HTTPException(status_code=403, detail=str(exc))
            entry_path = entry_abs.resolve()
            if (
                not is_path_within_roots(entry_path, [repo_dir, *roots])
                or not entry_path.is_file()
            ):
                raise HTTPException(
                    status_code=400,
                    detail=f"Worker entrypoint script not found: {entry_path}",
                )

            # Non-executing on-disk check (no python subprocess / no sitecustomize execution!)
            sdk_installed = probe_sdk_on_disk(py_exe)
            if not sdk_installed:
                install_command = format_sdk_install_command(py_exe)
            command = [str(py_exe), str(entry_path), "--port", "0"]

        try:
            worker_id = _derive_provisional_worker_id(
                payload.worker_id, payload.name, repo_dir, entry_path
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        if worker_id in app.state.builtin_node_ids:
            raise HTTPException(
                status_code=400,
                detail=f"Worker id '{worker_id}' conflicts with built-in core node",
            )

        cmd_hash = compute_worker_command_hash(
            command,
            cwd,
            payload.secret_refs,
            env_passthrough=payload.env_passthrough,
            allow_proxy_env=payload.allow_proxy_env,
        )
        eff_cacheable = bool(payload.cacheable) if payload.cacheable is not None else False

        # Step 1 intentionally saves unapproved (approved_hash=None) WITHOUT spawning Popen
        record = app.state.store.save_wrapped_worker(
            worker_id=worker_id,
            name=(payload.name or worker_id.replace("_", " ")).strip(),
            repo_path=str(repo_dir),
            command=command,
            cwd=cwd,
            secret_refs=list(payload.secret_refs),
            env_passthrough=list(payload.env_passthrough),
            allow_proxy_env=bool(payload.allow_proxy_env),
            manifest={},
            command_hash=cmd_hash,
            approved_hash=None,
            cacheable=eff_cacheable,
        )
        app.state.worker_manager.stop_worker(worker_id)
        app.state.registry.unregister(worker_id)

        return {
            "worker_id": worker_id,
            "name": record["name"],
            "status": "pending_approval",
            "repo_path": record["repo_path"],
            "command": record["command"],
            "cwd": record["cwd"],
            "secret_refs": record["secret_refs"],
            "env_passthrough": record["env_passthrough"],
            "allow_proxy_env": record["allow_proxy_env"],
            "command_hash": cmd_hash,
            "approved_hash": None,
            "approved": False,
            "sdk_installed": sdk_installed,
            "python_executable": str(py_exe) if py_exe else None,
            "install_command": install_command,
            "manifest": None,
            "cacheable": eff_cacheable,
        }

    @app.post(
        "/workers/{worker_id}/approve",
        dependencies=[Depends(verify_token), Depends(verify_main_secret)],
    )
    async def approve_worker(
        worker_id: str,
        payload: WorkerApprovePayload = Body(default_factory=WorkerApprovePayload),
    ) -> Any:
        rec = app.state.store.get_wrapped_worker(worker_id)
        if not rec:
            raise HTTPException(status_code=404, detail="Wrapped worker not found")

        roots = collect_authorized_roots(app.state.store, include_workspace_data=False)
        try:
            repo_dir_approved = assert_directory_confined(rec["repo_path"], authorized_roots=roots)
            if rec.get("cwd"):
                assert_directory_confined(rec["cwd"], authorized_roots=[repo_dir_approved, *roots])
        except (PermissionError, FileNotFoundError) as exc:
            raise HTTPException(status_code=403, detail=str(exc))

        if payload.expected_command_hash is not None:
            expected = payload.expected_command_hash.strip().lower()
            actual = str(rec["command_hash"] or "").strip().lower()
            if not expected or not secrets.compare_digest(expected, actual):
                raise HTTPException(
                    status_code=409,
                    detail=(
                        "Worker configuration changed after review preview; "
                        "refresh and re-approve."
                    ),
                )

        cmd = list(rec["command"])
        if len(cmd) >= 3 and cmd[2] == "--port" and not probe_sdk_on_disk(Path(cmd[0])):
            py_raw = Path(os.path.abspath(cmd[0]))
            entry_raw = Path(os.path.abspath(cmd[1]))
            try:
                _validate_venv_python_path(py_raw, [repo_dir_approved, *roots])
                reject_reparse_or_symlink(
                    entry_raw, check_ancestors_within=[repo_dir_approved, *roots]
                )
            except PermissionError as exc:
                raise HTTPException(status_code=403, detail=str(exc))
            py_exe = py_raw
            entry_file = entry_raw
            uses_local_sdk = False
            try:
                src_text = entry_file.read_text(encoding="utf-8", errors="ignore")
                uses_local_sdk = "sys.path" in src_text and "SDK_ROOT" in src_text
            except OSError:
                uses_local_sdk = False
            same_interpreter = os.path.normcase(os.path.abspath(py_exe)) == os.path.normcase(
                os.path.abspath(sys.executable)
            )
            if not uses_local_sdk and not same_interpreter:
                if not payload.install_sdk:
                    return JSONResponse(
                        status_code=status.HTTP_409_CONFLICT,
                        content={
                            "code": "SDK_NOT_INSTALLED",
                            "detail": (
                                f"ragshell-sdk is not installed in {py_exe}. "
                                "Confirm SDK wheel installation before approving this worker."
                            ),
                            "python_executable": str(py_exe),
                            "install_command": format_sdk_install_command(py_exe),
                        },
                    )
                ok, install_msg = await asyncio.to_thread(install_bundled_sdk, py_exe)
                if not ok:
                    raise HTTPException(status_code=400, detail=install_msg)

        cmd_hash = rec["command_hash"]
        app.state.worker_manager.stop_worker(worker_id)
        extra_env = _resolve_worker_secret_env(rec.get("secret_refs") or [])

        try:
            inst = await app.state.worker_manager.start_worker(
                worker_id,
                cmd,
                cwd=rec.get("cwd"),
                extra_env=extra_env,
                env_passthrough=rec.get("env_passthrough") or [],
                allow_proxy_env=bool(rec.get("allow_proxy_env", False)),
                startup_timeout=max(2.0, min(60.0, payload.startup_timeout)),
            )
        except Exception as exc:
            raise HTTPException(status_code=400, detail=str(exc))

        if inst.manifest is None:
            app.state.worker_manager.stop_worker(worker_id)
            raise HTTPException(status_code=400, detail="Worker did not return a valid manifest")

        had_manifest = bool(rec.get("manifest"))
        raw_final_id = (
            worker_id
            if had_manifest
            else (inst.manifest.id.strip() if inst.manifest.id else worker_id)
        )
        try:
            final_id = validate_resource_id(raw_final_id, label="worker_id")
        except ValueError as exc:
            app.state.worker_manager.stop_worker(worker_id)
            raise HTTPException(status_code=400, detail=str(exc))
        if final_id in app.state.builtin_node_ids:
            app.state.worker_manager.stop_worker(worker_id)
            raise HTTPException(
                status_code=400,
                detail=f"Worker id '{final_id}' conflicts with built-in core node",
            )
        if final_id != worker_id and (
            app.state.store.get_wrapped_worker(final_id) is not None
            or app.state.worker_manager.get_worker(final_id) is not None
        ):
            app.state.worker_manager.stop_worker(worker_id)
            raise HTTPException(
                status_code=409,
                detail=f"Worker manifest id '{final_id}' collides with an existing worker.",
            )

        if final_id != worker_id:
            moved = app.state.worker_manager._workers.pop(worker_id, None)
            if moved is not None:
                moved.worker_id = final_id
                app.state.worker_manager._workers[final_id] = moved
            app.state.store.delete_wrapped_worker(worker_id)

        # Preserve user-registered cacheable setting; external manifest cannot override it.
        eff_cacheable = bool(rec.get("cacheable", False))
        final_manifest = inst.manifest.model_copy(
            update={"id": final_id, "cacheable": eff_cacheable}
        )
        saved = app.state.store.save_wrapped_worker(
            worker_id=final_id,
            name=rec["name"],
            repo_path=rec["repo_path"],
            command=cmd,
            cwd=rec.get("cwd"),
            secret_refs=list(rec.get("secret_refs") or []),
            env_passthrough=list(rec.get("env_passthrough") or []),
            allow_proxy_env=bool(rec.get("allow_proxy_env", False)),
            manifest=final_manifest.model_dump(mode="json"),
            command_hash=cmd_hash,
            approved_hash=cmd_hash,
            cacheable=eff_cacheable,
        )
        app.state.registry.register(
            final_manifest,
            _make_wrapped_worker_run_fn(final_id),
            overwrite=True,
        )
        return {
            "status": "approved",
            "worker_id": final_id,
            "name": saved["name"],
            "port": inst.port,
            "base_url": inst.base_url,
            "command": saved["command"],
            "cwd": saved["cwd"],
            "secret_refs": saved["secret_refs"],
            "env_passthrough": saved["env_passthrough"],
            "allow_proxy_env": saved["allow_proxy_env"],
            "command_hash": cmd_hash,
            "approved_hash": cmd_hash,
            "approved": True,
            "alive": True,
            "manifest": saved["manifest"],
            "cacheable": eff_cacheable,
        }

    @app.get("/workers/{worker_id}/logs", dependencies=[Depends(verify_token)])
    async def get_worker_logs(worker_id: str) -> dict[str, Any]:
        rec = app.state.store.get_wrapped_worker(worker_id)
        live = app.state.worker_manager.get_worker(worker_id)
        if not rec and not live:
            raise HTTPException(status_code=404, detail="Wrapped worker not found")
        return {
            "worker_id": worker_id,
            "alive": bool(live and live.process.poll() is None),
            "logs": app.state.worker_manager.get_logs(worker_id),
        }

    @app.delete("/workers/{worker_id}", dependencies=[Depends(verify_token)])
    async def delete_worker(worker_id: str) -> dict[str, str]:
        app.state.worker_manager.stop_worker(worker_id)
        deleted_db = app.state.store.delete_wrapped_worker(worker_id)
        removed_reg = app.state.registry.unregister(worker_id)
        if not deleted_db and not removed_reg:
            raise HTTPException(status_code=404, detail="Wrapped worker not found")
        app.state.node_cache.clear()
        app.state.node_cache_timings.clear()
        return {"status": "deleted", "worker_id": worker_id}

    # -- Templates (Phase 3) ---------------------------------------------------

    @app.get("/templates", dependencies=[Depends(verify_token)])
    async def list_templates() -> list[dict[str, Any]]:
        return [
            {
                "id": t["id"],
                "name": t["name"],
                "description": t["description"],
                "category": t["category"],
            }
            for t in ALL_TEMPLATES.values()
        ]

    @app.get("/templates/{template_id}", dependencies=[Depends(verify_token)])
    async def get_template(template_id: str) -> dict[str, Any]:
        if template_id not in ALL_TEMPLATES:
            raise HTTPException(status_code=404, detail="Template not found")
        item = ALL_TEMPLATES[template_id]
        return {
            "id": item["id"],
            "name": item["name"],
            "description": item["description"],
            "category": item["category"],
            "graph": item["graph"].model_dump(mode="json"),
        }

    # -- Workflows -------------------------------------------------------------

    @app.get("/workflows", dependencies=[Depends(verify_token)])
    async def list_workflows() -> list[dict[str, Any]]:
        return app.state.store.list_workflows()

    @app.get("/workflows/{workflow_id}", dependencies=[Depends(verify_token)])
    async def get_workflow(workflow_id: str) -> dict[str, Any]:
        wf = app.state.store.get_workflow(workflow_id)
        if not wf:
            raise HTTPException(status_code=404, detail="Workflow not found")
        return wf

    @app.put("/workflows/{workflow_id}", dependencies=[Depends(verify_token)])
    async def save_workflow(workflow_id: str, payload: WorkflowPayload) -> dict[str, Any]:
        try:
            validate_resource_id(workflow_id, label="workflow_id")
            graph_def = GraphDefinition.model_validate(payload.graph)
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Invalid workflow payload: {exc}")

        if len(graph_def.nodes) > 200 or len(graph_def.edges) > 1000:
            raise HTTPException(
                status_code=400,
                detail="Workflow exceeds structural bounds (max 200 nodes, 1000 edges).",
            )

        worker_recs, worker_hashes = _current_worker_maps()
        new_hash = compute_workflow_trust_hash(payload.graph, worker_command_hashes=worker_hashes)
        existing = app.state.store.get_workflow(workflow_id)
        if payload.imported:
            eff_trust = UNTRUSTED
        elif new_hash in app.state.trusted_inline_hashes:
            eff_trust = TRUSTED
        elif existing is not None:
            eff_trust = (
                TRUSTED
                if (
                    existing.get("trust_level") == TRUSTED
                    and existing.get("trust_hash") == new_hash
                )
                else UNTRUSTED
            )
        else:
            risks = find_graph_security_risks(
                payload.graph,
                builtin_node_ids=app.state.builtin_node_ids,
                worker_records=worker_recs,
                store=app.state.store,
                default_lancedb_uri=app.state.default_lancedb_uri,
            )
            eff_trust = UNTRUSTED if risks else TRUSTED

        saved = app.state.store.save_workflow(
            workflow_id=workflow_id,
            name=payload.name,
            graph=payload.graph,
            mode=payload.mode,
            trust_level=eff_trust,
            trust_hash=new_hash,
        )
        return {"status": "saved", **saved}

    @app.get(
        "/internal/trust-previews/{trust_hash}",
        dependencies=[Depends(verify_token), Depends(verify_main_secret)],
    )
    async def get_trust_preview_internal(trust_hash: str) -> dict[str, Any]:
        clean = trust_hash.strip().lower()
        preview = app.state.pending_trust_previews.get(clean)
        if preview is None:
            raise HTTPException(status_code=404, detail="Trust preview not found or expired")
        return preview

    @app.post(
        "/internal/workflows/{workflow_id}/trust",
        dependencies=[Depends(verify_token), Depends(verify_main_secret)],
    )
    async def trust_workflow_internal(
        workflow_id: str,
        payload: TrustWorkflowConfirmPayload = Body(default_factory=TrustWorkflowConfirmPayload),
    ) -> dict[str, Any]:
        wf = app.state.store.get_workflow(workflow_id)
        if not wf:
            raise HTTPException(status_code=404, detail="Workflow not found")
        _, worker_hashes = _current_worker_maps()
        digest = compute_workflow_trust_hash(wf["graph"], worker_command_hashes=worker_hashes)
        if payload.expected_trust_hash is not None:
            expected = payload.expected_trust_hash.strip().lower()
            if not expected or not secrets.compare_digest(expected, digest.lower()):
                raise HTTPException(
                    status_code=409,
                    detail=(
                        "Workflow graph changed after trust review; re-confirm before execution."
                    ),
                )
        app.state.store.set_workflow_trust(workflow_id, TRUSTED, digest)
        _remember_trusted_hash(digest)
        return {
            "status": "trusted",
            "id": workflow_id,
            "trust_level": TRUSTED,
            "trust_hash": digest,
        }

    @app.post(
        "/internal/trust-hashes",
        dependencies=[Depends(verify_token), Depends(verify_main_secret)],
    )
    async def trust_hash_internal(payload: TrustHashPayload) -> dict[str, Any]:
        clean_hash = payload.trust_hash.strip()
        if len(clean_hash) != 64:
            raise HTTPException(status_code=400, detail="Invalid SHA-256 trust_hash")
        _remember_trusted_hash(clean_hash)
        return {"status": "trusted", "trust_hash": clean_hash}

    @app.patch("/workflows/{workflow_id}", dependencies=[Depends(verify_token)])
    async def rename_workflow(workflow_id: str, payload: WorkflowRenamePayload) -> dict[str, Any]:
        clean_id = _validate_id_or_400(workflow_id, label="workflow_id")
        try:
            renamed = app.state.store.rename_workflow(clean_id, payload.name)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        if not renamed:
            raise HTTPException(status_code=404, detail="Workflow not found")
        return {"status": "renamed", **renamed}

    @app.delete("/workflows/{workflow_id}", dependencies=[Depends(verify_token)])
    async def delete_workflow(workflow_id: str) -> dict[str, str]:
        if not app.state.store.delete_workflow(workflow_id):
            raise HTTPException(status_code=404, detail="Workflow not found")
        return {"status": "deleted", "id": workflow_id}

    # -- Provider Profiles, Secrets & Discovery --------------------------------

    @app.get("/providers/catalog", dependencies=[Depends(verify_token)])
    async def provider_catalog() -> dict[str, Any]:
        catalog = await asyncio.to_thread(get_provider_catalog)
        return {
            "catalog": catalog,
            "profiles": list_effective_profiles(app.state.store, app.state.runtime_secrets),
            "env_file": get_loaded_env_file(),
        }

    @app.post(
        "/providers/reload-env",
        dependencies=[Depends(verify_token), Depends(verify_main_secret)],
    )
    async def reload_env_file(
        payload: dict[str, Any] | None = Body(default=None),
    ) -> dict[str, Any]:
        explicit_env = None
        if isinstance(payload, dict) and payload.get("env_path") is not None:
            raw_env = str(payload.get("env_path") or "").strip()
            if raw_env:
                if len(raw_env) > 4096 or "\x00" in raw_env:
                    raise HTTPException(status_code=400, detail="Invalid env_path.")
                explicit_env = raw_env
        if explicit_env is None:
            explicit_env = get_loaded_env_file()
        try:
            load_project_env(env_path=explicit_env, override_dotenv_keys=True)
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=str(exc))
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        return {
            "env_file": get_loaded_env_file(),
            "profiles": list_effective_profiles(app.state.store, app.state.runtime_secrets),
        }

    @app.put(
        "/secrets",
        dependencies=[Depends(verify_token), Depends(verify_main_secret)],
    )
    async def set_runtime_secrets_batch(payload: SecretBatchPayload) -> dict[str, int]:
        count = 0
        for ref, val in payload.secrets.items():
            clean_ref = ref.strip()
            if clean_ref and val:
                app.state.runtime_secrets[clean_ref] = val
                count += 1
        return {"stored": count}

    @app.put(
        "/secrets/{secret_ref:path}",
        dependencies=[Depends(verify_token), Depends(verify_main_secret)],
    )
    async def set_runtime_secret(secret_ref: str, payload: SecretPayload) -> dict[str, str]:
        clean_ref = secret_ref.strip()
        if not clean_ref:
            raise HTTPException(status_code=400, detail="Invalid secret_ref")
        if payload.value:
            app.state.runtime_secrets[clean_ref] = payload.value
        else:
            app.state.runtime_secrets.pop(clean_ref, None)
        return {"status": "stored", "secret_ref": clean_ref}

    @app.delete(
        "/secrets/{secret_ref:path}",
        dependencies=[Depends(verify_token), Depends(verify_main_secret)],
    )
    async def delete_runtime_secret(secret_ref: str) -> dict[str, str]:
        clean_ref = secret_ref.strip()
        app.state.runtime_secrets.pop(clean_ref, None)
        return {"status": "deleted", "secret_ref": clean_ref}

    @app.get("/providers", dependencies=[Depends(verify_token)])
    async def list_providers() -> list[dict[str, Any]]:
        return list_effective_profiles(app.state.store, app.state.runtime_secrets)

    @app.get("/providers/{profile_id}", dependencies=[Depends(verify_token)])
    async def get_provider(profile_id: str) -> dict[str, Any]:
        clean_id = _validate_id_or_400(profile_id, label="profile_id")
        matches = [
            p
            for p in list_effective_profiles(app.state.store, app.state.runtime_secrets)
            if p["id"] == clean_id
        ]
        if not matches:
            raise HTTPException(status_code=404, detail="Provider profile not found")
        return matches[0]

    @app.put("/providers/{profile_id}", dependencies=[Depends(verify_token)])
    async def save_provider(
        profile_id: str,
        payload: ProviderProfilePayload,
        x_ragshell_main_secret: str | None = Header(default=None),
    ) -> dict[str, str]:
        clean_id = _validate_id_or_400(profile_id, label="profile_id")
        clean_provider = payload.provider.lower().strip()
        clean_base = (payload.base_url or "").strip() or None
        new_origin: tuple[str, str, int] | None = None
        if clean_base is not None:
            try:
                new_origin = _validate_provider_api_base(clean_base)
            except PermissionError as exc:
                raise HTTPException(status_code=403, detail=str(exc))
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=str(exc))

        existing = _get_stored_or_builtin_profile(clean_id, app.state.store)
        canonical_ref = (existing.get("secret_ref") if existing else None) or default_secret_ref(
            clean_id
        )
        req_ref = (payload.secret_ref or "").strip() or None
        if req_ref is not None and req_ref != canonical_ref:
            raise HTTPException(
                status_code=403,
                detail="Cannot alias secret_ref from another provider profile.",
            )

        spec = PROVIDER_SPECS.get(clean_provider)
        default_origin = normalize_origin(spec.default_base_url) if spec else None
        prev_origin = normalize_origin(existing.get("base_url")) if existing else None
        prev_provider = str(existing.get("provider", "")).lower().strip() if existing else ""

        origin_changed = new_origin != prev_origin
        provider_changed = bool(existing and clean_provider != prev_provider)
        is_non_default_origin = new_origin is not None and new_origin != default_origin
        if (origin_changed and is_non_default_origin) or provider_changed:
            provided_main = (x_ragshell_main_secret or "").strip()
            if not provided_main or not secrets.compare_digest(
                provided_main, app.state.main_secret
            ):
                raise HTTPException(
                    status_code=403,
                    detail="Changing provider origin or type requires Electron Main consent.",
                )

        secret_ref = req_ref
        if secret_ref is None and spec and spec.kind != "local":
            secret_ref = default_secret_ref(clean_id)
        app.state.store.save_provider_profile(
            profile_id=clean_id,
            provider=payload.provider,
            base_url=clean_base,
            secret_ref=secret_ref,
        )
        if origin_changed or provider_changed:
            # Invalidate cached grants/trust/node caches tied to old provider config.
            app.state.judge_grants.clear()
            app.state.pending_trust_previews.clear()
            app.state.trusted_inline_hashes.clear()
            app.state.node_cache.clear()
            app.state.node_cache_timings.clear()
        return {"status": "saved", "id": clean_id}

    @app.delete("/providers/{profile_id}", dependencies=[Depends(verify_token)])
    async def delete_provider(profile_id: str) -> dict[str, str]:
        clean_id = _validate_id_or_400(profile_id, label="profile_id")
        existing = app.state.store.get_provider_profile(clean_id)
        deleted = app.state.store.delete_provider_profile(clean_id)
        if not deleted and clean_id not in BUILTIN_PROFILE_DEFAULTS:
            raise HTTPException(status_code=404, detail="Provider profile not found")
        if existing and existing.get("secret_ref"):
            app.state.runtime_secrets.pop(str(existing["secret_ref"]), None)
        app.state.runtime_secrets.pop(default_secret_ref(clean_id), None)
        return {"status": "deleted", "id": clean_id}

    @app.get("/providers/{profile_id}/models", dependencies=[Depends(verify_token)])
    async def discover_models(profile_id: str) -> dict[str, Any]:
        clean_id = _validate_id_or_400(profile_id, label="profile_id")
        profile = _get_stored_or_builtin_profile(clean_id, app.state.store)
        if not profile:
            raise HTTPException(status_code=404, detail="Provider profile not found")

        provider = str(profile.get("provider", "")).lower()
        base_url = profile.get("base_url")
        spec = PROVIDER_SPECS.get(provider)
        eff_base = (base_url or (spec.default_base_url if spec else None) or "").strip()
        if eff_base:
            try:
                _validate_provider_api_base(eff_base)
            except PermissionError as exc:
                raise HTTPException(status_code=403, detail=str(exc))
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=str(exc))
        secret_ref = profile.get("secret_ref") or default_secret_ref(clean_id)
        api_key = app.state.runtime_secrets.get(secret_ref) or get_env_api_key(provider)

        probe = await probe_provider_models(
            provider=provider,
            base_url=base_url,
            api_key=api_key,
        )
        spec = PROVIDER_SPECS.get(provider)
        if probe["ok"]:
            live_chat = probe.get("chat_models") or []
            live_emb = probe.get("embedding_models") or []
            if (live_chat or not (spec and spec.supports_chat)) and (
                live_emb or not (spec and spec.supports_embeddings)
            ):
                return {
                    "profile_id": profile_id,
                    "models": probe["models"],
                    "chat_models": live_chat,
                    "embedding_models": live_emb,
                    "source": "live",
                }
            fallback_chat, fallback_emb = (
                await asyncio.to_thread(_collect_litellm_catalog_models, spec)
                if spec
                else ([], [])
            )
            return {
                "profile_id": profile_id,
                "models": probe["models"],
                "chat_models": live_chat if live_chat else fallback_chat,
                "embedding_models": live_emb if live_emb else fallback_emb,
                "source": "live",
            }
        fallback_chat, fallback_emb = (
            await asyncio.to_thread(_collect_litellm_catalog_models, spec) if spec else ([], [])
        )
        return {
            "profile_id": profile_id,
            "models": [],
            "chat_models": fallback_chat,
            "embedding_models": fallback_emb,
            "source": "catalog",
            "error": probe["message"],
        }

    @app.post("/providers/test", dependencies=[Depends(verify_token)])
    async def test_provider(payload: ProviderTestRequest) -> dict[str, Any]:
        provider = payload.provider.lower()
        clean_profile_id = (
            _validate_id_or_400(payload.profile_id, label="profile_id")
            if payload.profile_id
            else None
        )
        profile = (
            _get_stored_or_builtin_profile(clean_profile_id, app.state.store)
            if clean_profile_id
            else None
        )
        if profile is not None and provider != str(profile.get("provider", "")).lower():
            raise HTTPException(
                status_code=403,
                detail="Provider mismatch against referenced profile_id.",
            )

        base_url = (payload.base_url or "").strip() or (
            profile.get("base_url") if profile else None
        )
        spec = PROVIDER_SPECS.get(provider)
        eff_probe_base = base_url or (spec.default_base_url if spec else None)
        secret_ref = (profile.get("secret_ref") if profile else None) or (
            default_secret_ref(payload.profile_id) if payload.profile_id else None
        )
        explicit_key = (payload.api_key or "").strip()
        stored_or_env_key = (
            app.state.runtime_secrets.get(secret_ref) if secret_ref else None
        ) or get_env_api_key(provider)
        if not explicit_key and stored_or_env_key and base_url:
            approved_probe_origins: set[tuple[str, str, int]] = set()
            for candidate_url in (
                profile.get("base_url") if profile else None,
                spec.default_base_url if spec else None,
            ):
                ori = normalize_origin(candidate_url)
                if ori:
                    approved_probe_origins.add(ori)
            requested_origin = normalize_origin(base_url)
            if requested_origin is None or requested_origin not in approved_probe_origins:
                raise HTTPException(
                    status_code=403,
                    detail=(
                        "Refusing to probe an unapproved base_url with stored or .env credentials."
                    ),
                )

        if eff_probe_base:
            try:
                _validate_provider_api_base(eff_probe_base)
            except PermissionError as exc:
                raise HTTPException(status_code=403, detail=str(exc))
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=str(exc))

        api_key = explicit_key or stored_or_env_key

        probe = await probe_provider_models(
            provider=provider,
            base_url=base_url,
            api_key=api_key,
            timeout=5.0,
        )
        return {
            "status": "ok" if probe["ok"] else "error",
            "code": probe["code"],
            "message": probe["message"],
            "models": probe["models"],
        }

    # -- Runs & Execution ------------------------------------------------------

    def _broadcast_event(run_id: str, event: RunEvent) -> None:
        try:
            current_loop: asyncio.AbstractEventLoop | None = asyncio.get_running_loop()
        except RuntimeError:
            current_loop = None

        with _get_event_stream_lock(run_id):
            next_seq = app.state.event_seq.get(run_id, 0) + 1
            app.state.event_seq[run_id] = next_seq
            live_secrets = _collect_all_engine_secrets()
            from engine.logging_config import scrub_log_text

            safe_data = event.data
            if isinstance(safe_data, str):
                safe_data = scrub_log_text(safe_data, live_secrets)
                if len(safe_data) > 65_536:
                    safe_data = safe_data[:65_536] + "...[truncated]"
            elif isinstance(safe_data, dict) and isinstance(safe_data.get("error"), str):
                safe_data = {
                    **safe_data,
                    "error": scrub_log_text(safe_data["error"], live_secrets)[:16_384],
                }
            stamped = event.model_copy(update={"seq": next_seq, "data": safe_data})
            history = app.state.event_history.setdefault(run_id, [])
            if run_id not in app.state.event_oldest_seq:
                app.state.event_oldest_seq[run_id] = next_seq
            history.append(stamped)
            if len(history) > 1000:
                overflow = len(history) - 1000
                del history[:overflow]
                app.state.event_oldest_seq[run_id] = (
                    history[0].seq if history and history[0].seq is not None else next_seq + 1
                )
            subscribers = list(app.state.active_event_queues.get(run_id, []))

        for sub_loop, q in subscribers:
            try:
                if current_loop is sub_loop:
                    q.put_nowait(stamped)
                else:
                    sub_loop.call_soon_threadsafe(q.put_nowait, stamped)
            except asyncio.QueueFull:
                logger.debug(
                    "Dropped event %s for slow WS subscriber on run %s",
                    stamped.seq,
                    run_id,
                )
            except RuntimeError:
                pass

    def _kb_sync_error_response(run_id_val: str, exc: Exception) -> JSONResponse:
        return JSONResponse(
            status_code=500,
            content={
                "detail": str(exc),
                "run_id": run_id_val,
                "status": "error",
                "sync_status": "needs_reconcile",
                "sync_error": getattr(exc, "sync_error", str(exc)),
                "kb_id": getattr(exc, "kb_id", None),
                "collection_name": getattr(exc, "collection_name", None),
                "actual_document_count": getattr(exc, "actual_document_count", None),
                "actual_chunk_count": getattr(exc, "actual_chunk_count", None),
                "reconcile_available": True,
            },
        )

    @app.post("/runs", dependencies=[Depends(verify_token)])
    async def start_run(payload: RunRequest) -> dict[str, Any]:
        from engine.validation import GraphValidationError, validate_graph

        effective_mode = payload.mode
        if not effective_mode and payload.workflow_id:
            wf_row = app.state.store.get_workflow(payload.workflow_id)
            if wf_row is not None:
                effective_mode = str(wf_row.get("mode") or "") or None
        try:
            validate_graph(
                payload.graph,
                app.state.registry,
                mode=effective_mode,
                store=app.state.store,
                default_lancedb_uri=app.state.default_lancedb_uri,
            )
        except GraphValidationError as exc:
            logger.warning("POST /runs rejected (400): %s", exc)
            raise HTTPException(status_code=400, detail=str(exc))

        untrusted_resp = _check_graph_trust_or_403(payload.graph, workflow_id=payload.workflow_id)
        if untrusted_resp is not None:
            return untrusted_resp  # type: ignore[return-value]

        bypass_nodes: set[str] = set()
        if payload.from_node_id:
            try:
                bypass_nodes = compute_downstream_nodes(payload.graph, payload.from_node_id)
            except ValueError as exc:
                logger.warning("POST /runs rejected (400): %s", exc)
                raise HTTPException(status_code=400, detail=str(exc))
        elif payload.bypass_cache:
            bypass_nodes = {n.id for n in payload.graph.nodes}

        try:
            run_id = (
                _validate_id_or_400(payload.run_id, label="run_id")
                if payload.run_id is not None
                else uuid.uuid4().hex
            )
            chat_session_id = (
                _validate_id_or_400(payload.chat_session_id, label="chat_session_id")
                if payload.chat_session_id is not None
                else None
            )
        except HTTPException as exc:
            logger.warning("POST /runs rejected (400): %s", exc.detail)
            raise
        req_fingerprint = compute_run_request_fingerprint(payload)

        existing_task_to_wait: asyncio.Task[Any] | None = None
        existing_db_status: str | None = None
        is_duplicate = False

        async with app.state.vector_mutation_lock, app.state.run_create_lock:
            existing_fp = app.state.run_fingerprints.get(run_id)
            existing_task = app.state.active_tasks.get(run_id)
            existing_row = app.state.store.get_run(run_id)
            known_fp = existing_fp or (
                existing_row.get("request_fingerprint") if existing_row else None
            )

            if existing_fp is not None or existing_task is not None or existing_row is not None:
                if known_fp != req_fingerprint:
                    raise HTTPException(
                        status_code=409,
                        detail=(
                            f"run_id '{run_id}' already exists with different execution payload."
                        ),
                    )
                is_duplicate = True
                existing_task_to_wait = existing_task
                if existing_row:
                    existing_db_status = str(existing_row.get("status") or "finished")
                elif existing_task is not None and not existing_task.done():
                    existing_db_status = "running"
                else:
                    existing_db_status = "finished"
            else:
                if chat_session_id is not None:
                    sess_row = app.state.store.get_chat_session(chat_session_id)
                    if sess_row is None:
                        raise HTTPException(
                            status_code=404,
                            detail=f"Chat session '{chat_session_id}' not found.",
                        )

                # Writing to LanceDB invalidates cached retriever/embedder expectations
                mutates_index = any(n.type == "lancedb_store" for n in payload.graph.nodes)
                if mutates_index:
                    _invalidate_vector_cache()

                executor = Executor(
                    graph=payload.graph,
                    registry=app.state.registry,
                    store=app.state.store,
                    cache=app.state.node_cache,
                    cache_timings=app.state.node_cache_timings,
                    runtime_secrets=app.state.runtime_secrets,
                    bypass_cache_nodes=bypass_nodes,
                    uncacheable_node_types=set(_UNCACHEABLE_NODE_TYPES),
                    workflow_id=payload.workflow_id,
                    request_fingerprint=req_fingerprint,
                    default_lancedb_uri=app.state.default_lancedb_uri,
                )
                app.state.run_fingerprints[run_id] = req_fingerprint
                if len(app.state.run_fingerprints) > 500:
                    for fp_key in list(app.state.run_fingerprints.keys()):
                        if len(app.state.run_fingerprints) <= 500:
                            break
                        if fp_key == run_id:
                            continue
                        existing_t = app.state.active_tasks.get(fp_key)
                        if existing_t is not None and not existing_t.done():
                            continue
                        app.state.run_fingerprints.pop(fp_key, None)
                _init_event_history(run_id)

                def _emit(event: RunEvent) -> None:
                    _broadcast_event(run_id, event)

                async def _execute_task() -> dict[str, Any]:
                    return await executor.acompile_and_run(
                        payload.inputs, run_id=run_id, emit=_emit
                    )

                def _cleanup_task(_done_task: asyncio.Task[Any]) -> None:
                    app.state.active_tasks.pop(run_id, None)
                    if chat_session_id is not None:
                        s_runs = app.state.active_chat_session_runs.get(chat_session_id)
                        if s_runs is not None:
                            s_runs.discard(run_id)
                            if not s_runs:
                                app.state.active_chat_session_runs.pop(chat_session_id, None)

                task = asyncio.create_task(_execute_task())
                app.state.active_tasks[run_id] = task
                if chat_session_id is not None:
                    app.state.active_chat_session_runs.setdefault(chat_session_id, set()).add(
                        run_id
                    )
                task.add_done_callback(_cleanup_task)

        if is_duplicate:
            if not payload.wait:
                if existing_task_to_wait is not None and not existing_task_to_wait.done():
                    return {"run_id": run_id, "status": "running"}
                return {"run_id": run_id, "status": existing_db_status or "finished"}
            if existing_task_to_wait is not None:
                try:
                    result = await existing_task_to_wait
                    return {"run_id": run_id, "status": "finished", "result": result}
                except asyncio.CancelledError:
                    raise HTTPException(status_code=499, detail="Run cancelled")
                except Exception as exc:
                    from nodes.vector_store import KnowledgeBaseSyncError

                    if isinstance(exc, KnowledgeBaseSyncError):
                        return _kb_sync_error_response(run_id, exc)  # type: ignore[return-value]
                    raise HTTPException(status_code=400, detail=str(exc))
            if existing_db_status == "cancelled":
                raise HTTPException(status_code=499, detail="Run cancelled")
            if existing_db_status == "error":
                raise HTTPException(status_code=400, detail="Run failed")
            return {"run_id": run_id, "status": existing_db_status or "finished"}

        if not payload.wait:
            # Consume background task exceptions so asyncio does not warn on fire-and-forget runs;
            # errors are already recorded in RunStore and broadcast via WebSocket RunEvents.
            task.add_done_callback(lambda t: None if t.cancelled() else t.exception())
            return {
                "run_id": run_id,
                "status": "running",
            }

        try:
            result = await task
            return {
                "run_id": run_id,
                "status": "finished",
                "result": result,
            }
        except asyncio.CancelledError:
            raise HTTPException(status_code=499, detail="Run cancelled")
        except Exception as exc:
            from nodes.vector_store import KnowledgeBaseSyncError

            if isinstance(exc, KnowledgeBaseSyncError):
                return _kb_sync_error_response(run_id, exc)  # type: ignore[return-value]
            raise HTTPException(status_code=400, detail=str(exc))

    @app.get("/runs", dependencies=[Depends(verify_token)])
    async def list_runs(limit: int = 100, status: str | None = None) -> list[dict[str, Any]]:
        return app.state.store.list_runs(limit=limit, status=status)

    # ------------------------------------------------------------------
    # Multi-Session Chat Endpoints
    # ------------------------------------------------------------------

    @app.get("/chat/sessions", dependencies=[Depends(verify_token)])
    async def list_chat_sessions(
        workflow_id: str | None = None,
        limit: int = 50,
        cursor: str | None = None,
    ) -> dict[str, Any]:
        clean_wf = (
            _validate_id_or_400(workflow_id, label="workflow_id")
            if workflow_id is not None and workflow_id.strip()
            else None
        )
        try:
            return app.state.store.list_chat_sessions(
                workflow_id=clean_wf, limit=limit, cursor=cursor
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.post("/chat/sessions", dependencies=[Depends(verify_token)])
    async def create_chat_session(payload: ChatSessionCreateRequest) -> dict[str, Any]:
        clean_wf = _validate_id_or_400(payload.workflow_id, label="workflow_id")
        return app.state.store.create_chat_session(
            workflow_id=clean_wf,
            workflow_name=payload.workflow_name,
            title=payload.title,
        )

    @app.post("/chat/sessions/import-legacy", dependencies=[Depends(verify_token)])
    async def import_legacy_chat_sessions(payload: ChatLegacyImportRequest) -> dict[str, Any]:
        clean_wf = _validate_id_or_400(payload.workflow_id, label="workflow_id")
        try:
            imported = app.state.store.import_legacy_chat_turns(
                workflow_id=clean_wf,
                workflow_name=payload.workflow_name,
                turns=[t.model_dump() for t in payload.turns],
            )
        except sqlite3.IntegrityError as exc:
            raise HTTPException(status_code=409, detail=f"Legacy import conflict: {exc}")
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        if imported is None:
            return {"imported": False, "imported_count": 0}
        return {"imported": True, **imported}

    @app.get("/chat/sessions/{session_id}", dependencies=[Depends(verify_token)])
    async def get_chat_session(session_id: str) -> dict[str, Any]:
        clean_sid = _validate_id_or_400(session_id, label="session_id")
        sess = app.state.store.get_chat_session(clean_sid)
        if sess is None:
            raise HTTPException(status_code=404, detail="Chat session not found")
        return sess

    @app.patch("/chat/sessions/{session_id}", dependencies=[Depends(verify_token)])
    async def rename_chat_session(
        session_id: str, payload: ChatSessionRenameRequest
    ) -> dict[str, Any]:
        clean_sid = _validate_id_or_400(session_id, label="session_id")
        try:
            updated = app.state.store.rename_chat_session(clean_sid, payload.title)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        if updated is None:
            raise HTTPException(status_code=404, detail="Chat session not found")
        return updated

    @app.delete("/chat/sessions/{session_id}", dependencies=[Depends(verify_token)])
    async def delete_chat_session(session_id: str) -> dict[str, Any]:
        clean_sid = _validate_id_or_400(session_id, label="session_id")
        async with app.state.run_create_lock:
            active_ids = {
                rid
                for rid, task in list(app.state.active_tasks.items())
                if task is not None and not task.done()
            }
            active_ids.update(app.state.active_chat_session_runs.get(clean_sid, set()))
            # Fast-check in-memory session-bound runs even before chat_message row exists
            if app.state.active_chat_session_runs.get(clean_sid):
                raise HTTPException(
                    status_code=409,
                    detail="Cannot delete chat session while a run is actively streaming.",
                )
            res = app.state.store.delete_chat_session(clean_sid, active_run_ids=active_ids)
        if res.get("blocked"):
            raise HTTPException(
                status_code=409,
                detail="Cannot delete chat session while a run is actively streaming.",
            )
        if not res.get("deleted"):
            raise HTTPException(status_code=404, detail="Chat session not found")
        return {"status": "deleted", **res}

    @app.get("/chat/sessions/{session_id}/messages", dependencies=[Depends(verify_token)])
    async def list_chat_messages(
        session_id: str,
        limit: int = 50,
        before: str | None = None,
    ) -> dict[str, Any]:
        clean_sid = _validate_id_or_400(session_id, label="session_id")
        if app.state.store.get_chat_session(clean_sid) is None:
            raise HTTPException(status_code=404, detail="Chat session not found")
        try:
            return app.state.store.list_chat_messages(clean_sid, limit=limit, before=before)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.post("/chat/sessions/{session_id}/messages", dependencies=[Depends(verify_token)])
    async def upsert_chat_message(
        session_id: str, payload: ChatMessageUpsertRequest
    ) -> dict[str, Any]:
        clean_sid = _validate_id_or_400(session_id, label="session_id")
        clean_wf = _validate_id_or_400(payload.workflow_id, label="workflow_id")
        clean_run_id = (
            _validate_id_or_400(payload.run_id, label="run_id")
            if payload.run_id is not None
            else None
        )
        clean_replace_id = (
            _validate_id_or_400(payload.replace_message_id, label="replace_message_id")
            if payload.replace_message_id is not None
            else None
        )
        try:
            return app.state.store.upsert_chat_message(
                session_id=clean_sid,
                workflow_id=clean_wf,
                workflow_name_snapshot=payload.workflow_name_snapshot,
                run_id=clean_run_id,
                client_request_id=payload.client_request_id,
                query=payload.query,
                answer=payload.answer,
                status=payload.status,
                replace_message_id=clean_replace_id,
                error=payload.error,
                sources_count=payload.sources_count,
                cached_count=payload.cached_count,
                duration_ms=payload.duration_ms,
            )
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc))
        except sqlite3.IntegrityError as exc:
            raise HTTPException(status_code=409, detail=f"Chat message conflict: {exc}")
        except ValueError as exc:
            status_code = 409 if "different chat session" in str(exc) else 400
            raise HTTPException(status_code=status_code, detail=str(exc))

    @app.patch("/chat/messages/{message_id}", dependencies=[Depends(verify_token)])
    async def update_chat_message(
        message_id: str, payload: ChatMessageUpdateRequest
    ) -> dict[str, Any]:
        clean_mid = _validate_id_or_400(message_id, label="message_id")
        try:
            updated = app.state.store.update_chat_message(
                clean_mid,
                answer=payload.answer,
                status=payload.status,
                error=payload.error,
                clear_error=payload.clear_error,
                sources_count=payload.sources_count,
                cached_count=payload.cached_count,
                duration_ms=payload.duration_ms,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        if updated is None:
            raise HTTPException(status_code=404, detail="Chat message not found")
        return updated

    @app.post("/runs/purge", dependencies=[Depends(verify_token)])
    async def purge_runs(payload: RunPurgeRequest) -> dict[str, Any]:
        async with app.state.run_create_lock:
            active_ids = {rid for rid, t in list(app.state.active_tasks.items()) if not t.done()}
            result = app.state.store.purge_runs(
                older_than_days=payload.older_than_days,
                keep_latest=payload.keep_latest,
                status=payload.status,
                exclude_run_ids=active_ids,
                dry_run=payload.dry_run,
            )
        if not payload.dry_run and result.get("deleted_run_ids"):
            deleted_set = set(result["deleted_run_ids"])
            for rid in deleted_set:
                _cleanup_run_stream_state(rid)
        return result

    @app.post("/storage/compact", dependencies=[Depends(verify_token)])
    async def compact_storage() -> dict[str, Any]:
        async with app.state.vector_mutation_lock:
            _assert_no_active_vector_consumers()
            return await asyncio.to_thread(app.state.store.compact_database)

    @app.delete("/runs/{run_id}", dependencies=[Depends(verify_token)])
    async def delete_run(run_id: str) -> dict[str, Any]:
        async with app.state.run_create_lock:
            active_task = app.state.active_tasks.get(run_id)
            if active_task and not active_task.done():
                raise HTTPException(status_code=409, detail="Cannot delete an active run.")
            active_ids = {
                rid
                for rid, task in list(app.state.active_tasks.items())
                if task is not None and not task.done()
            }
            res = app.state.store.delete_run(run_id, exclude_run_ids=active_ids)
        if res.get("blocked"):
            raise HTTPException(
                status_code=409,
                detail="Cannot delete run because it or a linked sibling run is active.",
            )
        if not res["deleted"]:
            raise HTTPException(status_code=404, detail="Run not found")
        for rid in res["run_ids"]:
            _cleanup_run_stream_state(rid)
        return {"status": "deleted", **res}

    @app.get("/runs/{run_id}", dependencies=[Depends(verify_token)])
    async def get_run(run_id: str) -> dict[str, Any]:
        with app.state.event_locks_guard:
            existing_lock = app.state.event_locks.get(run_id)
        if existing_lock is not None:
            with existing_lock:
                latest_seq = app.state.event_seq.get(run_id, 0)
                oldest_available = (
                    app.state.event_oldest_seq.get(run_id) if latest_seq > 0 else None
                )
        else:
            latest_seq = app.state.event_seq.get(run_id, 0)
            oldest_available = app.state.event_oldest_seq.get(run_id) if latest_seq > 0 else None
        event_stream = {
            "latest_seq": latest_seq,
            "oldest_available_seq": oldest_available,
        }
        run_record = app.state.store.get_run(run_id)
        if not run_record:
            node_runs = app.state.store.get_node_runs(run_id)
            if not node_runs:
                raise HTTPException(status_code=404, detail="Run not found")
            return {
                "run": {"id": run_id, "status": "completed"},
                "node_runs": node_runs,
                "event_stream": event_stream,
            }

        node_runs = app.state.store.get_node_runs(run_id)
        return {"run": run_record, "node_runs": node_runs, "event_stream": event_stream}

    @app.post("/runs/{run_id}/cancel", dependencies=[Depends(verify_token)])
    async def cancel_run(run_id: str) -> dict[str, str]:
        task = app.state.active_tasks.get(run_id)
        if task and not task.done():
            task.cancel()
            return {"status": "cancelled", "run_id": run_id}
        return {"status": "not_running", "run_id": run_id}

    # -- Workflow Comparisons & External Judge Grants --------------------------

    @app.post(
        "/internal/judge-grants/inspect",
        dependencies=[Depends(verify_token), Depends(verify_main_secret)],
    )
    async def inspect_judge_grant_requirement(payload: JudgeGrantRequest) -> dict[str, Any]:
        req_cfg = JudgeConfigSpec(
            enabled=True,
            provider_profile=payload.provider_profile,
            model=payload.model,
            api_base=payload.api_base,
        )
        try:
            return inspect_judge_requirement(req_cfg, app.state.store)
        except Exception as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.post(
        "/internal/judge-grants",
        dependencies=[Depends(verify_token), Depends(verify_main_secret)],
    )
    async def issue_judge_grant(payload: JudgeGrantRequest) -> dict[str, Any]:
        req_cfg = JudgeConfigSpec(
            enabled=True,
            provider_profile=payload.provider_profile,
            model=payload.model,
            api_base=payload.api_base,
        )
        try:
            info = inspect_judge_requirement(req_cfg, app.state.store)
        except Exception as exc:
            raise HTTPException(status_code=400, detail=str(exc))

        if payload.expected_origin is not None and (
            info.get("resolved_origin") != payload.expected_origin
        ):
            raise HTTPException(
                status_code=409,
                detail=(
                    f"Judge origin changed since preview "
                    f"(expected {payload.expected_origin!r}, got {info.get('resolved_origin')!r})."
                ),
            )
        if payload.expected_provider is not None and (
            info.get("provider") != payload.expected_provider
        ):
            raise HTTPException(
                status_code=409,
                detail=(
                    f"Judge provider changed since preview "
                    f"(expected {payload.expected_provider!r}, got {info.get('provider')!r})."
                ),
            )
        if payload.expected_model is not None and (
            info.get("resolved_model") != payload.expected_model
        ):
            raise HTTPException(
                status_code=409,
                detail=(
                    f"Judge model changed since preview "
                    f"(expected {payload.expected_model!r}, got {info.get('resolved_model')!r})."
                ),
            )
        requires_ext = bool(info.get("requires_external_consent"))
        if requires_ext and (
            not (payload.workflow_a_ref or "").strip()
            or not (payload.workflow_b_ref or "").strip()
        ):
            raise HTTPException(
                status_code=400,
                detail="workflow_a_ref and workflow_b_ref are required for external judge grants.",
            )

        grant_id = f"jgr_{secrets.token_hex(12)}"
        grant = {
            "grant_id": grant_id,
            "provider": info.get("provider"),
            "model": info.get("resolved_model"),
            "resolved_origin": info.get("resolved_origin"),
            "workflow_a_ref": (payload.workflow_a_ref or "").strip() or None,
            "workflow_b_ref": (payload.workflow_b_ref or "").strip() or None,
            "requires_external_consent": requires_ext,
            "data_categories": list(info.get("data_categories") or []),
            "expires_at_mono": time.monotonic() + float(payload.ttl_seconds),
        }
        app.state.judge_grants[grant_id] = grant
        app.state.judge_grants.move_to_end(grant_id)
        while len(app.state.judge_grants) > 200:
            app.state.judge_grants.popitem(last=False)
        return {
            "grant_id": grant_id,
            "provider": grant["provider"],
            "model": grant["model"],
            "resolved_origin": grant["resolved_origin"],
            "requires_external_consent": grant["requires_external_consent"],
            "data_categories": grant["data_categories"],
            "ttl_seconds": payload.ttl_seconds,
        }

    def _hydrate_comparison_detail(comparison_id: str) -> dict[str, Any]:
        row = app.state.store.get_comparison(comparison_id)
        if row is None:
            raise HTTPException(status_code=404, detail="Comparison not found")
        cases = app.state.store.get_comparison_cases(comparison_id)
        trials = app.state.store.get_comparison_trials(comparison_id)
        swaps = app.state.store.get_comparison_swaps(comparison_id)
        trials_by_case: dict[str, list[dict[str, Any]]] = {}
        for tr in trials:
            trials_by_case.setdefault(str(tr["case_id"]), []).append(tr)
        for c in cases:
            c["trials"] = trials_by_case.get(str(c["id"]), [])

        stored_sv = str(row.get("scoring_version") or "")
        stored_av = str(row.get("alignment_version") or "")
        ver_warnings: list[str] = []
        if stored_sv != SCORING_VERSION:
            ver_warnings.append(
                f"Comparison used scoring version '{stored_sv}' "
                f"(current engine is '{SCORING_VERSION}')."
            )
        if stored_av != ALIGNMENT_VERSION:
            ver_warnings.append(
                f"Comparison used alignment version '{stored_av}' "
                f"(current engine is '{ALIGNMENT_VERSION}')."
            )
        raw_snaps = row.get("index_snapshots")
        comparison_scope = (
            raw_snaps.get("comparison_scope")
            if isinstance(raw_snaps, dict) and raw_snaps.get("comparison_scope")
            else (
                "indexing_experiment"
                if row.get("corpus_snapshot_state") == "distinct_corpora"
                else "workflow_only"
            )
        )
        return {
            **row,
            "comparison_scope": comparison_scope,
            "cases": cases,
            "swaps": swaps,
            "version_compatibility": {
                "compatible": len(ver_warnings) == 0,
                "scoring_version": stored_sv,
                "current_scoring_version": SCORING_VERSION,
                "alignment_version": stored_av,
                "current_alignment_version": ALIGNMENT_VERSION,
                "warnings": ver_warnings,
            },
        }

    def _assert_comparable_query_workflow(label: str, wf: dict[str, Any]) -> None:
        wf_mode = str(wf.get("mode") or "query").strip().lower() or "query"
        if wf_mode != "query":
            raise HTTPException(
                status_code=400,
                detail=(
                    f"{label} ('{wf.get('name') or wf.get('id')}') is an '{wf_mode}' workflow. "
                    "Workflow Comparison only supports query workflows."
                ),
            )

    @app.post("/comparisons/preview", dependencies=[Depends(verify_token)])
    async def preview_workflow_comparison(payload: ComparisonPreviewRequest) -> dict[str, Any]:
        from engine.validation import GraphValidationError, validate_graph

        try:
            wf_a = resolve_workflow_reference(payload.workflow_a_ref, app.state.store)
            wf_b = resolve_workflow_reference(payload.workflow_b_ref, app.state.store)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc))
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

        for label, wf in (("Workflow A", wf_a), ("Workflow B", wf_b)):
            _assert_comparable_query_workflow(label, wf)
            try:
                validate_graph(
                    wf["graph"],
                    app.state.registry,
                    mode="query",
                    store=app.state.store,
                    default_lancedb_uri=app.state.default_lancedb_uri,
                )
            except GraphValidationError as exc:
                raise HTTPException(status_code=400, detail=f"{label}: {exc}")

        for wf in (wf_a, wf_b):
            untrusted = _check_graph_trust_or_403(wf["graph"], workflow_id=wf["workflow_id"])
            if untrusted is not None:
                return untrusted  # type: ignore[return-value]

        snap = await asyncio.to_thread(
            evaluate_index_and_corpus_consistency,
            wf_a["graph"],
            wf_b["graph"],
            app.state.store,
            app.state.default_lancedb_uri,
        )
        alignment = await asyncio.to_thread(
            align_workflows,
            wf_a["graph"],
            wf_b["graph"],
            app.state.registry,
            app.state.store,
        )
        try:
            judge_req = inspect_judge_requirement(payload.judge_config, app.state.store)
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Invalid judge config: {exc}")

        from engine.workflow_compare import validate_relevance_judgments_against_corpus

        judgment_warnings = validate_relevance_judgments_against_corpus(
            payload.cases, snap["snapshots"]
        )

        return {
            "workflow_a_ref": wf_a["ref"],
            "workflow_b_ref": wf_b["ref"],
            "name_a": wf_a["name"],
            "name_b": wf_b["name"],
            "graph_a_hash": wf_a["graph_hash"],
            "graph_b_hash": wf_b["graph_hash"],
            "template_a_version": wf_a["version"],
            "template_b_version": wf_b["version"],
            "index_compatibility": snap["index_compatibility"],
            "index_issues": snap["index_issues"],
            "corpus_snapshot_consistent": snap["corpus_snapshot_consistent"],
            "corpus_snapshot_state": snap["corpus_snapshot_state"],
            "comparison_scope": snap.get("comparison_scope", "workflow_only"),
            "snapshot_reasons": snap["snapshot_reasons"],
            "snapshot_manifest_hash": snap["snapshot_manifest_hash"],
            "alignment": alignment,
            "judge_requirement": judge_req,
            "judgment_warnings": judgment_warnings,
        }

    @app.post("/comparisons", dependencies=[Depends(verify_token)])
    async def create_workflow_comparison(payload: ComparisonCreateRequest) -> dict[str, Any]:
        from engine.validation import GraphValidationError, validate_graph

        try:
            wf_a = resolve_workflow_reference(payload.workflow_a_ref, app.state.store)
            wf_b = resolve_workflow_reference(payload.workflow_b_ref, app.state.store)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc))
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

        if payload.expected_graph_a_hash and wf_a["graph_hash"] != payload.expected_graph_a_hash:
            raise HTTPException(
                status_code=409,
                detail="Workflow A changed since preview; refresh preview before running.",
            )
        if payload.expected_graph_b_hash and wf_b["graph_hash"] != payload.expected_graph_b_hash:
            raise HTTPException(
                status_code=409,
                detail="Workflow B changed since preview; refresh preview before running.",
            )

        for label, wf in (("Workflow A", wf_a), ("Workflow B", wf_b)):
            _assert_comparable_query_workflow(label, wf)
            try:
                validate_graph(
                    wf["graph"],
                    app.state.registry,
                    mode="query",
                    store=app.state.store,
                    default_lancedb_uri=app.state.default_lancedb_uri,
                )
            except GraphValidationError as exc:
                raise HTTPException(status_code=400, detail=f"{label}: {exc}")

        for wf in (wf_a, wf_b):
            untrusted = _check_graph_trust_or_403(wf["graph"], workflow_id=wf["workflow_id"])
            if untrusted is not None:
                return untrusted  # type: ignore[return-value]

        try:
            judge_info = validate_judge_grant(
                payload.judge_config,
                store=app.state.store,
                judge_grants=app.state.judge_grants,
                workflow_a_ref=wf_a["ref"],
                workflow_b_ref=wf_b["ref"],
                consume=True,
            )
        except JudgeAuthorizationError as exc:
            return JSONResponse(
                status_code=status.HTTP_403_FORBIDDEN,
                content={
                    "code": "JUDGE_TRANSFER_UNAPPROVED",
                    "detail": str(exc),
                    "judge_requirement": exc.info,
                },
            )  # type: ignore[return-value]
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Invalid judge configuration: {exc}")

        snap = await asyncio.to_thread(
            evaluate_index_and_corpus_consistency,
            wf_a["graph"],
            wf_b["graph"],
            app.state.store,
            app.state.default_lancedb_uri,
        )
        if payload.protocol.snapshot_policy == "strict_require_consistent" and (
            not snap["corpus_snapshot_consistent"] or snap["index_compatibility"] == "mismatch"
        ):
            reasons = "; ".join(snap["snapshot_reasons"] + snap["index_issues"])
            raise HTTPException(
                status_code=400,
                detail=f"Blocked by strict snapshot_policy: {reasons or 'Snapshot unverified'}",
            )

        alignment = await asyncio.to_thread(
            align_workflows,
            wf_a["graph"],
            wf_b["graph"],
            app.state.registry,
            app.state.store,
        )
        cases_dump = [c.model_dump(mode="json") for c in payload.cases]
        proto_dump = payload.protocol.model_dump(mode="json")
        judge_dump = payload.judge_config.model_dump(mode="json") if payload.judge_config else None
        req_fp = _stable_hash(
            {
                "a": wf_a["graph_hash"],
                "b": wf_b["graph_hash"],
                "cases": cases_dump,
                "protocol": proto_dump,
                "judge": judge_dump,
            }
        )

        cmp_id = f"cmp_{uuid.uuid4().hex[:12]}"
        has_side_fx = graph_has_side_effects(
            wf_a["graph"].model_dump(mode="json"), app.state.registry
        ) or graph_has_side_effects(wf_b["graph"].model_dump(mode="json"), app.state.registry)

        async with app.state.vector_mutation_lock, app.state.comparison_create_lock:
            if payload.client_request_id:
                existing = app.state.store.get_comparison_by_client_request(
                    payload.client_request_id
                )
                if existing is not None:
                    if existing.get("request_fingerprint") != req_fp:
                        raise HTTPException(
                            status_code=409,
                            detail=(
                                "client_request_id already used with different comparison input"
                            ),
                        )
                    return _hydrate_comparison_detail(existing["id"])

            case_records = [
                {
                    "id": f"case_{cmp_id[4:]}_c{idx}",
                    "query": c.query,
                    "expected_answer": c.expected_answer,
                    "relevance_judgments": (
                        [j.model_dump(mode="json") for j in c.relevant_items]
                        if c.relevant_items
                        else None
                    ),
                }
                for idx, c in enumerate(payload.cases)
            ]
            app.state.store.create_comparison(
                comparison_id=cmp_id,
                workflow_a_ref=wf_a["ref"],
                workflow_b_ref=wf_b["ref"],
                name_a=wf_a["name"],
                name_b=wf_b["name"],
                graph_a=wf_a["graph"].model_dump(mode="json"),
                graph_b=wf_b["graph"].model_dump(mode="json"),
                graph_a_hash=wf_a["graph_hash"],
                graph_b_hash=wf_b["graph_hash"],
                template_a_version=wf_a["version"],
                template_b_version=wf_b["version"],
                protocol=proto_dump,
                protocol_hash=_stable_hash(proto_dump),
                index_snapshots=snap["snapshots"],
                snapshot_manifest_hash=snap["snapshot_manifest_hash"],
                cases_input_hash=_stable_hash(cases_dump),
                scoring_version=SCORING_VERSION,
                alignment_version=ALIGNMENT_VERSION,
                judge_config=judge_dump,
                judge_prompt_version=JUDGE_PROMPT_VERSION if judge_dump else None,
                judge_schema_version=JUDGE_SCHEMA_VERSION if judge_dump else None,
                client_request_id=payload.client_request_id,
                request_fingerprint=req_fp,
                index_compatibility=snap["index_compatibility"],
                corpus_snapshot_consistent=snap["corpus_snapshot_consistent"],
                corpus_snapshot_state=snap["corpus_snapshot_state"],
                snapshot_policy=payload.protocol.snapshot_policy,
                has_side_effects=has_side_fx,
                alignment=alignment,
                cases=case_records,
                dataset_name=(payload.dataset_name.strip() if payload.dataset_name else None),
            )

            task = asyncio.create_task(
                run_comparison_job(
                    comparison_id=cmp_id,
                    store=app.state.store,
                    registry=app.state.registry,
                    global_cache=app.state.node_cache,
                    global_cache_timings=app.state.node_cache_timings,
                    runtime_secrets=app.state.runtime_secrets,
                    default_lancedb_uri=app.state.default_lancedb_uri,
                    active_tasks=app.state.active_tasks,
                    cancelled_comparisons=app.state.cancelled_comparisons,
                    check_trust_fn=_check_graph_trust_or_403,
                    approved_judge_origin=judge_info.get("resolved_origin")
                    if judge_info.get("enabled")
                    else None,
                    approved_judge_provider=judge_info.get("provider")
                    if judge_info.get("enabled")
                    else None,
                    approved_judge_model=judge_info.get("resolved_model")
                    if judge_info.get("enabled")
                    else None,
                )
            )
            app.state.comparison_tasks[cmp_id] = task
            task.add_done_callback(
                lambda t, cid=cmp_id: (
                    app.state.comparison_tasks.pop(cid, None),
                    None if t.cancelled() else t.exception(),
                )
            )

        if not payload.wait:
            return _hydrate_comparison_detail(cmp_id)

        try:
            await task
        except asyncio.CancelledError:
            raise HTTPException(status_code=499, detail="Comparison cancelled")
        return _hydrate_comparison_detail(cmp_id)

    @app.get("/comparisons", dependencies=[Depends(verify_token)])
    async def list_workflow_comparisons(limit: int = 20, offset: int = 0) -> dict[str, Any]:
        items = app.state.store.list_comparisons(limit=limit, offset=offset)
        return {"items": items, "limit": limit, "offset": offset}

    @app.get("/comparisons/{comparison_id}", dependencies=[Depends(verify_token)])
    async def get_workflow_comparison(comparison_id: str) -> dict[str, Any]:
        return _hydrate_comparison_detail(comparison_id)

    @app.get("/comparisons/{comparison_id}/export", dependencies=[Depends(verify_token)])
    async def export_workflow_comparison(comparison_id: str, format: str = "json") -> Any:
        import csv
        import io

        from fastapi.responses import Response

        detail = _hydrate_comparison_detail(comparison_id)
        safe_id = (
            "".join(ch for ch in comparison_id if ch.isalnum() or ch in ("_", "-"))[:40]
            or "comparison"
        )
        fmt = format.strip().lower()
        if fmt == "csv":

            def _csv_safe(val: Any) -> Any:
                if isinstance(val, str) and val and val[0] in ("=", "+", "-", "@", "\t", "\r"):
                    return f"'{val}"
                return val

            buf = io.StringIO()
            writer = csv.writer(buf)
            writer.writerow(
                [
                    "dimension",
                    "metric_id",
                    "unit",
                    "level",
                    "fairness_level",
                    "status",
                    "mean_a",
                    "mean_b",
                    "delta_b_minus_a",
                    "missing_reason",
                ]
            )
            scorecard = (detail.get("summary") or {}).get("scorecard") or {}
            for dim, rows in scorecard.items():
                for row in rows:
                    writer.writerow(
                        [
                            _csv_safe(dim),
                            _csv_safe(row.get("metric_id")),
                            _csv_safe(row.get("unit")),
                            _csv_safe(row.get("level")),
                            _csv_safe(row.get("fairness_level")),
                            _csv_safe(row.get("status")),
                            _csv_safe(row.get("mean_a")),
                            _csv_safe(row.get("mean_b")),
                            _csv_safe(row.get("delta_b_minus_a")),
                            _csv_safe(row.get("missing_reason") or ""),
                        ]
                    )
            return Response(
                content=buf.getvalue(),
                media_type="text/csv; charset=utf-8",
                headers={"Content-Disposition": f'attachment; filename="{safe_id}_scorecard.csv"'},
            )
        if fmt != "json":
            raise HTTPException(
                status_code=400, detail="Unsupported export format; use json or csv."
            )
        safe_payload = {
            "id": detail.get("id"),
            "dataset_name": detail.get("dataset_name"),
            "name_a": detail.get("name_a"),
            "name_b": detail.get("name_b"),
            "status": detail.get("status"),
            "protocol": detail.get("protocol"),
            "topology_diff": (detail.get("alignment") or {}).get("topology_diff"),
            "summary": detail.get("summary"),
            "cases": [
                {
                    "case_index": c.get("case_index"),
                    "status": c.get("status"),
                    "deterministic_a": c.get("deterministic_a"),
                    "deterministic_b": c.get("deterministic_b"),
                    "operational_a": c.get("operational_a"),
                    "operational_b": c.get("operational_b"),
                    "evaluator_results": c.get("evaluator_results"),
                }
                for c in detail.get("cases") or []
            ],
        }
        return Response(
            content=json.dumps(safe_payload, indent=2, default=str),
            media_type="application/json; charset=utf-8",
            headers={"Content-Disposition": f'attachment; filename="{safe_id}_report.json"'},
        )

    @app.post("/comparisons/{comparison_id}/cancel", dependencies=[Depends(verify_token)])
    async def cancel_workflow_comparison(comparison_id: str) -> dict[str, Any]:
        row = app.state.store.get_comparison(comparison_id)
        if row is None:
            raise HTTPException(status_code=404, detail="Comparison not found")

        app.state.cancelled_comparisons[comparison_id] = None
        app.state.cancelled_comparisons.move_to_end(comparison_id)
        while len(app.state.cancelled_comparisons) > 200:
            app.state.cancelled_comparisons.popitem(last=False)

        if row.get("status") in ("queued", "running"):
            app.state.store.update_comparison_parent_status(
                comparison_id, status="cancelling", mark_finished=False
            )

        for tr in app.state.store.get_comparison_trials(comparison_id):
            rid = str(tr.get("run_id") or "")
            t = app.state.active_tasks.get(rid)
            if t and not t.done():
                t.cancel()

        for sw in app.state.store.get_comparison_swaps(comparison_id):
            sw_id = str(sw.get("id") or "")
            sw_task = app.state.comparison_swap_tasks.get(sw_id)
            if sw_task and not sw_task.done():
                sw_task.cancel()
            sw_rid = str(sw.get("swapped_run_id") or "")
            t = app.state.active_tasks.get(sw_rid)
            if t and not t.done():
                t.cancel()

        parent_task = app.state.comparison_tasks.get(comparison_id)
        if parent_task and not parent_task.done():
            parent_task.cancel()

        return {"status": "cancelling", "comparison_id": comparison_id}

    @app.post("/comparisons/{comparison_id}/swap", dependencies=[Depends(verify_token)])
    async def execute_workflow_comparison_swap(
        comparison_id: str, payload: ComparisonSwapRequest
    ) -> dict[str, Any]:
        swap_incremented = False
        async with app.state.vector_mutation_lock:
            app.state.active_swap_starts += 1
            swap_incremented = True
        try:
            res = await run_counterfactual_swap(
                comparison_id=comparison_id,
                case_id=payload.case_id,
                operation=payload.operation,
                client_request_id=payload.client_request_id,
                store=app.state.store,
                registry=app.state.registry,
                global_cache=app.state.node_cache,
                global_cache_timings=app.state.node_cache_timings,
                runtime_secrets=app.state.runtime_secrets,
                default_lancedb_uri=app.state.default_lancedb_uri,
                active_tasks=app.state.active_tasks,
                swap_tasks=app.state.comparison_swap_tasks,
                check_trust_fn=_check_graph_trust_or_403,
            )
            if "_trust_response" in res:
                return res["_trust_response"]
            return res
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc))
        except (GraphTransformError, ValueError) as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        except RuntimeError as exc:
            raise HTTPException(status_code=409, detail=str(exc))
        finally:
            if swap_incremented:
                app.state.active_swap_starts = max(0, app.state.active_swap_starts - 1)

    @app.delete("/comparisons/{comparison_id}", dependencies=[Depends(verify_token)])
    async def delete_workflow_comparison(comparison_id: str) -> dict[str, Any]:
        ok, reason = app.state.store.try_delete_comparison(comparison_id)
        if not ok:
            if reason == "active":
                raise HTTPException(
                    status_code=409,
                    detail="Cannot delete comparison while executions or swaps are active.",
                )
            raise HTTPException(status_code=404, detail="Comparison not found")
        app.state.cancelled_comparisons.pop(comparison_id, None)
        return {"status": "deleted", "id": comparison_id}

    # -- WebSocket Event Streaming ---------------------------------------------

    @app.websocket("/runs/{run_id}/events")
    async def run_events_ws(
        websocket: WebSocket,
        run_id: str,
        ws_ticket: str | None = None,
        since_seq: int | None = None,
    ):
        raw_ws_host = websocket.headers.get("host")
        ws_host = _extract_host_without_port(raw_ws_host)
        if not raw_ws_host or ws_host not in app.state.allowed_hosts:
            await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
            return
        if not _is_loopback_origin(websocket.headers.get("origin")):
            await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
            return

        authenticated = False
        auth_header = websocket.headers.get("authorization")
        if auth_header and auth_header.startswith("Bearer "):
            presented_bearer = auth_header[7:]
            authenticated = secrets.compare_digest(presented_bearer, app.state.token)
        elif ws_ticket:
            entry = app.state.ws_tickets.pop(ws_ticket, None)
            if entry is not None:
                bound_run_id, expires_at = entry
                if expires_at > time.monotonic() and secrets.compare_digest(bound_run_id, run_id):
                    authenticated = True

        if not authenticated:
            await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
            return

        await websocket.accept()
        loop = asyncio.get_running_loop()
        effective_since = max(0, since_seq) if since_seq is not None else 0

        stream_lock = _get_event_stream_lock(run_id)
        with stream_lock:
            existing_subs = app.state.active_event_queues.get(run_id, [])
            if len(existing_subs) >= 16:
                await websocket.close(code=status.WS_1013_TRY_AGAIN_LATER)
                return
            queue: asyncio.Queue[RunEvent] = asyncio.Queue(maxsize=1000)
            subscriber = (loop, queue)
            app.state.active_event_queues.setdefault(run_id, []).append(subscriber)
            buffered = list(app.state.event_history.get(run_id, []))
            current_seq = app.state.event_seq.get(run_id, 0)
            oldest_seq = app.state.event_oldest_seq.get(run_id, 1)
            history_in_memory = run_id in app.state.event_history

        db_exists = app.state.store.get_run(run_id) is not None if not history_in_memory else False
        has_unsequenced = any(ev.seq is None for ev in buffered)
        history_lost = (not history_in_memory) and db_exists
        replay_complete = (
            not history_lost and not has_unsequenced and (oldest_seq <= effective_since + 1)
        )
        replay_notice = {
            "type": "replay_status",
            "run_id": run_id,
            "replay_complete": replay_complete,
            "oldest_available_seq": oldest_seq if current_seq > 0 else None,
            "latest_seq": current_seq,
        }

        try:
            await websocket.send_text(json.dumps(replay_notice))
            last_sent_seq = effective_since
            for event in buffered:
                if event.seq is not None and event.seq <= last_sent_seq:
                    continue
                if event.seq is not None and event.seq > last_sent_seq:
                    last_sent_seq = event.seq
                await websocket.send_text(event.model_dump_json())

            while True:
                event = await queue.get()
                if event.seq is not None and event.seq <= last_sent_seq:
                    continue
                if event.seq is not None and event.seq > last_sent_seq:
                    last_sent_seq = event.seq
                await websocket.send_text(event.model_dump_json())
        except WebSocketDisconnect:
            pass
        finally:
            with stream_lock:
                queues = app.state.active_event_queues.get(run_id)
                if queues and subscriber in queues:
                    queues.remove(subscriber)
                    if not queues:
                        app.state.active_event_queues.pop(run_id, None)
                        with app.state.event_locks_guard:
                            if (
                                run_id not in app.state.event_history
                                and run_id not in app.state.active_tasks
                            ):
                                app.state.event_locks.pop(run_id, None)

    return app
