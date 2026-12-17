"""Pure Compare-Mode variant application, index warnings, and diff computation.

LangChain and LangGraph must NEVER be imported here (D8).
"""

from __future__ import annotations

import copy
import json
from typing import Any

from engine.contracts import CONTROL_BYPASSED_KEY, extract_chunk_score
from engine.graph import GraphDefinition
from engine.manifest import NodeManifest
from engine.registry import NodeRegistry
from engine.store import RunStore

BYPASS_CONFIG_KEY = "__bypass__"
_NON_BYPASSABLE_IDS = frozenset({"output", "router_node", "loop_node"})


class VariantValidationError(ValueError):
    """Raised when variant overrides target an invalid node or unsupported bypass."""


def compute_bypass_port_mapping(manifest: NodeManifest) -> dict[str, str]:
    """Map each output port to a unique required input port for pass-through bypass.

    Raises :class:`VariantValidationError` if *manifest* is terminal, a control-flow
    controller, or any output port lacks an unambiguous required input port of the same type.
    """
    caps = set(manifest.capabilities or [])
    if manifest.id in _NON_BYPASSABLE_IDS or "control-flow" in caps or not manifest.outputs:
        raise VariantValidationError(
            f"Node '{manifest.id}' is not a shape-preserving pass-through node and "
            "cannot be bypassed"
        )

    mapping: dict[str, str] = {}
    for out_port in manifest.outputs:
        matching_required = [p for p in manifest.inputs if p.type == out_port.type and p.required]
        if len(matching_required) != 1:
            raise VariantValidationError(
                f"Node type '{manifest.id}' cannot be bypassed: output port '{out_port.name}' "
                f"({out_port.type.value}) requires exactly one required matching-type input port "
                f"(found {len(matching_required)})"
            )
        mapping[out_port.name] = matching_required[0].name
    return mapping


def is_bypassable_manifest(manifest: NodeManifest) -> bool:
    """Return True if *manifest* supports shape-preserving ``__bypass__`` pass-through."""
    try:
        compute_bypass_port_mapping(manifest)
        return True
    except VariantValidationError:
        return False


def _deep_merge_dicts(base: dict[str, Any], patch: dict[str, Any]) -> dict[str, Any]:
    merged: dict[str, Any] = copy.deepcopy(base)
    for k, v in patch.items():
        if isinstance(v, dict) and isinstance(merged.get(k), dict):
            merged[k] = _deep_merge_dicts(merged[k], v)
        else:
            merged[k] = copy.deepcopy(v)
    return merged


def apply_variant_config(
    graph: GraphDefinition,
    overrides: dict[str, dict[str, Any]] | None,
    registry: NodeRegistry,
) -> GraphDefinition:
    """Clone *graph* and apply ``{node_id: config_patch}`` overrides cleanly.

    Validates that every overridden ``node_id`` exists in *graph*, and that any
    ``__bypass__: true`` override targets a shape-preserving pass-through node.
    """
    cloned = GraphDefinition.model_validate(copy.deepcopy(graph.model_dump(mode="json")))
    if not overrides:
        return cloned

    nodes_by_id = {n.id: n for n in cloned.nodes}
    for node_id, patch in overrides.items():
        if node_id not in nodes_by_id:
            raise VariantValidationError(f"Variant override targets unknown node '{node_id}'")
        if not isinstance(patch, dict):
            raise VariantValidationError(
                f"Variant override for node '{node_id}' must be a JSON object"
            )
        gnode = nodes_by_id[node_id]
        merged = _deep_merge_dicts(gnode.config, patch)
        if bool(merged.get(BYPASS_CONFIG_KEY, False)):
            if gnode.type not in registry:
                raise VariantValidationError(f"Unknown node type '{gnode.type}' for '{node_id}'")
            compute_bypass_port_mapping(registry.get_manifest(gnode.type))
        gnode.config = merged

    return cloned


def _extract_embedder_and_collections(
    graph: GraphDefinition,
) -> tuple[list[dict[str, Any]], set[str]]:
    embedders: list[dict[str, Any]] = []
    collections: set[str] = set()
    for node in graph.nodes:
        cfg = node.config or {}
        if node.type == "litellm_embedder":
            embedders.append(
                {
                    "node_id": node.id,
                    "model": str(cfg.get("model", "") or ""),
                    "dimension": cfg.get("dimension"),
                }
            )
        for key in ("collection_name", "table_name"):
            cname = cfg.get(key)
            if isinstance(cname, str) and cname.strip():
                collections.add(cname.strip())
    return embedders, collections


