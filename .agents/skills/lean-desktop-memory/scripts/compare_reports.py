#!/usr/bin/env python3
"""Compare two measure_memory.py CSVs (same scenario and OS required)."""
import argparse
import csv
import json
import math
import statistics


def summarize(path, warmup=0):
    with open(path, newline='', encoding='utf-8') as f:
        rows = list(csv.DictReader(f))
    values, metrics = [], set()
    for row in rows:
        t, m = float(row['seconds']), float(row['MB'])
        if not math.isfinite(t) or not math.isfinite(m) or t < 0 or m < 0:
            raise ValueError('invalid sample')
        if row['incomplete'] != '0':
            raise ValueError('incomplete sample')
        metrics.add(row['metric'])
        if t >= warmup:
            values.append(m)
    if len(metrics) != 1 or not metrics <= {'PSS', 'USS', 'RSS'}:
        raise ValueError('missing or mixed metrics')
    if not values:
        raise ValueError('no post-warmup samples')
    values.sort()
    return {'metric': metrics.pop(), 'samples': len(values),
            'median_mib': statistics.median(values),
            'p95_mib': values[math.ceil(.95 * len(values)) - 1],
            'peak_mib': max(values)}


def compare(before, after):
    if before['metric'] != after['metric']:
        raise ValueError('metrics differ; compare like with like')
    delta = after['median_mib'] - before['median_mib']
    base = before['median_mib']
    extra = {}
    for name in ('p95', 'peak'):
        d, b = after[name + '_mib'] - before[name + '_mib'], before[name + '_mib']
        extra[name + '_delta_mib'] = d
        extra[name + '_change_percent'] = 100 * d / b if b else None
    return {'before': before, 'after': after, 'median_delta_mib': delta,
            'median_change_percent': 100 * delta / base if base else None, **extra,
            'note': 'Negative delta means lower memory; same OS and workload required.'}


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('before')
    p.add_argument('after')
    p.add_argument('--warmup', type=float, default=0)
    a = p.parse_args()
    if not math.isfinite(a.warmup) or a.warmup < 0:
        p.error('warmup must be finite and nonnegative')
    try:
        result = compare(summarize(a.before, a.warmup), summarize(a.after, a.warmup))
    except (OSError, ValueError, KeyError, csv.Error) as exc:
        p.error(str(exc))
    print(json.dumps(result, indent=2, allow_nan=False))


if __name__ == '__main__':
    main()
