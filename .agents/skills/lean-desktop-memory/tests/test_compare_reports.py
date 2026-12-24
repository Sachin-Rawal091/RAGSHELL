import sys
import tempfile
import unittest
from pathlib import Path
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
import compare_reports as c


class CompareTest(unittest.TestCase):
    def test_compare(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / 'samples.csv'
            p.write_text('seconds,MB,metric,incomplete\n0,100,PSS,0\n1,80,PSS,0\n2,60,PSS,0\n')
            before = c.summarize(p)
            after = c.summarize(p, 2)
            self.assertEqual(c.compare(before, after)['median_delta_mib'], -20)
            self.assertEqual(before['p95_mib'], 100)
            with self.assertRaises(ValueError):
                c.compare(before, dict(after, metric='RSS'))

    def test_incomplete(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / 'samples.csv'
            p.write_text('seconds,MB,metric,incomplete\n0,100,PSS,1\n')
            with self.assertRaises(ValueError):
                c.summarize(p)

    def test_empty_after_warmup(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / 'samples.csv'
            p.write_text('seconds,MB,metric,incomplete\n0,100,PSS,0\n')
            with self.assertRaises(ValueError):
                c.summarize(p, 10)