def check_compare_index_warnings(
    graph_a: GraphDefinition,
    graph_b: GraphDefinition,
    store: RunStore,
) -> list[str]:
    """Return upfront warnings when Variant A & B embedders or indexes mismatch."""
    warnings: list[str] = []
    emb_a, cols_a = _extract_embedder_and_collections(graph_a)
    emb_b, cols_b = _extract_embedder_and_collections(graph_b)

    if cols_a and cols_b and cols_a != cols_b:
        warnings.append(
            f"Variant A collections ({', '.join(sorted(cols_a))}) differ from Variant B "
            f"({', '.join(sorted(cols_b))})."
        )

    if emb_a and emb_b:
        b_by_id = {e["node_id"]: e for e in emb_b}
        seen_pairs: set[tuple[str, Any, str, Any]] = set()
        for ea in emb_a:
            eb = b_by_id.get(ea["node_id"]) or (emb_b[0] if len(emb_b) == 1 else None)
            if eb is None:
                continue
            ma, da = ea["model"], ea["dimension"]
            mb, db = eb["model"], eb["dimension"]
            if (ma and mb and ma != mb) or (da is not None and db is not None and da != db):
                pair = (ma, da, mb, db)
                if pair not in seen_pairs:
                    seen_pairs.add(pair)
                    warnings.append(
                        f"Embedder mismatch between Variant A ({ma} / {da}d) and Variant B "
                        f"({mb} / {db}d) against shared collections."
                    )

    all_cols = cols_a | cols_b
    for col in sorted(all_cols):
        idx = store.get_index_record(col)
        if not idx:
            continue
        idx_model = str(idx.get("embedder_model") or "")
        idx_dim = idx.get("dimension")
        for label, embs in (("Variant A", emb_a), ("Variant B", emb_b)):
            for emb in embs:
                m, d = emb["model"], emb["dimension"]
                if (m and idx_model and m != idx_model) or (
                    d is not None and idx_dim is not None and int(d) != int(idx_dim)
                ):
                    warnings.append(
                        f"{label} embedder ({m} / {d}d) mismatches stored index '{col}' "
                        f"({idx_model} / {idx_dim}d)."
                    )
    return warnings


def _parse_json_dict(raw: Any) -> dict[str, Any]:
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str) and raw:
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                return parsed
        except json.JSONDecodeError:
            pass
    return {}


def _extract_answer(
    node_runs: list[dict[str, Any]],
    *,
    parsed_outputs: list[dict[str, Any]] | None = None,
) -> str:
    best = ""
    for idx, nr in enumerate(node_runs):
        out = (
            parsed_outputs[idx]
            if parsed_outputs is not None
            else _parse_json_dict(nr.get("outputs"))
        )
        ans = out.get("answer")
        if isinstance(ans, str) and ans.strip():
            best = ans
    return best


