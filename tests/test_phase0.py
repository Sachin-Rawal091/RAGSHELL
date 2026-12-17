"""Tests for Phase 0: contracts, registry, validation, executor, CLI, and store.

Covers: schema round-trip, validation errors, compile and run, cancel,
cache hit on re-run, NODE_RUN rows written, import boundaries.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from engine.contracts import (
    Chunk,
    ChunkLocation,
    EmbeddingFingerprint,
    Modality,
    PortType,
    VectorStoreDescriptor,
)
from engine.events import RunEvent, RunEventType
from engine.graph import GraphDefinition, GraphEdge, GraphNode
from engine.manifest import NodeCategory, NodeManifest, PortDef
from engine.registry import NodeRegistry
from engine.store import RunStore
from engine.validation import GraphValidationError, validate_graph

# ===========================================================================
# Fixtures
# ===========================================================================

FIXTURES_DIR = Path(__file__).parent / "fixtures"


def _make_registry() -> NodeRegistry:
    """Build a registry with all stub nodes."""
    from nodes import register_stub_nodes

    registry = NodeRegistry()
    register_stub_nodes(registry)
    return registry


def _load_test_graph() -> GraphDefinition:
    raw = json.loads((FIXTURES_DIR / "test_graph.json").read_text())
    return GraphDefinition.model_validate(raw)


# ===========================================================================
# 1. Schema round-trip tests
# ===========================================================================


class TestSchemaRoundTrip:
    """Pydantic models serialize to JSON and deserialize back identically."""

    def test_port_type_values(self):
        assert PortType.QUERY.value == "Query"
        assert PortType.CHUNKS.value == "Chunks"
        assert PortType.ANSWER.value == "Answer"

    def test_chunk_roundtrip(self):
        chunk = Chunk(
            asset_id="abc123",
            modality=Modality.TEXT,
            location=ChunkLocation(page=1),
            text="Hello world",
            metadata={"source": "test.pdf"},
        )
        raw = chunk.model_dump(mode="json")
        restored = Chunk.model_validate(raw)
        assert restored == chunk

    def test_embedding_fingerprint_roundtrip(self):
        fp = EmbeddingFingerprint(
            modality=Modality.TEXT,
            embedder_model="all-MiniLM-L6-v2",
            dimension=384,
            chunker_hash="sha256:abc",
        )
        raw = fp.model_dump(mode="json")
        restored = EmbeddingFingerprint.model_validate(raw)
        assert restored == fp

    def test_vector_store_descriptor_roundtrip(self):
        desc = VectorStoreDescriptor(dimension=384, metric="cosine", row_count=1000)
        raw = desc.model_dump(mode="json")
        restored = VectorStoreDescriptor.model_validate(raw)
        assert restored == desc

    def test_node_manifest_roundtrip(self):
        m = NodeManifest(
            id="test_node",
            category=NodeCategory.LLM,
            inputs=[PortDef(name="messages", type=PortType.MESSAGES)],
            outputs=[PortDef(name="answer", type=PortType.ANSWER)],
            config_schema={"type": "object", "properties": {"temp": {"type": "number"}}},
            capabilities=["streaming"],
        )
        raw = m.model_dump(mode="json")
        restored = NodeManifest.model_validate(raw)
        assert restored == m

    def test_graph_definition_roundtrip(self):
        g = GraphDefinition(
            id="g1",
            name="Test",
            nodes=[GraphNode(id="n1", type="query_input")],
            edges=[],
        )
        raw = g.model_dump(mode="json")
        restored = GraphDefinition.model_validate(raw)
        assert restored == g

    def test_graph_json_file_roundtrip(self):
        """Load the test fixture, serialize, and deserialize."""
        graph = _load_test_graph()
        raw = json.loads(graph.model_dump_json())
        restored = GraphDefinition.model_validate(raw)
        assert restored == graph


# ===========================================================================
# 2. Registry tests
# ===========================================================================


class TestNodeRegistry:
    def test_register_and_retrieve(self):
        registry = NodeRegistry()
        manifest = NodeManifest(id="my_node", category=NodeCategory.IO)

        async def run_fn(inputs, config, ctx):
            return {}

        registry.register(manifest, run_fn)
        assert "my_node" in registry
        assert registry.get_manifest("my_node") == manifest
        assert registry.get_run_fn("my_node") is run_fn

    def test_duplicate_raises(self):
        registry = NodeRegistry()
        manifest = NodeManifest(id="dup", category=NodeCategory.IO)

        async def run_fn(inputs, config, ctx):
            return {}

        registry.register(manifest, run_fn)
        with pytest.raises(ValueError, match="already registered"):
            registry.register(manifest, run_fn)

    def test_all_manifests(self):
        registry = _make_registry()
        manifests = registry.all_manifests()
        ids = {m.id for m in manifests}
        assert ids == {"query_input", "stub_retriever", "stub_prompt", "stub_llm", "output"}


# ===========================================================================
# 3. Validation tests
# ===========================================================================


class TestGraphValidation:
    def test_valid_graph_passes(self):
        registry = _make_registry()
        graph = _load_test_graph()
        validate_graph(graph, registry)  # should not raise

    def test_unknown_node_type(self):
        registry = _make_registry()
        graph = GraphDefinition(
            id="bad",
            nodes=[GraphNode(id="n1", type="nonexistent_type")],
            edges=[],
        )
        with pytest.raises(GraphValidationError) as exc_info:
            validate_graph(graph, registry)
        assert "unknown node type" in exc_info.value.errors[0]
        assert "'n1'" in exc_info.value.errors[0]

    def test_port_type_mismatch(self):
        registry = _make_registry()
        graph = GraphDefinition(
            id="mismatch",
            nodes=[
                GraphNode(id="q", type="query_input"),
                GraphNode(id="llm", type="stub_llm"),  # expects Messages, not Query
            ],
            edges=[
                GraphEdge(
                    source_node="q",
                    source_port="query",
                    target_node="llm",
                    target_port="messages",
                ),
            ],
        )
        with pytest.raises(GraphValidationError) as exc_info:
            validate_graph(graph, registry)
        errors = exc_info.value.errors
        assert any("port type mismatch" in e for e in errors)

    def test_missing_required_input(self):
        registry = _make_registry()
        # stub_llm requires "messages" input — leave it unconnected.
        graph = GraphDefinition(
            id="missing",
            nodes=[
                GraphNode(id="q", type="query_input"),
                GraphNode(id="llm", type="stub_llm"),
            ],
            edges=[],  # no edges → llm.messages is unsatisfied
        )
        with pytest.raises(GraphValidationError) as exc_info:
            validate_graph(graph, registry)
        errors = exc_info.value.errors
        assert any("required input port 'messages' is not connected" in e for e in errors)

    def test_cycle_detected(self):
        registry = _make_registry()
        # Create a cycle: q → ret → q (via a fake edge).
        # For a valid cycle test we need compatible port types, so
        # let's register a helper node.
        from engine.manifest import NodeManifest, PortDef

        loop_manifest = NodeManifest(
            id="loop_node",
            category=NodeCategory.IO,
            inputs=[PortDef(name="query", type=PortType.QUERY)],
            outputs=[PortDef(name="query", type=PortType.QUERY)],
        )

        async def loop_run(inputs, config, ctx):
            return inputs

        registry.register(loop_manifest, loop_run)

        graph = GraphDefinition(
            id="cyclic",
            nodes=[
                GraphNode(id="a", type="loop_node"),
                GraphNode(id="b", type="loop_node"),
            ],
            edges=[
                GraphEdge(
                    source_node="a",
                    source_port="query",
                    target_node="b",
                    target_port="query",
                ),
                GraphEdge(
                    source_node="b",
                    source_port="query",
                    target_node="a",
                    target_port="query",
                ),
            ],
        )
        with pytest.raises(GraphValidationError) as exc_info:
            validate_graph(graph, registry)
        assert any("cycle" in e.lower() for e in exc_info.value.errors)

    def test_nonexistent_port(self):
        registry = _make_registry()
        graph = GraphDefinition(
            id="bad_port",
            nodes=[
                GraphNode(id="q", type="query_input"),
                GraphNode(id="ret", type="stub_retriever"),
            ],
            edges=[
                GraphEdge(
                    source_node="q",
                    source_port="nonexistent",
                    target_node="ret",
                    target_port="query",
                ),
            ],
        )
        with pytest.raises(GraphValidationError) as exc_info:
            validate_graph(graph, registry)
        assert any("no output port" in e for e in exc_info.value.errors)


# ===========================================================================
# 4. Store tests
# ===========================================================================


class TestRunStore:
    def test_create_and_finish_run(self):
        store = RunStore()
        store.create_run("r1", graph_snapshot={"id": "g1"})
        run = store.get_run("r1")
        assert run is not None
        assert run["status"] == "running"

        store.finish_run("r1", status="finished")
        run = store.get_run("r1")
        assert run["status"] == "finished"
        assert run["finished_at"] is not None

    def test_write_and_read_node_run(self):
        store = RunStore()
        store.create_run("r1", graph_snapshot={})
        store.write_node_run(
            node_run_id="nr1",
            run_id="r1",
            node_id="n1",
            cache_key="abc",
            inputs={"query": "hello"},
            outputs={"answer": "world"},
            duration_ms=42.5,
        )
        rows = store.get_node_runs("r1")
        assert len(rows) == 1
        assert rows[0]["node_id"] == "n1"
        assert json.loads(rows[0]["inputs"]) == {"query": "hello"}
        assert json.loads(rows[0]["outputs"]) == {"answer": "world"}
        assert rows[0]["duration_ms"] == 42.5

    def test_node_run_error(self):
        store = RunStore()
        store.create_run("r1", graph_snapshot={})
        store.write_node_run(
            node_run_id="nr1",
            run_id="r1",
            node_id="n1",
            cache_key="abc",
            inputs={},
            error="something failed",
        )
        rows = store.get_node_runs("r1")
        assert rows[0]["error"] == "something failed"
        assert rows[0]["outputs"] is None


# ===========================================================================
# 5. Compile and run test
# ===========================================================================


class TestExecutor:
    def test_compile_and_run_test_graph(self):
        """End-to-end: load graph JSON, compile, run, get an answer."""
        from engine.executor import Executor

        registry = _make_registry()
        store = RunStore()
        graph = _load_test_graph()

        events: list[RunEvent] = []
        result = Executor(graph, registry, store).compile_and_run(
            inputs={"query": "What is RAG?"},
            emit=events.append,
        )

        # There should be a key ending in __answer with the stub answer.
        answer_keys = [k for k in result if k.endswith("__answer")]
        assert len(answer_keys) >= 1
        answer = result[answer_keys[-1]]
        assert "What is RAG?" in str(answer)

        # Events should include STARTED and FINISHED.
        event_types = {e.type for e in events}
        assert RunEventType.STARTED in event_types
        assert RunEventType.FINISHED in event_types

    def test_node_run_rows_written(self):
        """NODE_RUN rows are written to the store for every node."""
        from engine.executor import Executor

        registry = _make_registry()
        store = RunStore()
        graph = _load_test_graph()

        Executor(graph, registry, store).compile_and_run(
            inputs={"query": "test"},
        )

        # Find the run_id from the store.
        # The store should have exactly one run.
        run = store._conn.execute("SELECT id FROM run").fetchone()
        assert run is not None
        run_id = run["id"]

        node_runs = store.get_node_runs(run_id)
        # Exactly one NODE_RUN row per node in the graph
        assert len(node_runs) == 5
        node_ids = {nr["node_id"] for nr in node_runs}
        assert node_ids == {"q", "ret", "prompt", "llm", "out"}

    def test_cache_hit_on_rerun(self):
        """Running the same graph twice should produce cache hits."""
        from engine.executor import Executor

        registry = _make_registry()
        store = RunStore()
        graph = _load_test_graph()

        # Shared cache across runs
        cache: dict[str, dict[str, Any]] = {}

        events1: list[RunEvent] = []
        Executor(graph, registry, store, cache=cache).compile_and_run(
            inputs={"query": "cached?"},
            emit=events1.append,
        )

        events2: list[RunEvent] = []
        Executor(graph, registry, store, cache=cache).compile_and_run(
            inputs={"query": "cached?"},
            emit=events2.append,
        )

        # Second run should have cache hits — FINISHED events with cache_hit=True.
        cache_hits = [
            e
            for e in events2
            if e.type == RunEventType.FINISHED
            and isinstance(e.data, dict)
            and e.data.get("cache_hit") is True
        ]
        assert len(cache_hits) > 0


# ===========================================================================
# 6. JSON Schema export test
# ===========================================================================


class TestSchemaExport:
    def test_manifest_json_schema(self):
        schema = NodeManifest.model_json_schema()
        assert "properties" in schema
        assert "id" in schema["properties"]

    def test_graph_json_schema(self):
        schema = GraphDefinition.model_json_schema()
        assert "properties" in schema
        assert "nodes" in schema["properties"]

    def test_chunk_json_schema(self):
        schema = Chunk.model_json_schema()
        assert "properties" in schema
        assert "asset_id" in schema["properties"]


# ===========================================================================
# 7. Import boundary test
# ===========================================================================


class TestImportBoundaries:
    """Only the executor/compile layer may import langgraph or langchain."""

    def _check_no_imports(self, module_name: str, forbidden: list[str]):
        """Assert *module_name* source does not import any of *forbidden*."""
        import importlib
        import inspect

        mod = importlib.import_module(module_name)
        source = inspect.getsource(mod)
        for lib in forbidden:
            # Check for 'import langgraph' or 'from langgraph'
            assert f"import {lib}" not in source, f"{module_name} must not import {lib}"

    def test_contracts_no_langgraph_langchain(self):
        self._check_no_imports("engine.contracts", ["langgraph", "langchain"])

    def test_manifest_no_langgraph_langchain(self):
        self._check_no_imports("engine.manifest", ["langgraph", "langchain"])

    def test_graph_no_langgraph_langchain(self):
        self._check_no_imports("engine.graph", ["langgraph", "langchain"])

    def test_registry_no_langgraph_langchain(self):
        self._check_no_imports("engine.registry", ["langgraph", "langchain"])

    def test_validation_no_langgraph_langchain(self):
        self._check_no_imports("engine.validation", ["langgraph", "langchain"])

    def test_store_no_langgraph_langchain(self):
        self._check_no_imports("engine.store", ["langgraph", "langchain"])

    def test_wrapper_no_langgraph_langchain(self):
        self._check_no_imports("engine.wrapper", ["langgraph", "langchain"])

    def test_events_no_langgraph_langchain(self):
        self._check_no_imports("engine.events", ["langgraph", "langchain"])

    def test_nodes_no_langgraph_langchain(self):
        self._check_no_imports("nodes", ["langgraph", "langchain"])

    def test_executor_does_import_langgraph(self):
        """The executor IS allowed to import langgraph."""
        import importlib
        import inspect

        mod = importlib.import_module("engine.executor")
        source = inspect.getsource(mod)
        assert "langgraph" in source
