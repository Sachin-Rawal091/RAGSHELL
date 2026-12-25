"""Cycle-safe workflow component alignment, ambiguity gating, and counterfactual swap plans.

LangChain and LangGraph must NEVER be imported here (D8).
"""

from __future__ import annotations

from typing import Any

from engine.graph import GraphDefinition, GraphEdge, GraphNode
from engine.graph_transform import (
    GraphTransformError,
    SwapOperation,
    apply_and_validate_swap,
    is_bypassable_manifest,
)
from engine.registry import NodeRegistry

ALIGNMENT_VERSION = "align-v1.0"

_MIN_ALIGNMENT_THRESHOLD = 0.40
_AMBIGUITY_CONFIDENCE_FLOOR = 0.75
_AMBIGUITY_MARGIN_FLOOR = 0.15

_COMPATIBLE_ROLES: dict[str, str] = {
    "folder_loader": "loader",
    "file_loader": "loader",
    "recursive_chunker": "chunker",
    "token_chunker": "chunker",
    "litellm_embedder": "embedder",
    "lancedb_store": "vector_store",
    "vector_retriever": "retriever",
    "bm25_retriever": "retriever",
    "hybrid_retriever": "retriever",
    "mmr_retriever": "post_retrieval",
    "reranker": "post_retrieval",
    "prompt_template": "prompt",
    "litellm_llm": "llm",
    "query_transform": "query_transform",
}

_SENSITIVE_CFG_KEY_PARTS = ("secret", "api_key", "token", "password", "auth")


def _node_role(node_type: str) -> str:
    return _COMPATIBLE_ROLES.get(node_type, f"type:{node_type}")


def _sanitize_cfg(
    cfg: dict[str, Any] | None, *, _depth: int = 0, _max_depth: int = 16
) -> dict[str, Any]:
    if _depth >= _max_depth:
        return {"__truncated__": "max_depth"}
    out: dict[str, Any] = {}
    for k, v in (cfg or {}).items():
        low = str(k).lower()
        if any(part in low for part in _SENSITIVE_CFG_KEY_PARTS):
            out[k] = "[REDACTED]" if v else v
        elif isinstance(v, dict):
            out[k] = _sanitize_cfg(v, _depth=_depth + 1, _max_depth=_max_depth)
        else:
            out[k] = v
    return out


def compute_cycle_safe_order(
    graph: GraphDefinition,
) -> tuple[list[str], dict[str, dict[str, Any]]]:
    """Return deterministic node ordering via Tarjan SCC condensation.

    Feedback edges inside loops (e.g. ``loop_node.retry_query``) are isolated inside cyclic SCCs.
    Nodes inside a cyclic SCC of size > 1 are ordered by layout position/ID and tagged
    ``display_order="scc_layout"`` (never misrepresented as causal execution order).
    """
    nodes_by_id = {n.id: n for n in graph.nodes}
    if not nodes_by_id:
        return [], {}

    def _pos_key(nid: str) -> tuple[float, float, str]:
        pos = nodes_by_id[nid].position or {}
        return (float(pos.get("x", 0.0)), float(pos.get("y", 0.0)), nid)

    adj: dict[str, list[str]] = {nid: [] for nid in nodes_by_id}
    for e in graph.edges:
        if e.source_node in adj and e.target_node in adj:
            adj[e.source_node].append(e.target_node)

    # Iterative Tarjan SCC (avoids Python RecursionError on large graphs)
    index_counter = 0
    indices: dict[str, int] = {}
    lowlink: dict[str, int] = {}
    on_stack: set[str] = set()
    stack: list[str] = []
    sccs: list[list[str]] = []

    for start_nid in sorted(nodes_by_id.keys(), key=_pos_key):
        if start_nid in indices:
            continue
        indices[start_nid] = index_counter
        lowlink[start_nid] = index_counter
        index_counter += 1
        stack.append(start_nid)
        on_stack.add(start_nid)
        call_stack: list[tuple[str, list[str], int]] = [
            (start_nid, sorted(adj.get(start_nid, ()), key=_pos_key), 0)
        ]
        while call_stack:
            v, neighbors, n_idx = call_stack[-1]
            if n_idx < len(neighbors):
                w = neighbors[n_idx]
                call_stack[-1] = (v, neighbors, n_idx + 1)
                if w not in indices:
                    indices[w] = index_counter
                    lowlink[w] = index_counter
                    index_counter += 1
                    stack.append(w)
                    on_stack.add(w)
                    call_stack.append((w, sorted(adj.get(w, ()), key=_pos_key), 0))
                elif w in on_stack:
                    lowlink[v] = min(lowlink[v], indices[w])
            else:
                call_stack.pop()
                if call_stack:
                    parent = call_stack[-1][0]
                    lowlink[parent] = min(lowlink[parent], lowlink[v])
                if lowlink[v] == indices[v]:
                    comp: list[str] = []
                    while True:
                        w = stack.pop()
                        on_stack.remove(w)
                        comp.append(w)
                        if w == v:
                            break
                    sccs.append(comp)

    comp_of: dict[str, int] = {}
    for cid, comp in enumerate(sccs):
        comp.sort(key=_pos_key)
        for nid in comp:
            comp_of[nid] = cid

    dag_adj: dict[int, set[int]] = {cid: set() for cid in range(len(sccs))}
    in_deg: dict[int, int] = {cid: 0 for cid in range(len(sccs))}
    for src, tgts in adj.items():
        cs = comp_of[src]
        for tgt in tgts:
            ct = comp_of[tgt]
            if cs != ct and ct not in dag_adj[cs]:
                dag_adj[cs].add(ct)
                in_deg[ct] += 1

    # Kahn topological sort over condensed SCC DAG with layout/id tie-breaking
    ready = sorted(
        [cid for cid, d in in_deg.items() if d == 0], key=lambda c: _pos_key(sccs[c][0])
    )
    scc_depth: dict[int, int] = {cid: 0 for cid in range(len(sccs))}
    ordered_nodes: list[str] = []
    meta: dict[str, dict[str, Any]] = {}

    while ready:
        cid = ready.pop(0)
        comp = sccs[cid]
        has_self_loop = len(comp) == 1 and comp[0] in adj.get(comp[0], ())
        order_kind = "scc_layout" if (len(comp) > 1 or has_self_loop) else "topological"
        depth_val = scc_depth[cid]
        for nid in comp:
            ordered_nodes.append(nid)
            meta[nid] = {"depth": depth_val, "display_order": order_kind}
        for nxt in sorted(dag_adj[cid]):
            scc_depth[nxt] = max(scc_depth[nxt], depth_val + 1)
            in_deg[nxt] -= 1
            if in_deg[nxt] == 0:
                ready.append(nxt)
                ready.sort(key=lambda c: _pos_key(sccs[c][0]))

    return ordered_nodes, meta


