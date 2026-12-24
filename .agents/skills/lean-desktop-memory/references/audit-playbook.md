# Auditing an existing app for memory (without changing behavior)

Use when the app already exists and the user says it is heavy, slow, or leaking. The discipline: find the biggest owner of memory first, change one thing at a time, re-measure, keep behavior identical.

## Steps
1. **Reproduce and baseline.** Define one scenario (e.g. open app, load the biggest project, scroll, close it). Run `scripts/measure_memory.py --cmd "<app>" --duration 90 --name before` and save the CSV.
2. **Find what dominates.** Split RAM by process (Electron: Task Manager Shift+Esc; others: process tree) and by type (heap snapshot, allocation profile). Typical dominant owners, in rough order of frequency: decoded images/media, whole datasets held in memory, DOM/widget count from non-virtualized lists, unbounded caches, leaked listeners, duplicate copies of the same data, large dependencies loaded at startup, extra processes/windows.
3. **Scan code for candidates.** `python scripts/scan_memory_smells.py <project>`; treat hits as leads. Confirm with profiling before editing.
4. **Fix the largest item first.** One change, re-measure with the same scenario, keep it only if the number drops and behavior is unchanged.
5. **Leak loop.** Script 50-100 repetitions of open/close or load/unload; sample with the script. A positive trend after warm-up means a leak; heap snapshot diffs (before/after loop) name the retained type, and its "retainers" path names the owner to fix.
6. **Guard against regression.** Add a cheap automated check: a test that opens/closes a view N times and asserts memory growth stays under a threshold, or a CI step running the sampler on a smoke scenario.

## Decision table: symptom -> likely cause -> fix
| Symptom | Likely cause | Fix |
|---|---|---|
| Idle RAM high right after launch | Eager loading, heavy deps, many windows/processes | Lazy-load, code-split, trim deps, one window |
| RAM scales with list/table size | Non-virtualized widgets/DOM | Virtualized control, paging |
| RAM spikes opening images/PDFs | Full-size decode, whole-file reads | Decode at display size, stream, tile |
| Staircase growth over repeated actions | Listener/subscription/timer leak, retained closures, static collections | Unsubscribe on teardown, weak refs, bound collections |
| Grows with uptime, flat in short tests | Unbounded cache/history/log | LRU + byte limit, cap histories |
| High after closing everything | Cached/retained views, allocator not returning memory | Release at idle, `malloc_trim`/GC at idle only if profiling shows a benefit, destroy hidden windows |
| Two copies of same data | Model + view-model + raw payload | Share references, drop raw payload after parse |
| Big native/IPC payloads | Serializing whole datasets across processes | Send ids/paths/pages, stream chunks |

## Safe-change rules
- Keep public behavior and data formats unchanged; if a change needs a trade-off (e.g. slower first open of an evicted item), say so and make it configurable.
- Put each optimization behind a clearly named constant/setting (cache limits, thumbnail size, history depth) so it can be tuned or reverted.
- Add or run tests around every changed lifecycle (open/close/reopen, evict/repopulate, minimize/restore).
- Never claim savings from estimates; quote measured before/after with the metric named.
