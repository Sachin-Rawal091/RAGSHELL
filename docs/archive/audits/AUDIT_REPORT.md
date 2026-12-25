# Ragshell Desktop Application — Comprehensive Software Audit Report

**Audit Date:** 2026-12-22  
**Auditor Role:** Senior Software Auditor (Architecture, Security, Reliability, Performance, Data, UI/UX, Release)  
**Scope:** Read-only audit of `D:\SACHIN RAWAL FILES\Projects\Ragshell` (no application source code modified)  
**Mode:** Static code review, local offline test/lint verification, and config/repository inspection. No live services, external registries, or production/user data (`ragshell.db`) were accessed.

---

## 1. Executive Summary

### Project Overview
- **Purpose:** Ragshell is a local-first visual RAG (Retrieval-Augmented Generation) builder, runner, and workflow comparison desktop application for developers and AI engineers.
- **Tech Stack:**
  - **Desktop shell & UI (`apps/desktop/`):** Electron `^45.7.0`, React `^18.3.1`, TypeScript `^5.7.3`, Vite `^6.1.0`, `@xyflow/react` `^12.4.2`, `echarts` `^6.1.0`, `lucide-react` `^0.475.0`.
  - **Local Engine (`engine/`, `nodes/`):** Python `>=3.11` (tested on `3.13.12`), FastAPI `0.162.0`, Uvicorn `>=0.54.0`, Pydantic `2.14.3`, LangGraph `1.2.20`, `langchain-core`, LiteLLM `1.113.5`, LanceDB `0.41.0`, `pypdf` `7.0.0`, `tiktoken`, SQLite (WAL mode).
  - **External Worker SDK (`sdk-python/`):** Zero-dependency stdlib `ThreadingHTTPServer` wrapper allowing isolated Python repos to run as workflow nodes.
- **Target OS:** Windows (primary tested platform), with partial cross-platform code paths for macOS (`darwin`) and Linux.
- **Database & External Services:** Local SQLite DB (`ragshell.db` / platform data dir) + local LanceDB vector store + optional user-configured LLM/embedding providers (Gemini, OpenAI, Anthropic, Ollama, etc.) and optional user-approved HTTP/external Python worker nodes.

### Architecture & Main User Flows
```
[Electron Renderer: React + React Flow + ECharts]
    │  (contextIsolation, sandbox, app://bundle, preload IPC)
    ▼
[Electron Main Process: main.ts]
    │  - Spawns Python FastAPI engine on loopback (127.0.0.1:<ephemeral>)
    │  - Bidirectional HMAC-SHA256 boot handshake + 192-bit Bearer token
    │  - X-Ragshell-Main-Secret for privileged IPC-backed routes
    │  - EncryptedSecretStore (safeStorage + .bak + 0o600 tmp)
    ▼
[Python FastAPI Engine: engine/server.py]
    ├── Workflows / Templates / Run History  ──▶ SQLite (engine/store.py, WAL + FK cascade)
    ├── RAG Execution (engine/executor.py)   ──▶ LangGraph + nodes/* + LanceDB + LiteLLM
    ├── Live Events                          ──▶ WebSocket (/runs/{id}/events, single-use ws-ticket)
    ├── Workflow Comparison & Eval Suite     ──▶ comparison_*, retrieval/context/reliability evaluators
    └── Wrapped External Workers             ──▶ engine/worker.py ──▶ sdk-python (loopback HTTP + token)
```

**Main User Flows:**
1. **Home:** Browse saved workflows and starter templates; create/open workflows or navigate to Settings / Comparison.
2. **Builder:** Drag/drop RAG components onto React Flow canvas, wire edges, edit node configs, save workflows, run live on canvas with real-time node coloring and Trace panel.
3. **Chat:** Execute query-mode workflows conversationally with live trace, citations, reruns, and follow-up turns.
4. **Workflow Comparison:** Select two saved workflows/templates (A vs B), run test suites across trials, inspect Overview / Statistical Analysis / Performance & Reliability / Topology / Test Cases, and export JSON/CSV scorecards.
5. **Settings & Providers:** Configure provider profiles, manage API keys via OS keychain (`safeStorage`), tune appearance/theme tokens, manage storage retention and wrapped Python workers.

### Overall Health & Release Readiness

