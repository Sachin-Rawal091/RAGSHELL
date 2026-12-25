import React, { useMemo, useState } from "react";
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Loader2,
  RotateCcw,
  Sliders,
  Square,
  Zap,
} from "lucide-react";
import type { NodeRun, RunEvent } from "../types";
import {
  buildTraceModel,
  formatTraceDuration,
  getDefaultExpandedNodeIds,
  redactClientText,
  type TraceNodeRow,
} from "../utils/traceEventModel";

export interface TraceProps {
  events: RunEvent[];
  nodeRuns?: NodeRun[];
  expectedNodeIds?: string[];
  nodeLabels?: Record<string, string>;
  isRunning?: boolean;
  isCancelling?: boolean;
  isStale?: boolean;
  selectedNodeId?: string | null;
  onSelectNode?: (nodeId: string) => void;
  onRetryNode?: (nodeId: string) => void;
  onOpenConfig?: (nodeId: string) => void;
  footerActions?: React.ReactNode;
}

function formatPreviewValue(val: unknown): string {
  if (val === undefined || val === null) return "";
  if (typeof val === "string") return redactClientText(val);
  try {
    return redactClientText(JSON.stringify(val, null, 2));
  } catch {
    return redactClientText(String(val));
  }
}

export const Trace: React.FC<TraceProps> = React.memo(({
  events,
  nodeRuns = [],
  expectedNodeIds = [],
  nodeLabels,
  isRunning = false,
  isCancelling = false,
  isStale = false,
  selectedNodeId = null,
  onSelectNode,
  onRetryNode,
  onOpenConfig,
  footerActions,
}) => {
  const [doneGroupExpanded, setDoneGroupExpanded] = useState(false);
  const [userExpanded, setUserExpanded] = useState<Record<string, boolean>>({});
  const [rawOpen, setRawOpen] = useState(false);

  const model = useMemo(
    () =>
      buildTraceModel(events, {
        nodeRuns,
        expectedNodeIds,
        nodeLabels,
        isRunningOverride: isRunning,
        isCancelling,
      }),
    [events, nodeRuns, expectedNodeIds, nodeLabels, isRunning, isCancelling]
  );

  const defaultExpanded = useMemo(() => getDefaultExpandedNodeIds(model), [model]);

  const isRowExpanded = (row: TraceNodeRow): boolean => {
    if (row.nodeId in userExpanded) return userExpanded[row.nodeId];
    return defaultExpanded.has(row.nodeId);
  };

  const toggleRow = (nodeId: string, currentlyOpen: boolean) => {
    setUserExpanded((prev) => ({ ...prev, [nodeId]: !currentlyOpen }));
    onSelectNode?.(nodeId);
  };

  const doneRows = useMemo(
    () => model.rows.filter((r) => r.status === "success" || r.status === "cached"),
    [model.rows]
  );
  const foldDoneGroup = doneRows.length >= 2;
  const visibleStandaloneRows = useMemo(
    () =>
      foldDoneGroup
        ? model.rows.filter((r) => r.status !== "success" && r.status !== "cached")
        : model.rows,
    [foldDoneGroup, model.rows]
  );

  const renderStatusIcon = (status: TraceNodeRow["status"]) => {
    switch (status) {
      case "running":
        return <Loader2 size={13} className="ragshell-spin" aria-hidden="true" />;
      case "success":
        return <CheckCircle2 size={13} aria-hidden="true" />;
      case "cached":
        return <Zap size={13} aria-hidden="true" />;
      case "error":
        return <AlertCircle size={13} aria-hidden="true" />;
      case "skipped":
        return <ArrowRight size={13} aria-hidden="true" />;
      case "waiting":
      default:
        return <Clock size={13} aria-hidden="true" />;
    }
  };

  const renderNodeRow = (row: TraceNodeRow) => {
    const isOpen = isRowExpanded(row);
    const isSelected = selectedNodeId === row.nodeId;
    const isAutoFailed = row.status === "error" && model.failedNodeId === row.nodeId;
    const hasDetails =
      Boolean(row.error) ||
      Boolean(row.streamText) ||
      row.inputs !== undefined ||
      row.outputs !== undefined ||
      Boolean(row.progressText);

    const statusText =
      row.status === "running"
        ? row.streamText
          ? "streaming"
          : "running"
        : row.status === "cached"
        ? "cached"
        : row.status === "error"
        ? "failed"
        : row.status === "skipped"
        ? "skipped"
        : row.status === "waiting"
        ? "waiting"
        : "done";

    return (
      <div
        key={`${row.nodeId}-${row.iteration}`}
        className={`rs-trace-row is-${row.status}${isSelected ? " is-selected" : ""}`}
      >
        <button
          type="button"
          className="rs-trace-row-trigger"
          aria-expanded={isOpen}
          onClick={() => toggleRow(row.nodeId, isOpen)}
        >
          <span className="rs-trace-row-left">
            {isOpen ? (
              <ChevronDown size={13} aria-hidden="true" />
            ) : (
              <ChevronRight size={13} aria-hidden="true" />
            )}
            <span className={`rs-trace-status-icon is-${row.status}`}>
              {renderStatusIcon(row.status)}
            </span>
            <span className="rs-trace-node-name">{row.label}</span>
            <span className={`rs-trace-status-text is-${row.status}`}>{statusText}</span>
            {row.iteration > 1 && (
              <span className="rs-theme-badge rs-theme-badge-info">iter #{row.iteration}</span>
            )}
            {isAutoFailed && (
              <span className="rs-theme-badge rs-theme-badge-neutral">auto-selected</span>
            )}
          </span>
          <span className="rs-trace-row-right">
            {row.status === "cached" &&
              typeof row.originalDurationMs === "number" &&
              row.originalDurationMs > 0 && (
                <span className="rs-trace-orig-ms">
                  orig {formatTraceDuration(row.originalDurationMs)}
                </span>
              )}
            {row.status !== "waiting" && row.status !== "skipped" && (
              <span className="rs-trace-duration">{formatTraceDuration(row.durationMs)}</span>
            )}
          </span>
        </button>

        {isOpen && (
          <div className="rs-trace-row-body">
            {row.streamText && (
              <div className="rs-trace-stream-box">
                <div className="rs-trace-stream-text">
                  {row.streamText}
                  {row.status === "running" && (
                    <span className="rs-trace-cursor" aria-hidden="true" />
                  )}
                </div>
                <div className="rs-trace-stream-meta">
                  <span>
                    {row.tokenCount} token{row.tokenCount === 1 ? "" : "s"}
                  </span>
                  {row.durationMs !== undefined && (
                    <span>{formatTraceDuration(row.durationMs)}</span>
                  )}
                </div>
              </div>
            )}

            {row.error && (
              <div className="rs-trace-error-box" role="alert">
                {row.error}
              </div>
            )}

            {row.status === "error" && (onRetryNode || onOpenConfig) && (
              <div className="rs-trace-error-actions">
                {onRetryNode && (
                  <button
                    type="button"
                    className="rs-theme-btn rs-theme-btn-primary rs-theme-btn-sm rs-trace-action-flex"
                    onClick={() => onRetryNode(row.nodeId)}
                  >
                    <RotateCcw size={12} aria-hidden="true" />
                    <span>Retry node</span>
                  </button>
                )}
                {onOpenConfig && (
                  <button
                    type="button"
                    className="rs-theme-btn rs-theme-btn-outline rs-theme-btn-sm rs-trace-action-flex"
                    onClick={() => onOpenConfig(row.nodeId)}
                  >
                    <Sliders size={12} aria-hidden="true" />
                    <span>Open config</span>
                  </button>
                )}
              </div>
            )}

            {row.progressText && (
              <div className="rs-trace-progress-note">{row.progressText}</div>
            )}

            {row.inputs !== undefined && (
              <div className="rs-trace-io-block">
                <div className="rs-trace-io-label">in</div>
                <pre className="rs-trace-io-pre">{formatPreviewValue(row.inputs)}</pre>
              </div>
            )}

            {row.outputs !== undefined && (
              <div className="rs-trace-io-block">
                <div className="rs-trace-io-label">out</div>
                <pre className="rs-trace-io-pre">{formatPreviewValue(row.outputs)}</pre>
              </div>
            )}

            {!hasDetails && (
              <div className="rs-trace-empty-detail">No payload recorded for this node.</div>
            )}

            {row.status !== "error" && row.status !== "running" && onRetryNode && !isRunning && (
              <button
                type="button"
                className="rs-trace-rerun-link"
                onClick={() => onRetryNode(row.nodeId)}
              >
                <RotateCcw size={11} aria-hidden="true" />
                <span>Re-run from here</span>
              </button>
            )}
          </div>
        )}
      </div>
    );
  };

  if (model.runStatus === "idle") {
    return (
      <div className="rs-trace-root">
        {isStale && (
          <div className="rs-trace-empty-stale">
            <div className="rs-trace-stale-pill" role="status">
              <AlertTriangle size={12} aria-hidden="true" />
              <span>Canvas edited since last run</span>
            </div>
          </div>
        )}
        <div className="rs-trace-empty-wrap">
          <div className="rs-trace-empty">
            <Activity size={20} aria-hidden="true" />
            <div className="rs-trace-empty-title">No run trace yet</div>
            <p className="rs-trace-empty-desc">
              Click Run or send a message to record per-node execution events.
            </p>
          </div>
        </div>
        {footerActions && (
          <div className="rs-trace-footer rs-trace-footer-end">
            {footerActions}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="rs-trace-root">
      {/* Status Headline + Elapsed + Progress Bar */}
      <div className="rs-trace-header">
        <div className="rs-trace-header-top">
          <span className={`rs-trace-headline is-${model.runStatus}`}>
            {model.runStatus === "running" && (
              <Loader2 size={14} className="ragshell-spin" aria-hidden="true" />
            )}
            {model.runStatus === "done" && <CheckCircle2 size={14} aria-hidden="true" />}
            {model.runStatus === "error" && <AlertCircle size={14} aria-hidden="true" />}
            {model.runStatus === "cancelled" && <Square size={12} aria-hidden="true" />}
            <span>{model.headline}</span>
          </span>
          {model.elapsedMs !== undefined && (
            <span className="rs-trace-elapsed">{formatTraceDuration(model.elapsedMs)}</span>
          )}
        </div>

        {model.totalNodes > 0 && (
          <div className="rs-trace-progress-track" aria-hidden="true">
            <div
              className={`rs-trace-progress-fill is-${model.runStatus}`}
              style={{ width: `${Math.max(4, Math.min(100, model.progressPercent))}%` }}
            />
          </div>
        )}

        {isStale && (
          <div className="rs-trace-stale-pill" role="status">
            <AlertTriangle size={12} aria-hidden="true" />
            <span>Canvas edited since last run</span>
          </div>
        )}
      </div>

      {/* Scrollable Trace Rows */}
      <div className="rs-trace-scroll">
        {foldDoneGroup && (
          <div className="rs-trace-done-group">
            <button
              type="button"
              className="rs-trace-done-trigger"
              aria-expanded={doneGroupExpanded}
              onClick={() => setDoneGroupExpanded((v) => !v)}
            >
              <span className="rs-trace-row-left">
                {doneGroupExpanded ? (
                  <ChevronDown size={13} aria-hidden="true" />
                ) : (
                  <ChevronRight size={13} aria-hidden="true" />
                )}
                <span className="rs-trace-status-icon is-success">
                  <CheckCircle2 size={13} aria-hidden="true" />
                </span>
                <span className="rs-trace-done-label">
                  {doneRows.length} done
                </span>
                <span className="rs-trace-duration">
                  {formatTraceDuration(model.totalDoneDurationMs)}
                </span>
              </span>
              {model.cachedCount > 0 && (
                <span className="rs-theme-badge rs-theme-badge-info">
                  <Zap size={10} aria-hidden="true" />
                  {model.cachedCount} cached
                </span>
              )}
            </button>
            {doneGroupExpanded && (
              <div className="rs-trace-done-children">{doneRows.map(renderNodeRow)}</div>
            )}
          </div>
        )}

        {visibleStandaloneRows.map(renderNodeRow)}

        {model.runStatus === "running" && model.waitingCount > 0 && (
          <div className="rs-trace-waiting-footer">
            <Clock size={12} aria-hidden="true" />
            <span>
              waiting: {model.waitingCount} node{model.waitingCount === 1 ? "" : "s"}
            </span>
          </div>
        )}
      </div>

      {/* Raw Event Stream Drawer + Optional Footer Actions */}
      <div className="rs-trace-footer">
        <button
          type="button"
          className="rs-trace-raw-toggle"
          aria-expanded={rawOpen}
          onClick={() => setRawOpen((v) => !v)}
        >
          {rawOpen ? (
            <ChevronDown size={12} aria-hidden="true" />
          ) : (
            <ChevronRight size={12} aria-hidden="true" />
          )}
          <span>Raw stream ({model.dedupedEventCount})</span>
        </button>
        {footerActions}
      </div>

      {rawOpen && (
        <div className="rs-trace-raw-log" role="log" aria-label="Raw execution event stream">
          {model.orderedEvents.length === 0 ? (
            <div className="rs-trace-empty-detail">No raw events captured.</div>
          ) : (
            model.orderedEvents.map((ev, i) => (
              <div
                key={`${ev.seq ?? i}-${ev.type}-${ev.node_id ?? "graph"}`}
                className={`rs-trace-raw-line${ev.type === "error" ? " is-error" : ""}`}
              >
                <span className="rs-trace-raw-type">[{ev.type}]</span>{" "}
                {ev.seq !== undefined ? `#${ev.seq} ` : ""}
                {ev.node_id ? `${ev.node_id} ` : ""}
                {ev.data !== undefined ? formatPreviewValue(ev.data) : ""}
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
});

Trace.displayName = "Trace";
