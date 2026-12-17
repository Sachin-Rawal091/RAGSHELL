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


def _sanitize_cfg(cfg: dict[str, Any] | None) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for k, v in (cfg or {}).items():
        low = str(k).lower()
        if any(part in low for part in _SENSITIVE_CFG_KEY_PARTS):
            out[k] = "[REDACTED]" if v else v
        elif isinstance(v, dict):
            out[k] = _sanitize_cfg(v)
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

    # Tarjan SCC
    index_counter = 0
    indices: dict[str, int] = {}
    lowlink: dict[str, int] = {}
    on_stack: set[str] = set()
    stack: list[str] = []
    sccs: list[list[str]] = []

    def _strongconnect(v: str) -> None:
        nonlocal index_counter
        indices[v] = index_counter
        lowlink[v] = index_counter
        index_counter += 1
        stack.append(v)
        on_stack.add(v)

        for w in sorted(adj.get(v, ()), key=_pos_key):
            if w not in indices:
                _strongconnect(w)
                lowlink[v] = min(lowlink[v], lowlink[w])
            elif w in on_stack:
                lowlink[v] = min(lowlink[v], indices[w])

        if lowlink[v] == indices[v]:
            comp: list[str] = []
            while True:
                w = stack.pop()
                on_stack.remove(w)
                comp.append(w)
                if w == v:
                    break
            sccs.append(comp)

    for nid in sorted(nodes_by_id.keys(), key=_pos_key):
        if nid not in indices:
            _strongconnect(nid)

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

    return {
        "alignment_version": ALIGNMENT_VERSION,
        "order_a": order_a,
        "order_b": order_b,
        "components": aligned,
        "swap_plans": swap_plans,
        "summary": summary,
    }
