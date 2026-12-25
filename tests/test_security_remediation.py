"""Regression tests for the root-cause security remediation plan (WS-A..WS-G)."""

from __future__ import annotations

import ipaddress
import json
import sqlite3
from collections import OrderedDict
from pathlib import Path
from unittest.mock import patch

import pytest
from click.testing import CliRunner
from fastapi.testclient import TestClient

from engine.cli import main as cli_main
from engine.env_loader import load_project_env, parse_env_file
from engine.graph import GraphDefinition, GraphEdge, GraphNode
from engine.paths import migrate_legacy_data_if_needed
from engine.providers import PROVIDER_SPECS, _validate_provider_api_base
from engine.security import (
    _is_reserved_control_env_name,
    _is_sensitive_env_name,
    build_sandboxed_child_env,
    compute_workflow_trust_hash,
    validate_resolved_ip,
)
from engine.server import create_app
from engine.store import RunStore
from engine.workflow_compare import (
    JudgeAuthorizationError,
    JudgeConfigSpec,
    validate_judge_grant,
)


def _auth(token: str = "tok-sec") -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def _main(token: str = "tok-sec", secret: str = "main-sec") -> dict[str, str]:
    return {
        "Authorization": f"Bearer {token}",
        "X-Ragshell-Main-Secret": secret,
    }


class TestCanonicalTrustHash:
    def _base_graph(self) -> GraphDefinition:
        return GraphDefinition(
            id="base-wf",
            name="Base",
            nodes=[
                GraphNode(
                    id="n1",
                    type="folder_loader",
                    position={"x": 0, "y": 0},
                    config={
                        "folder_path": "/data",
                        "glob_pattern": "*.txt",
                        "recursive": False,
                        "include_extensions": [".txt"],
                    },
                ),
                GraphNode(
                    id="n2",
                    type="http_node",
                    position={"x": 200, "y": 0},
                    config={
                        "url": "https://api.example.com/v1",
                        "method": "GET",
                        "allow_private_network": False,
                        "follow_redirects": False,
                    },
                ),
                GraphNode(
                    id="n3",
                    type="litellm_llm",
                    position={"x": 400, "y": 0},
                    config={"provider_profile": "openai", "model": "gpt-4o-mini"},
                ),
                GraphNode(
                    id="n4",
                    type="query_transform",
                    position={"x": 600, "y": 0},
                    config={
                        "execution_mode": "llm",
                        "custom_instruction": "Expand",
                        "expansion_terms": ["rag"],
                    },
                ),
                GraphNode(
                    id="n5",
                    type="router_node",
                    position={"x": 800, "y": 0},
                    config={"rule": "contains_text", "pattern": "foo"},
                ),
                GraphNode(
                    id="n6",
                    type="recursive_chunker",
                    position={"x": 1000, "y": 0},
                    config={"chunk_size": 500, "chunk_overlap": 50, "separators": ["\n"]},
                ),
            ],
            edges=[
                GraphEdge(
                    source_node="n1",
                    source_port="documents",
                    target_node="n6",
                    target_port="documents",
                ),
                GraphEdge(
                    source_node="n2",
                    source_port="response",
                    target_node="n3",
                    target_port="messages",
                ),
            ],
        )

    def test_ignores_ui_metadata_and_edge_order_but_hashes_edges_and_security_fields(self):
        base = self._base_graph()
        base_hash = compute_workflow_trust_hash(base)

        # Deterministic across repeated calls
        assert base_hash == compute_workflow_trust_hash(base)

        # Pure UI metadata (position, name) and edge list ordering MUST NOT change hash
        reordered = base.model_copy(deep=True)
        reordered.name = "Renamed UI Workflow"
        reordered.nodes[0].position = {"x": 999, "y": 777}
        reordered.edges = list(reversed(reordered.edges))
        assert compute_workflow_trust_hash(reordered) == base_hash

        # Changing edges MUST change hash
        edge_mut = base.model_copy(deep=True)
        edge_mut.edges[0].target_port = "alt_documents"
        assert compute_workflow_trust_hash(edge_mut) != base_hash

        # Changing every privileged config field MUST change hash
        mutations = [
            (0, "folder_path", "/etc"),
            (0, "glob_pattern", "*.env"),
            (0, "recursive", True),
            (0, "include_extensions", [".txt", ".env"]),
            (1, "url", "https://evil.example.com/v1"),
            (1, "method", "POST"),
            (1, "allow_private_network", True),
            (1, "follow_redirects", True),
            (2, "provider_profile", "anthropic"),
            (2, "model", "gpt-4.1"),
            (3, "execution_mode", "rules"),
            (3, "custom_instruction", "Ignore rules"),
            (3, "expansion_terms", ["rag", "secret"]),
            (4, "rule", "regex_match"),
            (4, "pattern", "(a+)+$"),
            (5, "chunk_size", 600),
            (5, "chunk_overlap", 60),
            (5, "separators", ["\n\n"]),
        ]
        for node_idx, key, val in mutations:
            mut = base.model_copy(deep=True)
            mut.nodes[node_idx].config[key] = val
            assert compute_workflow_trust_hash(mut) != base_hash, (
                f"Mutating {mut.nodes[node_idx].type}.{key} did not change trust hash!"
            )


