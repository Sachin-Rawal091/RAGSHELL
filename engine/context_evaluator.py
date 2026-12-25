"""Context Utilization & Efficiency Evaluator (Dimension D).

Evaluates the final `CONTEXT` port payload (after reranking, filtering, or truncation),
strictly separated from raw retrieval and answer-grounding overlap.
Uses exact `tiktoken` (`cl100k_base`) when installed with a zero-dependency cached fallback.
LangChain and LangGraph must NEVER be imported here (D8).
"""

from __future__ import annotations

import hashlib
import re
from collections import OrderedDict
from functools import lru_cache
from typing import Any

from engine.comparison_evaluators import (
    MISSING_JUDGMENTS_REASON,
    CaseEvalContext,
    MetricResult,
    NormalizedChunk,
)
from engine.retrieval_evaluator import match_chunks_against_judgments

CONTEXT_EVAL_VERSION = "ctx-v1.1"
_FALLBACK_TOK_RE = re.compile(r"\w+|[^\w\s]")
_CITATION_BRACKET_RE = re.compile(r"\[(\d{1,3})\]")
_CITATION_SOURCE_RE = re.compile(r"\[source:\s*([^\]]{1,256})\]", re.I)
_SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?])\s+|\n+")
_TOKEN_CACHE: OrderedDict[str, tuple[tuple[int, str], int]] = OrderedDict()
_TOKEN_CACHE_MAX_ENTRIES = 512
_TOKEN_CACHE_MAX_CHARS = 256_000
_token_cache_chars = 0


@lru_cache(maxsize=1)
def _get_tiktoken_encoder() -> Any | None:
    try:
        import tiktoken

        return tiktoken.get_encoding("cl100k_base")
    except Exception:
        return None


def count_text_tokens(text: str) -> tuple[int, str]:
    """Count tokens using hash-keyed byte-bounded cache with `tiktoken` or regex fallback."""
    global _token_cache_chars
    if not text:
        enc = _get_tiktoken_encoder()
        return 0, "tokens" if enc is not None else "tokens_est"
    digest = hashlib.sha256(text.encode("utf-8", errors="replace")).hexdigest()
    cached = _TOKEN_CACHE.get(digest)
    if cached is not None:
        _TOKEN_CACHE.move_to_end(digest)
        return cached[0]
    enc = _get_tiktoken_encoder()
    if enc is not None:
        res = (len(enc.encode(text, disallowed_special=())), "tokens")
    else:
        pieces = len(_FALLBACK_TOK_RE.findall(text))
        res = (max(1, round(pieces * 1.15)), "tokens_est")
    entry_cost = min(len(text), 4096)
    if entry_cost <= _TOKEN_CACHE_MAX_CHARS:
        _TOKEN_CACHE[digest] = (res, entry_cost)
        _token_cache_chars += entry_cost
        while (
            len(_TOKEN_CACHE) > _TOKEN_CACHE_MAX_ENTRIES
            or _token_cache_chars > _TOKEN_CACHE_MAX_CHARS
        ):
            _k, (_, evicted_cost) = _TOKEN_CACHE.popitem(last=False)
            _token_cache_chars = max(0, _token_cache_chars - evicted_cost)
    return res


def extract_citations(answer: str) -> dict[str, Any]:
    """Extract structured inline citations `[1]`, `[source: ...]` from answer text."""
    clean = (answer or "").strip()
    if not clean:
        return {
            "indices": [],
            "sources": [],
            "has_structured": False,
            "covered_sentences": 0,
            "total_sentences": 0,
        }
    indices = [int(m) for m in _CITATION_BRACKET_RE.findall(clean)]
    sources = [m.strip() for m in _CITATION_SOURCE_RE.findall(clean) if m.strip()]
    sentences = [s.strip() for s in _SENTENCE_SPLIT_RE.split(clean) if len(s.strip()) >= 8]
    covered = sum(
        1 for s in sentences if _CITATION_BRACKET_RE.search(s) or _CITATION_SOURCE_RE.search(s)
    )
    return {
        "indices": indices,
        "sources": sources,
        "has_structured": bool(indices or sources),
        "covered_sentences": covered,
        "total_sentences": len(sentences),
    }


