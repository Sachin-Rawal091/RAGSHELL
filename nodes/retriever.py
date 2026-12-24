"""Vector retriever node — retrieves context chunks using query embeddings and vector store.

LangChain and LangGraph must NEVER be imported here (D8).
"""

from __future__ import annotations

import asyncio
from typing import Any, Literal

from pydantic import BaseModel, Field

from engine.contracts import PortType
from engine.manifest import NodeCategory, NodeManifest, PortDef
from engine.registry import RunContext
from engine.security import validate_resource_id
from nodes.vector_store import open_confined_lancedb_store, validate_index_fingerprint


class VectorRetrieverConfig(BaseModel):
    uri: str = Field(default=".ragshell/lancedb", description="Vector store path")
    table_name: str = Field(default="default_table", description="Table name")
    top_k: int = Field(default=4, ge=1, le=50)
    metric: Literal["cosine", "l2", "dot"] = Field(
        default="cosine",
        description="Vector distance metric",
    )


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
    if ctx.store:
        index_record = ctx.store.get_index_record(cfg.table_name)
        validate_index_fingerprint(
            cfg.table_name,
            index_record,
            embeddings_data.get("fingerprint") or {},
            query_dim=len(query_vector),
            ctx=ctx,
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
    results = await store.query(query_vector, k=cfg.top_k, metric=cfg.metric)

    return {"context": results}
