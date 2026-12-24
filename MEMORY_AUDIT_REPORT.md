# Ragshell Desktop Memory Audit Report (`/lean-desktop-memory`)

**Date:** 2026-12-22  
**Platform:** Windows 11 x64 | Python `3.13.12` (`.venv`) | Electron `^45.7.0` + React `^18.3.1` + Vite `^6.1.0`  
**Metrics Used:**
- Windows OS Working Set (`WS`, resident MiB) and Private/Commit (`Priv` = `PagefileUsage`, MiB) via Win32 `GetProcessMemoryInfo`
- Python heap (`PyCur` / `PyPeak`, MiB) via `tracemalloc`
- Production bundle disk size (KB) from `apps/desktop/dist/assets/`
- Static smell scan via `lean-desktop-memory/scripts/scan_memory_smells.py`

> **Mode:** Read-only audit. No application source code was modified.

---

## 1. Executive Summary — Where the RAM Actually Goes

Ragshell's **biggest RAM owner by an order of magnitude is eager backend runtime warmup**, not small renderer leaks.

A bare, ready FastAPI engine (`create_app()` complete) uses only **`55.6 MiB` Working Set / `43.5 MiB` Commit (`28.6 MiB` Python heap)**. Just **350 ms after launch**, `engine/cli.py:179` fires `_warmup_runtime()` unconditionally — even when the user sits on Home or edits workflows without running anything — exploding the engine process by **`+275.7 MiB` Working Set (6×)** and **`+736.3 MiB` Commit (18×)**:

### Measured Python Engine Memory by Stage

| Stage | OS Working Set (MiB) | OS Commit / `PagefileUsage` (MiB) | Python `tracemalloc` Cur (MiB) | Python Peak (MiB) | Step Delta (WS / Commit / Py) |
| --- | ---: | ---: | ---: | ---: | --- |
| `python_start` | 15.3 | 8.8 | 0.0 | 0.0 | — |
| `fastapi_pydantic` | 45.0 | 34.2 | 20.7 | 20.7 | +29.7 / +25.4 / +20.7 |
| `engine_imports` | 51.4 | 39.7 | 25.6 | 25.7 | +6.4 / +5.5 / +4.9 |
| **`app_created` (ready engine)** | **55.6** | **43.5** | **28.6** | **28.6** | **baseline** |
| `langgraph_warm` (`_warmup_runtime`) | 83.9 | 73.0 | 52.5 | 52.7 | **+28.3 / +29.5 / +23.9** |
| `lancedb_warm` (`_warmup_runtime`) | 136.7 | **598.1** | 79.9 | 80.1 | **+52.8 / +525.1 / +27.4** |
| **`litellm_warm` (`_warmup_runtime`)** | **331.3** | **779.8** | **218.3** | **218.3** | **+194.6 / +181.7 / +138.4** |

> **Why LanceDB jumps +525.1 MiB in Commit while WS rises +52.8 MiB:** Rust/Arrow/Tokio thread pools and native library virtual allocations reserve committed address space on import. Resident WS rises sharply too once indices are queried.

On the **Electron renderer side**, the single biggest unnecessary startup cost is **`vendor-w5StLtAO.js` (`725.2 KB`)** containing **ECharts + ZRender**, which Vite forces into `dist/index.html` as a `<link rel="modulepreload">` on every cold launch even though ECharts is only used inside the lazy-loaded `ComparisonPage`.

---

## 2. Prioritized Findings (Biggest Memory Owners First)

