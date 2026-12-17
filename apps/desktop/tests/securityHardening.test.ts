import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import {
  buildContentSecurityPolicy,
  computeBootHmac,
  isAllowedNavigationUrl,
  parseEngineReadyLine,
  resolveAppProtocolAssetPath,
  verifyBootServerProof,
} from "../src/main/securityUtils";

test("parseEngineReadyLine parses valid ready payload and ignores noisy stdout logs", () => {
  assert.equal(parseEngineReadyLine("INFO:     Uvicorn running on http://127.0.0.1:8000"), null);
  assert.equal(parseEngineReadyLine("RAGSHELL_ENGINE_READY {bad json"), null);
  assert.equal(parseEngineReadyLine('RAGSHELL_ENGINE_READY {"port": 0}'), null);

  const ok = parseEngineReadyLine('RAGSHELL_ENGINE_READY {"port": 54321, "host": "127.0.0.1", "pid": 99}');
  assert.deepEqual(ok, { port: 54321, host: "127.0.0.1", pid: 99 });
});

test("bidirectional HMAC boot challenge verifies valid proof and rejects mismatch", () => {
  const nonce = "boot-nonce-test-123";
  const challenge = "challenge-abc";
  const serverProof = computeBootHmac(nonce, "server", challenge);
  assert.equal(verifyBootServerProof(nonce, challenge, serverProof), true);
  assert.equal(verifyBootServerProof(nonce, challenge, "0".repeat(serverProof.length)), false);
  assert.equal(verifyBootServerProof(nonce, challenge, "short"), false);
});

test("buildContentSecurityPolicy binds exact single engine port without wildcards", () => {
  const csp = buildContentSecurityPolicy(54123);
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /connect-src 'self' http:\/\/127\.0\.0\.1:54123 ws:\/\/127\.0\.0\.1:54123/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.equal(csp.includes("127.0.0.1:*"), false);

  const fallbackCsp = buildContentSecurityPolicy(null);
  assert.match(fallbackCsp, /connect-src 'self';/);
});

test("resolveAppProtocolAssetPath prevents traversal outside dist root and rewrites /compare SPA route", () => {
  const distRoot = path.resolve("/app/desktop/dist");
  assert.equal(
    resolveAppProtocolAssetPath("app://bundle/", distRoot),
    path.join(distRoot, "index.html")
  );
  assert.equal(
    resolveAppProtocolAssetPath("app://bundle/compare?a=saved:w1&b=template:naive_rag", distRoot),
    path.join(distRoot, "index.html")
  );
  assert.equal(
    resolveAppProtocolAssetPath("app://bundle/compare/", distRoot),
    path.join(distRoot, "index.html")
  );
  assert.equal(
    resolveAppProtocolAssetPath("app://bundle/assets/index.js", distRoot),
    path.join(distRoot, "assets", "index.js")
  );
  assert.equal(resolveAppProtocolAssetPath("app://bundle/../secret.txt", distRoot), null);
  assert.equal(resolveAppProtocolAssetPath("app://bundle/%2e%2e/secret.txt", distRoot), null);
  assert.equal(resolveAppProtocolAssetPath("app://evil/index.html", distRoot), null);
  assert.equal(resolveAppProtocolAssetPath("file:///index.html", distRoot), null);
});

test("isAllowedNavigationUrl restricts renderer frames to app://bundle or Vite dev origin", () => {
  assert.equal(isAllowedNavigationUrl("app://bundle/index.html"), true);
  assert.equal(isAllowedNavigationUrl("https://evil.example.com"), false);
  assert.equal(isAllowedNavigationUrl("file:///C:/Windows/System32/calc.exe"), false);
  assert.equal(isAllowedNavigationUrl("http://localhost:5173/index.html", "http://localhost:5173"), true);
  assert.equal(isAllowedNavigationUrl("http://localhost:9999/index.html", "http://localhost:5173"), false);
});
