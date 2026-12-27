"""Prebuilt workflow templates for Ragshell (Phase 3).

Templates provide standard starting architectures:
1. Naive RAG (baseline dense retrieval)
2. Hybrid + Reranker RAG (dense + BM25 RRF fusion with cross-score reranking)
3. HyDE RAG (hypothetical document expansion)
4. Ingestion Pipeline (folder loading, recursive chunking, embedding, vector storage)

Strictly adheres to D8 (no LangChain/LangGraph imports).
"""

from __future__ import annotations

from typing import Any

from engine.graph import GraphDefinition, GraphEdge, GraphNode


def get_naive_rag_template() -> GraphDefinition:
    """Standard baseline dense vector retrieval RAG."""
    return GraphDefinition(
        id="template_naive_rag",
        name="Naive RAG (Dense Retrieval)",
        nodes=[
            GraphNode(id="q", type="query_input", config={}, position={"x": 50, "y": 150}),
            GraphNode(
                id="emb",
                type="litellm_embedder",
                config={"model": "ollama/nomic-embed-text", "dimension": 768},
                position={"x": 300, "y": 80},
            ),
            GraphNode(
                id="ret",
                type="vector_retriever",
                config={"uri": ".ragshell/lancedb", "table_name": "knowledge", "top_k": 4},
                position={"x": 550, "y": 80},
            ),
            GraphNode(
                id="prompt",
                type="prompt_template",
                config={
                    "system_prompt": (
                        "You are a helpful assistant. Use the following context to answer:\n"
                        "{context}"
                    ),
                    "user_template": "{query}",
                },
                position={"x": 800, "y": 150},
            ),
            GraphNode(
                id="llm",
                type="litellm_llm",
                config={"model": "ollama/llama3.1:8b", "temperature": 0.2, "streaming": True},
                position={"x": 1050, "y": 150},
            ),
            GraphNode(id="out", type="output", config={}, position={"x": 1300, "y": 150}),
        ],
        edges=[
            GraphEdge(
                source_node="q", source_port="query", target_node="emb", target_port="query"
            ),
            GraphEdge(
                source_node="q", source_port="query", target_node="prompt", target_port="query"
            ),
            GraphEdge(
                source_node="emb",
                source_port="embeddings",
                target_node="ret",
                target_port="embeddings",
            ),
            GraphEdge(
                source_node="ret",
                source_port="context",
                target_node="prompt",
                target_port="context",
            ),
            GraphEdge(
                source_node="prompt",
                source_port="messages",
                target_node="llm",
                target_port="messages",
            ),
            GraphEdge(
                source_node="llm", source_port="answer", target_node="out", target_port="answer"
            ),
        ],
    )


def get_hybrid_rerank_template() -> GraphDefinition:
    """Advanced Hybrid RAG combining dense vector search and BM25 with RRF and Reranker."""
    return GraphDefinition(
        id="template_hybrid_rerank",
        name="Hybrid RAG + Reranker (RRF)",
        nodes=[
            GraphNode(id="q", type="query_input", config={}, position={"x": 50, "y": 200}),
            GraphNode(
                id="emb",
                type="litellm_embedder",
                config={"model": "ollama/nomic-embed-text", "dimension": 768},
                position={"x": 280, "y": 80},
            ),
            GraphNode(
                id="dense_ret",
                type="vector_retriever",
                config={"uri": ".ragshell/lancedb", "table_name": "knowledge", "top_k": 30},
                position={"x": 520, "y": 80},
            ),
            GraphNode(
                id="bm25_ret",
                type="bm25_retriever",
                config={"uri": ".ragshell/lancedb", "table_name": "knowledge", "top_k": 20},
                position={"x": 520, "y": 280},
            ),
            GraphNode(
                id="hybrid",
                type="hybrid_retriever",
                config={"top_k": 10, "rrf_k": 60, "dense_weight": 0.5, "sparse_weight": 0.5},
                position={"x": 760, "y": 180},
            ),
            GraphNode(
                id="rerank",
                type="reranker",
                config={"top_k": 5, "boost_exact_matches": True},
                position={"x": 1000, "y": 180},
            ),
            GraphNode(
                id="prompt",
                type="prompt_template",
                config={
                    "system_prompt": (
                        "You are a precise assistant. Answer accurately based strictly on "
                        "context:\n{context}"
                    ),
                    "user_template": "{query}",
                },
                position={"x": 1240, "y": 180},
            ),
            GraphNode(
                id="llm",
                type="litellm_llm",
                config={"model": "ollama/llama3.1:8b", "temperature": 0.1, "streaming": True},
                position={"x": 1480, "y": 180},
            ),
            GraphNode(id="out", type="output", config={}, position={"x": 1720, "y": 180}),
        ],
        edges=[
            # Query fan-out
            GraphEdge(
                source_node="q", source_port="query", target_node="emb", target_port="query"
            ),
            GraphEdge(
                source_node="q", source_port="query", target_node="bm25_ret", target_port="query"
            ),
            GraphEdge(
                source_node="q", source_port="query", target_node="rerank", target_port="query"
            ),
            GraphEdge(
                source_node="q", source_port="query", target_node="prompt", target_port="query"
            ),
            # Dense branch
            GraphEdge(
                source_node="emb",
                source_port="embeddings",
                target_node="dense_ret",
                target_port="embeddings",
            ),
            GraphEdge(
                source_node="dense_ret",
                source_port="context",
                target_node="hybrid",
                target_port="dense_context",
            ),
            # Sparse branch & Hybrid RRF
            GraphEdge(
                source_node="bm25_ret",
                source_port="context",
                target_node="hybrid",
                target_port="sparse_context",
            ),
            # Rerank & Generation
            GraphEdge(
                source_node="hybrid",
                source_port="context",
                target_node="rerank",
                target_port="context",
            ),
            GraphEdge(
                source_node="rerank",
                source_port="context",
                target_node="prompt",
                target_port="context",
            ),
            GraphEdge(
                source_node="prompt",
                source_port="messages",
                target_node="llm",
                target_port="messages",
            ),
            GraphEdge(
                source_node="llm", source_port="answer", target_node="out", target_port="answer"
            ),
        ],
    )


