"""Executor — compile layer and run orchestration.

THIS IS THE ONLY MODULE THAT MAY IMPORT ``langgraph`` OR ``langchain``.
An import-linter CI rule enforces this boundary.

The Executor interface wraps compilation (canvas graph JSON → LangGraph
StateGraph) and execution (stream events, cancel).
"""

from __future__ import annotations

import asyncio
import contextvars
import json
import time
import uuid
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Callable

if TYPE_CHECKING:
    from langgraph.graph import StateGraph  # noqa: F401

from engine.contracts import CONTROL_ROUTE_KEY, CONTROL_SKIPPED_KEY
from engine.events import RunEvent, RunEventType
from engine.graph import GraphDefinition, GraphEdge
from engine.registry import NodeRegistry
from engine.store import RunStore
from engine.validation import validate_graph
from engine.wrapper import make_wrapped_run

_STATE_GRAPH_CLS: Any = None
_RUN_DISPATCH_CTX: contextvars.ContextVar[dict[str, Any] | None] = contextvars.ContextVar(
    "ragshell_run_dispatch", default=None
)
_COMPILED_GRAPH_CACHE: dict[tuple[Any, ...], Any] = {}
_COMPILED_GRAPH_CACHE_MAX = 64


def _get_state_graph() -> Any:
    global _STATE_GRAPH_CLS
    if _STATE_GRAPH_CLS is None:
        from langgraph.graph import StateGraph

        _STATE_GRAPH_CLS = StateGraph
    return _STATE_GRAPH_CLS


def _get_or_compile_topology(graph: GraphDefinition, registry: NodeRegistry) -> Any:
    """Compile a topology-scoped LangGraph StateGraph once and cache across runs."""
    node_sig: list[tuple[str, str, tuple[str, ...], tuple[str, ...]]] = []
    manifests_by_id: dict[str, Any] = {}
    for gnode in graph.nodes:
        mfst = registry.get_manifest(gnode.type)
        manifests_by_id[gnode.id] = mfst
        node_sig.append(
            (
                gnode.id,
                gnode.type,
                tuple(p.name for p in mfst.inputs),
                tuple(p.name for p in mfst.outputs),
            )
        )

    edge_sig = tuple(
        (e.source_node, e.source_port, e.target_node, e.target_port) for e in graph.edges
    )
    topology_key = (tuple(node_sig), edge_sig)
    cached_compiled = _COMPILED_GRAPH_CACHE.get(topology_key)
    if cached_compiled is not None:
        return cached_compiled

    from typing import TypedDict  # noqa: E402

    annotations = _build_state_annotations(graph, registry)
    StateType = TypedDict("StateType", annotations)  # type: ignore[call-overload]
    sg = _get_state_graph()(StateType)

    def _make_node_fn(
        inp_map: dict[str, str],
        nid: str,
        in_port_names: tuple[str, ...],
        out_port_names: tuple[str, ...],
    ) -> Any:
        async def _node_fn(state: dict[str, Any]) -> dict[str, Any]:
            # 1. Dependency synchronization:
            # If any upstream branch has not finished yet, do not run prematurely.
            for state_k in inp_map.values():
                if state_k not in state:
                    return {}

            run_env = _RUN_DISPATCH_CTX.get()
            if run_env is None:
                raise RuntimeError("Missing run dispatch context for compiled graph execution.")
            wrapped_fn = run_env["wrapped"][nid]
            graph_inputs: dict[str, Any] = run_env["inputs"]

            # 2. Gather inputs from upstream state keys:
            node_inputs: dict[str, Any] = {}
            for port_name, state_k in inp_map.items():
                node_inputs[port_name] = state.get(state_k)

            # 3. For entry nodes (no incoming edges), receive from external graph inputs:
            if not inp_map:
                node_inputs.update(
                    _collect_entry_port_inputs(nid, in_port_names, out_port_names, graph_inputs)
                )

            outputs = await wrapped_fn(node_inputs)

            # 4. Write outputs to canonical state keys:
            result: dict[str, Any] = {}
            if outputs is not None:
                for pname in out_port_names:
                    result[_state_key(nid, pname)] = outputs.get(pname)
            return result

        return _node_fn

    for gnode in graph.nodes:
        mfst = manifests_by_id[gnode.id]
        input_mapping = _resolve_input_mapping(graph, gnode.id)
        in_names = tuple(p.name for p in mfst.inputs)
        out_names = tuple(p.name for p in mfst.outputs)
        sg.add_node(gnode.id, _make_node_fn(input_mapping, gnode.id, in_names, out_names))

    targets = {e.target_node for e in graph.edges}
    sources = {e.source_node for e in graph.edges}
    entry_nodes = [n.id for n in graph.nodes if n.id not in targets]
    terminal_nodes = [n.id for n in graph.nodes if n.id not in sources]

    if len(entry_nodes) == 1:
        sg.set_entry_point(entry_nodes[0])
    else:
        for eid in entry_nodes:
            sg.add_edge("__start__", eid)

    edge_pairs: set[tuple[str, str]] = set()
    for edge in graph.edges:
        pair = (edge.source_node, edge.target_node)
        if pair not in edge_pairs:
            edge_pairs.add(pair)
            sg.add_edge(edge.source_node, edge.target_node)

    for tid in terminal_nodes:
        sg.add_edge(tid, "__end__")

    compiled = sg.compile()
    if len(_COMPILED_GRAPH_CACHE) >= _COMPILED_GRAPH_CACHE_MAX:
        _COMPILED_GRAPH_CACHE.pop(next(iter(_COMPILED_GRAPH_CACHE)))
    _COMPILED_GRAPH_CACHE[topology_key] = compiled
    return compiled


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _collect_entry_port_inputs(
    nid: str,
    in_port_names: list[str] | tuple[str, ...],
    out_port_names: list[str] | tuple[str, ...],
    graph_inputs: dict[str, Any],
    *,
    skip_existing_out: bool = False,
) -> dict[str, Any]:
    """Read initial *graph_inputs* matching an entry node's ``node.port`` or ``port`` keys."""
    collected: dict[str, Any] = {}
    for pname in in_port_names:
        val = graph_inputs.get(f"{nid}.{pname}", graph_inputs.get(pname))
        if val is not None:
            collected[pname] = val
    for pname in out_port_names:
        if skip_existing_out and pname in collected:
            continue
        val = graph_inputs.get(f"{nid}.{pname}", graph_inputs.get(pname))
        if val is not None:
            collected[pname] = val
    return collected


