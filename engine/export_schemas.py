"""Export Pydantic JSON schemas to the schemas/ directory."""

import json
from pathlib import Path

from engine.contracts import Chunk, Document, EmbeddingFingerprint
from engine.graph import GraphDefinition
from engine.manifest import NodeManifest
from nodes.advanced_retrieval import (
    BM25RetrieverConfig,
    HybridRetrieverConfig,
    MMRRetrieverConfig,
    QueryTransformConfig,
    RerankerConfig,
)
from nodes.chunker import RecursiveChunkerConfig, TokenChunkerConfig
from nodes.code_node import CodeNodeConfig
from nodes.control_flow import LoopNodeConfig, RouterNodeConfig
from nodes.embedder import LiteLLMEmbedderConfig
from nodes.http_node import HTTPNodeConfig
from nodes.llm import LiteLLMConfig
from nodes.loader import FileLoaderConfig, FolderLoaderConfig
from nodes.prompt import PromptTemplateConfig
from nodes.retriever import VectorRetrieverConfig
from nodes.vector_store import LanceDBStoreConfig

SCHEMAS_DIR = Path(__file__).parent.parent / "schemas"
SCHEMAS_DIR.mkdir(exist_ok=True)

models = {
    "node_manifest.json": NodeManifest,
    "graph_definition.json": GraphDefinition,
    "chunk.json": Chunk,
    "document.json": Document,
    "embedding_fingerprint.json": EmbeddingFingerprint,
    "config_litellm.json": LiteLLMConfig,
    "config_litellm_embedder.json": LiteLLMEmbedderConfig,
    "config_lancedb_store.json": LanceDBStoreConfig,
    "config_vector_retriever.json": VectorRetrieverConfig,
    "config_prompt_template.json": PromptTemplateConfig,
    "config_folder_loader.json": FolderLoaderConfig,
    "config_file_loader.json": FileLoaderConfig,
    "config_recursive_chunker.json": RecursiveChunkerConfig,
    "config_token_chunker.json": TokenChunkerConfig,
    "config_bm25_retriever.json": BM25RetrieverConfig,
    "config_hybrid_retriever.json": HybridRetrieverConfig,
    "config_mmr_retriever.json": MMRRetrieverConfig,
    "config_reranker.json": RerankerConfig,
    "config_query_transform.json": QueryTransformConfig,
    "config_code_node.json": CodeNodeConfig,
    "config_http_node.json": HTTPNodeConfig,
    "config_router_node.json": RouterNodeConfig,
    "config_loop_node.json": LoopNodeConfig,
}


def export_all(output_dir: Path = SCHEMAS_DIR) -> list[Path]:
    """Export all Pydantic JSON schemas into *output_dir* and return written paths."""
    output_dir.mkdir(parents=True, exist_ok=True)
    written: list[Path] = []
    for filename, model_cls in models.items():
        schema = model_cls.model_json_schema()
        target = output_dir / filename
        target.write_text(json.dumps(schema, indent=2) + "\n", encoding="utf-8")
        written.append(target)
        print(f"Exported: {target}")
    return written


def main() -> None:
    export_all()


if __name__ == "__main__":
    main()
