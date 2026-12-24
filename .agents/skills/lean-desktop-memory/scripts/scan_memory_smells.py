#!/usr/bin/env python3
"""Heuristic static scan for common desktop-app memory antipatterns.

Usage: python scan_memory_smells.py <project_dir> [--max 200]

This finds *candidates*, not proven bugs. Review each hit in context before changing
anything: the goal is to cut RAM without altering behaviour. Skips node_modules, .git,
build output, and files over 1 MB.
"""
import os, re, sys, argparse, json

RULES = [
 # (id, ext regex, pattern, advice)
 ("js-listener-no-cleanup", r"\.(js|jsx|ts|tsx|vue|svelte)$", r"addEventListener\(", "Pair with removeEventListener / AbortController in teardown."),
 ("js-interval", r"\.(js|jsx|ts|tsx|vue|svelte)$", r"setInterval\(", "Make sure clearInterval runs on teardown; pause when hidden."),
 ("js-many-windows", r"\.(js|ts)$", r"new\s+BrowserWindow\(", "Each window = a renderer process. Reuse/destroy rarely used windows."),
 ("js-node-integration", r"\.(js|ts)$", r"nodeIntegration\s*:\s*true", "Loads Node into the renderer; prefer preload + contextIsolation."),
 ("js-unbounded-cache", r"\.(js|jsx|ts|tsx)$", r"\b\w*([Cc]ache|[Mm]emo)\w*\s*(:[^=;]+)?=\s*(new (Map|Set)\b|\{\}|\[\])", "Bound the size (LRU) or use WeakMap."),
 ("js-object-url", r"\.(js|jsx|ts|tsx)$", r"URL\.createObjectURL\(", "Call URL.revokeObjectURL when done."),
 ("js-full-list-render", r"\.(jsx|tsx|vue|svelte)$", r"\.map\([^)]*=>\s*[(<]", "If the list can be large (1000s), virtualize it."),
 ("cs-event-subscribe", r"\.cs$", r"\.[A-Z]\w*\s*\+=\s*(?![\d\"'])(new\s+\w*EventHandler\b|(this\.)?[A-Za-z_]\w*\s*;|\([^)]*\)\s*=>|\w+\s*=>|delegate\b)", "Unsubscribe (-=) or use weak events; static/long-lived publishers leak subscribers."),
 ("cs-undisposed", r"\.cs$", r"^(?!\s*(await\s+)?using\b).*new\s+(FileStream|StreamReader|StreamWriter|MemoryStream|HttpClient|SqlConnection|Bitmap)\(", "Wrap in using/await using; reuse HttpClient."),
 ("cs-bitmap-no-decode-size", r"\.cs$", r"new\s+BitmapImage\b", "Set DecodePixelWidth/Height, CacheOption=OnLoad, Freeze()."),
 ("cs-gc-collect", r"\.cs$", r"GC\.Collect\(", "Forced GC in hot paths causes stutter; only at idle points."),
 ("java-listener", r"\.java$", r"\.add\w*Listener\(", "Ensure matching remove*Listener; avoid inner classes capturing outer."),
 ("java-system-gc", r"\.java$", r"System\.gc\(\)", "Avoid; rarely helps steady-state."),
 ("java-static-collection", r"\.java$", r"static\s+(final\s+)?(Map|List|Set|HashMap|ArrayList)<", "Static collections can grow forever; bound or use weak refs."),
 ("qt-widget-items", r"\.(cpp|h|py)$", r"\b(QListWidget|QTableWidget|QTreeWidget)\b", "For large data use model/view (QAbstractItemModel) with fetchMore."),
 ("qt-pixmap-full", r"\.(cpp|py)$", r"QPixmap\s*\(|QPixmap\.fromImage|QPixmap::fromImage", "Decode at display size (QImageReader::setScaledSize); limit QPixmapCache."),
 ("cpp-raw-new", r"\.(cpp|cc|h|hpp)$", r"\bnew\s+\w+", "Prefer smart pointers/RAII; check matching delete and cycles."),
 ("rust-clone-heavy", r"\.rs$", r"\.clone\(\)", "Large clones double memory; borrow, Arc, or Cow where possible."),
 ("rust-read-all", r"\.rs$", r"(read_to_string|read_to_end|fs::read)\(", "For big files stream with BufReader or mmap."),
 ("py-read-all", r"\.py$", r"\.read\(\)|readlines\(\)|json\.load\(", "For big inputs stream/iterate in chunks."),
 ("py-global-cache", r"\.py$", r"^\w*(cache|CACHE)\w*\s*=\s*(\{\}|dict\(\)|\[\])", "Bound it (functools.lru_cache(maxsize=N) or cachetools)."),
 ("dart-listview-children", r"\.dart$", r"ListView\(\s*children\s*:", "Use ListView.builder for long lists."),
 ("dart-image-no-cache-size", r"\.dart$", r"Image\.(network|file|asset)\(", "Set cacheWidth/cacheHeight to decode at display size."),
 ("dart-undisposed", r"\.dart$", r"(AnimationController|StreamSubscription|TextEditingController|ScrollController)\b", "Confirm dispose()/cancel() in State.dispose."),
]
SKIP = {"node_modules", ".git", "dist", "build", "target", "bin", "obj", "venv", ".venv", "__pycache__", "out"}