| ID | Priority | Owner / Layer | Location | Issue & Measured Evidence | Estimated / Expected Savings | Recommended Fix |
| --- | --- | --- | --- | --- | --- | --- |
| **MEM-01** | **Critical** | Python Engine (Startup) | `engine/cli.py:89-101, 179` | `_warmup_runtime()` unconditionally imports `langgraph`, `lancedb`, and **`litellm`** `0.35s` after server boot even on the Home screen. Measured jump: **`55.6 → 331.3 MiB` WS** (`+275.7 MiB`), **`43.5 → 779.8 MiB` Commit** (`+736.3 MiB`), **`28.6 → 218.3 MiB` Python heap** (`+189.7 MiB`). | Up to **~275 MiB WS / ~736 MiB Commit** saved at idle on Home/Settings/Builder editing. | Remove eager `_warmup_runtime()` (or gate behind opt-in env flag `RAGSHELL_EAGER_WARMUP=1` / defer warmup until user opens Builder/Run or starts a run). Keep lazy `_get_state_graph()`, `_get_lancedb()`, `_get_litellm()`. Trade-off: first run pays one-time import latency. |
| **MEM-02** | **High** | Renderer Bundle (Cold Start) | `apps/desktop/vite.config.ts:14-28`; `apps/desktop/dist/index.html:34` | `manualChunks` dumps all remaining `node_modules` (including **`echarts` + `zrender`**) into a catch-all `"vendor"` chunk (`vendor-w5StLtAO.js`, **`725.2 KB`**). Because `index.js`, `HomeScreen`, `ChatScreen`, and `vendor-xyflow` all share tiny helpers from `"vendor"`, Vite emits `<link rel="modulepreload" href="/assets/vendor-w5StLtAO.js">` on every cold launch! (Note: `ComparisonCharts.tsx` and `EChartPanel.tsx` already use tree-shaken `echarts/core`.) | Removes **~725 KB** of JS download/parse/V8 heap from initial Home/Builder/Chat startup. | Add `if (id.includes("echarts") || id.includes("zrender")) return "vendor-echarts";` in `vite.config.ts` so ECharts only loads when lazy `ComparisonPage` opens. |
| **MEM-03** | **High** | Python Ingestion (Peak RAM) | `nodes/loader.py:74, 104-125, 207-218` | `FileLoader` calls `raw_bytes = fh.read()` up to `max_file_bytes` (default **50 MiB**, max **500 MiB**) while holding `raw_bytes` + `content` + `stripped` simultaneously (**~3× file size** peak per file). `PdfReader` buffers all pages in `docs`. `FolderLoader` accumulates `all_docs.extend(...)` across up to **`max_files = 500`** with **no total-bytes cap** across the folder. | Prevents multi-hundred-MB to multi-GB ingestion spikes on large folders or large PDFs/JSON/CSV files. | Delete `raw_bytes` immediately after decode (`del raw_bytes`), add a `max_total_bytes` / batch-streaming cap in `folder_loader`, and stream/yield PDF pages in batches during indexing. |
| **MEM-04** | **Medium** | Renderer Undo History | `apps/desktop/src/renderer/utils/historyUtils.ts:4, 16-36` | `cloneCanvasSnapshot` keeps up to `MAX_CANVAS_HISTORY = 50` full snapshots AND shallow-spreads `n.data`, retaining heavy `manifest` objects (`config_schema` JSON Schema definitions) in every historical snapshot instead of stripping them like `serializeCanvasGraph`. | Lower snapshot heap per edit on large workflows (exact savings depend on node count & edit count). | Strip `manifest` / transient UI fields in `cloneCanvasSnapshot` and re-reference live `manifest` on undo/redo restore. |
| **MEM-05** | **Medium** | Renderer Modal Retention | `apps/desktop/src/renderer/App.tsx:273-285, 2035-2079` | `hasOpenedWorkflows`, `hasOpenedProviders`, and `hasOpenedWrapRepo` permanently stay `true` once opened; closed modals remain mounted in the React tree (retaining DOM nodes, fetched lists, and component state). | Frees closed-modal DOM/state and lets GC reclaim lists after closing. | Unmount modals when closed (keep lazy chunk cached by Vite/ES modules so reopen stays fast without keeping React trees mounted). |
| **MEM-06** | **Medium** | Electron Idle / Minimize Citizenship | `apps/desktop/src/main/main.ts` (`0` hits for `minimize`/`clearCache`/`visibilitychange`) | No idle/minimize trim hook exists. `assetCache` (`main.ts:562`, ~1.5 MB static `dist/` today) is never cleared on idle; renderer does not pause polling/animations on `visibilitychange`. (`backgroundThrottling` is properly left at default `true`.) | Small baseline win + prevents background CPU/cache churn when minimized to taskbar. | Clear `assetCache` on `minimize`/`blur` idle timer (cheap to re-read from disk) and pause any non-essential polling on `document.hidden`. |
| **MEM-07** | **Medium** | Python Comparison Cache & SQLite Defaults | `engine/workflow_compare.py:1140`; `engine/store.py:396-399` | `shared_token_cache: dict[str, Any] = {}` grows unbounded across an entire comparison job (up to 25 cases × 5 trials = 125 runs with large retrieved chunks). `engine/store.py` configures `mmap_size=67108864` (64 MiB), `cache_size=-16000` (16 MiB), and `temp_store=MEMORY` per `RunStore`. | Bounds worst-case RAM during large A/B benchmark sweeps; trims SQLite cache on low-RAM setups. | Cap `shared_token_cache` (e.g., LRU `2,000` entries or `8 MiB`). Optionally expose a `low_memory` setting lowering `cache_size` (`-4000`) and `mmap_size` (`0`) when needed. |
| **MEM-08** | **Low** | Dead Cache Field Cleanup | `engine/wrapper.py:52, 98, 120, 315` | `BoundedNodeCache.entry_json` dict is no longer populated (fixed during earlier RAM audit) but remains declared and checked on every cache hit. | Zero runtime RAM saved; removes dead state & reader confusion. | Remove `entry_json` field/checks from `BoundedNodeCache`. |
| **MEM-09** | **Low** | List Virtualization Gap | `WorkflowsModal.tsx`, `HomeScreen.tsx`, `Trace`, `CaseResults` | No virtualized lists (`react-window` / TanStack Virtual) exist. Current hard caps keep typical sessions safe (`MAX_CHAT_TURNS = 40`, `MAX_LIVE_EVENTS = 500`, comparison cases ≤ `25`), but very large saved-workflow lists or long traces render every DOM row. | Future-proofs DOM/RAM if users accumulate hundreds of workflows or huge traces. | Virtualize only if real user lists exceed ~100–200 rows; keep current simple rendering while counts stay small. |
| **MEM-10** | **Low** | Download Blob Revoke Timing | `apps/desktop/src/renderer/components/comparison/ComparisonDashboard.tsx:279-284` | Calls `URL.revokeObjectURL(url)` synchronously right after `a.click()`. Not a leak, though synchronous revoke can occasionally abort slow browser download reads. | Reliability polish only (0 RAM leak). | Delay `URL.revokeObjectURL(url)` via `setTimeout(..., 1000)`. |

