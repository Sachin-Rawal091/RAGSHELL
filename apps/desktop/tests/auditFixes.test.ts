import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { EncryptedSecretStore } from "../src/main/secretStore";
import { cloneCanvasSnapshot } from "../src/renderer/utils/historyUtils";
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  fetchWithTimeout,
  resolveRequestTimeoutMs,
} from "../src/renderer/utils/httpUtils";

describe("httpUtils request timeout guard (AUD-17)", () => {
  it("applies default timeout to metadata routes and disables timeout on long-running routes", () => {
    assert.equal(resolveRequestTimeoutMs("/workflows"), DEFAULT_REQUEST_TIMEOUT_MS);
    assert.equal(resolveRequestTimeoutMs("/providers/catalog"), DEFAULT_REQUEST_TIMEOUT_MS);
    assert.equal(resolveRequestTimeoutMs("/runs", undefined, "GET"), DEFAULT_REQUEST_TIMEOUT_MS);
    assert.equal(resolveRequestTimeoutMs("/comparisons/cmp_1", undefined, "GET"), DEFAULT_REQUEST_TIMEOUT_MS);
    assert.equal(resolveRequestTimeoutMs("/runs", undefined, "POST"), 0);
    assert.equal(resolveRequestTimeoutMs("/comparisons", undefined, "POST"), 0);
    assert.equal(resolveRequestTimeoutMs("/providers/test", undefined, "POST"), 0);
    assert.equal(resolveRequestTimeoutMs("/workers/register", undefined, "POST"), 0);
    assert.equal(resolveRequestTimeoutMs("/runs", 500, "POST"), 500);
  });

  it("aborts stalled metadata requests when timeoutMs elapses", async () => {
    const slowFetch: typeof fetch = async (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(init.signal?.reason ?? new Error("aborted"));
        });
      });

    await assert.rejects(
      fetchWithTimeout("http://127.0.0.1:1/workflows", { timeoutMs: 25 }, "/workflows", slowFetch),
      /timed out/i
    );
  });

  it("forwards caller AbortSignal cleanly", async () => {
    const caller = new AbortController();
    const slowFetch: typeof fetch = async (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(init.signal?.reason ?? new Error("caller-aborted"));
        });
      });

    const promise = fetchWithTimeout(
      "http://127.0.0.1:1/workflows",
      { timeoutMs: 5000, signal: caller.signal },
      "/workflows",
      slowFetch
    );
    caller.abort(new Error("user cancelled"));
    await assert.rejects(promise, /user cancelled/i);
  });
});