| Metric | Assessment |
| --- | --- |
| **Overall Engineering Health** | **Good (B / 7.5 of 10)** for a local-first `0.1.0` alpha/beta; strong security architecture fundamentals, solid Python test suite (`85%` coverage), clean UX polish. |
| **Security Posture** | **Strong baseline, minor hardening gaps** — No Critical/High vulnerabilities confirmed in local static review; 2 Medium hardening items (`/secrets` auth boundary, `sdk-python` optional auth + body cap) plus 4 upstream ignored `orjson` advisories in CI. |
| **Code Quality / CI Hygiene** | **Needs cleanup** — `uv run ruff check` currently fails (`125` issues) and `ruff format --check` flags `18` files, which would fail GitHub Actions CI. |
| **Release Readiness** | **Not Ready for Public Distribution** — Missing `LICENSE`, missing desktop packaging/installer/code-signing/auto-update pipeline, missing React `ErrorBoundary`, and no live CVE audit verification in this offline pass. |

### Notable Strengths Observed
- **Electron Hardening:** `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, `webSecurity: true`, single-instance lock, `setWindowOpenHandler` deny, `will-navigate` allowlist, exact-port CSP header in production `app://bundle` mode (`apps/desktop/src/main/main.ts:549-554`).
- **Loopback Auth & Handshake:** Bidirectional HMAC-SHA256 boot verification (`/boot/verify`), per-launch Bearer token, `X-Ragshell-Main-Secret` on privileged paths/workers/trust/judge-grant routes, and single-use, run-scoped, expiring WebSocket tickets (`engine/server.py:2419-2450`).
- **Secrets & Redaction:** Zero hardcoded secrets found in source scan; `EncryptedSecretStore` uses `safeStorage` with atomic write + fail-closed corruption detection; `SecretRedactingFilter` & `RedactingFormatter` scrub live secrets including `uvicorn.access` args and tracebacks (`engine/logging_config.py:121-180`).
- **XSS / SQLi Defense:** Zero `dangerouslySetInnerHTML`, `innerHTML`, `eval`, or `new Function` in `apps/desktop/src`; all inspected dynamic SQL in `engine/store.py` uses parameterized `?` placeholders or static DDL/column names.
- **Database Integrity:** WAL mode, `PRAGMA foreign_keys = ON`, `PRAGMA foreign_key_check` on startup, pre-FK migration backup (`engine/store.py:392-410`).
- **SSRF & Subprocess Defenses:** DNS-pinned SSRF guard, redirect suppression, streaming byte caps (`nodes/http_node.py`, `engine/security.py`), scrubbed child env + isolated `python -I` subprocess (`nodes/code_node.py`).
- **Recent Memory Optimizations:** Static model-cost cache dedup, `BoundedNodeCache` raw-JSON removal, event-history cap (`12` runs), chat turn cap (`40`), live event cap (`500`), and lazy-loaded `ChatScreen`.

---

## 2. Findings Table

Severity scale: `Critical` (immediate exploit/data loss), `High` (release blocker / serious risk), `Medium` (meaningful defect, hardening gap, or maintainability risk), `Low` (minor polish, defense-in-depth, or hygiene).

