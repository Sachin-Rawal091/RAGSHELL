"""Regression and coverage tests for root-cause software audit fixes."""

from __future__ import annotations

import json
import sqlite3
import sys
import urllib.error
import urllib.request
from pathlib import Path
from unittest.mock import patch

import pytest
from click.testing import CliRunner
from fastapi.testclient import TestClient

from engine import cli as engine_cli
from engine import export_schemas
from engine.events import RunEvent, RunEventType
from engine.logging_config import _chmod_owner_only
from engine.server import create_app
from engine.store import RunStore

_SDK_DIR = Path(__file__).resolve().parent.parent / "sdk-python"
if str(_SDK_DIR) not in sys.path:
    sys.path.insert(0, str(_SDK_DIR))

from ragshell_sdk import node  # noqa: E402
from ragshell_sdk.server import _AsyncLoopThread, create_worker_server  # noqa: E402


@node(id="audit_echo")
def _audit_echo(query: str) -> dict[str, str]:
    return {"answer": f"echo:{query}"}


class TestSecretsMainSecretBoundary:
    def test_secrets_endpoints_require_main_secret(self) -> None:
        store = RunStore(":memory:")
        app = create_app(store=store, auth_token="tok-a", main_secret="main-a")
        renderer_headers = {"Authorization": "Bearer tok-a"}
        main_headers = {**renderer_headers, "X-Ragshell-Main-Secret": "main-a"}

        with TestClient(app) as client:
            assert (
                client.put(
                    "/secrets", json={"secrets": {"K": "v"}}, headers=renderer_headers
                ).status_code
                == 403
            )
            assert (
                client.put("/secrets/K", json={"value": "v"}, headers=renderer_headers).status_code
                == 403
            )
            assert client.delete("/secrets/K", headers=renderer_headers).status_code == 403

            assert (
                client.put(
                    "/secrets", json={"secrets": {"K": "v"}}, headers=main_headers
                ).status_code
                == 200
            )
            assert app.state.runtime_secrets["K"] == "v"
            assert (
                client.put("/secrets/K2", json={"value": "v2"}, headers=main_headers).status_code
                == 200
            )
            assert app.state.runtime_secrets["K2"] == "v2"
            assert client.delete("/secrets/K", headers=main_headers).status_code == 200
            assert "K" not in app.state.runtime_secrets


