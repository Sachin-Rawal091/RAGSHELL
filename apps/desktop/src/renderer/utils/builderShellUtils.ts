export type InspectorMode = "config" | "trace";

export interface BuilderShellState {
  paletteCollapsed: boolean;
  panelCollapsed: boolean;
  panelMode: InspectorMode;
}

/**
 * Default Builder layout matching approved Stitch State A (Browse & Place):
 * palette expanded on left, canvas centered, inspector collapsed to a strip on right.
 */
export const DEFAULT_BUILDER_SHELL_STATE: BuilderShellState = {
  paletteCollapsed: false,
  panelCollapsed: true,
  panelMode: "config",
};

export function togglePaletteCollapsed(state: BuilderShellState): BuilderShellState {
  return { ...state, paletteCollapsed: !state.paletteCollapsed };
}

export function togglePanelCollapsed(state: BuilderShellState): BuilderShellState {
  return { ...state, panelCollapsed: !state.panelCollapsed };
}

/**
 * Switch between Config and Trace modes while ALWAYS preserving whether the
 * panel is currently collapsed or expanded.
 */
export function switchPanelMode(
  state: BuilderShellState,
  nextMode: InspectorMode
): BuilderShellState {
  if (state.panelMode === nextMode) return state;
  return { ...state, panelMode: nextMode };
}

/**
 * Expand the right inspector strip directly into a requested mode (Config or Trace).
 */
export function openPanelInMode(
  state: BuilderShellState,
  nextMode: InspectorMode
): BuilderShellState {
  return { ...state, panelCollapsed: false, panelMode: nextMode };
}

/**
 * Clicking a canvas node opens its Config panel while keeping the palette state as-is.
 * Clicking the empty canvas pane automatically collapses the right inspector panel
 * (both Config and Trace modes).
 */
export function selectNodeInShell(
  state: BuilderShellState,
  nodeId: string | null
): BuilderShellState {
  if (!nodeId) {
    if (state.panelCollapsed) return state;
    return { ...state, panelCollapsed: true };
  }
  return { ...state, panelCollapsed: false, panelMode: "config" };
}

/**
 * Starting a run auto-folds the left palette and opens the right inspector
 * directly into live Trace mode (matching approved Stitch Builder C).
 */
export function startRunInShell(state: BuilderShellState): BuilderShellState {
  return {
    ...state,
    paletteCollapsed: true,
    panelCollapsed: false,
    panelMode: "trace",
  };
}

/**
 * Reveal a failed run node inside Trace mode without forcing palette state changes
 * (matching approved Stitch Builder D).
 */
export function revealFailedNodeInShell(
  state: BuilderShellState
): BuilderShellState {
  return {
    ...state,
    panelCollapsed: false,
    panelMode: "trace",
  };
}