| ID | Area | Severity | Status | Location | Issue | Impact | Fix | Effort |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **AUD-01** | Release | **High** | Confirmed | Repo root; `README.md:3` | No `LICENSE` file exists; README states `"License: Pending selection (deferred by maintainers)"`. | Legal blocker for distribution, open-source contributions, or enterprise adoption; downstream users have no grant of rights. | Select and commit an explicit `LICENSE` file (and matching `license` field in `pyproject.toml` / `apps/desktop/package.json`). | S |
| **AUD-02** | Release | **High** | Confirmed | `apps/desktop/package.json:1-30` | No installer, packaging (`electron-builder`/`electron-forge`), code signing, auto-updater, or uninstall configuration exists. | App can only be launched via `npm start` from source; cannot be safely shipped, signed, updated, or cleanly uninstalled by end users. | Add `electron-builder` (or Forge) config with bundled Python runtime strategy, NSIS/DMG/AppImage targets, code signing, and signed auto-update flow. | L |
| **AUD-03** | Security | **Medium** | Confirmed | `engine/server.py:1473-1499` | `PUT /secrets`, `PUT /secrets/{secret_ref:path}`, and `DELETE /secrets/{secret_ref:path}` enforce only `verify_token` (shared with renderer), unlike privileged internal routes (`/internal/paths/authorize`, `/workers/{id}/approve`, `/internal/judge-grants`, `/internal/trust-hashes`) which enforce `verify_main_secret`. | Renderer-originated code (or any holder of renderer bearer token) can overwrite or delete runtime provider secrets even though renderer is designed to go through Main IPC (`saveSecret`/`deleteSecret`). | Add `Depends(verify_main_secret)` to all `/secrets` write/delete endpoints (and review `POST /providers/reload-env` at `engine/server.py:1465`). | S |
| **AUD-04** | Security | **Medium** | Confirmed | `sdk-python/ragshell_sdk/server.py:227-235, 263-271, 402` | Standalone worker SDK: (a) skips Bearer auth silently when `RAGSHELL_WORKER_TOKEN` is empty; (b) calls `self.rfile.read(length)` with no max `Content-Length` cap; (c) sets no socket/request timeout; (d) never stops `_AsyncLoopThread` on `server_close()`. | If started standalone without token, any local process can invoke worker code; oversized `Content-Length` can OOM the worker; hung clients tie up worker threads; event-loop thread leaks on shutdown. | Require non-empty token unless explicitly opted into insecure mode; enforce max request body limit (e.g., 16–32 MiB); set handler `timeout`; add `loop_holder.stop()` in `finally` before `server_close()`. | S |
| **AUD-05** | Dependencies / Security | **Medium** | Confirmed | `.github/workflows/ci.yml:51-57`; `uv.lock` (`orjson==3.13.0`) | CI explicitly ignores 4 upstream `orjson==3.13.0` advisories (`PYSEC-2026-4403` through `PYSEC-2026-4406`). | Unpatched transitive JSON-parser vulnerabilities remain present (pulled via `langgraph-sdk` / `langsmith`). | Monitor upstream `orjson` patch release, pin fixed version once published, and remove the `--ignore-vuln` flags from CI. | S |
| **AUD-06** | Reliability | **Medium** | Confirmed | `apps/desktop/src/renderer/main.tsx` (0 matches across `apps/desktop/src`) | Zero React `ErrorBoundary` / `componentDidCatch` components and zero `window.onerror` / `unhandledrejection` handlers exist in renderer code. | Any uncaught render exception crashes the entire Electron UI to a blank screen with no recovery button or diagnostic details. | Wrap app root (and major screens: Builder, Chat, Comparison, Settings) in a themed `ErrorBoundary` with reload/copy-diagnostics recovery; add global `unhandledrejection` telemetry logging. | S |
| **AUD-07** | Reliability | **Medium** | Confirmed | `apps/desktop/src/main/main.ts:80-132, 200-243, 1081-1100` | (a) `sendEngineHttpJson` and `pollHealth` set no request timeout (`req.setTimeout`). (b) `will-quit` spawns `taskkill` detached without waiting for exit; on POSIX when `engineSpawnedWithShell` is true it kills only the shell PID (`SIGTERM`), not the process group (`-pid`). (c) Missing `uncaughtException`, `unhandledRejection`, `unresponsive`, and `child-process-gone` handlers (only `render-process-gone` at line `463`). | Hung engine can stall Electron IPC calls indefinitely; orphaned engine/worker processes may remain after quit on macOS/Linux (or racing Windows exit); main-process crashes lack structured crash logs. | Add request timeouts + abort handling in `sendEngineHttpJson`; use `spawnSync("taskkill", ...)` or bounded await on quit and `-pid` kill on POSIX; register main-process crash & `unresponsive` handlers writing to local logs. | M |
| **AUD-08** | Architecture | **Medium** | Confirmed | `apps/desktop/src/renderer/App.tsx` (2,073 lines), `RunView.tsx` (1,557 lines), `SettingsScreen.tsx` (1,415 lines); `ProviderSettingsModal.tsx` (941 lines) vs `ProvidersSettingsPanel.tsx` (664 lines); `engine/server.py` (2,515 lines); `engine/store.py` (2,020 lines) | Several "god files" and duplicated provider-management UI (`ProviderSettingsModal` vs `ProvidersSettingsPanel`). | High cognitive load, elevated regression risk during edits, and divergence between modal and settings-page provider behavior. | Incrementally split `server.py` into FastAPI `APIRouter` modules, split `App.tsx`/`RunView.tsx`/`SettingsScreen.tsx` by feature hooks/subcomponents, and unify shared provider UI logic. | L |
| **AUD-09** | Code Quality / CI | **Medium** | Confirmed | `tests/test_evaluation_suite.py` (28), `tests/test_retrieval_evaluator.py` (21), `engine/workflow_compare.py` (21), `engine/reliability_evaluator.py` (13), `engine/context_evaluator.py` (9), + others | `uv run ruff check` fails with **125 errors** (`118 E501`, `4 F401`, `3 I001`; 7 auto-fixable) and `uv run ruff format --check` reports **18 files** needing reformatting (79 already formatted). | Breaks `.github/workflows/ci.yml:37-40` lint/format gate immediately on push/PR. | Run `uv run ruff check --fix` and `uv run ruff format`, then wrap remaining long lines (`E501`) cleanly. | S |
| **AUD-10** | Data & Privacy | **Medium** | Confirmed | `engine/store.py:69`; `README.md:49-50` | `RAGSHELL_STORE_TRACE_PAYLOADS` defaults to `"full"` (stores full queries, chunks, and LLM outputs in SQLite), and `RAGSHELL_RETENTION_DAYS` / `RAGSHELL_MAX_RUNS` default to unset (disabled). No user-facing DB backup/restore UI or privacy policy document exists. | Unbounded SQLite growth and long-term plaintext retention of potentially sensitive local documents/queries on disk. | Document data retention clearly; expose retention/purge and trace-payload-mode controls in Settings (with optional default cap) and add one-click SQLite backup/restore via `sqlite3.backup`. | M |
| **AUD-11** | Reliability / Testing | **Medium** | Confirmed | `engine/store.py:387, 2018`; `engine/server.py:378-385`; `pytest` output | `RunStore` defines `close()` (`line 2018`) but lacks `__enter__`/`__exit__`, and `engine/server.py:_lifespan` never calls `app_instance.state.store.close()` on shutdown. `pytest` emits **50 warnings**, dominated by `ResourceWarning: unclosed database`. | Delayed WAL checkpointing and leaked SQLite file descriptors in tests, CLI commands, and server restarts. | Implement `__enter__`/`__exit__` on `RunStore`, call `store.close()` in `_lifespan` `finally` block (after `stop_all()`), and close `RunStore` instances cleanly in tests. | S |
| **AUD-12** | Testing | **Medium** | Confirmed | `pytest --cov` output: `engine/cli.py` (0%, 116 stmts), `engine/export_schemas.py` (0%, 24 stmts), `engine/sdk_installer.py` (63%), `nodes/code_node.py` (69%), `nodes/control_flow.py` (74%), `engine/worker.py` (76%) | While overall backend coverage is strong (`85%` across `10,918` statements), CLI entrypoint, schema export, SDK installer, sandboxed code node, and worker lifecycle have significant uncovered branches; renderer has unit/util tests (`131` passing) but no automated React component/E2E CI tests. | Regressions in CLI startup, code-node isolation, worker installation, or React UI wiring can slip past CI. | Add smoke tests for `cli.py` and `export_schemas.py`, expand `sdk_installer.py`/`code_node.py`/`worker.py` edge-case tests, and add minimal Playwright/Electron smoke E2E in CI. | M |
| **AUD-13** | Security | **Low** | Confirmed | `engine/server.py:2272-2306` | `GET /comparisons/{comparison_id}/export?format=csv` writes string fields (`metric_id`, `missing_reason`, etc.) directly via `csv.writer` without spreadsheet formula-injection neutralization (`=`, `+`, `-`, `@`, `\t`, `\r`). | If an untrusted workflow/metric string starts with a formula trigger and the user opens the CSV in Excel/Sheets, formula execution could occur. | Prefix string cells starting with `=`, `+`, `-`, `@`, `\t`, or `\r` with `'` while leaving real numeric cells (like negative deltas `-0.08`) untouched. | S |
| **AUD-14** | Security | **Low** | Confirmed | `apps/desktop/index.html:7-9` | Fallback `<meta http-equiv="Content-Security-Policy">` allows wildcard loopback ports (`connect-src 'self' http://127.0.0.1:* ws://127.0.0.1:*`) and `style-src 'self' 'unsafe-inline'`. Overridden by exact-port header in production `app://bundle` (`main.ts:551-554`). | Only applies during Vite dev mode or headerless file loads, widening loopback connect surface slightly during development. | Document clearly as dev-only fallback and keep production exact-port HTTP header test-verified in CI. | S |
| **AUD-15** | Security | **Low** | Confirmed | `apps/desktop/src/main/secretStore.ts:222, 233`; `engine/store.py:387-403` | `secretStore.ts` creates temp files with `0o600` (`line 222`), but `copyFileSync(this.filePath, `${this.filePath}.bak`)` (`line 233`) does not explicitly `chmod` the `.bak` file to `0o600` on POSIX. SQLite DB/`-wal`/`-shm` files and rotating log files also rely on default umask instead of explicit `0o600`. | On shared multi-user Linux/macOS hosts with permissive umask, backup secret blobs, trace DBs, or logs may be group/world-readable. | Call `chmodSync(..., 0o600)` on `.bak` and POSIX `os.chmod(..., 0o600)` on DB/log files and `0o700` on data/log directories (skip gracefully on Windows). | S |
| **AUD-16** | Security | **Low** | Confirmed | `apps/desktop/src/main/main.ts:280-292` | Engine spawn forwards full `process.env` and uses `shell: true` fallback on Windows (`useShell = process.platform === "win32"` when invoked via command lookup). | Unrelated host environment variables are inherited by the engine (intentional for Ollama/proxy/`.env`, low risk locally); `shell: true` requires extra care around command arguments. | Keep argument arrays static/hardcoded (never user-derived) and consider an opt-in/documented allowlist or minimal denylist for unrelated sensitive env vars if desired. | S |
| **AUD-17** | Reliability | **Low** | Confirmed | `apps/desktop/src/renderer/api.ts:135-145` | Renderer `request()` helper invokes `fetch()` without an `AbortController` timeout. | If the engine hangs on a slow endpoint (e.g., model discovery or provider test), renderer requests wait indefinitely with a stuck spinner. | Add optional per-request timeout via `AbortController` (generous default for long runs/comparisons, shorter for metadata/health calls). | S |
| **AUD-18** | Data / Hygiene | **Low** | Confirmed | Repo root `ragshell.db` (`4,354,048 bytes`, untracked) | Legacy repo-root `ragshell.db` remains in the working directory after migration (`engine/paths.py`), gitignored via `*.db`. | Minor disk duplication / developer confusion about which DB is live (`ragshell.db` vs OS user-data directory). | Document clearly in README/troubleshooting which DB path is active and provide an optional manual archive/cleanup hint. (Not modified during audit.) | S |
| **AUD-19** | Compatibility | **Low** | Suspected | `engine/paths.py:43-46`; `engine/security.py:446, 480, 504`; `engine/worker.py:47-49, 194`; `nodes/code_node.py:148-150, 174, 232`; `apps/desktop/src/main/main.ts:280, 1076-1097` | Platform-specific branches exist for Windows, macOS, and Linux, but CI runs primarily on Linux/Windows and local verification ran only on Windows 11. `main.ts:1093` shell-kill path on POSIX is unverified in live execution. | Potential subtle path/signal/keychain/DPI bugs on macOS (`darwin`) and Linux desktops (e.g., `libsecret` absence, Wayland scaling, POSIX process-group termination). | Test end-to-end on macOS and Linux runners before claiming cross-platform GA support; document exact supported OS versions in README. | M |
| **AUD-20** | UI/UX & Accessibility | **Low** | Confirmed | `apps/desktop/index.html:19-20`; `apps/desktop/src/renderer/` | Good baseline (`0` clickable `div`/`span` handlers, `122` `aria-label`s, `89` `role=` attributes, `@media (prefers-reduced-motion: reduce)` at `styles.css:680`, broad `:focus-visible` coverage). However, automated axe/keyboard-trap checks across modals, React Flow canvas, and ECharts visualizations have not been run. | Screen-reader users or keyboard-only users may encounter unlabeled chart/canvas interactions or missing focus restoration after closing dialogs. | Run a manual keyboard-only + screen-reader walkthrough and add `aria-label`/summary tables for key ECharts views; keep pre-CSS splash background (`#141414`) aligned with active user theme if persisted. | M |
| **AUD-21** | Documentation & Privacy | **Low** | Confirmed | Repo root docs (`README.md`, `SECURITY.md`, `CHANGELOG.md`, `DESIGN.md`); `AgentLog.md` (34 KB), `Changes.md` (47 KB), `bug.md` (28 KB), `Memory.md` (12 KB), `Progress.md` (10 KB) | Good `README.md` and `SECURITY.md` exist, but there is no `PRIVACY.md` explaining what leaves the machine (provider API calls, external judge grants, HTTP nodes, wrapped workers) and no `CONTRIBUTING.md`. Repo root also holds several large internal agent/progress log markdown files. | Users evaluating local-first privacy guarantees lack a single concise data-flow/privacy policy; new contributors see cluttered root documentation. | Add a concise `PRIVACY.md` (and `CONTRIBUTING.md`), and consider archiving internal logs under `docs/history/` or `.gitignore` as appropriate before v1.0 release. | S |

