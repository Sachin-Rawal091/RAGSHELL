import os, re, subprocess, sys, tempfile, time, json, unittest
from pathlib import Path
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import measure_memory as m


class Regressions(unittest.TestCase):
    @unittest.skipUnless(sys.platform.startswith("linux"), "Linux /proc only")
    def test_child_of_non_main_thread(self):
        code = ("import threading,subprocess,sys,time\n"
                "threading.Thread(target=lambda: subprocess.run([sys.executable,'-c','import time;time.sleep(5)'])).start()\n"
                "time.sleep(5)\n")
        p = subprocess.Popen([sys.executable, "-c", code], start_new_session=True)
        try:
            deadline = time.monotonic() + 4
            while len(m.linux_children(p.pid)) < 2 and time.monotonic() < deadline:
                time.sleep(0.05)
            self.assertGreaterEqual(len(m.linux_children(p.pid)), 2)
        finally:
            os.killpg(p.pid, 9)
            p.wait()

    def test_leak_in_large_app(self):
        xs = list(range(300))
        self.assertTrue(m.is_leak(xs, [1500 + x / 2 for x in xs], 1.0))
        self.assertFalse(m.is_leak(xs, [1500] * 300, 1.0))

    def test_lru_pattern(self):
        doc = (ROOT / "references/code-patterns.md").read_text(encoding="utf-8")
        ns = {}
        exec(re.search(r"```python\n(import logging.*?)```", doc, re.S).group(1), ns)
        gone = []
        c = ns["LruCache"](100, lambda k, v: gone.append(v))
        c.set("a", "old", 10)
        c.set("a", "new", 10)
        c.set("a", "huge", 500)
        self.assertEqual(gone, ["old", "new"])
        self.assertIsNone(c.get("a"))
        self.assertEqual(c.bytes, 0)

    def test_lru_invalid_input_and_entry_cap(self):
        doc = (ROOT / "references/code-patterns.md").read_text(encoding="utf-8")
        ns = {}
        exec(re.search(r"```python\n(import logging.*?)```", doc, re.S).group(1), ns)
        cache = ns["LruCache"]
        for bad in (-1, float("nan"), float("inf")):
            with self.assertRaises(ValueError):
                cache(bad)
            with self.assertRaises(ValueError):
                cache(100).set("a", 1, bad)
        c = cache(100, max_entries=3)
        for i in range(10):
            c.set(i, i, 0)
        self.assertEqual(list(c._d), [7, 8, 9])

    def test_scanner(self):
        with tempfile.TemporaryDirectory() as d:
            Path(d, "a.ts").write_text("const imageCache = new Map<string, X>();\nclass A { private cache = new Map(); }\n")
            Path(d, "b.cs").write_text("this.total += price;\nthis.Total += price * 2;\nvar i = new BitmapImage { };\n"
                                       "using var f = new FileStream(p, m);\nsource.Changed += OnChanged;\n")
            r = subprocess.run([sys.executable, str(ROOT / "scripts/scan_memory_smells.py"), d, "--json"],
                               capture_output=True, text=True, check=True)
            self.assertEqual(json.loads(r.stdout)["counts"],
                             {"js-unbounded-cache": 2, "cs-bitmap-no-decode-size": 1, "cs-event-subscribe": 1})


if __name__ == "__main__":
    unittest.main()