def is_cleaned(rule, line, text):
    """True when the line is explicitly ignored or its cleanup is clearly present in the same file."""
    if "lean-memory: ignore" in line:
        return True
    if rule == "js-listener-no-cleanup":
        if re.search(r"\bonce\s*:\s*true\b|\{[^}]*\bsignal\b[^}]*\}", line):
            return True
        m = re.search(r"([\w.]*)addEventListener\(\s*(['\"][^'\"]+['\"])\s*,\s*([\w.]+)\s*[,)]", line)
        return bool(m) and bool(re.search(
            r"(?<![\w.])" + re.escape(m[1]) + r"removeEventListener\(\s*" + re.escape(m[2])
            + r"\s*,\s*" + re.escape(m[3]) + r"\s*[,)]", text))
    if rule == "js-interval":
        m = re.search(r"([\w.]+)\s*=\s*(?:window\.)?setInterval\(", line)
        return bool(m) and bool(re.search(r"clearInterval\(\s*" + re.escape(m[1]) + r"\s*\)", text))
    return False

def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("project")
    ap.add_argument("--max", type=int, default=200)
    ap.add_argument("--json", action="store_true", help="emit machine-readable candidate report")
    args = ap.parse_args()
    root, mx = args.project, args.max
    if mx < 0 or not os.path.isdir(root):
        ap.error("project must be a directory and --max must be nonnegative")
    compiled = [(i, re.compile(e), re.compile(p, re.M), adv) for i, e, p, adv in RULES]
    hits, counts = [], {}
    for d, dirs, files in os.walk(root):
        dirs[:] = [x for x in dirs if x not in SKIP]
        for fn in files:
            path = os.path.join(d, fn)
            rules = [r for r in compiled if r[1].search(fn)]
            if not rules:
                continue
            try:
                if os.path.getsize(path) > 1_000_000:
                    continue
                lines = open(path, encoding="utf-8", errors="ignore").read().splitlines()
            except OSError:
                continue
            for n, line in enumerate(lines, 1):
                for rid, _, pat, adv in rules:
                    if pat.search(line) and not is_cleaned(rid, line, "\n".join(lines)):
                        counts[rid] = counts.get(rid, 0) + 1
                        if len(hits) < mx:
                            hits.append((rid, os.path.relpath(path, root), n, line.strip()[:100], adv))
    if args.json:
        print(json.dumps({"note": "Candidates only; review in context", "counts": counts,
                          "hits": [{"rule": r, "path": p, "line": n, "excerpt": l, "advice": adv}
                                   for r, p, n, l, adv in hits],
                          "truncated": sum(counts.values()) > len(hits)}, indent=2))
        return
    print("== Summary (candidates, not confirmed bugs) ==")
    for rid, c in sorted(counts.items(), key=lambda x: -x[1]):
        print(f"{c:5d}  {rid}")
    print("\n== Hits ==")
    for rid, p, n, l, adv in hits:
        print(f"{p}:{n} [{rid}] {l}\n    -> {adv}")
    if sum(counts.values()) > len(hits):
        print(f"\n(showing first {len(hits)}; raise --max to see more)")

if __name__ == "__main__":
    main()