---

## 3. Top 10 Priorities

1. **Fix Ruff lint & formatting drift (`AUD-09`)** — 125 lint errors and 18 unformatted files currently break CI.
2. **Add React `ErrorBoundary` + global error handlers (`AUD-06`)** — Prevents blank-screen UI crashes on any unexpected render error.
3. **Require `verify_main_secret` on `/secrets` write/delete routes (`AUD-03`)** — Closes a clear privilege-boundary inconsistency between renderer and Electron Main.
4. **Harden `sdk-python` worker server (`AUD-04`)** — Enforce token by default, cap `Content-Length`, add socket timeout, stop `_AsyncLoopThread` on shutdown.
5. **Fix `RunStore` lifecycle (`AUD-11`)** — Add `__enter__`/`__exit__`, call `store.close()` in FastAPI `_lifespan`, and clear 50 `ResourceWarning`s.
6. **Add IPC/HTTP timeouts and robust quit cleanup (`AUD-07`, `AUD-17`)** — Prevent hung IPC calls and orphaned POSIX/Windows child processes; log main-process crashes.
7. **Select and add a `LICENSE` file (`AUD-01`)** — Immediate legal blocker before any public release.
8. **Build desktop packaging, code signing & auto-update pipeline (`AUD-02`)** — Required before shipping installers to users.
9. **Neutralize CSV formula injection (`AUD-13`) & tighten POSIX `.bak`/DB/log permissions (`AUD-15`)** — Low-effort, high-value defense-in-depth wins.
10. **Track `orjson` advisories (`AUD-05`) & add data-retention/backup controls + `PRIVACY.md` (`AUD-10`, `AUD-21`)** — Keeps dependencies clean and matches Ragshell's local-first promise.

