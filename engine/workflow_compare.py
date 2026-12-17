"""Workflow Comparison orchestrator, corpus snapshot verifier, and counterfactual swap engine.

LangChain and LangGraph must NEVER be imported here (D8).
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import statistics
import time
import uuid
from collections import OrderedDict
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, Field

from engine.comparison_recovery import (
    derive_case_status,
    derive_parent_comparison_status,
    reconcile_child_run_outcome,
)
from engine.comparison_scoring import (
    evaluate_case_with_judge,
    extract_answer_and_chunks,
    score_deterministic_side,
    synthesize_comparison_verdict,
)
from engine.comparison_telemetry import (
    is_verified_local_endpoint,
    summarize_run_telemetry,
)
from engine.contracts import extract_chunk_score
from engine.executor import Executor
from engine.graph import GraphDefinition
from engine.graph_transform import (
    SwapOperation,
    apply_and_validate_swap,
    compute_graph_hash,
)
from engine.paths import resolve_lancedb_uri
from engine.providers import (
    resolve_effective_provider_endpoint,
    resolve_provider_connection_details,
)
from engine.registry import NodeRegistry
from engine.security import assert_lancedb_uri_allowed, redact_secrets
from engine.store import RunStore
from engine.templates import ALL_TEMPLATES
from engine.validation import validate_graph
from engine.wrapper import BoundedNodeCache
from nodes._litellm_helpers import execute_litellm_completion
from nodes.vector_store import LanceDBStore

MAX_CASES = 25
MAX_REPETITIONS = 5
MAX_QUERY_CHARS = 16_000
MAX_PREVIEW_STR = 1_500
MAX_PREVIEW_CHUNKS = 12

CacheMode = Literal["cold", "warm_isolated", "shared"]
ExecutionOrder = Literal["alternating", "ab", "ba"]
SnapshotPolicy = Literal["warn_and_qualify", "strict_require_consistent"]

_UNCACHEABLE_COMPARE_TYPES = frozenset({"folder_loader", "file_loader", "lancedb_store"})


class ComparisonProtocol(BaseModel):
    """Explicit fairness and reproducibility protocol persisted per comparison."""

    cache_mode: CacheMode = "cold"
    execution_order: ExecutionOrder = "alternating"
    repetitions: int = Field(default=1, ge=1, le=5)
    warmup_trials: int = Field(default=0, ge=0, le=1)
    concurrency: Literal["sequential"] = "sequential"
    snapshot_policy: SnapshotPolicy = "warn_and_qualify"


class ComparisonTestCaseInput(BaseModel):
    """Single user test query and optional ground-truth expected answer."""

    query: str = Field(min_length=1, max_length=MAX_QUERY_CHARS)
    expected_answer: str | None = Field(default=None, max_length=MAX_QUERY_CHARS)


class JudgeConfigSpec(BaseModel):
    """Optional external/local semantic LLM judge configuration."""

    enabled: bool = False
    provider_profile: str = "auto"
    model: str = ""
    api_base: str | None = None
    temperature: float = Field(default=0.0, ge=0.0, le=1.0)
    grant_id: str | None = None


class JudgeAuthorizationError(PermissionError):
    """Raised when external Judge evaluation lacks an authorized Main-issued grant."""

    def __init__(self, detail: str, *, info: dict[str, Any] | None = None) -> None:
        super().__init__(detail)
        self.info = info or {}


def _stable_hash(obj: Any) -> str:
    raw = json.dumps(obj, sort_keys=True, separators=(",", ":"), default=str)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def resolve_workflow_reference(ref: str, store: RunStore) -> dict[str, Any]:
    """Resolve a template or saved workflow reference into an immutable graph snapshot."""
    clean = (ref or "").strip()
    if not clean:
        raise ValueError("Workflow reference must not be empty")

    if clean.startswith("template:"):
        tid = clean.removeprefix("template:").strip()
        tpl = ALL_TEMPLATES.get(tid)
        if not tpl:
            raise KeyError(f"Template workflow '{tid}' not found")
        graph: GraphDefinition = tpl["graph"].model_copy(deep=True)
        ghash = compute_graph_hash(graph)
        return {
            "ref": f"template:{tid}",
            "source_kind": "template",
            "id": tid,
            "name": str(tpl.get("name") or graph.name or tid),
            "graph": graph,
            "graph_hash": ghash,
            "version": f"tpl:{ghash[:16]}",
            "workflow_id": None,
        }

    saved_id = clean.removeprefix("saved:").strip() if clean.startswith("saved:") else clean
    rec = store.get_workflow(saved_id)
    if rec is not None:
        graph = GraphDefinition.model_validate(rec["graph"])
        ghash = compute_graph_hash(graph)
        return {
            "ref": f"saved:{saved_id}",
            "source_kind": "saved",
            "id": saved_id,
            "name": str(rec.get("name") or graph.name or saved_id),
            "graph": graph,
            "graph_hash": ghash,
            "version": str(rec.get("updated_at") or ghash[:16]),
            "workflow_id": saved_id,
        }

    if not clean.startswith("saved:") and clean in ALL_TEMPLATES:
        tpl = ALL_TEMPLATES[clean]
        graph = tpl["graph"].model_copy(deep=True)
        ghash = compute_graph_hash(graph)
        return {
            "ref": f"template:{clean}",
            "source_kind": "template",
            "id": clean,
            "name": str(tpl.get("name") or graph.name or clean),
            "graph": graph,
            "graph_hash": ghash,
            "version": f"tpl:{ghash[:16]}",
            "workflow_id": None,
        }

    raise KeyError(f"Workflow '{clean}' not found")


def _extract_graph_sources(
    graph: GraphDefinition,
    store: RunStore,
    default_lancedb_uri: str,
    side_label: str,
) -> dict[str, Any]:
    """Capture actual corpus snapshot identifiers (LanceDB version + file stats)."""
    collections: dict[str, dict[str, Any]] = {}
    embedders: list[dict[str, Any]] = []
    file_sources: dict[str, dict[str, Any]] = {}
    unpinned_nodes: list[dict[str, str]] = []

    for node in graph.nodes:
        cfg = node.config or {}
        if bool(cfg.get("__bypass__", False)):
            continue
        ntype = node.type

        if ntype == "litellm_embedder":
            embedders.append(
                {
                    "node_id": node.id,
                    "model": str(cfg.get("model") or ""),
                    "dimension": cfg.get("dimension"),
                }
            )
        elif ntype in ("vector_retriever", "lancedb_store"):
            table_name = str(
                cfg.get("table_name")
                or ("default_table" if ntype == "lancedb_store" else "chunks")
            )
            raw_uri = cfg.get("uri")
            resolved_uri = resolve_lancedb_uri(raw_uri, default_lancedb_uri=default_lancedb_uri)
            rec = store.get_index_record(table_name)
            snap_entry: dict[str, Any] = {
                "table_name": table_name,
                "uri": str(resolved_uri),
                "index_record": (
                    {
                        "embedder_model": rec.get("embedder_model"),
                        "dimension": rec.get("dimension"),
                        "chunker_hash": rec.get("chunker_hash"),
                        "chunk_count": rec.get("chunk_count"),
                        "document_count": rec.get("document_count"),
                        "status": rec.get("status"),
                    }
                    if rec
                    else None
                ),
                "verifiable": False,
                "table_version": None,
                "row_count": None,
                "reason": None,
            }
            try:
                canon_uri = str(
                    assert_lancedb_uri_allowed(
                        resolved_uri,
                        store=store,
                        default_lancedb_uri=default_lancedb_uri,
                    )
                )
                lstore = LanceDBStore(uri=canon_uri, table_name=table_name)
                tbl = lstore._open_existing_table_sync(use_cache=False)
                if tbl is not None:
                    snap_entry["verifiable"] = True
                    snap_entry["table_version"] = int(tbl.version)
                    snap_entry["row_count"] = int(tbl.count_rows())
                else:
                    snap_entry["reason"] = f"LanceDB table '{table_name}' does not exist"
            except Exception as exc:
                snap_entry["reason"] = f"Cannot pin LanceDB table '{table_name}': {exc}"
            collections[f"{resolved_uri}::{table_name}"] = snap_entry

        elif ntype in ("folder_loader", "file_loader"):
            raw_path = str(cfg.get("folder_path") or cfg.get("file_path") or "").strip()
            digest_obj: dict[str, Any] = {
                "path": raw_path,
                "verifiable": False,
                "digest": None,
                "reason": None,
            }
            if raw_path:
                try:
                    p = Path(raw_path).expanduser().resolve()
                    entries: list[tuple[str, int, int]] = []
                    if p.is_file():
                        st = p.stat()
                        entries.append((p.name, int(st.st_size), int(st.st_mtime_ns)))
                    elif p.is_dir():
                        for child in sorted(p.rglob("*")):
                            if child.is_file():
                                st = child.stat()
                                entries.append(
                                    (
                                        str(child.relative_to(p)),
                                        int(st.st_size),
                                        int(st.st_mtime_ns),
                                    )
                                )
                            if len(entries) >= 5000:
                                break
                    if entries:
                        digest_obj["verifiable"] = True
                        digest_obj["digest"] = _stable_hash(entries)
                        digest_obj["file_count"] = len(entries)
                    else:
                        digest_obj["reason"] = "Loader path has no readable files"
                except Exception as exc:
                    digest_obj["reason"] = str(exc)
            else:
                digest_obj["reason"] = "Empty loader path"
            file_sources[f"{ntype}:{raw_path}"] = digest_obj

        elif ntype in ("http_node", "code_node") or store.get_wrapped_worker(ntype) is not None:
            unpinned_nodes.append(
                {
                    "node_id": node.id,
                    "node_type": ntype,
                    "side": side_label,
                    "reason": (
                        f"Unpinned external/dynamic node '{ntype}' cannot guarantee "
                        "immutable corpus state"
                    ),
                }
            )

    return {
        "side": side_label,
        "collections": collections,
        "embedders": embedders,
        "file_sources": file_sources,
        "unpinned_nodes": unpinned_nodes,
    }


def evaluate_index_and_corpus_consistency(
    graph_a: GraphDefinition,
    graph_b: GraphDefinition,
    store: RunStore,
    default_lancedb_uri: str,
) -> dict[str, Any]:
    """Evaluate `index_compatibility` and `corpus_snapshot_consistency` independently."""
    snap_a = _extract_graph_sources(graph_a, store, default_lancedb_uri, "a")
    snap_b = _extract_graph_sources(graph_b, store, default_lancedb_uri, "b")

    # 1. Index Configuration Compatibility
    idx_warnings: list[str] = []
    idx_mismatches: list[str] = []

    cols_a = set(snap_a["collections"].keys())
    cols_b = set(snap_b["collections"].keys())
    if cols_a and cols_b and cols_a != cols_b:
        idx_warnings.append("Workflow A and B target different vector collections.")

    for side_label, snap in (("Workflow A", snap_a), ("Workflow B", snap_b)):
        for col_entry in snap["collections"].values():
            rec = col_entry.get("index_record")
            if rec is None:
                continue
            for emb in snap["embedders"]:
                if (
                    emb["model"]
                    and rec["embedder_model"]
                    and emb["model"] != rec["embedder_model"]
                ):
                    idx_mismatches.append(
                        f"{side_label} embedder '{emb['model']}' mismatches index "
                        f"'{col_entry['table_name']}' model '{rec['embedder_model']}'"
                    )
                if (
                    emb["dimension"]
                    and rec["dimension"]
                    and int(emb["dimension"]) != int(rec["dimension"])
                ):
                    idx_mismatches.append(
                        f"{side_label} embedder dim {emb['dimension']} mismatches index "
                        f"'{col_entry['table_name']}' dim {rec['dimension']}"
                    )

    if idx_mismatches:
        index_compatibility = "mismatch"
    elif idx_warnings:
        index_compatibility = "warning"
    else:
        index_compatibility = "compatible"

    # 2. Corpus Snapshot Consistency (never rely solely on config matching!)
    reasons: list[str] = []
    unpinned = snap_a["unpinned_nodes"] + snap_b["unpinned_nodes"]
    for u in unpinned:
        reasons.append(u["reason"])

    all_cols = {**snap_a["collections"], **snap_b["collections"]}
    all_files = {**snap_a["file_sources"], **snap_b["file_sources"]}

    for c in all_cols.values():
        if not c["verifiable"]:
            reasons.append(c["reason"] or f"Unverified collection '{c['table_name']}'")
    for f in all_files.values():
        if not f["verifiable"]:
            reasons.append(f["reason"] or f"Unverified loader '{f['path']}'")

    if cols_a and cols_b and cols_a != cols_b:
        state = "distinct_corpora"
        consistent = False
        reasons.append("Workflows reference distinct vector collections.")
    elif (
        unpinned
        or any(not c["verifiable"] for c in all_cols.values())
        or any(not f["verifiable"] for f in all_files.values())
    ):
        state = "unverified"
        consistent = False
    elif not all_cols and not all_files:
        # Pure LLM/stub pipeline with no corpus/external source
        state = "verified_consistent"
        consistent = True
    else:
        state = "verified_consistent"
        consistent = True

    manifest = {
        "a": snap_a,
        "b": snap_b,
        "index_compatibility": index_compatibility,
        "index_warnings": idx_warnings,
        "index_mismatches": idx_mismatches,
        "corpus_snapshot_state": state,
        "corpus_snapshot_consistent": consistent,
        "snapshot_reasons": reasons,
    }
    return {
        "index_compatibility": index_compatibility,
        "index_issues": idx_mismatches or idx_warnings,
        "corpus_snapshot_consistent": consistent,
        "corpus_snapshot_state": state,
        "snapshot_reasons": reasons,
        "snapshots": manifest,
        "snapshot_manifest_hash": _stable_hash(manifest),
    }


def detect_snapshot_drift(
    baseline_snapshots: dict[str, Any],
    graph_a: GraphDefinition,
    graph_b: GraphDefinition,
    store: RunStore,
    default_lancedb_uri: str,
) -> tuple[bool, str | None]:
    """Compare live LanceDB versions/rows & file digests against pre-run baseline."""
    current = evaluate_index_and_corpus_consistency(graph_a, graph_b, store, default_lancedb_uri)[
        "snapshots"
    ]

    for side_key in ("a", "b"):
        base_cols = (baseline_snapshots.get(side_key) or {}).get("collections") or {}
        cur_cols = (current.get(side_key) or {}).get("collections") or {}
        for k, b_info in base_cols.items():
            c_info = cur_cols.get(k) or {}
            if b_info.get("table_version") != c_info.get("table_version") or b_info.get(
                "row_count"
            ) != c_info.get("row_count"):
                return (
                    True,
                    f"Corpus drifted during execution on '{b_info.get('table_name')}': "
                    f"version {b_info.get('table_version')}->{c_info.get('table_version')}, "
                    f"rows {b_info.get('row_count')}->{c_info.get('row_count')}",
                )
        base_files = (baseline_snapshots.get(side_key) or {}).get("file_sources") or {}
        cur_files = (current.get(side_key) or {}).get("file_sources") or {}
        for k, b_f in base_files.items():
            c_f = cur_files.get(k) or {}
            if b_f.get("digest") != c_f.get("digest"):
                return True, f"Source files changed during execution at '{b_f.get('path')}'"
    return False, None


def inspect_judge_requirement(
    judge_config: JudgeConfigSpec | None,
    store: RunStore,
) -> dict[str, Any]:
    """Inspect whether an enabled Judge transfers data to a non-local external endpoint."""
    if not judge_config or not judge_config.enabled:
        return {"enabled": False, "requires_external_consent": False}
    if not (judge_config.model or "").strip():
        raise ValueError("Judge requires selecting a model when enabled")

    ep = resolve_effective_provider_endpoint(
        provider_profile=judge_config.provider_profile,
        model=judge_config.model,
        explicit_api_base=judge_config.api_base,
        store=store,
        enforce_explicit_origin_allowlist=True,
    )
    provider = ep.get("provider")
    api_base = ep.get("api_base")
    origin = ep.get("origin")
    local_ok = is_verified_local_endpoint(provider, api_base, origin)
    origin_str = f"{origin[0]}://{origin[1]}:{origin[2]}" if origin else api_base
    return {
        "enabled": True,
        "requires_external_consent": not local_ok,
        "provider": provider,
        "resolved_model": ep.get("resolved_model"),
        "api_base": api_base,
        "resolved_origin": origin_str,
        "data_categories": ["queries", "retrieved_context", "workflow_outputs"],
    }


def validate_judge_grant(
    judge_config: JudgeConfigSpec | None,
    *,
    store: RunStore,
    judge_grants: OrderedDict[str, dict[str, Any]],
    workflow_a_ref: str | None = None,
    workflow_b_ref: str | None = None,
) -> dict[str, Any]:
    """Enforce backend-scoped grant when sending queries/context/outputs to external Judge."""
    info = inspect_judge_requirement(judge_config, store)
    if not info.get("enabled") or not info.get("requires_external_consent"):
        return info

    grant_id = (judge_config.grant_id or "").strip() if judge_config else ""
    grant = judge_grants.get(grant_id) if grant_id else None
    now_mono = time.monotonic()
    if not grant or grant.get("expires_at_mono", 0.0) <= now_mono:
        raise JudgeAuthorizationError(
            "External Judge evaluation requires Main-authorized data transfer grant.",
            info=info,
        )
    if grant.get("provider") != info.get("provider"):
        raise JudgeAuthorizationError("Judge grant provider mismatch.", info=info)
    if grant.get("model") and grant.get("model") != info.get("resolved_model"):
        raise JudgeAuthorizationError("Judge grant model mismatch.", info=info)
    if grant.get("resolved_origin") and grant.get("resolved_origin") != info.get(
        "resolved_origin"
    ):
        raise JudgeAuthorizationError("Judge grant endpoint origin mismatch.", info=info)
    if (
        grant.get("workflow_a_ref")
        and workflow_a_ref
        and grant["workflow_a_ref"] != workflow_a_ref
    ) or (
        grant.get("workflow_b_ref")
        and workflow_b_ref
        and grant["workflow_b_ref"] != workflow_b_ref
    ):
        raise JudgeAuthorizationError("Judge grant workflow scope mismatch.", info=info)
    return info


def _bound_preview_value(
    val: Any,
    *,
    runtime_secrets: dict[str, str],
) -> Any:
    if val is None or isinstance(val, (bool, int, float)):
        return val
    if isinstance(val, str):
        cleaned = redact_secrets(val, list(runtime_secrets.values()))
        if len(cleaned) > MAX_PREVIEW_STR:
            return cleaned[:MAX_PREVIEW_STR] + f"... [+{len(cleaned) - MAX_PREVIEW_STR} chars]"
        return cleaned
    if isinstance(val, list):
        bounded: list[Any] = []
        for idx, item in enumerate(val[:MAX_PREVIEW_CHUNKS]):
            if isinstance(item, dict) and isinstance(item.get("text"), str):
                bounded.append(
                    {
                        "chunk_id": item.get("chunk_id") or item.get("id") or f"chunk_{idx}",
                        "asset_id": item.get("asset_id"),
                        "score": extract_chunk_score(item),
                        "text_preview": _bound_preview_value(
                            item["text"], runtime_secrets=runtime_secrets
                        ),
                    }
                )
            else:
                bounded.append(_bound_preview_value(item, runtime_secrets=runtime_secrets))
        return bounded
    if isinstance(val, dict):
        return {
            str(k): _bound_preview_value(v, runtime_secrets=runtime_secrets)
            for k, v in list(val.items())[:25]
        }
    return _bound_preview_value(str(val), runtime_secrets=runtime_secrets)


def build_bounded_trace_previews(
    node_traces: list[dict[str, Any]],
    *,
    runtime_secrets: dict[str, str],
) -> list[dict[str, Any]]:
    """Build size-bounded, secret-redacted per-component intermediate trace summaries."""
    previews: list[dict[str, Any]] = []
    for nr in node_traces:
        ins = nr.get("inputs")
        if isinstance(ins, str):
            try:
                ins = json.loads(ins)
            except Exception:
                ins = {"raw": ins}
        outs = nr.get("outputs")
        if isinstance(outs, str):
            try:
                outs = json.loads(outs)
            except Exception:
                outs = {"raw": outs}
        previews.append(
            {
                "node_id": nr.get("node_id"),
                "iteration": nr.get("iteration", 1),
                "duration_ms": nr.get("duration_ms"),
                "original_duration_ms": nr.get("original_duration_ms"),
                "cache_hit": bool(nr.get("cache_hit", False)),
                "error": (
                    redact_secrets(str(nr["error"]), list(runtime_secrets.values()))
                    if nr.get("error")
                    else None
                ),
                "prompt_tokens": nr.get("prompt_tokens"),
                "completion_tokens": nr.get("completion_tokens"),
                "total_tokens": nr.get("total_tokens"),
                "tokens_partial": bool(nr.get("tokens_partial", False)),
                "cost_usd": nr.get("cost_usd"),
                "cost_source": nr.get("cost_source"),
                "request_count": nr.get("request_count", 0),
                "cached_original_cost_usd": nr.get("cached_original_cost_usd"),
                "cached_original_cost_source": nr.get("cached_original_cost_source"),
                "inputs_preview": _bound_preview_value(ins, runtime_secrets=runtime_secrets),
                "outputs_preview": _bound_preview_value(outs, runtime_secrets=runtime_secrets),
            }
        )
    return previews


async def _execute_single_graph_trial(
    *,
    graph: GraphDefinition,
    query: str,
    run_id: str,
    workflow_id: str | None,
    cache: BoundedNodeCache | None,
    cache_timings: dict[str, float] | None,
    bypass_all_cache: bool,
    store: RunStore,
    registry: NodeRegistry,
    runtime_secrets: dict[str, str],
    default_lancedb_uri: str,
    active_tasks: dict[str, asyncio.Task[Any]],
) -> dict[str, Any]:
    """Execute one graph run deterministically, capturing in-memory traces + wall telemetry."""
    trace_collector: list[dict[str, Any]] = []
    bypass_nodes = {n.id for n in graph.nodes} if bypass_all_cache else set()
    executor = Executor(
        graph=graph,
        registry=registry,
        store=store,
        cache=cache,
        cache_timings=cache_timings,
        runtime_secrets=runtime_secrets,
        bypass_cache_nodes=bypass_nodes,
        uncacheable_node_types=set(_UNCACHEABLE_COMPARE_TYPES),
        workflow_id=workflow_id,
        default_lancedb_uri=default_lancedb_uri,
        trace_collector=trace_collector,
    )

    t0 = time.perf_counter()
    error_msg: str | None = None
    run_result: dict[str, Any] | None = None

    task = asyncio.create_task(executor.acompile_and_run({"query": query}, run_id=run_id))
    active_tasks[run_id] = task
    try:
        run_result = await task
    except asyncio.CancelledError:
        if not task.done():
            task.cancel()
        error_msg = "Cancelled"
        raise
    except Exception as exc:
        error_msg = redact_secrets(str(exc), list(runtime_secrets.values()))
    finally:
        active_tasks.pop(run_id, None)

    elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)
    run_row = store.get_run(run_id)
    outcome = reconcile_child_run_outcome(run_row)
    if error_msg and outcome == "finished":
        outcome = "failed"

    # Prefer in-memory traces captured via _TraceTeeStore so redacted/off DB policies still
    # support scoring & comparison previews without modifying SQLite storage policy.
    effective_traces = trace_collector if trace_collector else store.get_node_runs(run_id)
    telemetry = summarize_run_telemetry(
        effective_traces,
        run_row,
        graph.model_dump(mode="json"),
    )
    answer, chunks = extract_answer_and_chunks(effective_traces, run_result)
    bounded_traces = build_bounded_trace_previews(
        effective_traces, runtime_secrets=runtime_secrets
    )

    return {
        "run_id": run_id,
        "outcome": outcome,
        "elapsed_ms": elapsed_ms,
        "wall_ms": telemetry["wall_ms"] if telemetry.get("wall_ms") is not None else elapsed_ms,
        "answer": answer,
        "chunks": chunks,
        "telemetry": telemetry,
        "traces_preview": bounded_traces,
        "raw_traces": effective_traces,
        "error": error_msg,
    }


def _aggregate_side_operational(trials: list[dict[str, Any]]) -> dict[str, Any]:
    if not trials:
        return {
            "succeeded": False,
            "partial_success": False,
            "median_wall_ms": None,
            "cache_hits": 0,
            "actual_cost_usd": None,
            "cost_completeness": "unavailable",
            "cached_original_cost_usd": 0.0,
            "estimated_uncached_cost_usd": None,
            "failing_nodes": [],
        }

    wins = [t for t in trials if t["outcome"] == "finished"]
    walls = [float(t["wall_ms"]) for t in trials if t.get("wall_ms") is not None]
    hits = sum(int((t.get("telemetry") or {}).get("cache_hits") or 0) for t in trials)
    costs: list[float] = []
    hist_costs: list[float] = []
    est_uncached_costs: list[float] = []
    missing_cost = False
    missing_hist_cost = False
    missing_est_uncached = False
    failing_nodes: list[str] = []
    for t in trials:
        tel = t.get("telemetry") or {}
        comp = tel.get("cost_completeness")
        if comp in ("complete", "no_provider_calls") and tel.get("actual_cost_usd") is not None:
            costs.append(float(tel["actual_cost_usd"]))
        elif comp in ("partial", "unavailable"):
            if tel.get("actual_cost_usd") is not None:
                costs.append(float(tel["actual_cost_usd"]))
            missing_cost = True
        if int(tel.get("cache_hits") or 0) > 0:
            if tel.get("cached_original_cost_usd") is not None:
                hist_costs.append(float(tel["cached_original_cost_usd"]))
            else:
                missing_hist_cost = True
        if tel.get("estimated_uncached_cost_usd") is not None:
            est_uncached_costs.append(float(tel["estimated_uncached_cost_usd"]))
        elif comp in ("partial", "unavailable") or int(tel.get("cache_hits") or 0) > 0:
            missing_est_uncached = True
        for nr in t.get("traces_preview") or []:
            if nr.get("error") and nr.get("node_id") and nr["node_id"] not in failing_nodes:
                failing_nodes.append(str(nr["node_id"]))

    return {
        "succeeded": len(wins) == len(trials) and len(trials) > 0,
        "partial_success": 0 < len(wins) < len(trials),
        "median_wall_ms": round(statistics.median(walls), 2) if walls else None,
        "cache_hits": hits,
        "actual_cost_usd": round(sum(costs), 10)
        if not missing_cost and costs
        else (0.0 if not missing_cost else None),
        "cost_completeness": "partial"
        if (missing_cost and costs)
        else ("unavailable" if missing_cost else "complete"),
        "cached_original_cost_usd": (
            round(sum(hist_costs), 10)
            if hits > 0 and not missing_hist_cost and hist_costs
            else (0.0 if hits == 0 else None)
        ),
        "estimated_uncached_cost_usd": (
            round(sum(est_uncached_costs), 10)
            if not missing_est_uncached and est_uncached_costs
            else None
        ),
        "failing_nodes": failing_nodes,
    }


def aggregate_side_deterministic(
    *,
    query: str,
    expected_answer: str | None,
    trials: list[dict[str, Any]],
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Score each measured trial and compute median deterministic indicators + best rep."""
    if not trials:
        rep = {"outcome": "failed", "answer": "", "chunks": []}
        return score_deterministic_side(
            query=query,
            expected_answer=expected_answer,
            answer="",
            chunks=[],
            run_status="failed",
        ), rep

    # Prefer last finished trial (or last trial overall retaining upstream chunks) for Judge
    finished_trials = [t for t in trials if t.get("outcome") == "finished"]
    rep = finished_trials[-1] if finished_trials else trials[-1]

    per_trial = [
        score_deterministic_side(
            query=query,
            expected_answer=expected_answer,
            answer=str(t.get("answer") or ""),
            chunks=list(t.get("chunks") or []),
            run_status=str(t.get("outcome") or "failed"),
        )
        for t in trials
    ]
    if len(per_trial) == 1:
        return per_trial[0], rep

    base = dict(per_trial[-1])
    for metric in (
        "query_term_overlap",
        "answer_context_lexical_overlap",
        "reference_match",
        "evidence_coverage_estimate",
        "deterministic_indicator_composite",
    ):
        vals = [float(d[metric]) for d in per_trial if d.get(metric) is not None]
        base[metric] = round(statistics.median(vals), 2) if vals else None
    return base, rep