def _jaccard(a: set[str], b: set[str]) -> float:
    if not a and not b:
        return 1.0
    if not a or not b:
        return 0.0
    return len(a & b) / len(a | b)


def _port_signature_sets(
    node: GraphNode,
    graph: GraphDefinition,
    registry: NodeRegistry,
) -> set[str]:
    sigs: set[str] = set()
    node_map = {n.id: n for n in graph.nodes}
    mfst = registry.get_manifest(node.type) if node.type in registry else None
    in_types = {p.name: p.type.value for p in mfst.inputs} if mfst else {}
    out_types = {p.name: p.type.value for p in mfst.outputs} if mfst else {}
    for e in graph.edges:
        if e.target_node == node.id and e.source_node in node_map:
            pt = in_types.get(e.target_port, "Unknown")
            sigs.add(f"in:{e.target_port}:{pt}")
        if e.source_node == node.id and e.target_node in node_map:
            pt = out_types.get(e.source_port, "Unknown")
            sigs.add(f"out:{e.source_port}:{pt}")
    return sigs


def _neighbor_type_set(node: GraphNode, graph: GraphDefinition) -> set[str]:
    node_map = {n.id: n for n in graph.nodes}
    nbrs: set[str] = set()
    for e in graph.edges:
        if e.target_node == node.id and e.source_node in node_map:
            nbrs.add(f"up:{node_map[e.source_node].type}")
        if e.source_node == node.id and e.target_node in node_map:
            nbrs.add(f"down:{node_map[e.target_node].type}")
    return nbrs


def _config_similarity(cfg_a: dict[str, Any], cfg_b: dict[str, Any]) -> float:
    keys_a = set((cfg_a or {}).keys())
    keys_b = set((cfg_b or {}).keys())
    if not keys_a and not keys_b:
        return 1.0
    all_keys = keys_a | keys_b
    matches = 0.0
    for k in all_keys:
        if k in keys_a and k in keys_b:
            matches += 1.0 if cfg_a[k] == cfg_b[k] else 0.5
    return matches / len(all_keys)


def _compute_pair_similarity(
    na: GraphNode,
    nb: GraphNode,
    graph_a: GraphDefinition,
    graph_b: GraphDefinition,
    registry: NodeRegistry,
) -> float:
    """Strictly compute weighted structural similarity (`0.30` port + `0.40` nbr + `0.30` cfg)."""
    if _node_role(na.type) != _node_role(nb.type):
        return 0.0
    port_sim = _jaccard(
        _port_signature_sets(na, graph_a, registry),
        _port_signature_sets(nb, graph_b, registry),
    )
    nbr_sim = _jaccard(
        _neighbor_type_set(na, graph_a),
        _neighbor_type_set(nb, graph_b),
    )
    cfg_sim = _config_similarity(na.config, nb.config)
    raw = (0.30 * port_sim) + (0.40 * nbr_sim) + (0.30 * cfg_sim)
    # Cross-type replacement inside same semantic role stays below exact-type twins.
    if na.type != nb.type:
        raw *= 0.85
    return round(raw, 6)