---

## 4. Action Plan

### Fix Now (Immediate, Low Effort, High Impact)
- `AUD-09`: Run `uv run ruff check --fix && uv run ruff format` and resolve remaining `E501` lines so CI goes green.
- `AUD-03`: Add `Depends(verify_main_secret)` to `PUT /secrets`, `PUT /secrets/{secret_ref:path}`, and `DELETE /secrets/{secret_ref:path}`.
- `AUD-06`: Add root + screen-level React `ErrorBoundary` components and `unhandledrejection` logging.
- `AUD-11`: Add `RunStore.__enter__`/`__exit__` and call `app_instance.state.store.close()` inside `_lifespan`.
- `AUD-13`: Escape formula-leading string cells in CSV scorecard export without altering negative numeric values.
- `AUD-04`: Cap `Content-Length`, add request timeout, require token unless opted out, and stop `_AsyncLoopThread` on shutdown in `sdk-python/ragshell_sdk/server.py`.

### Fix Before Release (Blockers & Production Readiness)
- `AUD-01`: Choose and commit `LICENSE` and update package metadata.
- `AUD-02`: Implement installer packaging (`electron-builder` or Forge), bundled Python strategy, code signing, auto-update verification, and uninstall cleanup.
- `AUD-07` & `AUD-17`: Add timeouts to `sendEngineHttpJson`, `pollHealth`, and renderer `fetch`; improve POSIX `-pid` kill and Windows bounded exit; add Main-process crash handlers (`uncaughtException`, `unhandledRejection`, `unresponsive`, `child-process-gone`).
- `AUD-05`: Upgrade `orjson` once upstream patch is published and remove `--ignore-vuln` flags; run live `npm audit` and `pip-audit` in CI.
- `AUD-15`: Enforce `0o600` on `.bak`, SQLite DB/`-wal`/`-shm`, and log files on POSIX.
- `AUD-10` & `AUD-21`: Add `PRIVACY.md`, surface trace-payload/retention/purge/backup controls in Settings, and document exact supported OS versions.
- `AUD-19`: Verify runtime behavior on macOS and Linux (including Wayland/HiDPI scaling and Keychain/libsecret).

