"""TDD tests for Batch 1c: shared Windows-venv-tested sandboxed child env allowlist."""

from __future__ import annotations

import shutil
import subprocess
import sys
from pathlib import Path

import pytest

from engine.registry import RunContext
from engine.sdk_installer import compute_worker_command_hash
from engine.security import build_sandboxed_child_env
from engine.store import RunStore
from engine.worker import WorkerManager, build_worker_env
from nodes.code_node import build_scrubbed_env, code_node_run

SDK_ROOT = Path(__file__).resolve().parent.parent / "sdk-python"


def test_shared_allowlist_covers_windows_venv_keys_and_strips_leaks(monkeypatch):
    monkeypatch.setenv("APPDATA", "C:\\Users\\test\\AppData\\Roaming")
    monkeypatch.setenv("LOCALAPPDATA", "C:\\Users\\test\\AppData\\Local")
    monkeypatch.setenv("SYSTEMDRIVE", "C:")
    monkeypatch.setenv("PROGRAMDATA", "C:\\ProgramData")
    monkeypatch.setenv("NUMBER_OF_PROCESSORS", "8")
    monkeypatch.setenv("LC_CTYPE", "en_US.UTF-8")
    monkeypatch.setenv("VIRTUAL_ENV", "/fake/parent/.venv")
    monkeypatch.setenv("OPENAI_API_KEY", "sk-parent-secret")
    monkeypatch.setenv("RAGSHELL_MAIN_SECRET", "main-secret")
    monkeypatch.setenv("RANDOM_DOTENV_SECRET_ISH", "dotenv-leak")
    monkeypatch.setenv("RANDOM_UNALLOWLISTED", "should-not-leak")
    monkeypatch.setenv("HTTPS_PROXY", "http://corp-proxy:8080")
    monkeypatch.setenv("CUDA_VISIBLE_DEVICES", "0,1")
    monkeypatch.setenv("HF_HOME", "/cache/hf")

    env = build_sandboxed_child_env()
    assert env["APPDATA"] == "C:\\Users\\test\\AppData\\Roaming"
    assert env["LOCALAPPDATA"] == "C:\\Users\\test\\AppData\\Local"
    assert env["SYSTEMDRIVE"] == "C:"
    assert env["PROGRAMDATA"] == "C:\\ProgramData"
    assert env["NUMBER_OF_PROCESSORS"] == "8"
    assert env["LC_CTYPE"] == "en_US.UTF-8"

    for blocked in (
        "VIRTUAL_ENV",
        "OPENAI_API_KEY",
        "RAGSHELL_MAIN_SECRET",
        "RANDOM_DOTENV_SECRET_ISH",
        "RANDOM_UNALLOWLISTED",
        "HTTPS_PROXY",
        "CUDA_VISIBLE_DEVICES",
        "HF_HOME",
    ):
        assert blocked not in env

    # Proxy env & env_passthrough opt-ins work cleanly while blocking secret patterns
    env_opt = build_sandboxed_child_env(
        allow_proxy_env=True,
        env_passthrough=["CUDA_*", "HF_HOME", "OPENAI_API_KEY"],
    )
    assert env_opt["HTTPS_PROXY"] == "http://corp-proxy:8080"
    assert env_opt["CUDA_VISIBLE_DEVICES"] == "0,1"
    assert env_opt["HF_HOME"] == "/cache/hf"
    assert "OPENAI_API_KEY" not in env_opt

    # code_node & worker both reuse the centralized allowlist
    code_env = build_scrubbed_env()
    assert code_env["PYTHONNOUSERSITE"] == "1"
    assert "RANDOM_UNALLOWLISTED" not in code_env
    assert "VIRTUAL_ENV" not in code_env

    w_env = build_worker_env(
        worker_token="wtok",
        port_env=0,
        env_passthrough=["HF_HOME"],
        allow_proxy_env=False,
    )
    assert w_env["RAGSHELL_WORKER_TOKEN"] == "wtok"
    assert w_env["HF_HOME"] == "/cache/hf"
    assert "RANDOM_UNALLOWLISTED" not in w_env
    assert "HTTPS_PROXY" not in w_env
    assert "VIRTUAL_ENV" not in w_env


def test_command_hash_and_store_include_env_passthrough_and_proxy(tmp_path: Path):
    h1 = compute_worker_command_hash(["python", "w.py"], None, [])
    h2 = compute_worker_command_hash(["python", "w.py"], None, [], env_passthrough=["CUDA_*"])
    h3 = compute_worker_command_hash(
        ["python", "w.py"], None, [], env_passthrough=["CUDA_*"], allow_proxy_env=True
    )
    assert len({h1, h2, h3}) == 3

    store = RunStore(tmp_path / "workers_env.db")
    saved = store.save_wrapped_worker(
        worker_id="w_env",
        name="Env Worker",
        repo_path=str(tmp_path),
        command=["python", "w.py"],
        cwd=str(tmp_path),
        secret_refs=[],
        env_passthrough=["HF_HOME"],
        allow_proxy_env=True,
        manifest={"id": "w_env", "category": "io", "inputs": [], "outputs": []},
        command_hash=h3,
        approved_hash=h3,
    )
    assert saved["env_passthrough"] == ["HF_HOME"]
    assert saved["allow_proxy_env"] is True
    store.close()


