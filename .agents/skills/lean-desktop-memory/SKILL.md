---
name: lean-desktop-memory
description: Build, audit, or refactor desktop applications (Electron, Tauri, Qt, WPF/WinUI/.NET MAUI, Flutter desktop, JavaFX/Swing, GTK, native C++/Rust, PyQt/Tkinter) so they use as little RAM as possible without losing features, correctness, or performance. Use this skill whenever the user is building, scaffolding, reviewing, or debugging a desktop app and mentions memory, RAM, footprint, leaks, bloat, "heavy" or "slow" apps, resource usage, or efficiency. Also use it for requests like "why is my app using 2 GB", "memory keeps growing", "reduce Electron RAM", "make this lighter", or "find leaks", even if the user never says "memory optimization". Also use it when writing desktop app code that handles large lists, images, caches, multiple windows or background workers.
---

# Lean Desktop Memory

Goal: ship desktop apps with a small, stable RAM footprint while keeping every feature, correct behavior, and responsiveness. Memory savings that break functionality or make the app feel slower are not savings, so every optimization here is paired with a check that behavior is unchanged.

## Core principle

Resident memory is mostly decided by early architecture choices (framework, process model, what is loaded at startup, how data is held), not by late micro-tuning. So work in this order: choose well, load lazily, bound everything, then measure and verify. Optimizing without measuring tends to shave kilobytes while a single unbounded cache costs gigabytes.

## Two entry points

- **Building new:** follow the Workflow below and apply the patterns as you write code.
- **Existing app that is heavy or leaking:** read `references/audit-playbook.md` first. It gives a measure-first procedure and a symptom-to-fix table, so the biggest memory owner is fixed before anything minor.

## Bundled tools

