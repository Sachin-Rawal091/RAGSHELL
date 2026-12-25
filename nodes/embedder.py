"""LiteLLM embedder node — generates vector embeddings with embedding fingerprint.

Hard rule 7 (D10): The embedding fingerprint check blocks the run on mismatch.
LangChain and LangGraph must NEVER be imported here (D8).
"""

from __future__ import annotations

import asyncio
import logging
from typing import Any, Literal

from pydantic import BaseModel, Field

from engine.comparison_telemetry import extract_usage_record
from engine.contracts import EmbeddingFingerprint, Modality, PortType
from engine.events import RunEvent, RunEventType
from engine.manifest import NodeCategory, NodeManifest, PortDef
from engine.providers import PROVIDER_SPECS, _get_model_cost_map
from engine.registry import RunContext, lazy_import_attr
from nodes._litellm_helpers import load_litellm_module

logger = logging.getLogger(__name__)


def _get_litellm() -> Any:
    return load_litellm_module(globals())


def _get_tiktoken() -> Any:
    return lazy_import_attr(globals(), "tiktoken")


def __getattr__(name: str) -> Any:
    if name == "litellm":
        return _get_litellm()
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


class LiteLLMEmbedderConfig(BaseModel):
    provider_profile: str = Field(
        default="auto",
        description=(
            "Provider profile ('auto' infers from model prefix & .env, or select a saved "
            "Local Ollama / Cloud profile)"
        ),
        json_schema_extra={"format": "provider_profile"},
    )
    model: str = Field(
        default="ollama/nomic-embed-text",
        description=(
            "Embedding model (e.g. ollama/nomic-embed-text, text-embedding-3-small, "
            "gemini/gemini-embedding-001, openrouter/openai/text-embedding-3-small)"
        ),
        json_schema_extra={"format": "embedding_model"},
    )
    api_base: str | None = Field(
        default=None,
        description="Optional endpoint override (e.g. http://127.0.0.1:11434 for Ollama)",
    )
    dimension: int = Field(default=768, description="Vector dimension")
    chunker_hash: str = Field(
        default="",
        description="Content/config hash of upstream chunker if applied",
    )
    timeout_seconds: float = Field(
        default=300.0,
        ge=0.1,
        le=3600.0,
        description="Total timeout in seconds for the embedding request",
    )
    max_input_tokens_override: int | None = Field(
        default=None,
        ge=1,
        le=1_000_000,
        description=(
            "Optional user-supplied maximum input tokens per chunk (used strictly as a "
            "user limit override; never treated as discovered metadata or used to select "
            "a tokenizer)"
        ),
    )
    nomic_prefix_role: Literal["auto", "query", "document"] = Field(
        default="auto",
        description=(
            "Prefix role for nomic-embed-* models: 'auto' uses 'search_query: ' for query "
            "inputs and 'search_document: ' for chunks; override to benchmark HyDE passages."
        ),
    )


NOMIC_PREFIX_SCHEME = "nomic_search_v1"


def _is_nomic_embed_model(model: str) -> bool:
    return "nomic-embed" in (model or "").lower()


def _apply_nomic_prefix(texts: list[str], *, role: Literal["query", "document"]) -> list[str]:
    """Prepend Nomic task prefix without double-prefixing or mutating caller objects."""
    prefix = "search_query: " if role == "query" else "search_document: "
    out: list[str] = []
    for text in texts:
        stripped = text.lstrip()
        if stripped.lower().startswith(("search_query:", "search_document:")):
            out.append(text)
        else:
            out.append(f"{prefix}{text}")
    return out


LITELLM_EMBEDDER_MANIFEST = NodeManifest(
    id="litellm_embedder",
    category=NodeCategory.EMBEDDER,
    inputs=[
        PortDef(name="query", type=PortType.QUERY, required=False),
        PortDef(name="chunks", type=PortType.CHUNKS, required=False),
    ],
    outputs=[
        PortDef(name="embeddings", type=PortType.EMBEDDINGS),
    ],
    config_schema=LiteLLMEmbedderConfig.model_json_schema(),
    capabilities=["text-embedding", "local-first"],
)


def _lookup_model_max_input_tokens(model: str) -> int | None:
    """Inspect LiteLLM model_cost metadata conservatively without fabricating unknown caps."""
    mc = _get_model_cost_map()
    candidates = [model]
    if model.startswith("openrouter/openai/"):
        candidates.append(model.removeprefix("openrouter/openai/"))
    for key in candidates:
        meta = mc.get(key)
        if isinstance(meta, dict):
            raw = meta.get("max_input_tokens")
            if isinstance(raw, int) and not isinstance(raw, bool) and raw > 0:
                return raw
    return None


