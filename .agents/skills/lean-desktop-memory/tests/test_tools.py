import unittest, subprocess, sys, tempfile, json
from pathlib import Path
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import measure_memory as m

class ToolsTest(unittest.TestCase):
    def test_slope(self):
        self.assertAlmostEqual(m.slope([0, 1, 2], [1, 3, 5]), 2)
        self.assertEqual(m.slope([1, 1], [2, 3]), 0)

    def test_invalid_interval(self):
        r = subprocess.run([sys.executable, str(ROOT / "scripts/measure_memory.py"), "--pid", "1", "--interval", "0"], capture_output=True, text=True)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("invalid", r.stderr)

    def test_scan_json(self):
        with tempfile.TemporaryDirectory() as d:
            Path(d, "test.js").write_text('window.addEventListener("click", handler);')
            r = subprocess.run([sys.executable, str(ROOT / "scripts/scan_memory_smells.py"), d, "--json"], capture_output=True, text=True, check=True)
            report = json.loads(r.stdout)
            self.assertEqual(report["counts"]["js-listener-no-cleanup"], 1)
            self.assertFalse(report["truncated"])

if __name__ == "__main__":
    unittest.main()