- `references/code-patterns.md` has copy-ready code: a byte-bounded LRU cache (TypeScript, Python, C#), a teardown scope that releases listeners and timers in one place, an idle/minimize trim hook, image decode at display size per framework, chunked file reading, and a low-memory-mode settings object. Reuse these rather than inventing ad hoc caches.

- `scripts/measure_memory.py` samples the app's whole process tree (PSS on Linux, private memory via psutil elsewhere), writes a CSV, and flags sustained growth. Run it with `--pid` or `--cmd "<app>"` for baselines, before/after tables, and leak loops. Launch with `--cmd` so the measured PID is the app itself. **`--cmd` closes the app when sampling ends** (on Linux/macOS its process group, on Windows only the launched process), so save your work first, or use `--pid` to leave it running. Use `--warmup 10` to skip startup; `--threshold` (MiB/min) and `--min-growth` (MiB) tune the leak heuristic. Process trees can miss detached helpers or short-lived processes.
- `scripts/compare_reports.py before.csv after.csv --warmup 10` prints median, p95 and peak deltas as JSON. It rejects incomplete or mixed-metric samples but cannot check that OS, version, workload and hardware match, so record those.
- `scripts/detect_framework.py <project>` guesses the stack and shows the file that indicates it; use it to pick the section of `references/frameworks.md`.
- `scripts/check_budget.py run.csv --max-p95 300` (or `--baseline main.csv --max-regression 10`) exits 1 when over budget, so CI can fail on a regression. Run both measurements on the same CI runner and workload; choose limits wider than the run-to-run noise.
- `scripts/gpu_memory.py --pid <pid>` reads GPU memory for the process tree (NVIDIA only; `null` means unavailable, not zero).
- `scripts/scan_memory_smells.py <project>` lists likely memory antipatterns (uncleaned listeners, unbounded caches, non-virtualized lists, full-size image decodes, undisposed streams, forced GC) across JS/TS, C#, Java, C++/Qt, Rust, Python and Dart. `--json` gives machine-readable output. Hits are leads to confirm with profiling, not proven bugs; do not edit blindly. It skips listeners and intervals whose cleanup it can see in the same file (which does not prove that cleanup runs); add `lean-memory: ignore` in a comment to silence a reviewed line.

## Workflow

1. **Establish the budget and baseline.** Ask (or infer) the target: idle RAM, RAM under typical load, and the largest realistic data set. Record a baseline (see "Measuring") before changing anything, so each change is justified by numbers.
2. **Pick the architecture for the budget** (see "Architecture choices"). Do this before writing feature code; it is the biggest lever and the hardest to change later.
3. **Apply the build-time patterns** below while writing code, not as a later pass.
4. **Measure again, then verify behavior.** Run the app's existing tests plus the functional checklist at the end. Report before/after numbers and any trade-off honestly.

## Architecture choices

- Match the framework to the budget. Rough idle footprints: native toolkits (Qt, GTK, WinUI/WPF, Cocoa) and Tauri/webview-based shells are typically tens of MB; Electron typically starts around 100-300 MB because it bundles a full Chromium; Flutter desktop sits between. If the user has not locked a framework and memory matters, say so and recommend accordingly. If they have, stay with it and use the framework tips in `references/frameworks.md`.
- Minimize processes and windows. Each Electron window/renderer, each extra webview, and each helper process carries a fixed overhead. Prefer one window with views over many windows; share workers; reuse a window instead of creating and destroying it.
- Keep heavy work out of the UI process only when it genuinely helps. A worker/subprocess isolates spikes and can be killed to return memory to the OS, but every extra process costs baseline RAM. Use short-lived workers for bursty jobs, not permanent ones.
- Choose lean dependencies. Check what a library pulls in before adding it. A date helper or icon pack that drags in megabytes of locale data or thousands of glyphs is paid for in RAM on every launch. Import only the modules used and tree-shake or strip the rest.

## Build-time patterns

**Load lazily.** Defer everything not needed for the first interactive frame: secondary screens, settings, editors, parsers, large assets, plugins. Load on first use; unload or let go when closed if reopening is cheap. Startup should hold the minimum that makes the UI usable.

**Virtualize large UI collections.** Lists, tables, trees, grids, and logs must render only visible rows plus a small buffer, recycling row widgets. Creating a widget per data item is the most common cause of runaway desktop memory. Every major toolkit has a virtualized list/table control; use it, and never fall back to "render everything" because it is easier.

**Stream, don't slurp.** Read large files, network responses, and database results in chunks or via cursors/iterators. Process and discard. Hold indexes or offsets in memory, not whole payloads. For huge files consider memory-mapping, which lets the OS page data in and out under pressure rather than counting it all against the app.

**Bound every cache.** An unbounded cache is a leak with good intentions. Give each cache a maximum size (by bytes where possible, not just entry count), an eviction policy (LRU is a sound default), and ideally weak references for things that can be recomputed. Make the limit a named constant so it is tunable.

**Treat images and media as the biggest line item.** A decoded bitmap costs width x height x 4 bytes regardless of file size; a 4000x3000 photo is ~48 MB decoded. Decode at display size (thumbnailing/downsampling at decode time), cache thumbnails not originals, release full-size images when off-screen, and prefer compressed GPU textures or vector assets where appropriate. Do the same for fonts, audio buffers, and video frames.

**Choose compact data representations.** Use typed arrays / primitive arrays over arrays of boxed objects, enums or interned strings over repeated string copies, struct-of-arrays for big homogeneous data, and database-backed storage (e.g. SQLite) instead of giant in-memory collections when the data set can exceed a few tens of MB. Avoid duplicating the same data in model, view-model, and view layers; share references.

**Make lifetimes explicit so memory can actually be freed.**
- Unsubscribe event handlers, observers, timers, and listeners when a view closes; dangling subscriptions are the leading cause of managed-language leaks.
- Close/dispose files, sockets, DB connections, streams, and native handles deterministically (using/with/try-with-resources/RAII/defer), not "eventually" via the garbage collector.
- Break reference cycles (weak back-references from child to parent) in reference-counted and manual-memory environments.
- Avoid capturing large objects in closures/lambdas that outlive them.
- Do not keep references to closed windows, finished jobs, or old undo states beyond a defined history limit.

**Reuse instead of reallocate.** Pool or reuse buffers and frequently created objects on hot paths; avoid building large temporary strings or lists in loops (use builders/streams). This reduces both peak memory and fragmentation.

**Be a good citizen when idle or minimized.** When the window is hidden, minimized, or the app is in the tray: pause animations and polling, stop rendering, drop re-creatable caches (thumbnails, decoded images, rendered pages), and cancel background work that has no one waiting on it. Restore on demand. Trim the working set or request a GC/compaction here only if profiling shows it lowers memory without adding noticeable latency on restore.

**Cap histories and logs.** Undo stacks, console/log views, chat or event history, and telemetry buffers need a maximum size, with older entries spilled to disk or dropped.

## What not to do

These tempt people into "optimizing" but break functionality or backfire:
- Don't force garbage collection in hot paths or on a timer; it causes stutter and rarely lowers steady-state use. Only trigger it at natural idle moments.
- Don't remove or disable features, quality settings, or accessibility support to hit a number. Offer the trade-off to the user instead (e.g. a "low memory mode") and keep defaults intact.
- Don't cache nothing. Re-decoding or re-fetching on every use trades RAM for CPU/battery/latency; bound the cache rather than removing it.
- Don't compress in-memory data on hot paths unless profiling shows memory, not CPU, is the real constraint.
- Don't hand-roll memory managers or unsafe tricks where framework facilities exist.
- Don't trust a single reading. Memory numbers are noisy and OS-dependent; compare like with like (same scenario, same metric, several runs).

## Measuring

Use the metric that matches the claim, and say which one you used:
- **Resident set / working set** (what the OS counts against the app) for headline numbers. On Windows prefer *private working set* or *private bytes*, since the plain working set includes shared DLL pages. On macOS use *physical footprint* (Activity Monitor "Memory", `footprint`, or Instruments). On Linux use PSS/RSS (`smem`, `/proc/<pid>/smaps_rollup`).
- **Heap profilers** to find *what* holds memory: Chrome DevTools heap snapshots and the Task Manager (Shift+Esc) for Electron renderers; dotMemory/PerfView/Visual Studio diagnostic tools for .NET; VisualVM/JFR/Eclipse MAT for JVM; Valgrind massif/heaptrack/ASan-LSan for C/C++; `tracemalloc`/memray for Python; Instruments/Leaks on macOS; DevTools memory tab for Flutter.
- **Leak test:** repeat an action (open and close a window, load and unload a document, scroll a big list) 50-100 times and watch whether memory climbs and stays up after forcing a collection or idle. A flat line is healthy; a staircase is a leak.
- **Limits:** RSS double-counts shared pages, these process metrics exclude GPU memory, and a flat trend does not prove there is no leak. Repeat runs.
- **Scenarios to record:** cold start idle, after opening the main feature, with the largest realistic data set, after closing everything, and after the leak loop. Include a table of before/after numbers in the final report.

When the app is not yet built, bake in the measurement: add a small debug-only memory readout or a script that samples the process, so regressions are visible from the start.

## Verify nothing broke

Run `python -m unittest discover -s tests` from the skill directory if you changed the bundled scripts.

After optimizing, confirm all of the following and report the outcome (or what could not be checked):
- Existing automated tests pass; add tests for any new lazy-loading, eviction, or lifecycle logic.
- Lazily loaded features open correctly the first time and after being unloaded and reopened.
- Virtualized lists keep correct selection, keyboard navigation, scroll position, search/find, copy, accessibility (screen reader) support, and drag/drop.
- Evicted caches transparently repopulate with no stale or missing data.
- Large files and data sets still open, with correct results, within an acceptable time.
- Restoring from minimized/tray state brings back full UI quickly and with no visual glitches.
- No noticeable regression in startup time, frame rate/scroll smoothness, or CPU use; if one is traded off, state it.
- Data integrity: anything spilled to disk or compacted round-trips exactly.

## Reporting

Fill in `assets/memory-report-template.md` (or follow its structure in the reply) and end with a short summary: framework/architecture decisions and why, the optimizations applied, a before/after table for the scenarios above, the verification results, and any trade-offs or optional "low memory mode" settings worth exposing. Be candid about estimates versus measured numbers.

For framework-specific settings and APIs (Electron, Tauri, Qt, .NET, Flutter, JVM, native, Python), read `references/frameworks.md` for the stack in use.

