"""Graph validation — reject invalid graphs with node-addressed errors.

Validation rules (hard rule 6):
1. Unknown node type → reject, naming the node.
2. Port type mismatch on an edge → reject, naming both nodes.
3. Missing required input → reject, naming the node and port.
4. Cycle detected → reject (DAG-only until phase 4).

LangChain and LangGraph must NEVER be imported here (D8).
"""

from __future__ import annotations

from collections import defaultdict, deque
from typing import Any

from engine.graph import GraphDefinition
from engine.manifest import PortDef
from engine.registry import NodeRegistry

MAX_GRAPH_NODES = 200
MAX_GRAPH_EDGES = 1000
_RESERVED_NODE_IDS = frozenset({"__start__", "__end__"})


class GraphValidationError(Exception):
    """Raised when graph validation fails.  ``errors`` lists every problem."""

    def __init__(self, errors: list[str]) -> None:
        self.errors = errors
        super().__init__(
            f"Graph validation failed with {len(errors)} error(s):\n"
            + "\n".join(f"  - {e}" for e in errors)
        )


def validate_graph(
    graph: GraphDefinition,
    registry: NodeRegistry,
    *,
    mode: str | None = None,
    store: Any = None,
    default_lancedb_uri: str | None = None,
) -> None:
    """Validate *graph* against *registry*.

    Raises :class:`GraphValidationError` if any rule is violated.
    """
    errors: list[str] = []

    if len(graph.nodes) > MAX_GRAPH_NODES:
        raise GraphValidationError(
            [f"Graph has {len(graph.nodes)} nodes; maximum allowed is {MAX_GRAPH_NODES}"]
        )
    if len(graph.edges) > MAX_GRAPH_EDGES:
        raise GraphValidationError(
            [f"Graph has {len(graph.edges)} edges; maximum allowed is {MAX_GRAPH_EDGES}"]
        )

    # --- 1. Unknown node types & ID validity ----------------------------------
    seen_ids: set[str] = set()
    node_manifests: dict[str, object] = {}  # node instance id → manifest
    for gnode in graph.nodes:
        if not gnode.id or not str(gnode.id).strip():
            errors.append("Node ID must not be empty")
            continue
        if gnode.id in _RESERVED_NODE_IDS:
            errors.append(f"Node ID '{gnode.id}' is reserved")
            continue
        if gnode.id in seen_ids:
            errors.append(f"Duplicate node ID '{gnode.id}'")
            continue
        seen_ids.add(gnode.id)
        if gnode.type not in registry:
            errors.append(f"Node '{gnode.id}': unknown node type '{gnode.type}'")
        else:
            node_manifests[gnode.id] = registry.get_manifest(gnode.type)

    # Early exit — can't check ports/edges if types are unknown.
    if errors:
        raise GraphValidationError(errors)

    # Build lookup helpers
    def _port_map(ports: list[PortDef]) -> dict[str, PortDef]:
        return {p.name: p for p in ports}

    # For each node instance, build port lookups from the manifest.
    node_output_ports: dict[str, dict[str, PortDef]] = {}
    node_input_ports: dict[str, dict[str, PortDef]] = {}
    for gnode in graph.nodes:
        m = registry.get_manifest(gnode.type)
        node_output_ports[gnode.id] = _port_map(m.outputs)
        node_input_ports[gnode.id] = _port_map(m.inputs)

    # --- 2 & 3a. Validate edges: port existence and type compatibility --------
    satisfied_inputs: dict[str, set[str]] = defaultdict(set)  # node_id → set of port names

    for edge in graph.edges:
        # Source port exists?
        src_ports = node_output_ports.get(edge.source_node, {})
        if edge.source_port not in src_ports:
            errors.append(f"Node '{edge.source_node}': has no output port '{edge.source_port}'")
            continue

        # Target port exists?
        tgt_ports = node_input_ports.get(edge.target_node, {})
        if edge.target_port not in tgt_ports:
            errors.append(f"Node '{edge.target_node}': has no input port '{edge.target_port}'")
            continue

        # Type compatibility
        src_type = src_ports[edge.source_port].type
        tgt_type = tgt_ports[edge.target_port].type
        if src_type != tgt_type:
            errors.append(
                f"Edge '{edge.source_node}.{edge.source_port}' → "
                f"'{edge.target_node}.{edge.target_port}': "
                f"port type mismatch ({src_type.value} → {tgt_type.value})"
            )
        else:
            satisfied_inputs[edge.target_node].add(edge.target_port)

    # --- 3b. Missing required inputs ------------------------------------------
    for gnode in graph.nodes:
        for port_name, port_def in node_input_ports[gnode.id].items():
            if port_def.required and port_name not in satisfied_inputs[gnode.id]:
                errors.append(
                    f"Node '{gnode.id}': required input port '{port_name}' is not connected"
                )

    # --- 4. Cycle & loop validation (Decision P4-D4) -------------------------
    _check_cycles_and_loops(graph, node_manifests, errors)

    # --- 5. Pre-execution chunker config validation (Stage 3) -----------------
    _check_node_configs(graph, errors)

    # --- 6. Strictly read-only, single-KB guard for query workflows -----------
    if mode == "query":
        _check_query_workflow_kb_rules(
            graph, errors, store=store, default_lancedb_uri=default_lancedb_uri
        )

    if errors:
        raise GraphValidationError(errors)


