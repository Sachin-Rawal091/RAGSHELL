"""Independent multi-dimension RAG evaluator protocol, shared context, and wrappers.

Strictly separates dimensions (Answer Quality, Operational, Retrieval, Context, Reliability)
using the honest `MetricResult` envelope so missing inputs are never disguised as fake zeroes.
LangChain and LangGraph must NEVER be imported here (D8).
"""

from __future__ import annotations

import hashlib
import json
import re
import unicodedata
from collections import OrderedDict
from dataclasses import dataclass, field
from typing import Any, Literal, Protocol

from pydantic import BaseModel, Field, model_validator

from engine.comparison_scoring import score_deterministic_side

EVALUATOR_PROTOCOL_VERSION = "eval-proto-v1.0"
ANSWER_EVAL_VERSION = "det-v1.0"
OPS_EVAL_VERSION = "ops-v1.0"

MetricStatus = Literal["ok", "partial", "unavailable", "not_applicable", "error"]
MetricLevel = Literal["chunk", "evidence", "context", "system"]
FairnessLevel = Literal[
    "span_verified",
    "time_verified",
    "page_verified",
    "asset_only",
    "chunk_id_only",
    "not_required",
    "unavailable",
]

MISSING_JUDGMENTS_REASON = "No relevance judgments supplied for this case."

_RETRIEVER_NODE_TYPES = frozenset(
    {"vector_retriever", "bm25_retriever", "hybrid_retriever", "retriever"}
)
_POST_RETRIEVAL_NODE_TYPES = frozenset({"reranker", "mmr_retriever"})
_TOKEN_RE = re.compile(r"[a-z0-9]+(?:'[a-z0-9]+)?")


class MetricResult(BaseModel):
    """Uniform envelope emitted by every independent Ragshell evaluator."""

    metric_id: str
    version: str
    level: MetricLevel = "system"
    fairness_level: FairnessLevel = "not_required"
    value: float | int | bool | str | dict[str, Any] | None = None
    unit: str
    status: MetricStatus
    inputs_available: list[str] = Field(default_factory=list)
    missing_reason: str | None = None
    evidence: dict[str, Any] = Field(default_factory=dict)
    warnings: list[str] = Field(default_factory=list)


class RelevanceJudgment(BaseModel):
    """Canonical source-level evidence relevance judgment (cross-chunker safe).

    Coordinate semantics:
      - `asset_id`: primary cross-chunker identity (16-hex SHA-256 content hash of file bytes).
      - `source_spans`: 0-based, end-exclusive `[start, end)` Python Unicode code-point offsets
        into stripped `Document.text` (page-local for PDFs; strictly sorted & non-overlapping).
      - `page`: 1-indexed page number (`>= 1`).
      - `start_ms` / `end_ms`: 0-based, end-exclusive integer milliseconds (`start_ms < end_ms`).
      - `chunk_id`: optional chunker-dependent compatibility ref ONLY (not canonical identity).
      - `grade`: integer relevance `0..3` (`0`=irrelevant, `1`=marginal, `2`=relevant, `3`=high).
    """

    asset_id: str | None = None
    chunk_id: str | None = None
    source_spans: list[list[int]] | None = Field(default=None, max_length=128)
    page: int | None = Field(default=None, ge=1)
    start_ms: int | None = Field(default=None, ge=0)
    end_ms: int | None = Field(default=None, ge=1)
    grade: int = Field(default=1, ge=0, le=3)
    coord_semantics: Literal["0based_end_exclusive"] = "0based_end_exclusive"

    @model_validator(mode="after")
    def _validate_judgment(self) -> RelevanceJudgment:
        if not (self.asset_id or "").strip() and not (self.chunk_id or "").strip():
            raise ValueError("RelevanceJudgment requires asset_id (preferred) or chunk_id")
        if self.asset_id is not None:
            clean_aid = self.asset_id.strip()
            self.asset_id = clean_aid or None
        if self.chunk_id is not None:
            clean_cid = self.chunk_id.strip()
            self.chunk_id = clean_cid or None
        if (self.start_ms is None) != (self.end_ms is None):
            raise ValueError("start_ms and end_ms must both be set or both be None")
        if self.start_ms is not None and self.end_ms is not None and self.start_ms >= self.end_ms:
            raise ValueError("start_ms must be strictly less than end_ms")
        if self.source_spans is not None:
            prev_end = -1
            for span in self.source_spans:
                if len(span) != 2:
                    raise ValueError(f"Each source_spans entry must be [start, end], got {span!r}")
                start, end = span[0], span[1]
                if (
                    isinstance(start, bool)
                    or isinstance(end, bool)
                    or not isinstance(start, int)
                    or not isinstance(end, int)
                ):
                    raise ValueError(f"source_spans bounds must be integers, got {span!r}")
                if start < 0 or start >= end:
                    raise ValueError(f"source_spans must satisfy 0 <= start < end, got {span!r}")
                if prev_end >= start:
                    raise ValueError(
                        "source_spans must be strictly sorted, non-overlapping, "
                        "and adjacent-merged"
                    )
                prev_end = end
        return self


