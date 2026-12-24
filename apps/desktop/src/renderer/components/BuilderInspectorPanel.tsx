import React from "react";
import {
  Activity,
  ChevronLeft,
  ChevronRight,
  Lock,
  MousePointerClick,
  Sliders,
} from "lucide-react";
import type { InspectorMode } from "../utils/builderShellUtils";

export interface BuilderInspectorPanelProps {
  collapsed: boolean;
  mode: InspectorMode;
  hasSelectedNode: boolean;
  isRunning?: boolean;
  onToggleCollapse: () => void;
  onModeChange: (mode: InspectorMode) => void;
  onExpandToMode: (mode: InspectorMode) => void;
  configContent?: React.ReactNode;
  traceContent?: React.ReactNode;
}

export const BuilderInspectorPanel: React.FC<BuilderInspectorPanelProps> = React.memo(
  ({
    collapsed,
    mode,
    hasSelectedNode,
    isRunning = false,
    onToggleCollapse,
    onModeChange,
    onExpandToMode,
    configContent,
    traceContent,
  }) => {
    if (collapsed) {
      return (
        <aside
          className="rs-strip rs-strip-right"
          aria-label="Collapsed inspector panel"
        >
          <div className="rs-strip-top">
            <button
              type="button"
              className="rs-strip-btn"
              aria-label="Expand inspector panel"
              title={`Expand panel (${mode === "trace" ? "Trace" : "Config"})`}
              onClick={onToggleCollapse}
            >
              <ChevronLeft size={16} aria-hidden="true" />
            </button>

            {isRunning && (
              <span
                className="rs-inspector-lock-icon"
                role="status"
                aria-label="Locked during run"
                title="Configuration editing is locked while a run is active"
              >
                <Lock size={12} aria-hidden="true" />
              </span>
            )}
          </div>

          <button
            type="button"
            className="rs-strip-vertical-label"
            aria-label="Expand inspector panel"
            onClick={onToggleCollapse}
          >
            Config &middot; Trace
          </button>

          <div className="rs-strip-icons">
            <button
              type="button"
              className={`rs-strip-btn${mode === "config" ? " is-active" : ""}`}
              aria-label="Open Config panel"
              aria-pressed={mode === "config"}
              title="Open Config"
              onClick={() => onExpandToMode("config")}
            >
              <Sliders size={15} aria-hidden="true" />
            </button>
            <button
              type="button"
              className={`rs-strip-btn${mode === "trace" ? " is-active" : ""}`}
              aria-label="Open Trace panel"
              aria-pressed={mode === "trace"}
              title="Open Trace"
              onClick={() => onExpandToMode("trace")}
            >
              <Activity size={15} aria-hidden="true" />
            </button>
          </div>
        </aside>
      );
    }

    return (
      <aside className="rs-inspector" aria-label="Builder inspector panel">
        <div className="rs-inspector-header">
          <div className="rs-segmented" role="tablist" aria-label="Inspector mode">
            <button
              type="button"
              role="tab"
              aria-selected={mode === "config"}
              className={`rs-segmented-btn${mode === "config" ? " is-active" : ""}`}
              onClick={() => onModeChange("config")}
            >
              <Sliders size={13} aria-hidden="true" />
              <span>Config</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "trace"}
              className={`rs-segmented-btn${mode === "trace" ? " is-active" : ""}`}
              onClick={() => onModeChange("trace")}
            >
              <Activity size={13} aria-hidden="true" />
              <span>Trace</span>
            </button>
          </div>

          {isRunning && (
            <span className="rs-inspector-lock-pill" role="status" title="Configuration editing is locked while a run is active">
              <Lock size={11} aria-hidden="true" />
              <span>Locked during run</span>
            </span>
          )}

          <button
            type="button"
            className="rs-strip-btn"
            aria-label="Collapse inspector panel"
            title="Collapse panel"
            onClick={onToggleCollapse}
          >
            <ChevronRight size={16} aria-hidden="true" />
          </button>
        </div>

        <div className="rs-inspector-body" role="tabpanel">
          {mode === "config" ? (
            hasSelectedNode && configContent ? (
              configContent
            ) : (
              <div className="rs-inspector-placeholder">
                <MousePointerClick size={22} aria-hidden="true" />
                <div className="rs-inspector-placeholder-title">No node selected</div>
                <p className="rs-inspector-placeholder-desc">
                  Click any node on the canvas to inspect and edit its configuration.
                </p>
              </div>
            )
          ) : traceContent ? (
            traceContent
          ) : (
            <div className="rs-inspector-placeholder">
              <Activity size={22} aria-hidden="true" />
              <div className="rs-inspector-placeholder-title">Trace panel placeholder</div>
              <p className="rs-inspector-placeholder-desc">
                Live execution traces, per-node timings, and streamed tokens connect here in Step 5.
              </p>
              <span className="rs-theme-badge rs-theme-badge-info">
                <Activity size={11} aria-hidden="true" />
                Coming in Step 5
              </span>
            </div>
          )}
        </div>
      </aside>
    );
  }
);

BuilderInspectorPanel.displayName = "BuilderInspectorPanel";