def _hungarian_maximize(weights: list[list[float]]) -> list[tuple[int, int]]:
    """Deterministic O(N^3) Munkres maximum-weight bipartite assignment over matrix `weights`."""
    rows = len(weights)
    cols = len(weights[0]) if rows > 0 else 0
    if rows == 0 or cols == 0:
        return []

    n = max(rows, cols)
    max_w = max((max(row) for row in weights), default=0.0)
    cost: list[list[float]] = [[max_w for _ in range(n)] for _ in range(n)]
    for i in range(rows):
        for j in range(cols):
            cost[i][j] = max_w - weights[i][j]

    u = [0.0] * (n + 1)
    v = [0.0] * (n + 1)
    p = [0] * (n + 1)
    way = [0] * (n + 1)

    for i in range(1, n + 1):
        p[0] = i
        j0 = 0
        minv = [float("inf")] * (n + 1)
        used = [False] * (n + 1)
        while True:
            used[j0] = True
            i0 = p[j0]
            delta = float("inf")
            j1 = 0
            for j in range(1, n + 1):
                if not used[j]:
                    cur = cost[i0 - 1][j - 1] - u[i0] - v[j]
                    if cur < minv[j]:
                        minv[j] = cur
                        way[j] = j0
                    if minv[j] < delta:
                        delta = minv[j]
                        j1 = j
            for j in range(n + 1):
                if used[j]:
                    u[p[j]] += delta
                    v[j] -= delta
                else:
                    minv[j] -= delta
            j0 = j1
            if p[j0] == 0:
                break
        while True:
            j1 = way[j0]
            p[j0] = p[j1]
            j0 = j1
            if j0 == 0:
                break

    pairs: list[tuple[int, int]] = []
    for j in range(1, n + 1):
        if p[j] != 0:
            ri = p[j] - 1
            cj = j - 1
            if ri < rows and cj < cols:
                pairs.append((ri, cj))
    pairs.sort()
    return pairs


def _diff_configs(cfg_a: dict[str, Any], cfg_b: dict[str, Any]) -> list[dict[str, Any]]:
    sa = _sanitize_cfg(cfg_a)
    sb = _sanitize_cfg(cfg_b)
    changes: list[dict[str, Any]] = []
    for k in sorted(set(sa.keys()) | set(sb.keys())):
        in_a = k in sa
        in_b = k in sb
        va = sa.get(k)
        vb = sb.get(k)
        if not in_a:
            changes.append({"key": k, "status": "added", "a": None, "b": vb})
        elif not in_b:
            changes.append({"key": k, "status": "removed", "a": va, "b": None})
        elif va != vb:
            changes.append({"key": k, "status": "changed", "a": va, "b": vb})
    return changes


def _find_insertion_edge_for_candidate(
    base_graph: GraphDefinition,
    cand_node: GraphNode,
    registry: NodeRegistry,
) -> GraphEdge | None:
    """Resolve an explicit unambiguous target_edge for pass-through insertion where helpful."""
    if cand_node.type not in registry:
        return None
    mfst = registry.get_manifest(cand_node.type)
    if not is_bypassable_manifest(mfst):
        return None
    role = _node_role(cand_node.type)
    # query_transform belongs between query source and embedder/retriever downstream
    if role == "query_transform":
        for e in base_graph.edges:
            if e.source_port == "query" and e.target_node != "prompt":
                tgt = next((n for n in base_graph.nodes if n.id == e.target_node), None)
                if tgt and _node_role(tgt.type) in ("embedder", "retriever", "query_transform"):
                    return e
    return None


