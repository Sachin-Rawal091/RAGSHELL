"""Tests for .env loading, hybrid local+cloud provider profiles, and secret isolation."""

from __future__ import annotations

import os
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx
import pytest
from fastapi.testclient import TestClient

from engine.env_loader import load_project_env, parse_env_file
from engine.executor import Executor
from engine.graph import GraphDefinition, GraphEdge, GraphNode
from engine.providers import (
    list_effective_profiles,
    resolve_provider_connection,
)
from engine.registry import NodeRegistry, RunContext
from engine.server import create_app
from engine.store import RunStore
from nodes import register_core_nodes
from nodes.embedder import litellm_embedder_run
from nodes.llm import litellm_llm_run


class TestEnvLoader:
    def test_parse_and_reload_dotenv_respects_shell_override(self, tmp_path: Path, monkeypatch):
        env_file = tmp_path / ".env"
        env_file.write_text(
            "# comment line\n"
            'GEMINI_API_KEY="gem-from-dotenv"\n'
            "export GROQ_API_KEY='groq-from-dotenv' # inline comment\n"
            "OPENAI_API_KEY=openai-from-dotenv\n",
            encoding="utf-8",
        )

        parsed = parse_env_file(env_file)
        assert parsed == {
            "GEMINI_API_KEY": "gem-from-dotenv",
            "GROQ_API_KEY": "groq-from-dotenv",
            "OPENAI_API_KEY": "openai-from-dotenv",
        }

        monkeypatch.delenv("GEMINI_API_KEY", raising=False)
        monkeypatch.delenv("GROQ_API_KEY", raising=False)
        monkeypatch.setenv("OPENAI_API_KEY", "shell-wins")

        loaded = load_project_env(env_file)
        assert loaded == env_file
        assert os.environ["GEMINI_API_KEY"] == "gem-from-dotenv"
        assert os.environ["GROQ_API_KEY"] == "groq-from-dotenv"
        assert os.environ["OPENAI_API_KEY"] == "shell-wins"

        # Modify .env and verify override_dotenv_keys refreshes dotenv-loaded keys only
        env_file.write_text(
            'GEMINI_API_KEY="gem-reloaded"\nOPENAI_API_KEY="dotenv-still-loses"\n',
            encoding="utf-8",
        )
        load_project_env(env_file, override_dotenv_keys=True)
        assert os.environ["GEMINI_API_KEY"] == "gem-reloaded"
        assert os.environ["OPENAI_API_KEY"] == "shell-wins"


