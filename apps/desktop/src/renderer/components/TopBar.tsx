import React, { useRef, useState } from "react";
import {
  Check,
  Database,
  GitCompare,
  Home,
  KeyRound,
  LayoutTemplate,
  MessageSquare,
  Pencil,
  Play,
  Redo2,
  RefreshCw,
  Save,
  Square,
  Undo2,
  Workflow,
} from "lucide-react";
import {
  DEFAULT_WORKFLOW_NAMES,
  normalizeWorkflowName,
} from "../utils/workflowUtils";

interface TopBarProps {
  workflowName: string;
  savedWorkflowName?: string;
  onWorkflowNameChange: (name: string) => void;
  onCommitWorkflowName?: (name: string) => void;
  graphMode: "query" | "ingestion";
  viewMode?: "builder" | "run";
  onGraphModeChange: (mode: "query" | "ingestion") => void;
  onOpenHome?: () => void;
  onOpenWorkflows: () => void;
  onOpenCompare?: () => void;
  onUndo?: () => void;
  onRedo?: () => void;
  canUndo?: boolean;
  canRedo?: boolean;
  isDirty?: boolean;
  onSave: () => void;
  onOpenChat?: () => void;
  onRun: () => void;
  onCancelRun?: () => void;
  onOpenProviders: () => void;
  readyProviderCount?: number;
  isRunning: boolean;
  isCancelling?: boolean;
  isSaving: boolean;
  justSaved?: boolean;
}

