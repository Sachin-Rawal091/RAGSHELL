"""Unit tests verifying lean-desktop-memory optimizations (MEM-01..MEM-08)."""

from __future__ import annotations

from pathlib import Path

from engine.comparison_evaluators import BoundedTokenCache
from engine.wrapper import BoundedNodeCache
from nodes.loader import FolderLoaderConfig, _load_folder_sync


class TestBoundedTokenCache:
    def test_enforces_max_entries_and_lru_eviction(self) -> None:
        cache = BoundedTokenCache(max_entries=2, max_bytes=1024)
        cache["a"] = (frozenset({"a"}), b"1")
        cache["b"] = (frozenset({"b"}), b"2")
        # Touch 'a' so 'b' becomes least-recently used
        assert cache.get("a") is not None
        cache["c"] = (frozenset({"c"}), b"3")
        assert len(cache) == 2
        assert "a" in cache
        assert "b" not in cache
        assert "c" in cache

    def test_enforces_byte_budget_and_skips_oversized_entries(self) -> None:
        cache = BoundedTokenCache(max_entries=10, max_bytes=10)
        cache["123456"] = (frozenset({"1"}), b"1")
        assert len(cache) == 1
        # Oversized single entry is ignored without wiping existing valid entries
        cache["x" * 20] = (frozenset({"x"}), b"x")
        assert "123456" in cache
        # Adding another 6-byte entry evicts the first to stay <= 10 bytes
        cache["abcdef"] = (frozenset({"a"}), b"a")
        assert len(cache) == 1
        assert "abcdef" in cache
        assert "123456" not in cache


class TestBoundedNodeCacheCleanup:
    def test_entry_json_duplicate_map_removed(self) -> None:
        cache = BoundedNodeCache(max_entries=10, max_bytes=1024)
        assert not hasattr(cache, "entry_json")
        ok = cache.put("k1", {"answer": "ok"}, byte_size=16)
        assert ok is True
        assert cache["k1"] == {"answer": "ok"}


class TestFolderLoaderByteBudget:
    def test_max_total_bytes_caps_cumulative_folder_reads(self, tmp_path: Path) -> None:
        for idx in range(3):
            (tmp_path / f"doc_{idx}.txt").write_text("a" * 800, encoding="utf-8")

        cfg = FolderLoaderConfig(
            folder_path=str(tmp_path),
            max_file_bytes=2048,
            max_total_bytes=1700,
        )
        docs, warnings = _load_folder_sync(cfg, [tmp_path])
        assert len(docs) == 2
        assert any("max_total_bytes" in w for w in warnings)