def _state_key(node_id: str, port_name: str) -> str:
    """Canonical state key: ``<node_id>__<port_name>``."""
    return f"{node_id}__{port_name}"


def _build_state_annotations(graph: GraphDefinition, registry: NodeRegistry) -> dict[str, Any]:
    """Build the annotation dict for a per-graph TypedDict-style state.

    Each output port becomes a state key typed as ``Any``.
    """
    annotations: dict[str, Any] = {}
    for gnode in graph.nodes:
        manifest = registry.get_manifest(gnode.type)
        for port in manifest.outputs:
            annotations[_state_key(gnode.id, port.name)] = Any
    return annotations


def _resolve_input_mapping(
    graph: GraphDefinition,
    node_id: str,
) -> dict[str, str]:
    """For *node_id*, return ``{input_port_name: state_key}`` from edges."""
    mapping: dict[str, str] = {}
    for edge in graph.edges:
        if edge.target_node == node_id:
            mapping[edge.target_port] = _state_key(edge.source_node, edge.source_port)
    return mapping


# ---------------------------------------------------------------------------
# Executor
# ---------------------------------------------------------------------------


def _has_control_flow(graph: GraphDefinition) -> bool:
    """Return True if *graph* uses router branching or bounded loop control flow."""
    return any(n.type in ("router_node", "loop_node") for n in graph.nodes)


@dataclass
class _CFEdgeState:
    edge: GraphEdge
    status: str = "pending"  # "pending" | "active" | "dormant"
    value: Any = None
    seq: int = 0
    wave_pending: bool = False
    is_feedback: bool = False