### Fix Later (Incremental Quality & Maintainability)
- `AUD-08`: Decompose `App.tsx`, `RunView.tsx`, `SettingsScreen.tsx`, `engine/server.py`, and `engine/store.py`; deduplicate `ProviderSettingsModal.tsx` vs `ProvidersSettingsPanel.tsx`.
- `AUD-12`: Add tests for `engine/cli.py`, `engine/export_schemas.py`, `sdk_installer.py`, `code_node.py`, `worker.py`, and Playwright/Electron E2E smoke tests.
- `AUD-14`: Keep dev-only `index.html` CSP documented and verify production exact-port CSP header in automated tests.
- `AUD-16`: Review minimal env-var allowlist/denylist for spawned engine process.
- `AUD-18`: Clarify legacy repo-root `ragshell.db` note in README/docs.
- `AUD-20`: Complete manual keyboard-only and screen-reader accessibility audit (modals, canvas, ECharts summaries).

---

## 5. Coverage Ledger

### Checked (Verified Directly)
- **Test Suites & Coverage:**
  - Backend: `uv run pytest --cov=engine --cov=nodes --cov-report=term -q` → **`232 passed, 50 warnings`** in `65.43s`; **`85%` total line coverage** (`10,918` statements, `1,658` missed).
  - Frontend (verified immediately prior with no code changes since): `npm test` → **`131/131 passed`**; `npm run build` (`0`), `npm run build:electron` (`0`).