@pytest.mark.asyncio
async def test_real_venv_worker_and_code_node_run_with_allowlist(tmp_path: Path, monkeypatch):
    repo = tmp_path / "venv_worker_repo"
    repo.mkdir()
    venv_dir = repo / ".venv"
    uv_bin = shutil.which("uv")
    if uv_bin:
        subprocess.run(
            [uv_bin, "venv", str(venv_dir), "--python", sys.executable],
            check=True,
            capture_output=True,
            text=True,
        )
    else:
        subprocess.run([sys.executable, "-m", "venv", str(venv_dir)], check=True)

    venv_py = (
        venv_dir / "Scripts" / "python.exe"
        if sys.platform == "win32"
        else venv_dir / "bin" / "python"
    )
    assert venv_py.is_file()

    (repo / "ragshell_node.py").write_text(
        f"""
import os, ssl, sys, urllib.request, encodings
sys.path.insert(0, {str(SDK_ROOT)!r})
from ragshell_sdk import PortSpec, node, serve_node

@node(
    id="env_probe_worker",
    inputs=[PortSpec("query", "Query")],
    outputs=[PortSpec("answer", "Answer")],
)
def run_probe(inputs, config, ctx):
    return {{
        "answer": {{
            "prefix": sys.prefix,
            "ssl": bool(ssl.OPENSSL_VERSION),
            "urllib": hasattr(urllib.request, "urlopen"),
            "encodings": bool(encodings.aliases.aliases),
            "openai_key": os.environ.get("OPENAI_API_KEY"),
            "main_secret": os.environ.get("RAGSHELL_MAIN_SECRET"),
            "random_dotenv": os.environ.get("RANDOM_UNALLOWLISTED"),
            "parent_venv": os.environ.get("VIRTUAL_ENV"),
            "https_proxy": os.environ.get("HTTPS_PROXY"),
            "cuda": os.environ.get("CUDA_VISIBLE_DEVICES"),
            "explicit_secret": os.environ.get("WORKER_BOUND_KEY"),
        }}
    }}

if __name__ == "__main__":
    serve_node(run_probe)
""",
        encoding="utf-8",
    )

    monkeypatch.setenv("VIRTUAL_ENV", str(tmp_path / "wrong_parent_venv"))
    monkeypatch.setenv("OPENAI_API_KEY", "sk-leak-check")
    monkeypatch.setenv("RAGSHELL_MAIN_SECRET", "main-leak-check")
    monkeypatch.setenv("RANDOM_UNALLOWLISTED", "dotenv-leak-check")
    monkeypatch.setenv("HTTPS_PROXY", "http://127.0.0.1:9999")
    monkeypatch.setenv("CUDA_VISIBLE_DEVICES", "0")

    wm = WorkerManager()
    try:
        await wm.start_worker(
            "env_probe_worker",
            [str(venv_py), str(repo / "ragshell_node.py"), "--port", "0"],
            cwd=repo,
            extra_env={"WORKER_BOUND_KEY": "explicit-only-42"},
            env_passthrough=["CUDA_*"],
            allow_proxy_env=False,
        )
        res = await wm.call_worker(
            "env_probe_worker",
            inputs={"query": "check"},
            config={},
            run_id="r-env",
            node_id="w1",
            emit=lambda _: None,
        )
        ans = res["answer"]
        assert Path(ans["prefix"]).resolve() == venv_dir.resolve()
        assert ans["ssl"] is True
        assert ans["urllib"] is True
        assert ans["encodings"] is True
        assert ans["openai_key"] is None
        assert ans["main_secret"] is None
        assert ans["random_dotenv"] is None
        assert ans["parent_venv"] is None
        assert ans["https_proxy"] is None
        assert ans["cuda"] == "0"
        assert ans["explicit_secret"] == "explicit-only-42"
    finally:
        wm.stop_all()

    # Also verify code_node executes cleanly with scrubbed child env
    ctx = RunContext(run_id="r-code", node_id="c1", emit=lambda _: None)
    code_out = await code_node_run(
        {"query": "hi"},
        {
            "code": (
                "import os, ssl\n"
                "def run(inputs, config):\n"
                "    return {'answer': str({'ssl': bool(ssl.OPENSSL_VERSION), "
                "'leak': os.environ.get('RANDOM_UNALLOWLISTED'), "
                "'venv': os.environ.get('VIRTUAL_ENV')})}\n"
            )
        },
        ctx,
    )
    assert "'leak': None" in code_out["answer"]
    assert "'venv': None" in code_out["answer"]
