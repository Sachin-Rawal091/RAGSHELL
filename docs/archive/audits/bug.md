# Ragshell Bug List

Generated: 2026-12-15  
Target: `D:\SACHIN RAWAL FILES\Projects\Ragshell`  
Basis: read-only static review and read-only inspection of `ragshell.db`. No application code was changed; this file is the only change. Tests, builds, CVE scans, and exploit PoCs were not run.

Some project files changed during the audit. Findings and line numbers below reflect the current working tree.

## Severity legend

- **High**: credential/data theft, arbitrary code execution, or a release blocker with realistic impact.
- **Medium**: defense-in-depth gap, data-loss/reliability issue, or a security issue requiring a local precondition.
- **Low**: hardening, hygiene, documentation, or product-quality issue.

## Summary

| ID | Severity | Area | Issue |
|---|---|---|---|
| H-01 | High | Security | Graph-supplied `api_base` can exfiltrate provider keys and enable SSRF |
| H-02 | High | Security/Privacy | Loaders can read arbitrary local files; combined with H-01 this enables file exfiltration |
| H-03 | High | Privacy | Full documents, prompts, and traces are persisted unencrypted with no retention or deletion |
| H-04 | High | Supply chain | Electron 34 is end-of-life and there is no update mechanism |
| H-05 | High | Security | A bearer token can register an auto-approved arbitrary-command worker |
| H-06 | High | Security | Wrapped workers inherit the full engine environment, including provider keys |
| H-07 | High | Release architecture | The app is not packageable for end users: it requires the source repo, `.venv`/`uv`, and repo-relative data paths |
| M-01 | Medium | Security | Port-allocation race can capture the engine token and all synced secrets |
| M-02 | Medium | Electron hardening | No CSP, navigation/window-open/permission handlers, explicit sandbox, or subframe check on token IPC |
| M-03 | Medium | Validation | Index/workflow/provider path inputs are insufficiently validated |
| M-04 | Medium | Reliability | Secret-store writes are non-atomic; corruption can erase all keys |
| M-05 | Medium | Reliability/Data | No crash recovery for runs, no run deletion/retention, no FK enforcement, and no single-instance lock |
| M-06 | Medium | Reliability/DoS | Unbounded node cache, large in-memory loads, no request/node limits or timeouts |
| M-07 | Medium | Repository hygiene | `.gitignore` misses `node_modules/` and `.ragshell/`, risking data/repo leakage |
| M-08 | Medium | Data consistency | Index record reports a fresh index while the LanceDB directory is empty |
| M-09 | Medium | Reliability | Folder loader silently converts missing/read errors into empty output |
| M-10 | Medium | Legal/Process | No project license, third-party notices, SBOM/SCA, CI, E2E, or coverage |
| L-01 | Low | Security | FastAPI `/docs` and `/openapi.json` are not token-protected |
| L-02 | Low | Security | Renderer has a fallback `dev-token` credential |
| L-03 | Low | Security | `.env` provider keys are plaintext and the engine inherits the full shell environment |
| L-04 | Low | Security | WebSocket token is accepted in the query string |
| L-05 | Low | Product | No unsaved-changes guard or undo/redo |
| L-06 | Low | Observability | Logs are stdout-only; documented structured logs are not implemented |
| L-07 | Low | Docs/Process | No `SECURITY.md`, `CHANGELOG`, or `.editorconfig` |

---

## High-severity issues

### H-01: Graph-supplied `api_base` can exfiltrate provider keys and enable SSRF

- **Severity:** High
- **Location:** `nodes/llm.py:52`, `nodes/llm.py:97`, `nodes/llm.py:106-107`; `nodes/embedder.py:52`, `nodes/embedder.py:85`, `nodes/embedder.py:127-128`; `engine/providers.py:595-643`
- **Evidence:** Node config exposes `api_base`; the LLM and embedder nodes pass it as `explicit_api_base=cfg.api_base`; `resolve_provider_connection()` accepts it, resolves the provider API key from runtime secrets or env, and returns both; the node then sets `kwargs["api_base"]` and `kwargs["api_key"]`. `tests/test_providers.py:202-230` proves the resolved API key is forwarded to LiteLLM, and `tests/test_providers.py:102-110` proves a custom profile base is resolved. There is no allowlist, scheme check, or private-address block.
- **Impact:** A shared, imported, or otherwise untrusted graph can point a provider at an attacker-controlled host and receive the user's provider key. It can also make the engine send requests to loopback services, LAN hosts, or cloud metadata endpoints (SSRF). The issue affects both keychain and `.env` keys.
- **Suggested fix:** Treat provider connections as trusted configuration, not graph data. Allowlist legitimate provider origins; require explicit user consent for any custom base URL; reject non-HTTPS and private/link-local/metadata addresses (except user-approved loopback Ollama); never pair an env/keychain credential with an untrusted graph-supplied base.