def parse_safe_chunk_metadata(raw_chunk: dict[str, Any]) -> dict[str, Any]:
    """Parse chunk `metadata` once whether stored as dict or JSON string (never mutates input)."""
    meta = raw_chunk.get("metadata")
    if isinstance(meta, dict):
        return meta
    if isinstance(meta, str) and meta.strip():
        try:
            parsed = json.loads(meta)
            if isinstance(parsed, dict):
                return parsed
        except (ValueError, TypeError, RecursionError):
            return {}
    return {}


def normalize_span_list(raw: Any) -> tuple[tuple[int, int], ...] | None:
    """Validate and convert `source_spans` to an immutable sorted tuple of `(start, end)` pairs."""
    if not isinstance(raw, list) or not raw:
        return None
    pairs: list[tuple[int, int]] = []
    for item in raw:
        if not isinstance(item, (list, tuple)) or len(item) != 2:
            return None
        s, e = item[0], item[1]
        if isinstance(s, bool) or isinstance(e, bool):
            return None
        if not isinstance(s, int) or not isinstance(e, int):
            return None
        if s < 0 or s >= e:
            return None
        pairs.append((s, e))
    pairs.sort()
    merged: list[tuple[int, int]] = []
    for s, e in pairs:
        if merged and s <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(merged[-1][1], e))
        else:
            merged.append((s, e))
    return tuple(merged)


@dataclass(frozen=True, slots=True)
class NormalizedChunk:
    """Read-only normalized view of a retrieved/context chunk (zero mutation of raw traces)."""

    rank: int
    chunk_id: str | None
    asset_id: str | None
    source: str | None
    text: str
    text_hash: bytes
    source_spans: tuple[tuple[int, int], ...] | None
    page: int | None
    start_ms: int | None
    end_ms: int | None
    token_set: frozenset[str] = field(default_factory=frozenset)


def _fast_text_tokens_and_hash(text: str) -> tuple[frozenset[str], bytes]:
    clean = (text or "").strip()
    if not clean:
        return frozenset(), hashlib.blake2b(b"", digest_size=12).digest()
    norm = unicodedata.normalize("NFKC", clean).lower()
    tokens = frozenset(_TOKEN_RE.findall(norm))
    digest = hashlib.blake2b(norm.encode("utf-8"), digest_size=12).digest()
    return tokens, digest


TOKEN_CACHE_MAX_ENTRIES = 2000
TOKEN_CACHE_MAX_BYTES = 8 * 1024 * 1024  # 8 MiB text budget for per-job token cache


class BoundedTokenCache:
    """Entry- and byte-bounded LRU cache mapping chunk text -> (token_set, sha256)."""

    def __init__(
        self,
        *,
        max_entries: int = TOKEN_CACHE_MAX_ENTRIES,
        max_bytes: int = TOKEN_CACHE_MAX_BYTES,
    ) -> None:
        self.max_entries = max(1, int(max_entries))
        self.max_bytes = max(1, int(max_bytes))
        self._data: OrderedDict[str, tuple[int, tuple[frozenset[str], bytes]]] = OrderedDict()
        self._total_bytes = 0

    def get(self, text: str) -> tuple[frozenset[str], bytes] | None:
        item = self._data.get(text)
        if item is None:
            return None
        self._data.move_to_end(text, last=True)
        return item[1]

    def __contains__(self, text: object) -> bool:
        return text in self._data

    def __getitem__(self, text: str) -> tuple[frozenset[str], bytes]:
        item = self._data[text]
        self._data.move_to_end(text, last=True)
        return item[1]

    def __setitem__(self, text: str, value: tuple[frozenset[str], bytes]) -> None:
        text_bytes = len(text.encode("utf-8", errors="ignore"))
        if text_bytes > self.max_bytes:
            return
        prev = self._data.pop(text, None)
        if prev is not None:
            self._total_bytes -= prev[0]
        while self._data and (
            len(self._data) >= self.max_entries or self._total_bytes + text_bytes > self.max_bytes
        ):
            _, (old_bytes, _) = self._data.popitem(last=False)
            self._total_bytes -= old_bytes
        self._data[text] = (text_bytes, value)
        self._total_bytes += text_bytes

    def __len__(self) -> int:
        return len(self._data)

    def clear(self) -> None:
        self._data.clear()
        self._total_bytes = 0