export const TopBar: React.FC<TopBarProps> = React.memo(({
  workflowName,
  savedWorkflowName,
  onWorkflowNameChange,
  onCommitWorkflowName,
  graphMode,
  viewMode = "builder",
  onGraphModeChange,
  onOpenHome,
  onOpenWorkflows,
  onOpenCompare,
  onUndo,
  onRedo,
  canUndo = false,
  canRedo = false,
  isDirty = false,
  onSave,
  onOpenChat,
  onRun,
  onCancelRun,
  onOpenProviders,
  readyProviderCount,
  isRunning,
  isCancelling = false,
  isSaving,
  justSaved,
}) => {
  const titleInputRef = useRef<HTMLInputElement>(null);
  const [titleBeforeFocus, setTitleBeforeFocus] = useState<string>(workflowName);

  const fallbackName = DEFAULT_WORKFLOW_NAMES[graphMode];

  const handleTitleFocus = () => {
    setTitleBeforeFocus(workflowName);
  };

  const handleTitleBlur = () => {
    const cleaned = normalizeWorkflowName(
      workflowName,
      titleBeforeFocus || savedWorkflowName || fallbackName
    );
    if (cleaned !== workflowName) {
      onWorkflowNameChange(cleaned);
    }
  };

  const handleTitleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      const cleaned = normalizeWorkflowName(
        workflowName,
        titleBeforeFocus || savedWorkflowName || fallbackName
      );
      onWorkflowNameChange(cleaned);
      if (onCommitWorkflowName) {
        onCommitWorkflowName(cleaned);
      }
      titleInputRef.current?.blur();
    } else if (e.key === "Escape") {
      e.preventDefault();
      const reverted = normalizeWorkflowName(
        titleBeforeFocus || savedWorkflowName || fallbackName,
        fallbackName
      );
      onWorkflowNameChange(reverted);
      titleInputRef.current?.blur();
    }
  };

  return (
    <header className="rs-topbar">
      {/* Left: Home, Editable Workflow Title Pill and Graph Mode Toggle */}
      <div className="rs-topbar-group rs-topbar-left">
        {onOpenHome && (
          <button
            type="button"
            className="rs-topbar-icon-btn"
            onClick={onOpenHome}
            aria-label="Back to Home"
            title="Home — Saved workflows & templates"
          >
            <Home size={15} aria-hidden="true" />
          </button>
        )}

        <div
          className="rs-topbar-pill"
          title="Click to rename workflow (Enter to save, Esc to cancel)"
        >
          <Workflow size={14} className="rs-topbar-accent-icon" aria-hidden="true" />
          <input
            ref={titleInputRef}
            type="text"
            aria-label="Workflow name"
            placeholder={fallbackName}
            maxLength={120}
            value={workflowName}
            onFocus={handleTitleFocus}
            onBlur={handleTitleBlur}
            onKeyDown={handleTitleKeyDown}
            onChange={(e) => onWorkflowNameChange(e.target.value)}
            className="rs-topbar-pill-input"
          />
          <button
            type="button"
            className="rs-topbar-pill-edit"
            aria-label="Edit workflow name"
            title="Rename workflow"
            onClick={() => {
              titleInputRef.current?.focus();
              titleInputRef.current?.select();
            }}
          >
            <Pencil size={12} aria-hidden="true" />
          </button>
        </div>

        {/* Mode Toggle: Query vs Ingest */}
        <div className="rs-segmented" role="group" aria-label="Graph mode">
          <button
            type="button"
            aria-pressed={graphMode === "query"}
            className={`rs-segmented-btn${graphMode === "query" ? " is-active" : ""}`}
            onClick={() => onGraphModeChange("query")}
          >
            <Workflow size={13} aria-hidden="true" />
            <span>Query</span>
          </button>
          <button
            type="button"
            aria-pressed={graphMode === "ingestion"}
            className={`rs-segmented-btn${graphMode === "ingestion" ? " is-active" : ""}`}
            onClick={() => onGraphModeChange("ingestion")}
          >
            <Database size={13} aria-hidden="true" />
            <span>Ingest</span>
          </button>
        </div>
      </div>

      {/* Right: History, Flows, Compare, Providers, Save, Chat, and Primary Run */}
      <div className="rs-topbar-group rs-topbar-right">
        {onUndo && onRedo && (
          <div className="rs-topbar-history">
            <button
              type="button"
              className="rs-topbar-icon-btn"
              onClick={onUndo}
              disabled={!canUndo}
              aria-label="Undo canvas change"
              title="Undo (Ctrl+Z)"
            >
              <Undo2 size={14} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="rs-topbar-icon-btn"
              onClick={onRedo}
              disabled={!canRedo}
              aria-label="Redo canvas change"
              title="Redo (Ctrl+Shift+Z / Ctrl+Y)"
            >
              <Redo2 size={14} aria-hidden="true" />
            </button>
          </div>
        )}

        <button
          type="button"
          className="rs-topbar-btn"
          onClick={onOpenWorkflows}
          title="Load Templates, Open, Rename, or Delete Saved Workflows"
        >
          <LayoutTemplate size={14} aria-hidden="true" />
          <span>Flows</span>
        </button>

        {onOpenCompare && (
          <button
            type="button"
            className="rs-topbar-btn"
            onClick={onOpenCompare}
            title="Compare two Workflows side-by-side"
          >
            <GitCompare size={14} aria-hidden="true" />
            <span>Compare</span>
          </button>
        )}

        <button
          type="button"
          className="rs-topbar-btn"
          onClick={onOpenProviders}
          title="Configure Local Ollama & Cloud Provider API Keys"
        >
          <KeyRound size={14} aria-hidden="true" />
          <span>Providers</span>
          {typeof readyProviderCount === "number" && (
            <span className="rs-topbar-count">{readyProviderCount}</span>
          )}
        </button>

        <button
          type="button"
          className={`rs-topbar-btn${justSaved ? " is-saved" : isDirty ? " is-dirty" : ""}`}
          onClick={onSave}
          disabled={isSaving}
          title={isDirty ? "Unsaved changes — click to save" : "Save workflow"}
        >
          {isSaving ? (
            <RefreshCw size={14} className="ragshell-spin" aria-hidden="true" />
          ) : justSaved ? (
            <Check size={14} aria-hidden="true" />
          ) : (
            <Save size={14} aria-hidden="true" />
          )}
          <span>{justSaved ? "Saved" : "Save"}</span>
          {isDirty && !justSaved && (
            <span className="rs-topbar-dirty-dot" aria-label="Unsaved changes" />
          )}
        </button>

        {graphMode === "query" && onOpenChat && (
          <button
            type="button"
            className={`rs-topbar-btn${viewMode === "run" ? " is-chat-active" : ""}`}
            onClick={onOpenChat}
            aria-pressed={viewMode === "run"}
            title="Open Chat screen"
          >
            <MessageSquare size={14} aria-hidden="true" />
            <span>Chat</span>
          </button>
        )}

        {isRunning && onCancelRun ? (
          <button
            type="button"
            className="rs-theme-btn rs-theme-btn-danger rs-topbar-run-btn"
            onClick={onCancelRun}
            disabled={isCancelling}
            title={isCancelling ? "Stopping active run..." : "Stop active run"}
          >
            <Square size={12} fill="currentColor" aria-hidden="true" />
            <span>{isCancelling ? "Stopping..." : "Stop"}</span>
          </button>
        ) : (
          <button
            type="button"
            className="rs-theme-btn rs-theme-btn-primary rs-topbar-run-btn"
            onClick={onRun}
            disabled={isRunning || isCancelling}
            title={
              isCancelling
                ? "Cancelling active run..."
                : graphMode === "ingestion"
                ? "Run ingestion pipeline on canvas"
                : "Run workflow on canvas"
            }
          >
            <Play size={14} fill="currentColor" aria-hidden="true" />
            <span>{isCancelling ? "Cancelling..." : isRunning ? "Running..." : "Run"}</span>
          </button>
        )}
      </div>
    </header>
  );
});

TopBar.displayName = "TopBar";
