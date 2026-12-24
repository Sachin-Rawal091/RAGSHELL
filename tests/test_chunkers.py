"""Tests for RecursiveChunker (recursive-v2), TokenChunker (token-v2), offsets,
Unicode extended-grapheme safety, 3-stage validation, and 4-case EmbeddingInputValidator.
"""

from __future__ import annotations

import pytest
import tiktoken

from engine.contracts import Chunk, ChunkLocation, Modality
from engine.events import RunEventType
from engine.graph import GraphDefinition, GraphEdge, GraphNode
from engine.registry import NodeRegistry, RunContext
from engine.validation import GraphValidationError, validate_graph
from nodes import register_core_nodes
from nodes.chunker import (
    DEFAULT_SEPARATORS,
    CharMeasurer,
    TiktokenMeasurer,
    _compute_chunker_hash,
    _grapheme_boundaries,
    _split_doc_with_details,
    compute_chunker_hash,
    parse_chunker_config_lenient,
    run_recursive_chunker,
    run_token_chunker,
)
from nodes.embedder import litellm_embedder_run, validate_embedding_inputs


def _assert_source_spans_valid(doc_text: str, spans: list[list[int]] | None) -> None:
    assert spans is not None and len(spans) > 0
    prev_end = -1
    for s, e in spans:
        assert 0 <= s < e <= len(doc_text)
        assert prev_end < s, f"Overlapping or unmerged adjacent spans: prev={prev_end}, s={s}"
        prev_end = e


