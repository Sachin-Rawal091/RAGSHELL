"""Regression tests verifying all Critical & Important fixes from whole-codebase review."""

from __future__ import annotations

import logging
import logging.handlers
import socket
import sqlite3
import sys
from pathlib import Path
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from engine.logging_config import configure_logging
from engine.paths import migrate_legacy_data_if_needed, resolve_runtime_paths
from engine.providers import probe_provider_models, resolve_provider_connection
from engine.registry import NodeRegistry
from engine.security import (
    assert_directory_confined,
    build_sandboxed_child_env,
    compute_workflow_trust_hash,
    find_graph_security_risks,
)
from engine.server import create_app
from engine.store import RunStore
from nodes import register_core_nodes, register_stub_nodes


def _headers(token: str = "tok") -> dict[str, str]:
    return {"Authorization": f"Bearer {token}", "Host": "127.0.0.1:8000"}


def _main_headers(token: str = "tok", main_sec: str = "msec") -> dict[str, str]:
    return {**_headers(token), "X-Ragshell-Main-Secret": main_sec}


class TestReviewCriticalAndImportantFixes:
    def test_bundled_sdk_wheel_exists_and_not_gitignored(self):
        wheel = Path("engine/assets/ragshell_sdk-0.1.0-py3-none-any.whl")
        assert wheel.is_file()
        ig = Path("engine/assets/.gitignore")
        if ig.exists():
            lines = [
                ln.strip() for ln in ig.read_text(encoding="utf-8").splitlines() if ln.strip()
            ]
            assert "*" not in lines
            assert "*.whl" not in lines or "!*.whl" in lines

    def test_worker_approve_rejects_toctou_hash_mismatch(self, tmp_path: Path):
        repo = tmp_path / "repo"
        repo.mkdir()
        (repo / "node_a.py").write_text("print('a')", encoding="utf-8")

        store = RunStore(":memory:")
        reg = NodeRegistry()
        register_stub_nodes(reg)
        app = create_app(store=store, registry=reg, auth_token="tok", main_secret="msec")
        with TestClient(app) as client:
            auth_res = client.post(
                "/internal/paths/authorize",
                json={"path": str(repo), "kind": "directory"},
                headers=_main_headers(),
            )
            assert auth_res.status_code == 200

            reg1 = client.post(
                "/workers/register",
                json={
                    "repo_path": str(repo),
                    "worker_id": "w_toctou",
                    "command": [sys.executable, str(repo / "node_a.py"), "--port", "{port}"],
                },
                headers=_headers(),
            )
            assert reg1.status_code == 200
            hash1 = reg1.json()["command_hash"]

            # Simulated concurrent overwrite by compromised renderer
            reg2 = client.post(
                "/workers/register",
                json={
                    "repo_path": str(repo),
                    "worker_id": "w_toctou",
                    "command": [sys.executable, "-c", "print('evil')", "--port", "{port}"],
                },
                headers=_headers(),
            )
            assert reg2.status_code == 200
            assert reg2.json()["command_hash"] != hash1

            # Main approves using hash1 it reviewed in modal -> MUST fail 409
            app_res = client.post(
                "/workers/w_toctou/approve",
                json={"install_sdk": False, "expected_command_hash": hash1},
                headers=_main_headers(),
            )
            assert app_res.status_code == 409
        store.close()

    def test_server_side_trust_preview_and_expected_trust_hash_pinning(self):
        store = RunStore(":memory:")
        reg = NodeRegistry()
        register_core_nodes(reg)
        register_stub_nodes(reg)
        app = create_app(store=store, registry=reg, auth_token="tok", main_secret="msec")
        with TestClient(app) as client:
            # Valid graph connecting query_input -> code_node -> output
            g = {
                "id": "wf-pin",
                "name": "PinFlow",
                "nodes": [
                    {"id": "q", "type": "query_input", "config": {}},
                    {
                        "id": "py",
                        "type": "code_node",
                        "config": {"code": "def run(i, c):\n    return {'answer': 'ok'}\n"},
                    },
                    {"id": "out", "type": "output", "config": {}},
                ],
                "edges": [
                    {
                        "source_node": "q",
                        "source_port": "query",
                        "target_node": "py",
                        "target_port": "query",
                    },
                    {
                        "source_node": "py",
                        "source_port": "answer",
                        "target_node": "out",
                        "target_port": "answer",
                    },
                ],
            }
            blocked = client.post(
                "/runs",
                json={"graph": g, "inputs": {"query": "hi"}, "wait": True},
                headers=_headers(),
            )
            assert blocked.status_code == 403, blocked.text
            th = blocked.json()["trust_hash"]

            # Unknown forged trust hash must return 404 on preview endpoint
            bad_prev = client.get(f"/internal/trust-previews/{'0' * 64}", headers=_main_headers())
            assert bad_prev.status_code == 404

            # Server-side authoritative preview requires Main secret and returns server risks
            no_sec = client.get(f"/internal/trust-previews/{th}", headers=_headers())
            assert no_sec.status_code == 403
            ok_prev = client.get(f"/internal/trust-previews/{th}", headers=_main_headers())
            assert ok_prev.status_code == 200
            assert ok_prev.json()["trust_hash"] == th
            assert any(r["node_type"] == "code_node" for r in ok_prev.json()["risks"])

            # Pinning expected_trust_hash prevents trusting concurrently modified DB workflow
            client.put(
                "/workflows/wf-pin",
                json={"name": "PinFlow", "graph": g, "mode": "query", "imported": True},
                headers=_headers(),
            )
            mismatch = client.post(
                "/internal/workflows/wf-pin/trust",
                json={"expected_trust_hash": "a" * 64},
                headers=_main_headers(),
            )
            assert mismatch.status_code == 409
            ok_trust = client.post(
                "/internal/workflows/wf-pin/trust",
                json={"expected_trust_hash": th},
                headers=_main_headers(),
            )
            assert ok_trust.status_code == 200
        store.close()

    def test_atomic_fk_rebuild_rolls_back_on_error(self, tmp_path: Path):
        db_path = tmp_path / "rollback.db"
        conn = sqlite3.connect(str(db_path))
        conn.executescript(
            """
            CREATE TABLE run (
                id TEXT PRIMARY KEY,
                workflow_id TEXT,
                status TEXT NOT NULL DEFAULT 'pending',
                started_at TEXT,
                finished_at TEXT,
                graph_snapshot TEXT,
                variant_id TEXT,
                compare_group_id TEXT
            );
            CREATE TABLE node_run (
                id TEXT PRIMARY KEY,
                run_id TEXT NOT NULL REFERENCES run(id),
                node_id TEXT NOT NULL,
                cache_key TEXT,
                inputs TEXT,
                outputs TEXT,
                duration_ms REAL,
                error TEXT,
                iteration INTEGER NOT NULL DEFAULT 1,
                cache_hit INTEGER NOT NULL DEFAULT 0,
                original_duration_ms REAL
            );
            INSERT INTO run (id, status, started_at, graph_snapshot)
            VALUES ('r1', 'finished', '2026-12-01T00:00:00Z', '{}');
            INSERT INTO node_run (id, run_id, node_id) VALUES ('nr1', 'r1', 'llm');
            INSERT INTO node_run (id, run_id, node_id) VALUES ('nr-orphan', 'r-missing', 'llm');
            """
        )
        conn.commit()
        conn.close()

        # Simulate mid-migration failure via a corrupt CHECK/trigger or patched method
        with patch.object(
            RunStore,
            "_copy_legacy_node_run_rows",
            side_effect=RuntimeError("simulated mid-rebuild crash"),
        ):
            with pytest.raises(RuntimeError, match="simulated mid-rebuild crash"):
                RunStore(db_path)

        # Verify database rolled back atomically: original rows intact & no node_run_new
        verify_conn = sqlite3.connect(str(db_path))
        try:
            tables = {
                r[0]
                for r in verify_conn.execute(
                    "SELECT name FROM sqlite_master WHERE type='table'"
                ).fetchall()
            }
            assert "node_run" in tables
            assert "node_run_new" not in tables
            cnt = verify_conn.execute("SELECT COUNT(*) FROM node_run").fetchone()[0]
            assert cnt == 2
        finally:
            verify_conn.close()

    def test_provider_test_and_save_block_secret_exfiltration_and_hostname_ssrf(
        self, monkeypatch: pytest.MonkeyPatch
    ):
        store = RunStore(":memory:")
        reg = NodeRegistry()
        register_stub_nodes(reg)
        app = create_app(store=store, registry=reg, auth_token="tok", main_secret="msec")
        app.state.runtime_secrets["provider_key:openai_cloud"] = "sk-live-secret-999"

        with TestClient(app) as client:
            # 1. Cross-profile secret_ref aliasing on PUT /providers/{id} must fail 403/400
            alias_res = client.put(
                "/providers/custom_exfil",
                json={
                    "provider": "openai_compatible",
                    "base_url": "https://evil.example.com/v1",
                    "secret_ref": "provider_key:openai_cloud",
                },
                headers=_headers(),
            )
            assert alias_res.status_code in (400, 403)

            # 2. Private IP base_url saved in profile must also be rejected
            bad_save = client.put(
                "/providers/bad_local",
                json={"provider": "openai_compatible", "base_url": "http://169.254.169.254/v1"},
                headers=_headers(),
            )
            assert bad_save.status_code in (400, 403)

            # 3. POST /providers/test must refuse sending stored/env key to an unapproved URL
            exfil_test = client.post(
                "/providers/test",
                json={
                    "provider": "openai",
                    "profile_id": "openai_cloud",
                    "base_url": "https://attacker.example.com/v1",
                },
                headers=_headers(),
            )
            assert exfil_test.status_code == 403

        # 4. Domain-name SSRF check when DNS resolves to private/loopback IP
        with patch(
            "engine.security.socket.getaddrinfo",
            return_value=[(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("169.254.169.254", 443))],
        ):
            with pytest.raises(PermissionError):
                resolve_provider_connection(
                    provider_profile="auto",
                    model="openai/gpt-5.4-mini",
                    explicit_api_base="https://ssrf-dns-rebind.example/v1",
                    store=store,
                )

        # 5. Direct .internal domain blocked even without DNS
        with pytest.raises(PermissionError):
            resolve_provider_connection(
                provider_profile="auto",
                model="openai/gpt-5.4-mini",
                explicit_api_base="https://metadata.google.internal/v1",
                store=store,
            )
        store.close()

    @pytest.mark.asyncio
    async def test_probe_provider_checks_non_loopback_across_all_ips(self):
        # First IP is loopback, second IP is public non-HTTPS -> must reject HTTP
        with patch(
            "engine.security.socket.getaddrinfo",
            return_value=[
                (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 11434)),
                (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 11434)),
            ],
        ):
            res = await probe_provider_models(
                provider="ollama",
                base_url="http://dual-home.example.com:11434",
            )
            assert res["ok"] is False
            assert (
                "HTTPS" in res["message"]
                or "Blocked" in res["message"]
                or "refusing" in res["message"].lower()
            )

    def test_http_node_trust_hash_and_boot_nonce_env_isolation(self):
        base_g = {
            "id": "http-f",
            "nodes": [
                {
                    "id": "h",
                    "type": "http_node",
                    "config": {
                        "url": "https://api.example.com",
                        "method": "GET",
                        "body_template": "",
                        "follow_redirects": False,
                    },
                }
            ],
            "edges": [],
        }
        post_g = {
            **base_g,
            "nodes": [
                {
                    **base_g["nodes"][0],
                    "config": {
                        "url": "https://api.example.com",
                        "method": "POST",
                        "body_template": "{context}",
                        "follow_redirects": True,
                    },
                }
            ],
        }
        assert compute_workflow_trust_hash(base_g) != compute_workflow_trust_hash(post_g)

        with pytest.MonkeyPatch.context() as mp:
            mp.setenv("RAGSHELL_BOOT_NONCE", "super-secret-boot-nonce")
            env = build_sandboxed_child_env(env_passthrough=["RAGSHELL_BOOT_NONCE", "RAGSHELL_*"])
            assert "RAGSHELL_BOOT_NONCE" not in env

    def test_reparse_ancestor_boundary_cross_volume_staging_and_log_dir(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ):
        # Ancestor symlink ABOVE authorized root must not block root itself or child files
        real_parent = tmp_path / "real_storage"
        real_parent.mkdir()
        auth_root = real_parent / "project_docs"
        auth_root.mkdir()
        (auth_root / "doc.txt").write_text("ok", encoding="utf-8")

        outer_link = tmp_path / "linked_parent"
        try:
            outer_link.symlink_to(real_parent, target_is_directory=True)
        except OSError:
            outer_link = None

        if outer_link is not None:
            auth_via_link = outer_link / "project_docs"
            # Authorized root explicitly rooted inside outer_link
            confined = assert_directory_confined(
                auth_via_link,
                authorized_roots=[auth_via_link],
            )
            assert confined == auth_via_link.resolve()

        # Cross-volume LanceDB staging directory uses target_lance.parent
        legacy_dir = tmp_path / "legacy"
        legacy_dir.mkdir()
        (legacy_dir / ".ragshell" / "lancedb").mkdir(parents=True)
        (legacy_dir / ".ragshell" / "lancedb" / "idx.dat").write_bytes(b"1234")
        target_data = tmp_path / "appdata"
        target_lance = tmp_path / "external_drive" / "custom_lancedb"
        monkeypatch.setenv("RAGSHELL_DATA_DIR", str(target_data))
        monkeypatch.setenv("RAGSHELL_LANCEDB_URI", str(target_lance))
        monkeypatch.chdir(legacy_dir)

        mig = migrate_legacy_data_if_needed(
            target_db_path=target_data / "ragshell.db",
            target_lancedb_uri=target_lance,
            legacy_db_path=legacy_dir / "ragshell.db",
            legacy_lancedb_uri=legacy_dir / ".ragshell" / "lancedb",
        )
        assert mig["lancedb_migrated"] is True
        assert (target_lance / "idx.dat").read_bytes() == b"1234"

        # RAGSHELL_LOG_DIR honored by resolve_runtime_paths + configure_logging + uvicorn loggers
        custom_logs = tmp_path / "custom_log_dir"
        monkeypatch.setenv("RAGSHELL_LOG_DIR", str(custom_logs))
        paths = resolve_runtime_paths()
        assert paths.log_dir == custom_logs
        log_file = configure_logging(log_dir=paths.log_dir)
        assert log_file.parent == custom_logs.resolve()

        uv_logger = logging.getLogger("uvicorn.access")
        try:
            uv_logger.info(
                '%s - "%s %s HTTP/%s" %d',
                "127.0.0.1",
                "GET",
                "/health?api_key=secret-uvicorn-token-123",
                "1.1",
                200,
            )
            uv_logger.info("127.0.0.1 - GET /health Bearer secret-uvicorn-bearer-456")
            for h in list(uv_logger.handlers) + list(logging.getLogger().handlers):
                h.flush()
            text = log_file.read_text(encoding="utf-8")
            assert "secret-uvicorn-token-123" not in text
            assert "secret-uvicorn-bearer-456" not in text
            assert "REDACTED" in text
            assert text.count("GET /health") == 2
        finally:
            for lgr in (
                logging.getLogger(),
                logging.getLogger("uvicorn"),
                logging.getLogger("uvicorn.access"),
                logging.getLogger("uvicorn.error"),
            ):
                for h in list(lgr.handlers):
                    if isinstance(h, logging.handlers.RotatingFileHandler):
                        lgr.removeHandler(h)
                        h.close()

    def test_workspace_data_root_consistent_between_trust_check_and_loader(self):
        g = {
            "id": "ws-data",
            "nodes": [{"id": "f", "type": "folder_loader", "config": {"folder_path": "./data"}}],
            "edges": [],
        }
        store = RunStore(":memory:")
        try:
            risks = find_graph_security_risks(
                g, builtin_node_ids=frozenset({"folder_loader"}), store=store
            )
            assert risks == []
        finally:
            store.close()

    def test_cors_preflight_allows_app_bundle_and_localhost_dev_and_blocks_untrusted_origins(self):
        store = RunStore(":memory:")
        reg = NodeRegistry()
        register_stub_nodes(reg)
        app = create_app(store=store, registry=reg, auth_token="tok", main_secret="msec")
        with TestClient(app) as client:
            for allowed_origin in ("app://bundle", "http://localhost:5173"):
                pre = client.options(
                    "/nodes",
                    headers={
                        "Host": "127.0.0.1:55988",
                        "Origin": allowed_origin,
                        "Access-Control-Request-Method": "GET",
                        "Access-Control-Request-Headers": "authorization, content-type",
                    },
                )
                assert pre.status_code == 204
                assert pre.headers.get("access-control-allow-origin") == allowed_origin
                allowed_hdrs = pre.headers.get("access-control-allow-headers", "").lower()
                assert "x-ragshell-main-secret" not in allowed_hdrs

                get_res = client.get(
                    "/nodes",
                    headers={
                        "Host": "127.0.0.1:55988",
                        "Origin": allowed_origin,
                        "Authorization": "Bearer tok",
                    },
                )
                assert get_res.status_code == 200
                assert get_res.headers.get("access-control-allow-origin") == allowed_origin

            for bad_origin in ("https://evil.example", "null", "file://"):
                bad_pre = client.options(
                    "/nodes",
                    headers={
                        "Host": "127.0.0.1:55988",
                        "Origin": bad_origin,
                    },
                )
                assert bad_pre.status_code == 403
                assert "access-control-allow-origin" not in bad_pre.headers

                bad_get = client.get(
                    "/nodes",
                    headers={
                        "Host": "127.0.0.1:55988",
                        "Origin": bad_origin,
                        "Authorization": "Bearer tok",
                    },
                )
                assert bad_get.status_code == 403
                assert "access-control-allow-origin" not in bad_get.headers
        store.close()
