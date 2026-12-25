"""Pure graph transformation, pass-through bypass, and counterfactual swap operations.

LangChain and LangGraph must NEVER be imported here (D8).
"""

from __future__ import annotations

import copy
import hashlib
import json
from typing import Any, Literal

from pydantic import BaseModel, Field

from engine.contracts import PortType
from engine.graph import GraphDefinition, GraphEdge, GraphNode
from engine.manifest import NodeCategory, NodeManifest
from engine.registry import NodeRegistry

BYPASS_CONFIG_KEY = "__bypass__"
_NON_BYPASSABLE_IDS = frozenset({"output", "router_node", "loop_node"})
_CONTROL_FLOW_IDS = frozenset({"router_node", "loop_node"})
_IO_TERMINAL_IDS = frozenset({"query_input", "output"})

# Semantic role groups: nodes may only replace other nodes inside the same functional role.
_SEMANTIC_ROLE_GROUPS: dict[str, str] = {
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


class GraphTransformError(ValueError):
    """Raised when a bypass mapping or graph swap operation is invalid."""


class SwapOperation(BaseModel):
    """Explicit counterfactual graph transformation operation."""

    kind: Literal["replace_node", "config_transplant", "insert_node", "splice_out_node"]
    base_side: Literal["a", "b"] = "a"
    source_node_id: str | None = None
    target_node_id: str | None = None
    target_edge: GraphEdge | None = None
    port_mapping: dict[str, str] = Field(default_factory=dict)


def compute_graph_hash(graph: GraphDefinition | dict[str, Any]) -> str:
    """Compute a deterministic SHA-256 structural hash over nodes and edges."""
    data = graph.model_dump(mode="json") if isinstance(graph, GraphDefinition) else dict(graph)
    canonical = {
        "nodes": sorted(
            [
                {
                    "id": str(n.get("id", "")),
                    "type": str(n.get("type", "")),
                    "config": n.get("config") or {},
                }
                for n in (data.get("nodes") or [])
                if isinstance(n, dict)
            ],
            key=lambda x: x["id"],
        ),
        "edges": sorted(
            [
                {
                    "source_node": str(e.get("source_node", "")),
                    "source_port": str(e.get("source_port", "")),
                    "target_node": str(e.get("target_node", "")),
                    "target_port": str(e.get("target_port", "")),
                }
                for e in (data.get("edges") or [])
                if isinstance(e, dict)
            ],
            key=lambda x: (
                x["source_node"],
                x["source_port"],
                x["target_node"],
                x["target_port"],
            ),
        ),
    }
    raw = json.dumps(canonical, sort_keys=True, separators=(",", ":"), default=str)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def compute_bypass_port_mapping(manifest: NodeManifest) -> dict[str, str]:
    """Map each output port to a unique required input port for pass-through bypass.

    Raises :class:`GraphTransformError` if *manifest* is terminal, a control-flow
    controller, or any output port lacks an unambiguous required input port of the same type.
    """
    caps = set(manifest.capabilities or [])
    if manifest.id in _NON_BYPASSABLE_IDS or "control-flow" in caps or not manifest.outputs:
        raise GraphTransformError(
            f"Node '{manifest.id}' is not a shape-preserving pass-through node and "
            "cannot be bypassed"
        )

    mapping: dict[str, str] = {}
    for out_port in manifest.outputs:
        matching_required = [p for p in manifest.inputs if p.type == out_port.type and p.required]
        if len(matching_required) != 1:
            raise GraphTransformError(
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
    except GraphTransformError:
        return False


def _semantic_role(manifest: NodeManifest) -> str:
    if manifest.id in _SEMANTIC_ROLE_GROUPS:
        return _SEMANTIC_ROLE_GROUPS[manifest.id]
    cat = (
        manifest.category.value
        if isinstance(manifest.category, NodeCategory)
        else str(manifest.category)
    )
    return f"cat:{cat}:{manifest.id}"


def _nodes_inside_control_flow_cycles(graph: GraphDefinition) -> set[str]:
    """Return node IDs participating in loop_node feedback structures (ineligible for swaps)."""
    loop_ids = {n.id for n in graph.nodes if n.type in _CONTROL_FLOW_IDS}
    if not loop_ids:
        return set()
    affected = set(loop_ids)
    for edge in graph.edges:
        if edge.source_node in loop_ids:
            affected.add(edge.target_node)
        if edge.target_node in loop_ids:
            affected.add(edge.source_node)
    return affected


def _find_node(graph: GraphDefinition, node_id: str | None, *, label: str) -> GraphNode:
    if not node_id:
        raise GraphTransformError(f"Missing {label} node id for swap operation")
    for n in graph.nodes:
        if n.id == node_id:
            return n
    raise GraphTransformError(f"Node '{node_id}' not found in {label} graph")


def compute_replace_port_mapping(
    old_manifest: NodeManifest,
    new_manifest: NodeManifest,
    used_in_ports: set[str],
    used_out_ports: set[str],
    explicit_mapping: dict[str, str] | None = None,
) -> dict[str, str]:
    """Compute an unambiguous mapping from old ports to new ports (`in:<p>`, `out:<p>`)."""
    explicit = explicit_mapping or {}
    old_in = {p.name: p for p in old_manifest.inputs}
    old_out = {p.name: p for p in old_manifest.outputs}
    new_in = {p.name: p for p in new_manifest.inputs}
    new_out = {p.name: p for p in new_manifest.outputs}
    resolved: dict[str, str] = {}

    for pname in sorted(used_in_ports):
        if pname not in old_in:
            raise GraphTransformError(f"Unknown source input port '{pname}'")
        src_type = old_in[pname].type
        override = explicit.get(f"in:{pname}")
        if override is not None:
            if override not in new_in or new_in[override].type != src_type:
                raise GraphTransformError(
                    f"Explicit input port mapping 'in:{pname}->{override}' has incompatible type"
                )
            resolved[f"in:{pname}"] = override
            continue
        if pname in new_in and new_in[pname].type == src_type:
            resolved[f"in:{pname}"] = pname
            continue
        type_matches = [p.name for p in new_manifest.inputs if p.type == src_type]
        if len(type_matches) != 1:
            raise GraphTransformError(
                f"Ambiguous or missing input port mapping for '{pname}' ({src_type.value}) "
                f"on replacement node '{new_manifest.id}'"
            )
        resolved[f"in:{pname}"] = type_matches[0]

    for pname in sorted(used_out_ports):
        if pname not in old_out:
            raise GraphTransformError(f"Unknown source output port '{pname}'")
        src_type = old_out[pname].type
        override = explicit.get(f"out:{pname}")
        if override is not None:
            if override not in new_out or new_out[override].type != src_type:
                raise GraphTransformError(
                    f"Explicit output port mapping 'out:{pname}->{override}' has incompatible type"
                )
            resolved[f"out:{pname}"] = override
            continue
        if pname in new_out and new_out[pname].type == src_type:
            resolved[f"out:{pname}"] = pname
            continue
        type_matches = [p.name for p in new_manifest.outputs if p.type == src_type]
        if len(type_matches) != 1:
            raise GraphTransformError(
                f"Ambiguous or missing output port mapping for '{pname}' ({src_type.value}) "
                f"on replacement node '{new_manifest.id}'"
            )
        resolved[f"out:{pname}"] = type_matches[0]

    return resolved


def remap_node_ports(
    node_id: str,
    edges: list[GraphEdge],
    port_mapping: dict[str, str],
) -> list[GraphEdge]:
    """Rewrite incoming/outgoing edges for *node_id* using explicit `in:` / `out:` mappings."""
    remapped: list[GraphEdge] = []
    for edge in edges:
        next_edge = edge.model_copy(deep=True)
        if next_edge.target_node == node_id:
            mapped_in = port_mapping.get(f"in:{next_edge.target_port}")
            if not mapped_in:
                raise GraphTransformError(
                    f"Missing input port mapping for '{node_id}.{next_edge.target_port}'"
                )
            next_edge.target_port = mapped_in
        if next_edge.source_node == node_id:
            mapped_out = port_mapping.get(f"out:{next_edge.source_port}")
            if not mapped_out:
                raise GraphTransformError(
                    f"Missing output port mapping for '{node_id}.{next_edge.source_port}'"
                )
            next_edge.source_port = mapped_out
        remapped.append(next_edge)
    return remapped


def config_transplant(
    base_graph: GraphDefinition,
    candidate_graph: GraphDefinition,
    *,
    target_node_id: str,
    source_node_id: str,
) -> tuple[GraphDefinition, dict[str, Any]]:
    """Copy exact validated config from *source_node_id* onto same-type *target_node_id*."""
    base_copy = base_graph.model_copy(deep=True)
    target = _find_node(base_copy, target_node_id, label="target")
    source = _find_node(candidate_graph, source_node_id, label="candidate")
    if target.type != source.type:
        raise GraphTransformError(
            f"config_transplant requires identical node types ({target.type!r} != {source.type!r})"
        )
    if target.id in _nodes_inside_control_flow_cycles(base_copy):
        raise GraphTransformError(f"Node '{target.id}' sits on a control-flow boundary")

    old_cfg = copy.deepcopy(target.config)
    target.config = copy.deepcopy(source.config)
    diff = {
        "kind": "config_transplant",
        "target_node_id": target.id,
        "source_node_id": source.id,
        "node_type": target.type,
        "before_config": old_cfg,
        "after_config": copy.deepcopy(target.config),
    }
    return base_copy, diff


def replace_node(
    base_graph: GraphDefinition,
    candidate_graph: GraphDefinition,
    *,
    target_node_id: str,
    source_node_id: str,
    registry: NodeRegistry,
    port_mapping: dict[str, str] | None = None,
) -> tuple[GraphDefinition, dict[str, Any], dict[str, str]]:
    """Replace *target_node_id* type + config with *source_node_id* if safe."""
    base_copy = base_graph.model_copy(deep=True)
    target = _find_node(base_copy, target_node_id, label="target")
    source = _find_node(candidate_graph, source_node_id, label="candidate")

    if target.type in _IO_TERMINAL_IDS or source.type in _IO_TERMINAL_IDS:
        raise GraphTransformError("Terminal I/O nodes cannot be replaced")
    if target.id in _nodes_inside_control_flow_cycles(base_copy):
        raise GraphTransformError(f"Node '{target.id}' participates in control-flow logic")
    if target.type not in registry or source.type not in registry:
        raise GraphTransformError("Unknown node type in swap operation")

    old_mfst = registry.get_manifest(target.type)
    new_mfst = registry.get_manifest(source.type)
    if _semantic_role(old_mfst) != _semantic_role(new_mfst):
        raise GraphTransformError(
            f"Semantic mismatch: cannot replace '{target.type}' ({_semantic_role(old_mfst)}) "
            f"with '{source.type}' ({_semantic_role(new_mfst)})"
        )

    used_in = {e.target_port for e in base_copy.edges if e.target_node == target.id}
    used_out = {e.source_port for e in base_copy.edges if e.source_node == target.id}
    resolved_map = compute_replace_port_mapping(
        old_mfst, new_mfst, used_in, used_out, port_mapping
    )
    new_edges = remap_node_ports(target.id, base_copy.edges, resolved_map)

    old_type = target.type
    old_cfg = copy.deepcopy(target.config)
    target.type = source.type
    target.config = copy.deepcopy(source.config)
    base_copy.edges = new_edges

    diff = {
        "kind": "replace_node",
        "target_node_id": target.id,
        "source_node_id": source.id,
        "before_type": old_type,
        "after_type": target.type,
        "before_config": old_cfg,
        "after_config": copy.deepcopy(target.config),
        "port_mapping": resolved_map,
    }
    return base_copy, diff, resolved_map


def _pick_unique_upstream_port(
    graph: GraphDefinition,
    registry: NodeRegistry,
    port_type: PortType,
    exclude_node_id: str | None = None,
) -> tuple[str, str]:
    matches: list[tuple[str, str]] = []
    for n in graph.nodes:
        if n.id == exclude_node_id or n.type not in registry:
            continue
        mfst = registry.get_manifest(n.type)
        # Prefer original query_input when Query is needed so post-retrieval steps get raw query.
        if port_type == PortType.QUERY and n.type == "query_input":
            for op in mfst.outputs:
                if op.type == port_type:
                    return (n.id, op.name)
        for op in mfst.outputs:
            if op.type == port_type:
                matches.append((n.id, op.name))
    if len(matches) != 1:
        raise GraphTransformError(
            f"Cannot resolve unique upstream output for auxiliary required port type "
            f"'{port_type.value}' (found {len(matches)})"
        )
    return matches[0]


def insert_node(
    base_graph: GraphDefinition,
    candidate_graph: GraphDefinition,
    *,
    source_node_id: str,
    registry: NodeRegistry,
    target_edge: GraphEdge | None = None,
) -> tuple[GraphDefinition, dict[str, Any], dict[str, str]]:
    """Insert pass-through *source_node_id* from candidate into *base_graph* along an edge."""
    base_copy = base_graph.model_copy(deep=True)
    source = _find_node(candidate_graph, source_node_id, label="candidate")
    if source.type not in registry:
        raise GraphTransformError(f"Unknown node type '{source.type}'")
    mfst = registry.get_manifest(source.type)
    passthrough_map = compute_bypass_port_mapping(mfst)

    # Choose a unique primary output->input port pair matching an edge in base_graph
    out_port = mfst.outputs[0]
    in_port_name = passthrough_map[out_port.name]
    if len(mfst.outputs) != 1:
        raise GraphTransformError(
            f"Cannot automatically insert multi-output node '{source.id}' ({source.type})"
        )

    cf_nodes = _nodes_inside_control_flow_cycles(base_copy)
    chosen_edge = target_edge
    if chosen_edge is None:
        candidate_edges: list[GraphEdge] = []
        for e in base_copy.edges:
            if e.source_node in cf_nodes or e.target_node in cf_nodes:
                continue
            src_node = _find_node(base_copy, e.source_node, label="base")
            if src_node.type not in registry:
                continue
            src_mfst = registry.get_manifest(src_node.type)
            src_port = next((p for p in src_mfst.outputs if p.name == e.source_port), None)
            if src_port is not None and src_port.type == out_port.type:
                # Never insert upstream of chunker/embedder/retriever when semantic role expects
                # post-retrieval context; check target role sanity.
                if _semantic_role(mfst) == "post_retrieval" and _semantic_role(src_mfst) not in (
                    "retriever",
                    "post_retrieval",
                ):
                    continue
                candidate_edges.append(e)
        if len(candidate_edges) != 1:
            raise GraphTransformError(
                f"Expected 1 unambiguous insertion edge for '{source.id}' "
                f"({out_port.type.value}), found {len(candidate_edges)}"
            )
        chosen_edge = candidate_edges[0]

    new_id = source.id
    if any(n.id == new_id for n in base_copy.nodes):
        new_id = f"swap_{source.id}"
        idx = 2
        while any(n.id == new_id for n in base_copy.nodes):
            new_id = f"swap_{source.id}_{idx}"
            idx += 1

    new_node = GraphNode(
        id=new_id,
        type=source.type,
        config=copy.deepcopy(source.config),
        position=copy.deepcopy(source.position),
    )

    # Verify chosen edge actually exists cleanly in base_copy
    new_edges: list[GraphEdge] = []
    replaced_edge = False
    for e in base_copy.edges:
        if (
            e.source_node == chosen_edge.source_node
            and e.source_port == chosen_edge.source_port
            and e.target_node == chosen_edge.target_node
            and e.target_port == chosen_edge.target_port
            and not replaced_edge
        ):
            new_edges.append(
                GraphEdge(
                    source_node=chosen_edge.source_node,
                    source_port=chosen_edge.source_port,
                    target_node=new_id,
                    target_port=in_port_name,
                )
            )
            new_edges.append(
                GraphEdge(
                    source_node=new_id,
                    source_port=out_port.name,
                    target_node=chosen_edge.target_node,
                    target_port=chosen_edge.target_port,
                )
            )
            replaced_edge = True
        else:
            new_edges.append(e)
    if not replaced_edge:
        raise GraphTransformError("Target insertion edge was not found in base graph")

    port_map = {
        f"in:{in_port_name}": chosen_edge.source_port,
        f"out:{out_port.name}": chosen_edge.target_port,
    }
    for inp in mfst.inputs:
        if inp.required and inp.name != in_port_name:
            up_id, up_port = _pick_unique_upstream_port(
                base_copy, registry, inp.type, exclude_node_id=new_id
            )
            new_edges.append(
                GraphEdge(
                    source_node=up_id,
                    source_port=up_port,
                    target_node=new_id,
                    target_port=inp.name,
                )
            )
            port_map[f"aux:{inp.name}"] = f"{up_id}.{up_port}"

    base_copy.nodes.append(new_node)
    base_copy.edges = new_edges
    diff = {
        "kind": "insert_node",
        "inserted_node_id": new_id,
        "source_node_id": source.id,
        "node_type": source.type,
        "split_edge": chosen_edge.model_dump(mode="json"),
        "config": copy.deepcopy(source.config),
    }
    return base_copy, diff, port_map


def splice_out_node(
    base_graph: GraphDefinition,
    *,
    target_node_id: str,
    registry: NodeRegistry,
) -> tuple[GraphDefinition, dict[str, Any], dict[str, str]]:
    """Remove pass-through *target_node_id* and reconnect upstream producers to consumers."""
    base_copy = base_graph.model_copy(deep=True)
    target = _find_node(base_copy, target_node_id, label="target")
    if target.id in _nodes_inside_control_flow_cycles(base_copy):
        raise GraphTransformError(f"Node '{target.id}' sits on a control-flow boundary")
    if target.type not in registry:
        raise GraphTransformError(f"Unknown node type '{target.type}'")

    mfst = registry.get_manifest(target.type)
    passthrough_map = compute_bypass_port_mapping(mfst)

    incoming_by_port: dict[str, list[GraphEdge]] = {}
    outgoing_by_port: dict[str, list[GraphEdge]] = {}
    kept_edges: list[GraphEdge] = []
    for e in base_copy.edges:
        if e.target_node == target.id:
            incoming_by_port.setdefault(e.target_port, []).append(e)
        elif e.source_node == target.id:
            outgoing_by_port.setdefault(e.source_port, []).append(e)
        else:
            kept_edges.append(e)

    seen_sigs = {(e.source_node, e.source_port, e.target_node, e.target_port) for e in kept_edges}
    for out_port, out_edges in outgoing_by_port.items():
        in_port = passthrough_map.get(out_port)
        if not in_port or not incoming_by_port.get(in_port):
            raise GraphTransformError(
                f"Cannot splice out '{target.id}': no incoming edge on mapped port '{in_port}'"
            )
        for in_edge in incoming_by_port[in_port]:
            for out_edge in out_edges:
                sig = (
                    in_edge.source_node,
                    in_edge.source_port,
                    out_edge.target_node,
                    out_edge.target_port,
                )
                if sig not in seen_sigs:
                    seen_sigs.add(sig)
                    kept_edges.append(
                        GraphEdge(
                            source_node=sig[0],
                            source_port=sig[1],
                            target_node=sig[2],
                            target_port=sig[3],
                        )
                    )

    base_copy.nodes = [n for n in base_copy.nodes if n.id != target.id]
    base_copy.edges = kept_edges
    diff = {
        "kind": "splice_out_node",
        "removed_node_id": target.id,
        "node_type": target.type,
        "removed_config": copy.deepcopy(target.config),
        "passthrough_map": passthrough_map,
    }
    return base_copy, diff, passthrough_map


def check_graph_index_compatibility(
    graph: GraphDefinition,
    store: Any,
) -> list[str]:
    """Return index/embedder compatibility errors or warnings for a graph against RunStore."""
    issues: list[str] = []
    if store is None:
        return issues

    embedders = [
        n
        for n in graph.nodes
        if n.type == "litellm_embedder" and not bool(n.config.get(BYPASS_CONFIG_KEY, False))
    ]
    retrievers = [
        n
        for n in graph.nodes
        if n.type in ("vector_retriever", "lancedb_store")
        and not bool(n.config.get(BYPASS_CONFIG_KEY, False))
    ]

    for ret in retrievers:
        default_tbl = "default_table" if ret.type == "lancedb_store" else "chunks"
        table = str((ret.config or {}).get("table_name") or default_tbl)
        rec = store.get_index_record(table) if hasattr(store, "get_index_record") else None
        if rec is None:
            continue
        rec_model = str(rec.get("embedder_model") or "")
        rec_dim = rec.get("dimension")
        for emb in embedders:
            ecfg = emb.config or {}
            em = str(ecfg.get("model") or "")
            ed = ecfg.get("dimension")
            if rec_model and em and rec_model != em:
                issues.append(f"Embedder '{em}' mismatches index '{table}' model '{rec_model}'")
            if rec_dim and ed and int(rec_dim) != int(ed):
                issues.append(
                    f"Embedder dimension {ed} mismatches index '{table}' dimension {rec_dim}"
                )
    return issues


def apply_and_validate_swap(
    *,
    operation: SwapOperation,
    graph_a: GraphDefinition,
    graph_b: GraphDefinition,
    registry: NodeRegistry,
    store: Any = None,
) -> tuple[GraphDefinition, dict[str, Any]]:
    """Apply an explicit `SwapOperation` and enforce the 8-point swap validation gate."""
    from engine.security import compute_workflow_trust_hash
    from engine.validation import GraphValidationError, validate_graph

    base_graph = graph_a if operation.base_side == "a" else graph_b
    cand_graph = graph_b if operation.base_side == "a" else graph_a

    base_hash = compute_graph_hash(base_graph)
    base_trust_hash = compute_workflow_trust_hash(base_graph.model_dump(mode="json"))

    used_map: dict[str, str] = dict(operation.port_mapping or {})
    if operation.kind == "config_transplant":
        swapped_graph, diff = config_transplant(
            base_graph,
            cand_graph,
            target_node_id=operation.target_node_id or "",
            source_node_id=operation.source_node_id or "",
        )
    elif operation.kind == "replace_node":
        swapped_graph, diff, used_map = replace_node(
            base_graph,
            cand_graph,
            target_node_id=operation.target_node_id or "",
            source_node_id=operation.source_node_id or "",
            registry=registry,
            port_mapping=used_map or None,
        )
    elif operation.kind == "insert_node":
        swapped_graph, diff, used_map = insert_node(
            base_graph,
            cand_graph,
            source_node_id=operation.source_node_id or "",
            registry=registry,
            target_edge=operation.target_edge,
        )
    elif operation.kind == "splice_out_node":
        swapped_graph, diff, used_map = splice_out_node(
            base_graph,
            target_node_id=operation.target_node_id or "",
            registry=registry,
        )
    else:
        raise GraphTransformError(f"Unsupported swap operation: {operation.kind!r}")

    # Gate check: Graph structure & config Pydantic/DAG validation
    try:
        validate_graph(swapped_graph, registry)
    except GraphValidationError as exc:
        raise GraphTransformError("; ".join(exc.errors)) from exc

    # Gate check: Index / embedder compatibility
    idx_issues = check_graph_index_compatibility(swapped_graph, store)
    if idx_issues:
        raise GraphTransformError("; ".join(idx_issues))

    swapped_hash = compute_graph_hash(swapped_graph)
    swapped_trust_hash = compute_workflow_trust_hash(swapped_graph.model_dump(mode="json"))

    diff_payload = {
        **diff,
        "base_side": operation.base_side,
        "base_graph_hash": base_hash,
        "swapped_graph_hash": swapped_hash,
        "port_mapping": used_map,
        "trust_changed": swapped_trust_hash != base_trust_hash,
        "swapped_trust_hash": swapped_trust_hash,
    }
    return swapped_graph, diff_payload
