import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { EncryptedSecretStore } from "../src/main/secretStore";
import { appendChatTurnTokens, MAX_STREAM_TEXT_CHARS } from "../src/renderer/utils/chatUtils";
import { lookupManifest } from "../src/renderer/utils/edgeUtils";
import { stableStringify } from "../src/renderer/utils/graphConversion";
import { parseMarkdown } from "../src/renderer/utils/markdownUtils";
import { serializeCanvasGraph } from "../src/renderer/utils/sessionUtils";
import { redactClientText } from "../src/renderer/utils/traceEventModel";

describe("Security remediation regressions", () => {
  it("gates weak Linux secret storage backend behind explicit allowWeakFallback consent", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rs-sec-"));
    const storePath = path.join(tmpDir, "secrets.enc.json");
    const store = new EncryptedSecretStore(
      storePath,
      {
        isEncryptionAvailable: () => true,
        encryptString: (s) => Buffer.from(`enc:${s}`),
        decryptString: (b) => b.toString("utf8").replace(/^enc:/, ""),
        getSelectedStorageBackend: () => "basic_text",
      },
      { platform: "linux" }
    );
    try {
      await assert.rejects(() => store.setSecretAsync("k1", "val"), /weak/i);
      await store.setSecretAsync("k1", "val", { allowWeakFallback: true });
      await store.setSecretAsync("k2", "val2", { allowWeakFallback: true });
      const bakPath = `${storePath}.bak`;
      assert.equal(fs.existsSync(bakPath), true);
      assert.equal(store.deleteSecret("k2"), true);
      assert.equal(store.deleteSecret("k1"), true);
      assert.equal(fs.existsSync(bakPath), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("lookupManifest blocks prototype pollution keys", () => {
    const manifests = {} as Record<string, any>;
    assert.equal(lookupManifest(manifests, "__proto__"), null);
    assert.equal(lookupManifest(manifests, "constructor"), null);
    assert.equal(lookupManifest(manifests, "toString"), null);
  });

  it("stableStringify handles circular references and deep nesting", () => {
    const obj: Record<string, unknown> = { a: 1 };
    obj.self = obj;
    assert.equal(stableStringify(obj), '{"a":1,"self":"[circular]"}');

    let deep: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < 60; i++) deep = { next: deep };
    assert.match(stableStringify(deep), /\[max_depth\]/);
  });

  it("parseMarkdown caps nesting depth and parses headings linearly", () => {
    const nested = `${"> ".repeat(40)}hello`;
    const blocks = parseMarkdown(nested);
    assert.ok(blocks.length >= 1);

    const longHeading = `# ${"a".repeat(2000)}${"#".repeat(200)}`;
    const hBlocks = parseMarkdown(longHeading);
    assert.equal(hBlocks[0]?.type, "heading");
  });

  it("serializeCanvasGraph strips sensitive config keys before persistence", () => {
    const serialized = serializeCanvasGraph(
      [
        {
          id: "http1",
          type: "customNode",
          position: { x: 10, y: 20 },
          data: {
            manifestId: "http_node",
            config: {
              url: "https://example.com",
              api_key: "sk-secret",
              auth_token: "tok",
              headers: { Authorization: "Bearer secret" },
            },
          },
        },
      ],
      []
    );
    const cfg = serialized.nodes[0].data.config;
    assert.equal(cfg.url, "https://example.com");
    assert.equal("api_key" in cfg, false);
    assert.equal("auth_token" in cfg, false);
    assert.equal("headers" in cfg, false);
  });

  it("appendChatTurnTokens caps streamed answer growth and redactClientText masks secrets", () => {
    const huge = "x".repeat(MAX_STREAM_TEXT_CHARS + 500);
    const updated = appendChatTurnTokens(
      [{ runId: "r1", query: "q", answer: "", status: "streaming", error: null, createdAt: 1 }],
      "r1",
      huge
    );
    assert.equal(updated[0].answer.length, MAX_STREAM_TEXT_CHARS);

    const scrubbed = redactClientText(
      "Authorization: Bearer abcdef123456 api_key=sk-1234567890abcdef ws_ticket=tkt999"
    );
    assert.equal(scrubbed.includes("abcdef123456"), false);
    assert.equal(scrubbed.includes("sk-1234567890abcdef"), false);
    assert.equal(scrubbed.includes("tkt999"), false);
  });
});