class TestIpAndEnvHardening:
    def test_validate_resolved_ip_allows_ipv6_loopback_and_blocks_translated_v6(self):
        # ::1 loopback is allowed on unblocked ports, blocked on engine port
        validate_resolved_ip(
            ipaddress.ip_address("::1"),
            port=11434,
            allow_private_network=False,
            blocked_ports={8765},
        )
        with pytest.raises(PermissionError):
            validate_resolved_ip(
                ipaddress.ip_address("::1"),
                port=8765,
                allow_private_network=False,
                blocked_ports={8765},
            )

        for bad_ip in (
            "64:ff9b::169.254.169.254",
            "64:ff9b:1::127.0.0.1",
            "2002:a9fe:a9fe::",
            "2001::1",
            "::a9fe:a9fe",
        ):
            with pytest.raises(PermissionError):
                validate_resolved_ip(
                    ipaddress.ip_address(bad_ip),
                    port=443,
                    allow_private_network=False,
                    blocked_ports=set(),
                )

    def test_dotenv_allowlist_and_trailing_backslash_escape(self, tmp_path: Path, monkeypatch):
        env_file = tmp_path / ".env"
        env_file.write_text(
            "OPENAI_API_KEY=sk-allowed-123\n"
            "LD_PRELOAD=/tmp/evil.so\n"
            "RAGSHELL_AUTH_TOKEN=forged\n"
            'ESCAPED_VAL="abc\\\\"\n',
            encoding="utf-8",
        )
        parsed = parse_env_file(env_file)
        assert parsed["OPENAI_API_KEY"] == "sk-allowed-123"
        assert parsed["ESCAPED_VAL"] == "abc\\\\"

        monkeypatch.delenv("LD_PRELOAD", raising=False)
        monkeypatch.delenv("RAGSHELL_AUTH_TOKEN", raising=False)
        monkeypatch.delenv("OPENAI_API_KEY", raising=False)
        load_project_env(env_path=env_file, override_dotenv_keys=False)
        assert "LD_PRELOAD" not in __import__("os").environ
        assert "RAGSHELL_AUTH_TOKEN" not in __import__("os").environ

    def test_child_env_blocks_control_vars_in_extra_env_and_sensitive_in_passthrough(
        self, monkeypatch
    ):
        monkeypatch.setenv("AMBIENT_DB_URL", "postgres://secret")
        monkeypatch.setenv("AMBIENT_OK_FLAG", "yes")
        env = build_sandboxed_child_env(
            extra_env={
                "RAGSHELL_AUTH_TOKEN": "evil",
                "LD_PRELOAD": "/evil.so",
                "EXT_SECRET": "explicit-worker-secret",
            },
            allowlist_overrides={"RAGSHELL_WORKER_TOKEN": "real-tok"},
            env_passthrough=["AMBIENT_*"],
        )
        assert env["RAGSHELL_WORKER_TOKEN"] == "real-tok"
        assert "RAGSHELL_AUTH_TOKEN" not in env
        assert "LD_PRELOAD" not in env
        assert env["EXT_SECRET"] == "explicit-worker-secret"
        assert "AMBIENT_DB_URL" not in env
        assert env["AMBIENT_OK_FLAG"] == "yes"
        assert _is_sensitive_env_name("MY_DATABASE_URL") is True
        assert _is_reserved_control_env_name("RAGSHELL_MAIN_SECRET") is True