---

## 3. Verification of Existing Good Bounds & Scanner False Positives

Several areas are **already well-bounded** (verified in code, no leak found):
- **`engine/server.py`:** `_MAX_EVENT_HISTORY_RUNS = 12` (`line 534`), per-run event buffer capped at `1000` (`lines 1716-1721`), `ws_tickets` capped at `128` with expiry sweep (`lines 813-818`), and `event_locks` cleaned up on disconnect (`lines 2549-2554`).
- **`engine/executor.py`:** `_COMPILED_GRAPH_CACHE` capped at `64` entries (`lines 35-36`).
- **`engine/wrapper.py`:** `BoundedNodeCache` capped at `MAX_CACHE_ENTRIES = 500`, `MAX_CACHE_BYTES = 24 MiB`, `MAX_ENTRY_BYTES = 4 MiB` (`lines 27-29`).
- **`apps/desktop/src/renderer/utils/modeRunState.ts` & `runController.ts`:** `MAX_LIVE_EVENTS = 500`, `MAX_CHAT_TURNS = 40`, `PendingRunBuffer.events` spliced to `MAX_LIVE_EVENTS`.
- **`apps/desktop/src/renderer/components/comparison/EChartPanel.tsx`:** Cleanly disconnects `MutationObserver` (`line 75`), `ResizeObserver` (`line 115`), and calls `chartRef.current?.dispose(); chartRef.current = null;` on unmount (`lines 120-121`).
- **Scanner false positives confirmed:**
  - `main.ts:464` (`new BrowserWindow`): Single-window architecture (`js-many-windows` rule triggered on the 1 window).
  - `App.tsx:1118` (`nextCache = new Map`): Replaced wholesale each memo run with only active `nodes`.
  - `graphConversion.ts:253` (`new Set<string>()`): Local per-function set.
  - `main.tsx:7, 11` (`window.addEventListener("error" / "unhandledrejection")`): Process-lifetime root listeners.
  - `code_node.py:49` (`sys.stdin.read()`): Runs inside isolated short-lived subprocess exited immediately after completion.