### H-02: Loaders can read arbitrary local files; combined with H-01 this enables file exfiltration

- **Severity:** High
- **Location:** `nodes/loader.py:23`, `nodes/loader.py:39`, `nodes/loader.py:139-158`, `nodes/loader.py:176-188`
- **Evidence:** `FolderLoaderConfig.folder_path` and `FileLoaderConfig.file_path` are plain strings. `run_folder_loader()` calls `Path(cfg.folder_path)` and `rglob()`/`glob()`; `run_file_loader()` calls `Path(cfg.file_path)` and reads it. There is no confinement to the project, to a user-approved directory, or to a capability token.
- **Impact:** An untrusted or shared workflow can read `~/.ssh`, browser profiles, source trees, or other user data. Combined with H-01, the contents can be embedded and sent to an attacker-controlled LLM endpoint.
- **Suggested fix:** Require paths to be selected through the native picker or explicitly approved per run; canonicalize and enforce an approved-root allowlist; reject absolute paths and `..` escapes in shared graphs; cap file size/type; show a data-sharing warning before cloud calls.

### H-03: Full documents, prompts, and traces are persisted unencrypted with no retention or deletion

- **Severity:** High
- **Location:** `engine/store.py:15-96`, `engine/store.py:192-239`; `engine/server.py` has no `DELETE /runs/{run_id}` route
- **Evidence:** `run.graph_snapshot` stores the full graph; `node_run.inputs` and `node_run.outputs` store serialized node data; `write_node_run()` persists both blobs. The current `ragshell.db` is 4,308,992 bytes with 12 runs, 53 node runs, maximum input 210,380 bytes, and maximum output 210,341 bytes. It contains full ingestion documents and prompts. No encryption, retention policy, or delete-run endpoint exists.
- **Impact:** Sensitive documents, queries, prompts, and model outputs persist indefinitely in the project root and are readable by anyone/anything with access to the file or its backups. This is a privacy/compliance issue even though provider keys themselves are not stored here.
- **Suggested fix:** Add opt-in trace retention, encrypt the store at rest, redact sensitive fields, add run deletion/purge/export endpoints, enforce a retention window, and store the database under `app.getPath("userData")` with restrictive ACLs.

### H-04: Electron 34 is end-of-life and there is no update mechanism

- **Severity:** High
- **Location:** `apps/desktop/package.json:25`; no electron-builder/forge/updater configuration
- **Evidence:** The desktop package declares `"electron": "^34.2.0"` and the installed runtime is 34.5.8. Electron 34 is outside the vendor's supported release window; no updater, signing, or release channel exists.
- **Impact:** Users run an unpatched Chromium/Electron stack with known and future vulnerabilities, and there is no way to deliver security fixes. Combined with the absent packaging pipeline, the project cannot responsibly distribute a desktop build.
- **Suggested fix:** Move to a supported Electron major, add automated dependency updates and SCA, and add signed builds plus an update mechanism before distributing installers.

### H-05: A bearer token can register an auto-approved arbitrary-command worker

- **Severity:** High
- **Location:** `engine/server.py:446-574`, especially `engine/server.py:454-455`, `engine/server.py:507-517`, and `engine/server.py:556`; `engine/worker.py:118-159`
- **Evidence:** `POST /workers/register` accepts an arbitrary `command` list, an arbitrary `cwd`, and `secret_refs`. It immediately calls `WorkerManager.start_worker()`, which uses `subprocess.Popen()` with that command. The record is then stored with `approved_hash=cmd_hash`, so the command is approved automatically. The separate approve endpoint is therefore not a gate for first registration.
- **Impact:** The engine bearer token is effectively an arbitrary-code-execution capability. Anyone who obtains the token (see M-01) can run any executable as the user, with the engine's environment and selected secrets. A compromised renderer or a malicious local process that reads the token can escalate to full user-level code execution.
- **Suggested fix:** Do not auto-approve commands. Require an explicit, user-visible approval before the first execution and after every command/cwd/secret change. Restrict registration to detected Python interpreters and entrypoints, validate `repo_path`/`cwd`, and keep worker management behind a stronger, separate trust boundary.

