"""Document loader nodes — load local files and folders (PDF, text, Markdown).

Strictly adheres to D8 (no LangChain/LangGraph imports).
"""

from __future__ import annotations

import asyncio
import os
from pathlib import Path
from typing import Any

from pydantic import BaseModel, Field

from engine.contracts import Document, PortType
from engine.events import RunEvent, RunEventType
from engine.manifest import NodeCategory, NodeManifest, PortDef
from engine.registry import RunContext
from engine.security import (
    assert_directory_confined,
    collect_authorized_roots,
    hash_file_digest,
    is_path_within_roots,
    open_confined_file,
    reject_reparse_or_symlink,
)


class FolderLoaderConfig(BaseModel):
    """Configuration for folder loader node."""

    folder_path: str = Field(
        "./data",
        description="Path to folder containing documents",
        json_schema_extra={"format": "directory"},
    )
    glob_pattern: str = Field("*", description="Glob pattern to match files")
    recursive: bool = Field(True, description="Whether to scan recursively")
    include_extensions: list[str] = Field(
        default=[".pdf", ".txt", ".md", ".markdown", ".json", ".csv"],
        description="Allowed file extensions",
    )
    max_file_bytes: int = Field(
        default=52_428_800,
        ge=1024,
        le=524_288_000,
        description="Maximum size per file in bytes before failing (default 50 MiB)",
    )
    max_files: int = Field(
        default=500,
        ge=1,
        le=10_000,
        description="Maximum matching files processed per folder load",
    )
    max_total_bytes: int = Field(
        default=209_715_200,
        ge=1024,
        le=2_147_483_648,
        description="Cumulative byte budget across loaded files in a folder (default 200 MiB)",
    )


class FileLoaderConfig(BaseModel):
    """Configuration for single file loader node."""

    file_path: str = Field(
        "./data/document.pdf",
        description="Path to document file",
        json_schema_extra={
            "format": "file",
            "filters": [
                {
                    "name": "Documents",
                    "extensions": ["pdf", "txt", "md", "markdown", "json", "csv"],
                },
                {"name": "All Files", "extensions": ["*"]},
            ],
        },
    )
    max_file_bytes: int = Field(
        default=52_428_800,
        ge=1024,
        le=524_288_000,
        description="Maximum size per file in bytes before failing (default 50 MiB)",
    )


_MAX_PDF_PAGES = 500
_MAX_PDF_TEXT_CHARS = 20_000_000


def _read_confined_documents(
    file_path: Path,
    *,
    authorized_roots: list[Path],
    max_file_bytes: int,
) -> tuple[list[Document], int]:
    """Open, handle-verify, pre-size-check, hash, and decode a document without TOCTOU."""
    fh, final_path, verified_size = open_confined_file(
        file_path,
        authorized_roots=authorized_roots,
        max_file_bytes=max_file_bytes,
    )
    with fh:
        asset_hash = hash_file_digest(fh, hex_len=16)
        fh.seek(0)
        ext = final_path.suffix.lower()

        if ext == ".pdf":
            from pypdf import PdfReader

            reader = PdfReader(fh)
            docs: list[Document] = []
            total_pages = len(reader.pages)
            if total_pages > _MAX_PDF_PAGES:
                raise ValueError(f"PDF has {total_pages} pages; exceeds limit of {_MAX_PDF_PAGES}")
            total_chars = 0
            for page_idx, page in enumerate(reader.pages):
                text = page.extract_text() or ""
                if not text.strip():
                    continue
                total_chars += len(text)
                if total_chars > _MAX_PDF_TEXT_CHARS:
                    raise ValueError(
                        f"Extracted PDF text exceeds limit of {_MAX_PDF_TEXT_CHARS} characters"
                    )
                doc_id = f"{asset_hash}_p{page_idx + 1}"
                docs.append(
                    Document(
                        id=doc_id,
                        text=text.strip(),
                        source=str(final_path),
                        metadata={
                            "file_name": final_path.name,
                            "extension": ext,
                            "page": page_idx + 1,
                            "total_pages": total_pages,
                            "asset_id": asset_hash,
                        },
                    )
                )
            return docs, verified_size

        raw_bytes = fh.read()
        try:
            content = raw_bytes.decode("utf-8")
        except UnicodeDecodeError:
            content = raw_bytes.decode("latin-1", errors="replace")
        finally:
            # Release raw byte buffer before stripping/building Document copy (cuts peak RAM ~33%).
            del raw_bytes

        stripped = content.strip()
        del content
        if not stripped:
            return [], verified_size
        doc = Document(
            id=f"{asset_hash}_1",
            text=stripped,
            source=str(final_path),
            metadata={
                "file_name": final_path.name,
                "extension": ext,
                "asset_id": asset_hash,
            },
        )
        return [doc], verified_size


# ---------------------------------------------------------------------------
# Folder Loader Node
# ---------------------------------------------------------------------------

FOLDER_LOADER_MANIFEST = NodeManifest(
    id="folder_loader",
    category=NodeCategory.LOADER,
    inputs=[],
    outputs=[PortDef(name="documents", type=PortType.DOCUMENTS)],
    config_schema=FolderLoaderConfig.model_json_schema(),
    capabilities=["pdf", "markdown", "text", "batch"],
    cacheable=False,
)


