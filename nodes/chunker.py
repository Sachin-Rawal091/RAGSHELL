"""Chunker nodes — split documents into retrievable chunks with chunker fingerprints.

Implements span-based recursive and token chunking (`recursive-v2` / `token-v2`):
- Preserves separator ownership policies (`end`, `start`, `none`) with `TextSegment`
  synthetic whitespace tracking.
- Enforces UAX #29 extended grapheme cluster (`\\X`) boundaries in both character and
  character-backed BPE token modes.
- Validates universal exact chunk sizes after separator/overlap/tail reconstruction to guard
  against BPE non-additivity ($T(A+B) \\neq T(A)+T(B)$).
- Strictly adheres to D8 (no LangChain/LangGraph imports) and keeps `regex` / `tiktoken`
  imports lazy so cold boot remains fast.
"""

from __future__ import annotations

import asyncio
import codecs
import functools
import hashlib
import json
from bisect import bisect_left, bisect_right
from dataclasses import dataclass
from typing import Any, Literal, Protocol

from pydantic import BaseModel, Field, model_validator

from engine.contracts import ChunkLocation, Modality, PortType
from engine.manifest import NodeCategory, NodeManifest, PortDef
from engine.registry import RunContext, lazy_import_attr

RECURSIVE_ALGO_VERSION = "recursive-v2"
TOKEN_ALGO_VERSION = "token-v2"

DEFAULT_SEPARATORS: tuple[str, ...] = (
    "\n\n",
    "\n",
    "। ",
    "।",
    "。",
    "？",
    "！",
    ". ",
    "? ",
    "! ",
    " ",
    "",
)


def _get_regex() -> Any:
    return lazy_import_attr(globals(), "regex")


def _get_tiktoken() -> Any:
    return lazy_import_attr(globals(), "tiktoken")


@functools.lru_cache(maxsize=8)
def _get_tiktoken_encoding(encoding_name: str) -> Any:
    """Resolve and cache a tiktoken Encoding instance lazily."""
    return _get_tiktoken().get_encoding(encoding_name)


def _get_tokenizer_impl_tag() -> str:
    tk = _get_tiktoken()
    return f"tiktoken:{getattr(tk, '__version__', 'unknown')}"


# ---------------------------------------------------------------------------
# Configuration models & three-stage legacy migration helpers
# ---------------------------------------------------------------------------


def _default_min_chunk_size_for(chunk_size: int) -> int:
    """Compute migration-aware default min_chunk_size when omitted from legacy config."""
    return min(25, max(0, chunk_size - 1))


class RecursiveChunkerConfig(BaseModel):
    """Configuration for recursive text chunker (`recursive-v2`)."""

    chunk_size: int = Field(
        500,
        description="Target maximum chunk size in configured length_unit (characters or tokens)",
        ge=50,
        le=8000,
    )
    chunk_overlap: int = Field(
        50,
        description="Target overlap between consecutive chunks in configured length_unit",
        ge=0,
        le=2000,
    )
    separators: list[str] = Field(
        default=list(DEFAULT_SEPARATORS),
        max_length=32,
        description="Ordered hierarchy of split separators (highest priority first)",
        json_schema_extra={"format": "separators_list"},
    )
    keep_separator: Literal["end", "start", "none"] = Field(
        "end",
        description=(
            "Where matched separators are retained: 'end' preserves trailing punctuation, "
            "'start' prepends to next chunk, 'none' strips separators while keeping source_spans"
        ),
    )
    overlap_mode: Literal["piece", "word_tail", "char_tail"] = Field(
        "word_tail",
        description="How overlap is taken when whole split pieces exceed chunk_overlap",
    )
    length_unit: Literal["characters", "tokens"] = Field(
        "characters",
        description="Unit used to measure chunk_size, chunk_overlap, and min_chunk_size",
    )
    tiktoken_encoding: str = Field(
        "cl100k_base",
        description=(
            "tiktoken encoding used only when length_unit='tokens' "
            "(independent of the embedding model's tokenizer)"
        ),
    )
    min_chunk_size: int = Field(
        25,
        description=(
            "Minimum non-overlapping core size before merging a trailing tail chunk "
            "(0 disables; defaults to min(25, chunk_size - 1) when omitted in legacy configs)"
        ),
        ge=0,
        le=2000,
    )

    @model_validator(mode="before")
    @classmethod
    def _hydrate_legacy_min_chunk_size(cls, data: Any) -> Any:
        if isinstance(data, dict) and "min_chunk_size" not in data:
            raw_size = data.get("chunk_size")
            if isinstance(raw_size, int) and not isinstance(raw_size, bool) and raw_size > 0:
                hydrated = dict(data)
                hydrated["min_chunk_size"] = _default_min_chunk_size_for(raw_size)
                return hydrated
        return data


class TokenChunkerConfig(BaseModel):
    """Configuration for token-based chunker (`token-v2`)."""

    chunk_size: int = Field(
        250,
        description="Target maximum chunk size in tokens",
        ge=20,
        le=4000,
    )
    chunk_overlap: int = Field(
        25,
        description="Token overlap between consecutive chunks",
        ge=0,
        le=1000,
    )
    tiktoken_encoding: str = Field(
        "cl100k_base",
        description=(
            "tiktoken encoding used to measure chunk tokens "
            "(independent of the embedding model's tokenizer)"
        ),
    )
    overlap_mode: Literal["piece", "word_tail", "char_tail"] = Field(
        "word_tail",
        description="How overlap is taken when whole split pieces exceed chunk_overlap",
    )
    min_chunk_size: int = Field(
        25,
        description=(
            "Minimum non-overlapping core token count before merging a trailing tail chunk "
            "(0 disables; defaults to min(25, chunk_size - 1) when omitted in legacy configs)"
        ),
        ge=0,
        le=1000,
    )

    @model_validator(mode="before")
    @classmethod
    def _hydrate_legacy_min_chunk_size(cls, data: Any) -> Any:
        if isinstance(data, dict) and "min_chunk_size" not in data:
            raw_size = data.get("chunk_size")
            if isinstance(raw_size, int) and not isinstance(raw_size, bool) and raw_size > 0:
                hydrated = dict(data)
                hydrated["min_chunk_size"] = _default_min_chunk_size_for(raw_size)
                return hydrated
        return data


def _coerce_int(val: Any) -> int | None:
    if isinstance(val, bool):
        return None
    if isinstance(val, int):
        return val
    return None


def parse_chunker_config_lenient(
    node_type: str,
    config: dict[str, Any] | None,
) -> tuple[dict[str, Any], list[str]]:
    """Stage 1 lenient parser for legacy workflows — hydrates defaults without throwing.

    Preserves invalid legacy bounds (`chunk_overlap >= chunk_size`, etc.) verbatim so saved
    graphs remain openable and inspectable in the Builder while returning actionable warnings.
    """
    raw = dict(config or {})
    warnings: list[str] = []

    if node_type == "recursive_chunker":
        defaults: dict[str, Any] = {
            "chunk_size": 500,
            "chunk_overlap": 50,
            "separators": list(DEFAULT_SEPARATORS),
            "keep_separator": "end",
            "overlap_mode": "word_tail",
            "length_unit": "characters",
            "tiktoken_encoding": "cl100k_base",
        }
    else:
        defaults = {
            "chunk_size": 250,
            "chunk_overlap": 25,
            "tiktoken_encoding": "cl100k_base",
            "overlap_mode": "word_tail",
        }

    hydrated = {**defaults, **raw}
    if "min_chunk_size" not in raw:
        size_int = _coerce_int(hydrated.get("chunk_size"))
        hydrated["min_chunk_size"] = (
            _default_min_chunk_size_for(size_int) if size_int is not None else 25
        )

    size_int = _coerce_int(hydrated.get("chunk_size"))
    overlap_int = _coerce_int(hydrated.get("chunk_overlap"))
    min_int = _coerce_int(hydrated.get("min_chunk_size"))

    if size_int is not None and overlap_int is not None and overlap_int >= size_int:
        warnings.append(
            f"chunk_overlap ({overlap_int}) must be < chunk_size ({size_int}); "
            "silent overlap clamping was removed in v2."
        )
    if size_int is not None and min_int is not None and min_int >= size_int:
        warnings.append(
            f"min_chunk_size ({min_int}) must be < chunk_size ({size_int}); "
            "lower min_chunk_size or increase chunk_size."
        )
    return hydrated, warnings