class TestProviderResolutionAndGuards:
    def test_keychain_overrides_dotenv_and_auto_infers_provider(self, monkeypatch):
        store = RunStore(":memory:")
        monkeypatch.setenv("GEMINI_API_KEY", "env-gem-key")
        monkeypatch.setenv("GROQ_API_KEY", "env-groq-key")

        # Keychain runtime secret takes precedence over .env for gemini_cloud
        res_gem = resolve_provider_connection(
            provider_profile="auto",
            model="gemini/gemini-2.5-flash",
            store=store,
            runtime_secrets={"provider_key:gemini_cloud": "keychain-gem-secret"},
        )
        assert res_gem["provider"] == "gemini"
        assert res_gem["model"] == "gemini/gemini-2.5-flash"
        assert res_gem["api_key"] == "keychain-gem-secret"

        # Explicit profile prefixes unprefixed model cleanly and reads .env key
        res_groq = resolve_provider_connection(
            provider_profile="groq_cloud",
            model="llama-3.3-70b-versatile",
            store=store,
            runtime_secrets={},
        )
        assert res_groq["provider"] == "groq"
        assert res_groq["model"] == "groq/llama-3.3-70b-versatile"
        assert res_groq["api_key"] == "env-groq-key"

        # Custom profile base_url resolves cleanly alongside custom secret_ref
        store.save_provider_profile(
            "lmstudio",
            "openai_compatible",
            base_url="http://127.0.0.1:1234/v1",
            secret_ref="provider_key:lmstudio",
        )
        res_custom = resolve_provider_connection(
            provider_profile="lmstudio",
            model="qwen2.5-coder",
            store=store,
            runtime_secrets={"provider_key:lmstudio": "local-token"},
        )
        assert res_custom["model"] == "openai/qwen2.5-coder"
        assert res_custom["api_base"] == "http://127.0.0.1:1234/v1"
        assert res_custom["api_key"] == "local-token"

    async def test_embedder_blocks_chat_only_providers_with_actionable_error(self):
        ctx = RunContext(run_id="r1", node_id="emb1", emit=lambda _: None)

        with pytest.raises(ValueError, match="Anthropic"):
            await litellm_embedder_run(
                {"query": "hello"},
                {"provider_profile": "anthropic_cloud", "model": "claude-sonnet-4-5"},
                ctx,
            )

        with pytest.raises(ValueError, match="Groq"):
            await litellm_embedder_run(
                {"query": "hello"},
                {"provider_profile": "groq_cloud", "model": "groq/llama-3.3-70b-versatile"},
                ctx,
            )

    async def test_secrets_are_forwarded_at_runtime_and_never_persisted_to_sqlite(self):
        registry = NodeRegistry()
        register_core_nodes(registry)
        store = RunStore(":memory:")

        graph = GraphDefinition(
            id="hybrid-test",
            name="Hybrid Test",
            nodes=[
                GraphNode(id="q", type="query_input", config={}),
                GraphNode(
                    id="p",
                    type="prompt_template",
                    config={"system_prompt": "Answer.", "user_template": "{query}"},
                ),
                GraphNode(
                    id="llm",
                    type="litellm_llm",
                    config={
                        "provider_profile": "gemini_cloud",
                        "model": "gemini-2.5-flash",
                        "streaming": False,
                    },
                ),
                GraphNode(id="out", type="output", config={}),
            ],
            edges=[
                GraphEdge(
                    source_node="q", source_port="query", target_node="p", target_port="query"
                ),
                GraphEdge(
                    source_node="p",
                    source_port="messages",
                    target_node="llm",
                    target_port="messages",
                ),
                GraphEdge(
                    source_node="llm",
                    source_port="answer",
                    target_node="out",
                    target_port="answer",
                ),
            ],
        )

        secret_val = "DO-NOT-PERSIST-SECRET-TOKEN-999"
        captured_kwargs: dict[str, object] = {}

        async def _fake_acompletion(**kwargs):
            captured_kwargs.update(kwargs)
            return SimpleNamespace(
                choices=[SimpleNamespace(message=SimpleNamespace(content="Hybrid response"))]
            )

        executor = Executor(
            graph=graph,
            registry=registry,
            store=store,
            runtime_secrets={"provider_key:gemini_cloud": secret_val},
        )
        with patch("nodes.llm.litellm.acompletion", side_effect=_fake_acompletion):
            result = await executor.acompile_and_run({"query": "hi"}, run_id="run-sec-1")

        assert result["out__answer"] == "Hybrid response"
        assert captured_kwargs["model"] == "gemini/gemini-2.5-flash"
        assert captured_kwargs["api_key"] == secret_val

        # Confirm secret value never touched node_run or run snapshot in SQLite
        node_runs = store.get_node_runs("run-sec-1")
        assert all(secret_val not in str(row) for row in node_runs)
        run_row = store.get_run("run-sec-1")
        assert secret_val not in str(run_row)

    async def test_llm_forwards_resolved_api_key_and_base(self):
        ctx = RunContext(
            run_id="r2",
            node_id="llm2",
            emit=lambda _: None,
            runtime_secrets={"provider_key:openrouter_cloud": "or-secret-abc"},
        )
        seen: dict[str, object] = {}

        async def _fake_acompletion(**kwargs):
            seen.update(kwargs)
            return SimpleNamespace(
                choices=[SimpleNamespace(message=SimpleNamespace(content="ok"))]
            )

        with patch("nodes.llm.litellm.acompletion", side_effect=_fake_acompletion):
            out = await litellm_llm_run(
                {"messages": [{"role": "user", "content": "test"}]},
                {
                    "provider_profile": "openrouter_cloud",
                    "model": "openai/gpt-4o-mini",
                    "streaming": False,
                },
                ctx,
            )

        assert out["answer"] == "ok"
        assert seen["model"] == "openrouter/openai/gpt-4o-mini"
        assert seen["api_key"] == "or-secret-abc"

    async def test_llm_drops_unsupported_temperature_for_gemini_35_flash_lite(self):
        from litellm.llms.custom_httpx.http_handler import AsyncHTTPHandler

        ctx = RunContext(
            run_id="r3",
            node_id="llm3",
            emit=lambda _: None,
            runtime_secrets={"provider_key:gemini_cloud": "gemini-secret-test"},
        )
        sent_bodies: list[object] = []

        async def _fake_post(self, url, data=None, json=None, **kwargs):
            sent_bodies.append(data or json)
            return httpx.Response(
                200,
                json={
                    "candidates": [{"content": {"parts": [{"text": "gemini 3.5 ok"}]}}],
                    "usageMetadata": {
                        "promptTokenCount": 2,
                        "candidatesTokenCount": 3,
                        "totalTokenCount": 5,
                    },
                },
                request=httpx.Request("POST", str(url)),
            )

        with patch.object(AsyncHTTPHandler, "post", _fake_post):
            out = await litellm_llm_run(
                {"messages": [{"role": "user", "content": "hi"}]},
                {
                    "provider_profile": "gemini_cloud",
                    "model": "gemini/gemini-3.5-flash-lite",
                    "temperature": 0.2,
                    "streaming": False,
                },
                ctx,
            )

        assert out["answer"] == "gemini 3.5 ok"
        assert len(sent_bodies) == 1
        assert "temperature" not in str(sent_bodies[0])