def normalize_chunk_readonly(
    raw_chunk: dict[str, Any],
    rank: int,
    token_cache: dict[str, tuple[frozenset[str], bytes]] | None = None,
) -> NormalizedChunk:
    """Extract canonical fields from a chunk dict without mutating `raw_chunk`."""
    meta = parse_safe_chunk_metadata(raw_chunk)
    raw_id = raw_chunk.get("chunk_id") or raw_chunk.get("id") or meta.get("chunk_id")
    chunk_id = str(raw_id).strip() if raw_id else None

    raw_asset = raw_chunk.get("asset_id") or meta.get("asset_id")
    asset_id = str(raw_asset).strip() if raw_asset else None

    raw_source = raw_chunk.get("source") or meta.get("source") or meta.get("file_name")
    source = str(raw_source).strip() if raw_source else None

    loc = raw_chunk.get("location") if isinstance(raw_chunk.get("location"), dict) else {}

    raw_spans = raw_chunk.get("source_spans")
    if raw_spans is None:
        raw_spans = loc.get("source_spans")
    if raw_spans is None:
        raw_spans = meta.get("source_spans")
    source_spans = normalize_span_list(raw_spans)
    if source_spans is None:
        sc = raw_chunk.get("start_char", loc.get("start_char", meta.get("start_char")))
        ec = raw_chunk.get("end_char", loc.get("end_char", meta.get("end_char")))
        if (
            isinstance(sc, int)
            and isinstance(ec, int)
            and not isinstance(sc, bool)
            and not isinstance(ec, bool)
            and 0 <= sc < ec
        ):
            source_spans = ((sc, ec),)

    raw_page = raw_chunk.get("page", loc.get("page", meta.get("page")))
    page = (
        int(raw_page)
        if isinstance(raw_page, int) and not isinstance(raw_page, bool) and raw_page >= 1
        else None
    )

    raw_sms = raw_chunk.get("start_ms", loc.get("start_ms", meta.get("start_ms")))
    raw_ems = raw_chunk.get("end_ms", loc.get("end_ms", meta.get("end_ms")))
    if (
        isinstance(raw_sms, int)
        and isinstance(raw_ems, int)
        and not isinstance(raw_sms, bool)
        and not isinstance(raw_ems, bool)
        and 0 <= raw_sms < raw_ems
    ):
        start_ms, end_ms = raw_sms, raw_ems
    else:
        start_ms, end_ms = None, None

    text = str(raw_chunk.get("text") or raw_chunk.get("content") or "")
    if token_cache is not None and text in token_cache:
        tok_set, digest = token_cache[text]
    else:
        tok_set, digest = _fast_text_tokens_and_hash(text)
        if token_cache is not None:
            token_cache[text] = (tok_set, digest)

    return NormalizedChunk(
        rank=rank,
        chunk_id=chunk_id,
        asset_id=asset_id,
        source=source,
        text=text,
        text_hash=digest,
        source_spans=source_spans,
        page=page,
        start_ms=start_ms,
        end_ms=end_ms,
        token_set=tok_set,
    )


def _decode_trace_outputs(node_trace: dict[str, Any]) -> dict[str, Any] | None:
    outs = node_trace.get("outputs")
    if isinstance(outs, dict):
        return outs
    if isinstance(outs, str) and outs.strip():
        try:
            parsed = json.loads(outs)
            return parsed if isinstance(parsed, dict) else None
        except (ValueError, TypeError, RecursionError):
            return None
    return None


