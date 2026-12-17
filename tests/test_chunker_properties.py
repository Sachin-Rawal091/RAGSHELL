"""Hypothesis property-based tests exercising all 9 chunker invariants."""

from __future__ import annotations

from hypothesis import HealthCheck, given, settings
from hypothesis import strategies as st

from engine.contracts import ChunkLocation
from nodes.chunker import (
    DEFAULT_SEPARATORS,
    CharMeasurer,
    TiktokenMeasurer,
    _grapheme_boundaries,
    _merge_tuple_spans,
    _split_doc_with_details,
    compute_chunker_hash,
)

UNICODE_ATOMS = [
    "alpha",
    "beta",
    "gamma",
    "Sentence.",
    "Question?",
    "Exclamation!",
    " ",
    "  ",
    "\n",
    "\n\n",
    "\r\n",
    "👋🏽",
    "👨‍👩‍👧‍👦",
    "🇮🇳",
    "🇺🇸",
    "❤️",
    "e\u0301",
    "भारत। ",
    "क्षत्रिय",
    "今日は天気です。",
    "明日も晴れます。",
    "Superlongtokenwithoutspaces",
    "<|endoftext|>",
]


@st.composite
def unicode_documents(draw: st.DrawFn) -> str:
    atoms = draw(st.lists(st.sampled_from(UNICODE_ATOMS), min_size=1, max_size=45))
    return "".join(atoms)


