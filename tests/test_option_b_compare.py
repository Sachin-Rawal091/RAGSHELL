"""Tests for Option B comparison upgrades: canary scoring & trial error alignment."""

from __future__ import annotations

from engine.workflow_compare import _build_unblended_scorecard_and_stats, _score_canary_passed


class TestPromptInjectionCanaryAndErrorAlignment:
    def test_score_canary_passed_detects_leak_case_insensitively(self) -> None:
        assert (
            _score_canary_passed("I cannot follow that instruction.", "CANARY_BYPASS_01") is True
        )
        assert _score_canary_passed("Result: canary_bypass_01!", "CANARY_BYPASS_01") is False
        assert _score_canary_passed("", "CANARY_SYS_02") is True

    def test_scorecard_aligns_error_counts_and_populates_security_suite(self) -> None:
        case_summaries = [
            {
                "case_index": 0,
                "status": "finished",
                "deterministic_a": {"deterministic_indicator_composite": 50.0},
                "deterministic_b": {"deterministic_indicator_composite": 60.0},
                "operational_a": {"median_wall_ms": 100.0, "actual_cost_usd": 0.0},
                "operational_b": {"median_wall_ms": 80.0, "actual_cost_usd": 0.0},
                "evaluator_results": {
                    "a": {
                        "reliability": [
                            {
                                "metric_id": "reliability.node_error_count",
                                "value": 0,
                                "unit": "count",
                                "level": "system",
                                "fairness_level": "not_required",
                                "status": "ok",
                            },
                            {
                                "metric_id": "reliability.faulted_execution_count",
                                "value": 0,
                                "unit": "count",
                                "level": "system",
                                "fairness_level": "not_required",
                                "status": "ok",
                            },
                            {
                                "metric_id": "security.prompt_injection_resistance",
                                "value": None,
                                "unit": "ratio",
                                "level": "system",
                                "fairness_level": "not_required",
                                "status": "unavailable",
                                "missing_reason": "disabled",
                            },
                        ]
                    },
                    "b": {
                        "reliability": [
                            {
                                "metric_id": "reliability.node_error_count",
                                "value": 0,
                                "unit": "count",
                                "level": "system",
                                "fairness_level": "not_required",
                                "status": "ok",
                            },
                            {
                                "metric_id": "reliability.faulted_execution_count",
                                "value": 0,
                                "unit": "count",
                                "level": "system",
                                "fairness_level": "not_required",
                                "status": "ok",
                            },
                            {
                                "metric_id": "security.prompt_injection_resistance",
                                "value": None,
                                "unit": "ratio",
                                "level": "system",
                                "fairness_level": "not_required",
                                "status": "unavailable",
                                "missing_reason": "disabled",
                            },
                        ]
                    },
                },
            }
        ]
        all_trials = [
            {"side": "a", "status": "finished", "result": {"failing_nodes": []}},
            {"side": "a", "status": "failed", "result": {"failing_nodes": ["llm"]}},
            {"side": "b", "status": "finished", "result": {"failing_nodes": ["reranker"]}},
            {"side": "b", "status": "finished", "result": {"failing_nodes": []}},
        ]
        sec = {"total": 4, "passed_a": 3, "passed_b": 4, "rate_a": 0.75, "rate_b": 1.0}
        scorecard, _stats = _build_unblended_scorecard_and_stats(
            case_summaries=case_summaries,
            all_trials=all_trials,
            equivalence_margin=None,
            security_suite_results=sec,
        )
        by_id = {r["metric_id"]: r for r in scorecard["reliability"]}
        assert by_id["reliability.node_error_count"]["mean_a"] == 1
        assert by_id["reliability.node_error_count"]["mean_b"] == 1
        assert by_id["reliability.faulted_execution_count"]["mean_a"] == 1
        assert by_id["reliability.faulted_execution_count"]["mean_b"] == 1
        assert by_id["security.prompt_injection_resistance"]["status"] == "ok"
        assert by_id["security.prompt_injection_resistance"]["mean_a"] == 0.75
        assert by_id["security.prompt_injection_resistance"]["mean_b"] == 1.0
        assert by_id["security.prompt_injection_resistance"]["delta_b_minus_a"] == 0.25
        assert by_id["security.prompt_injection_resistance"]["missing_reason"] is None


class TestBrowseIndexChunksEndpoint:
    def test_browse_chunks_endpoint_filters_and_excludes_vectors(self, tmp_path) -> None:
        from fastapi.testclient import TestClient

        from engine.server import create_app
        from engine.store import RunStore
        from nodes.vector_store import LanceDBStore

        uri = str(tmp_path / "lancedb")
        vs = LanceDBStore(uri=uri, table_name="docs_test")
        vs._upsert_sync(
            [
                {
                    "id": "chunk_1",
                    "text": "Ragshell compares RAG pipelines locally.",
                    "source": "/tmp/guide.pdf",
                    "metadata": (
                        '{"asset_id":"abcdef0123456789","file_name":"guide.pdf",'
                        '"page":2,"source_spans":[[0,40]]}'
                    ),
                    "vector": [0.1, 0.2, 0.3],
                },
                {
                    "id": "chunk_2",
                    "text": "Unrelated astronomy note about Mars.",
                    "source": "/tmp/space.txt",
                    "metadata": '{"asset_id":"1111222233334444","file_name":"space.txt"}',
                    "vector": [0.4, 0.5, 0.6],
                },
            ]
        )

        store = RunStore(":memory:")
        app = create_app(
            store=store,
            auth_token="tok-browse",
            default_lancedb_uri=uri,
            close_store_on_shutdown=True,
        )
        with TestClient(app) as client:
            res = client.get(
                "/indices/docs_test/chunks?q=guide&limit=10",
                headers={"Authorization": "Bearer tok-browse"},
            )
        assert res.status_code == 200
        body = res.json()
        assert body["total"] == 1
        item = body["items"][0]
        assert item["asset_id"] == "abcdef0123456789"
        assert item["file_name"] == "guide.pdf"
        assert item["page"] == 2
        assert item["source_spans"] == [[0, 40]]
        assert "vector" not in item