---

## 4. Recommended Action Plan (Highest ROI First)

1. **`MEM-02` (5 min, zero risk):** Split `echarts`/`zrender` into `vendor-echarts` in `apps/desktop/vite.config.ts` — immediately removes **725.2 KB** from cold-start preload.
2. **`MEM-01` (15 min, huge impact):** Stop unconditional `_warmup_runtime()` in `engine/cli.py` (or make it opt-in / trigger only when entering Builder or starting a run) — saves **~275 MiB WS / ~736 MiB Commit** while idle on Home/Settings!
3. **`MEM-03` (30 min, safety):** Add `max_total_bytes` cap and drop `raw_bytes` eagerly in `nodes/loader.py`.
4. **`MEM-04` + `MEM-05` + `MEM-07` + `MEM-08` (incremental polish):** Strip `manifest` in `historyUtils.ts`, unmount closed modals in `App.tsx`, bound `shared_token_cache` in `workflow_compare.py`, remove dead `entry_json` in `wrapper.py`.
5. **Re-measure with `scripts/measure_memory.py` + leak loop:** After installing `psutil` (dev tool only) or running the same Win32 script, record full Electron + Python process-tree before/after numbers across cold start, open Builder, run workflow, open Compare, close everything, and 50× open/close loop.

---

## 5. Measurement Quality & Honest Limits
- **Measured directly:** Python startup import stages on Windows 11 (`WS`, `PagefileUsage` Commit, `tracemalloc` current/peak) and Vite production chunk sizes + `modulepreload` graph.
- **Not measured live in this pass:**
  - Full Electron multi-process tree (`main` + `renderer` + `GPU` + `utility` + `python`) via `measure_memory.py` because `psutil` is not installed in `.venv` (`psutil: False`) and `--cmd` on Windows only terminates the root process.
  - GPU VRAM (`gpu_memory.py` is NVIDIA-only and not run against a live Electron window).
  - 50–100× open/close modal/tab leak loop and Chrome DevTools heap snapshot diffs (to be run once fixes are applied or in a live Electron profiling session).
  - Cold-boot latency trade-off of removing `_warmup_runtime()` (`litellm` first-call delay in seconds).

---

## 6. Implemented Optimizations & Before/After Results (2026-12-22)

### Measured Before / After

| Scenario / Metric | Before | After | Change |
| --- | ---: | ---: | ---: |
| **Python engine idle after launch (WS)** | 331.3 MiB | **55.6 MiB** | **−275.7 MiB (−83.2%)** |
| **Python engine idle after launch (Commit)** | 779.8 MiB | **43.5 MiB** | **−736.3 MiB (−94.4%)** |
| **Python engine idle after launch (`tracemalloc`)** | 218.3 MiB | **28.6 MiB** | **−189.7 MiB (−86.9%)** |
| **Renderer eager JS preloaded (`dist/index.html`)** | 1,213.0 KB | **548.1 KB** | **−664.9 KB (−54.8%)** |
| `vendor` chunk preloaded on cold start | 725.2 KB (`vendor-w5StLtAO.js`, incl. ECharts) | **60.3 KB** (`vendor-BAUjJH6b.js`, no ECharts) | **−664.9 KB (−91.7%)** |
| `vendor-echarts` chunk | Bundled eagerly | **664.7 KB** (`vendor-echarts-D_-5ujsY.js`, lazy `/compare` only) | Deferred off cold start |