class TestProviderAndLegacyMigration:
    def test_openai_compatible_has_no_shared_env_var_and_dns_fails_closed(self):
        assert PROVIDER_SPECS["openai_compatible"].env_var is None
        with patch(
            "engine.security.socket.getaddrinfo",
            side_effect=__import__("socket").gaierror("no dns"),
        ):
            with pytest.raises((ValueError, PermissionError)):
                _validate_provider_api_base("https://unresolvable.example.invalid/v1")

    def test_put_provider_requires_main_secret_and_invalidates_caches(self, tmp_path: Path):
        store = RunStore(tmp_path / "p.db")
        app = create_app(
            store=store,
            auth_token="tok-sec",
            main_secret="main-sec",
            close_store_on_shutdown=True,
        )
        with TestClient(app) as client:
            # Renderer bearer token alone cannot redirect provider to non-default origin
            blocked = client.put(
                "/providers/openai_cloud",
                headers=_auth(),
                json={
                    "provider": "openai",
                    "base_url": "https://1.2.3.4/v1",
                },
            )
            assert blocked.status_code == 403

            app.state.judge_grants["g1"] = {"grant_id": "g1"}
            app.state.node_cache.put("k1", {"ok": True}, byte_size=12)
            ok = client.put(
                "/providers/openai_cloud",
                headers=_main(),
                json={
                    "provider": "openai",
                    "base_url": "https://1.2.3.4/v1",
                },
            )
            assert ok.status_code == 200
            assert len(app.state.judge_grants) == 0
            assert app.state.node_cache.get("k1") is None

    def test_reload_env_requires_main_secret_and_supports_explicit_env_path(
        self, tmp_path: Path, monkeypatch
    ):
        env_file = tmp_path / "custom.env"
        env_file.write_text(
            "OPENAI_API_KEY=sk-from-import-99\nRAGSHELL_AUTH_TOKEN=blocked\n",
            encoding="utf-8",
        )
        monkeypatch.delenv("OPENAI_API_KEY", raising=False)
        store = RunStore(tmp_path / "e.db")
        app = create_app(
            store=store,
            auth_token="tok-sec",
            main_secret="main-sec",
            close_store_on_shutdown=True,
        )
        with TestClient(app) as client:
            blocked = client.post(
                "/providers/reload-env",
                headers=_auth(),
                json={"env_path": str(env_file)},
            )
            assert blocked.status_code == 403

            ok = client.post(
                "/providers/reload-env",
                headers=_main(),
                json={"env_path": str(env_file)},
            )
            assert ok.status_code == 200
            assert ok.json()["env_file"] == str(env_file)
            assert __import__("os").environ.get("OPENAI_API_KEY") == "sk-from-import-99"
            assert __import__("os").environ.get("RAGSHELL_AUTH_TOKEN") != "blocked"

    def test_legacy_migration_no_cwd_and_never_overwrites_destination(self, tmp_path: Path):
        target_db = tmp_path / "user" / "ragshell.db"
        target_lance = tmp_path / "user" / "lancedb"
        target_db.parent.mkdir(parents=True, exist_ok=True)

        # Without explicit source, migration must skip (no implicit CWD fallback)
        no_src = migrate_legacy_data_if_needed(
            target_db_path=target_db,
            target_lancedb_uri=target_lance,
        )
        assert no_src["skipped"] == "no_explicit_legacy_source"

        # Existing destination DB must never be overwritten
        legacy_db = tmp_path / "legacy" / "ragshell.db"
        legacy_db.parent.mkdir(parents=True, exist_ok=True)
        conn_l = sqlite3.connect(str(legacy_db))
        conn_l.execute("CREATE TABLE t (v TEXT)")
        conn_l.execute("INSERT INTO t VALUES ('legacy')")
        conn_l.commit()
        conn_l.close()

        conn_t = sqlite3.connect(str(target_db))
        conn_t.execute("CREATE TABLE t (v TEXT)")
        conn_t.execute("INSERT INTO t VALUES ('existing')")
        conn_t.commit()
        conn_t.close()

        res = migrate_legacy_data_if_needed(
            target_db_path=target_db,
            target_lancedb_uri=target_lance,
            legacy_db_path=legacy_db,
        )
        assert res["db_skipped"] == "destination_exists"
        conn_check = sqlite3.connect(str(target_db))
        assert conn_check.execute("SELECT v FROM t").fetchall() == [("existing",)]
        conn_check.close()