async def run_comparison_job(
    *,
    comparison_id: str,
    store: RunStore,
    registry: NodeRegistry,
    global_cache: BoundedNodeCache,
    global_cache_timings: dict[str, float],
    runtime_secrets: dict[str, str],
    default_lancedb_uri: str,
    active_tasks: dict[str, asyncio.Task[Any]],
    cancelled_comparisons: set[str],
    check_trust_fn: Any,
) -> None:
    """Execute a persisted immutable workflow comparison across all cases and trials."""
    cmp_row = store.get_comparison(comparison_id)
    if cmp_row is None:
        return

    protocol = ComparisonProtocol.model_validate(cmp_row["protocol"])
    graph_a = GraphDefinition.model_validate(cmp_row["graph_a"])
    graph_b = GraphDefinition.model_validate(cmp_row["graph_b"])
    judge_raw = cmp_row.get("judge_config")
    judge_cfg = JudgeConfigSpec.model_validate(judge_raw) if judge_raw else None
    baseline_snapshots = cmp_row.get("index_snapshots") or {}
    cases = store.get_comparison_cases(comparison_id)

    # Set up exact CacheMode namespaces
    if protocol.cache_mode == "cold":
        cache_a: BoundedNodeCache | None = None
        timings_a: dict[str, float] | None = None
        cache_b: BoundedNodeCache | None = None
        timings_b: dict[str, float] | None = None
        bypass_all = True
    elif protocol.cache_mode == "warm_isolated":
        cache_a = BoundedNodeCache()
        timings_a = {}
        cache_b = BoundedNodeCache()
        timings_b = {}
        bypass_all = False
    else:
        cache_a = global_cache
        timings_a = global_cache_timings
        cache_b = global_cache
        timings_b = global_cache_timings
        bypass_all = False

    store.update_comparison_parent_status(comparison_id, status="running")
    cmp_short = comparison_id.replace("cmp_", "")[:12]

    corpus_consistent = bool(cmp_row.get("corpus_snapshot_consistent"))
    corpus_state = str(cmp_row.get("corpus_snapshot_state") or "unverified")
    case_summaries: list[dict[str, Any]] = []
    drift_abort_error: str | None = None

    try:
        for case_row in cases:
            if comparison_id in cancelled_comparisons:
                store.update_comparison_case_status(case_row["id"], status="cancelled")
                continue

            c_idx = int(case_row["case_index"])
            query = str(case_row["query"])
            expected = case_row.get("expected_answer")
            store.update_comparison_case_status(case_row["id"], status="running")

            # Optional Warm-Isolated warmup pass (excluded from measured stats)
            if protocol.cache_mode == "warm_isolated" and protocol.warmup_trials > 0:
                for side, wgraph, wcache, wtimings in (
                    ("a", graph_a, cache_a, timings_a),
                    ("b", graph_b, cache_b, timings_b),
                ):
                    w_tid = f"tr_{cmp_short}_c{c_idx}_w_{side}"
                    w_rid = f"cmp_{cmp_short}_c{c_idx}_w_{side}_a1"
                    store.try_launch_comparison_trial(
                        trial_id=w_tid,
                        comparison_id=comparison_id,
                        case_id=case_row["id"],
                        case_index=c_idx,
                        trial_index=0,
                        side=side,
                        execution_order="warmup",
                        run_id=w_rid,
                        cache_mode=protocol.cache_mode,
                        warmup_excluded=True,
                    )
                    w_res = await _execute_single_graph_trial(
                        graph=wgraph,
                        query=query,
                        run_id=w_rid,
                        workflow_id=None,
                        cache=wcache,
                        cache_timings=wtimings,
                        bypass_all_cache=False,
                        store=store,
                        registry=registry,
                        runtime_secrets=runtime_secrets,
                        default_lancedb_uri=default_lancedb_uri,
                        active_tasks=active_tasks,
                    )
                    store.update_comparison_trial(
                        w_tid,
                        status=w_res["outcome"],
                        elapsed_ms=w_res["elapsed_ms"],
                        cache_hits=w_res["telemetry"].get("cache_hits", 0),
                        traces=w_res["traces_preview"],
                        result={
                            "answer": w_res["answer"],
                            "telemetry": w_res["telemetry"],
                        },
                        error=w_res["error"],
                    )

            trials_a: list[dict[str, Any]] = []
            trials_b: list[dict[str, Any]] = []
            trial_outcomes: list[str] = []

            for t_idx in range(1, protocol.repetitions + 1):
                if comparison_id in cancelled_comparisons:
                    break

                if protocol.execution_order == "ab":
                    pair_order = ("a", "b")
                elif protocol.execution_order == "ba":
                    pair_order = ("b", "a")
                else:
                    pair_order = ("a", "b") if ((c_idx + t_idx) % 2 == 1) else ("b", "a")

                order_tag = f"{pair_order[0]}{pair_order[1]}"
                for side in pair_order:
                    if comparison_id in cancelled_comparisons:
                        break

                    # Check mid-run corpus drift before launching next side!
                    drifted, drift_msg = detect_snapshot_drift(
                        baseline_snapshots, graph_a, graph_b, store, default_lancedb_uri
                    )
                    if drifted:
                        corpus_consistent = False
                        corpus_state = "drifted"
                        store.update_comparison_parent_status(
                            comparison_id,
                            status="running",
                            corpus_snapshot_consistent=False,
                            corpus_snapshot_state="drifted",
                        )
                        if protocol.snapshot_policy == "strict_require_consistent":
                            drift_abort_error = drift_msg or "Corpus drifted mid-comparison"
                            break

                    tid = f"tr_{cmp_short}_c{c_idx}_t{t_idx}_{side}"
                    rid = f"cmp_{cmp_short}_c{c_idx}_t{t_idx}_{side}_a1"
                    store.try_launch_comparison_trial(
                        trial_id=tid,
                        comparison_id=comparison_id,
                        case_id=case_row["id"],
                        case_index=c_idx,
                        trial_index=t_idx,
                        side=side,
                        execution_order=order_tag,
                        run_id=rid,
                        cache_mode=protocol.cache_mode,
                        warmup_excluded=False,
                    )
                    t_graph = graph_a if side == "a" else graph_b
                    t_cache = cache_a if side == "a" else cache_b
                    t_timings = timings_a if side == "a" else timings_b
                    try:
                        res = await _execute_single_graph_trial(
                            graph=t_graph,
                            query=query,
                            run_id=rid,
                            workflow_id=None,
                            cache=t_cache,
                            cache_timings=t_timings,
                            bypass_all_cache=bypass_all,
                            store=store,
                            registry=registry,
                            runtime_secrets=runtime_secrets,
                            default_lancedb_uri=default_lancedb_uri,
                            active_tasks=active_tasks,
                        )
                    except asyncio.CancelledError:
                        store.update_comparison_trial(tid, status="cancelled", error="Cancelled")
                        trial_outcomes.append("cancelled")
                        raise
                    store.update_comparison_trial(
                        tid,
                        status=res["outcome"],
                        elapsed_ms=res["elapsed_ms"],
                        cache_hits=res["telemetry"].get("cache_hits", 0),
                        traces=res["traces_preview"],
                        result={
                            "answer": res["answer"],
                            "telemetry": res["telemetry"],
                        },
                        error=res["error"],
                    )
                    trial_outcomes.append(res["outcome"])
                    if side == "a":
                        trials_a.append(res)
                    else:
                        trials_b.append(res)

                if drift_abort_error:
                    break

                # Post-repetition drift verification
                drifted_post, drift_msg_post = detect_snapshot_drift(
                    baseline_snapshots, graph_a, graph_b, store, default_lancedb_uri
                )
                if drifted_post:
                    corpus_consistent = False
                    corpus_state = "drifted"
                    store.update_comparison_parent_status(
                        comparison_id,
                        status="running",
                        corpus_snapshot_consistent=False,
                        corpus_snapshot_state="drifted",
                    )
                    if protocol.snapshot_policy == "strict_require_consistent":
                        drift_abort_error = drift_msg_post or "Corpus drifted after trial"
                        break

            if drift_abort_error:
                store.update_comparison_case_results(
                    case_row["id"],
                    status="failed",
                    error=drift_abort_error,
                )
                break

            if comparison_id in cancelled_comparisons:
                c_status = derive_case_status(trial_outcomes) if trial_outcomes else "cancelled"
                store.update_comparison_case_status(case_row["id"], status=c_status)
                continue

            # Median indicators across measured repetitions + best representative outputs
            det_a, rep_a = aggregate_side_deterministic(
                query=query, expected_answer=expected, trials=trials_a
            )
            det_b, rep_b = aggregate_side_deterministic(
                query=query, expected_answer=expected, trials=trials_b
            )

            judge_result: dict[str, Any] | None = None
            if judge_cfg and judge_cfg.enabled:
                judge_result = await evaluate_case_with_judge(
                    query=query,
                    expected_answer=expected,
                    answer_a=rep_a["answer"],
                    answer_b=rep_b["answer"],
                    chunks_a=rep_a["chunks"],
                    chunks_b=rep_b["chunks"],
                    judge_config=judge_cfg.model_dump(mode="json"),
                    resolve_provider_fn=lambda **kw: resolve_provider_connection_details(
                        store=store,
                        runtime_secrets=runtime_secrets,
                        **kw,
                    ),
                    completion_fn=execute_litellm_completion,
                )

            op_a = _aggregate_side_operational(trials_a)
            op_b = _aggregate_side_operational(trials_b)
            c_status = derive_case_status(trial_outcomes)
            store.update_comparison_case_results(
                case_row["id"],
                status=c_status,
                deterministic_a=det_a,
                deterministic_b=det_b,
                judge=judge_result,
                operational_a=op_a,
                operational_b=op_b,
            )
            case_summaries.append(
                {
                    "case_id": case_row["id"],
                    "case_index": c_idx,
                    "status": c_status,
                    "deterministic_a": det_a,
                    "deterministic_b": det_b,
                    "judge": judge_result,
                    "operational_a": op_a,
                    "operational_b": op_b,
                }
            )

        all_cases_db = store.get_comparison_cases(comparison_id)
        final_parent_status = derive_parent_comparison_status(
            [str(c["status"]) for c in all_cases_db]
        )
        if drift_abort_error:
            final_parent_status = "failed"
        elif comparison_id in cancelled_comparisons and all(
            c["status"] in ("cancelled", "pending") for c in all_cases_db
        ):
            final_parent_status = "cancelled"

        verdict_summary = synthesize_comparison_verdict(
            case_results=case_summaries,
            corpus_snapshot_consistent=corpus_consistent,
            snapshot_policy=protocol.snapshot_policy,
            cache_mode=protocol.cache_mode,
            repetitions=protocol.repetitions,
        )
        store.update_comparison_parent_status(
            comparison_id,
            status=final_parent_status,
            summary=verdict_summary,
            error=drift_abort_error,
            mark_finished=True,
            corpus_snapshot_consistent=corpus_consistent,
            corpus_snapshot_state=corpus_state,
        )
    except asyncio.CancelledError:
        for tr in store.get_comparison_trials(comparison_id):
            if str(tr.get("status") or "").lower() in ("pending", "running"):
                store.update_comparison_trial(str(tr["id"]), status="cancelled", error="Cancelled")
        all_cases_db = store.get_comparison_cases(comparison_id)
        for c in all_cases_db:
            if c["status"] in ("pending", "running"):
                c_trials = store.get_case_trials(str(c["id"]))
                c_outcomes = [str(t["status"]) for t in c_trials] or ["cancelled"]
                c_derived = derive_case_status(c_outcomes)
                if c_derived == "interrupted":
                    c_derived = "cancelled"
                store.update_comparison_case_status(c["id"], status=c_derived)
        refreshed_cases = store.get_comparison_cases(comparison_id)
        p_status = derive_parent_comparison_status([str(c["status"]) for c in refreshed_cases])
        if p_status == "interrupted":
            p_status = "cancelled"
        store.update_comparison_parent_status(comparison_id, status=p_status, mark_finished=True)
        raise