def extract_retrieval_and_context_chunks(
    node_traces: list[dict[str, Any]],
    run_result: dict[str, Any] | None = None,
) -> tuple[str, list[dict[str, Any]], list[dict[str, Any]], dict[str, Any]]:
    """Extract final answer, pre-rerank retrieved chunks, final CONTEXT chunks, and prompt meta.

    Never mutates `node_traces` or `run_result`.
    """
    answer = ""
    if isinstance(run_result, dict):
        for k, v in run_result.items():
            if k.endswith("__answer") and isinstance(v, str) and v.strip():
                answer = v
                break

    retriever_chunks: list[dict[str, Any]] = []
    final_context_chunks: list[dict[str, Any]] = []
    prompt_meta: dict[str, Any] = {}

    for nr in node_traces:
        outs = _decode_trace_outputs(nr)
        if not outs:
            continue
        if isinstance(outs.get("answer"), str) and outs["answer"].strip():
            answer = outs["answer"]

        node_type = str(nr.get("node_type") or "").strip().lower()
        node_id = str(nr.get("node_id") or "").strip().lower()

        ctx_list = outs.get("context")
        if isinstance(ctx_list, list):
            clean = [c for c in ctx_list if isinstance(c, dict)]
            if clean:
                is_retriever = node_type in _RETRIEVER_NODE_TYPES or (
                    not node_type
                    and any(tag in node_id for tag in ("retriever", "bm25", "vector", "hybrid"))
                    and not any(tag in node_id for tag in ("rerank", "mmr"))
                )
                is_post = node_type in _POST_RETRIEVAL_NODE_TYPES or any(
                    tag in node_id for tag in ("rerank", "mmr")
                )
                if is_retriever and not is_post:
                    retriever_chunks = clean
                final_context_chunks = clean

        # Capture optional prompt_template context-only token metadata when emitted
        for key in (
            "context_tokens",
            "context_token_source",
            "context_char_count",
            "context_chunk_count",
        ):
            if key in outs and outs[key] is not None:
                prompt_meta[key] = outs[key]

    if not retriever_chunks and final_context_chunks:
        retriever_chunks = final_context_chunks

    return answer, retriever_chunks, final_context_chunks, prompt_meta


class EvaluatorInput(BaseModel):
    """Typed, read-only payload passed into every evaluator."""

    case_index: int = 0
    query: str
    expected_answer: str | None = None
    relevant_items: list[RelevanceJudgment] = Field(default_factory=list)
    answer: str = ""
    retrieved_chunks: list[dict[str, Any]] = Field(default_factory=list)
    context_chunks: list[dict[str, Any]] = Field(default_factory=list)
    context_tokens: int | None = None
    context_token_source: str | None = None
    raw_traces: list[dict[str, Any]] = Field(default_factory=list)
    telemetry: dict[str, Any] = Field(default_factory=dict)
    run_status: str = "finished"
    k: int = Field(default=5, ge=1, le=50)
    span_recall_threshold: float = Field(default=0.30, gt=0.0, le=1.0)


@dataclass
class CaseEvalContext:
    """Shared normalized representation computed ONCE per trial across all evaluators."""

    inp: EvaluatorInput
    retrieved: list[NormalizedChunk]
    context: list[NormalizedChunk]
    answer_tokens: frozenset[str]
    query_tokens: frozenset[str]
    normalized_text_cache: dict[str, tuple[frozenset[str], bytes]]
    cached_deterministic: dict[str, Any] | None = None


def build_shared_eval_context(
    inp: EvaluatorInput,
    *,
    token_cache: dict[str, tuple[frozenset[str], bytes]] | None = None,
) -> CaseEvalContext:
    """Normalize query, answer, retrieved, and context chunks once for reuse by all evaluators."""
    cache = token_cache if token_cache is not None else {}
    retrieved_norm = [
        normalize_chunk_readonly(ch, idx, cache) for idx, ch in enumerate(inp.retrieved_chunks)
    ]
    context_norm = [
        normalize_chunk_readonly(ch, idx, cache) for idx, ch in enumerate(inp.context_chunks)
    ]
    ans_toks, _ = _fast_text_tokens_and_hash(inp.answer)
    q_toks, _ = _fast_text_tokens_and_hash(inp.query)
    return CaseEvalContext(
        inp=inp,
        retrieved=retrieved_norm,
        context=context_norm,
        answer_tokens=ans_toks,
        query_tokens=q_toks,
        normalized_text_cache=cache,
    )