def _build_swap_plans_for_row(
    row: dict[str, Any],
    *,
    graph_a: GraphDefinition,
    graph_b: GraphDefinition,
    registry: NodeRegistry,
    store: Any,
) -> list[dict[str, Any]]:
    """Build explicit SwapOperation plans gated by ambiguity and 8-point safety checks."""
    if row["diff_status"] == "unchanged":
        return []

    if row.get("ambiguous") or not row.get("eligible_for_attribution", True):
        return [
            {
                "plan_id": f"ambig:{row.get('node_a_id') or row.get('node_b_id')}",
                "eligible": False,
                "reason": (
                    "Ambiguous component alignment — manual selection required; "
                    "automated attribution disabled"
                ),
                "base_side": "a",
                "operation": None,
                "label": row.get("node_a_id") or row.get("node_b_id") or "component",
            }
        ]

    plans: list[dict[str, Any]] = []
    na_id: str | None = row.get("node_a_id")
    nb_id: str | None = row.get("node_b_id")
    diff_status = row["diff_status"]

    ops_to_try: list[tuple[str, SwapOperation]] = []
    if diff_status == "changed_config" and na_id and nb_id:
        ops_to_try.append(
            (
                f"Apply B config ({nb_id}) onto A ({na_id})",
                SwapOperation(
                    kind="config_transplant",
                    base_side="a",
                    source_node_id=nb_id,
                    target_node_id=na_id,
                ),
            )
        )
        ops_to_try.append(
            (
                f"Apply A config ({na_id}) onto B ({nb_id})",
                SwapOperation(
                    kind="config_transplant",
                    base_side="b",
                    source_node_id=na_id,
                    target_node_id=nb_id,
                ),
            )
        )
    elif diff_status == "replaced_type" and na_id and nb_id:
        ops_to_try.append(
            (
                f"Replace A ({na_id}) with B ({nb_id})",
                SwapOperation(
                    kind="replace_node",
                    base_side="a",
                    source_node_id=nb_id,
                    target_node_id=na_id,
                ),
            )
        )
        ops_to_try.append(
            (
                f"Replace B ({nb_id}) with A ({na_id})",
                SwapOperation(
                    kind="replace_node",
                    base_side="b",
                    source_node_id=na_id,
                    target_node_id=nb_id,
                ),
            )
        )
    elif diff_status == "added" and nb_id:
        cand_b = next((n for n in graph_b.nodes if n.id == nb_id), None)
        t_edge = (
            _find_insertion_edge_for_candidate(graph_a, cand_b, registry)
            if cand_b is not None
            else None
        )
        ops_to_try.append(
            (
                f"Insert B component ({nb_id}) into A",
                SwapOperation(
                    kind="insert_node",
                    base_side="a",
                    source_node_id=nb_id,
                    target_edge=t_edge,
                ),
            )
        )
        ops_to_try.append(
            (
                f"Remove {nb_id} from B",
                SwapOperation(
                    kind="splice_out_node",
                    base_side="b",
                    target_node_id=nb_id,
                ),
            )
        )
    elif diff_status == "removed" and na_id:
        cand_a = next((n for n in graph_a.nodes if n.id == na_id), None)
        t_edge = (
            _find_insertion_edge_for_candidate(graph_b, cand_a, registry)
            if cand_a is not None
            else None
        )
        ops_to_try.append(
            (
                f"Remove {na_id} from A",
                SwapOperation(
                    kind="splice_out_node",
                    base_side="a",
                    target_node_id=na_id,
                ),
            )
        )
        ops_to_try.append(
            (
                f"Insert A component ({na_id}) into B",
                SwapOperation(
                    kind="insert_node",
                    base_side="b",
                    source_node_id=na_id,
                    target_edge=t_edge,
                ),
            )
        )

    for idx, (label, op) in enumerate(ops_to_try):
        plan_id = f"{op.kind}:{op.base_side}:{op.source_node_id or op.target_node_id}:{idx}"
        try:
            _, diff_payload = apply_and_validate_swap(
                operation=op,
                graph_a=graph_a,
                graph_b=graph_b,
                registry=registry,
                store=store,
            )
            plans.append(
                {
                    "plan_id": plan_id,
                    "label": label,
                    "eligible": True,
                    "reason": "Validated (8-point gate passed)",
                    "base_side": op.base_side,
                    "operation": op.model_dump(mode="json"),
                    "swapped_graph_hash": diff_payload["swapped_graph_hash"],
                    "trust_changed": diff_payload["trust_changed"],
                    "transformation_preview": diff_payload,
                }
            )
        except GraphTransformError as exc:
            plans.append(
                {
                    "plan_id": plan_id,
                    "label": label,
                    "eligible": False,
                    "reason": str(exc),
                    "base_side": op.base_side,
                    "operation": op.model_dump(mode="json"),
                }
            )
    return plans