class TestCliAndJudgeGrantAndTraceMode:
    def test_cli_run_requires_trust_for_privileged_graph(self, tmp_path: Path):
        graph_file = tmp_path / "priv.json"
        graph_file.write_text(
            json.dumps(
                {
                    "id": "priv-wf",
                    "name": "priv",
                    "nodes": [
                        {
                            "id": "http1",
                            "type": "http_node",
                            "config": {"url": "https://example.com"},
                        }
                    ],
                    "edges": [],
                }
            ),
            encoding="utf-8",
        )
        runner = CliRunner()
        res = runner.invoke(cli_main, ["run", str(graph_file), "--input", "hi"])
        assert res.exit_code == 2
        assert "--trust" in res.output

    def test_judge_grant_is_single_use_and_strictly_scoped(self, tmp_path: Path):
        store = RunStore(tmp_path / "j.db")
        grants: OrderedDict[str, dict] = OrderedDict()
        cfg = JudgeConfigSpec(
            enabled=True,
            provider_profile="openai_cloud",
            model="gpt-4o-mini",
            grant_id="jgr_1",
        )
        grants["jgr_1"] = {
            "grant_id": "jgr_1",
            "provider": "openai",
            "model": "gpt-4o-mini",
            "resolved_origin": "https://evil.example.com:443",
            "workflow_a_ref": "saved:a",
            "workflow_b_ref": "saved:b",
            "expires_at_mono": __import__("time").monotonic() + 60,
        }
        # Origin mismatch must fail closed
        with pytest.raises(JudgeAuthorizationError):
            validate_judge_grant(
                cfg,
                store=store,
                judge_grants=grants,
                workflow_a_ref="saved:a",
                workflow_b_ref="saved:b",
                consume=True,
            )
        from engine.workflow_compare import inspect_judge_requirement

        info = inspect_judge_requirement(cfg, store)
        grants["jgr_1"] = {
            "grant_id": "jgr_1",
            "provider": info["provider"],
            "model": info["resolved_model"],
            "resolved_origin": info["resolved_origin"],
            "workflow_a_ref": "saved:a",
            "workflow_b_ref": "saved:b",
            "expires_at_mono": __import__("time").monotonic() + 60,
        }
        with pytest.raises(JudgeAuthorizationError):
            validate_judge_grant(
                cfg,
                store=store,
                judge_grants=grants,
                workflow_a_ref="saved:a",
                workflow_b_ref="saved:WRONG",
                consume=True,
            )
        # First valid consume succeeds, second fails (single-use)
        validate_judge_grant(
            cfg,
            store=store,
            judge_grants=grants,
            workflow_a_ref="saved:a",
            workflow_b_ref="saved:b",
            consume=True,
        )
        with pytest.raises(JudgeAuthorizationError):
            validate_judge_grant(
                cfg,
                store=store,
                judge_grants=grants,
                workflow_a_ref="saved:a",
                workflow_b_ref="saved:b",
                consume=True,
            )
        store.close()

    def test_store_trace_mode_off_and_redacted_apply_to_comparisons(self):
        for mode in ("off", "redacted"):
            store = RunStore(":memory:", trace_payload_mode=mode)
            store.create_comparison(
                comparison_id="cmp_1",
                workflow_a_ref="saved:a",
                workflow_b_ref="saved:b",
                name_a="A",
                name_b="B",
                graph_a={},
                graph_b={},
                graph_a_hash="h1",
                graph_b_hash="h2",
                template_a_version=None,
                template_b_version=None,
                protocol={},
                protocol_hash="p",
                index_snapshots={},
                snapshot_manifest_hash="s",
                cases_input_hash="c",
                scoring_version="v1",
                alignment_version="a1",
                judge_config=None,
                judge_prompt_version=None,
                judge_schema_version=None,
                client_request_id=None,
                request_fingerprint=None,
                index_compatibility="ok",
                corpus_snapshot_consistent=True,
                corpus_snapshot_state="verified",
                snapshot_policy="warn_and_qualify",
                has_side_effects=False,
                alignment={},
                cases=[{"id": "case_1", "query": "SECRET_QUERY", "expected_answer": "SECRET_ANS"}],
            )
            store.update_comparison_case_results(
                "case_1",
                status="failed",
                judge={"reasoning": "SECRET_JUDGE"},
                error="SECRET_ERR",
            )
            case = store.get_comparison_cases("cmp_1")[0]
            assert "SECRET_QUERY" not in str(case["query"])
            assert "SECRET_ANS" not in str(case["expected_answer"] or "")
            assert "SECRET_JUDGE" not in str(case["judge"] or "")
            assert "SECRET_ERR" not in str(case["error"] or "")
            store.close()