class TestServerProviderAndSecretEndpoints:
    def test_catalog_secrets_and_model_probe(self, monkeypatch):
        monkeypatch.delenv("GEMINI_API_KEY", raising=False)
        monkeypatch.delenv("GOOGLE_API_KEY", raising=False)
        store = RunStore(":memory:")
        app = create_app(store=store, auth_token="tok-123")
        client = TestClient(app)
        headers = {"Authorization": "Bearer tok-123"}

        # Catalog returns built-in providers and hides secrets
        cat_res = client.get("/providers/catalog", headers=headers)
        assert cat_res.status_code == 200
        body = cat_res.json()
        catalog_ids = {c["id"] for c in body["catalog"]}
        assert {"ollama", "gemini", "groq", "openai", "anthropic", "openrouter"}.issubset(
            catalog_ids
        )

        # Pushing secret in RAM reflects immediately in key_source without echoing value
        sec_res = client.put(
            "/secrets/provider_key:gemini_cloud",
            json={"value": "gem-ram-secret"},
            headers=headers,
        )
        assert sec_res.status_code == 200
        assert "gem-ram-secret" not in sec_res.text

        profiles = list_effective_profiles(store, app.state.runtime_secrets)
        gem_prof = next(p for p in profiles if p["id"] == "gemini_cloud")
        assert gem_prof["has_api_key"] is True
        assert gem_prof["key_source"] == "keychain"

        # Probe /providers/test and role-filtered /models against mocked httpx response cleanly
        fake_resp = httpx.Response(
            200,
            json={
                "models": [
                    {
                        "name": "models/gemini-2.5-flash",
                        "supportedGenerationMethods": ["generateContent"],
                    },
                    {
                        "name": "models/gemini-3.5-flash-lite",
                        "supportedGenerationMethods": ["generateContent"],
                    },
                    {
                        "name": "models/gemini-embedding-001",
                        "supportedGenerationMethods": ["embedContent"],
                    },
                ]
            },
        )
        with patch("httpx.AsyncClient.get", new=AsyncMock(return_value=fake_resp)):
            test_res = client.post(
                "/providers/test",
                json={"provider": "gemini", "profile_id": "gemini_cloud"},
                headers=headers,
            )
            assert test_res.status_code == 200
            data = test_res.json()
            assert data["status"] == "ok"
            assert "gemini/gemini-3.5-flash-lite" in data["models"]

            disc_res = client.get("/providers/gemini_cloud/models", headers=headers)
            assert disc_res.status_code == 200
            disc_body = disc_res.json()
            assert disc_body["source"] == "live"
            # Current recommended preset takes priority ahead of older models
            assert disc_body["chat_models"][0] == "gemini/gemini-3.5-flash-lite"
            assert any(
                m["id"] == "gemini/gemini-embedding-001" and m["dimension"] == 3072
                for m in disc_body["embedding_models"]
            )

        # Delete runtime secret clears key cleanly; /models falls back to catalog presets
        del_res = client.delete("/secrets/provider_key:gemini_cloud", headers=headers)
        assert del_res.status_code == 200
        assert "provider_key:gemini_cloud" not in app.state.runtime_secrets

        fallback_res = client.get("/providers/gemini_cloud/models", headers=headers)
        assert fallback_res.status_code == 200
        fallback_body = fallback_res.json()
        assert fallback_body["source"] == "catalog"
        assert fallback_body["chat_models"][0] == "gemini/gemini-3.5-flash-lite"
        assert "gemini/gemini-2.5-flash" not in fallback_body["chat_models"]
        assert len(fallback_body["embedding_models"]) >= 1

        # Verify catalog prioritizes active models and declares explicit default_chat_model
        cat_by_id = {entry["id"]: entry for entry in cat_res.json()["catalog"]}
        assert cat_by_id["ollama"]["default_chat_model"] == "ollama/llama3.1:8b"
        assert cat_by_id["gemini"]["default_chat_model"] == "gemini/gemini-3.5-flash-lite"
        assert cat_by_id["groq"]["default_chat_model"] == "groq/llama-3.3-70b-versatile"
        assert cat_by_id["openai"]["default_chat_model"] == "gpt-5.4-mini"
        assert cat_by_id["anthropic"]["default_chat_model"] == "anthropic/claude-sonnet-4-6"
        assert cat_by_id["openrouter"]["default_chat_model"] == "openrouter/openai/gpt-5.4-mini"
        assert cat_by_id["openai_compatible"]["default_chat_model"] is None

        from engine.providers import PROVIDER_SPECS, validate_model_compatible_with_profile

        for sid, spec in PROVIDER_SPECS.items():
            if spec.supports_chat and spec.kind != "custom":
                assert spec.default_chat_model
                assert spec.default_chat_model in spec.chat_models
                validate_model_compatible_with_profile(spec.default_chat_model, sid)

        with pytest.raises(ValueError, match="incompatible with selected profile provider"):
            validate_model_compatible_with_profile("groq/llama-3.3-70b-versatile", "gemini")
        validate_model_compatible_with_profile("openai/gpt-4o-mini", "openrouter")
        with pytest.raises(ValueError, match="conflicts with selected profile provider"):
            validate_model_compatible_with_profile("ollama/llama3.1:8b", "openrouter")

        assert cat_by_id["ollama"]["chat_models"][0] == "ollama/llama3.1:8b"
        assert cat_by_id["gemini"]["chat_models"][0] == "gemini/gemini-3.5-flash-lite"
        assert cat_by_id["groq"]["chat_models"][0] == "groq/llama-3.3-70b-versatile"
        assert cat_by_id["openai"]["chat_models"][0] == "gpt-5.4-mini"
        assert cat_by_id["anthropic"]["chat_models"][0] == "anthropic/claude-sonnet-4-6"
        assert "anthropic/claude-sonnet-4-5" not in cat_by_id["anthropic"]["chat_models"]
        assert cat_by_id["openrouter"]["chat_models"][0] == "openrouter/openai/gpt-5.4-mini"
