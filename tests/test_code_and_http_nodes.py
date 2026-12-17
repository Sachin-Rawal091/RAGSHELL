"""Tests for Phase 4 Milestone 3: code_node and http_node."""

from __future__ import annotations

import json
import socket
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import pytest

from engine.events import RunEvent
from engine.registry import RunContext
from nodes.code_node import CODE_NODE_MANIFEST, CodeNodeConfig, code_node_run
from nodes.http_node import (
    HTTP_NODE_MANIFEST,
    http_node_run,
    validate_and_pin_url,
)


def _dummy_ctx(
    events: list[RunEvent] | None = None,
    secrets: dict[str, str] | None = None,
) -> RunContext:
    return RunContext(
        run_id="r-m3",
        node_id="n-m3",
        emit=(events.append if events is not None else lambda _ev: None),
        store=None,
        runtime_secrets=secrets or {},
    )


class TestCodeNode:
    def test_manifest_defaults_and_schema_format(self):
        assert CODE_NODE_MANIFEST.cacheable is False
        assert CodeNodeConfig.model_json_schema()["properties"]["code"]["format"] == "code_python"

    @pytest.mark.asyncio
    async def test_stdout_isolation_async_support_and_scrubbed_env(self, monkeypatch):
        monkeypatch.setenv("OPENAI_API_KEY", "sk-super-secret-parent-key")
        monkeypatch.setenv("RAGSHELL_AUTH_TOKEN", "engine-secret-token")

        events: list[RunEvent] = []
        code = """
import os

async def run(inputs, config):
    print("debug log should go to stderr, not break JSON")
    leaked = os.environ.get("OPENAI_API_KEY", "") or os.environ.get("RAGSHELL_AUTH_TOKEN", "")
    return {"answer": f"ok:{inputs.get('query')}:leaked={bool(leaked)}"}
"""
        out = await code_node_run(
            {"query": "hello"},
            {"code": code, "timeout_seconds": 5.0},
            _dummy_ctx(events=events),
        )
        assert out == {"answer": "ok:hello:leaked=False"}
        assert any(ev.type.value == "progress" and "debug log" in str(ev.data) for ev in events)

    @pytest.mark.asyncio
    async def test_timeout_and_output_size_cap(self):
        with pytest.raises(TimeoutError, match="exceeded timeout"):
            await code_node_run(
                {},
                {
                    "code": (
                        "import time\n"
                        "def run(inputs, config):\n"
                        "    time.sleep(5)\n"
                        "    return {'answer': 'late'}\n"
                    ),
                    "timeout_seconds": 0.5,
                },
                _dummy_ctx(),
            )

        with pytest.raises(RuntimeError, match="exceeds cap"):
            await code_node_run(
                {},
                {
                    "code": "def run(inputs, config):\n    return {'answer': 'x' * 4096}\n",
                    "max_output_bytes": 1024,
                },
                _dummy_ctx(),
            )