def _load_folder_sync(
    cfg: FolderLoaderConfig,
    roots: list[Path],
) -> tuple[list[dict[str, Any]], list[str]]:
    folder = assert_directory_confined(cfg.folder_path, authorized_roots=roots)

    allowed_exts = {ext.lower() for ext in cfg.include_extensions}
    pattern = cfg.glob_pattern if cfg.glob_pattern else "*"
    if ".." in pattern or pattern.startswith(("/", "\\")) or ":" in pattern:
        raise ValueError(f"Unsafe glob_pattern: {pattern!r}")

    candidates: list[Path] = []
    if cfg.recursive:
        for dirpath, dirnames, filenames in os.walk(folder, followlinks=False):
            # Prune any symlink/junction subdirectories cleanly so os.walk never escapes roots
            kept_dirs: list[str] = []
            for dname in sorted(dirnames):
                dpath = Path(dirpath) / dname
                try:
                    reject_reparse_or_symlink(dpath, check_ancestors_within=roots)
                except PermissionError:
                    continue
                if is_path_within_roots(dpath.resolve(strict=False), roots):
                    kept_dirs.append(dname)
            dirnames[:] = kept_dirs

            for fname in sorted(filenames):
                fpath = Path(dirpath) / fname
                try:
                    reject_reparse_or_symlink(fpath, check_ancestors_within=roots)
                except PermissionError:
                    continue
                if not fpath.match(pattern):
                    continue
                if not allowed_exts or fpath.suffix.lower() in allowed_exts:
                    candidates.append(fpath)
    else:
        for f in sorted(folder.glob(pattern)):
            try:
                reject_reparse_or_symlink(f, check_ancestors_within=roots)
                if not f.is_file():
                    continue
            except PermissionError:
                continue
            if not allowed_exts or f.suffix.lower() in allowed_exts:
                candidates.append(f)

    emitted_warnings: list[str] = []
    if len(candidates) > cfg.max_files:
        emitted_warnings.append(
            f"Folder {cfg.folder_path!r} matched {len(candidates)} files; "
            f"capped at max_files={cfg.max_files}."
        )
        candidates = candidates[: cfg.max_files]

    all_docs: list[dict[str, Any]] = []
    load_errors: list[str] = []
    cumulative_bytes = 0
    for f in candidates:
        try:
            st_size = os.lstat(f).st_size
            if cumulative_bytes + st_size > cfg.max_total_bytes:
                emitted_warnings.append(
                    f"Folder {cfg.folder_path!r} reached max_total_bytes="
                    f"{cfg.max_total_bytes}; skipped remaining files starting at {f.name}."
                )
                break
            loaded, verified_size = _read_confined_documents(
                f,
                authorized_roots=roots,
                max_file_bytes=cfg.max_file_bytes,
            )
            cumulative_bytes += verified_size
            all_docs.extend(d.model_dump() for d in loaded)
        except Exception as exc:
            msg = f"{f.name}: {exc}"
            load_errors.append(msg)
            emitted_warnings.append(msg)

    if candidates and not all_docs and load_errors:
        raise RuntimeError(
            f"Failed to load documents from {cfg.folder_path!r}: {'; '.join(load_errors[:5])}"
        )

    return all_docs, emitted_warnings


async def run_folder_loader(
    inputs: dict[str, Any],
    config: dict[str, Any],
    ctx: RunContext,
) -> dict[str, Any]:
    cfg = FolderLoaderConfig(**config)
    roots = collect_authorized_roots(ctx.store)
    all_docs, warnings = await asyncio.to_thread(_load_folder_sync, cfg, roots)
    for msg in warnings:
        ctx.emit(
            RunEvent(
                type=RunEventType.PROGRESS,
                node_id=ctx.node_id,
                data={"warning": msg},
            )
        )
    return {"documents": all_docs}


# ---------------------------------------------------------------------------
# File Loader Node
# ---------------------------------------------------------------------------

FILE_LOADER_MANIFEST = NodeManifest(
    id="file_loader",
    category=NodeCategory.LOADER,
    inputs=[],
    outputs=[PortDef(name="documents", type=PortType.DOCUMENTS)],
    config_schema=FileLoaderConfig.model_json_schema(),
    capabilities=["pdf", "markdown", "text"],
    cacheable=False,
)


def _load_file_sync(cfg: FileLoaderConfig, roots: list[Path]) -> list[dict[str, Any]]:
    docs, _verified_size = _read_confined_documents(
        Path(cfg.file_path),
        authorized_roots=roots,
        max_file_bytes=cfg.max_file_bytes,
    )
    return [d.model_dump() for d in docs]


async def run_file_loader(
    inputs: dict[str, Any],
    config: dict[str, Any],
    ctx: RunContext,
) -> dict[str, Any]:
    cfg = FileLoaderConfig(**config)
    roots = collect_authorized_roots(ctx.store)
    return {"documents": await asyncio.to_thread(_load_file_sync, cfg, roots)}