describe("EncryptedSecretStore POSIX .bak permissions (AUD-15)", () => {
  it("applies 0o600 chmod to backup file on POSIX platforms", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ragshell-sec-bak-"));
    try {
      const storePath = path.join(dir, "secrets.enc.json");
      fs.writeFileSync(storePath, JSON.stringify({ version: 1, secrets: {} }), "utf8");
      const chmodCalls: Array<{ file: string; mode: number }> = [];
      const store = new EncryptedSecretStore(
        storePath,
        {
          isEncryptionAvailable: () => true,
          encryptString: (plain) => Buffer.from(plain, "utf8"),
          decryptString: (buf) => buf.toString("utf8"),
        },
        {
          platform: "linux",
          fsOps: {
            chmodSync: (p, m) => {
              chmodCalls.push({ file: String(p), mode: Number(m) });
            },
          },
        }
      );
      await store.setSecretAsync("provider_key:test", "dummy-value-for-unit-test");
      assert.ok(
        chmodCalls.some((c) => c.file === `${storePath}.bak` && c.mode === 0o600),
        `Expected chmodSync 0o600 on ${storePath}.bak, got ${JSON.stringify(chmodCalls)}`
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("ErrorBoundary & Main hardening contracts (AUD-06, AUD-07, AUD-03)", () => {
  it("mounts ErrorBoundary in main.tsx and App.tsx with accessible alert role", () => {
    const root = process.cwd();
    const eb = fs.readFileSync(path.join(root, "src/renderer/components/ErrorBoundary.tsx"), "utf8");
    const mainTsx = fs.readFileSync(path.join(root, "src/renderer/main.tsx"), "utf8");
    const appTsx = fs.readFileSync(path.join(root, "src/renderer/App.tsx"), "utf8");
    assert.match(eb, /role="alert"/);
    assert.match(eb, /componentDidCatch/);
    assert.match(eb, /Try Again/);
    assert.match(mainTsx, /<ErrorBoundary scope="Application">/);
    assert.match(mainTsx, /addEventListener\("unhandledrejection"/);
    assert.match(appTsx, /<ErrorBoundary\s+scope=\{route\.page\}/);
  });

  it("enforces X-Ragshell-Main-Secret on /secrets calls and crash handlers in main.ts", () => {
    const root = process.cwd();
    const mainTs = fs.readFileSync(path.join(root, "src/main/main.ts"), "utf8");
    assert.match(mainTs, /uncaughtException/);
    assert.match(mainTs, /unhandledRejection/);
    assert.match(mainTs, /child-process-gone/);
    assert.match(mainTs, /"unresponsive"/);
    assert.match(mainTs, /req\.setTimeout\(/);
    assert.match(mainTs, /spawnSync\("taskkill"/);
    const secretsBlock = mainTs.match(/\/secrets[^;]{0,160}X-Ragshell-Main-Secret/g) ?? [];
    assert.ok(secretsBlock.length >= 3, `Expected 3 /secrets calls with Main secret, found ${secretsBlock.length}`);
  });
});

describe("Lean memory optimizations (MEM-02, MEM-04, MEM-05, MEM-06)", () => {
  it("strips heavy manifest schemas and transient callbacks from undo snapshots", () => {
    const snap = cloneCanvasSnapshot({
      nodes: [
        {
          id: "n1",
          type: "customNode",
          position: { x: 10, y: 20 },
          data: {
            manifestId: "litellm_llm",
            manifest: { id: "litellm_llm", config_schema: { properties: { huge: true } } },
            onDelete: () => {},
            indexStatus: "fresh",
            runState: { status: "running" },
            activeConnection: true,
            config: { model: "ollama/llama3.1:8b" },
          },
        },
      ],
      edges: [],
    });
    const data = snap.nodes[0].data as Record<string, unknown>;
    assert.equal("manifest" in data, false);
    assert.equal("onDelete" in data, false);
    assert.equal("indexStatus" in data, false);
    assert.equal("runState" in data, false);
    assert.equal("activeConnection" in data, false);
    assert.deepEqual(data.config, { model: "ollama/llama3.1:8b" });
  });

  it("splits echarts into a lazy vendor chunk and unmounts closed modals", () => {
    const root = process.cwd();
    const viteCfg = fs.readFileSync(path.join(root, "vite.config.ts"), "utf8");
    const appTsx = fs.readFileSync(path.join(root, "src/renderer/App.tsx"), "utf8");
    const mainTs = fs.readFileSync(path.join(root, "src/main/main.ts"), "utf8");
    assert.match(viteCfg, /vendor-echarts/);
    assert.equal(/hasOpenedWorkflows|hasOpenedProviders|hasOpenedWrapRepo/.test(appTsx), false);
    assert.match(mainTs, /clearStaticAssetCache/);
    assert.match(mainTs, /mainWindow\.on\("minimize"/);
  });

  it("wires relevant_items evidence editor and prompt-injection toggle in comparison UI", () => {
    const root = process.cwd();
    const editor = fs.readFileSync(
      path.join(root, "src/renderer/components/comparison/TestCaseEditor.tsx"),
      "utf8"
    );
    const selector = fs.readFileSync(
      path.join(root, "src/renderer/components/comparison/WorkflowSelector.tsx"),
      "utf8"
    );
    const page = fs.readFileSync(
      path.join(root, "src/renderer/components/ComparisonPage.tsx"),
      "utf8"
    );
    assert.match(editor, /relevant_items/);
    assert.match(editor, /Pick from Indexed Docs/);
    assert.match(editor, /fetchIndexChunks/);
    assert.match(page, /relevant_items:\s*cleanEvidence/);
    assert.match(selector, /include_security_suite/);
    assert.match(selector, /Prompt-Injection Check/);
  });
});