def validate_chunker_config_errors(
    node_type: str,
    config: dict[str, Any] | None,
    *,
    node_id: str | None = None,
) -> list[str]:
    """Stage 2/3 strict validator returning human-readable actionable errors."""
    raw = dict(config or {})
    prefix = f"Node '{node_id}': " if node_id else ""
    errors: list[str] = []

    model_cls = RecursiveChunkerConfig if node_type == "recursive_chunker" else TokenChunkerConfig
    try:
        cfg = model_cls(**raw)
    except Exception as exc:
        errors.append(f"{prefix}{exc}")
        return errors

    if cfg.chunk_overlap >= cfg.chunk_size:
        errors.append(
            f"{prefix}chunk_overlap ({cfg.chunk_overlap}) must be strictly less than "
            f"chunk_size ({cfg.chunk_size}); lower chunk_overlap or increase chunk_size."
        )
    if cfg.min_chunk_size >= cfg.chunk_size:
        errors.append(
            f"{prefix}min_chunk_size ({cfg.min_chunk_size}) must be strictly less than "
            f"chunk_size ({cfg.chunk_size}); lower min_chunk_size or increase chunk_size."
        )

    uses_tokens = node_type == "token_chunker" or (
        isinstance(cfg, RecursiveChunkerConfig) and cfg.length_unit == "tokens"
    )
    if uses_tokens:
        try:
            _get_tiktoken_encoding(cfg.tiktoken_encoding)
        except Exception as exc:
            errors.append(f"{prefix}invalid tiktoken_encoding {cfg.tiktoken_encoding!r}: {exc}")

    return errors


# ---------------------------------------------------------------------------
# Fingerprinting (`chunker_hash`)
# ---------------------------------------------------------------------------


def _normalize_separators(separators: list[str]) -> list[str]:
    """Deduplicate shadowed later separator entries while preserving priority order."""
    return list(dict.fromkeys(str(s) for s in separators))


def build_chunker_config_payload(
    *,
    method: Literal["recursive", "token"],
    chunk_size: int,
    chunk_overlap: int,
    separators: list[str] | None,
    keep_separator: Literal["end", "start", "none"],
    overlap_mode: Literal["piece", "word_tail", "char_tail"],
    length_unit: Literal["characters", "tokens"],
    tiktoken_encoding: str | None,
    min_chunk_size: int,
) -> dict[str, Any]:
    """Build canonical readable chunking configuration dict matching ``compute_chunker_hash``."""
    is_token = method == "token" or length_unit == "tokens"
    algo_version = TOKEN_ALGO_VERSION if method == "token" else RECURSIVE_ALGO_VERSION
    return {
        "algo_version": algo_version,
        "method": method,
        "chunk_size": chunk_size,
        "chunk_overlap": chunk_overlap,
        "separators": _normalize_separators(separators) if separators is not None else None,
        "keep_separator": keep_separator,
        "overlap_mode": overlap_mode,
        "length_unit": "tokens" if is_token else "characters",
        "tiktoken_encoding": tiktoken_encoding if is_token else None,
        "min_chunk_size": min_chunk_size,
    }


def compute_chunker_hash(
    *,
    method: Literal["recursive", "token"],
    chunk_size: int,
    chunk_overlap: int,
    separators: list[str] | None,
    keep_separator: Literal["end", "start", "none"],
    overlap_mode: Literal["piece", "word_tail", "char_tail"],
    length_unit: Literal["characters", "tokens"],
    tiktoken_encoding: str | None,
    min_chunk_size: int,
) -> str:
    """Compute canonical 16-char fingerprint of effective chunking configuration."""
    payload = build_chunker_config_payload(
        method=method,
        chunk_size=chunk_size,
        chunk_overlap=chunk_overlap,
        separators=separators,
        keep_separator=keep_separator,
        overlap_mode=overlap_mode,
        length_unit=length_unit,
        tiktoken_encoding=tiktoken_encoding,
        min_chunk_size=min_chunk_size,
    )
    encoded = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=True)
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()[:16]


def _compute_chunker_hash(method: str, chunk_size: int, chunk_overlap: int) -> str:
    """Legacy v1 fingerprint formula retained solely for migration non-collision checks."""
    raw = f"{method}:{chunk_size}:{chunk_overlap}"
    return hashlib.sha256(raw.encode()).hexdigest()[:16]


# ---------------------------------------------------------------------------
# Extended grapheme cluster (\X) boundaries & TextMeasurer implementations
# ---------------------------------------------------------------------------


def _grapheme_boundaries(text: str) -> list[int]:
    """Return strictly increasing UAX #29 extended grapheme cluster boundaries `[0, ..., len]`."""
    n = len(text)
    if n == 0:
        return [0]
    if text.isascii() and "\r" not in text:
        return list(range(n + 1))
    rx = _get_regex()
    bounds = [0]
    bounds.extend(m.end() for m in rx.finditer(r"\X", text))
    return bounds


def _slice_grapheme_prefix_end(
    text: str, pos: int, limit: int, *, max_end: int | None = None
) -> tuple[int, bool]:
    """Advance from *pos* up to *max_end* keeping char length <= *limit* on \\X bounds."""
    n = len(text) if max_end is None else min(len(text), max_end)
    if pos >= n:
        return n, False
    if limit <= 0:
        bounds, _ = _local_grapheme_step_end(text, pos, 32, max_end=n)
        return (bounds[1] if len(bounds) > 1 else n), True

    cand = min(n, pos + limit)
    look_end = min(n, cand + 1)
    window = text[pos:look_end]
    if window.isascii() and "\r" not in window:
        return cand, False

    bounds, _ = _local_grapheme_step_end(text, pos, limit + 32, max_end=n)
    idx = bisect_right(bounds, pos + limit) - 1
    if idx <= 0:
        return (bounds[1] if len(bounds) > 1 else n), True
    return bounds[idx], False


def _local_grapheme_step_end(
    text: str, pos: int, approx_window: int, *, max_end: int | None = None
) -> tuple[list[int], int]:
    """Compute local UAX #29 grapheme boundaries starting at *pos* without scanning 10 MB."""
    n = len(text) if max_end is None else min(len(text), max_end)
    end_probe = min(n, pos + max(64, approx_window))
    # Expand cleanly if non-ASCII extends past probe, stopping cleanly at first safe ASCII
    # non-CR character or document end so cluster never tears across probe end.
    while end_probe < n and not (
        text[end_probe - 1].isascii()
        and text[end_probe - 1] != "\r"
        and text[end_probe].isascii()
        and text[end_probe] != "\r"
    ):
        next_probe = min(n, end_probe + 256)
        if next_probe - pos > 65_536:
            end_probe = min(n, pos + 65_536)
            break
        end_probe = next_probe

    sub = text[pos:end_probe]
    if sub.isascii() and "\r" not in sub and (end_probe == n or text[end_probe].isascii()):
        local = [pos + i for i in range(len(sub) + 1)]
        return local, end_probe

    rx = _get_regex()
    local = [pos]
    local.extend(pos + m.end() for m in rx.finditer(r"\X", sub))
    return local, end_probe