async def _execute_control_flow_graph(
    *,
    graph: GraphDefinition,
    registry: NodeRegistry,
    store: RunStore,
    wrapped_map: dict[str, Any],
    inputs: dict[str, Any],
    run_id: str,
    emit: Callable[[RunEvent], None],
) -> dict[str, Any]:
    """Isolated deterministic scheduler for graphs with router_node / loop_node (P4-D7).

    Supports dormant branch skipping (marked '__skipped__' in Trace), multi-source
    same-port active-writer merges, synchronized multi-port joins, and bounded cycles.
    Standard DAGs stay on the fast cached LangGraph path.
    """
    node_by_id = {n.id: n for n in graph.nodes}
    manifests = {n.id: registry.get_manifest(n.type) for n in graph.nodes}
    edges = [_CFEdgeState(edge=e) for e in graph.edges]

    out_edges: dict[str, list[_CFEdgeState]] = {n.id: [] for n in graph.nodes}
    in_edges_by_port: dict[str, dict[str, list[_CFEdgeState]]] = {n.id: {} for n in graph.nodes}
    in_edges_all: dict[str, list[_CFEdgeState]] = {n.id: [] for n in graph.nodes}
    for es in edges:
        out_edges[es.edge.source_node].append(es)
        in_edges_by_port[es.edge.target_node].setdefault(es.edge.target_port, []).append(es)
        in_edges_all[es.edge.target_node].append(es)

    # Identify loop bodies and feedback edges per loop_node
    loop_bodies: dict[str, set[str]] = {}
    nested_iter_product = 1
    for gnode in graph.nodes:
        if gnode.type != "loop_node":
            continue
        cfg_max = max(1, int(gnode.config.get("max_iterations", 3) or 3))
        nested_iter_product = min(1000, nested_iter_product * cfg_max)

        # Forward reachability from loop.retry_query without crossing done ports or re-entering
        fwd_set: set[str] = set()
        q = [
            es.edge.target_node
            for es in out_edges[gnode.id]
            if es.edge.source_port == "retry_query"
        ]
        while q:
            cur = q.pop(0)
            if cur == gnode.id or cur in fwd_set:
                continue
            fwd_set.add(cur)
            for es in out_edges.get(cur, []):
                if es.edge.target_node != gnode.id and es.edge.target_node not in fwd_set:
                    q.append(es.edge.target_node)

        # Reverse reachability from loop back through fwd_set -> exact loop body
        rev_q = [
            es.edge.source_node for es in in_edges_all[gnode.id] if es.edge.source_node in fwd_set
        ]
        body: set[str] = set()
        while rev_q:
            cur = rev_q.pop(0)
            if cur in body:
                continue
            body.add(cur)
            for es in in_edges_all.get(cur, []):
                if es.edge.source_node in fwd_set and es.edge.source_node not in body:
                    rev_q.append(es.edge.source_node)

        loop_bodies[gnode.id] = body
        for es in edges:
            is_retry_out = es.edge.source_node == gnode.id and es.edge.source_port == "retry_query"
            if is_retry_out or (
                es.edge.source_node in body
                and (es.edge.target_node in body or es.edge.target_node == gnode.id)
            ):
                es.is_feedback = True

    executed_count: dict[str, int] = {n.id: 0 for n in graph.nodes}
    skipped_nodes: set[str] = set()
    last_trigger_seq: dict[str, int] = {n.id: 0 for n in graph.nodes}
    last_skip_seq: dict[str, int] = {n.id: 0 for n in graph.nodes}
    last_retry_query: dict[str, str] = {}
    canonical_state: dict[str, Any] = {}
    step_seq = 0
    total_executions = 0
    step_limit = max(25, len(graph.nodes) * (nested_iter_product + 4))

    def _should_skip(nid: str) -> bool:
        if nid in skipped_nodes:
            return False
        inc = in_edges_all[nid]
        if not inc:
            return False
        latest_edge_seq = max((es.seq for es in inc), default=0)
        if latest_edge_seq <= max(last_trigger_seq[nid], last_skip_seq[nid]):
            return False
        if any(es.wave_pending for es in inc):
            return False
        if any(not es.is_feedback and es.status == "pending" for es in inc):
            return False
        # Skip if ALL incoming edges across the entire node settled to dormant
        if all(es.status == "dormant" for es in inc):
            return True
        # Or if any REQUIRED input port has all incoming edges settled to dormant
        for port_def in manifests[nid].inputs:
            if not port_def.required:
                continue
            p_edges = in_edges_by_port[nid].get(port_def.name, [])
            if p_edges and all(es.status == "dormant" for es in p_edges):
                return True
        return False

    def _is_ready(nid: str) -> bool:
        if nid in skipped_nodes:
            return False
        inc = in_edges_all[nid]
        if not inc:
            return executed_count[nid] == 0

        port_defs = {p.name: p for p in manifests[nid].inputs}
        active_seqs: list[int] = []
        for pname, p_edges in in_edges_by_port[nid].items():
            # Any retry wave still in flight targeting this port -> wait!
            if any(es.wave_pending for es in p_edges):
                return False
            # Any non-feedback edge not yet resolved -> wait!
            if any(not es.is_feedback and es.status == "pending" for es in p_edges):
                return False
            act = [es for es in p_edges if es.status == "active"]
            is_req = port_defs[pname].required if pname in port_defs else True
            if is_req and not act:
                return False
            if not is_req and not act:
                # Optional connected port: wait unless all incoming edges are dormant
                if not all(es.status == "dormant" for es in p_edges):
                    return False
            active_seqs.extend(es.seq for es in act)

        if not active_seqs:
            return False
        return max(active_seqs) > last_trigger_seq[nid]

    while total_executions < step_limit:
        # 1. Propagate skipped state onto settled dormant branches
        progressed_skip = False
        for gnode in graph.nodes:
            nid = gnode.id
            if _should_skip(nid):
                skipped_nodes.add(nid)
                step_seq += 1
                last_skip_seq[nid] = step_seq
                skip_iter = max(1, executed_count[nid] + 1)
                store.write_node_run(
                    node_run_id=uuid.uuid4().hex,
                    run_id=run_id,
                    node_id=nid,
                    cache_key=f"skipped:{nid}:{skip_iter}",
                    inputs={},
                    outputs={CONTROL_SKIPPED_KEY: True},
                    duration_ms=0.0,
                    error=None,
                    iteration=skip_iter,
                    cache_hit=False,
                    original_duration_ms=0.0,
                )
                emit(
                    RunEvent(
                        type=RunEventType.FINISHED,
                        node_id=nid,
                        data={"skipped": True, "duration_ms": 0.0, "iteration": skip_iter},
                    )
                )
                for es in out_edges[nid]:
                    es.status = "dormant"
                    es.value = None
                    es.seq = step_seq
                    es.wave_pending = False
                progressed_skip = True
        if progressed_skip:
            continue

        # 2. Gather ready nodes for this wave
        ready_nodes = [gnode.id for gnode in graph.nodes if _is_ready(gnode.id)]
        if not ready_nodes:
            break

        async def _invoke_one(nid: str) -> tuple[str, int, dict[str, Any], dict[str, Any]]:
            inc = in_edges_all[nid]
            trigger_seq = max((es.seq for es in inc if es.status == "active"), default=-1)
            node_inputs: dict[str, Any] = {}
            if not inc:
                node_inputs = _collect_entry_port_inputs(
                    nid,
                    [p.name for p in manifests[nid].inputs],
                    [p.name for p in manifests[nid].outputs],
                    inputs,
                    skip_existing_out=True,
                )
            else:
                for pname, p_edges in in_edges_by_port[nid].items():
                    act = [es for es in p_edges if es.status == "active"]
                    if act:
                        latest_edge = max(act, key=lambda es: es.seq)
                        node_inputs[pname] = latest_edge.value

            outs = await wrapped_map[nid](node_inputs)
            return nid, trigger_seq, node_inputs, outs or {}

        wave_tasks = [asyncio.create_task(_invoke_one(nid)) for nid in ready_nodes]
        try:
            results = await asyncio.gather(*wave_tasks)
        except BaseException:
            for t in wave_tasks:
                if not t.done():
                    t.cancel()
            await asyncio.gather(*wave_tasks, return_exceptions=True)
            raise

        for nid, trigger_seq, node_inputs, outs in results:
            executed_count[nid] += 1
            total_executions += 1
            last_trigger_seq[nid] = max(trigger_seq, last_trigger_seq[nid])
            step_seq += 1
            mfst = manifests[nid]
            node_type = node_by_id[nid].type

            route = outs.get(CONTROL_ROUTE_KEY)
            if node_type == "loop_node" and route == "retry":
                clean_retry = str(outs.get("retry_query") or "").strip()
                if nid in last_retry_query and clean_retry == last_retry_query[nid]:
                    # Stop repeating identical retries: pull context/query from loop inputs
                    # because loop_node's retry output omits final_context and final_query.
                    route = "done"
                    outs = {
                        **outs,
                        CONTROL_ROUTE_KEY: "done",
                        "final_context": node_inputs.get("context") or [],
                        "final_query": str(node_inputs.get("query") or ""),
                    }
                    emit(
                        RunEvent(
                            type=RunEventType.PROGRESS,
                            node_id=nid,
                            data={
                                "reason": "unchanged_query_stop",
                                "query": clean_retry,
                            },
                        )
                    )
                else:
                    last_retry_query[nid] = clean_retry

            for p in mfst.outputs:
                if p.name in outs:
                    canonical_state[_state_key(nid, p.name)] = outs.get(p.name)

            if node_type == "router_node" and route in ("primary", "fallback"):
                active_prefix = f"{route}_"
                for es in out_edges[nid]:
                    if es.edge.source_port.startswith(active_prefix):
                        es.status = "active"
                        es.value = outs.get(es.edge.source_port)
                    else:
                        es.status = "dormant"
                        es.value = None
                    es.seq = step_seq
                    es.wave_pending = False
            elif node_type == "loop_node" and route in ("retry", "done"):
                if route == "retry":
                    body = loop_bodies.get(nid, set())
                    # Clear skipped flags inside the loop body so alternative router
                    # branches run cleanly on retry.
                    skipped_nodes.difference_update(body)
                    for es_body in edges:
                        if es_body.edge.source_node in body and (
                            es_body.edge.target_node in body or es_body.edge.target_node == nid
                        ):
                            es_body.wave_pending = True
                    for es in out_edges[nid]:
                        if es.edge.source_port == "retry_query":
                            es.status = "active"
                            es.value = outs.get("retry_query")
                            es.seq = step_seq
                            es.wave_pending = False
                        # final_context / final_query stay pending (deferred for future 'done')
                else:
                    for es in out_edges[nid]:
                        if es.edge.source_port in ("final_context", "final_query"):
                            es.status = "active"
                            es.value = outs.get(es.edge.source_port)
                        else:
                            es.status = "dormant"
                            es.value = None
                        es.seq = step_seq
                        es.wave_pending = False
            else:
                for es in out_edges[nid]:
                    es.status = "active"
                    es.value = outs.get(es.edge.source_port)
                    es.seq = step_seq
                    es.wave_pending = False

    if total_executions >= step_limit:
        raise RuntimeError(f"Control-flow execution exceeded step budget ({step_limit} steps)")

    unsettled = [
        nid for nid in node_by_id if executed_count[nid] == 0 and nid not in skipped_nodes
    ]
    pending_waves = [
        f"{es.edge.source_node}->{es.edge.target_node}" for es in edges if es.wave_pending
    ]
    if unsettled or pending_waves:
        raise RuntimeError(
            "Control-flow execution stalled cleanly before completion "
            f"(unsettled nodes: {unsettled}, pending waves: {pending_waves})"
        )

    return canonical_state


