"""Port types, chunk contract, embedding fingerprint, and vector store interface.

This module defines the core data contracts that cross node boundaries.
LangChain and LangGraph must NEVER be imported here (D8).
"""

from __future__ import annotations

import enum
from typing import Any, Protocol, runtime_checkable

from pydantic import BaseModel, Field, model_validator

# ---------------------------------------------------------------------------
# Port types — the fixed set (adding a type needs a recorded decision)
# ---------------------------------------------------------------------------


class PortType(str, enum.Enum):
    """Every allowed port type on the canvas."""

    # Core
    QUERY = "Query"
    DOCUMENTS = "Documents"
    CHUNKS = "Chunks"
    EMBEDDINGS = "Embeddings"
    CONTEXT = "Context"
    MESSAGES = "Messages"
    ANSWER = "Answer"

    # Multimodal
    IMAGE = "Image"
    AUDIO = "Audio"
    VIDEO = "Video"
    FRAMES = "Frames"
    TRANSCRIPT = "Transcript"


# ---------------------------------------------------------------------------
# Modality
# ---------------------------------------------------------------------------


class Modality(str, enum.Enum):
    TEXT = "text"
    IMAGE = "image"
    AUDIO = "audio"
    VIDEO = "video"


# ---------------------------------------------------------------------------
# Document contract — loaded source asset
# ---------------------------------------------------------------------------


class Document(BaseModel):
    """Source document loaded from filesystem or external resource.

    Carried across 'Documents' ports from loader nodes to chunker nodes.
    """

    id: str = Field(..., description="Unique document ID or content hash")
    text: str = Field(..., description="Extracted text content")
    source: str = Field(..., description="Source path, URI, or file name")
    metadata: dict[str, Any] = Field(default_factory=dict)


# ---------------------------------------------------------------------------
# Chunk contract — the universal retrievable unit
# ---------------------------------------------------------------------------


class ChunkLocation(BaseModel):
    """Where in the source asset this chunk lives."""

    start_ms: int | None = None
    end_ms: int | None = None
    frame_idx: int | None = None
    page: int | None = None
    start_char: int | None = None
    end_char: int | None = None
    source_spans: list[list[int]] | None = None

    @model_validator(mode="after")
    def _validate_char_offsets_and_spans(self) -> ChunkLocation:
        """Enforce sorted, non-overlapping, adjacent-merged character span invariants."""
        if (self.start_char is None) != (self.end_char is None):
            raise ValueError("start_char and end_char must either both be set or both be None")
        if self.start_char is not None and self.end_char is not None:
            if self.start_char < 0 or self.end_char < self.start_char:
                raise ValueError(
                    f"Invalid character coverage [{self.start_char}, {self.end_char})"
                )
        if self.source_spans is not None:
            prev_end = -1
            for span in self.source_spans:
                if len(span) != 2:
                    raise ValueError(f"Each source_spans entry must be [start, end], got {span!r}")
                start, end = span[0], span[1]
                if start < 0 or start >= end:
                    raise ValueError(
                        f"Each source_spans entry must satisfy 0 <= start < end, got {span!r}"
                    )
                if prev_end >= start:
                    raise ValueError(
                        "source_spans must be strictly sorted, non-overlapping, and have adjacent "
                        f"spans merged (got prev_end={prev_end} >= start={start})"
                    )
                prev_end = end
            if (
                self.source_spans
                and self.start_char is not None
                and self.end_char is not None
                and (
                    self.start_char > self.source_spans[0][0]
                    or self.end_char < self.source_spans[-1][1]
                )
            ):
                raise ValueError(
                    "source_spans must lie within [start_char, end_char] bounding coverage"
                )
        return self


class Chunk(BaseModel):
    """Universal chunk contract.

    Every chunk carries these fields regardless of modality,
    so the Sources tab can show a thumbnail or play audio/video
    at the right moment for any pipeline.
    """

    asset_id: str = Field(..., description="Content hash of the source file")
    modality: Modality
    location: ChunkLocation = Field(default_factory=ChunkLocation)
    text: str | None = Field(None, description="Transcript segment, caption, OCR, etc.")
    metadata: dict[str, Any] = Field(default_factory=dict)


# ---------------------------------------------------------------------------
# Embedding fingerprint — blocks on mismatch (D10)
# ---------------------------------------------------------------------------


