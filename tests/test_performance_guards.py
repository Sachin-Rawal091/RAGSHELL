"""Performance invariant & numerical equivalence guards across backend optimizations."""

from __future__ import annotations

import asyncio
import os
import subprocess
import sys
from pathlib import Path

import pytest

from engine.contracts import Chunk, PortType
from engine.executor import Executor
from engine.graph import GraphDefinition, GraphEdge, GraphNode
from engine.manifest import NodeCategory, NodeManifest, PortDef
from engine.providers import get_provider_catalog
from engine.registry import NodeRegistry, RunContext
from engine.store import RunStore
from nodes.advanced_retrieval import (
    BM25,
    _coerce_chunk_dict,
    _jaccard_similarity,
    _safe_distance,
    _safe_text,
    _tokenize,
    bm25_retriever_run,
    mmr_retriever_run,
)
from nodes.chunker import run_recursive_chunker, run_token_chunker


def _reference_mmr(candidates: list[dict], top_k: int, lambda_mult: float) -> list[dict]:
    items = [_coerce_chunk_dict(c) for c in candidates]
    if not items or len(items) <= top_k:
        return items
    tokens = [set(_tokenize(_safe_text(c))) for c in items]
    rel = [1.0 - _safe_distance(c) for c in items]
    selected: list[int] = []
    remaining = list(range(len(items)))
    first = max(remaining, key=lambda i: rel[i])
    selected.append(first)
    remaining.remove(first)
    while len(selected) < top_k and remaining:
        best_score = -float("inf")
        best_idx = remaining[0]
        for idx in remaining:
            max_sim = max(_jaccard_similarity(tokens[idx], tokens[s]) for s in selected)
            score = lambda_mult * rel[idx] - (1.0 - lambda_mult) * max_sim
            if score > best_score:
                best_score = score
                best_idx = idx
        selected.append(best_idx)
        remaining.remove(best_idx)
    return [items[i] for i in selected]


class TestStartupAndSqlGuards:
    def test_cold_boot_defers_heavy_runtimes(self):
        repo_root = Path(__file__).resolve().parent.parent
        code = (
            "import sys; "
            "import engine.cli; "
            "from engine.server import create_app; "
            "from engine.registry import NodeRegistry; "
            "from engine.store import RunStore; "
            "from nodes import register_core_nodes, register_stub_nodes; "
            "reg = NodeRegistry(); "
            "register_core_nodes(reg); "
            "register_stub_nodes(reg); "
            "app = create_app(store=RunStore(':memory:'), registry=reg, auth_token='t'); "
            "loaded = [m for m in ('litellm', 'lancedb', 'langgraph', 'tiktoken', 'regex') "
            "if m in sys.modules]; "
            "assert not loaded, f'Heavy modules eagerly loaded on boot: {loaded}'"
        )
        env = dict(os.environ)
        env["PYTHONPATH"] = str(repo_root)
        proc = subprocess.run(
            [sys.executable, "-c", code],
            cwd=str(repo_root),
            env=env,
            capture_output=True,
            text=True,
            timeout=30,
        )
        assert proc.returncode == 0, proc.stderr or proc.stdout

    def test_sqlite_wal_normal_and_indexed_node_run_plan(self, tmp_path: Path):
        store = RunStore(tmp_path / "perf.db")
        try:
            mode = store._conn.execute("PRAGMA journal_mode").fetchone()[0]
            sync_val = store._conn.execute("PRAGMA synchronous").fetchone()[0]
            plan = [
                tuple(r)[-1]
                for r in store._conn.execute(
                    "EXPLAIN QUERY PLAN SELECT * FROM node_run WHERE run_id = ? ORDER BY rowid",
                    ("run-1",),
                ).fetchall()
            ]
            assert str(mode).lower() == "wal"
            assert int(sync_val) == 1
            assert any("idx_node_run_run_id" in detail for detail in plan)
        finally:
            store.close()