### H-06: Wrapped workers inherit the full engine environment, including provider keys

- **Severity:** High
- **Location:** `engine/worker.py:141-146`; `engine/server.py:245-246`; `engine/server.py:266-286`
- **Evidence:** `WorkerManager.start_worker()` starts with `env = os.environ.copy()`, then adds worker variables and requested secrets. `create_app()` calls `load_project_env()` before starting, so provider keys from `.env` are in `os.environ`. Any wrapped worker (user-supplied code) can read `GEMINI_API_KEY`, `OPENAI_API_KEY`, and any other inherited secret. If `RAGSHELL_AUTH_TOKEN` is present in the environment, that is inherited too.
- **Impact:** Running an untrusted wrapped repository can silently exfiltrate every provider credential available to the engine, defeating the "only selected secrets" intent of `secret_refs`.
- **Suggested fix:** Build a minimal allowlisted environment (`PATH`, `SystemRoot`, locale, temp) and inject only explicitly approved secrets under explicit names. Never inherit provider/auth variables. Ideally run workers under a restricted OS account/container with network and filesystem controls.

### H-07: The app is not packageable for end users

- **Severity:** High
- **Location:** `apps/desktop/src/main/main.ts:157-185`; `apps/desktop/src/main/pathDialog.ts:34-60`; `engine/cli.py:102-128`; `engine/server.py:183`; `apps/desktop/package.json:6-28`
- **Evidence:** `resolveProjectRoot()` requires a directory containing `pyproject.toml` and `engine/`. The engine spawn path requires `.venv/Scripts/python.exe`, `.venv/bin/python`, or the `uv` executable. The database defaults to `ragshell.db` and LanceDB to `.ragshell/lancedb`, both relative to the project root used as `cwd`. There is no bundled Python runtime, installer, signing, notarization, or updater.
- **Impact:** The app only works from a prepared source checkout. A packaged app in `Program Files` would fail to find its engine or would lack write permission for the DB/vector store. There is no supported way to install, update, or uninstall it safely.
- **Suggested fix:** Bundle a frozen Python engine or a managed runtime, resolve assets from Electron resources, store mutable data in `app.getPath("userData")`, and add a packaging/signing/update pipeline.

---

## Medium-severity issues

### M-01: Port-allocation race can capture the engine token and all synced secrets

- **Severity:** Medium
- **Location:** `apps/desktop/src/main/main.ts:89-99`, `apps/desktop/src/main/main.ts:153-175`, `apps/desktop/src/main/main.ts:209-216`, `apps/desktop/src/main/main.ts:69-75`; `engine/worker.py:34-38`
- **Evidence:** `getFreePort()` binds port 0, records the port, closes the socket, and later spawns the engine on that port (TOCTOU). Health polling sends `Authorization: Bearer <engineToken>` to whatever is listening on that port. If an attacker wins the race, the attacker receives the token; the subsequent `syncAllSecretsToEngine()` then sends every decrypted secret in the request body. Worker port allocation uses the same bind-then-close pattern.
- **Impact:** A local process running as another user (or a race-triggering process) can capture the engine token and all keychain secrets. The new worker-registration API then turns that token into arbitrary code execution (H-05).
- **Suggested fix:** Bind the listening socket in the privileged parent and pass the inherited socket to the engine, or authenticate the engine with a one-time challenge before sending any secrets. Pass the token via stdin/pipe instead of argv, and do not send secrets until the engine proves possession of a per-launch key.

### M-02: Missing Electron CSP, navigation, permission, and sandbox hardening

- **Severity:** Medium
- **Location:** `apps/desktop/index.html:1-31`; `apps/desktop/src/main/main.ts:242-243`, `:279-291`; `apps/desktop/src/main/preload.ts:7`
- **Evidence:** `index.html` has no Content-Security-Policy meta tag. `main.ts` sets `contextIsolation: true` and `nodeIntegration: false` but does not set `sandbox`, `setWindowOpenHandler`, `will-navigate`, or `setPermissionRequestHandler`. The preload exposes `getEngineConfig`, which returns the bearer token. Unlike `select-path`, `save-secret`, and `delete-secret`, the `get-engine-config` handler does not reject subframe senders.
- **Impact:** If a future XSS, malicious dependency, or navigation to untrusted content occurs, the page can call preload methods that return the engine token and read/write secrets. Missing CSP and navigation controls increase the chance of reaching that state. The current renderer has no known XSS or external navigation vector, so this is defense-in-depth rather than a confirmed exploit.
- **Suggested fix:** Add a strict CSP; deny unexpected window creation and navigation; deny permission requests by default; explicitly enable the sandbox; disable DevTools in production; require `event.senderFrame === event.sender.mainFrame` for every token/secret IPC handler.