class TextMeasurer(Protocol):
    unit: Literal["characters", "tokens"]

    def measure(self, text: str) -> int: ...

    def slice_prefix_end(
        self, text: str, pos: int, limit: int, *, max_end: int | None = None
    ) -> tuple[int, bool]:
        """Return `(end_offset, oversized_atomic)` aligned to an \\X grapheme boundary."""
        ...

    def tail_cut_offset(self, text: str, limit: int) -> int:
        """Return \\X-aligned cut offset inside *text* keeping tail <= *limit*."""
        ...


class CharMeasurer:
    """Fast character-length measurer respecting UAX #29 extended grapheme clusters."""

    unit: Literal["characters", "tokens"] = "characters"

    def measure(self, text: str) -> int:
        return len(text)

    def slice_prefix_end(
        self, text: str, pos: int, limit: int, *, max_end: int | None = None
    ) -> tuple[int, bool]:
        return _slice_grapheme_prefix_end(text, pos, limit, max_end=max_end)

    def tail_cut_offset(self, text: str, limit: int) -> int:
        n = len(text)
        if n == 0 or limit <= 0:
            return n
        if n <= limit:
            return 0
        min_start = n - limit
        # Peek slightly ahead of min_start to avoid scanning full text; step safely to \X.
        probe_start = max(0, min_start - 32)
        while probe_start > 0 and not (
            text[probe_start - 1].isascii()
            and text[probe_start - 1] != "\r"
            and text[probe_start].isascii()
            and text[probe_start] != "\r"
        ):
            probe_start = max(0, probe_start - 128)
            if n - probe_start > 65_536:
                probe_start = 0
                break
        sub = text[probe_start:]
        bounds = [probe_start + b for b in _grapheme_boundaries(sub)]
        idx = bisect_left(bounds, min_start)
        return bounds[idx] if idx < len(bounds) else n


class TiktokenMeasurer:
    """Exact character-backed tiktoken measurer with UAX #29 \\X grapheme safety."""

    unit: Literal["characters", "tokens"] = "tokens"

    def __init__(self, encoding_name: str = "cl100k_base") -> None:
        self.encoding_name = encoding_name
        self._enc = _get_tiktoken_encoding(encoding_name)

    def measure(self, text: str) -> int:
        if not text:
            return 0
        return len(self._enc.encode_ordinary(text))

    def _grapheme_token_checkpoints(self, sub: str, g_bounds: list[int]) -> list[tuple[int, int]]:
        """Build estimation hints `(tok_count, char_offset)` at valid UTF-8 & \\X bounds.

        NOTE: Prefix checkpoints are estimation hints ONLY; callers always verify exact token
        counts via `self.measure(sub[:char_offset])` because BPE is non-additive.
        """
        g_set = set(g_bounds)
        tokens = self._enc.encode_ordinary(sub)
        decoder = codecs.getincrementaldecoder("utf-8")("strict")
        checkpoints: list[tuple[int, int]] = [(0, 0)]
        char_pos = 0
        for tok_idx, tok_bytes in enumerate(self._enc.decode_tokens_bytes(tokens), start=1):
            char_pos += len(decoder.decode(tok_bytes, final=False))
            if decoder.getstate()[0] == b"" and char_pos in g_set:
                checkpoints.append((tok_idx, char_pos))
        tail = decoder.decode(b"", final=True)
        if tail:
            char_pos += len(tail)
        if checkpoints[-1][1] != len(sub) and len(sub) in g_set:
            checkpoints.append((len(tokens), len(sub)))
        return checkpoints

    def slice_prefix_end(
        self, text: str, pos: int, limit: int, *, max_end: int | None = None
    ) -> tuple[int, bool]:
        n = len(text) if max_end is None else min(len(text), max_end)
        if pos >= n:
            return n, False

        # Restrict window around limit tokens to keep memory/time bounded on huge spans.
        bounds, probe_end = _local_grapheme_step_end(text, pos, max(512, limit * 16), max_end=n)
        while probe_end < n and self.measure(text[pos:probe_end]) <= limit:
            prev_probe = probe_end
            more_bounds, probe_end = _local_grapheme_step_end(
                text, prev_probe, max(512, limit * 8), max_end=n
            )
            bounds.extend(more_bounds[1:])
            if len(bounds) > 65_536:
                break

        sub = text[pos : bounds[-1]]
        if self.measure(sub) <= limit:
            return bounds[-1], False

        rel_bounds = [b - pos for b in bounds]
        if len(rel_bounds) <= 1:
            return n, False
        checkpoints = self._grapheme_token_checkpoints(sub, rel_bounds)

        # Estimate upper/lower search window from token checkpoints, widened conservatively.
        est_toks = [cp[0] for cp in checkpoints]
        cp_idx = bisect_right(est_toks, limit) - 1
        est_char = checkpoints[max(0, cp_idx)][1]
        est_g = bisect_right(rel_bounds, est_char) - 1

        # Narrow bracket safely around estimate while always permitting full range if BPE shifted.
        lo_g = max(1, est_g - 8)
        if self.measure(sub[: rel_bounds[lo_g]]) > limit:
            lo_g = 1
        hi_g = min(len(rel_bounds) - 1, max(lo_g, est_g + 16))
        while hi_g < len(rel_bounds) - 1 and self.measure(sub[: rel_bounds[hi_g]]) <= limit:
            hi_g = min(len(rel_bounds) - 1, hi_g * 2)

        # Exact binary search over \X grapheme boundaries (re-tokenizes original source slices).
        best_g = 0
        lo, hi = lo_g, hi_g
        if limit <= 0 or self.measure(sub[: rel_bounds[1]]) > limit:
            return pos + rel_bounds[1], True

        while lo <= hi:
            mid = (lo + hi) // 2
            cnt = self.measure(sub[: rel_bounds[mid]])
            if cnt <= limit:
                best_g = mid
                lo = mid + 1
            else:
                hi = mid - 1

        # Probe up to 2 adjacent boundaries cleanly in case BPE merge shrunk boundary count by 1.
        for extra in (best_g + 1, best_g + 2):
            if extra < len(rel_bounds) and self.measure(sub[: rel_bounds[extra]]) <= limit:
                best_g = extra

        if best_g <= 0:
            return pos + rel_bounds[1], True
        return pos + rel_bounds[best_g], False

    def tail_cut_offset(self, text: str, limit: int) -> int:
        n = len(text)
        if n == 0 or limit <= 0:
            return n
        if self.measure(text) <= limit:
            return 0
        bounds = _grapheme_boundaries(text)
        # Binary search largest suffix (smallest start boundary index) with measure <= limit.
        lo, hi = 1, len(bounds) - 1
        best_pos = n
        while lo <= hi:
            mid = (lo + hi) // 2
            cnt = self.measure(text[bounds[mid] :])
            if cnt <= limit:
                best_pos = bounds[mid]
                hi = mid - 1
            else:
                lo = mid + 1
        return best_pos


def _build_measurer(
    length_unit: Literal["characters", "tokens"], encoding_name: str
) -> TextMeasurer:
    if length_unit == "tokens":
        return TiktokenMeasurer(encoding_name)
    return CharMeasurer()


# ---------------------------------------------------------------------------
# Internal Segment & Core Ownership Span Engine
# ---------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class TextSegment:
    """Internal segment mapping emitted chunk substrings back to source offsets."""

    text: str
    source_start: int | None
    source_end: int | None
    synthetic: bool = False