class _TraceTeeStore:
    """Forwards RunStore operations while recording raw in-memory node traces."""

    def __init__(self, inner: RunStore, collector: list[dict[str, Any]]) -> None:
        self._inner = inner
        self._collector = collector

    def write_node_run(self, **kwargs: Any) -> None:
        raw_outputs = kwargs.get("outputs")
        if raw_outputs is None and kwargs.get("outputs_json"):
            try:
                raw_outputs = json.loads(kwargs["outputs_json"])
            except Exception:
                raw_outputs = None
        self._collector.append(
            {
                "id": kwargs.get("node_run_id"),
                "run_id": kwargs.get("run_id"),
                "node_id": kwargs.get("node_id"),
                "cache_key": kwargs.get("cache_key"),
                "outputs": raw_outputs,
                "duration_ms": kwargs.get("duration_ms"),
                "error": kwargs.get("error"),
                "iteration": kwargs.get("iteration", 1),
                "cache_hit": kwargs.get("cache_hit", False),
                "original_duration_ms": kwargs.get("original_duration_ms"),
                "prompt_tokens": kwargs.get("prompt_tokens"),
                "completion_tokens": kwargs.get("completion_tokens"),
                "total_tokens": kwargs.get("total_tokens"),
                "tokens_partial": kwargs.get("tokens_partial", False),
                "cost_usd": kwargs.get("cost_usd"),
                "cost_source": kwargs.get("cost_source"),
                "request_count": kwargs.get("request_count", 0),
                "cached_original_cost_usd": kwargs.get("cached_original_cost_usd"),
                "cached_original_cost_source": kwargs.get("cached_original_cost_source"),
            }
        )
        self._inner.write_node_run(**kwargs)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)


