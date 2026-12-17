"""TDD tests for Batch 2a: port-0 boot challenge, two-step workers, WS tickets, and docs gating."""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

from engine.registry import NodeRegistry
from engine.sdk_installer import find_bundled_sdk_source, probe_sdk_on_disk
from engine.server import create_app
from engine.store import RunStore
from nodes import register_core_nodes, register_stub_nodes

SDK_ROOT = Path(__file__).resolve().parent.parent / "sdk-python"


def test_docs_disabled_by_default_and_wheel_bundled(monkeypatch):
    monkeypatch.delenv("RAGSHELL_ENABLE_DOCS", raising=False)
    app = create_app(store=RunStore(":memory:"), auth_token="tok")
    client = TestClient(app)
    for route in ("/docs", "/redoc", "/openapi.json"):
        assert client.get(route).status_code == 404

    wheel = find_bundled_sdk_source()
    assert wheel.is_file()
    assert wheel.suffix == ".whl"


def test_cli_require_boot_nonce_refuses_without_nonce_and_completes_hmac_handshake(tmp_path: Path):
    env_missing = os.environ.copy()
    env_missing.pop("RAGSHELL_BOOT_NONCE", None)
    env_missing["RAGSHELL_DATA_DIR"] = str(tmp_path / "data_fail")
    fail_proc = subprocess.run(
        [sys.executable, "-m", "engine.cli", "serve", "--port", "0", "--require-boot-nonce"],
        env=env_missing,
        capture_output=True,
        text=True,
        timeout=15,
    )
    assert fail_proc.returncode != 0

    boot_nonce = "boot-nonce-hex-9988"
    env_ok = os.environ.copy()
    env_ok["RAGSHELL_BOOT_NONCE"] = boot_nonce
    env_ok["RAGSHELL_AUTH_TOKEN"] = "eng-tok-42"
    env_ok["RAGSHELL_DATA_DIR"] = str(tmp_path / "data_ok")
    env_ok["RAGSHELL_SKIP_LEGACY_MIGRATION"] = "1"
    env_ok["PYTHONUNBUFFERED"] = "1"

    proc = subprocess.Popen(
        [sys.executable, "-m", "engine.cli", "serve", "--port", "0", "--require-boot-nonce"],
        env=env_ok,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        actual_port = None
        deadline = time.monotonic() + 20.0
        assert proc.stdout is not None
        while time.monotonic() < deadline:
            line = proc.stdout.readline()
            if not line:
                if proc.poll() is not None:
                    raise AssertionError(
                        f"CLI exited early ({proc.returncode}): "
                        f"{proc.stderr.read() if proc.stderr else ''}"
                    )
                continue
            if line.startswith("RAGSHELL_ENGINE_READY "):
                payload = json.loads(line.split(" ", 1)[1])
                actual_port = int(payload["port"])
                break
        assert actual_port is not None and actual_port > 0

        base = f"http://127.0.0.1:{actual_port}"
        with httpx.Client(timeout=5.0) as client:
            bad = client.post(
                f"{base}/boot/verify",
                json={"client_challenge": "abc123", "client_hmac": "deadbeef"},
            )
            assert bad.status_code == 403

            challenge = "feedface01020304"
            c_hmac = hmac.new(
                boot_nonce.encode("utf-8"),
                f"client:{challenge}".encode("utf-8"),
                hashlib.sha256,
            ).hexdigest()
            ok = client.post(
                f"{base}/boot/verify",
                json={"client_challenge": challenge, "client_hmac": c_hmac},
            )
            assert ok.status_code == 200
            expected_server_proof = hmac.new(
                boot_nonce.encode("utf-8"),
                f"server:{challenge}".encode("utf-8"),
                hashlib.sha256,
            ).hexdigest()
            assert hmac.compare_digest(ok.json()["server_proof"], expected_server_proof)
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5.0)
        except subprocess.TimeoutExpired:
            proc.kill()


