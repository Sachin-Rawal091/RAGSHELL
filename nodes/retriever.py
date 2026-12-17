"""Vector retriever node — retrieves context chunks using query embeddings and vector store.

LangChain and LangGraph must NEVER be imported here (D8).
"""

from __future__ import annotations

import asyncio
from typing import Any

from pydantic import BaseModel, Field

from engine.contracts import (
    EmbeddingFingerprint,
    FingerprintMismatchError,
    Modality,
    PortType,
)
from engine.events import RunEvent, RunEventType
from engine.manifest import NodeCategory, NodeManifest, PortDef
from engine.registry import RunContext
from engine.security import validate_resource_id
from nodes.vector_store import open_confined_lancedb_store


class VectorRetrieverConfig(BaseModel):
    uri: str = Field(default=".ragshell/lancedb", description="Vector store path")
    table_name: str = Field(default="default_table", description="Table name")
    top_k: int = Field(default=4, ge=1, le=50)


VECTOR_RETRIEVER_MANIFEST = NodeManifest(
    id="vector_retriever",
    category=NodeCategory.RETRIEVER,
    inputs=[
        PortDef(name="embeddings", type=PortType.EMBEDDINGS),
    ],
    outputs=[
        PortDef(name="context", type=PortType.CONTEXT),
    ],
    config_schema=VectorRetrieverConfig.model_json_schema(),
    capabilities=["dense-retrieval", "local-first", "fingerprint-guard"],
)


async def vector_retriever_run(
    inputs: dict[str, Any], config: dict[str, Any], ctx: RunContext
) -> dict[str, Any]:
    cfg = VectorRetrieverConfig.model_validate(config)
    validate_resource_id(cfg.table_name, label="table_name")
    index_record: dict[str, Any] | None = None
    embeddings_data = inputs.get("embeddings") or {}
    vectors = embeddings_data.get("vectors") if isinstance(embeddings_data, dict) else None

    if not vectors or len(vectors) == 0:
        return {"context": []}

    query_vector = vectors[0]

    # --- Hard Rule 7 & D10: Embedding Fingerprint Mismatch Check ----------
    query_fp_dict = embeddings_data.get("fingerprint") or {}
    q_model = query_fp_dict.get("embedder_model")
    q_dim = query_fp_dict.get("dimension") or len(query_vector)
    q_chunker = query_fp_dict.get("chunker_hash")

    if ctx.store:
        index_record = ctx.store.get_index_record(cfg.table_name)
        if index_record:
            idx_model = index_record.get("embedder_model")
            idx_dim = index_record.get("dimension")
            idx_chunker = index_record.get("chunker_hash")

            # 1. Dimension mismatch
            if idx_dim and q_dim and idx_dim != q_dim:
                raise FingerprintMismatchError(
                    f"Embedding dimension mismatch on index '{cfg.table_name}': "
                    f"index was created with dimension {idx_dim} ({idx_model}), "
                    f"but query uses dimension {q_dim} ({q_model}). "
                    f"Please re-index your documents or match the query embedder.",
                    expected=EmbeddingFingerprint(
                        modality=Modality.TEXT,
                        embedder_model=idx_model or "unknown",
                        dimension=idx_dim,
                        chunker_hash=idx_chunker or "",
                    ),
                    actual=EmbeddingFingerprint(
                        modality=Modality.TEXT,
                        embedder_model=q_model or "unknown",
                        dimension=q_dim,
                        chunker_hash=q_chunker or "",
                    ),
                )

            # 2. Model mismatch
            if idx_model and q_model and idx_model != q_model:
                raise FingerprintMismatchError(
                    f"Embedding model mismatch on index '{cfg.table_name}': "
                    f"index was created with model '{idx_model}' (dim {idx_dim}), "
                    f"but query uses '{q_model}' (dim {q_dim}). "
                    f"Please re-index your documents or match the query embedder.",
                    expected=EmbeddingFingerprint(
                        modality=Modality.TEXT,
                        embedder_model=idx_model,
                        dimension=idx_dim or 0,
                        chunker_hash=idx_chunker or "",
                    ),
                    actual=EmbeddingFingerprint(
                        modality=Modality.TEXT,
                        embedder_model=q_model,
                        dimension=q_dim or 0,
                        chunker_hash=q_chunker or "",
                    ),
                )

            # 3. Chunker hash advisory (e.g. token-v1 / recursive-v1 vs v2 upgrade)
            if idx_chunker and q_chunker and idx_chunker != q_chunker:
                ctx.emit(
                    RunEvent(
                        type=RunEventType.PROGRESS,
                        node_id=ctx.node_id,
                        data=(
                            f"Index '{cfg.table_name}' chunker_hash ({idx_chunker}) differs "
                            f"from active query chunker_hash ({q_chunker}); consider "
                            "re-indexing for consistent chunk boundaries and citations."
                        ),
                    )
                )

    def _open_and_check_sync() -> tuple[Any, str, bool]:
        st, c_uri = open_confined_lancedb_store(cfg.uri, cfg.table_name, ctx)
        table_ok = bool(st._table_exists()) if (index_record and index_record.get("uri")) else True
        return st, c_uri, table_ok

    store, canon_uri, table_ok = await asyncio.to_thread(_open_and_check_sync)
    if not table_ok:
        if ctx.store:
            ctx.store.update_index_status(cfg.table_name, "missing")
        raise FileNotFoundError(
            f"Vector index table '{cfg.table_name}' is missing at '{canon_uri}'. "
            "Re-ingest your documents."
        )
    results = await store.query(query_vector, k=cfg.top_k)

    return {"context": results}