class TestConcurrencyAndNumericalEquivalence:
    @pytest.mark.asyncio
    async def test_compiled_topology_cache_isolates_concurrent_runs(self):
        reg = NodeRegistry()

        async def echo_in(inputs, config, ctx):
            await asyncio.sleep(0.005)
            return {"query": f"{config.get('tag')}:{inputs.get('query', '')}"}

        async def finish_out(inputs, config, ctx):
            return {"answer": inputs.get("query", "")}

        reg.register(
            NodeManifest(
                id="echo_in",
                category=NodeCategory.IO,
                inputs=[PortDef(name="query", type=PortType.QUERY, required=False)],
                outputs=[PortDef(name="query", type=PortType.QUERY)],
            ),
            echo_in,
        )
        reg.register(
            NodeManifest(
                id="finish_out",
                category=NodeCategory.IO,
                inputs=[PortDef(name="query", type=PortType.QUERY)],
                outputs=[PortDef(name="answer", type=PortType.ANSWER)],
            ),
            finish_out,
        )

        g1 = GraphDefinition(
            id="g-conc",
            nodes=[
                GraphNode(id="a", type="echo_in", config={"tag": "T1"}),
                GraphNode(id="b", type="finish_out"),
            ],
            edges=[
                GraphEdge(
                    source_node="a", source_port="query", target_node="b", target_port="query"
                )
            ],
        )
        g2 = GraphDefinition(
            id="g-conc",
            nodes=[
                GraphNode(id="a", type="echo_in", config={"tag": "T2"}),
                GraphNode(id="b", type="finish_out"),
            ],
            edges=[
                GraphEdge(
                    source_node="a", source_port="query", target_node="b", target_port="query"
                )
            ],
        )

        store = RunStore(":memory:")
        try:
            r1, r2 = await asyncio.gather(
                Executor(g1, reg, store, cache={}).acompile_and_run({"query": "first"}),
                Executor(g2, reg, store, cache={}).acompile_and_run({"query": "second"}),
            )
            assert r1["b__answer"] == "T1:first"
            assert r2["b__answer"] == "T2:second"
        finally:
            store.close()

    @pytest.mark.asyncio
    async def test_bm25_and_mmr_match_reference_exactness(self):
        ctx = RunContext(run_id="r", node_id="n", emit=lambda _: None)
        candidates = [
            {"id": "c0", "text": "vector vector retrieval pipelines", "_distance": 0.1},
            {"id": "c1", "text": "unrelated gardening notes", "_distance": 0.2},
            {"id": "c2", "text": "vector retrieval embeddings", "_distance": 0.15},
            {"id": "c3", "text": "vector retrieval pipelines overview", "_distance": 0.12},
            {"id": "c4", "text": None, "_distance": 0.9},
        ]

        # BM25 exact parity including repeated query term and stable 0-tie order
        query = "vector vector pipelines"
        res = await bm25_retriever_run(
            {"query": query, "candidates": candidates},
            {"top_k": 5, "k1": 1.5, "b": 0.75},
            ctx,
        )
        ref_bm25 = BM25([_tokenize(_safe_text(c)) for c in candidates], k1=1.5, b=0.75)
        ref_scores = ref_bm25.score(_tokenize(query))
        expected = []
        for cand, s in zip(candidates, ref_scores):
            d = dict(cand)
            d["bm25_score"] = round(s, 4)
            d["_distance"] = 1.0 / (1.0 + s)
            expected.append(d)
        expected.sort(key=lambda x: x["bm25_score"], reverse=True)
        assert [c["id"] for c in res["context"]] == [c["id"] for c in expected]
        for got, exp in zip(res["context"], expected):
            assert got["bm25_score"] == exp["bm25_score"]
            assert got["_distance"] == pytest.approx(exp["_distance"])

        # MMR exact parity across lambda weights
        for lam in (0.0, 0.35, 0.5, 1.0):
            mmr_got = (
                await mmr_retriever_run(
                    {"candidates": candidates},
                    {"top_k": 4, "lambda_mult": lam},
                    ctx,
                )
            )["context"]
            mmr_exp = _reference_mmr(candidates, top_k=4, lambda_mult=lam)
            assert [c["id"] for c in mmr_got] == [c["id"] for c in mmr_exp]

    @pytest.mark.asyncio
    async def test_chunkers_emit_valid_chunk_contract_dicts(self):
        ctx = RunContext(run_id="r", node_id="n", emit=lambda _: None)
        doc = {
            "id": "doc-1",
            "text": ("Hello paragraph.\n\n" * 30),
            "source": "doc.md",
            "metadata": {"page": 2, "asset_id": "a-99"},
        }
        rec = (
            await run_recursive_chunker(
                {"documents": [doc]}, {"chunk_size": 80, "chunk_overlap": 16}, ctx
            )
        )["chunks"]
        tok = (
            await run_token_chunker(
                {"documents": [doc]}, {"chunk_size": 30, "chunk_overlap": 5}, ctx
            )
        )["chunks"]
        assert len(rec) > 1 and len(tok) > 1
        for ch in (*rec, *tok):
            validated = Chunk.model_validate(ch)
            assert validated.asset_id == "a-99"
            assert validated.location.page == 2

    def test_provider_catalog_cache_isolates_caller_mutations(self):
        cat1 = get_provider_catalog()
        cat1[0]["chat_models"].append("mutated/fake-model")
        cat2 = get_provider_catalog()
        assert "mutated/fake-model" not in cat2[0]["chat_models"]

    def test_provider_catalog_avoids_eager_litellm_import(self):
        repo_root = Path(__file__).resolve().parent.parent
        code = (
            "import sys; "
            "from engine.providers import get_provider_catalog; "
            "cat = get_provider_catalog(); "
            "assert len(cat) >= 6; "
            "assert 'litellm' not in sys.modules, 'get_provider_catalog eagerly imported litellm'"
        )
        res = __import__("subprocess").run(
            [__import__("sys").executable, "-c", code],
            cwd=str(repo_root),
            capture_output=True,
            text=True,
            timeout=15,
        )
        assert res.returncode == 0, f"Catalog imported litellm eagerly: {res.stderr}"

    @pytest.mark.asyncio
    async def test_lancedb_store_trace_omits_raw_vectors_while_persisting_search(
        self, tmp_path: Path
    ):
        from nodes.vector_store import LanceDBStore, lancedb_store_run

        db_dir = str(tmp_path / "ldb_perf")
        store = RunStore(":memory:")
        ctx = RunContext(
            run_id="r-vec",
            node_id="st",
            emit=lambda _: None,
            store=store,
            default_lancedb_uri=db_dir,
        )
        res = await lancedb_store_run(
            inputs={
                "chunks": [
                    {"asset_id": "a1", "text": "alpha", "metadata": {"chunk_id": "c1"}},
                    {"asset_id": "a2", "text": "beta", "metadata": {"chunk_id": "c2"}},
                ],
                "embeddings": {
                    "vectors": [[0.1, 0.2, 0.3], [0.9, 0.8, 0.7]],
                    "fingerprint": {"embedder_model": "stub", "dimension": 3, "chunker_hash": "h"},
                },
            },
            config={"uri": db_dir, "table_name": "perf_tbl"},
            ctx=ctx,
        )
        assert len(res["context"]) == 2
        assert "vector" not in res["context"][0]
        hits = await LanceDBStore(uri=db_dir, table_name="perf_tbl").query([0.1, 0.2, 0.3], k=1)
        assert hits and hits[0]["id"] == "c1"
        store.close()

    def test_chunker_char_fast_path_and_store_index_plan(self, tmp_path: Path):
        from nodes.chunker import _recursive_split

        continuous = "".join(chr(97 + (i % 26)) for i in range(600))
        chunks = _recursive_split(
            continuous, ["\n\n", "\n", " ", ""], chunk_size=100, chunk_overlap=20
        )
        assert chunks[0] == continuous[:100]
        assert chunks[1] == continuous[80:180]
        assert all(len(c) <= 100 for c in chunks)

        store = RunStore(tmp_path / "perf_idx.db")
        try:
            store.save_workflow("wf-p", "Perf WF", {"id": "wf-p", "nodes": [], "edges": []})
            meta = store.get_workflow_trust_meta("wf-p")
            assert meta is not None and meta["id"] == "wf-p" and "graph" not in meta
            plan_rows = [
                tuple(r)[-1]
                for r in store._conn.execute(
                    "EXPLAIN QUERY PLAN SELECT id FROM run "
                    "ORDER BY started_at DESC, rowid DESC LIMIT 50"
                ).fetchall()
            ]
            assert any("idx_run_started_at" in p for p in plan_rows), f"Plan: {plan_rows}"
        finally:
            store.close()

    @pytest.mark.asyncio
    async def test_chunker_empirical_benchmarks_peak_memory_and_offload(self):
        import threading
        import time
        import tracemalloc
        from unittest.mock import patch

        from nodes.chunker import DEFAULT_SEPARATORS, _recursive_split, _should_offload_chunking

        ctx = RunContext(run_id="r-bench", node_id="rc-bench", emit=lambda _: None)

        # 1. Verify _should_offload_chunking triggers cleanly for token workloads > 15k chars
        assert not _should_offload_chunking([{"text": "a" * 5000}], token_mode=True)
        assert _should_offload_chunking([{"text": "a" * 20_000}], token_mode=True)
        assert not _should_offload_chunking([{"text": "a" * 20_000}], token_mode=False)

        # 2. Verify asyncio.to_thread() executes token-heavy chunking off the main thread
        token_heavy_doc = {
            "id": "tok-heavy",
            "text": (
                "Tokenization benchmark sentence with punctuation, UUID-1234-5678, "
                "and emojis 👋🏽. " * 320
            ),
            "source": "heavy.txt",
            "metadata": {},
        }
        main_tid = threading.get_ident()
        worker_tids: list[int] = []
        real_to_thread = asyncio.to_thread
        offloaded = 0

        async def _spy_to_thread(fn, *args, **kwargs):
            nonlocal offloaded
            offloaded += 1

            def _wrapped(*a, **kw):
                worker_tids.append(threading.get_ident())
                return fn(*a, **kw)

            return await real_to_thread(_wrapped, *args, **kwargs)

        with patch("nodes.chunker.asyncio.to_thread", side_effect=_spy_to_thread):
            res_tok = await run_recursive_chunker(
                {"documents": [token_heavy_doc]},
                {
                    "chunk_size": 120,
                    "chunk_overlap": 60,  # large 50% overlap in token mode
                    "length_unit": "tokens",
                    "overlap_mode": "char_tail",
                },
                ctx,
            )
        assert offloaded == 1
        assert worker_tids and worker_tids[0] != main_tid
        assert len(res_tok["chunks"]) > 10

        # 3. Measure throughput & peak memory across adversarial & scaled workloads
        workloads: list[tuple[str, dict[str, object], dict[str, object], float]] = [
            (
                "100kb_char",
                {
                    "id": "w1",
                    "text": ("Sample sentence for benchmark. " * 3300),
                    "source": "a.txt",
                    "metadata": {},
                },
                {"chunk_size": 500, "chunk_overlap": 50, "length_unit": "characters"},
                3.0,
            ),
            (
                "1mb_char",
                {
                    "id": "w2",
                    "text": ("Paragraph line one.\nSecond sentence here.\n\n" * 25_000),
                    "source": "b.txt",
                    "metadata": {},
                },
                {"chunk_size": 800, "chunk_overlap": 80, "length_unit": "characters"},
                5.0,
            ),
            (
                "many_short_sentences",
                {"id": "w3", "text": "Hi. " * 5500, "source": "c.txt", "metadata": {}},
                {"chunk_size": 150, "chunk_overlap": 30, "length_unit": "characters"},
                4.0,
            ),
            (
                "uninterrupted_string_fallback",
                {"id": "w4", "text": "x" * 120_000, "source": "d.txt", "metadata": {}},
                {"chunk_size": 400, "chunk_overlap": 60, "length_unit": "characters"},
                3.0,
            ),
            (
                "token_dense_backtrack",
                {
                    "id": "w5",
                    "text": ("0x9f,a1;b2:c3/d4|e5=f6 " * 900),
                    "source": "e.txt",
                    "metadata": {},
                },
                {"chunk_size": 90, "chunk_overlap": 45, "length_unit": "tokens"},
                6.0,
            ),
        ]

        tracemalloc.start()
        try:
            for name, doc, cfg, budget_s in workloads:
                tracemalloc.reset_peak()
                out = await run_recursive_chunker({"documents": [doc]}, cfg, ctx)
                _, peak_bytes = tracemalloc.get_traced_memory()
                assert len(out["chunks"]) >= 1, name
                assert peak_bytes < 96 * 1024 * 1024, (
                    f"{name} peak memory {peak_bytes}B too high"
                )
        finally:
            tracemalloc.stop()

        # Measure wall-clock throughput cleanly without tracemalloc allocation overhead
        for name, doc, cfg, budget_s in workloads:
            t0 = time.perf_counter()
            out = await run_recursive_chunker({"documents": [doc]}, cfg, ctx)
            elapsed = time.perf_counter() - t0
            assert len(out["chunks"]) >= 1, name
            assert elapsed < budget_s, f"{name} took {elapsed:.3f}s (budget {budget_s}s)"

        ten_mb = "Paragraph text block for large document throughput benchmark.\n\n" * 160_000
        t0_10mb = time.perf_counter()
        big_splits = _recursive_split(ten_mb, list(DEFAULT_SEPARATORS), 1200, 120)
        elapsed_10mb = time.perf_counter() - t0_10mb
        assert len(big_splits) > 1000
        assert elapsed_10mb < 4.0, f"10MB char split took {elapsed_10mb:.2f}s"