class EmbeddingFingerprint(BaseModel):
    """Compares (modality, embedder_model, dimension, chunker_hash, prefix_scheme).

    A mismatch between ingestion-time and query-time fingerprints
    blocks the run with a re-index action.
    """

    modality: Modality
    embedder_model: str
    dimension: int
    chunker_hash: str
    prefix_scheme: str = ""


class FingerprintMismatchError(Exception):
    """Raised when query embedding fingerprint does not match vector index (Hard Rule 7, D10)."""

    def __init__(
        self,
        message: str,
        expected: EmbeddingFingerprint | None = None,
        actual: EmbeddingFingerprint | None = None,
    ):
        super().__init__(message)
        self.expected = expected
        self.actual = actual


# ---------------------------------------------------------------------------
# Vector store interface (D4 / D16 — write verb is upsert only)
# ---------------------------------------------------------------------------


class VectorStoreDescriptor(BaseModel):
    """What ``describe()`` returns."""

    dimension: int
    metric: str
    row_count: int


@runtime_checkable
class VectorStoreInterface(Protocol):
    """Abstract vector store contract.

    Every provider (LanceDB, Chroma, Qdrant, FAISS, pgvector, …)
    implements these four methods.  Nodes never call a database
    directly — all access goes through this interface.
    """

    async def upsert(self, rows: list[dict[str, Any]]) -> None: ...

    async def query(
        self,
        vector: list[float],
        k: int,
        filter: dict[str, Any] | None = None,
    ) -> list[dict[str, Any]]: ...

    async def delete(self, filter: dict[str, Any]) -> None: ...

    async def describe(self) -> VectorStoreDescriptor: ...


# Canonical sentinel for legacy/corrupt chunks that carry no asset_id.
UNIDENTIFIED_ASSET_ID = "__unidentified__"


class VectorStoreCapabilities(BaseModel):
    """Optional management capabilities declared by a vector store backend."""

    list_documents: bool = False
    delete_documents: bool = False
    browse_chunks: bool = False
    drop_collection: bool = False
    reconcile: bool = False
    fts: bool = False
    metrics: list[str] = Field(default_factory=lambda: ["cosine"])
    requires_local_uri: bool = True


class VectorStoreDocumentSummary(BaseModel):
    """Aggregated document-level entry inside a vector collection.

    Keyed strictly by canonical ``asset_id`` (never merged by filename/source).
    Legacy rows missing ``asset_id`` are reported separately with
    ``asset_id == UNIDENTIFIED_ASSET_ID`` and ``is_unidentified == True``.
    """

    asset_id: str
    file_name: str
    source: str
    chunk_count: int
    is_unidentified: bool = False
    sources: list[str] = Field(default_factory=list)


class VectorStoreStats(BaseModel):
    """Live statistics reported directly by a backing vector store."""

    table_exists: bool
    document_count: int
    chunk_count: int
    unidentified_chunk_count: int = 0
    dimension: int = 0


class VectorStoreDeleteResult(BaseModel):
    """Outcome of deleting documents from a vector collection."""

    deleted_chunks: int
    remaining_chunks: int
    remaining_documents: int
    remaining_unidentified_chunks: int = 0
    dropped_collection: bool = False
    stats: VectorStoreStats


# ---------------------------------------------------------------------------
# Reserved engine control keys (exempt from data port validation)
# ---------------------------------------------------------------------------

CONTROL_ROUTE_KEY = "__route__"
CONTROL_BYPASSED_KEY = "__bypassed__"
CONTROL_SKIPPED_KEY = "__skipped__"

_SCORE_FIELDS = ("rerank_score", "_rerank_score", "score", "_score", "bm25_score", "rrf_score")


def extract_chunk_score(
    chunk: dict[str, Any],
    *,
    clamp_nonneg: bool = False,
    round_decimals: int | None = None,
    default: float | None = None,
) -> float | None:
    """Extract numeric relevance score from a chunk dict, falling back to ``_distance``."""
    for key in _SCORE_FIELDS:
        val = chunk.get(key)
        if isinstance(val, (int, float)):
            return float(val)
    dist = chunk.get("_distance")
    if isinstance(dist, (int, float)):
        score = 1.0 - float(dist)
        if clamp_nonneg:
            score = max(0.0, score)
        if round_decimals is not None:
            score = round(score, round_decimals)
        return score
    return default
