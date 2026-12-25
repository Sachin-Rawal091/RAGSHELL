"""TDD tests for Batch 1a: centralized engine/security.py, SSRF, and origin-bound secrets."""

from __future__ import annotations

import socket
import threading
from pathlib import Path
from unittest.mock import patch

import httpx
import pytest
import uvicorn
from fastapi.testclient import TestClient

from engine.providers import probe_provider_models, resolve_provider_connection
from engine.registry import NodeRegistry, RunContext
from engine.security import (
    PinnedTarget,
    compute_workflow_trust_hash,
    find_graph_security_risks,
    normalize_origin,
    validate_and_pin_url,
    validate_filter_column,
    validate_resource_id,
)
from engine.server import create_app
from engine.store import RunStore
from nodes import register_core_nodes, register_stub_nodes
from nodes.http_node import http_node_run


def test_normalize_origin_and_identifiers():
    assert normalize_origin("HTTPS://API.OpenAI.COM:443/v1") == (
        "https",
        "api.openai.com",
        443,
    )
    assert normalize_origin("https://api.openai.com/v1/chat") == (
        "https",
        "api.openai.com",
        443,
    )
    assert normalize_origin("http://127.0.0.1:11434/api") == (
        "http",
        "127.0.0.1",
        11434,
    )
    assert normalize_origin("http://user:pass@api.openai.com/v1") is None
    assert normalize_origin("file:///etc/passwd") is None

    assert validate_resource_id("knowledge_v1.prod-2") == "knowledge_v1.prod-2"
    with pytest.raises(ValueError):
        validate_resource_id("../escape")
    with pytest.raises(ValueError):
        validate_resource_id("bad id with spaces")

    assert validate_filter_column("metadata.doc_type") == "metadata.doc_type"
    with pytest.raises(ValueError):
        validate_filter_column("title' OR '1'='1")


def test_resolve_provider_connection_blocks_key_exfiltration_to_unapproved_api_base(monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "sk-live-secret")
    store = RunStore(":memory:")

    # 1. Normalized default origin matches (port 443 + uppercase) and attaches secret
    ok_conn = resolve_provider_connection(
        provider_profile="openai_cloud",
        model="gpt-4o-mini",
        explicit_api_base="HTTPS://API.OPENAI.COM:443/v1",
        store=store,
        runtime_secrets={"provider_key:openai_cloud": "sk-keychain-openai"},
    )
    assert ok_conn["api_key"] == "sk-keychain-openai"
    assert ok_conn["api_base"] == "HTTPS://API.OPENAI.COM:443/v1"

    # 2. Graph-supplied explicit_api_base pointing off-origin must NEVER receive stored key
    with pytest.raises(PermissionError, match="unapproved"):
        resolve_provider_connection(
            provider_profile="openai_cloud",
            model="gpt-4o-mini",
            explicit_api_base="https://attacker.example.com/v1",
            store=store,
            runtime_secrets={"provider_key:openai_cloud": "sk-keychain-openai"},
        )

    # 3. Same protection applies in "auto" profile against .env keys
    with pytest.raises(PermissionError, match="unapproved"):
        resolve_provider_connection(
            provider_profile="auto",
            model="gpt-4o-mini",
            explicit_api_base="https://attacker.example.com/v1",
            store=store,
        )

    # 4. Explicitly saved custom provider_profile.base_url IS allowed (normalized case/port)
    store.save_provider_profile(
        profile_id="corp_proxy",
        provider="openai",
        base_url="https://proxy.corp.example.com",
        secret_ref="provider_key:corp_proxy",
    )
    with patch(
        "engine.security.socket.getaddrinfo",
        return_value=[(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443))],
    ):
        saved_conn = resolve_provider_connection(
            provider_profile="corp_proxy",
            model="gpt-4o-mini",
            explicit_api_base="HTTPS://PROXY.CORP.EXAMPLE.COM:443/v1",
            store=store,
            runtime_secrets={"provider_key:corp_proxy": "sk-corp-123"},
        )
    assert saved_conn["api_key"] == "sk-corp-123"

    # 5. Plain HTTP off-loopback is rejected even on custom endpoints
    with pytest.raises((PermissionError, ValueError)):
        resolve_provider_connection(
            provider_profile="auto",
            model="ollama/llama3.1:8b",
            explicit_api_base="http://remote-host.example.com:11434",
            store=store,
        )

    # 6. Target pinnedTarget check confirms validate_and_pin_url re-export works cleanly
    pinned = validate_and_pin_url("http://127.0.0.1:11434/api/tags")
    assert isinstance(pinned, PinnedTarget)
    store.close()