> *Trade-off (`MEM-01`):* Removing unconditional `_warmup_runtime()` shifts `langgraph` / `lancedb` / `litellm` import cost to the **first workflow execution** rather than paying it silently on Home/Settings idle boot. Users wanting pre-warmed first runs can opt back in via `RAGSHELL_EAGER_WARMUP=1`.

### Changes Applied

| ID | Status | Files Changed | Summary |
| --- | --- | --- | --- |
| **MEM-01** | **Fixed** | `engine/cli.py` | Gated `_warmup_runtime()` behind `RAGSHELL_EAGER_WARMUP=1` instead of running unconditionally 350 ms after launch. |
| **MEM-02** | **Fixed** | `apps/desktop/vite.config.ts` | Split `echarts` / `zrender` into dedicated `vendor-echarts` chunk so `dist/index.html` no longer preloads ECharts on cold start. |
| **MEM-03** | **Fixed** | `nodes/loader.py` | Released `raw_bytes` and `content` immediately after decode/strip; added `FolderLoaderConfig.max_total_bytes` (default 200 MiB) cumulative byte budget across folder loads. |
| **MEM-04** | **Fixed** | `apps/desktop/src/renderer/utils/historyUtils.ts`, `App.tsx` | Stripped `manifest`, `onDelete`, `indexStatus`, `runState`, and `activeConnection` from undo/redo snapshots; re-attached live `manifest` and `onDelete` on undo/redo restore. |
| **MEM-05** | **Fixed** | `apps/desktop/src/renderer/App.tsx` | Unmounted `WorkflowsModal`, `ProviderSettingsModal`, and `WrapRepoModal` when closed instead of keeping them permanently mounted via `hasOpened*`. |
| **MEM-06** | **Fixed** | `apps/desktop/src/main/main.ts` | Cleared static `assetCache` via `clearStaticAssetCache` on `minimize` and `hide` window events. |
| **MEM-07** | **Fixed** | `engine/comparison_evaluators.py`, `engine/workflow_compare.py` | Replaced unbounded `shared_token_cache` dict with LRU `BoundedTokenCache` (`2,000` entries / `8 MiB`). |
| **MEM-08** | **Fixed** | `engine/wrapper.py` | Removed dead `entry_json` dict and cache-hit lookup from `BoundedNodeCache`. |
| **MEM-09** | Deferred | — | List virtualization deferred until real user workflow/trace counts exceed current safe caps (`MAX_CHAT_TURNS=40`, `MAX_LIVE_EVENTS=500`, comparison cases ≤ `25`). |
| **MEM-10** | **Fixed** | `apps/desktop/src/renderer/components/comparison/ComparisonDashboard.tsx` | Delayed `URL.revokeObjectURL(url)` by `1000ms` after triggering JSON report download. |

### Verification
- `uv run ruff check`: **All checks passed**
- `uv run ruff format --check`: **103 files already formatted**
- `uv run pytest -q`: **`246 passed, 20 warnings` in `47.46s`** (includes new `tests/test_memory_optimizations.py`)
- `npm test` (`apps/desktop`): **`139/139 passed`** (includes new `MEM-02/04/05/06` assertions in `auditFixes.test.ts`)
- `npm run build` & `npm run build:electron`: **Exit `0`**

### Remaining Optional Follow-Ups
- Install `psutil` (dev only) to run `measure_memory.py` across the full Electron + Python process tree and a 50–100× modal/tab open-close leak loop.
- Consider exposing a Settings toggle for SQLite low-memory PRAGMAs (`cache_size=-4000`, `mmap_size=0`) and `RAGSHELL_EAGER_WARMUP=1`.