def _node_kb_binding_key(
    gnode: Any,
    *,
    store: Any = None,
    default_lancedb_uri: str | None = None,
) -> tuple[str, str] | None:
    cfg = gnode.config if isinstance(gnode.config, dict) else {}
    if bool(cfg.get("__bypass__", False)):
        return None
    kb_id = str(cfg.get("knowledge_base_id") or "").strip()
    if kb_id:
        if store is not None:
            kb = store.get_knowledge_base(kb_id)
            if kb is not None:
                from engine.kb_locks import kb_lock_key

                return (
                    "binding",
                    "::".join(kb_lock_key(kb["backend"], kb["uri"], kb["collection_name"])),
                )
        return ("kb", kb_id)
    table_name = str(cfg.get("table_name") or "").strip()
    if gnode.type == "bm25_retriever":
        if not table_name:
            return None
        eff_name = table_name
    elif gnode.type in ("vector_retriever", "lancedb_store"):
        eff_name = table_name or "default_table"
    else:
        return None

    from engine.kb_locks import kb_lock_key
    from engine.paths import resolve_lancedb_uri

    raw_uri = str(cfg.get("uri") or "").strip() or None
    eff_uri = (
        str(resolve_lancedb_uri(raw_uri, default_lancedb_uri=default_lancedb_uri))
        if default_lancedb_uri is not None
        else (raw_uri or "")
    )
    return ("binding", "::".join(kb_lock_key("lancedb", eff_uri, eff_name)))


def _check_query_workflow_kb_rules(
    graph: GraphDefinition,
    errors: list[str],
    *,
    store: Any = None,
    default_lancedb_uri: str | None = None,
) -> None:
    """Enforce read-only, single-Knowledge-Base semantics for ``mode='query'`` graphs."""
    wired_chunks_targets = {e.target_node for e in graph.edges if e.target_port == "chunks"}
    bindings: list[tuple[str, str, tuple[str, str]]] = []
    for gnode in graph.nodes:
        if gnode.type == "lancedb_store" and gnode.id in wired_chunks_targets:
            errors.append(
                f"Node '{gnode.id}': query workflows are strictly read-only and cannot write "
                "chunks to a Knowledge Base. Move document ingestion to an Ingestion Pipeline."
            )
            continue
        key = _node_kb_binding_key(gnode, store=store, default_lancedb_uri=default_lancedb_uri)
        if key is not None:
            bindings.append((gnode.id, gnode.type, key))

    distinct_keys = {k for _, _, k in bindings}
    if len(distinct_keys) > 1:
        details = ", ".join(f"{nid} ({ntype} -> {k[1]})" for nid, ntype, k in bindings)
        errors.append(
            "Query workflows must consume a single Knowledge Base across all retrieval nodes, "
            f"but found multiple targets: {details}."
        )


def _check_node_configs(graph: GraphDefinition, errors: list[str]) -> None:
    """Validate execution-time node constraints without blocking legacy deserialization."""
    has_chunker = any(n.type in ("recursive_chunker", "token_chunker") for n in graph.nodes)
    if not has_chunker:
        return
    from nodes.chunker import validate_chunker_config_errors

    for gnode in graph.nodes:
        if gnode.type in ("recursive_chunker", "token_chunker"):
            errors.extend(
                validate_chunker_config_errors(gnode.type, gnode.config, node_id=gnode.id)
            )


def _find_cycle_nodes(node_ids: set[str], edges: list[tuple[str, str]]) -> list[str]:
    """Return sorted node IDs belonging to any cycle in the induced subgraph."""
    adj: dict[str, set[str]] = defaultdict(set)
    in_degree: dict[str, int] = {nid: 0 for nid in node_ids}
    for src, tgt in edges:
        if src in node_ids and tgt in node_ids and tgt not in adj[src]:
            adj[src].add(tgt)
            in_degree[tgt] += 1

    queue = deque(nid for nid, deg in in_degree.items() if deg == 0)
    visited = 0
    while queue:
        nid = queue.popleft()
        visited += 1
        for neighbour in adj.get(nid, set()):
            in_degree[neighbour] -= 1
            if in_degree[neighbour] == 0:
                queue.append(neighbour)

    if visited == len(node_ids):
        return []
    return [nid for nid, deg in in_degree.items() if deg > 0]


