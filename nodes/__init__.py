"""Built-in stub nodes for Phase 0 testing.

These are deterministic stubs so CI needs no Ollama or real services.
Each node is minimal — enough to test the compile/run/trace pipeline.

LangChain and LangGraph must NEVER be imported here (D8).
"""

from __future__ import annotations

from typing import Any

from engine.contracts import PortType
from engine.events import RunEvent, RunEventType
from engine.manifest import NodeCategory, NodeManifest, PortDef
from engine.registry import NodeRegistry, RunContext

# ---------------------------------------------------------------------------
# query_input — IO node that passes through the query
# ---------------------------------------------------------------------------

QUERY_INPUT_MANIFEST = NodeManifest(
    id="query_input",
    category=NodeCategory.IO,
    inputs=[],
    outputs=[PortDef(name="query", type=PortType.QUERY)],
    config_schema={},
)


async def query_input_run(
    inputs: dict[str, Any], config: dict[str, Any], ctx: RunContext
) -> dict[str, Any]:
    """Pass through: reads ``query`` from the initial state seed."""
    # The executor seeds this node's output key with the user's query.
    # This node just confirms/echoes it.
    return {"query": inputs.get("query", "")}


# ---------------------------------------------------------------------------
# stub_retriever — returns deterministic fake chunks
# ---------------------------------------------------------------------------

STUB_RETRIEVER_MANIFEST = NodeManifest(
    id="stub_retriever",
    category=NodeCategory.RETRIEVER,
    inputs=[PortDef(name="query", type=PortType.QUERY)],
    outputs=[PortDef(name="context", type=PortType.CONTEXT)],
    config_schema={},
)


async def stub_retriever_run(
    inputs: dict[str, Any], config: dict[str, Any], ctx: RunContext
) -> dict[str, Any]:
    """Return deterministic fake context chunks."""
    query = inputs.get("query", "")
    ctx.emit(RunEvent(type=RunEventType.PROGRESS, node_id=ctx.node_id, data="retrieving"))
    return {
        "context": [
            {"text": f"Relevant passage for: {query}", "score": 0.95},
            {"text": "Additional context passage.", "score": 0.87},
        ]
    }


# ---------------------------------------------------------------------------
# stub_prompt — assembles messages from query + context
# ---------------------------------------------------------------------------

STUB_PROMPT_MANIFEST = NodeManifest(
    id="stub_prompt",
    category=NodeCategory.PROMPT,
    inputs=[
        PortDef(name="query", type=PortType.QUERY),
        PortDef(name="context", type=PortType.CONTEXT),
    ],
    outputs=[PortDef(name="messages", type=PortType.MESSAGES)],
    config_schema={},
)


async def stub_prompt_run(
    inputs: dict[str, Any], config: dict[str, Any], ctx: RunContext
) -> dict[str, Any]:
    """Build a simple prompt from query and context."""
    query = inputs.get("query", "")
    context = inputs.get("context") or []
    context_text = "\n".join(c["text"] if isinstance(c, dict) else str(c) for c in context)
    return {
        "messages": [
            {"role": "system", "content": f"Context:\n{context_text}"},
            {"role": "user", "content": query},
        ]
    }


# ---------------------------------------------------------------------------
# stub_llm — echoes the prompt deterministically
# ---------------------------------------------------------------------------

STUB_LLM_MANIFEST = NodeManifest(
    id="stub_llm",
    category=NodeCategory.LLM,
    inputs=[PortDef(name="messages", type=PortType.MESSAGES)],
    outputs=[PortDef(name="answer", type=PortType.ANSWER)],
    config_schema={},
)


async def stub_llm_run(
    inputs: dict[str, Any], config: dict[str, Any], ctx: RunContext
) -> dict[str, Any]:
    """Deterministic 'LLM' that echoes the query from the messages."""
    messages = inputs.get("messages", [])
    user_msg = next(
        (m["content"] for m in messages if isinstance(m, dict) and m.get("role") == "user"),
        "no question",
    )
    ctx.emit(RunEvent(type=RunEventType.TOKEN, node_id=ctx.node_id, data=f"Answer to: {user_msg}"))
    return {"answer": f"Answer to: {user_msg}"}


# ---------------------------------------------------------------------------
# output — terminal node
# ---------------------------------------------------------------------------

OUTPUT_MANIFEST = NodeManifest(
    id="output",
    category=NodeCategory.IO,
    inputs=[PortDef(name="answer", type=PortType.ANSWER)],
    outputs=[PortDef(name="answer", type=PortType.ANSWER)],
    config_schema={},
)