class TestHTTPNode:
    def test_ssrf_blocks_metadata_ipv4_mapped_ipv6_private_lan_and_engine_port(self, monkeypatch):
        assert HTTP_NODE_MANIFEST.cacheable is False
        monkeypatch.setenv("RAGSHELL_ENGINE_PORT", "8765")

        # Cloud metadata unconditionally blocked even if allow_private_network=True
        for blocked_url in (
            "http://169.254.169.254/latest/meta-data/",
            "http://[::ffff:169.254.169.254]/latest/meta-data/",
            "http://[fe80::1]/",
            "http://0.0.0.0/",
        ):
            with pytest.raises(PermissionError):
                validate_and_pin_url(blocked_url, allow_private_network=True)

        # Private RFC1918 blocked by default, allowed when opted-in
        with pytest.raises(PermissionError):
            validate_and_pin_url("http://10.0.0.12/internal", allow_private_network=False)
        pinned_lan = validate_and_pin_url("http://10.0.0.12/internal", allow_private_network=True)
        assert pinned_lan.pinned_ip == "10.0.0.12"

        # Engine's own loopback port blocked while non-engine loopback ports remain allowed
        with pytest.raises(PermissionError, match="engine loopback port 8765"):
            validate_and_pin_url("http://127.0.0.1:8765/workers/register")
        pinned_ollama = validate_and_pin_url("http://127.0.0.1:11434/api/tags")
        assert pinned_ollama.pinned_ip == "127.0.0.1"

    def test_dns_pinning_resolves_once_and_pins_target(self, monkeypatch):
        calls: list[tuple[Any, ...]] = []

        def fake_getaddrinfo(host, port, *args, **kwargs):
            calls.append((host, port))
            # Flip DNS if called twice (TOCTOU simulation)
            if len(calls) == 1:
                return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port))]
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("169.254.169.254", port))]

        monkeypatch.setattr(socket, "getaddrinfo", fake_getaddrinfo)
        target = validate_and_pin_url("https://api.example.com/v1/search")
        assert len(calls) == 1
        assert target.pinned_ip == "93.184.216.34"
        assert target.pinned_url == "https://93.184.216.34/v1/search"
        assert target.original_host == "api.example.com"

    @pytest.mark.asyncio
    async def test_http_node_secrets_json_path_redirects_and_byte_cap(self, monkeypatch):
        seen_headers: dict[str, str] = {}

        class _TestHandler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def _reply(self, code: int, body: bytes, extra_headers: dict[str, str] | None = None):
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                for k, v in (extra_headers or {}).items():
                    self.send_header(k, v)
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or "0")
                _ = self.rfile.read(length) if length > 0 else b""
                seen_headers["auth"] = self.headers.get("Authorization", "")
                seen_headers["custom"] = self.headers.get("X-Env-Tag", "")
                if self.path == "/search":
                    payload = {"data": [{"text": "ignored"}, {"text": "matched-hit"}]}
                    self._reply(200, json.dumps(payload).encode("utf-8"))
                elif self.path == "/redir":
                    self._reply(302, b"{}", {"Location": "/search"})
                elif self.path == "/redir-metadata":
                    self._reply(
                        302, b"{}", {"Location": "http://169.254.169.254/latest/meta-data/"}
                    )
                elif self.path == "/huge":
                    self._reply(200, b"A" * 4096)
                elif self.path == "/fail":
                    # Deliberately echo back secret to verify redaction catches it
                    self._reply(500, b"server error")
                else:
                    self._reply(404, b"{}")

            def log_message(self, *args):
                pass

        srv = ThreadingHTTPServer(("127.0.0.1", 0), _TestHandler)
        port = srv.server_address[1]
        th = threading.Thread(target=srv.serve_forever, daemon=True)
        th.start()
        base = f"http://127.0.0.1:{port}"
        monkeypatch.setenv("HTTP_NODE_TEST_ENV", "env-val-99")

        try:
            ctx = _dummy_ctx(secrets={"my_api_key": "super-secret-xyz"})

            # 1. Successful JSON extraction + RAM-only secret/env headers
            out = await http_node_run(
                {"query": "rag"},
                {
                    "url": f"{base}/search",
                    "method": "POST",
                    "headers_json": json.dumps(
                        {
                            "Authorization": "Bearer ${SECRET:my_api_key}",
                            "X-Env-Tag": "${ENV:HTTP_NODE_TEST_ENV}",
                        }
                    ),
                    "body_template": '{"q": "{query}"}',
                    "response_path": "data.1.text",
                    "response_port": "answer",
                },
                ctx,
            )
            assert out == {"answer": "matched-hit"}
            assert seen_headers["auth"] == "Bearer super-secret-xyz"
            assert seen_headers["custom"] == "env-val-99"

            # 2. Redirects disabled by default
            with pytest.raises(PermissionError, match="redirect blocked"):
                await http_node_run({"query": "x"}, {"url": f"{base}/redir"}, ctx)

            # 3. Redirects allowed safely to loopback target, still blocked toward metadata
            out_redir = await http_node_run(
                {"query": "x"},
                {
                    "url": f"{base}/redir",
                    "follow_redirects": True,
                    "response_path": "data.1.text",
                },
                ctx,
            )
            assert out_redir == {"answer": "matched-hit"}

            with pytest.raises(PermissionError, match="metadata"):
                await http_node_run(
                    {"query": "x"},
                    {"url": f"{base}/redir-metadata", "follow_redirects": True},
                    ctx,
                )

            # 4. Streaming byte cap enforcement
            with pytest.raises(ValueError, match="max_response_bytes"):
                await http_node_run(
                    {"query": "x"},
                    {"url": f"{base}/huge", "max_response_bytes": 1024},
                    ctx,
                )
        finally:
            srv.shutdown()
            srv.server_close()