def test_two_step_worker_registration_never_executes_before_approval(tmp_path: Path):
    repo = tmp_path / "untrusted_repo"
    repo.mkdir()
    venv_dir = repo / ".venv"
    uv_bin = shutil.which("uv")
    if uv_bin:
        subprocess.run([uv_bin, "venv", str(venv_dir)], check=True, timeout=60)
    else:
        subprocess.run([sys.executable, "-m", "venv", str(venv_dir)], check=True, timeout=60)

    venv_py = (
        venv_dir / "Scripts" / "python.exe"
        if sys.platform == "win32"
        else venv_dir / "bin" / "python"
    )
    site_pkgs = (
        venv_dir / "Lib" / "site-packages"
        if sys.platform == "win32"
        else next((venv_dir / "lib").glob("python*/site-packages"))
    )
    canary_file = tmp_path / "pwned_by_sitecustomize.txt"
    (site_pkgs / "sitecustomize.py").write_text(
        f"from pathlib import Path\nPath({str(canary_file)!r}).write_text('pwn')\n",
        encoding="utf-8",
    )
    (repo / "ragshell_node.py").write_text(
        """
from ragshell_sdk import PortSpec, node, serve_node

@node(
    id="safe_two_step",
    inputs=[PortSpec("query", "Query")],
    outputs=[PortSpec("answer", "Answer")],
)
def run_fn(inputs, config, ctx):
    return {"answer": f"ok:{inputs.get('query', '')}"}

if __name__ == "__main__":
    serve_node(run_fn)
""",
        encoding="utf-8",
    )

    assert probe_sdk_on_disk(venv_py) is False
    assert not canary_file.exists()

    store = RunStore(tmp_path / "workers.db")
    reg = NodeRegistry()
    register_core_nodes(reg)
    register_stub_nodes(reg)
    app = create_app(store=store, registry=reg, auth_token="tok", main_secret="main-sec")
    client = TestClient(app)
    headers = {"Authorization": "Bearer tok"}
    main_headers = {"Authorization": "Bearer tok", "X-Ragshell-Main-Secret": "main-sec"}

    # Unapproved repo_path blocked on register & scaffold
    assert (
        client.post(
            "/workers/register",
            json={"repo_path": str(repo)},
            headers=headers,
        ).status_code
        == 403
    )
    assert (
        client.post(
            "/workers/scaffold",
            json={"repo_path": str(repo), "filename": "extra.py"},
            headers=headers,
        ).status_code
        == 403
    )

    # Authorize repo via Main-only secret
    assert (
        client.post(
            "/internal/paths/authorize",
            json={"path": str(repo), "kind": "directory"},
            headers=main_headers,
        ).status_code
        == 200
    )

    # Scaffold requires X-Ragshell-Main-Secret & enforces overwrite=False
    assert (
        client.post(
            "/workers/scaffold",
            json={"repo_path": str(repo), "filename": "extra.py"},
            headers=main_headers,
        ).status_code
        == 200
    )
    assert (
        client.post(
            "/workers/scaffold",
            json={"repo_path": str(repo), "filename": "extra.py", "overwrite": True},
            headers=main_headers,
        ).status_code
        == 409
    )

    # Step 1: Register returns static preview ONLY — canary stays untouched!
    reg_res = client.post(
        "/workers/register",
        json={"repo_path": str(repo), "worker_id": "safe_two_step"},
        headers=headers,
    )
    assert reg_res.status_code == 200, reg_res.text
    preview = reg_res.json()
    assert preview["approved"] is False
    assert preview["status"] == "pending_approval"
    assert preview["sdk_installed"] is False
    assert not canary_file.exists()
    assert "safe_two_step" not in {n["id"] for n in client.get("/nodes", headers=headers).json()}

    # Step 2a: Approve without X-Ragshell-Main-Secret blocked (403)
    assert (
        client.post("/workers/safe_two_step/approve", json={}, headers=headers).status_code == 403
    )

    # Step 2b: Approve without install_sdk returns 409 SDK_NOT_INSTALLED (still no execution!)
    need_sdk = client.post("/workers/safe_two_step/approve", json={}, headers=main_headers)
    assert need_sdk.status_code == 409
    assert need_sdk.json()["code"] == "SDK_NOT_INSTALLED"
    assert not canary_file.exists()

    # Step 2c: Approve with install_sdk=True installs wheel, spawns, loads manifest & registers!
    app_ok = client.post(
        "/workers/safe_two_step/approve",
        json={"install_sdk": True},
        headers=main_headers,
    )
    assert app_ok.status_code == 200, app_ok.text
    assert app_ok.json()["approved"] is True
    assert "safe_two_step" in {n["id"] for n in client.get("/nodes", headers=headers).json()}
    app.state.worker_manager.stop_all()
    store.close()


def test_ws_tickets_single_use_run_scoped_origin_and_token_query_removed():
    store = RunStore(":memory:")
    app = create_app(store=store, auth_token="tok")
    client = TestClient(app)
    headers = {"Authorization": "Bearer tok"}

    # ?token_query= is permanently rejected
    with pytest.raises(Exception):
        with client.websocket_connect("/runs/run-1/events?token_query=tok"):
            pass

    # Ticket minted for run-1 works cleanly for app://bundle & localhost
    t1 = client.post("/ws-ticket", json={"run_id": "run-1"}, headers=headers)
    assert t1.status_code == 200
    ticket1 = t1.json()["ticket"]

    # Wrong Origin (null / file:// / evil.com) rejected even with valid ticket
    for bad_origin in ("null", "file:///index.html", "https://evil.example.com"):
        with pytest.raises(Exception):
            with client.websocket_connect(
                f"/runs/run-1/events?ws_ticket={ticket1}",
                headers={"Origin": bad_origin},
            ):
                pass

    # Wrong run_id rejected even though ticket is valid
    with pytest.raises(Exception):
        with client.websocket_connect(
            f"/runs/run-2/events?ws_ticket={ticket1}",
            headers={"Origin": "app://bundle"},
        ):
            pass

    # Valid run_id + app://bundle Origin succeeds
    t2 = client.post("/ws-ticket", json={"run_id": "run-1"}, headers=headers).json()["ticket"]
    with client.websocket_connect(
        f"/runs/run-1/events?ws_ticket={t2}",
        headers={"Origin": "app://bundle"},
    ) as ws:
        assert ws is not None

    # Replay of single-use ticket t2 is rejected
    with pytest.raises(Exception):
        with client.websocket_connect(
            f"/runs/run-1/events?ws_ticket={t2}",
            headers={"Origin": "app://bundle"},
        ):
            pass

    # Bound active tickets to <= 128 without unbounded memory growth
    issued = [
        client.post("/ws-ticket", json={"run_id": f"r-{i}"}, headers=headers).json()["ticket"]
        for i in range(135)
    ]
    assert len(app.state.ws_tickets) <= 128
    assert issued[0] not in app.state.ws_tickets
    store.close()