async def output_run(
    inputs: dict[str, Any], config: dict[str, Any], ctx: RunContext
) -> dict[str, Any]:
    """Terminal node — passes the answer through."""
    return {"answer": inputs.get("answer", "")}


# ---------------------------------------------------------------------------
# Registration
# ---------------------------------------------------------------------------


def register_stub_nodes(registry: NodeRegistry) -> None:
    """Register all stub nodes into *registry*."""
    if "query_input" not in registry._manifests:
        registry.register(QUERY_INPUT_MANIFEST, query_input_run)
    if "stub_retriever" not in registry._manifests:
        registry.register(STUB_RETRIEVER_MANIFEST, stub_retriever_run)
    if "stub_prompt" not in registry._manifests:
        registry.register(STUB_PROMPT_MANIFEST, stub_prompt_run)
    if "stub_llm" not in registry._manifests:
        registry.register(STUB_LLM_MANIFEST, stub_llm_run)
    if "output" not in registry._manifests:
        registry.register(OUTPUT_MANIFEST, output_run)


def register_core_nodes(registry: NodeRegistry) -> None:
    """Register all production core nodes for Phase 1, Phase 2 & Phase 3."""
    from nodes.advanced_retrieval import (
        BM25_RETRIEVER_MANIFEST,
        HYBRID_RETRIEVER_MANIFEST,
        MMR_RETRIEVER_MANIFEST,
        QUERY_TRANSFORM_MANIFEST,
        RERANKER_MANIFEST,
        bm25_retriever_run,
        hybrid_retriever_run,
        mmr_retriever_run,
        query_transform_run,
        reranker_run,
    )
    from nodes.chunker import (
        RECURSIVE_CHUNKER_MANIFEST,
        TOKEN_CHUNKER_MANIFEST,
        run_recursive_chunker,
        run_token_chunker,
    )
    from nodes.code_node import CODE_NODE_MANIFEST, code_node_run
    from nodes.control_flow import (
        LOOP_NODE_MANIFEST,
        ROUTER_NODE_MANIFEST,
        loop_node_run,
        router_node_run,
    )
    from nodes.embedder import LITELLM_EMBEDDER_MANIFEST, litellm_embedder_run
    from nodes.http_node import HTTP_NODE_MANIFEST, http_node_run
    from nodes.llm import LITELLM_LLM_MANIFEST, litellm_llm_run
    from nodes.loader import (
        FILE_LOADER_MANIFEST,
        FOLDER_LOADER_MANIFEST,
        run_file_loader,
        run_folder_loader,
    )
    from nodes.prompt import PROMPT_TEMPLATE_MANIFEST, prompt_template_run
    from nodes.retriever import VECTOR_RETRIEVER_MANIFEST, vector_retriever_run
    from nodes.vector_store import LANCEDB_STORE_MANIFEST, lancedb_store_run

    registry.register(QUERY_INPUT_MANIFEST, query_input_run)
    registry.register(OUTPUT_MANIFEST, output_run)
    registry.register(FOLDER_LOADER_MANIFEST, run_folder_loader)
    registry.register(FILE_LOADER_MANIFEST, run_file_loader)
    registry.register(RECURSIVE_CHUNKER_MANIFEST, run_recursive_chunker)
    registry.register(TOKEN_CHUNKER_MANIFEST, run_token_chunker)
    registry.register(LITELLM_LLM_MANIFEST, litellm_llm_run)
    registry.register(LITELLM_EMBEDDER_MANIFEST, litellm_embedder_run)
    registry.register(LANCEDB_STORE_MANIFEST, lancedb_store_run)
    registry.register(VECTOR_RETRIEVER_MANIFEST, vector_retriever_run)
    registry.register(PROMPT_TEMPLATE_MANIFEST, prompt_template_run)

    # Advanced Retrieval Nodes (Phase 3)
    registry.register(BM25_RETRIEVER_MANIFEST, bm25_retriever_run)
    registry.register(HYBRID_RETRIEVER_MANIFEST, hybrid_retriever_run)
    registry.register(MMR_RETRIEVER_MANIFEST, mmr_retriever_run)
    registry.register(RERANKER_MANIFEST, reranker_run)
    registry.register(QUERY_TRANSFORM_MANIFEST, query_transform_run)

    # Extensibility Nodes (Phase 4 Milestone 3)
    registry.register(CODE_NODE_MANIFEST, code_node_run)
    registry.register(HTTP_NODE_MANIFEST, http_node_run)

    # Control-Flow Nodes (Phase 4 Milestone 4)
    registry.register(ROUTER_NODE_MANIFEST, router_node_run)
    registry.register(LOOP_NODE_MANIFEST, loop_node_run)
