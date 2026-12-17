# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in Ragshell, please report it responsibly rather than opening a public issue:

- Do not include working API keys, local file paths, or personal documents in bug reports.
- Contact the repository maintainer directly with reproduction steps, affected component (`engine`, `apps/desktop`, or `sdk-python`), and impact details.
- Expect acknowledgment within 3 business days and coordinated remediation prior to public disclosure.

## Security Architecture & Trust Boundaries

Ragshell runs locally on your workstation and enforces layered isolation between untrusted workflow inputs, the renderer UI, the Python FastAPI engine, and external wrapped repositories:

- **Sandboxed Electron Renderer**: The desktop UI runs with `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, a bundled single-file preload bridge (`dist-electron/preload.js`), and a custom `app://bundle` protocol with an exact-port Content Security Policy (`connect-src 'self' http://127.0.0.1:<port> ws://127.0.0.1:<port>`).
- **Engine Boot & Session Auth**: Electron spawns the Python engine bound to loopback (`127.0.0.1`) on an ephemeral port using `--require-boot-nonce`, verifies server identity via a bidirectional HMAC-SHA256 challenge before transmitting session Bearer tokens or decrypted secrets, and enforces `Host` and loopback `Origin` checks plus single-use run-scoped WebSocket tickets (`/ws-ticket`).
- **OS Keychain Encryption**: Cloud API keys saved in the UI are encrypted with Electron `safeStorage` (`EncryptedSecretStore`) using atomic temp-file writes, fail-closed corruption detection, and `.bak` protection, and are held only in engine RAM (`app.state.runtime_secrets`).
- **Untrusted Workflow Trust Gate**: Workflows containing privileged capabilities (local loaders, HTTP requests, `code_node`, wrapped Python workers, custom `api_base`) are bound by SHA-256 `trust_hash` and require explicit Electron Main confirmation before execution or after security-relevant edits.
- **Filesystem & SSRF Defenses**: Ingestion and vector store paths require explicit dialog/user authorization persisted in SQLite (`authorized_path`) and are checked via OS open-handle canonical verification against symlink/junction traversal. Outbound HTTP/provider calls enforce origin allowlisting, private-IP blocking, DNS-pinned targets, redirect suppression on credentialed requests, and response-size caps.
- **Scrubbed Child Environments**: `code_node` and wrapped Python repo workers receive an explicit OS environment allowlist (excluding host API keys and parent `VIRTUAL_ENV`) and require human approval hashed over launch commands before spawning.
- **Log & Trace Redaction**: Rotating log files (`RAGSHELL_LOG_DIR`) redact regex credential patterns and exact active runtime secret strings, and `RAGSHELL_STORE_TRACE_PAYLOADS` supports `full`, `redacted`, or `off`.