- **Lint & Format:** `uv run ruff check --statistics` + per-file breakdown (`125` errors); `uv run ruff format --check` (`18` files need reformat, `79` clean).
- **Security Scans (Offline Static):**
  - Hardcoded secret regex scan across `engine/`, `nodes/`, `apps/desktop/src/`, `sdk-python/`, `scripts/` → `0` hits.
  - XSS sink scan (`dangerouslySetInnerHTML`, `innerHTML`, `eval`, `new Function`) across `apps/desktop/src/` → `0` hits.
  - Route auth inventory across all `@app.*` routes in `engine/server.py` (lines `773-2419`) confirming exact `verify_token` vs `verify_main_secret` usage.
  - Electron `BrowserWindow`/CSP/IPC/secret-store review (`main.ts`, `preload.ts`, `secretStore.ts`, `pathDialog.ts`, `index.html`).
  - `sdk-python/ragshell_sdk/server.py` auth, body parsing, and thread lifecycle review.
  - SQL f-string inspection in `engine/store.py` (all parameterized or static DDL/column names).
- **Reliability & A11y Checks:**
  - Crash/error handler inventory (`ErrorBoundary`, `window.onerror`, `unhandledrejection`, `render-process-gone`, `unresponsive`).
  - A11y static counts (`0` clickable `div`/`span`, `122` `aria-label`, `89` `role=`, `prefers-reduced-motion`, `:focus-visible`).
  - `RunStore` connection lifecycle (`close()` vs `_lifespan`).
  - `.github/workflows/ci.yml` and `.github/dependabot.yml` inspection.
  - Root repo docs, `pyproject.toml`, `apps/desktop/package.json`, and `uv.lock` pinned versions of key packages.

### Partly Checked
- **Large Source Files (Sampled/Targeted, Not Every Line):**
  - `engine/server.py` (2,515 lines) — checked lifespan, auth deps, `/secrets`, `/export`, WS streaming.
  - `engine/store.py` (2,020 lines) — checked connection setup, pragmas, dynamic SQL f-strings, trace payload mode, `close()`.
  - `apps/desktop/src/renderer/{App.tsx,RunView.tsx,SettingsScreen.tsx}` — checked structure/line counts, error handling, a11y patterns, lazy loading (not a full line-by-line review of all ~5,000 lines).
  - `engine/logging_config.py` — checked secret redaction & rotating file handler attachment (lines 121–272).
  - `apps/desktop/src/renderer/api.ts` — checked full file (`1-648`).
- **Cross-platform OS Paths:** Audited `win32`/`darwin`/POSIX branches statically; runtime only exercised on Windows.
- **UI/UX & Screen Scaling:** Visual checks previously verified on Windows Electron desktop; formal WCAG contrast/screen-reader matrix not run across every modal and chart.