@dataclass(slots=True)
class _ChunkDraft:
    overlap_spans: list[tuple[int, int]]
    core_spans: list[tuple[int, int]]
    oversized_atomic: bool = False


@dataclass(slots=True)
class EmittedChunkDetail:
    """Detailed split record exposed internally for property verification."""

    text: str
    start_char: int
    end_char: int
    source_spans: list[list[int]] | None
    segments: list[TextSegment]
    overlap_spans: list[tuple[int, int]]
    core_spans: list[tuple[int, int]]
    oversized_atomic: bool


def _merge_tuple_spans(spans: list[tuple[int, int]]) -> list[tuple[int, int]]:
    if not spans:
        return []
    merged: list[tuple[int, int]] = []
    for s, e in spans:
        if s >= e:
            continue
        if merged and merged[-1][1] == s:
            merged[-1] = (merged[-1][0], e)
        elif merged and merged[-1][1] > s:
            merged[-1] = (merged[-1][0], max(merged[-1][1], e))
        else:
            merged.append((s, e))
    return merged


def _trimmed_bounds(text: str, s: int, e: int) -> tuple[int, int] | None:
    sub = text[s:e]
    stripped = sub.strip()
    if not stripped:
        return None
    lead = len(sub) - len(sub.lstrip())
    trail = len(sub) - len(sub.rstrip())
    return s + lead, e - trail


def _needs_synthetic_space(doc_text: str, prev_seg: TextSegment, cur_s: int) -> bool:
    if not prev_seg.text or prev_seg.source_end is None:
        return False
    prev_e = prev_seg.source_end
    if prev_e >= cur_s:
        return False
    prev_ch = prev_seg.text[-1]
    cur_ch = doc_text[cur_s]
    if prev_ch.isspace() or cur_ch.isspace():
        return False
    omitted = doc_text[prev_e:cur_s]
    if any(ch.isspace() for ch in omitted):
        return True
    return any(ch in ".?!" for ch in omitted) and cur_ch.isalnum()


def _materialize_chunk_segments(
    doc_text: str,
    raw_spans: list[tuple[int, int]],
    keep_separator: Literal["end", "start", "none"],
) -> tuple[list[TextSegment], str, int | None, int | None, list[list[int]] | None]:
    """Convert raw source intervals into `TextSegment` list + public Chunk fields."""
    merged = _merge_tuple_spans(raw_spans)
    if not merged:
        return [], "", None, None, None

    if keep_separator in ("end", "start"):
        # Contiguous ranges are stitched cleanly unless separated by trimmed blank outer gap.
        # In contiguous mode, bridge minor internal whitespace gaps within a single slice.
        s0, e_last = merged[0][0], merged[-1][1]
        trimmed = _trimmed_bounds(doc_text, s0, e_last)
        if trimmed is None:
            return [], "", None, None, None
        ts, te = trimmed
        seg = TextSegment(text=doc_text[ts:te], source_start=ts, source_end=te, synthetic=False)
        return [seg], seg.text, ts, te, None

    # keep_separator == "none": track distinct non-synthetic spans & insert synthetic glue.
    # First trim outer leading whitespace on the very first span and outer trailing whitespace
    # on the very last span while ignoring purely whitespace intermediate fragments.
    kept_spans: list[tuple[int, int]] = []
    for s, e in merged:
        tb = _trimmed_bounds(doc_text, s, e)
        if tb is not None:
            kept_spans.append(tb)

    if not kept_spans:
        return [], "", None, None, None

    segments: list[TextSegment] = []
    for s, e in kept_spans:
        if segments and _needs_synthetic_space(doc_text, segments[-1], s):
            segments.append(
                TextSegment(text=" ", source_start=None, source_end=None, synthetic=True)
            )
        if segments and not segments[-1].synthetic and segments[-1].source_end == s:
            prev = segments.pop()
            ns = prev.source_start if prev.source_start is not None else s
            segments.append(
                TextSegment(
                    text=doc_text[ns:e],
                    source_start=ns,
                    source_end=e,
                    synthetic=False,
                )
            )
        else:
            segments.append(
                TextSegment(text=doc_text[s:e], source_start=s, source_end=e, synthetic=False)
            )

    text = "".join(seg.text for seg in segments)
    source_spans = [
        [seg.source_start, seg.source_end]
        for seg in segments
        if not seg.synthetic and seg.source_start is not None and seg.source_end is not None
    ]
    if not source_spans:
        return [], "", None, None, None
    return segments, text, source_spans[0][0], source_spans[-1][1], source_spans


def _materialize_text(
    doc_text: str,
    raw_spans: list[tuple[int, int]],
    keep_separator: Literal["end", "start", "none"],
) -> str:
    _, txt, _, _, _ = _materialize_chunk_segments(doc_text, raw_spans, keep_separator)
    return txt


def _split_range_with_sep(
    doc_text: str,
    r_start: int,
    r_end: int,
    sep: str,
    keep_separator: Literal["end", "start", "none"],
) -> list[tuple[int, int]]:
    """Split `[r_start, r_end)` by literal non-empty *sep* respecting `keep_separator`."""
    sep_len = len(sep)
    match_starts: list[int] = []
    pos = r_start
    while True:
        idx = doc_text.find(sep, pos, r_end)
        if idx == -1:
            break
        match_starts.append(idx)
        pos = idx + sep_len

    if not match_starts:
        return [(r_start, r_end)]

    raw_pieces: list[tuple[int, int]] = []
    if keep_separator == "end":
        cur = r_start
        for m in match_starts:
            piece_end = m + sep_len
            raw_pieces.append((cur, piece_end))
            cur = piece_end
        if cur < r_end:
            raw_pieces.append((cur, r_end))
    elif keep_separator == "start":
        raw_pieces.append((r_start, match_starts[0]))
        for i, m in enumerate(match_starts):
            piece_end = match_starts[i + 1] if i + 1 < len(match_starts) else r_end
            raw_pieces.append((m, piece_end))
    else:  # "none"
        cur = r_start
        for m in match_starts:
            if cur < m:
                raw_pieces.append((cur, m))
            cur = m + sep_len
        if cur < r_end:
            raw_pieces.append((cur, r_end))

    # Merge any empty / whitespace-only pieces onto adjacent pieces in contiguous modes so core
    # partitioning preserves exact contiguity while avoiding empty separator-only chunks.
    if keep_separator in ("end", "start"):
        cleaned: list[tuple[int, int]] = []
        for s, e in raw_pieces:
            if s >= e:
                continue
            if not doc_text[s:e].strip():
                if cleaned:
                    cleaned[-1] = (cleaned[-1][0], e)
                else:
                    cleaned.append((s, e))
            elif cleaned and not doc_text[cleaned[-1][0] : cleaned[-1][1]].strip():
                cleaned[-1] = (cleaned[-1][0], e)
            else:
                cleaned.append((s, e))
        return cleaned

    return [(s, e) for s, e in raw_pieces if s < e and doc_text[s:e].strip()]