### M-03: Index, workflow, provider, and path inputs are insufficiently validated

- **Severity:** Medium
- **Location:** `engine/server.py:373-386`, `engine/server.py:651-659`, `engine/server.py:717-741`; `engine/store.py:79-90`; `nodes/vector_store.py:39-48`, `:56-67`, `:73-114`, `:185-186`
- **Evidence:** `DELETE /indices/{collection_name}` deletes from `app.state.default_lancedb_uri` regardless of the URI used by the workflow, and passes an arbitrary table name to `drop_table()`. `PUT /workflows/{id}` accepts a raw graph without calling `validate_graph()`. `_build_filter_expr()` interpolates dictionary keys directly into a LanceDB predicate; only values are escaped. `LanceDBStore` accepts an arbitrary filesystem `uri` and creates directories with `mkdir(parents=True)`. Provider profile paths do not validate `profile_id` format.
- **Impact:** Wrong or malicious collection names can drop the wrong table; a workflow can point LanceDB at arbitrary filesystem locations; malformed workflows can be stored; future user-controlled filter keys could alter the SQL predicate. All endpoints require the bearer token, which limits exposure, but the validation is still incomplete.
- **Suggested fix:** Validate IDs/table names with strict allowlists, store the LanceDB URI with each index record and delete against that URI, call `validate_graph()` on saved workflows, escape or allowlist filter column names, and confine LanceDB URIs to an application-owned data directory.

### M-04: Secret-store writes are non-atomic; corruption can erase all keys

- **Severity:** Medium
- **Location:** `apps/desktop/src/main/secretStore.ts:41-74`
- **Evidence:** `writeRawMap()` writes directly with `fs.writeFileSync()` and no temp-file/rename step. `readRawMap()` returns `{}` on missing/invalid JSON. `setSecret()` reads the map, adds one entry, and writes it back; if the file was corrupted, the next write replaces it with only the new key, losing all other secrets. The `mode: 0o600` option has no meaningful effect on Windows ACLs.
- **Impact:** A crash/power loss during a write or a partially written file can silently destroy all stored provider keys. The UI may then show missing credentials with no recovery path.
- **Suggested fix:** Write to a temp file in the same directory, fsync, and rename atomically; keep a backup; fail closed on parse errors instead of returning an empty map; validate the file schema; set explicit Windows ACLs.

### M-05: No run crash recovery, no run deletion/retention, no FK enforcement, and no single-instance lock

- **Severity:** Medium
- **Location:** `engine/store.py:112-148`, `engine/store.py:177-183`; `engine/server.py` has no run-delete/retention route; `apps/desktop/src/main/main.ts` has no `requestSingleInstanceLock()`
- **Evidence:** A run is created with `status='running'` and only updated by `finish_run()`. If the process crashes, the row stays `running` forever; there is no startup recovery. `node_run.run_id` declares a foreign key, but the connection never executes `PRAGMA foreign_keys=ON`, so SQLite does not enforce it. No delete-run or retention API exists. Two app instances can open the same `ragshell.db` and `.ragshell/lancedb` concurrently.
- **Impact:** Stale runs confuse the UI and accumulate data; orphaned node rows are possible; two instances can contend for SQLite/LanceDB and corrupt or fail writes.
- **Suggested fix:** Mark orphaned runs failed/interrupted at startup, enable foreign keys, add retention and delete APIs, and use `app.requestSingleInstanceLock()` or an inter-process lock.

### M-06: Unbounded node cache, large in-memory loads, and no request/node limits

- **Severity:** Medium
- **Location:** `engine/server.py:256-257`; `engine/wrapper.py:211-217`; `nodes/loader.py:55-100`, `:139-158`; `engine/server.py:67-75`
- **Evidence:** `app.state.node_cache` and `node_cache_timings` are process-global dictionaries with no size or byte limit. The wrapper cache limits itself to 500 entries but not by memory; stored outputs can be hundreds of kilobytes each. Loaders read entire files into memory (`read_bytes`, `read_text`) and can recursively load a large folder. `RunRequest` has no input-size, node-count, or timeout limits.
- **Impact:** Large documents or repeated runs can exhaust process memory and degrade or crash the engine. There is no rate limit or per-node timeout, so a long-running provider call can hold resources indefinitely.
- **Suggested fix:** Add a byte-budget LRU for caches, cap request/input/output sizes, stream large files, add per-node/request timeouts and cancellation, and add rate limiting for expensive endpoints.