class BaseEvaluator(Protocol):
    evaluator_id: str
    version: str
    dimension: str

    def evaluate(self, ctx: CaseEvalContext) -> list[MetricResult]: ...


class AnswerQualityEvaluator:
    """Zero-behavior-change wrapper around `comparison_scoring.score_deterministic_side`."""

    evaluator_id = "answer_quality"
    version = ANSWER_EVAL_VERSION
    dimension = "answer_quality"

    def evaluate(self, ctx: CaseEvalContext) -> list[MetricResult]:
        inp = ctx.inp
        if ctx.cached_deterministic is None:
            ctx.cached_deterministic = score_deterministic_side(
                query=inp.query,
                expected_answer=inp.expected_answer,
                answer=inp.answer,
                chunks=inp.context_chunks or inp.retrieved_chunks,
                run_status=inp.run_status,
            )
        det = ctx.cached_deterministic
        results: list[MetricResult] = []
        mapping = [
            (
                "answer.query_term_overlap",
                "query_term_overlap",
                "score_0_100",
                "system",
                ["query", "answer"],
            ),
            (
                "answer.context_lexical_overlap",
                "answer_context_lexical_overlap",
                "score_0_100",
                "context",
                ["answer", "context_chunks"],
            ),
            (
                "answer.reference_match",
                "reference_match",
                "score_0_100",
                "system",
                ["answer", "expected_answer"] if det.get("has_reference") else ["answer"],
            ),
            (
                "answer.evidence_coverage_estimate",
                "evidence_coverage_estimate",
                "score_0_100",
                "context",
                ["answer", "context_chunks"],
            ),
            (
                "answer.composite",
                "deterministic_indicator_composite",
                "score_0_100",
                "system",
                ["query", "answer"],
            ),
        ]
        for metric_id, key, unit, level, avail in mapping:
            val = det.get(key)
            if val is None:
                reason = (
                    "Expected answer absent."
                    if key == "reference_match"
                    else "Required input absent."
                )
                results.append(
                    MetricResult(
                        metric_id=metric_id,
                        version=self.version,
                        level=level,  # type: ignore[arg-type]
                        fairness_level="not_required",
                        value=None,
                        unit=unit,
                        status="unavailable",
                        inputs_available=avail,
                        missing_reason=reason,
                    )
                )
            else:
                warnings = (
                    [str(det["answer_context_note"])]
                    if key == "answer_context_lexical_overlap" and det.get("answer_context_note")
                    else []
                )
                results.append(
                    MetricResult(
                        metric_id=metric_id,
                        version=self.version,
                        level=level,  # type: ignore[arg-type]
                        fairness_level="not_required",
                        value=val,
                        unit=unit,
                        status="ok",
                        inputs_available=avail,
                        warnings=warnings,
                    )
                )
        return results


class OperationalEvaluator:
    """Zero-behavior-change wrapper around `summarize_run_telemetry` output."""

    evaluator_id = "operational"
    version = OPS_EVAL_VERSION
    dimension = "operational"

    def evaluate(self, ctx: CaseEvalContext) -> list[MetricResult]:
        tel = ctx.inp.telemetry or {}
        entries = [
            ("ops.wall_ms", tel.get("wall_ms"), "ms"),
            ("ops.critical_path_ms", tel.get("critical_path_ms"), "ms"),
            ("ops.actual_cost_usd", tel.get("actual_cost_usd"), "usd"),
            ("ops.total_tokens", tel.get("total_tokens"), "tokens"),
            ("ops.cache_hits", tel.get("cache_hits"), "count"),
            ("ops.success_rate", 1.0 if ctx.inp.run_status == "finished" else 0.0, "ratio"),
        ]
        results: list[MetricResult] = []
        for metric_id, val, unit in entries:
            if val is None:
                results.append(
                    MetricResult(
                        metric_id=metric_id,
                        version=self.version,
                        level="system",
                        fairness_level="not_required",
                        value=None,
                        unit=unit,
                        status="unavailable",
                        inputs_available=["telemetry"],
                        missing_reason=f"Telemetry field missing for {metric_id}.",
                    )
                )
            else:
                results.append(
                    MetricResult(
                        metric_id=metric_id,
                        version=self.version,
                        level="system",
                        fairness_level="not_required",
                        value=val,
                        unit=unit,
                        status="ok",
                        inputs_available=["telemetry"],
                    )
                )
        return results