def _collect_recursive_pieces(
    doc_text: str,
    r_start: int,
    r_end: int,
    non_empty_seps: list[str],
    sep_idx: int,
    measurer: TextMeasurer,
    chunk_size: int,
    keep_separator: Literal["end", "start", "none"],
    out: list[tuple[int, int]],
) -> None:
    """Iteratively divide intervals exceeding *chunk_size* across *non_empty_seps*."""
    max_pieces = 1_000_000
    is_char = measurer.unit == "characters"
    stack: list[tuple[int, int, int]] = [(r_start, r_end, sep_idx)]
    while stack:
        cur_start, cur_end, cur_sep_idx = stack.pop()
        if cur_start >= cur_end:
            continue
        if len(out) >= max_pieces:
            raise ValueError(f"Document produced more than {max_pieces} recursive pieces")
        span_measure = (
            (cur_end - cur_start) if is_char else measurer.measure(doc_text[cur_start:cur_end])
        )
        if span_measure <= chunk_size:
            out.append((cur_start, cur_end))
            continue

        chosen_idx: int | None = None
        for idx in range(cur_sep_idx, len(non_empty_seps)):
            sep = non_empty_seps[idx]
            if doc_text.find(sep, cur_start, cur_end) != -1:
                chosen_idx = idx
                break

        if chosen_idx is None:
            out.append((cur_start, cur_end))
            continue

        sub_pieces = _split_range_with_sep(
            doc_text, cur_start, cur_end, non_empty_seps[chosen_idx], keep_separator
        )
        if len(sub_pieces) <= 1 and sub_pieces == [(cur_start, cur_end)]:
            if chosen_idx + 1 < len(non_empty_seps):
                stack.append((cur_start, cur_end, chosen_idx + 1))
            else:
                out.append((cur_start, cur_end))
            continue

        # Push in reverse so stack pop preserves exact left-to-right document order.
        leaf_sep_idx = len(non_empty_seps)
        for ps, pe in reversed(sub_pieces):
            p_size = (pe - ps) if is_char else measurer.measure(doc_text[ps:pe])
            if p_size <= chunk_size or chosen_idx + 1 >= leaf_sep_idx:
                stack.append((ps, pe, leaf_sep_idx))
            else:
                stack.append((ps, pe, chosen_idx + 1))


def _trim_overlap_leading_ws(doc_text: str, spans: list[tuple[int, int]]) -> list[tuple[int, int]]:
    """Strip pure whitespace from the front of overlap so blank separators alone aren't overlap."""
    res = list(spans)
    while res:
        s, e = res[0]
        sub = doc_text[s:e]
        stripped = sub.lstrip()
        if not stripped:
            res.pop(0)
            continue
        lead = len(sub) - len(stripped)
        if lead > 0:
            res[0] = (s + lead, e)
        break
    return res


def _slice_spans_from_offset(
    spans: list[tuple[int, int]], start_offset: int
) -> list[tuple[int, int]]:
    """Slice source span list cleanly starting at *start_offset*."""
    out: list[tuple[int, int]] = []
    for s, e in spans:
        if e <= start_offset:
            continue
        out.append((max(s, start_offset), e))
    return out


def _select_word_tail_offset(
    doc_text: str,
    prev_text: str,
    base_offset: int,
    measurer: TextMeasurer,
    max_units: int,
) -> int | None:
    """Pick earliest \\X-safe whitespace word start inside *prev_text* fitting *max_units*."""
    rx = _get_regex()
    # Narrow window in char mode since no word starting earlier than len - max_units can fit.
    search_start = max(0, len(prev_text) - max_units) if measurer.unit == "characters" else 0
    sub = prev_text[search_start:]
    word_starts = [search_start + m.start() for m in rx.finditer(r"\S+", sub)]
    if not word_starts:
        return None
    if not prev_text.isascii():
        valid_g = set(_grapheme_boundaries(prev_text))
        word_starts = [ws for ws in word_starts if ws in valid_g]
        if not word_starts:
            return None

    lo, hi = 0, len(word_starts) - 1
    best_rel: int | None = None
    while lo <= hi:
        mid = (lo + hi) // 2
        cand_rel = word_starts[mid]
        if measurer.measure(prev_text[cand_rel:]) <= max_units:
            best_rel = cand_rel
            hi = mid - 1
        else:
            lo = mid + 1
    if best_rel is None:
        return None
    return base_offset + best_rel


def _select_overlap_for_next(
    doc_text: str,
    prev_draft: _ChunkDraft,
    prev_emitted_spans: list[tuple[int, int]],
    next_core_start: int,
    measurer: TextMeasurer,
    chunk_overlap: int,
    chunk_size: int,
    overlap_mode: Literal["piece", "word_tail", "char_tail"],
    keep_separator: Literal["end", "start", "none"],
    prev_piece_history: list[tuple[int, int]],
) -> list[tuple[int, int]]:
    """Select trailing context spans from the previous chunk respecting `overlap_mode`."""
    if chunk_overlap <= 0 or prev_draft.oversized_atomic or not prev_emitted_spans:
        return []

    budget = min(chunk_overlap, max(0, chunk_size - 1))
    if budget <= 0:
        return []

    if keep_separator in ("end", "start"):
        prev_start = prev_emitted_spans[0][0]
        # Under contiguous modes, bridge to next_core_start so doc_text[start:end] stays exact.
        bridge_text = doc_text[prev_start:next_core_start]
        if not bridge_text.strip():
            return []

        # 1. Try whole-piece rollback from pieces owned inside prev chunk.
        if overlap_mode in ("piece", "word_tail") and prev_piece_history:
            chosen_start: int | None = None
            for ps, _pe in reversed(prev_piece_history):
                cand_start = max(ps, prev_start)
                if cand_start >= next_core_start:
                    continue
                cand = doc_text[cand_start:next_core_start]
                if not cand.strip():
                    continue
                if measurer.measure(cand.lstrip()) <= budget:
                    chosen_start = cand_start
                else:
                    break
            if chosen_start is not None:
                return _trim_overlap_leading_ws(doc_text, [(chosen_start, next_core_start)])

        if overlap_mode == "piece":
            return []

        # 2. For word_tail, try whitespace-delimited words trailing in bridge_text.
        if overlap_mode == "word_tail":
            word_cut = _select_word_tail_offset(
                doc_text, bridge_text, prev_start, measurer, budget
            )
            if word_cut is not None:
                return _trim_overlap_leading_ws(doc_text, [(word_cut, next_core_start)])

        # 3. Fallback (or explicit char_tail): active-unit tail aligned to \X boundaries.
        rel_cut = measurer.tail_cut_offset(bridge_text, budget)
        if rel_cut >= len(bridge_text):
            return []
        return _trim_overlap_leading_ws(doc_text, [(prev_start + rel_cut, next_core_start)])

    # keep_separator == "none": measure overlap directly over non-synthetic source spans.
    # For contiguous sub-tail, pick earliest offset in merged prev spans fitting budget.
    merged_prev = _merge_tuple_spans(prev_emitted_spans)
    # Try whole-piece rollback first
    if overlap_mode in ("piece", "word_tail") and prev_piece_history:
        kept_pieces: list[tuple[int, int]] = []
        for ps, pe in reversed(prev_piece_history):
            if pe <= merged_prev[0][0]:
                break
            cand_spans = _merge_tuple_spans([(ps, pe)] + kept_pieces)
            _, cand_text, _, _, _ = _materialize_chunk_segments(doc_text, cand_spans, "none")
            if measurer.measure(cand_text) <= budget:
                kept_pieces.insert(0, (ps, pe))
            else:
                break
        if kept_pieces:
            return _merge_tuple_spans(kept_pieces)

    if overlap_mode == "piece":
        return []

    last_s, last_e = merged_prev[-1]
    last_text = doc_text[last_s:last_e]
    if overlap_mode == "word_tail":
        word_cut = _select_word_tail_offset(doc_text, last_text, last_s, measurer, budget)
        if word_cut is not None:
            return _merge_tuple_spans(_slice_spans_from_offset([(last_s, last_e)], word_cut))

    rel_cut = measurer.tail_cut_offset(last_text, budget)
    if rel_cut >= len(last_text):
        return []
    return _merge_tuple_spans([(last_s + rel_cut, last_e)])