class Executor:
    """Compiles a validated graph to a LangGraph ``StateGraph`` and runs it.

    One instance per run.  Checkpointer is off by default (large chunks
    would bloat checkpoint storage).
    """

    def __init__(
        self,
        graph: GraphDefinition,
        registry: NodeRegistry,
        store: RunStore,
        *,
        cache: dict[str, dict[str, Any]] | None = None,
        cache_timings: dict[str, float] | None = None,
        runtime_secrets: dict[str, str] | None = None,
        bypass_cache_nodes: set[str] | None = None,
        uncacheable_node_types: set[str] | None = None,
        variant_id: str | None = None,
        compare_group_id: str | None = None,
        workflow_id: str | None = None,
        request_fingerprint: str | None = None,
        default_lancedb_uri: str = ".ragshell/lancedb",
        trace_collector: list[dict[str, Any]] | None = None,
    ) -> None:
        self._graph = graph
        self._registry = registry
        self._store = store
        self._cache = cache if cache is not None else {}
        self._cache_timings = cache_timings
        self._runtime_secrets = runtime_secrets if runtime_secrets is not None else {}
        self._bypass_cache_nodes = bypass_cache_nodes if bypass_cache_nodes is not None else set()
        self._uncacheable_node_types = (
            uncacheable_node_types if uncacheable_node_types is not None else set()
        )
        self._variant_id = variant_id
        self._compare_group_id = compare_group_id
        self._workflow_id = workflow_id
        self._request_fingerprint = request_fingerprint
        self._default_lancedb_uri = default_lancedb_uri
        self._trace_collector = trace_collector
        self._run_id: str | None = None

    # -- Public API -----------------------------------------------------------

    def compile_and_run(
        self,
        inputs: dict[str, Any],
        *,
        run_id: str | None = None,
        emit: Callable[[RunEvent], None] | None = None,
    ) -> dict[str, Any]:
        """Validate, compile, and run the graph synchronously.

        Returns the final state dict (all output keys).
        """
        return asyncio.run(self.acompile_and_run(inputs, run_id=run_id, emit=emit))

    async def acompile_and_run(
        self,
        inputs: dict[str, Any],
        *,
        run_id: str | None = None,
        emit: Callable[[RunEvent], None] | None = None,
    ) -> dict[str, Any]:
        """Async version of :meth:`compile_and_run`."""
        run_t0 = time.perf_counter()
        # --- Validate ---------------------------------------------------------
        validate_graph(self._graph, self._registry)

        bypass_mappings: dict[str, dict[str, str]] = {}
        node_meta: list[tuple[Any, Any, Any]] = []
        for gnode in self._graph.nodes:
            mfst = self._registry.get_manifest(gnode.type)
            run_fn = self._registry.get_run_fn(gnode.type)
            if bool(gnode.config.get("__bypass__", False)):
                from engine.graph_transform import compute_bypass_port_mapping

                bypass_mappings[gnode.id] = compute_bypass_port_mapping(mfst)
            node_meta.append((gnode, mfst, run_fn))

        self._run_id = run_id or uuid.uuid4().hex
        active_run_id = self._run_id

        def _emit(event: RunEvent) -> None:
            if emit:
                emit(event)

        # Persist the run row before emitting STARTED so immediate GET /runs/{id}
        # reconciliations never race ahead of DB creation.
        self._store.create_run(
            run_id=active_run_id,
            graph_snapshot=self._graph.model_dump(mode="json"),
            workflow_id=self._workflow_id,
            variant_id=self._variant_id,
            compare_group_id=self._compare_group_id,
            request_fingerprint=self._request_fingerprint,
        )

        _emit(RunEvent(type=RunEventType.STARTED, data={"run_id": active_run_id}))

        # --- Prepare per-run node wrappers ------------------------------------
        is_control_flow = _has_control_flow(self._graph)
        compiled = (
            None if is_control_flow else _get_or_compile_topology(self._graph, self._registry)
        )
        wrapped_map: dict[str, Any] = {}
        iter_counts: dict[str, int] = {}
        active_store: Any = (
            _TraceTeeStore(self._store, self._trace_collector)
            if self._trace_collector is not None
            else self._store
        )
        for gnode, mfst, run_fn in node_meta:

            def _next_iter(nid: str = gnode.id) -> int:
                next_val = iter_counts.get(nid, 0) + 1
                iter_counts[nid] = next_val
                return next_val

            is_cacheable = bool(mfst.cacheable) and (
                gnode.type not in self._uncacheable_node_types
            )
            passthrough_map = bypass_mappings.get(gnode.id)

            wrapped_map[gnode.id] = make_wrapped_run(
                node_type=gnode.type,
                run_fn=run_fn,
                store=active_store,
                run_id=active_run_id,
                node_id=gnode.id,
                config=gnode.config,
                emit=_emit,
                cache=self._cache,
                cache_timings=self._cache_timings,
                runtime_secrets=self._runtime_secrets,
                bypass_cache=(gnode.id in self._bypass_cache_nodes),
                cacheable=is_cacheable,
                next_iteration=_next_iter,
                passthrough_map=passthrough_map,
                cache_salt=lambda g_type=gnode.type: self._registry.get_manifest(g_type).code_hash,
                default_lancedb_uri=self._default_lancedb_uri,
                workflow_id=self._workflow_id,
            )

        initial_state: dict[str, Any] = {}
        dispatch_token = _RUN_DISPATCH_CTX.set({"wrapped": wrapped_map, "inputs": inputs})
        run_finalized = False

        try:
            if is_control_flow:
                result = await _execute_control_flow_graph(
                    graph=self._graph,
                    registry=self._registry,
                    store=active_store,
                    wrapped_map=wrapped_map,
                    inputs=inputs,
                    run_id=active_run_id,
                    emit=_emit,
                )
            else:
                assert compiled is not None
                result = await compiled.ainvoke(initial_state)
        except asyncio.CancelledError:
            wall_ms = (time.perf_counter() - run_t0) * 1000.0
            self._store.finish_run(active_run_id, status="cancelled", wall_ms=wall_ms)
            run_finalized = True
            _emit(RunEvent(type=RunEventType.ERROR, data="Run cancelled"))
            _emit(
                RunEvent(
                    type=RunEventType.FINISHED,
                    data={"run_id": active_run_id, "status": "cancelled", "wall_ms": wall_ms},
                )
            )
            raise
        except Exception as exc:
            from engine.logging_config import scrub_log_text

            wall_ms = (time.perf_counter() - run_t0) * 1000.0
            self._store.finish_run(active_run_id, status="error", wall_ms=wall_ms)
            run_finalized = True
            secret_vals = (
                list(self._runtime_secrets.values())
                if isinstance(self._runtime_secrets, dict)
                else ()
            )
            _emit(RunEvent(type=RunEventType.ERROR, data=scrub_log_text(str(exc), secret_vals)))
            _emit(
                RunEvent(
                    type=RunEventType.FINISHED,
                    data={"run_id": active_run_id, "status": "error", "wall_ms": wall_ms},
                )
            )
            raise
        else:
            wall_ms = (time.perf_counter() - run_t0) * 1000.0
            self._store.finish_run(active_run_id, status="finished", wall_ms=wall_ms)
            run_finalized = True
            _emit(
                RunEvent(
                    type=RunEventType.FINISHED,
                    data={"run_id": active_run_id, "wall_ms": wall_ms},
                )
            )
        finally:
            if not run_finalized:
                wall_ms = (time.perf_counter() - run_t0) * 1000.0
                self._store.finish_run(active_run_id, status="error", wall_ms=wall_ms)
            _RUN_DISPATCH_CTX.reset(dispatch_token)

        return result

    @property
    def run_id(self) -> str | None:
        return self._run_id