### Not Checked (and Why)
- **Live CVE Database Scans (`npm audit` / `pip-audit`):** Skipped to respect the offline/no-live-services constraint (only CI's recorded `orjson` ignores were inspected). Run both in an online environment or CI before release.
- **Dependency License Compatibility Matrix:** Not fetched from PyPI/npm registries offline; verify transitive licenses (especially `lancedb`, `litellm`, `pypdf`, `echarts`, `electron`) before finalizing `LICENSE`.
- **Installer, Code Signing, Auto-Update & Uninstall Runtime Testing:** Not applicable yet because no packaging/installer config exists (`AUD-02`).
- **macOS & Linux Live Runtime Testing:** Audit environment is Windows 11; POSIX signal handling, `libsecret`/Keychain, and Wayland/Retina DPI scaling could not be executed.
- **Live External LLM / Embedding Provider Calls:** Intentionally skipped to avoid touching external APIs, consuming quota, or reading secrets.
- **Actual `ragshell.db` User Data Contents:** Intentionally untouched per audit rules to protect user/production data.
- **Full Startup Cold-Boot Profiling & Long-Running Soak/Crash-Recovery Fuzzing:** Memory optimizations were verified previously, but cold-boot timing breakdown and forced `SIGKILL` recovery drills were not executed in this read-only pass.

---

## 6. Remediation Status (2026-12-22)

Applied root-cause fixes per user approval (`AUD-01` skipped, `AUD-02` skeleton only, `AUD-08` deferred):

| ID | Status | Summary of Fix / Disposition |
| --- | --- | --- |
| **AUD-01** | Skipped (User Decision) | `LICENSE` left undecided for now. |
| **AUD-02** | Skeleton Added | Added `apps/desktop/electron-builder.yml` and `docs/RELEASE.md` (no new packaging deps/keys committed yet). |
| **AUD-03** | **Fixed** | Added `Depends(verify_main_secret)` to `PUT /secrets`, `PUT /secrets/{secret_ref:path}`, and `DELETE /secrets/{secret_ref:path}` in `engine/server.py`; Electron Main sends `X-Ragshell-Main-Secret` on all 3 calls. |
| **AUD-04** | **Fixed** | `sdk-python/ragshell_sdk/server.py` now requires auth token by default (`allow_insecure_no_auth=False`), caps `Content-Length` (`16 MiB`, HTTP `413`), sets `30s` handler timeout, and stops `_AsyncLoopThread` on `server_close()`. |
| **AUD-05** | Open (Upstream) | `orjson==3.13.0` CI ignores remain pending upstream patch release on PyPI. |
| **AUD-06** | **Fixed** | Added accessible themed `ErrorBoundary.tsx` wrapping app root (`main.tsx`) and active screens (`App.tsx`), plus global `error` and `unhandledrejection` handlers. |
| **AUD-07** | **Fixed** | Added `req.setTimeout` on `sendEngineHttpJson` (`15s` default, `120s` worker approve) and `pollHealth` (`2.5s`), bounded `spawnSync("taskkill")` on Windows, detached POSIX process-group kill (`-pid`), and Main crash logger (`uncaughtException`, `unhandledRejection`, `child-process-gone`, `unresponsive`). |
| **AUD-08** | Deferred (User Decision) | Giant file splits (`App.tsx`, `RunView.tsx`, `SettingsScreen.tsx`, `server.py`, `store.py`) deferred to a dedicated refactor PR. |
| **AUD-09** | **Fixed** | Fixed all Ruff lint (`125` → `0`) and format (`18` files → `0`) issues. |
| **AUD-10** | Partially Fixed | Added `PRIVACY.md` documenting storage paths, retention env vars, and network boundaries. UI backup/restore widget remains a future enhancement. |
| **AUD-11** | **Fixed** | Added `RunStore.__enter__`/`__exit__`, fixed `cli.py` store closing, and added ownership-aware shutdown closing (`close_store_on_shutdown`) in `engine/server.py:_lifespan`. Eliminated all `ResourceWarning: unclosed database` warnings (`50` → `20` total warnings). |
| **AUD-12** | **Fixed (Partial Expansion)** | Added `tests/test_audit_fixes.py` (covering `/secrets`, SDK hardening, store lifecycle/chmod, CSV escaping, `cli.py` smoke, `export_schemas.py` refactor/smoke) and `apps/desktop/tests/auditFixes.test.ts` (covering `httpUtils`, `.bak` POSIX perms, `ErrorBoundary`/Main hardening contracts). |
| **AUD-13** | **Fixed** | CSV scorecard export (`engine/server.py`) now prefixes string cells starting with `=`, `+`, `-`, `@`, `\t`, or `\r` with `'` while leaving numeric values untouched. |
| **AUD-14** | **Fixed** | Documented `<meta>` CSP in `apps/desktop/index.html` as dev/fallback only (overridden by exact-port HTTP header in production). |
| **AUD-15** | **Fixed** | Enforced POSIX owner-only permissions (`0o600` files / `0o700` dirs) on `.bak` secrets (`secretStore.ts`), SQLite DB/`-wal`/`-shm` (`engine/store.py`), and log dir/files (`engine/logging_config.py`). |
| **AUD-16** | Documented | Confirmed engine spawn args are static/internal only and documented why `process.env` inheritance is intentional in `apps/desktop/src/main/main.ts`. |
| **AUD-17** | **Fixed** | Extracted `apps/desktop/src/renderer/utils/httpUtils.ts` with `AbortController` timeout (`30s` default for metadata routes, disabled on long-running `/runs`, `/comparisons`, `/providers/test`, `/workers/register`). |
| **AUD-18** | **Fixed** | Documented legacy repo-root `ragshell.db` migration and manual cleanup note in `README.md` and `PRIVACY.md`. |
| **AUD-19** | Documented | Documented Windows-tested vs pending macOS/Linux live verification in `README.md` and `docs/RELEASE.md`. |
| **AUD-20** | Open (Follow-up) | Manual keyboard-only/screen-reader walkthrough remains recommended before v1.0 GA. |
| **AUD-21** | **Fixed** | Added `PRIVACY.md` and `docs/RELEASE.md` and linked them from `README.md`. |

### Post-Fix Verification Results
- `uv run ruff check`: **All checks passed** (`0` errors)
- `uv run ruff format --check`: **101 files already formatted**
- `uv run pytest -q`: **`242 passed, 20 warnings` in `46.73s`** (remaining 20 warnings are upstream Pydantic/LiteLLM `TypedDict ReadOnly` notices; all 30 SQLite `ResourceWarning`s eliminated)
- `npm test` (`apps/desktop`): **`137/137 passed`**
- `npm run build` (`apps/desktop`): **Exit `0`**
- `npm run build:electron` (`apps/desktop`): **Exit `0`**
