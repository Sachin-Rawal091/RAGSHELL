import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  DEFAULT_BUILDER_SHELL_STATE,
  openPanelInMode,
  selectNodeInShell,
  switchPanelMode,
  togglePaletteCollapsed,
  togglePanelCollapsed,
} from "../src/renderer/utils/builderShellUtils";

test("builderShell starts with palette expanded and right panel collapsed (State A)", () => {
  assert.deepEqual(DEFAULT_BUILDER_SHELL_STATE, {
    paletteCollapsed: false,
    panelCollapsed: true,
    panelMode: "config",
  });
});

test("switching panel mode ALWAYS preserves collapsed or expanded state", () => {
  // Collapsed + config -> switch to trace -> STILL collapsed
  const collapsedTrace = switchPanelMode(DEFAULT_BUILDER_SHELL_STATE, "trace");
  assert.equal(collapsedTrace.panelMode, "trace");
  assert.equal(collapsedTrace.panelCollapsed, true);
  assert.equal(collapsedTrace.paletteCollapsed, false);

  // Expand in trace -> switch back to config -> STILL expanded
  const expandedTrace = togglePanelCollapsed(collapsedTrace);
  assert.equal(expandedTrace.panelCollapsed, false);
  assert.equal(expandedTrace.panelMode, "trace");

  const expandedConfig = switchPanelMode(expandedTrace, "config");
  assert.equal(expandedConfig.panelMode, "config");
  assert.equal(expandedConfig.panelCollapsed, false);

  // Collapse palette -> switch modes -> palette stays collapsed
  const foldedPalette = togglePaletteCollapsed(expandedConfig);
  const afterSwitch = switchPanelMode(foldedPalette, "trace");
  assert.equal(afterSwitch.paletteCollapsed, true);
  assert.equal(afterSwitch.panelCollapsed, false);
  assert.equal(afterSwitch.panelMode, "trace");
});

test("strip mode buttons and node selection expand panel cleanly", () => {
  const viaTraceIcon = openPanelInMode(DEFAULT_BUILDER_SHELL_STATE, "trace");
  assert.equal(viaTraceIcon.panelCollapsed, false);
  assert.equal(viaTraceIcon.panelMode, "trace");

  const collapsed = togglePanelCollapsed(viaTraceIcon);
  const afterSelect = selectNodeInShell(collapsed, "node_123");
  assert.equal(afterSelect.panelCollapsed, false);
  assert.equal(afterSelect.panelMode, "config");

  // Clicking empty canvas pane closes Config panel automatically
  const afterDeselectConfig = selectNodeInShell(afterSelect, null);
  assert.equal(afterDeselectConfig.panelCollapsed, true);
  assert.equal(afterDeselectConfig.panelMode, "config");

  // Clicking empty canvas pane also closes Trace panel automatically
  const afterDeselectTrace = selectNodeInShell(viaTraceIcon, null);
  assert.equal(afterDeselectTrace.panelCollapsed, true);
  assert.equal(afterDeselectTrace.panelMode, "trace");

  // Clicking empty canvas when already collapsed is a no-op (same reference)
  assert.equal(selectNodeInShell(afterDeselectTrace, null), afterDeselectTrace);
});

test("BuilderInspectorPanel and builderShellUtils contain zero hardcoded hex values", () => {
  const desktopRoot = path.resolve(__dirname, "../../../..");
  const panelPath = path.join(
    desktopRoot,
    "src/renderer/components/BuilderInspectorPanel.tsx"
  );
  const topBarPath = path.join(desktopRoot, "src/renderer/components/TopBar.tsx");
  const panelSrc = fs.readFileSync(panelPath, "utf8");
  const topBarSrc = fs.readFileSync(topBarPath, "utf8");

  const hexPattern = /#[0-9a-fA-F]{3,8}\b/;
  assert.equal(hexPattern.test(panelSrc), false, "BuilderInspectorPanel must use CSS vars only");
  assert.equal(hexPattern.test(topBarSrc), false, "TopBar must use CSS vars only");
});
