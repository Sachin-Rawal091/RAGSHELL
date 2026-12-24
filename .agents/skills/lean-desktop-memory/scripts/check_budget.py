#!/usr/bin/env python3
"""Fail (exit 1) when a measure_memory.py CSV exceeds a memory budget. Exit 2 means bad input.

  python check_budget.py run.csv --max-p95 300 --max-peak 400
  python check_budget.py run.csv --baseline main.csv --max-regression 10
  python check_budget.py run.csv --config budget.json   # {"max_p95": 300, "max_regression": 10}
"""
import argparse, csv, json, math, sys
from compare_reports import summarize

LIMITS = ('max_median', 'max_p95', 'max_peak', 'max_regression')


def check(current, limits, baseline=None):
    failures = []
    for name in ('median', 'p95', 'peak'):
        limit = limits.get('max_' + name)
        if limit is not None and current[name + '_mib'] > limit:
            failures.append(f"{name} {current[name + '_mib']:.1f} MiB exceeds {limit:g} MiB")
    pct = limits.get('max_regression')
    if pct is not None:
        if baseline is None or baseline['metric'] != current['metric']:
            raise ValueError('max_regression needs a baseline with the same metric')
        for name in ('median', 'p95', 'peak'):
            base, now = baseline[name + '_mib'], current[name + '_mib']
            if base <= 0:
                raise ValueError('baseline is zero')
            if 100 * (now - base) / base > pct:
                failures.append(f"{name} grew {100 * (now - base) / base:.1f}% (limit {pct:g}%)")
    return failures


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('csv')
    p.add_argument('--baseline')
    p.add_argument('--config')
    p.add_argument('--warmup', type=float, default=0)
    for name in LIMITS:
        p.add_argument('--' + name.replace('_', '-'), type=float)
    a = p.parse_args()
    try:
        limits = {}
        if a.config:
            with open(a.config, encoding='utf-8') as f:
                limits = json.load(f)
            if not isinstance(limits, dict) or set(limits) - set(LIMITS):
                raise ValueError(f'config keys must be among {LIMITS}')
        limits.update({n: getattr(a, n) for n in LIMITS if getattr(a, n) is not None})
        if not limits:
            raise ValueError('no limits given')
        for value in list(limits.values()) + [a.warmup]:
            if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value < 0:
                raise ValueError('limits and warmup must be finite, nonnegative numbers')
        base = summarize(a.baseline, a.warmup) if a.baseline else None
        failures = check(summarize(a.csv, a.warmup), limits, base)
    except (OSError, ValueError, KeyError, csv.Error) as exc:
        p.error(str(exc))
    for line in failures:
        print('FAIL:', line)
    if not failures:
        print('PASS: within memory budget')
    sys.exit(1 if failures else 0)


if __name__ == '__main__':
    main()