def _resolve_compatible_tokenizer(model: str) -> Any | None:
    """Return an exact/verified compatible local tiktoken Encoding, or None when unavailable.

    Covers Case (a) exact OpenAI model mapping and Case (b) verified OpenAI-via-prefix
    (`openai/<model>`, `openrouter/openai/<model>`). Never substitutes `cl100k_base` for
    Gemini, Ollama, or arbitrary custom endpoints.
    """
    candidates = [model]
    if model.startswith("openrouter/openai/"):
        candidates.append(model.removeprefix("openrouter/openai/"))
    elif model.startswith("openai/"):
        candidates.append(model.removeprefix("openai/"))

    tk = _get_tiktoken()
    for name in candidates:
        try:
            return tk.encoding_for_model(name)
        except KeyError:
            continue
    return None


def validate_embedding_inputs(
    model: str,
    texts: list[str],
    *,
    max_input_tokens_override: int | None = None,
) -> list[str]:
    """Validate incoming chunks against embedding model limits using a 4-case policy.

    Returns emitted non-blocking warning messages (e.g. Case c risk indicators).
    Raises ValueError on exact local tokenizer overflow (Cases a & b).
    """
    if not texts:
        return []

    limit = (
        max_input_tokens_override
        if max_input_tokens_override is not None
        else _lookup_model_max_input_tokens(model)
    )
    if limit is None:
        # Case (d): unknown provider limit and no user override — defer cleanly to provider.
        return []

    enc = _resolve_compatible_tokenizer(model)
    warnings: list[str] = []

    if enc is not None:
        # Cases (a) & (b): exact or verified compatible tokenizer available — validate strictly.
        for idx, text in enumerate(texts):
            tok_count = len(enc.encode_ordinary(text))
            if tok_count > limit:
                raise ValueError(
                    f"Embedding input chunk {idx} exceeds maximum input tokens for model "
                    f"'{model}' ({tok_count} tokens > {limit} max_input_tokens). "
                    "Reduce chunk_size or split large chunks before embedding."
                )
        return warnings

    # Case (c): limit is known, exact local tokenizer is unavailable (e.g. Gemini).
    # Never fail or claim validation safety on heuristics; emit non-authoritative risk indicator.
    for idx, text in enumerate(texts):
        high_risk = (text.isascii() and len(text) > limit * 3) or (
            not text.isascii() and len(text) > limit
        )
        if high_risk:
            msg = (
                f"Token limit ({limit}) is known for '{model}', but the exact tokenizer is "
                f"unavailable locally. Chunk {idx} ({len(text)} chars) may exceed the "
                "provider's limit; exact validation is deferred to the provider."
            )
            warnings.append(msg)
            logger.warning(msg)
    return warnings