def align_workflows(
    graph_a: GraphDefinition,
    graph_b: GraphDefinition,
    registry: NodeRegistry,
    store: Any = None,
) -> dict[str, Any]:
    """Align components across Workflow A and Workflow B with explicit ambiguity & swap plans."""
    order_a, meta_a = compute_cycle_safe_order(graph_a)
    order_b, meta_b = compute_cycle_safe_order(graph_b)
    rank_a = {nid: idx for idx, nid in enumerate(order_a)}
    rank_b = {nid: idx for idx, nid in enumerate(order_b)}
    nodes_a = {n.id: n for n in graph_a.nodes}
    nodes_b = {n.id: n for n in graph_b.nodes}

    aligned: list[dict[str, Any]] = []
    matched_a: set[str] = set()
    matched_b: set[str] = set()

    # Pass 1: exact (id, type) matches
    for nid in order_a:
        na = nodes_a[nid]
        nb = nodes_b.get(nid)
        if nb is not None and na.type == nb.type:
            matched_a.add(na.id)
            matched_b.add(nb.id)
            cfg_diffs = _diff_configs(na.config, nb.config)
            aligned.append(
                {
                    "node_a_id": na.id,
                    "node_b_id": nb.id,
                    "node_a_type": na.type,
                    "node_b_type": nb.type,
                    "diff_status": "changed_config" if cfg_diffs else "unchanged",
                    "config_diffs": cfg_diffs,
                    "config_a": _sanitize_cfg(na.config),
                    "config_b": _sanitize_cfg(nb.config),
                    "match_confidence": 1.0,
                    "match_reason": "exact_id_and_type",
                    "ambiguous": False,
                    "alternative_node_ids": [],
                    "eligible_for_attribution": True,
                    "display_order_a": meta_a[na.id]["display_order"],
                    "display_order_b": meta_b[nb.id]["display_order"],
                }
            )

    # Pass 2: Weighted bipartite assignment over unmatched nodes
    rem_a = [nodes_a[nid] for nid in order_a if nid not in matched_a]
    rem_b = [nodes_b[nid] for nid in order_b if nid not in matched_b]

    if rem_a and rem_b:
        pure_scores: list[list[float]] = [
            [_compute_pair_similarity(na, nb, graph_a, graph_b, registry) for nb in rem_b]
            for na in rem_a
        ]
        # Build Hungarian weight matrix with strict tie-breaker ONLY when pure scores tie (1e-6)
        tie_weights: list[list[float]] = [[0.0 for _ in rem_b] for _ in rem_a]
        for i, na in enumerate(rem_a):
            da = meta_a[na.id]["depth"]
            for j, nb in enumerate(rem_b):
                s = pure_scores[i][j]
                if s < _MIN_ALIGNMENT_THRESHOLD:
                    tie_weights[i][j] = 0.0
                else:
                    db = meta_b[nb.id]["depth"]
                    depth_diff = min(999, abs(da - db))
                    tie_offset = (i * len(rem_b) + j) * 1e-10
                    tie_weights[i][j] = round(s, 6) + 1.0 - (depth_diff * 1e-7) - tie_offset

        chosen_pairs = _hungarian_maximize(tie_weights)
        for i, j in chosen_pairs:
            conf = pure_scores[i][j]
            if conf < _MIN_ALIGNMENT_THRESHOLD:
                continue
            na = rem_a[i]
            nb = rem_b[j]
            matched_a.add(na.id)
            matched_b.add(nb.id)

            # Ambiguity detection against runner-up candidates of matching role
            alt_ids: list[str] = []
            runner_up = 0.0
            for j2, cand_b in enumerate(rem_b):
                if j2 == j:
                    continue
                s2 = pure_scores[i][j2]
                if s2 >= _MIN_ALIGNMENT_THRESHOLD or cand_b.type == nb.type:
                    alt_ids.append(cand_b.id)
                    if s2 > runner_up:
                        runner_up = s2
            for i2, cand_a in enumerate(rem_a):
                if i2 == i:
                    continue
                s_rev = pure_scores[i2][j]
                if s_rev >= _MIN_ALIGNMENT_THRESHOLD or cand_a.type == na.type:
                    if cand_a.id not in alt_ids:
                        alt_ids.append(cand_a.id)
                    if s_rev > runner_up:
                        runner_up = s_rev

            has_alts = len(alt_ids) > 0
            margin = conf - runner_up
            is_ambig = bool(
                has_alts
                and (conf < _AMBIGUITY_CONFIDENCE_FLOOR or margin < _AMBIGUITY_MARGIN_FLOOR)
            )
            cfg_diffs = _diff_configs(na.config, nb.config)
            if na.type != nb.type:
                d_status = "replaced_type"
            elif cfg_diffs:
                d_status = "changed_config"
            else:
                d_status = "unchanged"

            aligned.append(
                {
                    "node_a_id": na.id,
                    "node_b_id": nb.id,
                    "node_a_type": na.type,
                    "node_b_type": nb.type,
                    "diff_status": d_status,
                    "config_diffs": cfg_diffs,
                    "config_a": _sanitize_cfg(na.config),
                    "config_b": _sanitize_cfg(nb.config),
                    "match_confidence": round(conf, 4),
                    "match_reason": "weighted_neighborhood_similarity",
                    "ambiguous": is_ambig,
                    "alternative_node_ids": alt_ids,
                    "eligible_for_attribution": not is_ambig,
                    "display_order_a": meta_a[na.id]["display_order"],
                    "display_order_b": meta_b[nb.id]["display_order"],
                }
            )

    # Unmatched A (removed in B) & unmatched B (added in B)
    for nid in order_a:
        if nid not in matched_a:
            na = nodes_a[nid]
            aligned.append(
                {
                    "node_a_id": na.id,
                    "node_b_id": None,
                    "node_a_type": na.type,
                    "node_b_type": None,
                    "diff_status": "removed",
                    "config_diffs": [],
                    "config_a": _sanitize_cfg(na.config),
                    "config_b": None,
                    "match_confidence": 0.0,
                    "match_reason": "unmatched_only_a",
                    "ambiguous": False,
                    "alternative_node_ids": [],
                    "eligible_for_attribution": True,
                    "display_order_a": meta_a[na.id]["display_order"],
                    "display_order_b": None,
                }
            )

    for nid in order_b:
        if nid not in matched_b:
            nb = nodes_b[nid]
            aligned.append(
                {
                    "node_a_id": None,
                    "node_b_id": nb.id,
                    "node_a_type": None,
                    "node_b_type": nb.type,
                    "diff_status": "added",
                    "config_diffs": [],
                    "config_a": None,
                    "config_b": _sanitize_cfg(nb.config),
                    "match_confidence": 0.0,
                    "match_reason": "unmatched_only_b",
                    "ambiguous": False,
                    "alternative_node_ids": [],
                    "eligible_for_attribution": True,
                    "display_order_a": None,
                    "display_order_b": meta_b[nb.id]["display_order"],
                }
            )

    aligned.sort(
        key=lambda r: (
            rank_a[r["node_a_id"]] if r["node_a_id"] in rank_a else 10**6,
            rank_b[r["node_b_id"]] if r["node_b_id"] in rank_b else 10**6,
            str(r["node_a_id"] or r["node_b_id"] or ""),
        )
    )

    swap_plans: list[dict[str, Any]] = []
    for row in aligned:
        row_plans = _build_swap_plans_for_row(
            row,
            graph_a=graph_a,
            graph_b=graph_b,
            registry=registry,
            store=store,
        )
        row["swap_plan_ids"] = [p["plan_id"] for p in row_plans]
        swap_plans.extend(row_plans)

    summary = {
        "total_rows": len(aligned),
        "unchanged_count": sum(1 for r in aligned if r["diff_status"] == "unchanged"),
        "changed_config_count": sum(1 for r in aligned if r["diff_status"] == "changed_config"),
        "replaced_count": sum(1 for r in aligned if r["diff_status"] == "replaced_type"),
        "removed_count": sum(1 for r in aligned if r["diff_status"] == "removed"),
        "added_count": sum(1 for r in aligned if r["diff_status"] == "added"),
        "ambiguous_count": sum(1 for r in aligned if r["ambiguous"]),
    }

    topology_diff = compute_topology_diff(graph_a, graph_b, aligned, meta_a, meta_b)

    return {
        "alignment_version": ALIGNMENT_VERSION,
        "order_a": order_a,
        "order_b": order_b,
        "components": aligned,
        "swap_plans": swap_plans,
        "summary": summary,
        "topology_diff": topology_diff,
    }