def _certify_chunk_fit(
    doc_text: str,
    overlap_spans: list[tuple[int, int]],
    core_spans: list[tuple[int, int]],
    measurer: TextMeasurer,
    chunk_size: int,
    keep_separator: Literal["end", "start", "none"],
) -> tuple[
    list[tuple[int, int]], list[TextSegment], str, int | None, int | None, list[list[int]] | None
]:
    """Authoritative certification: shrink overlap as needed so emitted text <= chunk_size."""
    ov = list(overlap_spans)
    while True:
        segs, txt, sc, ec, ss = _materialize_chunk_segments(
            doc_text, ov + core_spans, keep_separator
        )
        if not txt:
            return ov, segs, txt, sc, ec, ss
        measured = measurer.measure(txt)
        if measured <= chunk_size or not ov:
            return ov, segs, txt, sc, ec, ss

        # Shrink overlap from the left on \X grapheme boundary until combined text fits chunk_size.
        first_s, first_e = ov[0]
        first_txt = doc_text[first_s:first_e]
        bounds = _grapheme_boundaries(first_txt)
        if len(bounds) <= 2:
            ov.pop(0)
            continue
        # Step proportionally toward end cleanly on \X boundaries (avoids 1-grapheme loops).
        excess = measured - chunk_size
        if measurer.unit == "characters":
            drop_g = max(1, min(len(bounds) - 2, excess))
        else:
            avg_tokens_per_g = max(0.25, measured / max(1, len(txt)))
            est_chars = max(1, int(excess / avg_tokens_per_g))
            drop_g = max(1, min(len(bounds) - 2, est_chars // 2 or 1))
        new_s = first_s + bounds[drop_g]
        if new_s >= first_e:
            ov.pop(0)
        else:
            ov[0] = (new_s, first_e)
        ov = _trim_overlap_leading_ws(doc_text, ov)


def _split_doc_with_details(
    doc_text: str,
    *,
    separators: list[str],
    chunk_size: int,
    chunk_overlap: int,
    measurer: TextMeasurer,
    keep_separator: Literal["end", "start", "none"],
    overlap_mode: Literal["piece", "word_tail", "char_tail"],
    min_chunk_size: int,
) -> list[EmittedChunkDetail]:
    """Split a single document cleanly preserving 3-layer core/overlap/emitted invariants."""
    if not doc_text or not doc_text.strip():
        return []

    bounds = _trimmed_bounds(doc_text, 0, len(doc_text))
    if bounds is None:
        return []
    doc_s, doc_e = bounds

    norm_seps = _normalize_separators(separators) if separators else [""]
    non_empty_seps = [s for s in norm_seps if s != ""]

    pieces: list[tuple[int, int]] = []
    if non_empty_seps:
        _collect_recursive_pieces(
            doc_text,
            doc_s,
            doc_e,
            non_empty_seps,
            0,
            measurer,
            chunk_size,
            keep_separator,
            pieces,
        )
    else:
        pieces = [(doc_s, doc_e)]

    is_char = measurer.unit == "characters"
    piece_measures = (
        [pe - ps for ps, pe in pieces]
        if is_char
        else [measurer.measure(doc_text[ps:pe]) for ps, pe in pieces]
    )

    drafts: list[_ChunkDraft] = []
    # Parallel history of pieces inside each finalized draft for whole-piece overlap rollback.
    draft_pieces: list[list[tuple[int, int]]] = []
    draft_emitted_spans: list[list[tuple[int, int]]] = []

    cur_overlap: list[tuple[int, int]] = []
    cur_core: list[tuple[int, int]] = []
    cur_core_pieces: list[tuple[int, int]] = []
    cur_est_len = 0

    def _compute_next_overlap(next_core_start: int) -> list[tuple[int, int]]:
        if not drafts:
            return []
        return _select_overlap_for_next(
            doc_text,
            drafts[-1],
            draft_emitted_spans[-1],
            next_core_start,
            measurer,
            chunk_overlap,
            chunk_size,
            overlap_mode,
            keep_separator,
            draft_pieces[-1],
        )

    def _finalize_current(
        next_start_for_overlap: int | None, oversized_atomic: bool = False
    ) -> None:
        nonlocal cur_overlap, cur_core, cur_core_pieces, cur_est_len
        if not cur_core:
            return

        if not oversized_atomic:
            # Certify materialized text and shrink overlap if BPE boundaries exceed chunk_size.
            extra_pushed: list[tuple[int, int]] = []
            while cur_core:
                ov, _, cand_txt, _, _, _ = _certify_chunk_fit(
                    doc_text, cur_overlap, cur_core, measurer, chunk_size, keep_separator
                )
                if not cand_txt or measurer.measure(cand_txt) <= chunk_size:
                    cur_overlap = ov
                    break
                if len(cur_core) > 1:
                    extra_pushed.insert(0, cur_core.pop())
                    cur_core_pieces.pop()
                else:
                    # Single core piece > chunk_size shouldn't reach here unless atomic
                    break
            # Any popped pieces belong cleanly to caller handling; handled when idx updates!
            if extra_pushed:
                raise AssertionError("Unexpected pop in _finalize_current; caller backs up idx")

        segs, txt, sc, ec, ss = _materialize_chunk_segments(
            doc_text, cur_overlap + cur_core, keep_separator
        )
        if txt:
            draft = _ChunkDraft(
                overlap_spans=list(cur_overlap),
                core_spans=_merge_tuple_spans(cur_core),
                oversized_atomic=oversized_atomic,
            )
            drafts.append(draft)
            draft_pieces.append(list(cur_core_pieces))
            emitted = (
                [[sc, ec]] if ss is None and sc is not None and ec is not None else (ss or [])
            )
            draft_emitted_spans.append([(int(a), int(b)) for a, b in emitted])

        cur_core = []
        cur_core_pieces = []
        cur_est_len = 0
        if next_start_for_overlap is not None:
            cur_overlap = _compute_next_overlap(next_start_for_overlap)
        else:
            cur_overlap = []

    idx = 0
    n_pieces = len(pieces)
    while idx < n_pieces:
        ps, pe = pieces[idx]
        p_len = piece_measures[idx]

        # If incoming single piece exceeds chunk_size with no remaining seps, slice on \X.
        if p_len > chunk_size:
            if cur_core:
                _finalize_current(ps)
            pos = ps
            while pos < pe:
                first_bounds, _ = _local_grapheme_step_end(doc_text, pos, 32, max_end=pe)
                first_cluster_end = first_bounds[1] if len(first_bounds) > 1 else pe
                ov_spans = cur_overlap
                while ov_spans:
                    ov_tail_test, _, txt_ov, _, _, _ = _certify_chunk_fit(
                        doc_text,
                        ov_spans,
                        [(pos, first_cluster_end)],
                        measurer,
                        chunk_size,
                        keep_separator,
                    )
                    if measurer.measure(txt_ov) <= chunk_size:
                        ov_spans = ov_tail_test
                        break
                    ov_spans = []

                cur_overlap = ov_spans
                ov_budget_used = 0
                if cur_overlap:
                    ov_txt = _materialize_text(doc_text, cur_overlap, keep_separator)
                    gap_approx = (
                        measurer.measure(doc_text[cur_overlap[-1][1] : pos])
                        if keep_separator in ("end", "start") and cur_overlap[-1][1] <= pos
                        else (1 if keep_separator == "none" else 0)
                    )
                    ov_budget_used = measurer.measure(ov_txt) + gap_approx
                rem_budget = max(1, chunk_size - ov_budget_used)
                next_end, is_atomic = measurer.slice_prefix_end(
                    doc_text, pos, rem_budget, max_end=pe
                )
                if next_end > pos:
                    cand_txt = _materialize_text(
                        doc_text, cur_overlap + [(pos, next_end)], keep_separator
                    )
                    if measurer.measure(cand_txt) > chunk_size and not is_atomic:
                        sub_bounds = [
                            pos + b for b in _grapheme_boundaries(doc_text[pos:next_end])
                        ]
                        lo_s, hi_s = 1, len(sub_bounds) - 2
                        shrunk = pos
                        while lo_s <= hi_s:
                            mid_s = (lo_s + hi_s) // 2
                            trial_e = sub_bounds[mid_s]
                            t_txt = _materialize_text(
                                doc_text, cur_overlap + [(pos, trial_e)], keep_separator
                            )
                            if measurer.measure(t_txt) <= chunk_size:
                                shrunk = trial_e
                                lo_s = mid_s + 1
                            else:
                                hi_s = mid_s - 1
                        if shrunk > pos:
                            next_end = shrunk
                        else:
                            cur_overlap = []
                            next_end, is_atomic = measurer.slice_prefix_end(
                                doc_text, pos, chunk_size, max_end=pe
                            )

                if is_atomic and cur_overlap:
                    cur_overlap = []
                    next_end, is_atomic = measurer.slice_prefix_end(
                        doc_text, pos, chunk_size, max_end=pe
                    )

                cur_core = [(pos, next_end)]
                cur_core_pieces = [(pos, next_end)]
                next_pos = (
                    next_end
                    if next_end < pe
                    else (pieces[idx + 1][0] if idx + 1 < n_pieces else None)
                )
                _finalize_current(next_pos, oversized_atomic=is_atomic)
                pos = next_end

            idx += 1
            if idx == n_pieces:
                break
            continue

        # Standard piece (p_len <= chunk_size)
        trial_core = cur_core + [(ps, pe)]
        if is_char and keep_separator in ("end", "start"):
            first_s = cur_overlap[0][0] if cur_overlap else trial_core[0][0]
            if pe - first_s <= chunk_size:
                exact_fits = True
            else:
                tb = _trimmed_bounds(doc_text, first_s, pe)
                exact_fits = True if tb is None else (tb[1] - tb[0]) <= chunk_size
        elif cur_est_len + p_len + 2 <= chunk_size and cur_overlap == []:
            exact_fits = True
        else:
            cand_txt = _materialize_text(doc_text, cur_overlap + trial_core, keep_separator)
            exact_fits = not cand_txt or measurer.measure(cand_txt) <= chunk_size

        if exact_fits:
            cur_core.append((ps, pe))
            cur_core_pieces.append((ps, pe))
            cur_est_len += p_len + (1 if keep_separator == "none" else 0)
            idx += 1
            if idx < n_pieces:
                continue
        else:
            # Flush accumulated buffer, backing up idx if optimistic BPE estimate overshot.
            if cur_core:
                while len(cur_core) > 1:
                    cur_txt = _materialize_text(doc_text, cur_overlap + cur_core, keep_separator)
                    if not cur_txt or measurer.measure(cur_txt) <= chunk_size:
                        break
                    cur_core.pop()
                    cur_core_pieces.pop()
                    idx -= 1
                cur_overlap, _, _, _, _, _ = _certify_chunk_fit(
                    doc_text, cur_overlap, cur_core, measurer, chunk_size, keep_separator
                )
                _finalize_current(pieces[idx][0])
                continue
            else:
                cur_overlap, _, _, _, _, _ = _certify_chunk_fit(
                    doc_text, cur_overlap, [(ps, pe)], measurer, chunk_size, keep_separator
                )
                cur_core.append((ps, pe))
                cur_core_pieces.append((ps, pe))
                cur_est_len = p_len
                idx += 1
                if idx < n_pieces:
                    continue

        # End-of-stream certification before finalizing the last accumulated buffer!
        if idx == n_pieces and cur_core:
            popped_any = False
            while len(cur_core) > 1:
                cur_txt = _materialize_text(doc_text, cur_overlap + cur_core, keep_separator)
                if not cur_txt or measurer.measure(cur_txt) <= chunk_size:
                    break
                cur_core.pop()
                cur_core_pieces.pop()
                idx -= 1
                popped_any = True
            cur_overlap, _, _, _, _, _ = _certify_chunk_fit(
                doc_text, cur_overlap, cur_core, measurer, chunk_size, keep_separator
            )
            if popped_any:
                _finalize_current(pieces[idx][0])
                continue
            _finalize_current(None)
            break

    # Core-based tiny-tail merging (Issue 1.5 / 2.3): measure strictly non-overlapping CORE!
    if min_chunk_size > 0 and len(drafts) >= 2 and not drafts[-1].oversized_atomic:
        last_draft = drafts[-1]
        prev_draft = drafts[-2]
        if not prev_draft.oversized_atomic:
            core_txt = _materialize_text(doc_text, last_draft.core_spans, keep_separator)
            if core_txt and measurer.measure(core_txt) < min_chunk_size:
                merged_cores = _merge_tuple_spans(prev_draft.core_spans + last_draft.core_spans)
                merged_txt = _materialize_text(
                    doc_text, prev_draft.overlap_spans + merged_cores, keep_separator
                )
                if merged_txt and measurer.measure(merged_txt) <= chunk_size:
                    prev_draft.core_spans = merged_cores
                    drafts.pop()

    details: list[EmittedChunkDetail] = []
    for d in drafts:
        segs, txt, sc, ec, ss = _materialize_chunk_segments(
            doc_text, d.overlap_spans + d.core_spans, keep_separator
        )
        if not txt or sc is None or ec is None:
            continue
        details.append(
            EmittedChunkDetail(
                text=txt,
                start_char=sc,
                end_char=ec,
                source_spans=ss,
                segments=segs,
                overlap_spans=d.overlap_spans,
                core_spans=_merge_tuple_spans(d.core_spans),
                oversized_atomic=d.oversized_atomic,
            )
        )
    return details


def _recursive_split(
    text: str,
    separators: list[str],
    chunk_size: int,
    chunk_overlap: int,
) -> list[str]:
    """Pure-Python recursive text splitter adhering strictly to chunk_size and chunk_overlap."""
    details = _split_doc_with_details(
        text,
        separators=separators,
        chunk_size=chunk_size,
        chunk_overlap=chunk_overlap,
        measurer=CharMeasurer(),
        keep_separator="end",
        overlap_mode="word_tail",
        min_chunk_size=0,
    )
    return [d.text for d in details]


def _emit_chunk_dicts(
    docs: list[Any],
    *,
    separators: list[str],
    chunk_size: int,
    chunk_overlap: int,
    chunker_hash: str,
    include_total_chunks: bool,
    keep_separator: Literal["end", "start", "none"] = "end",
    overlap_mode: Literal["piece", "word_tail", "char_tail"] = "word_tail",
    length_unit: Literal["characters", "tokens"] = "characters",
    tiktoken_encoding: str = "cl100k_base",
    min_chunk_size: int = 25,
    chunker_config: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    """Split documents into canonical schema chunk dicts cleanly without model bloat."""
    all_chunks: list[dict[str, Any]] = []
    sha256 = hashlib.sha256
    text_modality = Modality.TEXT
    measurer = _build_measurer(length_unit, tiktoken_encoding)
    tokenizer_impl = _get_tokenizer_impl_tag() if length_unit == "tokens" else None

    for doc in docs:
        doc_dict = doc if isinstance(doc, dict) else doc.model_dump()
        text = doc_dict.get("text", "")
        doc_id = doc_dict.get("id", "doc")
        source = doc_dict.get("source", "")
        metadata = doc_dict.get("metadata") or {}
        page = metadata.get("page")
        asset_id = metadata.get("asset_id", doc_id)

        details = _split_doc_with_details(
            text,
            separators=separators,
            chunk_size=chunk_size,
            chunk_overlap=chunk_overlap,
            measurer=measurer,
            keep_separator=keep_separator,
            overlap_mode=overlap_mode,
            min_chunk_size=min_chunk_size,
        )
        n_splits = len(details)
        id_prefix = f"{asset_id}:{doc_id}:{chunker_hash}:"

        for i, det in enumerate(details):
            chunk_id = sha256(f"{id_prefix}{i}:{det.text}".encode("utf-8")).hexdigest()[:20]
            loc = ChunkLocation(
                page=page,
                start_char=det.start_char,
                end_char=det.end_char,
                source_spans=det.source_spans,
            ).model_dump()

            chunk_meta = {
                **metadata,
                "source": source,
                "doc_id": doc_id,
                "chunk_id": chunk_id,
                "chunk_index": i,
                "chunker_hash": chunker_hash,
                "start_char": det.start_char,
                "end_char": det.end_char,
            }
            if det.source_spans is not None:
                chunk_meta["source_spans"] = det.source_spans
            if det.oversized_atomic:
                chunk_meta["oversized_atomic"] = True
            if tokenizer_impl is not None:
                chunk_meta["tokenizer_impl"] = tokenizer_impl
                chunk_meta["tiktoken_encoding"] = tiktoken_encoding
            if include_total_chunks:
                chunk_meta["total_chunks_in_doc"] = n_splits
            if chunker_config is not None:
                chunk_meta["chunker_config"] = dict(chunker_config)

            all_chunks.append(
                {
                    "asset_id": asset_id,
                    "modality": text_modality,
                    "location": loc,
                    "text": det.text,
                    "metadata": chunk_meta,
                }
            )

    return all_chunks


# ---------------------------------------------------------------------------
# Recursive & Token Chunker Nodes
# ---------------------------------------------------------------------------

RECURSIVE_CHUNKER_MANIFEST = NodeManifest(
    id="recursive_chunker",
    category=NodeCategory.CHUNKER,
    inputs=[PortDef(name="documents", type=PortType.DOCUMENTS)],
    outputs=[PortDef(name="chunks", type=PortType.CHUNKS)],
    config_schema=RecursiveChunkerConfig.model_json_schema(),
    capabilities=[
        "hierarchical",
        "markdown_aware",
        "deterministic_hash",
        "grapheme_safe",
        "source_offsets",
    ],
)


def _should_offload_chunking(docs: list[Any], *, token_mode: bool = False) -> bool:
    doc_limit = 25 if token_mode else 250
    char_limit = 15_000 if token_mode else 500_000
    if len(docs) > doc_limit:
        return True
    total = 0
    for d in docs:
        t = d.get("text", "") if isinstance(d, dict) else getattr(d, "text", "")
        total += len(t or "")
        if total > char_limit:
            return True
    return False


async def run_recursive_chunker(
    inputs: dict[str, Any],
    config: dict[str, Any],
    ctx: RunContext,
) -> dict[str, Any]:
    errors = validate_chunker_config_errors("recursive_chunker", config, node_id=ctx.node_id)
    if errors:
        raise ValueError(errors[0])

    cfg = RecursiveChunkerConfig(**config)
    docs = inputs.get("documents", [])
    chunker_config = build_chunker_config_payload(
        method="recursive",
        chunk_size=cfg.chunk_size,
        chunk_overlap=cfg.chunk_overlap,
        separators=cfg.separators,
        keep_separator=cfg.keep_separator,
        overlap_mode=cfg.overlap_mode,
        length_unit=cfg.length_unit,
        tiktoken_encoding=cfg.tiktoken_encoding,
        min_chunk_size=cfg.min_chunk_size,
    )
    chunker_hash = compute_chunker_hash(
        method="recursive",
        chunk_size=cfg.chunk_size,
        chunk_overlap=cfg.chunk_overlap,
        separators=cfg.separators,
        keep_separator=cfg.keep_separator,
        overlap_mode=cfg.overlap_mode,
        length_unit=cfg.length_unit,
        tiktoken_encoding=cfg.tiktoken_encoding,
        min_chunk_size=cfg.min_chunk_size,
    )
    is_token = cfg.length_unit == "tokens"
    kwargs: dict[str, Any] = {
        "separators": cfg.separators,
        "chunk_size": cfg.chunk_size,
        "chunk_overlap": cfg.chunk_overlap,
        "chunker_hash": chunker_hash,
        "include_total_chunks": True,
        "keep_separator": cfg.keep_separator,
        "overlap_mode": cfg.overlap_mode,
        "length_unit": cfg.length_unit,
        "tiktoken_encoding": cfg.tiktoken_encoding,
        "min_chunk_size": cfg.min_chunk_size,
        "chunker_config": chunker_config,
    }
    if _should_offload_chunking(docs, token_mode=is_token):
        chunks = await asyncio.to_thread(_emit_chunk_dicts, docs, **kwargs)
    else:
        chunks = _emit_chunk_dicts(docs, **kwargs)
    return {"chunks": chunks}


TOKEN_CHUNKER_MANIFEST = NodeManifest(
    id="token_chunker",
    category=NodeCategory.CHUNKER,
    inputs=[PortDef(name="documents", type=PortType.DOCUMENTS)],
    outputs=[PortDef(name="chunks", type=PortType.CHUNKS)],
    config_schema=TokenChunkerConfig.model_json_schema(),
    capabilities=["token_budget", "deterministic_hash", "grapheme_safe", "source_offsets"],
)


async def run_token_chunker(
    inputs: dict[str, Any],
    config: dict[str, Any],
    ctx: RunContext,
) -> dict[str, Any]:
    errors = validate_chunker_config_errors("token_chunker", config, node_id=ctx.node_id)
    if errors:
        raise ValueError(errors[0])

    cfg = TokenChunkerConfig(**config)
    docs = inputs.get("documents", [])
    chunker_config = build_chunker_config_payload(
        method="token",
        chunk_size=cfg.chunk_size,
        chunk_overlap=cfg.chunk_overlap,
        separators=None,
        keep_separator="end",
        overlap_mode=cfg.overlap_mode,
        length_unit="tokens",
        tiktoken_encoding=cfg.tiktoken_encoding,
        min_chunk_size=cfg.min_chunk_size,
    )
    chunker_hash = compute_chunker_hash(
        method="token",
        chunk_size=cfg.chunk_size,
        chunk_overlap=cfg.chunk_overlap,
        separators=None,
        keep_separator="end",
        overlap_mode=cfg.overlap_mode,
        length_unit="tokens",
        tiktoken_encoding=cfg.tiktoken_encoding,
        min_chunk_size=cfg.min_chunk_size,
    )
    kwargs: dict[str, Any] = {
        "separators": list(DEFAULT_SEPARATORS),
        "chunk_size": cfg.chunk_size,
        "chunk_overlap": cfg.chunk_overlap,
        "chunker_hash": chunker_hash,
        "include_total_chunks": False,
        "keep_separator": "end",
        "overlap_mode": cfg.overlap_mode,
        "length_unit": "tokens",
        "tiktoken_encoding": cfg.tiktoken_encoding,
        "min_chunk_size": cfg.min_chunk_size,
        "chunker_config": chunker_config,
    }
    if _should_offload_chunking(docs, token_mode=True):
        chunks = await asyncio.to_thread(_emit_chunk_dicts, docs, **kwargs)
    else:
        chunks = _emit_chunk_dicts(docs, **kwargs)
    return {"chunks": chunks}
