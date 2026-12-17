"""Tests for WorkerManager and the Node Service Protocol."""

import sys
from pathlib import Path

import pytest

from engine.worker import WorkerManager, get_free_loopback_port

WORKER_SCRIPT = """
import sys, json
from http.server import HTTPServer, BaseHTTPRequestHandler

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == '/health':
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.end_headers()
            self.wfile.write(b'{"status":"ok"}')
        elif self.path == '/manifest':
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.end_headers()
            manifest = {
                "id": "external_worker_node",
                "category": "retriever",
                "inputs": [{"name": "query", "type": "Query"}],
                "outputs": [{"name": "context", "type": "Context"}],
                "config_schema": {},
                "capabilities": ["external", "isolated"],
            }
            self.wfile.write(json.dumps(manifest).encode())
        else:
            self.send_response(404)
            self.end_headers()

    def do_POST(self):
        if self.path == '/run':
            length = int(self.headers.get('content-length', 0))
            body = self.rfile.read(length)
            req = json.loads(body) if body else {}
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.end_headers()
            resp = {"context": [{"text": "result from isolated worker"}]}
            self.wfile.write(json.dumps(resp).encode())
        elif self.path == '/cancel':
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.end_headers()
            self.wfile.write(b'{"status":"cancelled"}')
        else:
            self.send_response(404)
            self.end_headers()

    def log_message(self, *args):
        pass

port = int(sys.argv[1])
server = HTTPServer(('127.0.0.1', port), Handler)
server.serve_forever()
"""


class TestWorkerManager:
    def test_get_free_loopback_port(self):
        port = get_free_loopback_port()
        assert isinstance(port, int)
        assert port > 1024

    @pytest.mark.asyncio
    async def test_worker_lifecycle_and_protocol(self, tmp_path: Path):
        script_path = tmp_path / "mock_worker.py"
        script_path.write_text(WORKER_SCRIPT, encoding="utf-8")

        manager = WorkerManager()
        cmd = [sys.executable, str(script_path), "{port}"]

        try:
            # 1. Start worker and verify health (legacy {port} opt-in for non-SDK mock)
            instance = await manager.start_worker(
                "test-worker-1", cmd, allow_legacy_port_placeholder=True
            )
            assert instance.port > 1024
            assert instance.base_url.startswith("http://127.0.0.1:")
            assert instance.process.poll() is None
            assert instance.manifest is not None
            assert instance.manifest.id == "external_worker_node"

            # 2. List workers
            workers = manager.list_workers()
            assert len(workers) == 1
            assert workers[0]["worker_id"] == "test-worker-1"
            assert workers[0]["alive"] is True

            # 3. Call worker POST /run
            result = await manager.call_worker(
                "test-worker-1",
                inputs={"query": "test query"},
                config={},
            )
            assert "context" in result
            assert result["context"][0]["text"] == "result from isolated worker"

            # 4. Cancel worker POST /cancel
            cancelled = await manager.cancel_worker("test-worker-1")
            assert cancelled is True

        finally:
            manager.stop_all()

        # 5. Verify terminated
        assert instance.process.poll() is not None
        assert len(manager.list_workers()) == 0
