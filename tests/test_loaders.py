"""Tests for document loader nodes (FolderLoader, FileLoader)."""

from pathlib import Path

import pytest

from engine.registry import RunContext
from nodes.loader import (
    FILE_LOADER_MANIFEST,
    FOLDER_LOADER_MANIFEST,
    run_file_loader,
    run_folder_loader,
)


def make_sample_pdf(text: str) -> bytes:
    lines = [
        b"%PDF-1.4",
        b"1 0 obj <</Type /Catalog /Pages 2 0 R>> endobj",
        b"2 0 obj <</Type /Pages /Kids [3 0 R] /Count 1>> endobj",
        b"3 0 obj <</Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
        b"/Contents 4 0 R /Resources <</Font <</F1 5 0 R>>>>>> endobj",
        f"4 0 obj <</Length {len(text) + 34}>> stream".encode(),
        b"BT /F1 12 Tf 72 712 Td (" + text.encode() + b") Tj ET",
        b"endstream",
        b"endobj",
        b"5 0 obj <</Type /Font /Subtype /Type1 /BaseFont /Helvetica>> endobj",
        b"xref",
        b"0 6",
        b"0000000000 65535 f",
        b"0000000009 00000 n",
        b"0000000054 00000 n",
        b"0000000115 00000 n",
        b"0000000227 00000 n",
        b"0000000344 00000 n",
        b"trailer <</Size 6 /Root 1 0 R>>",
        b"startxref",
        b"409",
        b"%%EOF",
    ]
    return b"\n".join(lines)


@pytest.fixture
def test_docs_dir(tmp_path: Path, monkeypatch) -> Path:
    docs_dir = tmp_path / "documents"
    docs_dir.mkdir()
    monkeypatch.setenv("RAGSHELL_ALLOWED_ROOTS", str(tmp_path))

    # Text file
    (docs_dir / "note.txt").write_text(
        "This is a local text note for Ragshell testing.", encoding="utf-8"
    )

    # Markdown file
    (docs_dir / "guide.md").write_text(
        "# Ragshell Guide\n\nLocal-first visual RAG builder.", encoding="utf-8"
    )

    # PDF file
    (docs_dir / "paper.pdf").write_bytes(make_sample_pdf("Hello Ragshell PDF"))

    # Subdirectory with another file
    sub_dir = docs_dir / "sub"
    sub_dir.mkdir()
    (sub_dir / "subnote.txt").write_text("Nested document inside subfolder.", encoding="utf-8")

    return docs_dir


class TestLoaders:
    @pytest.mark.asyncio
    async def test_folder_loader_recursive(self, test_docs_dir: Path):
        ctx = RunContext(run_id="run-1", node_id="fl-1", emit=lambda ev: None)
        config = {
            "folder_path": str(test_docs_dir),
            "recursive": True,
            "include_extensions": [".txt", ".md", ".pdf"],
        }
        res = await run_folder_loader({}, config, ctx)
        docs = res["documents"]

        assert len(docs) == 4
        sources = [d["metadata"]["file_name"] for d in docs]
        assert "note.txt" in sources
        assert "guide.md" in sources
        assert "paper.pdf" in sources
        assert "subnote.txt" in sources

        # Verify PDF extraction content
        pdf_doc = next(d for d in docs if d["metadata"]["file_name"] == "paper.pdf")
        assert "Hello Ragshell PDF" in pdf_doc["text"]
        assert pdf_doc["metadata"]["page"] == 1

    @pytest.mark.asyncio
    async def test_folder_loader_non_recursive(self, test_docs_dir: Path):
        ctx = RunContext(run_id="run-1", node_id="fl-1", emit=lambda ev: None)
        config = {
            "folder_path": str(test_docs_dir),
            "recursive": False,
            "include_extensions": [".txt", ".md", ".pdf"],
        }
        res = await run_folder_loader({}, config, ctx)
        docs = res["documents"]

        # Only 3 top-level files, excluding subnote.txt
        assert len(docs) == 3

    @pytest.mark.asyncio
    async def test_file_loader_pdf(self, test_docs_dir: Path):
        ctx = RunContext(run_id="run-1", node_id="file-1", emit=lambda ev: None)
        pdf_path = str(test_docs_dir / "paper.pdf")
        res = await run_file_loader({}, {"file_path": pdf_path}, ctx)
        docs = res["documents"]

        assert len(docs) == 1
        assert "Hello Ragshell PDF" in docs[0]["text"]
        assert docs[0]["metadata"]["extension"] == ".pdf"

    @pytest.mark.asyncio
    async def test_file_loader_nonexistent(self, tmp_path: Path, monkeypatch):
        monkeypatch.setenv("RAGSHELL_ALLOWED_ROOTS", str(tmp_path))
        ctx = RunContext(run_id="run-1", node_id="file-1", emit=lambda ev: None)
        with pytest.raises(FileNotFoundError):
            await run_file_loader({}, {"file_path": str(tmp_path / "nonexistent_file.pdf")}, ctx)

    def test_loader_manifests_expose_path_formats(self):
        folder_prop = FOLDER_LOADER_MANIFEST.config_schema["properties"]["folder_path"]
        assert folder_prop["type"] == "string"
        assert folder_prop["format"] == "directory"

        file_prop = FILE_LOADER_MANIFEST.config_schema["properties"]["file_path"]
        assert file_prop["type"] == "string"
        assert file_prop["format"] == "file"
        assert isinstance(file_prop.get("filters"), list)
        assert file_prop["filters"][0]["name"] == "Documents"
        assert "pdf" in file_prop["filters"][0]["extensions"]