def _find_cycle_groups(graph: GraphDefinition) -> list[list[str]]:
    """Return sorted cyclic node groups (SCC size > 1 or self-loop) in O(V + E)."""
    adj: dict[str, list[str]] = {n.id: [] for n in graph.nodes}
    for e in graph.edges:
        if e.source_node in adj and e.target_node in adj:
            adj[e.source_node].append(e.target_node)

    index_counter = 0
    indices: dict[str, int] = {}
    lowlink: dict[str, int] = {}
    on_stack: set[str] = set()
    stack: list[str] = []
    cycles: list[list[str]] = []

    for start_nid in sorted(adj):
        if start_nid in indices:
            continue
        indices[start_nid] = index_counter
        lowlink[start_nid] = index_counter
        index_counter += 1
        stack.append(start_nid)
        on_stack.add(start_nid)
        call_stack: list[tuple[str, list[str], int]] = [
            (start_nid, sorted(adj.get(start_nid, ())), 0)
        ]
        while call_stack:
            v, neighbors, n_idx = call_stack[-1]
            if n_idx < len(neighbors):
                w = neighbors[n_idx]
                call_stack[-1] = (v, neighbors, n_idx + 1)
                if w not in indices:
                    indices[w] = index_counter
                    lowlink[w] = index_counter
                    index_counter += 1
                    stack.append(w)
                    on_stack.add(w)
                    call_stack.append((w, sorted(adj.get(w, ())), 0))
                elif w in on_stack:
                    lowlink[v] = min(lowlink[v], indices[w])
            else:
                call_stack.pop()
                if call_stack:
                    parent = call_stack[-1][0]
                    lowlink[parent] = min(lowlink[parent], lowlink[v])
                if lowlink[v] == indices[v]:
                    comp: list[str] = []
                    while True:
                        w = stack.pop()
                        on_stack.discard(w)
                        comp.append(w)
                        if w == v:
                            break
                    if len(comp) > 1 or (len(comp) == 1 and comp[0] in adj.get(comp[0], ())):
                        cycles.append(sorted(comp))
    return sorted(cycles)