def get_hyde_rag_template() -> GraphDefinition:
    """Dual-query Hypothetical Document Embeddings (HyDE) fused with the original query."""
    return GraphDefinition(
        id="template_hyde_rag",
        name="HyDE RAG (Query Expansion)",
        nodes=[
            GraphNode(id="q", type="query_input", config={}, position={"x": 50, "y": 180}),
            GraphNode(
                id="emb_orig",
                type="litellm_embedder",
                config={"model": "ollama/nomic-embed-text", "dimension": 768},
                position={"x": 520, "y": 60},
            ),
            GraphNode(
                id="ret_orig",
                type="vector_retriever",
                config={"uri": ".ragshell/lancedb", "table_name": "knowledge", "top_k": 4},
                position={"x": 760, "y": 60},
            ),
            GraphNode(
                id="transform",
                type="query_transform",
                config={"technique": "hyde", "execution_mode": "auto"},
                position={"x": 280, "y": 240},
            ),
            GraphNode(
                id="emb_hyde",
                type="litellm_embedder",
                config={"model": "ollama/nomic-embed-text", "dimension": 768},
                position={"x": 520, "y": 240},
            ),
            GraphNode(
                id="ret_hyde",
                type="vector_retriever",
                config={"uri": ".ragshell/lancedb", "table_name": "knowledge", "top_k": 4},
                position={"x": 760, "y": 240},
            ),
            GraphNode(
                id="hybrid",
                type="hybrid_retriever",
                config={"top_k": 5, "rrf_k": 60, "dense_weight": 0.5, "sparse_weight": 0.5},
                position={"x": 1000, "y": 150},
            ),
            GraphNode(
                id="prompt",
                type="prompt_template",
                config={
                    "system_prompt": "Answer using the context below:\n{context}",
                    "user_template": "{query}",
                },
                position={"x": 1240, "y": 180},
            ),
            GraphNode(
                id="llm",
                type="litellm_llm",
                config={"model": "ollama/llama3.1:8b", "temperature": 0.2, "streaming": True},
                position={"x": 1480, "y": 180},
            ),
            GraphNode(id="out", type="output", config={}, position={"x": 1720, "y": 180}),
        ],
        edges=[
            # Original query branch -> hybrid.dense_context
            GraphEdge(
                source_node="q", source_port="query", target_node="emb_orig", target_port="query"
            ),
            GraphEdge(
                source_node="emb_orig",
                source_port="embeddings",
                target_node="ret_orig",
                target_port="embeddings",
            ),
            GraphEdge(
                source_node="ret_orig",
                source_port="context",
                target_node="hybrid",
                target_port="dense_context",
            ),
            # HyDE branch -> hybrid.sparse_context
            GraphEdge(
                source_node="q", source_port="query", target_node="transform", target_port="query"
            ),
            GraphEdge(
                source_node="transform",
                source_port="query",
                target_node="emb_hyde",
                target_port="query",
            ),
            GraphEdge(
                source_node="emb_hyde",
                source_port="embeddings",
                target_node="ret_hyde",
                target_port="embeddings",
            ),
            GraphEdge(
                source_node="ret_hyde",
                source_port="context",
                target_node="hybrid",
                target_port="sparse_context",
            ),
            # Prompt always receives original user query + fused context
            GraphEdge(
                source_node="q", source_port="query", target_node="prompt", target_port="query"
            ),
            GraphEdge(
                source_node="hybrid",
                source_port="context",
                target_node="prompt",
                target_port="context",
            ),
            GraphEdge(
                source_node="prompt",
                source_port="messages",
                target_node="llm",
                target_port="messages",
            ),
            GraphEdge(
                source_node="llm", source_port="answer", target_node="out", target_port="answer"
            ),
        ],
    )