async def litellm_embedder_run(
    inputs: dict[str, Any], config: dict[str, Any], ctx: RunContext
) -> dict[str, Any]:
    cfg = LiteLLMEmbedderConfig.model_validate(config)
    details_fn = getattr(ctx, "resolve_provider_details", None)
    resolved = (
        details_fn(
            provider_profile=cfg.provider_profile,
            model=cfg.model,
            explicit_api_base=cfg.api_base,
        )
        if callable(details_fn)
        else ctx.resolve_provider(
            provider_profile=cfg.provider_profile,
            model=cfg.model,
            explicit_api_base=cfg.api_base,
        )
    )
    resolved_provider = resolved.get("provider")
    if resolved_provider:
        spec = PROVIDER_SPECS.get(resolved_provider)
        if spec and not spec.supports_embeddings:
            raise ValueError(
                spec.embedding_note
                or f"Provider {resolved_provider!r} does not support embeddings."
            )
    resolved_model = str(resolved.get("model") or cfg.model)
    prefix_scheme = NOMIC_PREFIX_SCHEME if _is_nomic_embed_model(resolved_model) else ""

    texts: list[str] = []
    is_query_input = True
    if "query" in inputs and str(inputs["query"] or "").strip():
        texts = [str(inputs["query"])]
        is_query_input = True
    elif "chunks" in inputs:
        is_query_input = False
        chunks = inputs["chunks"] or []
        if not chunks:
            fp = EmbeddingFingerprint(
                modality=Modality.TEXT,
                embedder_model=resolved_model,
                dimension=cfg.dimension,
                chunker_hash=cfg.chunker_hash,
                prefix_scheme=prefix_scheme,
            )
            return {
                "embeddings": {
                    "vectors": [],
                    "fingerprint": fp.model_dump(mode="json"),
                }
            }
        for c in chunks:
            if isinstance(c, dict):
                texts.append(str(c.get("text") or ""))
            else:
                texts.append(str(c))
        if not any(t.strip() for t in texts):
            ctx.emit(
                RunEvent(
                    type=RunEventType.PROGRESS,
                    node_id=ctx.node_id,
                    data="Skipped embedding: all chunk texts are empty.",
                )
            )
            fp = EmbeddingFingerprint(
                modality=Modality.TEXT,
                embedder_model=resolved_model,
                dimension=cfg.dimension,
                chunker_hash=cfg.chunker_hash,
                prefix_scheme=prefix_scheme,
            )
            return {
                "embeddings": {
                    "vectors": [],
                    "fingerprint": fp.model_dump(mode="json"),
                }
            }
    else:
        raw_query = str(inputs.get("query") or "")
        if not raw_query.strip():
            # Providers such as Gemini reject empty embedding inputs with HTTP 400.
            ctx.emit(
                RunEvent(
                    type=RunEventType.PROGRESS,
                    node_id=ctx.node_id,
                    data="Skipped embedding: input query is empty.",
                )
            )
            fp = EmbeddingFingerprint(
                modality=Modality.TEXT,
                embedder_model=resolved_model,
                dimension=cfg.dimension,
                chunker_hash=cfg.chunker_hash,
                prefix_scheme=prefix_scheme,
            )
            return {
                "embeddings": {
                    "vectors": [],
                    "fingerprint": fp.model_dump(mode="json"),
                }
            }
        texts = [raw_query]
        is_query_input = True

    if prefix_scheme:
        effective_role: Literal["query", "document"] = (
            cfg.nomic_prefix_role
            if cfg.nomic_prefix_role != "auto"
            else ("query" if is_query_input else "document")
        )
        texts = _apply_nomic_prefix(texts, role=effective_role)

    total_chars = sum(len(t) for t in texts)
    if len(texts) > 25 or total_chars > 15_000:
        emb_warnings = await asyncio.to_thread(
            validate_embedding_inputs,
            resolved_model,
            texts,
            max_input_tokens_override=cfg.max_input_tokens_override,
        )
    else:
        emb_warnings = validate_embedding_inputs(
            resolved_model,
            texts,
            max_input_tokens_override=cfg.max_input_tokens_override,
        )
    for warn_msg in emb_warnings:
        ctx.emit(RunEvent(type=RunEventType.PROGRESS, node_id=ctx.node_id, data=warn_msg))

    kwargs: dict[str, Any] = {
        "model": resolved_model,
        "input": texts,
        "timeout": cfg.timeout_seconds,
    }
    if resolved["api_base"]:
        kwargs["api_base"] = resolved["api_base"]
    if resolved["api_key"]:
        kwargs["api_key"] = resolved["api_key"]

    recorder = getattr(ctx, "record_usage", None)
    response: Any = None
    try:
        response = await asyncio.wait_for(
            _get_litellm().aembedding(**kwargs),
            timeout=cfg.timeout_seconds,
        )
    except asyncio.TimeoutError as exc:
        if callable(recorder):
            recorder(
                extract_usage_record(
                    None,
                    model=resolved_model,
                    provider=resolved_provider,
                    api_base=resolved.get("api_base"),
                    resolved_origin=resolved.get("origin"),
                    is_embedding=True,
                )
            )
        raise TimeoutError(
            f"litellm_embedder exceeded timeout ({cfg.timeout_seconds:.1f}s)"
        ) from exc
    except Exception as exc:
        if callable(recorder):
            recorder(
                extract_usage_record(
                    None,
                    model=resolved_model,
                    provider=resolved_provider,
                    api_base=resolved.get("api_base"),
                    resolved_origin=resolved.get("origin"),
                    is_embedding=True,
                )
            )
        from engine.logging_config import scrub_log_text

        extra = [str(resolved["api_key"])] if resolved.get("api_key") else ()
        raise RuntimeError(scrub_log_text(str(exc), extra)) from None

    if callable(recorder):
        recorder(
            extract_usage_record(
                response,
                model=resolved_model,
                provider=resolved_provider,
                api_base=resolved.get("api_base"),
                resolved_origin=resolved.get("origin"),
                is_embedding=True,
            )
        )

    vectors: list[list[float]] = []
    for item in response.data:
        if isinstance(item, dict):
            vectors.append(item["embedding"])
        else:
            vectors.append(item.embedding)

    detected_dim = len(vectors[0]) if vectors else cfg.dimension

    chunker_hash = cfg.chunker_hash
    if not chunker_hash and "chunks" in inputs and inputs["chunks"]:
        first_chunk = inputs["chunks"][0]
        if isinstance(first_chunk, dict):
            chunker_hash = first_chunk.get("metadata", {}).get("chunker_hash", "")

    fingerprint = EmbeddingFingerprint(
        modality=Modality.TEXT,
        embedder_model=resolved_model,
        dimension=detected_dim,
        chunker_hash=chunker_hash,
        prefix_scheme=prefix_scheme,
    )

    return {
        "embeddings": {
            "vectors": vectors,
            "fingerprint": fingerprint.model_dump(mode="json"),
        }
    }