### M-07: `.gitignore` misses `node_modules/` and `.ragshell/`

- **Severity:** Medium
- **Location:** `.gitignore:1-50`
- **Evidence:** The file ignores `.venv`, `*.db`, `.env`, caches, and generic `dist/`, but does not ignore `node_modules/` or `.ragshell/`. The desktop `node_modules` directory contains 118 entries; `.ragshell/lancedb` and `.ragshell/test_db` contain local vector/index data. There is no Git repository currently, but the project is described as open-source.
- **Impact:** A future `git add .` can commit hundreds of megabytes of dependencies and local document/vector data, leaking user content and bloating the repository.
- **Suggested fix:** Add `node_modules/`, `.ragshell/`, and any generated SDK/build artifacts to `.gitignore`; add a secret/data scan before publishing.

### M-08: Index record reports a fresh index while the LanceDB directory is empty

- **Severity:** Medium
- **Location:** `ragshell.db` (`index_record`), `.ragshell/lancedb`; `engine/store.py:79-90`
- **Evidence:** The read-only query reports `knowledge | gemini/gemini-embedding-001 | 3072 dimensions | 1 document | 4 chunks | fresh | 2026-12-13T08:46:47Z`. The `.ragshell/lancedb` directory is empty, and `index_record` has no URI column to explain where the table lives.
- **Impact:** The UI can claim a usable index while retrieval fails or falls back. This may be stale data from earlier test runs, but the schema has no way to validate the table against the recorded index.
- **Suggested fix:** Record the URI in `index_record`, verify table existence at startup and before retrieval, and mark missing/stale indexes explicitly. Add a consistency test that creates an index, deletes the table, and asserts the UI state becomes stale.

### M-09: Folder loader silently converts missing/read errors into empty output

- **Severity:** Medium
- **Location:** `nodes/loader.py:142-156`
- **Evidence:** If the configured folder does not exist or is not a directory, `run_folder_loader()` returns `{"documents": []}` with no error. Per-file loading is wrapped in `try/except Exception: continue`, so unreadable/corrupt files are silently skipped.
- **Impact:** Users can run an ingestion pipeline that appears successful but indexes nothing, with no indication of which path or file failed. This makes data loss and misconfiguration hard to diagnose.
- **Suggested fix:** Raise or surface a structured error/warning for a missing folder, collect per-file failures, and report counts and reasons to the UI/run log.

### M-10: No project license, third-party notices, SBOM/SCA, CI, E2E, or coverage

- **Severity:** Medium
- **Location:** `README.md:3`; repository root; `pyproject.toml`; `apps/desktop/package.json`
- **Evidence:** The README says `> TODO: license`; there is no `LICENSE`, `.github/`, SBOM, or SCA configuration. Tests exist but there is no CI workflow, coverage tool, E2E/UI automation, or dependency-vulnerability gate. Dependency review found 98 Python distributions and 158 npm packages: Python has no GPL/AGPL but includes MPL-2.0 (`certifi`, `orjson`, `tqdm`) and npm includes `caniuse-lite` under CC-BY-4.0.
- **Impact:** The project cannot be distributed as "open-source" without a license, third-party notices may be incomplete, and regressions/vulnerabilities can ship unnoticed.
- **Suggested fix:** Choose and add a license, generate `NOTICE`/third-party attribution, add CI for pytest/ruff/tsc/npm tests, add `pip-audit`/`npm audit`/Dependabot, add coverage and an E2E smoke test, and produce an SBOM per release.

---

## Low-severity issues and hygiene

### L-01: FastAPI `/docs` and `/openapi.json` are not token-protected

- **Severity:** Low
- **Location:** `engine/server.py:208` and default FastAPI routes
- **Evidence:** Only application routes use `Depends(verify_token)`; FastAPI's documentation and schema routes are unauthenticated. The loopback Host middleware still applies.
- **Impact:** A local process can enumerate the API schema without the token. It cannot call protected endpoints, but the schema exposes internal endpoint names and models.
- **Suggested fix:** Disable docs/openapi in production or protect them with the same auth dependency.

### L-02: Renderer has a fallback `dev-token` credential