def _extract_chunks(
    node_runs: list[dict[str, Any]],
    *,
    parsed_outputs: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    chosen: list[dict[str, Any]] = []
    for idx, nr in enumerate(node_runs):
        out = (
            parsed_outputs[idx]
            if parsed_outputs is not None
            else _parse_json_dict(nr.get("outputs"))
        )
        if out.get("__skipped__"):
            continue
        if "final_context" in out and isinstance(out["final_context"], list):
            chosen = [c for c in out["final_context"] if isinstance(c, dict)]
            continue
        if "context" in out and isinstance(out["context"], list):
            chosen = [c for c in out["context"] if isinstance(c, dict)]
            continue
        for branch_key in ("primary_context", "fallback_context"):
            bval = out.get(branch_key)
            if isinstance(bval, list) and bval:
                chosen = [c for c in bval if isinstance(c, dict)]
    return chosen


def _chunk_identity(chunk: dict[str, Any]) -> str:
    cid = chunk.get("chunk_id") or chunk.get("id")
    if isinstance(cid, str) and cid.strip():
        return cid.strip()
    text = " ".join(str(chunk.get("text", "")).split())
    return f"text:{text[:160]}"


def _chunk_preview(chunk: dict[str, Any]) -> str:
    raw = " ".join(str(chunk.get("text", "")).split())
    return raw[:140] + ("..." if len(raw) > 140 else "")


def _chunk_score(chunk: dict[str, Any]) -> float | None:
    return extract_chunk_score(chunk, round_decimals=4)


def _summarize_timing(
    node_runs: list[dict[str, Any]],
    *,
    parsed_outputs: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    wall_ms = 0.0
    effective_ms = 0.0
    cached_nodes = 0
    bypassed_nodes = 0
    per_node: list[dict[str, Any]] = []

    for idx, nr in enumerate(node_runs):
        dur = float(nr.get("duration_ms") or 0.0)
        orig = nr.get("original_duration_ms")
        eff = float(orig) if orig is not None else dur
        is_cached = bool(nr.get("cache_hit"))
        out = (
            parsed_outputs[idx]
            if parsed_outputs is not None
            else _parse_json_dict(nr.get("outputs"))
        )
        is_bypassed = bool(out.get(CONTROL_BYPASSED_KEY))

        wall_ms += dur
        effective_ms += eff
        if is_cached:
            cached_nodes += 1
        if is_bypassed:
            bypassed_nodes += 1

        per_node.append(
            {
                "node_id": nr.get("node_id"),
                "iteration": int(nr.get("iteration") or 1),
                "duration_ms": round(dur, 3),
                "original_duration_ms": round(eff, 3),
                "cache_hit": is_cached,
                "bypassed": is_bypassed,
                "error": nr.get("error"),
            }
        )

    return {
        "wall_ms": round(wall_ms, 3),
        "effective_ms": round(effective_ms, 3),
        "cached_nodes": cached_nodes,
        "bypassed_nodes": bypassed_nodes,
        "node_count": len(node_runs),
        "per_node": per_node,
    }


def _index_unique_chunks(chunks: list[dict[str, Any]]) -> dict[str, tuple[int, dict[str, Any]]]:
    indexed: dict[str, tuple[int, dict[str, Any]]] = {}
    for idx, ch in enumerate(chunks):
        key = _chunk_identity(ch)
        if key not in indexed:
            indexed[key] = (idx + 1, ch)
    return indexed


def compute_compare_diff(
    run_a: dict[str, Any] | None,
    node_runs_a: list[dict[str, Any]],
    run_b: dict[str, Any] | None,
    node_runs_b: list[dict[str, Any]],
) -> dict[str, Any]:
    """Compute side-by-side answer, chunk overlap/rank delta, and honest latency metrics."""
    parsed_a = [_parse_json_dict(nr.get("outputs")) for nr in node_runs_a]
    parsed_b = [_parse_json_dict(nr.get("outputs")) for nr in node_runs_b]

    chunks_a = _extract_chunks(node_runs_a, parsed_outputs=parsed_a)
    chunks_b = _extract_chunks(node_runs_b, parsed_outputs=parsed_b)

    by_key_a = _index_unique_chunks(chunks_a)
    by_key_b = _index_unique_chunks(chunks_b)

    shared_chunks: list[dict[str, Any]] = []
    only_a_chunks: list[dict[str, Any]] = []
    only_b_chunks: list[dict[str, Any]] = []

    for key, (rank_a, ch_a) in by_key_a.items():
        if key in by_key_b:
            rank_b, ch_b = by_key_b[key]
            shared_chunks.append(
                {
                    "key": key,
                    "asset_id": ch_a.get("asset_id") or ch_b.get("asset_id") or "",
                    "text_preview": _chunk_preview(ch_a),
                    "rank_a": rank_a,
                    "rank_b": rank_b,
                    "rank_delta": rank_a - rank_b,
                    "score_a": _chunk_score(ch_a),
                    "score_b": _chunk_score(ch_b),
                }
            )
        else:
            only_a_chunks.append(
                {
                    "key": key,
                    "asset_id": ch_a.get("asset_id") or "",
                    "text_preview": _chunk_preview(ch_a),
                    "rank_a": rank_a,
                    "score_a": _chunk_score(ch_a),
                }
            )

    for key, (rank_b, ch_b) in by_key_b.items():
        if key not in by_key_a:
            only_b_chunks.append(
                {
                    "key": key,
                    "asset_id": ch_b.get("asset_id") or "",
                    "text_preview": _chunk_preview(ch_b),
                    "rank_b": rank_b,
                    "score_b": _chunk_score(ch_b),
                }
            )

    timing_a = _summarize_timing(node_runs_a, parsed_outputs=parsed_a)
    timing_b = _summarize_timing(node_runs_b, parsed_outputs=parsed_b)
    answer_a = _extract_answer(node_runs_a, parsed_outputs=parsed_a)
    answer_b = _extract_answer(node_runs_b, parsed_outputs=parsed_b)

    return {
        "answer_a": answer_a,
        "answer_b": answer_b,
        "answers_identical": bool(answer_a and answer_a.strip() == answer_b.strip()),
        "shared_chunks": shared_chunks,
        "only_a_chunks": only_a_chunks,
        "only_b_chunks": only_b_chunks,
        "timing_a": timing_a,
        "timing_b": timing_b,
        "summary": {
            "shared_count": len(shared_chunks),
            "only_a_count": len(only_a_chunks),
            "only_b_count": len(only_b_chunks),
            "wall_delta_ms": round(timing_b["wall_ms"] - timing_a["wall_ms"], 3),
            "effective_delta_ms": round(timing_b["effective_ms"] - timing_a["effective_ms"], 3),
            "run_a_status": run_a.get("status") if run_a else None,
            "run_b_status": run_b.get("status") if run_b else None,
        },
    }
