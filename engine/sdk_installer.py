"""Bundled Ragshell SDK locator, venv detector, and opt-in installer.

Never installs into external user environments without explicit user consent,
and resolves the SDK from Ragshell's own package/app resources rather than the
wrapped target repository.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path


def compute_worker_command_hash(
    command: list[str],
    cwd: str | None,
    secret_refs: list[str],
    *,
    env_passthrough: list[str] | None = None,
    allow_proxy_env: bool = False,
) -> str:
    """Hash the worker launch command, working directory, env passthrough, and secret bindings.

    Note: This hash protects against launch-command/env tampering across saved/imported
    workflows; it intentionally does not hash external Python source files inside
    the wrapped repository.
    """
    payload = json.dumps(
        {
            "command": list(command),
            "cwd": cwd or "",
            "secret_refs": sorted(str(r) for r in secret_refs),
            "env_passthrough": sorted(
                str(v).strip() for v in (env_passthrough or []) if str(v).strip()
            ),
            "allow_proxy_env": bool(allow_proxy_env),
        },
        sort_keys=True,
        separators=(",", ":"),
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def find_bundled_sdk_source() -> Path:
    """Locate Ragshell's bundled prebuilt ``ragshell_sdk-*.whl`` (or dev package fallback)."""
    env_override = os.environ.get("RAGSHELL_SDK_PATH", "").strip()
    if env_override:
        p = Path(env_override).expanduser().resolve()
        if p.exists():
            if p.is_dir():
                wheels = sorted(p.glob("ragshell_sdk-*.whl"), reverse=True)
                if wheels:
                    return wheels[0]
                dist_wheels = sorted((p / "dist").glob("ragshell_sdk-*.whl"), reverse=True)
                if dist_wheels:
                    return dist_wheels[0]
            return p

    engine_assets = (Path(__file__).resolve().parent / "assets").resolve()
    if engine_assets.is_dir():
        wheels = sorted(engine_assets.glob("ragshell_sdk-*.whl"), reverse=True)
        if wheels:
            return wheels[0]

    repo_sdk = (Path(__file__).resolve().parent.parent / "sdk-python").resolve()
    dist_dir = repo_sdk / "dist"
    if dist_dir.is_dir():
        wheels = sorted(dist_dir.glob("ragshell_sdk-*.whl"), reverse=True)
        if wheels:
            return wheels[0]

    # Packaged Electron resource fallback (next to sys.executable only; never untrusted CWD)
    base = Path(sys.executable).resolve().parent
    for candidate in (
        base / "resources" / "assets",
        base / "resources" / "sdk-python",
        base.parent / "sdk-python",
    ):
        if candidate.is_dir():
            direct = sorted(candidate.glob("ragshell_sdk-*.whl"), reverse=True)
            if direct:
                return direct[0]
            c_dist = candidate / "dist"
            if c_dist.is_dir():
                wheels = sorted(c_dist.glob("ragshell_sdk-*.whl"), reverse=True)
                if wheels:
                    return wheels[0]

    if repo_sdk.is_dir() and os.environ.get("RAGSHELL_SDK_ALLOW_SOURCE") == "1":
        return repo_sdk

    raise FileNotFoundError(
        "Prebuilt ragshell_sdk wheel not found in engine/assets or sdk-python/dist. "
        "Set RAGSHELL_SDK_PATH if custom packaged."
    )


def detect_repo_python(repo_path: Path) -> Path | None:
    """Detect Python interpreter inside common local virtualenvs of *repo_path*."""
    candidates = [
        repo_path / ".venv" / "Scripts" / "python.exe",
        repo_path / "venv" / "Scripts" / "python.exe",
        repo_path / ".venv" / "bin" / "python",
        repo_path / "venv" / "bin" / "python",
    ]
    for cand in candidates:
        if cand.is_file():
            return cand
    return None


def _candidate_site_packages(python_exe: Path) -> list[Path]:
    """Locate site-packages directories for *python_exe* without spawning Python."""
    venv_root = python_exe.parent.parent
    dirs: list[Path] = []
    for cand in (
        venv_root / "Lib" / "site-packages",
        venv_root / "site-packages",
    ):
        if cand.is_dir():
            dirs.append(cand)
    lib_dir = venv_root / "lib"
    if lib_dir.is_dir():
        for sp in sorted(lib_dir.glob("python*/site-packages")):
            if sp.is_dir():
                dirs.append(sp)
    return dirs


def _dir_has_sdk(sp_dir: Path) -> bool:
    if (sp_dir / "ragshell_sdk" / "__init__.py").is_file():
        return True
    if any(sp_dir.glob("ragshell_sdk-*.dist-info")):
        return True
    if any(sp_dir.glob("ragshell_sdk*.egg-info")):
        return True
    return False


def probe_sdk_on_disk(python_exe: Path) -> bool:
    """Inspect *python_exe*'s venv site-packages on disk cleanly (zero code execution)."""
    for sp in _candidate_site_packages(python_exe):
        if _dir_has_sdk(sp):
            return True
        # Inspect static path entries in .pth files (strictly skip executable 'import' lines)
        for pth_file in sp.glob("*.pth"):
            try:
                lines = pth_file.read_text(encoding="utf-8", errors="ignore").splitlines()
            except OSError:
                continue
            for raw in lines:
                line = raw.strip()
                if not line or line.startswith(("#", "import ", "import\t")):
                    continue
                target = Path(line) if Path(line).is_absolute() else (sp / line)
                try:
                    if target.is_dir() and _dir_has_sdk(target):
                        return True
                except OSError:
                    continue
    return False