def _is_bounded_loop_manifest(manifest: Any) -> bool:
    """Return True iff *manifest* is a genuine bounded loop controller."""
    caps = set(getattr(manifest, "capabilities", []) or [])
    out_names = {p.name for p in (getattr(manifest, "outputs", []) or [])}
    return "bounded" in caps and {"retry_query", "final_context"}.issubset(out_names)


def _check_cycles_and_loops(
    graph: GraphDefinition,
    node_manifests: dict[str, Any],
    errors: list[str],
) -> None:
    """Reject unguarded cycles; verify removing genuine ``loop_node``s leaves a DAG.

    Additionally requires every genuine ``loop_node`` to have a reachable non-loop
    entry and at least one reachable exit path via ``final_context`` / ``final_query``.
    """
    # Direct self-loops on any node (including loop -> loop) are never valid
    for edge in graph.edges:
        if edge.source_node == edge.target_node:
            errors.append(f"Node '{edge.source_node}' cannot have a direct self-loop edge")

    loop_ids = {
        n.id
        for n in graph.nodes
        if n.type == "loop_node" and _is_bounded_loop_manifest(node_manifests.get(n.id))
    }
    all_node_ids = {n.id for n in graph.nodes}
    non_loop_ids = {n.id for n in graph.nodes if n.id not in loop_ids}
    non_loop_edges = [
        (e.source_node, e.target_node)
        for e in graph.edges
        if e.source_node not in loop_ids and e.target_node not in loop_ids
    ]

    unguarded_cycle = _find_cycle_nodes(non_loop_ids, non_loop_edges)
    if unguarded_cycle:
        errors.append(
            "Graph contains an unguarded cycle involving node(s): "
            f"{', '.join(repr(n) for n in unguarded_cycle)}"
        )

    if not loop_ids:
        return

    # Removing loop_node retry_query edges must also leave the entire graph acyclic
    # (prevents done-exit cycles back into loop_node or cross-loop cycles).
    non_retry_edges = [
        (e.source_node, e.target_node)
        for e in graph.edges
        if not (e.source_node in loop_ids and e.source_port == "retry_query")
    ]
    exit_cycle = _find_cycle_nodes(all_node_ids, non_retry_edges)
    if exit_cycle:
        errors.append(
            "Graph contains an invalid cycle on a non-retry exit path involving node(s): "
            f"{', '.join(repr(n) for n in exit_cycle)}"
        )

    # Verify external-root reachability (without traversing retry_query edges) & done exits
    forward_non_retry: dict[str, set[str]] = defaultdict(set)
    for src, tgt in non_retry_edges:
        forward_non_retry[src].add(tgt)

    root_candidates = [
        nid for nid in non_loop_ids if all(e.target_node != nid for e in graph.edges)
    ]
    reachable_from_root: set[str] = set()
    bfs = deque(root_candidates)
    while bfs:
        cur = bfs.popleft()
        if cur in reachable_from_root:
            continue
        reachable_from_root.add(cur)
        for nxt in forward_non_retry.get(cur, set()):
            if nxt not in reachable_from_root:
                bfs.append(nxt)

    forward_all: dict[str, set[str]] = defaultdict(set)
    for edge in graph.edges:
        forward_all[edge.source_node].add(edge.target_node)

    for lid in sorted(loop_ids):
        if lid not in reachable_from_root:
            errors.append(
                f"Loop node '{lid}' has no reachable entry path from an external start node"
            )

        done_targets = [
            e.target_node
            for e in graph.edges
            if e.source_node == lid and e.source_port in ("final_context", "final_query")
        ]
        if not done_targets:
            errors.append(
                f"Loop node '{lid}' must connect an exit edge from "
                "'final_context' or 'final_query'"
            )
            continue

        # Check done-exit paths reach terminal nodes and cannot loop back into lid
        seen_exit: set[str] = set()
        stack = list(done_targets)
        found_escape = False
        reenters_loop = False
        while stack:
            cur = stack.pop()
            if cur == lid:
                reenters_loop = True
                continue
            if cur in seen_exit:
                continue
            seen_exit.add(cur)
            outgoing = forward_all.get(cur, set())
            if not outgoing:
                found_escape = True
                continue
            for nxt in outgoing:
                if nxt == lid:
                    reenters_loop = True
                elif nxt not in seen_exit:
                    stack.append(nxt)

        if reenters_loop or not found_escape:
            errors.append(
                f"Loop node '{lid}' exit path loops back into '{lid}' without reaching an output"
            )