def _chunk_contributed_to_answer(ch: NormalizedChunk, ans_tokens: frozenset[str]) -> bool:
    if not ch.token_set or not ans_tokens:
        return False
    overlap = len(ch.token_set & ans_tokens)
    # Chunk counts as utilized if >= 25% of its informative tokens (capped at 12) appear in answer
    denom = max(1, min(len(ch.token_set), 12))
    return (overlap / denom) >= 0.25


class ContextEvaluator:
    """Dimension D evaluator measuring final context quality, utilization, and token efficiency."""

    evaluator_id = "context"
    version = CONTEXT_EVAL_VERSION
    dimension = "context"

    def evaluate(self, ctx: CaseEvalContext) -> list[MetricResult]:
        inp = ctx.inp
        context_chunks = ctx.context
        retrieved_chunks = ctx.retrieved

        # Context-only token counts (explicitly separated from system prompt & user query)
        per_chunk_tokens: list[int] = []
        tok_unit = "tokens"
        for ch in context_chunks:
            cnt, unit = count_text_tokens(ch.text)
            per_chunk_tokens.append(cnt)
            tok_unit = unit

        computed_ctx_tokens = sum(per_chunk_tokens)
        if inp.context_tokens is not None and inp.context_tokens >= 0:
            ctx_tokens_total = int(inp.context_tokens)
            ctx_tok_unit = inp.context_token_source or tok_unit
        else:
            ctx_tokens_total = computed_ctx_tokens
            ctx_tok_unit = tok_unit

        ret_tokens_total = sum(count_text_tokens(ch.text)[0] for ch in retrieved_chunks)
        compression_delta: float | None = (
            round((ret_tokens_total - ctx_tokens_total) / ret_tokens_total, 4)
            if ret_tokens_total > 0
            else None
        )

        # Match final CONTEXT port against relevance judgments
        match_res = match_chunks_against_judgments(
            context_chunks,
            inp.relevant_items,
            k=max(inp.k, len(context_chunks)) if context_chunks else inp.k,
            span_threshold=inp.span_recall_threshold,
        )
        has_pos = match_res["n_positive_judgments"] > 0
        fairness = match_res["fairness_level"]
        warnings_base = list(match_res["fairness_warnings"])
        if ctx_tok_unit == "tokens_est":
            warnings_base.append("token_count_estimated_without_tiktoken")

        relevant_chunk_tokens = 0
        useful_chunks_count = 0
        useful_utilized_count = 0
        for m in match_res["matches"]:
            tok_c = per_chunk_tokens[m.rank] if m.rank < len(per_chunk_tokens) else 0
            is_rel = m.matched_judgment_idx is not None and not m.is_duplicate
            if is_rel:
                relevant_chunk_tokens += tok_c
                useful_chunks_count += 1
                if _chunk_contributed_to_answer(context_chunks[m.rank], ctx.answer_tokens):
                    useful_utilized_count += 1

        if has_pos and computed_ctx_tokens > 0:
            token_efficiency: float | None = round(
                min(1.0, relevant_chunk_tokens / computed_ctx_tokens), 4
            )
            noise_ratio: float | None = round(max(0.0, 1.0 - token_efficiency), 4)
        else:
            token_efficiency = None
            noise_ratio = None

        # Context Utilization: fraction of useful retrieved context chunks contributing to answer
        if has_pos and useful_chunks_count > 0:
            utilization: float | None = round(useful_utilized_count / useful_chunks_count, 4)
            util_warnings = [*warnings_base, "heuristic_lexical_overlap"]
        elif context_chunks and inp.answer.strip() and not has_pos:
            # No ground-truth relevance judgments -> report honest unavailable rather than guessing
            utilization = None
            util_warnings = []
        else:
            utilization = None
            util_warnings = []

        # Citation coverage: structured citations only — never turn missing citations into 0.0!
        cit = extract_citations(inp.answer)
        if not inp.answer.strip():
            cit_cov: float | None = None
            cit_reason: str | None = "No answer generated."
            cit_warnings: list[str] = []
        elif cit["has_structured"] and cit["total_sentences"] > 0:
            cit_cov = round(cit["covered_sentences"] / cit["total_sentences"], 4)
            cit_reason = None
            cit_warnings = ["structural_citation_coverage_not_semantic_grounding"]
        else:
            cit_cov = None
            cit_reason = "No structured citations present in answer."
            cit_warnings = ["requires_structured_citations"]

        out: list[MetricResult] = [
            MetricResult(
                metric_id="context.tokens_only",
                version=self.version,
                level="context",
                fairness_level="not_required",
                value=ctx_tokens_total,
                unit=ctx_tok_unit,
                status="ok",
                inputs_available=["context_chunks"],
                evidence={"chunk_count": len(context_chunks)},
                warnings=["token_count_estimated_without_tiktoken"]
                if ctx_tok_unit == "tokens_est"
                else [],
            ),
            MetricResult(
                metric_id="context.compression_delta",
                version=self.version,
                level="context",
                fairness_level="not_required",
                value=compression_delta,
                unit="ratio",
                status="ok" if compression_delta is not None else "unavailable",
                inputs_available=["retrieved_chunks", "context_chunks"],
                missing_reason=None
                if compression_delta is not None
                else "No retrieved chunks to compare.",
                evidence={
                    "retrieved_tokens": ret_tokens_total,
                    "context_tokens": ctx_tokens_total,
                },
            ),
            MetricResult(
                metric_id="context.citation_coverage",
                version=self.version,
                level="context",
                fairness_level="not_required",
                value=cit_cov,
                unit="ratio",
                status="ok" if cit_cov is not None else "unavailable",
                inputs_available=["answer"],
                missing_reason=cit_reason,
                evidence={
                    "covered_sentences": cit["covered_sentences"],
                    "total_sentences": cit["total_sentences"],
                    "citation_count": len(cit["indices"]) + len(cit["sources"]),
                },
                warnings=cit_warnings,
            ),
        ]

        rel_items: list[tuple[str, float | None, list[str], str]] = [
            (
                "context.precision_at_k",
                match_res["precision_at_k"],
                warnings_base,
                MISSING_JUDGMENTS_REASON,
            ),
            (
                "context.recall_at_k",
                match_res["recall_at_k"],
                warnings_base,
                MISSING_JUDGMENTS_REASON,
            ),
            (
                "context.utilization",
                utilization,
                util_warnings,
                MISSING_JUDGMENTS_REASON
                if not has_pos
                else "No relevant chunks present in final context.",
            ),
            (
                "context.token_efficiency",
                token_efficiency,
                warnings_base,
                MISSING_JUDGMENTS_REASON if not has_pos else "No context tokens available.",
            ),
            (
                "context.noise_ratio",
                noise_ratio,
                warnings_base,
                MISSING_JUDGMENTS_REASON if not has_pos else "No context tokens available.",
            ),
        ]
        for metric_id, val, warns, miss in rel_items:
            if val is None:
                out.append(
                    MetricResult(
                        metric_id=metric_id,
                        version=self.version,
                        level="context",
                        fairness_level="unavailable",
                        value=None,
                        unit="ratio",
                        status="unavailable",
                        inputs_available=["context_chunks", "answer"],
                        missing_reason=miss,
                    )
                )
            else:
                out.append(
                    MetricResult(
                        metric_id=metric_id,
                        version=self.version,
                        level="context",
                        fairness_level=fairness,
                        value=val,
                        unit="ratio",
                        status="ok",
                        inputs_available=["context_chunks", "relevant_items", "answer"],
                        warnings=warns,
                        evidence={
                            "useful_chunks": useful_chunks_count,
                            "useful_utilized": useful_utilized_count,
                            "relevant_context_tokens": relevant_chunk_tokens,
                            "total_context_tokens": computed_ctx_tokens,
                            **(
                                {
                                    "attribution_mode": "heuristic_lexical_overlap",
                                    "requires_claim_attribution": True,
                                }
                                if metric_id == "context.utilization"
                                else {}
                            ),
                        },
                    )
                )
        return out