def get_ingestion_template() -> GraphDefinition:
    """Document loading, chunking, and embedding ingestion pipeline."""
    return GraphDefinition(
        id="template_ingestion",
        name="Ingestion Pipeline (PDF/Text -> Store)",
        nodes=[
            GraphNode(
                id="f_load",
                type="folder_loader",
                config={"folder_path": "./data", "recursive": True},
                position={"x": 80, "y": 150},
            ),
            GraphNode(
                id="r_chunk",
                type="recursive_chunker",
                config={"chunk_size": 500, "chunk_overlap": 50},
                position={"x": 380, "y": 150},
            ),
            GraphNode(
                id="emb_ing",
                type="litellm_embedder",
                config={"model": "ollama/nomic-embed-text", "dimension": 768},
                position={"x": 680, "y": 100},
            ),
            GraphNode(
                id="st_ing",
                type="lancedb_store",
                config={"uri": ".ragshell/lancedb", "table_name": "knowledge"},
                position={"x": 980, "y": 150},
            ),
        ],
        edges=[
            GraphEdge(
                source_node="f_load",
                source_port="documents",
                target_node="r_chunk",
                target_port="documents",
            ),
            GraphEdge(
                source_node="r_chunk",
                source_port="chunks",
                target_node="emb_ing",
                target_port="chunks",
            ),
            GraphEdge(
                source_node="r_chunk",
                source_port="chunks",
                target_node="st_ing",
                target_port="chunks",
            ),
            GraphEdge(
                source_node="emb_ing",
                source_port="embeddings",
                target_node="st_ing",
                target_port="embeddings",
            ),
        ],
    )


def get_token_ingestion_template() -> GraphDefinition:
    """Token-chunked ingestion pipeline writing to a dedicated Knowledge Base."""
    return GraphDefinition(
        id="template_ingestion_token",
        name="Token-Chunked Ingestion (New KB)",
        nodes=[
            GraphNode(
                id="f_load",
                type="folder_loader",
                config={"folder_path": "./data", "recursive": True},
                position={"x": 80, "y": 150},
            ),
            GraphNode(
                id="t_chunk",
                type="token_chunker",
                config={
                    "chunk_size": 256,
                    "chunk_overlap": 32,
                    "tiktoken_encoding": "cl100k_base",
                    "overlap_mode": "word_tail",
                },
                position={"x": 380, "y": 150},
            ),
            GraphNode(
                id="emb_tok",
                type="litellm_embedder",
                config={"model": "ollama/nomic-embed-text", "dimension": 768},
                position={"x": 680, "y": 100},
            ),
            GraphNode(
                id="st_tok",
                type="lancedb_store",
                config={"uri": ".ragshell/lancedb", "table_name": "knowledge_tok_256"},
                position={"x": 980, "y": 150},
            ),
        ],
        edges=[
            GraphEdge(
                source_node="f_load",
                source_port="documents",
                target_node="t_chunk",
                target_port="documents",
            ),
            GraphEdge(
                source_node="t_chunk",
                source_port="chunks",
                target_node="emb_tok",
                target_port="chunks",
            ),
            GraphEdge(
                source_node="t_chunk",
                source_port="chunks",
                target_node="st_tok",
                target_port="chunks",
            ),
            GraphEdge(
                source_node="emb_tok",
                source_port="embeddings",
                target_node="st_tok",
                target_port="embeddings",
            ),
        ],
    )