async def run_counterfactual_swap(
    *,
    comparison_id: str,
    case_id: str,
    operation: SwapOperation,
    client_request_id: str | None,
    store: RunStore,
    registry: NodeRegistry,
    global_cache: BoundedNodeCache,
    global_cache_timings: dict[str, float],
    runtime_secrets: dict[str, str],
    default_lancedb_uri: str,
    active_tasks: dict[str, asyncio.Task[Any]],
    swap_tasks: dict[str, asyncio.Task[Any]],
    check_trust_fn: Any,
) -> dict[str, Any]:
    """Validate, execute, and attribute one component swap on a specific comparison case."""
    cmp_row = store.get_comparison(comparison_id)
    if cmp_row is None:
        raise KeyError("Comparison not found")

    cases = store.get_comparison_cases(comparison_id)
    case_row = next((c for c in cases if c["id"] == case_id), None)
    if case_row is None:
        raise KeyError(f"Case '{case_id}' not found on comparison")

    graph_a = GraphDefinition.model_validate(cmp_row["graph_a"])
    graph_b = GraphDefinition.model_validate(cmp_row["graph_b"])
    protocol = ComparisonProtocol.model_validate(cmp_row["protocol"])

    swapped_graph, diff_payload = apply_and_validate_swap(
        operation=operation,
        graph_a=graph_a,
        graph_b=graph_b,
        registry=registry,
        store=store,
    )
    validate_graph(swapped_graph, registry)

    trust_resp = check_trust_fn(swapped_graph, workflow_id=None)
    if trust_resp is not None:
        return {"_trust_response": trust_resp}

    base_hash = str(diff_payload["base_graph_hash"])
    swapped_hash = str(diff_payload["swapped_graph_hash"])
    req_fp = _stable_hash(
        {
            "case_id": case_id,
            "op": operation.model_dump(mode="json"),
            "base_hash": base_hash,
            "swapped_hash": swapped_hash,
        }
    )

    swap_id = f"swp_{uuid.uuid4().hex[:12]}"
    swapped_run_id = f"swp_{comparison_id.replace('cmp_', '')[:8]}_{swap_id[4:12]}"
    swap_row, is_dup = store.try_launch_comparison_swap(
        swap_id=swap_id,
        comparison_id=comparison_id,
        case_id=case_id,
        client_request_id=client_request_id,
        request_fingerprint=req_fp,
        base_side=operation.base_side,
        operation=operation.model_dump(mode="json"),
        transformation_diff=diff_payload,
        base_graph_hash=base_hash,
        swapped_graph_hash=swapped_hash,
        protocol=protocol.model_dump(mode="json"),
        swapped_run_id=swapped_run_id,
    )
    if is_dup:
        if swap_row.get("request_fingerprint") != req_fp:
            raise ValueError("client_request_id reused with different swap payload")
        return swap_row

    # Strictly isolate swap cache per protocol Section 2.9:
    # cold -> no cache, warm_isolated -> brand-new swap namespace (no A/B leak), shared -> shared.
    if protocol.cache_mode == "cold":
        swap_cache: BoundedNodeCache | None = None
        swap_timings: dict[str, float] | None = None
        bypass_all = True
    elif protocol.cache_mode == "warm_isolated":
        swap_cache = BoundedNodeCache()
        swap_timings = {}
        bypass_all = False
    else:
        swap_cache = global_cache
        swap_timings = global_cache_timings
        bypass_all = False

    async def _run() -> dict[str, Any]:
        res = await _execute_single_graph_trial(
            graph=swapped_graph,
            query=str(case_row["query"]),
            run_id=swapped_run_id,
            workflow_id=None,
            cache=swap_cache,
            cache_timings=swap_timings,
            bypass_all_cache=bypass_all,
            store=store,
            registry=registry,
            runtime_secrets=runtime_secrets,
            default_lancedb_uri=default_lancedb_uri,
            active_tasks=active_tasks,
        )
        sw_det = score_deterministic_side(
            query=str(case_row["query"]),
            expected_answer=case_row.get("expected_answer"),
            answer=res["answer"],
            chunks=res["chunks"],
            run_status=res["outcome"],
        )
        base_det = (
            case_row.get("deterministic_a")
            if operation.base_side == "a"
            else case_row.get("deterministic_b")
        ) or {}
        base_op = (
            case_row.get("operational_a")
            if operation.base_side == "a"
            else case_row.get("operational_b")
        ) or {}

        base_comp = float(base_det.get("deterministic_indicator_composite") or 0.0)
        sw_comp = float(sw_det.get("deterministic_indicator_composite") or 0.0)
        base_wall = base_op.get("median_wall_ms")
        sw_wall = res.get("wall_ms")

        base_cost = base_op.get("actual_cost_usd")
        sw_cost = (res.get("telemetry") or {}).get("actual_cost_usd")

        attribution = {
            "delta_indicator_composite": round(sw_comp - base_comp, 2),
            "delta_wall_ms": (
                round(float(sw_wall) - float(base_wall), 2)
                if sw_wall is not None and base_wall is not None
                else None
            ),
            "delta_actual_cost_usd": (
                round(float(sw_cost) - float(base_cost), 10)
                if sw_cost is not None and base_cost is not None
                else None
            ),
            "outcome": res["outcome"],
        }
        swapped_snap = {
            "answer": res["answer"],
            "deterministic": sw_det,
            "telemetry": res["telemetry"],
            "traces_preview": res["traces_preview"],
            "wall_ms": sw_wall,
        }
        baseline_snap = {
            "deterministic": base_det,
            "operational": base_op,
        }
        store.update_comparison_swap(
            swap_row["id"],
            status=res["outcome"],
            baseline_snapshot=baseline_snap,
            swapped_snapshot=swapped_snap,
            attribution=attribution,
            error=res["error"],
        )
        return store.get_comparison_swap(swap_row["id"]) or swap_row

    task = asyncio.create_task(_run())
    swap_tasks[swap_row["id"]] = task
    try:
        return await task
    except asyncio.CancelledError:
        store.update_comparison_swap(swap_row["id"], status="cancelled", error="Cancelled")
        raise
    finally:
        swap_tasks.pop(swap_row["id"], None)