class TestSdkServerHardening:
    def test_requires_auth_token_by_default(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.delenv("RAGSHELL_WORKER_TOKEN", raising=False)
        with pytest.raises(ValueError, match="non-empty auth token"):
            create_worker_server(_audit_echo)

    def test_allows_explicit_insecure_opt_in_and_enforces_body_cap(self) -> None:
        srv = create_worker_server(
            _audit_echo,
            port=0,
            allow_insecure_no_auth=True,
            max_body_bytes=32,
            request_timeout=5.0,
        )
        port = srv.server_address[1]
        import threading

        thread = threading.Thread(target=srv.serve_forever, daemon=True)
        thread.start()
        try:
            assert srv.RequestHandlerClass.timeout == 5.0
            req = urllib.request.Request(
                f"http://127.0.0.1:{port}/run",
                data=b'{"query": "' + b"x" * 64 + b'"}',
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with pytest.raises(urllib.error.HTTPError) as exc_info:
                urllib.request.urlopen(req, timeout=5.0)
            assert exc_info.value.code == 413
        finally:
            srv.shutdown()
            srv.server_close()
            thread.join(timeout=2.0)

    def test_async_loop_thread_stops_cleanly(self) -> None:
        holder = _AsyncLoopThread()
        loop = holder.ensure_loop()
        assert loop.is_running()
        holder.stop()
        assert loop.is_closed()


class TestRunStoreLifecycleAndPermissions:
    def test_context_manager_and_lifespan_close_store(self) -> None:
        with RunStore(":memory:") as store:
            store.list_workflows()
        with pytest.raises(sqlite3.ProgrammingError):
            store._conn.execute("SELECT 1")

        app_store = RunStore(":memory:")
        app = create_app(
            store=app_store,
            auth_token="tok-life",
            close_store_on_shutdown=True,
        )
        with TestClient(app) as client:
            res = client.get("/health", headers={"Authorization": "Bearer tok-life"})
            assert res.status_code == 200
        with pytest.raises(sqlite3.ProgrammingError):
            app_store._conn.execute("SELECT 1")

        # Injected store defaults to caller-owned lifecycle (not closed automatically)
        borrowed_store = RunStore(":memory:")
        borrowed_app = create_app(store=borrowed_store, auth_token="tok-borrow")
        with TestClient(borrowed_app) as client:
            res = client.get("/health", headers={"Authorization": "Bearer tok-borrow"})
            assert res.status_code == 200
        assert borrowed_store.list_workflows() == []
        borrowed_store.close()

    def test_posix_chmod_helpers_apply_owner_only_modes(self, tmp_path: Path) -> None:
        db_file = tmp_path / "test.db"
        log_file = tmp_path / "engine.log"
        log_file.write_text("hi", encoding="utf-8")

        calls: list[tuple[str, int]] = []
        with (
            patch("engine.store.os.name", "posix"),
            patch("engine.store.os.chmod", side_effect=lambda p, m: calls.append((str(p), m))),
        ):
            with RunStore(db_file):
                pass
        assert any(p == str(db_file) and m == 0o600 for p, m in calls)

        log_calls: list[tuple[str, int]] = []
        with (
            patch("engine.logging_config.os.name", "posix"),
            patch(
                "engine.logging_config.os.chmod",
                side_effect=lambda p, m: log_calls.append((str(p), m)),
            ),
        ):
            _chmod_owner_only(log_file, 0o600)
        assert log_calls == [(str(log_file), 0o600)]


class TestCsvFormulaNeutralization:
    def test_csv_export_neutralizes_string_formulas_only(self) -> None:
        store = RunStore(":memory:")
        app = create_app(store=store, auth_token="tok-csv")
        fake_detail = {
            "id": "cmp_test_1",
            "summary": {
                "scorecard": {
                    "quality": [
                        {
                            "metric_id": "=CMD|' /C calc'!A0",
                            "unit": "score",
                            "level": "evidence",
                            "fairness_level": "fair",
                            "status": "ok",
                            "mean_a": 0.75,
                            "mean_b": 0.5,
                            "delta_b_minus_a": -0.25,
                            "missing_reason": "+untrusted",
                        }
                    ]
                }
            },
        }
        with patch.object(store, "get_comparison", return_value=fake_detail):
            with TestClient(app) as client:
                res = client.get(
                    "/comparisons/cmp_test_1/export?format=csv",
                    headers={"Authorization": "Bearer tok-csv"},
                )
        assert res.status_code == 200
        lines = res.text.strip().splitlines()
        assert len(lines) == 2
        row = lines[1]
        assert "'=CMD" in row
        assert "'+untrusted" in row
        assert ",-0.25," in row


class TestCliAndExportSchemasSmoke:
    def test_cli_help_and_serve_security_guards(self) -> None:
        runner = CliRunner()
        res_help = runner.invoke(engine_cli.main, ["--help"])
        assert res_help.exit_code == 0
        assert "serve" in res_help.output

        res_host = runner.invoke(engine_cli.main, ["serve", "--host", "0.0.0.0"])
        assert res_host.exit_code != 0
        assert "loopback" in res_host.output.lower()

        res_nonce = runner.invoke(
            engine_cli.main,
            ["serve", "--require-boot-nonce"],
            env={"RAGSHELL_BOOT_NONCE": ""},
        )
        assert res_nonce.exit_code != 0
        assert "RAGSHELL_BOOT_NONCE" in res_nonce.output

    def test_cli_print_event_formats_output(self, capsys: pytest.CaptureFixture[str]) -> None:
        ev = RunEvent(node_id="n1", type=RunEventType.PROGRESS, data={"pct": 50})
        engine_cli._print_event(ev)
        captured = capsys.readouterr()
        assert "[progress] n1" in captured.err
        assert '"pct": 50' in captured.err

    def test_export_schemas_writes_valid_json(self, tmp_path: Path) -> None:
        written = export_schemas.export_all(tmp_path)
        assert len(written) == len(export_schemas.models)
        sample = json.loads((tmp_path / "graph_definition.json").read_text(encoding="utf-8"))
        assert "properties" in sample