def get_agentic_rag_template() -> GraphDefinition:
    """Self-correcting Agentic RAG loop transforming every query before retrieval and on retry."""
    return GraphDefinition(
        id="template_agentic_rag",
        name="Agentic RAG (Retry Loop)",
        nodes=[
            GraphNode(id="q", type="query_input", config={}, position={"x": 40, "y": 150}),
            GraphNode(
                id="qt",
                type="query_transform",
                config={"technique": "rewrite", "execution_mode": "auto"},
                position={"x": 270, "y": 150},
            ),
            GraphNode(
                id="emb",
                type="litellm_embedder",
                config={"model": "ollama/nomic-embed-text", "dimension": 768},
                position={"x": 510, "y": 150},
            ),
            GraphNode(
                id="ret",
                type="vector_retriever",
                config={"uri": ".ragshell/lancedb", "table_name": "knowledge", "top_k": 5},
                position={"x": 750, "y": 150},
            ),
            GraphNode(
                id="loop",
                type="loop_node",
                config={
                    "max_iterations": 3,
                    "min_context_count": 2,
                    "max_distance_threshold": 0.6,
                },
                position={"x": 990, "y": 150},
            ),
            GraphNode(
                id="prompt",
                type="prompt_template",
                config={
                    "system_prompt": (
                        "Answer the question strictly using the provided context. "
                        "If insufficient, say so.\n{context}"
                    ),
                    "user_template": "{query}",
                },
                position={"x": 1230, "y": 150},
            ),
            GraphNode(
                id="llm",
                type="litellm_llm",
                config={"model": "ollama/llama3.1:8b", "temperature": 0.2, "streaming": True},
                position={"x": 1470, "y": 150},
            ),
            GraphNode(id="out", type="output", config={}, position={"x": 1710, "y": 150}),
        ],
        edges=[
            GraphEdge(source_node="q", source_port="query", target_node="qt", target_port="query"),
            GraphEdge(
                source_node="qt", source_port="query", target_node="emb", target_port="query"
            ),
            GraphEdge(
                source_node="qt", source_port="query", target_node="loop", target_port="query"
            ),
            GraphEdge(
                source_node="emb",
                source_port="embeddings",
                target_node="ret",
                target_port="embeddings",
            ),
            GraphEdge(
                source_node="ret",
                source_port="context",
                target_node="loop",
                target_port="context",
            ),
            GraphEdge(
                source_node="loop",
                source_port="retry_query",
                target_node="qt",
                target_port="query",
            ),
            GraphEdge(
                source_node="loop",
                source_port="final_context",
                target_node="prompt",
                target_port="context",
            ),
            GraphEdge(
                source_node="q",
                source_port="query",
                target_node="prompt",
                target_port="query",
            ),
            GraphEdge(
                source_node="prompt",
                source_port="messages",
                target_node="llm",
                target_port="messages",
            ),
            GraphEdge(
                source_node="llm", source_port="answer", target_node="out", target_port="answer"
            ),
        ],
    )


ALL_TEMPLATES: dict[str, dict[str, Any]] = {
    "naive_rag": {
        "id": "naive_rag",
        "name": "Naive RAG (Dense Retrieval)",
        "description": (
            "Standard pipeline: query embedding, dense vector search, and LLM generation."
        ),
        "category": "query",
        "graph": get_naive_rag_template(),
    },
    "hybrid_rerank": {
        "id": "hybrid_rerank",
        "name": "Hybrid RAG + Reranker (RRF)",
        "description": (
            "Combines dense vector search with BM25 keyword search using RRF and reranking."
        ),
        "category": "query",
        "graph": get_hybrid_rerank_template(),
    },
    "hyde_rag": {
        "id": "hyde_rag",
        "name": "HyDE RAG (Query Expansion)",
        "description": (
            "Expands user queries with hypothetical answer structures prior to embedding."
        ),
        "category": "query",
        "graph": get_hyde_rag_template(),
    },
    "agentic_rag": {
        "id": "agentic_rag",
        "name": "Agentic RAG (Retry Loop)",
        "description": (
            "Bounded self-correcting retrieval loop that rewrites and re-embeds weak queries."
        ),
        "category": "query",
        "graph": get_agentic_rag_template(),
    },
    "ingestion": {
        "id": "ingestion",
        "name": "Document Ingestion Flow",
        "description": (
            "Reads folder assets, splits into overlapping chunks, embeds, and stores in LanceDB."
        ),
        "category": "ingestion",
        "graph": get_ingestion_template(),
    },
    "ingestion_token": {
        "id": "ingestion_token",
        "name": "Token-Chunked Ingestion (New KB)",
        "description": (
            "Token-budget chunking pipeline that stores documents in a separate "
            "Knowledge Base (knowledge_tok_256) for chunking experiments."
        ),
        "category": "ingestion",
        "graph": get_token_ingestion_template(),
    },
}