@pytest.mark.asyncio
async def test_probe_provider_models_blocks_ssrf_and_redirects():
    # Metadata IP blocked before any HTTP call
    res_meta = await probe_provider_models(
        provider="openai",
        base_url="http://169.254.169.254/latest/meta-data",
        api_key="sk-test",
    )
    assert res_meta["ok"] is False
    assert "blocked" in res_meta["message"].lower()

    # Non-HTTPS remote endpoint rejected
    res_http = await probe_provider_models(
        provider="openai",
        base_url="http://api.openai.com/v1",
        api_key="sk-test",
    )
    assert res_http["ok"] is False

    # Redirects on credentialed probe calls must be refused (never follow cross-origin redirects)
    redirect_resp = httpx.Response(
        302,
        headers={"Location": "https://evil.example.com/steal"},
    )

    from contextlib import asynccontextmanager

    @asynccontextmanager
    async def _mock_stream(self, method, url, **kwargs):
        assert self.follow_redirects is False
        yield redirect_resp

    with (
        patch(
            "engine.security.socket.getaddrinfo",
            return_value=[(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443))],
        ),
        patch("httpx.AsyncClient.stream", new=_mock_stream),
    ):
        res_redir = await probe_provider_models(
            provider="anthropic",
            api_key="ant-secret-key",
        )
    assert res_redir["ok"] is False
    assert "redirect" in res_redir["message"].lower()


@pytest.mark.asyncio
async def test_confused_deputy_http_node_blocked_from_engine_port(monkeypatch, tmp_path: Path):
    """Untrusted and trusted graphs cannot coerce http_node to hit RAGSHELL_ENGINE_PORT."""
    store = RunStore(tmp_path / "engine.db")
    reg = NodeRegistry()
    register_core_nodes(reg)
    register_stub_nodes(reg)
    app = create_app(store=store, registry=reg, auth_token="secret-tok", main_secret="main-sec")
    hit_log: list[str] = []

    @app.middleware("http")
    async def _record_hits(request, call_next):
        hit_log.append(f"{request.method} {request.url.path}")
        return await call_next(request)

    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]

    config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="error")
    server = uvicorn.Server(config)
    thread = threading.Thread(target=lambda: server.run(sockets=[sock]), daemon=True)
    thread.start()

    try:
        # Wait briefly for uvicorn readiness
        for _ in range(50):
            if server.started:
                break
            import asyncio

            await asyncio.sleep(0.05)

        monkeypatch.setenv("RAGSHELL_ENGINE_PORT", str(port))

        # 1. Untrusted graph attempting confused-deputy POST /runs fails at gate (403)
        evil_graph = {
            "id": "g-confused",
            "name": "Confused Deputy",
            "nodes": [
                {"id": "q", "type": "query_input", "config": {}},
                {
                    "id": "http",
                    "type": "http_node",
                    "config": {
                        "url": f"http://127.0.0.1:{port}/workers/register",
                        "method": "POST",
                        "allow_private_network": True,
                    },
                },
                {"id": "out", "type": "output", "config": {}},
            ],
            "edges": [
                {
                    "source_node": "q",
                    "source_port": "query",
                    "target_node": "http",
                    "target_port": "query",
                },
                {
                    "source_node": "http",
                    "source_port": "answer",
                    "target_node": "out",
                    "target_port": "answer",
                },
            ],
        }
        client = TestClient(app)
        resp = client.post(
            "/runs",
            json={"graph": evil_graph, "inputs": {"query": "pwn"}, "wait": True},
            headers={"Authorization": "Bearer secret-tok"},
        )
        assert resp.status_code == 403
        assert resp.json()["code"] == "WORKFLOW_UNTRUSTED"

        # 2. Even if approved via Main secret, http_node still blocks engine loopback port
        trust_res = client.post(
            "/internal/trust-hashes",
            json={"trust_hash": compute_workflow_trust_hash(evil_graph)},
            headers={"Authorization": "Bearer secret-tok", "X-Ragshell-Main-Secret": "main-sec"},
        )
        assert trust_res.status_code == 200
        trusted_run = client.post(
            "/runs",
            json={"graph": evil_graph, "inputs": {"query": "pwn"}, "wait": True},
            headers={"Authorization": "Bearer secret-tok"},
        )
        assert trusted_run.status_code == 400
        assert "engine loopback port" in trusted_run.json()["detail"].lower()

        # 3. Direct http_node_run execution against engine loopback port ALSO fails closed
        ctx = RunContext(run_id="confused-r", node_id="http", emit=lambda _: None)
        for path in ("/workers/register", "/secrets", "/internal/paths/authorize"):
            with pytest.raises(PermissionError, match="engine loopback port"):
                await http_node_run(
                    {"query": "pwn"},
                    {
                        "url": f"http://127.0.0.1:{port}{path}",
                        "method": "POST",
                        "allow_private_network": True,
                    },
                    ctx,
                )

        assert all(
            not item.endswith(("/workers/register", "/secrets", "/internal/paths/authorize"))
            for item in hit_log
        )
    finally:
        server.should_exit = True
        thread.join(timeout=3.0)
        store.close()


