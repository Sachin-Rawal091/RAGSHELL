import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  DEFAULT_BUILDER_SHELL_STATE,
  revealFailedNodeInShell,
  startRunInShell,
  togglePaletteCollapsed,
} from "../src/renderer/utils/builderShellUtils";

test("startRunInShell folds left palette and opens right inspector directly in Trace mode", () => {
  const next = startRunInShell(DEFAULT_BUILDER_SHELL_STATE);
  assert.equal(next.paletteCollapsed, true);
  assert.equal(next.panelCollapsed, false);
  assert.equal(next.panelMode, "trace");
});

test("revealFailedNodeInShell opens Trace mode while keeping palette state intact", () => {
  const expanded = revealFailedNodeInShell(DEFAULT_BUILDER_SHELL_STATE);
  assert.equal(expanded.panelCollapsed, false);
  assert.equal(expanded.panelMode, "trace");
  assert.equal(expanded.paletteCollapsed, false);

  const foldedPalette = togglePaletteCollapsed(DEFAULT_BUILDER_SHELL_STATE);
  const expandedFolded = revealFailedNodeInShell(foldedPalette);
  assert.equal(expandedFolded.panelCollapsed, false);
  assert.equal(expandedFolded.panelMode, "trace");
  assert.equal(expandedFolded.paletteCollapsed, true);
});

test("BuilderScreen wires shared Trace component into BuilderInspectorPanel with Purge runs and callbacks", () => {
  const desktopRoot = path.resolve(__dirname, "../../../..");
  const screenSrc = fs.readFileSync(
    path.join(desktopRoot, "src/renderer/components/screens/BuilderScreen.tsx"),
    "utf8"
  );
  const panelSrc = fs.readFileSync(
    path.join(desktopRoot, "src/renderer/components/BuilderInspectorPanel.tsx"),
    "utf8"
  );
  const topBarSrc = fs.readFileSync(
    path.join(desktopRoot, "src/renderer/components/TopBar.tsx"),
    "utf8"
  );
  const configSrc = fs.readFileSync(
    path.join(desktopRoot, "src/renderer/components/ConfigPanel.tsx"),
    "utf8"
  );

  // BuilderScreen connects real Trace + callbacks + Stop + Purge runs + locked config
  assert.match(screenSrc, /import \{ Trace \} from "\.\.\/Trace"/);
  assert.match(screenSrc, /traceContent=/);
  assert.match(screenSrc, /onRetryNode=/);
  assert.match(screenSrc, /onOpenConfig=/);
  assert.match(screenSrc, /isStale=\{props\.isSnapshotStale\}/);
  assert.match(screenSrc, /Purge runs/);
  assert.match(screenSrc, /readOnly=\{props\.isRunning\}/);
  assert.match(screenSrc, /onCancelRun=\{props\.onCancelRun\}/);

  // BuilderInspectorPanel shows Locked during run pill when running
  assert.match(panelSrc, /Locked during run/);

  // Trace empty state checks runStatus === "idle" so idle nodes do not render as waiting rows
  const traceSrc = fs.readFileSync(
    path.join(desktopRoot, "src/renderer/components/Trace.tsx"),
    "utf8"
  );
  assert.match(traceSrc, /if \(model\.runStatus === "idle"\)/);

  // TopBar switches Run to coral Stop button when running with onCancelRun
  assert.match(topBarSrc, /Stop/);
  assert.match(topBarSrc, /rs-theme-btn-danger/);

  // ConfigPanel supports readOnly fieldset locking during runs
  assert.match(configSrc, /readOnly\?: boolean/);
  assert.match(configSrc, /<fieldset disabled=\{readOnly\}/);
});

test("Builder Trace wiring keeps zero hardcoded hex values in edited components", () => {
  const desktopRoot = path.resolve(__dirname, "../../../..");
  const files = [
    "src/renderer/utils/builderShellUtils.ts",
    "src/renderer/components/BuilderInspectorPanel.tsx",
    "src/renderer/components/TopBar.tsx",
    "src/renderer/components/ConfigPanel.tsx",
  ];
  const hexPattern = /#[0-9a-fA-F]{3,8}\b/;
  for (const rel of files) {
    const src = fs.readFileSync(path.join(desktopRoot, rel), "utf8");
    assert.equal(hexPattern.test(src), false, `${rel} must not contain hardcoded hex colors`);
  }
});