def compute_topology_diff(
    graph_a: GraphDefinition,
    graph_b: GraphDefinition,
    aligned_rows: list[dict[str, Any]],
    meta_a: dict[str, dict[str, Any]],
    meta_b: dict[str, dict[str, Any]],
) -> dict[str, Any]:
    """Pure O(V + E) aligned structural topology diff (never blended into quality scores).

    Compares canonical aligned node keys so renamed nodes never produce fake edge churn,
    and uses logical topological depths rather than canvas (x, y) coordinates.
    """
    nodes_a = {n.id: n for n in graph_a.nodes}
    nodes_b = {n.id: n for n in graph_b.nodes}

    canon_a: dict[str, str] = {}
    canon_b: dict[str, str] = {}
    label_by_canon: dict[str, str] = {}
    added_nodes: list[dict[str, Any]] = []
    removed_nodes: list[dict[str, Any]] = []
    order_changes: list[dict[str, Any]] = []
    routing_changes: list[dict[str, Any]] = []

    for idx, row in enumerate(aligned_rows):
        na_id = row.get("node_a_id")
        nb_id = row.get("node_b_id")
        if na_id and nb_id:
            ckey = f"pair:{na_id}"
            canon_a[na_id] = ckey
            canon_b[nb_id] = ckey
            label_by_canon[ckey] = f"{na_id}" if na_id == nb_id else f"{na_id}↔{nb_id}"
            da = int((meta_a.get(na_id) or {}).get("depth", 0))
            db = int((meta_b.get(nb_id) or {}).get("depth", 0))
            if da != db:
                order_changes.append(
                    {
                        "canonical_id": ckey,
                        "node_a_id": na_id,
                        "node_b_id": nb_id,
                        "depth_a": da,
                        "depth_b": db,
                    }
                )
        elif na_id:
            ckey = f"a_only:{na_id}"
            canon_a[na_id] = ckey
            label_by_canon[ckey] = str(na_id)
            removed_nodes.append(
                {
                    "node_id": na_id,
                    "node_type": row.get("node_a_type"),
                    "role": row.get("role"),
                    "depth": int((meta_a.get(na_id) or {}).get("depth", 0)),
                }
            )
        elif nb_id:
            ckey = f"b_only:{nb_id}"
            canon_b[nb_id] = ckey
            label_by_canon[ckey] = str(nb_id)
            added_nodes.append(
                {
                    "node_id": nb_id,
                    "node_type": row.get("node_b_type"),
                    "role": row.get("role"),
                    "depth": int((meta_b.get(nb_id) or {}).get("depth", 0)),
                }
            )
        else:
            label_by_canon[f"unknown:{idx}"] = f"row_{idx}"

    def _project_edges(
        graph: GraphDefinition, canon_map: dict[str, str]
    ) -> tuple[set[tuple[str, str, str, str]], dict[str, int], dict[str, int]]:
        projected: set[tuple[str, str, str, str]] = set()
        in_deg: dict[str, int] = {}
        out_deg: dict[str, int] = {}
        for e in graph.edges:
            if e.source_node not in canon_map or e.target_node not in canon_map:
                continue
            cs = canon_map[e.source_node]
            ct = canon_map[e.target_node]
            projected.add((cs, e.source_port, ct, e.target_port))
            out_deg[cs] = out_deg.get(cs, 0) + 1
            in_deg[ct] = in_deg.get(ct, 0) + 1
        return projected, in_deg, out_deg

    edges_a, in_a, out_a = _project_edges(graph_a, canon_a)
    edges_b, in_b, out_b = _project_edges(graph_b, canon_b)

    def _fmt_edge(edge_t: tuple[str, str, str, str]) -> dict[str, str]:
        cs, sp, ct, tp = edge_t
        return {
            "source": label_by_canon.get(cs, cs),
            "source_port": sp,
            "target": label_by_canon.get(ct, ct),
            "target_port": tp,
            "canonical_source": cs,
            "canonical_target": ct,
        }

    added_edges = [_fmt_edge(e) for e in sorted(edges_b - edges_a)]
    removed_edges = [_fmt_edge(e) for e in sorted(edges_a - edges_b)]

    # Branch fan-out / fan-in changes on matched nodes
    fan_out_changes: list[dict[str, Any]] = []
    fan_in_changes: list[dict[str, Any]] = []
    for row in aligned_rows:
        na_id = row.get("node_a_id")
        nb_id = row.get("node_b_id")
        if not (na_id and nb_id):
            continue
        ckey = canon_a[na_id]
        oa, ob = out_a.get(ckey, 0), out_b.get(ckey, 0)
        ia, ib = in_a.get(ckey, 0), in_b.get(ckey, 0)
        if oa != ob:
            fan_out_changes.append({"node": label_by_canon[ckey], "out_a": oa, "out_b": ob})
        if ia != ib:
            fan_in_changes.append({"node": label_by_canon[ckey], "in_a": ia, "in_b": ib})

        # Conditional routing diffs for router_node / loop_node
        nt = str(row.get("node_a_type") or row.get("node_b_type") or "")
        if nt in ("router_node", "loop_node"):
            ra = sorted(
                (sp, label_by_canon.get(ct, ct)) for (cs, sp, ct, _tp) in edges_a if cs == ckey
            )
            rb = sorted(
                (sp, label_by_canon.get(ct, ct)) for (cs, sp, ct, _tp) in edges_b if cs == ckey
            )
            if ra != rb or any(
                d.get("key") in ("routes", "condition", "max_iterations", "threshold")
                for d in (row.get("config_diffs") or [])
            ):
                routing_changes.append(
                    {
                        "node": label_by_canon[ckey],
                        "node_type": nt,
                        "routes_a": [{"port": p, "target": t} for p, t in ra],
                        "routes_b": [{"port": p, "target": t} for p, t in rb],
                    }
                )

    # Loop / SCC cycle changes
    cycles_a = [
        [canon_a[nid] for nid in grp if nid in canon_a] for grp in _find_cycle_groups(graph_a)
    ]
    cycles_b = [
        [canon_b[nid] for nid in grp if nid in canon_b] for grp in _find_cycle_groups(graph_b)
    ]
    cyc_set_a = {tuple(sorted(g)) for g in cycles_a if g}
    cyc_set_b = {tuple(sorted(g)) for g in cycles_b if g}
    added_loops = [
        [label_by_canon.get(k, k) for k in grp] for grp in sorted(cyc_set_b - cyc_set_a)
    ]
    removed_loops = [
        [label_by_canon.get(k, k) for k in grp] for grp in sorted(cyc_set_a - cyc_set_b)
    ]

    # Parallel stage width (nodes sharing same topological depth)
    def _parallel_stages(
        meta: dict[str, dict[str, Any]], nodes: dict[str, GraphNode]
    ) -> dict[int, list[str]]:
        by_depth: dict[int, list[str]] = {}
        for nid, info in meta.items():
            if info.get("display_order") == "scc_layout":
                continue
            d = int(info.get("depth", 0))
            by_depth.setdefault(d, []).append(f"{nid} ({nodes[nid].type})")
        return {d: sorted(v) for d, v in sorted(by_depth.items()) if len(v) > 1}

    par_a = _parallel_stages(meta_a, nodes_a)
    par_b = _parallel_stages(meta_b, nodes_b)
    parallel_stage_changes = {
        "max_parallel_width_a": max((len(v) for v in par_a.values()), default=1),
        "max_parallel_width_b": max((len(v) for v in par_b.values()), default=1),
        "stages_a": par_a,
        "stages_b": par_b,
    }

    summary_lines: list[str] = []
    if added_nodes:
        summary_lines.append(
            f"Added {len(added_nodes)} node(s): {', '.join(n['node_id'] for n in added_nodes[:4])}"
        )
    if removed_nodes:
        removed_ids = ", ".join(n["node_id"] for n in removed_nodes[:4])
        summary_lines.append(f"Removed {len(removed_nodes)} node(s): {removed_ids}")
    if added_edges or removed_edges:
        summary_lines.append(
            f"Edge wiring changed: +{len(added_edges)} / -{len(removed_edges)} aligned edge(s)"
        )
    if order_changes:
        summary_lines.append(
            f"Stage execution depth shifted for {len(order_changes)} matched node(s)"
        )
    if routing_changes:
        summary_lines.append(
            f"Conditional routing/loop rules changed on {len(routing_changes)} node(s)"
        )
    if added_loops:
        summary_lines.append(f"Added {len(added_loops)} feedback loop cycle(s)")
    if removed_loops:
        summary_lines.append(f"Removed {len(removed_loops)} feedback loop cycle(s)")
    if (
        parallel_stage_changes["max_parallel_width_a"]
        != parallel_stage_changes["max_parallel_width_b"]
    ):
        summary_lines.append(
            f"Parallel branch width changed: {parallel_stage_changes['max_parallel_width_a']} → "
            f"{parallel_stage_changes['max_parallel_width_b']}"
        )
    if not summary_lines:
        summary_lines.append(
            "Identical graph topology (nodes, edges, depth, loops, and branching)."
        )

    return {
        "has_topology_changes": bool(
            added_nodes
            or removed_nodes
            or added_edges
            or removed_edges
            or order_changes
            or fan_out_changes
            or fan_in_changes
            or routing_changes
            or added_loops
            or removed_loops
            or parallel_stage_changes["max_parallel_width_a"]
            != parallel_stage_changes["max_parallel_width_b"]
        ),
        "added_nodes": added_nodes,
        "removed_nodes": removed_nodes,
        "added_edges": added_edges,
        "removed_edges": removed_edges,
        "order_changes": order_changes,
        "fan_out_changes": fan_out_changes,
        "fan_in_changes": fan_in_changes,
        "routing_changes": routing_changes,
        "added_loops": added_loops,
        "removed_loops": removed_loops,
        "parallel_stage_changes": parallel_stage_changes,
        "summary": summary_lines,
    }