class TestChunkersV2:
    @pytest.mark.asyncio
    async def test_recursive_chunker_strict_bound_and_offsets(self):
        ctx = RunContext(run_id="run-1", node_id="rc-1", emit=lambda ev: None)
        text = (
            "Paragraph one introduces local-first RAG.\n\n"
            "Paragraph two details LanceDB vector retrieval.\n\n"
            "Paragraph three discusses LiteLLM streaming generation."
        )
        sample_doc = {
            "id": "doc-123",
            "text": text,
            "source": "overview.md",
            "metadata": {"asset_id": "asset-abc", "file_name": "overview.md", "page": 1},
        }
        config = {
            "chunk_size": 70,
            "chunk_overlap": 15,
            "separators": ["\n\n", "\n", ". ", " ", ""],
            "keep_separator": "end",
        }

        res = await run_recursive_chunker({"documents": [sample_doc]}, config, ctx)
        chunks = res["chunks"]

        assert len(chunks) >= 3
        for c in chunks:
            validated = Chunk.model_validate(c)
            assert len(c["text"]) <= 70
            assert c["metadata"]["asset_id"] == "asset-abc"
            assert len(c["metadata"]["chunker_hash"]) == 16
            sc = validated.location.start_char
            ec = validated.location.end_char
            assert sc is not None and ec is not None
            assert text[sc:ec] == c["text"]
            assert validated.location.source_spans is None

    @pytest.mark.asyncio
    async def test_keep_separator_policies_and_synthetic_spaces(self):
        ctx = RunContext(run_id="run-sep", node_id="rc-sep", emit=lambda ev: None)
        text = "First long sentence here. Second long sentence here. Third long sentence here."
        doc = {"id": "d1", "text": text, "source": "s.txt", "metadata": {}}

        res_end = await run_recursive_chunker(
            {"documents": [doc]},
            {
                "chunk_size": 55,
                "chunk_overlap": 0,
                "separators": [". ", " ", ""],
                "keep_separator": "end",
                "min_chunk_size": 0,
            },
            ctx,
        )
        assert (
            res_end["chunks"][0]["text"] == "First long sentence here. Second long sentence here."
        )
        for c in res_end["chunks"]:
            assert text[c["location"]["start_char"] : c["location"]["end_char"]] == c["text"]

        res_start = await run_recursive_chunker(
            {"documents": [doc]},
            {
                "chunk_size": 55,
                "chunk_overlap": 0,
                "separators": [". ", " ", ""],
                "keep_separator": "start",
                "min_chunk_size": 0,
            },
            ctx,
        )
        for c in res_start["chunks"]:
            assert text[c["location"]["start_char"] : c["location"]["end_char"]] == c["text"]

        # Under keep_separator="none", stripped ". " restores clean glue whitespace without
        # corrupting source_spans provenance (synthetic glue has no source interval).
        details_none = _split_doc_with_details(
            text,
            separators=[". ", " ", ""],
            chunk_size=55,
            chunk_overlap=0,
            measurer=CharMeasurer(),
            keep_separator="none",
            overlap_mode="word_tail",
            min_chunk_size=0,
        )
        assert details_none[0].text == "First long sentence here Second long sentence here"
        _assert_source_spans_valid(text, details_none[0].source_spans)
        assert any(seg.synthetic for seg in details_none[0].segments)
        non_synth = "".join(seg.text for seg in details_none[0].segments if not seg.synthetic)
        from_spans = "".join(text[s:e] for s, e in details_none[0].source_spans or [])
        assert from_spans == non_synth
        assert "." not in from_spans

    @pytest.mark.asyncio
    async def test_unicode_grapheme_and_token_safety(self):
        ctx = RunContext(run_id="run-u", node_id="rc-u", emit=lambda ev: None)
        samples = [
            "Hello 👋🏽 world 👨‍👩‍👧‍👦 flags 🇮🇳🇺🇸 variation ❤️",
            "भारत। क्षत्रिय और ज्ञानी। यह नया वाक्य है।",
            "今日は天気です。明日も晴れます。",
            "Combining e\u0301 and n\u0303 repeatedly " * 6,
            "Line1\r\nLine2\r\n\r\nLiteral <|endoftext|> marker inside text.",
            "Superlongunbrokenwordwithoutspaces" * 4,
            "A\u0301" * 10,
            "",
            "   \n\t\r\n  ",
        ]
        for idx, text in enumerate(samples):
            doc = {"id": f"u-{idx}", "text": text, "source": "u.txt", "metadata": {}}
            for unit, sz, ov in (("characters", 50, 8), ("tokens", 50, 8)):
                res = await run_recursive_chunker(
                    {"documents": [doc]},
                    {
                        "chunk_size": sz,
                        "chunk_overlap": ov,
                        "length_unit": unit,
                        "keep_separator": "end",
                        "overlap_mode": "char_tail",
                        "min_chunk_size": 0,
                    },
                    ctx,
                )
                chunks = res["chunks"]
                if not text.strip():
                    assert chunks == []
                    continue
                assert len(chunks) >= 1
                g_bounds = set(_grapheme_boundaries(text))
                measurer = (
                    CharMeasurer() if unit == "characters" else TiktokenMeasurer("cl100k_base")
                )
                for c in chunks:
                    txt = c["text"]
                    assert "\ufffd" not in txt
                    assert c["location"]["start_char"] in g_bounds
                    assert c["location"]["end_char"] in g_bounds
                    if not c["metadata"].get("oversized_atomic"):
                        assert measurer.measure(txt) <= sz

    @pytest.mark.asyncio
    async def test_atomic_single_grapheme_exception_flagged(self):
        # Single huge combining mark sequence treated as 1 indivisible \X cluster
        giant_cluster = "a" + ("\u0301" * 80)
        details = _split_doc_with_details(
            giant_cluster,
            separators=[""],
            chunk_size=10,
            chunk_overlap=2,
            measurer=CharMeasurer(),
            keep_separator="end",
            overlap_mode="char_tail",
            min_chunk_size=0,
        )
        assert len(details) == 1
        assert details[0].oversized_atomic is True
        assert details[0].text == giant_cluster

    @pytest.mark.asyncio
    async def test_core_based_tiny_tail_merge_no_overlap_duplication(self):
        # Chunks before merge:
        #   chunk 0 core="Alpha first part." (17)
        #   chunk 1 overlap="part." + " Beta second part." (23 <= 29)
        #   chunk 2 overlap="part." (5) + " End." (total emitted 10 >= min=6, BUT core=4 < min)
        # Combined prev overlap("part.") + prev core("Beta second part.") + tail core("End.") <= 29
        doc_text = "Alpha first part. Beta second part. End."
        details = _split_doc_with_details(
            doc_text,
            separators=[". ", " ", ""],
            chunk_size=29,
            chunk_overlap=7,
            measurer=CharMeasurer(),
            keep_separator="end",
            overlap_mode="word_tail",
            min_chunk_size=6,
        )
        assert len(details) == 2
        assert details[0].text == "Alpha first part."
        assert details[1].text == "part. Beta second part. End."
        assert details[1].text.count("Beta second part.") == 1
        assert doc_text[details[1].start_char : details[1].end_char] == details[1].text
        assert len(details[1].text) <= 29

    def test_overlap_modes_and_japanese_comma_default(self):
        assert "、" not in DEFAULT_SEPARATORS
        long_para = " ".join(f"word{i}" for i in range(40))

        pieces_mode = _split_doc_with_details(
            long_para,
            separators=["\n\n", "\n", ". ", ""],
            chunk_size=60,
            chunk_overlap=18,
            measurer=CharMeasurer(),
            keep_separator="end",
            overlap_mode="piece",
            min_chunk_size=0,
        )
        # With no matched paragraph/sentence seps, piece mode produces 0 overlap across chunks
        assert pieces_mode[1].overlap_spans == []

        word_mode = _split_doc_with_details(
            long_para,
            separators=["\n\n", "\n", ". ", ""],
            chunk_size=60,
            chunk_overlap=18,
            measurer=CharMeasurer(),
            keep_separator="end",
            overlap_mode="word_tail",
            min_chunk_size=0,
        )
        assert len(word_mode[1].overlap_spans) > 0
        assert all(len(d.text) <= 60 for d in word_mode)

        char_mode = _split_doc_with_details(
            long_para,
            separators=["\n\n", "\n", ". ", ""],
            chunk_size=60,
            chunk_overlap=18,
            measurer=CharMeasurer(),
            keep_separator="end",
            overlap_mode="char_tail",
            min_chunk_size=0,
        )
        assert len(char_mode[1].overlap_spans) > 0
        assert all(len(d.text) <= 60 for d in char_mode)

    @pytest.mark.asyncio
    async def test_canonical_fingerprint_matrix_and_determinism(self):
        base = dict(
            method="recursive",
            chunk_size=500,
            chunk_overlap=50,
            separators=["\n\n", "\n", ". ", " ", ""],
            keep_separator="end",
            overlap_mode="word_tail",
            length_unit="characters",
            tiktoken_encoding="cl100k_base",
            min_chunk_size=25,
        )
        h_base = compute_chunker_hash(**base)
        assert len(h_base) == 16
        assert h_base == compute_chunker_hash(**base)

        # In character mode, changing unused tiktoken_encoding must NOT alter chunker_hash
        h_char_enc = compute_chunker_hash(**{**base, "tiktoken_encoding": "o200k_base"})
        assert h_char_enc == h_base

        # In token mode, changing tiktoken_encoding MUST alter chunker_hash
        h_tok_1 = compute_chunker_hash(**{**base, "length_unit": "tokens"})
        h_tok_2 = compute_chunker_hash(
            **{**base, "length_unit": "tokens", "tiktoken_encoding": "o200k_base"}
        )
        assert h_tok_1 != h_tok_2

        # Changing separators, keep_separator, overlap_mode, length_unit, or min_chunk_size
        for mut in (
            {"separators": ["\n", " ", ""]},
            {"keep_separator": "none"},
            {"overlap_mode": "char_tail"},
            {"length_unit": "tokens"},
            {"min_chunk_size": 0},
        ):
            assert compute_chunker_hash(**{**base, **mut}) != h_base

    @pytest.mark.asyncio
    async def test_token_chunker_v2_migration_and_golden_bpe(self):
        ctx = RunContext(run_id="run-1", node_id="tc-1", emit=lambda ev: None)
        text = "Word " * 200
        doc = {"id": "d1", "text": text, "source": "words.txt", "metadata": {}}
        config = {"chunk_size": 50, "chunk_overlap": 10}

        res = await run_token_chunker({"documents": [doc]}, config, ctx)
        chunks = res["chunks"]

        enc = tiktoken.get_encoding("cl100k_base")
        assert len(chunks) >= 3
        v1_hash = _compute_chunker_hash("token", 50, 10)
        for c in chunks:
            assert c["metadata"]["source"] == "words.txt"
            assert c["metadata"]["chunker_hash"] != v1_hash
            assert c["metadata"]["tokenizer_impl"].startswith("tiktoken:")
            assert len(enc.encode_ordinary(c["text"])) <= 50

        # Golden BPE token IDs & counts for cl100k_base & o200k_base stability
        golden = "Hello 👋🏽! RAG architecture: cl100k_base vs o200k_base."
        assert tiktoken.get_encoding("cl100k_base").encode_ordinary(golden) == [
            9906,
            62904,
            233,
            9468,
            237,
            121,
            0,
            432,
            1929,
            18112,
            25,
            1206,
            1041,
            74,
            7806,
            6296,
            297,
            1049,
            74,
            7806,
            13,
        ]
        assert tiktoken.get_encoding("o200k_base").encode_ordinary(golden) == [
            13225,
            61138,
            233,
            52622,
            121,
            0,
            460,
            2971,
            24022,
            25,
            567,
            1353,
            74,
            17096,
            10217,
            293,
            1179,
            74,
            17096,
            13,
        ]

    @pytest.mark.asyncio
    async def test_three_stage_legacy_validation_and_small_chunk_default(self):
        # Small legacy token config (chunk_size=20, no min_chunk_size) hydrates min_chunk_size=19
        hydrated_small, warn_small = parse_chunker_config_lenient(
            "token_chunker", {"chunk_size": 20, "chunk_overlap": 5}
        )
        assert hydrated_small["min_chunk_size"] == 19
        assert warn_small == []

        ctx = RunContext(run_id="run-sm", node_id="tc-sm", emit=lambda ev: None)
        res_sm = await run_token_chunker(
            {
                "documents": [
                    {
                        "id": "d1",
                        "text": "hello world test sample " * 5,
                        "source": "a.txt",
                        "metadata": {},
                    }
                ]
            },
            {"chunk_size": 20, "chunk_overlap": 5},
            ctx,
        )
        assert len(res_sm["chunks"]) >= 1

        # Stage 1 deserializes invalid legacy overlap cleanly, Stage 3 validate_graph rejects
        hydrated_bad, warn_bad = parse_chunker_config_lenient(
            "recursive_chunker", {"chunk_size": 60, "chunk_overlap": 60}
        )
        assert hydrated_bad["chunk_overlap"] == 60
        assert len(warn_bad) == 1

        reg = NodeRegistry()
        register_core_nodes(reg)
        graph = GraphDefinition(
            id="bad-chk-graph",
            nodes=[
                GraphNode(id="loader", type="file_loader", config={"file_path": "x.txt"}),
                GraphNode(
                    id="chk",
                    type="recursive_chunker",
                    config={"chunk_size": 60, "chunk_overlap": 60},
                ),
            ],
            edges=[
                GraphEdge(
                    source_node="loader",
                    source_port="documents",
                    target_node="chk",
                    target_port="documents",
                )
            ],
        )
        with pytest.raises(GraphValidationError, match="chunk_overlap \\(60\\)"):
            validate_graph(graph, reg)

    def test_audio_video_chunk_location_serialization_unaffected(self):
        audio = Chunk(
            asset_id="audio-1",
            modality=Modality.AUDIO,
            location=ChunkLocation(start_ms=100, end_ms=500),
            text="clip",
        ).model_dump()
        assert audio["location"]["start_ms"] == 100
        assert audio["location"]["start_char"] is None
        assert audio["location"]["source_spans"] is None

        with pytest.raises(ValueError):
            ChunkLocation(start_char=5, end_char=2)
        with pytest.raises(ValueError):
            ChunkLocation(start_char=0, end_char=10, source_spans=[[0, 5], [5, 8]])

    @pytest.mark.asyncio
    async def test_four_case_embedding_input_validator(self):
        # Case (a): exact OpenAI tokenizer available (max_input_tokens=8191) -> strict ValueError
        enc = tiktoken.get_encoding("cl100k_base")
        oversized_openai = "word " * 8250
        assert len(enc.encode_ordinary(oversized_openai)) > 8191
        with pytest.raises(ValueError, match="8191 max_input_tokens"):
            validate_embedding_inputs("text-embedding-3-small", [oversized_openai])

        # Case (b): verified OpenAI prefix model (openrouter/openai/text-embedding-3-small)
        with pytest.raises(ValueError, match="8191 max_input_tokens"):
            validate_embedding_inputs(
                "openrouter/openai/text-embedding-3-small", [oversized_openai]
            )

        # Case (c): limit known, no exact tokenizer (Gemini 2048) -> risk warning only
        risky_gemini = "word " * 2000  # > 2048 * 3 chars
        warnings = validate_embedding_inputs("gemini/gemini-embedding-001", [risky_gemini])
        assert len(warnings) == 1
        assert "exact validation is deferred to the provider" in warnings[0]

        # Dense CJK below naive ASCII *3 threshold does NOT error locally
        dense_cjk = "漢" * 1500
        assert validate_embedding_inputs("gemini/gemini-embedding-001", [dense_cjk]) == []

        # Case (d): unknown limit (ollama/nomic-embed-text) defers unless user supplies override
        assert validate_embedding_inputs("ollama/nomic-embed-text", [oversized_openai]) == []

        events = []
        ctx = RunContext(run_id="r-emb", node_id="emb-1", emit=events.append)
        assert validate_embedding_inputs(
            "ollama/nomic-embed-text", [oversized_openai], max_input_tokens_override=100
        )
        # Case (d) + user override on unknown-tokenizer model warns cleanly (no fake cl100k_base)
        ov_warn = validate_embedding_inputs(
            "ollama/nomic-embed-text",
            ["x " * 200],
            max_input_tokens_override=100,
        )
        assert len(ov_warn) == 1 and "deferred to the provider" in ov_warn[0]
        assert not any(e.type == RunEventType.ERROR for e in events)
        # Empty chunks run cleanly without crashing
        out = await litellm_embedder_run({"chunks": []}, {"model": "ollama/nomic-embed-text"}, ctx)
        assert out["embeddings"]["vectors"] == []
