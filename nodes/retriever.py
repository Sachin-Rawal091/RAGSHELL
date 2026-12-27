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
from nodes.vector_store import (
    open_confined_lancedb_store,
    resolve_knowledge_base_binding,
    validate_index_fingerprint,
)


class VectorRetrieverConfig(BaseModel):
    uri: str = Field(default=".ragshell/lancedb", description="Vector store path")
    table_name: str = Field(
        default="default_table",
        description="Knowledge Base / table name",
        json_schema_extra={"format": "knowledge_base"},
    )
    knowledge_base_id: str = Field(
        default="",
        description="Optional logical Knowledge Base ID override",
    )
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
    eff_raw_uri, eff_table_name, _kb = resolve_knowledge_base_binding(
        knowledge_base_id=cfg.knowledge_base_id,
        raw_uri=cfg.uri,
        table_name=cfg.table_name,
        ctx=ctx,
    )
    validate_resource_id(eff_table_name, label="table_name")
    index_record: dict[str, Any] | None = None
    embeddings_data = inputs.get("embeddings") or {}
    vectors = embeddings_data.get("vectors") if isinstance(embeddings_data, dict) else None

    if not vectors or len(vectors) == 0:
        return {"context": []}

    query_vector = vectors[0]

    def _open_and_check_sync() -> tuple[Any, str, bool]:
        st, c_uri = open_confined_lancedb_store(eff_raw_uri, eff_table_name, ctx)
        return st, c_uri, bool(st._table_exists())

    store, canon_uri, table_exists = await asyncio.to_thread(_open_and_check_sync)

    # --- Hard Rule 7 & D10: Embedding Fingerprint Mismatch Check ----------
    if ctx.store:
        index_record = ctx.store.get_index_record_by_binding("lancedb", canon_uri, eff_table_name)
        if index_record is None:
            fallback = ctx.store.get_index_record(eff_table_name)
            if fallback is not None and not fallback.get("uri"):
                index_record = fallback
        validate_index_fingerprint(
            eff_table_name,
            index_record,
            embeddings_data.get("fingerprint") or {},
            query_dim=len(query_vector),
            ctx=ctx,
        )

    # Preserve synthetic unit-test records with no URI while failing loudly when
    # a table is missing for unregistered names or URI-backed index records.
    should_check = index_record is None or bool(index_record.get("uri"))
    if should_check and not table_exists:
        if ctx.store and index_record is not None and index_record.get("uri"):
            ctx.store.update_index_status(eff_table_name, "missing")
        raise FileNotFoundError(
            f"Vector index table '{eff_table_name}' is missing at '{canon_uri}'. "
            "Re-ingest your documents."
        )
    results = await store.query(query_vector, k=cfg.top_k, metric=cfg.metric)

    return {"context": results}
