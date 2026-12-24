import json, re, subprocess, sys, tempfile, unittest
from pathlib import Path
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import check_budget, compare_reports, detect_framework, gpu_memory, measure_memory as m
import scan_memory_smells as scan


def run(script, *args):
    return subprocess.run([sys.executable, str(ROOT / "scripts" / script), *args], capture_output=True, text=True)


class V42(unittest.TestCase):
    def test_ppid_fallback(self):
        with tempfile.TemporaryDirectory() as d:
            for pid, ppid in ((10, 1), (11, 10), (12, 11), (20, 1)):
                Path(d, str(pid)).mkdir()
                Path(d, str(pid), "stat").write_text(f"{pid} (a ) b) S {ppid} 0")
            self.assertEqual(sorted(m.ppid_tree(10, d)), [10, 11, 12])

    def test_trend(self):
        xs = list(range(400))
        self.assertEqual(m.trend(xs, [100 + x / 2 for x in xs], 1), "leak")
        self.assertEqual(m.trend(xs, [100 if x < 250 else 150 for x in xs], 1), "plateau")
        self.assertEqual(m.trend(xs, [100] * 400, 1), "none")

    def test_cli_validation(self):
        for args in (["--pid", "1", "--min-growth", "nan"], ["--cmd", " "], ["--cmd", "no-such-app-xyz"]):
            r = run("measure_memory.py", *args)
            self.assertEqual(r.returncode, 2, args)
            self.assertNotIn("Traceback", r.stderr)

    def test_compare_and_budget(self):
        a = {"metric": "PSS", "median_mib": 100, "p95_mib": 200, "peak_mib": 400}
        b = {"metric": "PSS", "median_mib": 100, "p95_mib": 250, "peak_mib": 300}
        out = compare_reports.compare(a, b)
        self.assertEqual((out["p95_change_percent"], out["peak_delta_mib"]), (25, -100))
        self.assertEqual(len(check_budget.check(b, {"max_p95": 240, "max_regression": 10}, a)), 2)
        with tempfile.TemporaryDirectory() as d:
            p = Path(d, "r.csv")
            p.write_text("seconds,MB,metric,incomplete\n0,100,PSS,0\n")
            self.assertEqual(run("check_budget.py", str(p), "--max-peak", "200").returncode, 0)
            self.assertEqual(run("check_budget.py", str(p), "--max-peak", "50").returncode, 1)
            self.assertEqual(run("check_budget.py", str(p)).returncode, 2)

    def test_lru_callback_errors(self):
        doc = (ROOT / "references/code-patterns.md").read_text(encoding="utf-8")
        ns, seen = {}, []
        exec(re.search(r"```python\n(import logging.*?)```", doc, re.S).group(1), ns)

        def boom(k, v):
            seen.append(k)
            raise RuntimeError("x")

        c = ns["LruCache"](100, boom)
        c.set("a", 1, 10)
        c.set("b", 2, 10)
        with self.assertLogs(level="ERROR"):
            c.clear()
        self.assertEqual((seen, c.bytes), (["a", "b"], 0))

    def test_scanner_cleanup(self):
        text = 'el.removeEventListener("x", h); clearInterval(id);'
        ok = scan.is_cleaned
        self.assertTrue(ok("js-listener-no-cleanup", 'el.addEventListener("x", h);', text))
        self.assertFalse(ok("js-listener-no-cleanup", 'win.addEventListener("x", h);', text))
        self.assertFalse(ok("js-listener-no-cleanup", 'el.addEventListener("x", other);', text))
        self.assertTrue(ok("js-interval", "id = setInterval(f, 1);", text))
        self.assertFalse(ok("js-interval", "other = setInterval(f, 1);", text))

    def test_detect_framework(self):
        with tempfile.TemporaryDirectory() as d:
            Path(d, "package.json").write_text('{"devDependencies": {"electron": "1"}}')
            self.assertEqual(detect_framework.detect(d), {"Electron": "package.json"})

    def test_gpu_parse(self):
        xml = ('<r><gpu id="0"><processes><process_info><pid>5</pid><used_memory>30 MiB</used_memory>'
               '</process_info></processes></gpu></r>')
        self.assertEqual(gpu_memory.parse(xml, {5}), 30)
        self.assertIsNone(gpu_memory.parse(xml, {6}))
        self.assertIsNone(gpu_memory.parse(xml.replace("30 MiB", "N/A"), {5}))


if __name__ == "__main__":
    unittest.main()