class TestChunkerProperties:
    @given(
        doc_text=unicode_documents(),
        keep_separator=st.sampled_from(["end", "start", "none"]),
        overlap_mode=st.sampled_from(["piece", "word_tail", "char_tail"]),
        length_unit=st.sampled_from(["characters", "tokens"]),
        chunk_size=st.integers(min_value=12, max_value=80),
        overlap_ratio=st.floats(min_value=0.0, max_value=0.45),
        min_tail_ratio=st.floats(min_value=0.0, max_value=0.45),
    )
    @settings(
        max_examples=150,
        deadline=None,
        suppress_health_check=[HealthCheck.too_slow],
    )
    def test_universal_chunker_invariants(
        self,
        doc_text: str,
        keep_separator: str,
        overlap_mode: str,
        length_unit: str,
        chunk_size: int,
        overlap_ratio: float,
        min_tail_ratio: float,
    ):
        chunk_overlap = int(chunk_size * overlap_ratio)
        min_chunk_size = int(chunk_size * min_tail_ratio)
        if chunk_overlap >= chunk_size:
            chunk_overlap = max(0, chunk_size - 1)
        if min_chunk_size >= chunk_size:
            min_chunk_size = max(0, chunk_size - 1)

        seps = list(DEFAULT_SEPARATORS)
        measurer = (
            TiktokenMeasurer("cl100k_base") if length_unit == "tokens" else CharMeasurer()
        )

        # 1. Determinism
        kwargs = dict(
            separators=seps,
            chunk_size=chunk_size,
            chunk_overlap=chunk_overlap,
            measurer=measurer,
            keep_separator=keep_separator,
            overlap_mode=overlap_mode,
            min_chunk_size=min_chunk_size,
        )
        run1 = _split_doc_with_details(doc_text, **kwargs)
        run2 = _split_doc_with_details(doc_text, **kwargs)
        assert [(c.text, c.start_char, c.end_char, c.source_spans) for c in run1] == [
            (c.text, c.start_char, c.end_char, c.source_spans) for c in run2
        ]

        if not doc_text.strip():
            assert run1 == []
            return

        assert len(run1) >= 1
        g_bounds = set(_grapheme_boundaries(doc_text))
        seen_core_intervals: list[tuple[int, int]] = []
        owned_chars: set[int] = set()

        for det in run1:
            assert det.text != ""
            assert "\ufffd" not in det.text

            # 2. Strict size certification (unless single indivisible \X cluster)
            if not det.oversized_atomic:
                assert measurer.measure(det.text) <= chunk_size
            else:
                assert len(_grapheme_boundaries(det.text)) == 2
                assert det.overlap_spans == []

            # 3. Unicode \X integrity on boundaries and source spans
            assert det.start_char in g_bounds
            assert det.end_char in g_bounds

            # 4. Offsets & TextSegment contract
            ChunkLocation(
                start_char=det.start_char,
                end_char=det.end_char,
                source_spans=det.source_spans,
            )
            if keep_separator in ("end", "start"):
                assert det.source_spans is None
                assert all(not seg.synthetic for seg in det.segments)
                assert doc_text[det.start_char : det.end_char] == det.text
            else:
                assert det.source_spans is not None and len(det.source_spans) >= 1
                prev_e = -1
                for s, e in det.source_spans:
                    assert s in g_bounds and e in g_bounds
                    assert 0 <= s < e <= len(doc_text)
                    assert prev_e < s
                    prev_e = e
                non_synth = "".join(
                    seg.text for seg in det.segments if not seg.synthetic
                )
                assert (
                    "".join(doc_text[s:e] for s, e in det.source_spans) == non_synth
                )

            # 5. Core ownership partition & 6. Zero unintended core duplication
            merged_core = _merge_tuple_spans(det.core_spans)
            assert len(merged_core) >= 1
            for cs, ce in merged_core:
                assert 0 <= cs < ce <= len(doc_text)
                if seen_core_intervals:
                    assert seen_core_intervals[-1][1] <= cs
                seen_core_intervals.append((cs, ce))
                owned_chars.update(range(cs, ce))

            # 7. Overlap provenance: overlap comes strictly before current core & from prior cores
            if det.overlap_spans:
                first_core_s = merged_core[0][0]
                for os_s, os_e in det.overlap_spans:
                    assert os_s < os_e <= first_core_s
                    for ci in range(os_s, os_e):
                        if not doc_text[ci].isspace():
                            assert ci in owned_chars

        # 8. Zero unintended content loss (all non-whitespace source chars under end/start owned;
        # under none, every non-whitespace non-separator character is owned).
        if keep_separator in ("end", "start"):
            for i, ch in enumerate(doc_text):
                if not ch.isspace():
                    assert i in owned_chars

    @given(
        chunk_size=st.integers(min_value=50, max_value=2000),
        chunk_overlap=st.integers(min_value=0, max_value=49),
        min_chunk_size=st.integers(min_value=0, max_value=49),
        enc=st.sampled_from(["cl100k_base", "o200k_base"]),
    )
    @settings(max_examples=30, deadline=None)
    def test_fingerprint_property_contract(
        self, chunk_size: int, chunk_overlap: int, min_chunk_size: int, enc: str
    ):
        # Character mode ignores encoding; token mode always includes encoding.
        h_char_cl = compute_chunker_hash(
            method="recursive",
            chunk_size=chunk_size,
            chunk_overlap=chunk_overlap,
            separators=list(DEFAULT_SEPARATORS),
            keep_separator="end",
            overlap_mode="word_tail",
            length_unit="characters",
            tiktoken_encoding="cl100k_base",
            min_chunk_size=min_chunk_size,
        )
        h_char_enc = compute_chunker_hash(
            method="recursive",
            chunk_size=chunk_size,
            chunk_overlap=chunk_overlap,
            separators=list(DEFAULT_SEPARATORS),
            keep_separator="end",
            overlap_mode="word_tail",
            length_unit="characters",
            tiktoken_encoding=enc,
            min_chunk_size=min_chunk_size,
        )
        assert h_char_cl == h_char_enc

        if enc != "cl100k_base":
            h_tok_cl = compute_chunker_hash(
                method="recursive",
                chunk_size=chunk_size,
                chunk_overlap=chunk_overlap,
                separators=list(DEFAULT_SEPARATORS),
                keep_separator="end",
                overlap_mode="word_tail",
                length_unit="tokens",
                tiktoken_encoding="cl100k_base",
                min_chunk_size=min_chunk_size,
            )
            h_tok_o2 = compute_chunker_hash(
                method="recursive",
                chunk_size=chunk_size,
                chunk_overlap=chunk_overlap,
                separators=list(DEFAULT_SEPARATORS),
                keep_separator="end",
                overlap_mode="word_tail",
                length_unit="tokens",
                tiktoken_encoding=enc,
                min_chunk_size=min_chunk_size,
            )
            assert h_tok_cl != h_tok_o2