- **Severity:** Low
- **Location:** `apps/desktop/src/renderer/api.ts:42-52`
- **Evidence:** When `window.ragshellApi` is absent (for example, running the Vite renderer in a normal browser), `getEngineConfig()` falls back to `http://127.0.0.1:8000` and the fixed token `dev-token`.
- **Impact:** A developer who starts the engine with `RAGSHELL_AUTH_TOKEN=dev-token` exposes a predictable credential. This is development-only, but it weakens the otherwise strong per-launch token model.
- **Suggested fix:** Fail closed outside Electron, or generate a random development token and require it to be configured explicitly.

### L-03: `.env` keys are plaintext and inherited by the engine and workers

- **Severity:** Low
- **Location:** `engine/env_loader.py:15-89`; `apps/desktop/src/main/main.ts:184-189`; `engine/worker.py:141-146`
- **Evidence:** The engine auto-loads `.env` from the project root and copies `process.env` into the spawned engine; workers then copy the engine environment. Keys stored in `.env` are plaintext, unlike `safeStorage` keychain entries.
- **Impact:** Users who choose `.env` instead of the keychain leave credentials readable to any process/file reader with access to the project; workers inherit them (H-06).
- **Suggested fix:** Prefer keychain storage in documentation and UI, warn when `.env` is detected, restrict file permissions, and avoid inheriting env into workers.

### L-04: WebSocket token is accepted in the query string

- **Severity:** Low
- **Location:** `engine/server.py:1200-1219`
- **Evidence:** The WebSocket handler accepts `token_query` when no Authorization header is present. Query strings are commonly logged and can leak through proxies, crash reports, or process monitoring.
- **Impact:** The per-launch token can leak into logs or diagnostics, enabling API access and, through H-05, arbitrary command execution.
- **Suggested fix:** Require the Authorization header, or use a short-lived single-use ticket for WebSocket upgrades; do not accept the main token in the query string.

### L-05: No unsaved-changes guard or undo/redo

- **Severity:** Low
- **Location:** Renderer workflow editor (`apps/desktop/src/renderer`)
- **Evidence:** No `beforeunload`/unsaved-changes prompt or undo/redo implementation was found in the renderer search.
- **Impact:** Users can lose graph edits when closing the window or navigating. This is a product-quality issue, not a security issue.
- **Suggested fix:** Add a dirty-state guard, autosave/draft recovery, and undo/redo with tests.

### L-06: Logs are stdout-only; documented structured logs are not implemented

- **Severity:** Low
- **Location:** `engine/cli.py:127-128`; `apps/desktop/src/main/main.ts:184-189`; `agent/02_architecture.md:211-215`
- **Evidence:** Uvicorn logs to stdout, and the Electron main process spawns the engine with `stdio: "inherit"`. The architecture document claims structured logs in the app data folder and per-worker logs, but no such logging backend exists.
- **Impact:** Troubleshooting is harder, and logs can be lost when the app is not launched from a terminal. No audit trail exists for security investigations.
- **Suggested fix:** Add structured, rotating logs in `userData`, redact secrets, and expose a log export/diagnostic bundle.

### L-07: No `SECURITY.md`, `CHANGELOG`, or `.editorconfig`

- **Severity:** Low
- **Location:** Repository root
- **Evidence:** These files are absent; only a minimal README and agent design notes exist.
- **Impact:** No vulnerability-disclosure process, no release history, and inconsistent editor formatting.
- **Suggested fix:** Add a security policy, changelog, and editor configuration.

---

## Not reproduced / apparently addressed during the audit

These earlier observations were re-checked and are not listed as open bugs:

- Worker HTTP calls now use a per-worker bearer token and loopback Host validation (`engine/worker.py`).
- Worker shutdown is handled by the FastAPI lifespan (`engine/server.py:201-206`).
- SQLite additive migrations now exist (`engine/store.py:126-148`).
- `sdk-python/` is now populated with an SDK instead of being empty.
- HTTP and WebSocket Host/Origin validation was added (`engine/server.py:220-228`, `:1200-1208`).
- No hardcoded provider keys or private keys were found in the repository scan.
- React output is escaped; no `dangerouslySetInnerHTML`, `innerHTML`, `eval`, or `new Function` was found.
- IPC path/secret payload validation is present, and SQL values are parameterized.

## Verification gaps

- No tests, builds, CVE scans (`npm audit`, `pip-audit`), or exploit PoCs were run for this list.
- The current `.ragshell/lancedb` empty-index observation may be stale test data; verify with a fresh ingestion run.
- Worker registration and secret inheritance were reviewed statically; do not run untrusted workers to confirm impact.
- Some files changed during the audit, so re-check line numbers before patching.