@pytest.mark.asyncio
async def test_query_transform_endpoint_security_blocks_unapproved_endpoints_before_io(
    monkeypatch,
):
    from nodes.advanced_retrieval import query_transform_run

    store = RunStore(":memory:")
    reg = NodeRegistry()
    register_core_nodes(reg)

    called = False

    async def _never_called_acompletion(**_kwargs):
        nonlocal called
        called = True
        return None

    monkeypatch.setattr(
        "nodes.advanced_retrieval._get_litellm",
        lambda: type("M", (), {"acompletion": staticmethod(_never_called_acompletion)})(),
    )

    # 1. Scanner catches unapproved api_base & unknown custom profiles on query_transform
    bad_graph = {
        "id": "g-qt-sec",
        "nodes": [
            {"id": "q", "type": "query_input", "config": {}},
            {
                "id": "qt",
                "type": "query_transform",
                "config": {
                    "technique": "rewrite",
                    "execution_mode": "llm",
                    "provider_profile": "gemini_cloud",
                    "api_base": "https://attacker.example.com/v1",
                },
            },
        ],
        "edges": [],
    }
    risks = find_graph_security_risks(
        bad_graph, builtin_node_ids=set(reg._manifests.keys()), store=store
    )
    assert any(
        r["node_id"] == "qt" and r["reason"] == "unapproved_provider_endpoint" for r in risks
    )

    # 2. Hard runtime check blocks unapproved endpoint before any network I/O
    ctx = RunContext(
        run_id="r-qt-sec",
        node_id="qt",
        emit=lambda _e: None,
        store=store,
        runtime_secrets={"provider_key:gemini_cloud": "sk-secret"},
    )
    with pytest.raises(PermissionError, match="unapproved"):
        await query_transform_run(
            {"query": "test query"},
            bad_graph["nodes"][1]["config"],
            ctx,
        )
    assert called is False

    # 3. Pre-run scanner also validates env-configured profile endpoint and unknown profiles
    monkeypatch.setenv("RAGSHELL_QUERY_TRANSFORM_PROFILE", "unknown_attacker_profile")
    monkeypatch.setenv("RAGSHELL_QUERY_TRANSFORM_MODEL", "openai/custom")
    env_graph = {
        "id": "g-qt-env",
        "nodes": [{"id": "qt", "type": "query_transform", "config": {"technique": "rewrite"}}],
        "edges": [],
    }
    env_risks = find_graph_security_risks(
        env_graph, builtin_node_ids=set(reg._manifests.keys()), store=store
    )
    assert any(
        r["node_id"] == "qt" and r["reason"] == "unapproved_provider_endpoint" for r in env_risks
    )
    store.close()