def resolve_uv_binary() -> str | None:
    """Resolve ``uv`` from PATH entries excluding CWD / relative entries."""
    cwd_norm = os.path.normcase(os.path.abspath(os.getcwd()))
    raw_path = os.environ.get("PATH", "")
    safe_dirs: list[str] = []
    for entry in raw_path.split(os.pathsep):
        clean = entry.strip()
        if not clean or clean == "." or not os.path.isabs(clean):
            continue
        if os.path.normcase(os.path.abspath(clean)) == cwd_norm:
            continue
        safe_dirs.append(clean)
    if not safe_dirs:
        return None
    found = shutil.which("uv", path=os.pathsep.join(safe_dirs))
    return str(Path(found).resolve()) if found else None


def format_sdk_install_command(python_exe: Path, *, uv_bin: str | None = None) -> list[str]:
    """Return the exact CLI command used to install Ragshell's prebuilt SDK wheel."""
    sdk_source = find_bundled_sdk_source()
    resolved_uv = uv_bin if uv_bin is not None else resolve_uv_binary()
    if resolved_uv:
        return [
            resolved_uv,
            "pip",
            "install",
            "--python",
            str(python_exe),
            "--no-deps",
            str(sdk_source),
        ]
    return [
        str(python_exe),
        "-m",
        "pip",
        "install",
        "--no-deps",
        "--no-build-isolation",
        str(sdk_source),
    ]


def install_bundled_sdk(
    python_exe: Path,
    *,
    expected_command: list[str] | None = None,
) -> tuple[bool, str]:
    """Install Ragshell's zero-dependency SDK into *python_exe*'s environment cleanly."""
    from engine.security import build_sandboxed_child_env

    cmd = format_sdk_install_command(python_exe)
    if expected_command is not None and list(expected_command) != list(cmd):
        return (
            False,
            "SDK install command changed after consent preview; aborting installation.",
        )
    safe_env = build_sandboxed_child_env(allow_proxy_env=False)
    try:
        proc = subprocess.run(
            cmd,
            env=safe_env,
            capture_output=True,
            text=True,
            timeout=120,
            check=False,
        )
    except Exception as exc:
        return False, f"Failed running SDK installer ({' '.join(cmd)}): {exc}"

    output = ((proc.stdout or "") + "\n" + (proc.stderr or "")).strip()
    if proc.returncode != 0:
        return False, f"SDK installation failed ({proc.returncode}): {output}"
    return True, output or f"Installed bundled ragshell-sdk via: {' '.join(cmd)}"


_SCAFFOLD_TEMPLATE = '''"""Ragshell isolated adapter node entrypoint."""

from __future__ import annotations

from ragshell_sdk import PortSpec, node, serve_node


@node(
    id="{node_id}",
    category="wrapper",
    inputs=[PortSpec(name="query", type="Query", required=True)],
    outputs=[
        PortSpec(name="answer", type="Answer", required=False),
        PortSpec(name="context", type="Context", required=False),
    ],
    cacheable=False,
)
def run_wrapped_rag(inputs: dict, config: dict, ctx) -> dict:
    """Adapt this repository's RAG function to Ragshell's typed port contract."""
    query = str(inputs.get("query", ""))
    ctx.progress("Running wrapped repository RAG pipeline...")
    # Replace this stub with your repo's real retrieval / generation call:
    return {{
        "answer": f"Wrapped response for: {{query}}",
        "context": [],
    }}


if __name__ == "__main__":
    serve_node(run_wrapped_rag)
'''


def scaffold_worker_file(
    repo_path: Path,
    *,
    filename: str = "ragshell_node.py",
    node_id: str | None = None,
    overwrite: bool = False,
) -> tuple[Path, bool]:
    """Create a starter ``ragshell_node.py`` inside *repo_path* safely.

    Returns ``(target_path, created)`` where *created* is False if the file
    already existed and *overwrite* was False.
    """
    clean_name = Path(filename.strip()).name.lstrip(".")
    if not clean_name:
        clean_name = "ragshell_node.py"
    if not clean_name.endswith(".py"):
        clean_name = f"{clean_name}.py"
    target = (repo_path / clean_name).resolve()
    repo_resolved = repo_path.resolve()
    if repo_resolved not in target.parents or target == repo_resolved:
        raise ValueError("Scaffold filename escapes target repository path")
    if target.exists() and not overwrite:
        return target, False

    raw_id = (
        node_id or f"wrapped_{repo_resolved.name.lower().replace('-', '_').replace(' ', '_')}"
    ).strip()
    safe_id = re.sub(r"[^A-Za-z0-9_.-]+", "_", raw_id).strip("_") or "wrapped_rag_node"
    rendered = _SCAFFOLD_TEMPLATE.replace('id="{node_id}"', f"id={json.dumps(safe_id)}")
    target.write_text(rendered, encoding="utf-8")
    return target, True
