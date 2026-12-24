# Memory optimization report: <app name>

**Date / build:** <...>  **Platform:** <OS, framework, versions>
**Metric used:** <PSS | private working set | physical footprint>  **Tool:** `scripts/measure_memory.py`

## Result
| Scenario | Before (MiB) | After (MiB) | Change |
|---|---|---|---|
| Cold start, idle | | | |
| Main feature open | | | |
| Largest realistic data set | | | |
| After closing everything | | | |
| After 100x open/close loop (trend, MiB/min) | | | |

## What dominated memory (from profiling)
1. <owner, size, evidence>

## Changes made (in order of impact)
| # | Change | Files | Measured effect | Behavior risk |
|---|---|---|---|---|

## Verification
- [ ] Existing tests pass  - [ ] New tests for lazy-load / eviction / lifecycle
- [ ] Lists: selection, keyboard, scroll, find, copy, screen reader
- [ ] Evicted caches repopulate correctly  - [ ] Large files open correctly
- [ ] Minimize/restore  - [ ] Startup time / scroll FPS / CPU not regressed (numbers: <...>)

## Trade-offs and settings
<anything slower or configurable, incl. low memory mode values>

## Not checked / follow-ups
<honest list>

## Measurement quality (V2)
- Metric and units (MiB): <...>; process tree / excluded helpers: <...>
- Warm-up, duration, interval, threshold: <...>
- Repeat runs, p95, incomplete samples or metric changes: <...>
- Confidence and profiler evidence: <...>
- CPU, latency and startup trade-offs: <...>
