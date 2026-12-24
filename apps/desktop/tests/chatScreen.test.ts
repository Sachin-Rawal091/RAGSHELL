import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

test("Step 6 Chat screen reuses shared Trace component with zero duplicated trace renderer", () => {
  const desktopRoot = path.resolve(__dirname, "../../../..");
  const runViewSrc = fs.readFileSync(
    path.join(desktopRoot, "src/renderer/components/RunView.tsx"),
    "utf8"
  );
  const chatScreenSrc = fs.readFileSync(
    path.join(desktopRoot, "src/renderer/components/screens/ChatScreen.tsx"),
    "utf8"
  );

  // Must reuse shared Trace component (no second manual NODE_RUN renderer copy)
  assert.match(runViewSrc, /import \{ Trace \} from "\.\/Trace"/);
  assert.match(runViewSrc, /<Trace\b/);
  assert.doesNotMatch(runViewSrc, /Node Execution Traces \(NODE_RUN\)/);
  assert.doesNotMatch(runViewSrc, /Live Event Stream \(/);

  // ChatScreen renders full-focus RunView directly (single top-bar Compare, no duplicate TopBar)
  assert.match(chatScreenSrc, /RunView/);
  assert.match(chatScreenSrc, /layout="full"/);
  assert.doesNotMatch(chatScreenSrc, /<BuilderScreen\b/);

  // Shared PurgeRunsDrawer extracted cleanly
  assert.match(runViewSrc, /PurgeRunsDrawer/);
});

test("Step 6 Chat files contain zero hardcoded hex colors", () => {
  const desktopRoot = path.resolve(__dirname, "../../../..");
  const files = [
    "src/renderer/components/RunView.tsx",
    "src/renderer/components/PurgeRunsDrawer.tsx",
    "src/renderer/components/screens/ChatScreen.tsx",
    "src/renderer/components/LeftRail.tsx",
  ];
  const hexPattern = /#[0-9a-fA-F]{3,8}\b/;
  for (const rel of files) {
    const src = fs.readFileSync(path.join(desktopRoot, rel), "utf8");
    assert.equal(hexPattern.test(src), false, `${rel} must not contain hardcoded hex colors`);
  }
});
