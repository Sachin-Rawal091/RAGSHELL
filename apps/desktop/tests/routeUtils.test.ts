import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  buildAppRouteUrl,
  buildCompareUrl,
  normalizeWorkflowRef,
  parseAppRoute,
} from "../src/renderer/utils/routeUtils";
import { resolveAppProtocolAssetPath } from "../src/main/securityUtils";

// Characterization tests capturing current routing behavior before splitting App.tsx.
test("characterization: parseAppRoute preserves current root, /compare, trailing slash, and fallback behavior", () => {
  assert.deepEqual(parseAppRoute("", ""), { page: "builder", a: "", b: "", cid: "" });
  assert.deepEqual(parseAppRoute("/", ""), { page: "builder", a: "", b: "", cid: "" });
  assert.deepEqual(parseAppRoute("///", ""), { page: "builder", a: "", b: "", cid: "" });
  assert.deepEqual(parseAppRoute("/unknown-path", "?foo=bar"), {
    page: "builder",
    a: "",
    b: "",
    cid: "",
  });

  assert.deepEqual(
    parseAppRoute("/compare", "?a=saved%3Aw1&b=template%3Anaive_rag&cid=cmp_42"),
    { page: "compare", a: "saved:w1", b: "template:naive_rag", cid: "cmp_42" }
  );
  assert.deepEqual(parseAppRoute("/compare/", "?a=%20saved:w1%20&b="), {
    page: "compare",
    a: "saved:w1",
    b: "",
    cid: "",
  });
  assert.deepEqual(parseAppRoute("/compare", ""), {
    page: "compare",
    a: "",
    b: "",
    cid: "",
  });
});

test("characterization: buildCompareUrl and normalizeWorkflowRef serialize refs deterministically", () => {
  assert.equal(buildCompareUrl({}), "/compare");
  assert.equal(buildCompareUrl({ a: "  ", b: null, cid: undefined }), "/compare");
  assert.equal(
    buildCompareUrl({ a: "saved:alpha", b: "template:hybrid_rerank" }),
    "/compare?a=saved%3Aalpha&b=template%3Ahybrid_rerank"
  );
  assert.equal(
    buildCompareUrl({ a: " saved:a ", cid: " cmp_9 " }),
    "/compare?a=saved%3Aa&cid=cmp_9"
  );
  assert.equal(normalizeWorkflowRef("wf-1"), "saved:wf-1");
  assert.equal(normalizeWorkflowRef("saved:wf-1"), "saved:wf-1");
  assert.equal(normalizeWorkflowRef("template:hyde_rag"), "template:hyde_rag");
  assert.equal(normalizeWorkflowRef(null), "");
  assert.equal(normalizeWorkflowRef(""), "");
});

test("characterization: Electron SPA protocol serves index.html for / and /compare while blocking traversal", () => {
  const distRoot = path.resolve("/app/desktop/dist");
  assert.equal(
    resolveAppProtocolAssetPath("app://bundle/", distRoot),
    path.join(distRoot, "index.html")
  );
  assert.equal(
    resolveAppProtocolAssetPath("app://bundle/compare?a=saved:x", distRoot),
    path.join(distRoot, "index.html")
  );
  assert.equal(resolveAppProtocolAssetPath("app://bundle/compare/../../etc/passwd", distRoot), null);
});

test("routeUtils supports /home, /builder, /chat, and /compare deep links and URL builders", () => {
  assert.deepEqual(parseAppRoute("/home", ""), { page: "home", a: "", b: "", cid: "" });
  assert.deepEqual(parseAppRoute("/home/", ""), { page: "home", a: "", b: "", cid: "" });
  assert.deepEqual(parseAppRoute("/builder", ""), { page: "builder", a: "", b: "", cid: "" });
  assert.deepEqual(parseAppRoute("/builder/", ""), { page: "builder", a: "", b: "", cid: "" });
  assert.deepEqual(parseAppRoute("/chat", ""), { page: "chat", a: "", b: "", cid: "" });
  assert.deepEqual(parseAppRoute("/chat/", ""), { page: "chat", a: "", b: "", cid: "" });

  assert.equal(buildAppRouteUrl("home"), "/home");
  assert.equal(buildAppRouteUrl("builder"), "/builder");
  assert.equal(buildAppRouteUrl("chat"), "/chat");
  assert.equal(
    buildAppRouteUrl("compare", { a: "saved:w1", b: "template:naive_rag" }),
    "/compare?a=saved%3Aw1&b=template%3Anaive_rag"
  );

  const distRoot = path.resolve("/app/desktop/dist");
  for (const routePath of ["/home", "/home/", "/builder", "/builder/", "/chat", "/chat/"]) {
    assert.equal(
      resolveAppProtocolAssetPath(`app://bundle${routePath}`, distRoot),
      path.join(distRoot, "index.html"),
      `Electron SPA protocol should serve index.html for ${routePath}`
    );
  }
});

test("app launch opens /home instead of restoring the last screen or stale modal", () => {
  assert.deepEqual(parseAppRoute("/index.html", ""), {
    page: "home",
    a: "",
    b: "",
    cid: "",
  });

  const desktopRoot = path.resolve(__dirname, "../../../..");
  const mainSrc = fs.readFileSync(path.join(desktopRoot, "src/main/main.ts"), "utf8");
  assert.match(mainSrc, /loadURL\("app:\/\/bundle\/home"\)/);
  assert.match(mainSrc, /\/home`/);

  const appSrc = fs.readFileSync(path.join(desktopRoot, "src/renderer/App.tsx"), "utf8");
  assert.match(appSrc, /isInitialHome/);

  const homeSrc = fs.readFileSync(
    path.join(desktopRoot, "src/renderer/components/HomeScreen.tsx"),
    "utf8"
  );
  assert.match(homeSrc, /if \(engineStatus === "connecting"\)/);
});
