"""Tests for prebuilt workflow templates (Phase 3)."""

import pytest

from engine.registry import NodeRegistry
from engine.server import create_app
from engine.store import RunStore
from engine.templates import ALL_TEMPLATES
from engine.validation import validate_graph
from nodes import register_core_nodes


class TestWorkflowTemplates:
    @pytest.fixture
    def registry(self) -> NodeRegistry:
        reg = NodeRegistry()
        register_core_nodes(reg)
        return reg

    def test_all_templates_pass_graph_validation(self, registry: NodeRegistry):
        assert len(ALL_TEMPLATES) >= 4
        for template_id, template_data in ALL_TEMPLATES.items():
            graph = template_data["graph"]
            # validate_graph raises GraphValidationError if invalid; returns None if valid
            validate_graph(graph, registry)

    @pytest.mark.asyncio
    async def test_server_templates_endpoints(self, tmp_path):
        import httpx

        store = RunStore(tmp_path / "test.db")
        registry = NodeRegistry()
        register_core_nodes(registry)
        app = create_app(store=store, registry=registry, auth_token="test-token")

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1") as client:
            headers = {"Authorization": "Bearer test-token"}

            # 1. List templates
            list_resp = await client.get("/templates", headers=headers)
            assert list_resp.status_code == 200
            templates_list = list_resp.json()
            assert len(templates_list) >= 4
            ids = [t["id"] for t in templates_list]
            assert "naive_rag" in ids
            assert "hybrid_rerank" in ids
            assert "hyde_rag" in ids
            assert "ingestion" in ids
            assert "ingestion_token" in ids

            # 2. Get specific template
            single_resp = await client.get("/templates/hybrid_rerank", headers=headers)
            assert single_resp.status_code == 200
            data = single_resp.json()
            assert data["id"] == "hybrid_rerank"
            assert "graph" in data
            assert len(data["graph"]["nodes"]) >= 7

            # 3. Verify token ingestion template uses a distinct KB from recursive ingestion
            ing_resp = await client.get("/templates/ingestion_token", headers=headers)
            assert ing_resp.status_code == 200
            ing_data = ing_resp.json()
            assert ing_data["category"] == "ingestion"
            store_node = next(
                n for n in ing_data["graph"]["nodes"] if n["type"] == "lancedb_store"
            )
            assert store_node["config"]["table_name"] == "knowledge_tok_256"
