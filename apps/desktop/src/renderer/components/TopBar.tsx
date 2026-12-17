import React, { useRef, useState } from "react";
import {
  Check,
  Database,
  GitCompare,
  KeyRound,
  LayoutTemplate,
  MessageSquare,
  Pencil,
  Play,
  Redo2,
  RefreshCw,
  Save,
  Undo2,
  Workflow,
} from "lucide-react";
import {
  DEFAULT_WORKFLOW_NAMES,
  normalizeWorkflowName,
} from "../utils/workflowUtils";
import { Button } from "./ui/primitives";

interface TopBarProps {
  workflowName: string;
  savedWorkflowName?: string;
  onWorkflowNameChange: (name: string) => void;
  onCommitWorkflowName?: (name: string) => void;
  graphMode: "query" | "ingestion";
  viewMode?: "builder" | "run";
  onGraphModeChange: (mode: "query" | "ingestion") => void;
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
    const cleaned = normalizeWorkflowName(workflowName, titleBeforeFocus || savedWorkflowName || fallbackName);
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
    <header style={{
      height: "56px",
      backgroundColor: "var(--rs-card)",
      borderBottom: "1px solid var(--rs-border)",
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      gap: "12px",
      padding: "0 16px",
      userSelect: "none",
    }}>
      {/* Left: Editable Workflow Title Pill and Graph Mode Toggle */}
      <div style={{ display: "flex", alignItems: "center", gap: "12px", minWidth: 0 }}>
        <div
          className="rs-workflow-pill"
          title="Click to rename workflow (Enter to save, Esc to cancel)"
        >
          <Workflow size={16} color="var(--rs-accent)" aria-hidden="true" style={{ flexShrink: 0 }} />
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
            className="rs-workflow-pill-input"
          />
          <Button
            variant="ghost"
            size="icon"
            aria-label="Edit workflow name"
            title="Rename workflow"
            onClick={() => {
              titleInputRef.current?.focus();
              titleInputRef.current?.select();
            }}
            style={{ width: "24px", height: "24px" }}
          >
            <Pencil size={12} aria-hidden="true" />
          </Button>
        </div>

        {/* Mode Toggle: Query Graph vs Ingestion Graph */}
        <div style={{
          display: "flex",
          backgroundColor: "var(--rs-bg)",
          padding: "2px",
          borderRadius: "6px",
          border: "1px solid var(--rs-border)",
          flexShrink: 0,
        }}>
          <button
            type="button"
            aria-pressed={graphMode === "query"}
            onClick={() => onGraphModeChange("query")}
            style={{
              display: "flex",
              alignItems: "center",
              gap: "6px",
              padding: "4px 10px",
              borderRadius: "4px",
              fontSize: "12px",
              fontWeight: 500,
              border: "none",
              cursor: "pointer",
              backgroundColor: graphMode === "query" ? "var(--rs-primary)" : "transparent",
              color: graphMode === "query" ? "#ffffff" : "var(--rs-fg-muted)",
            }}
          >
            <Workflow size={14} aria-hidden="true" />
            Query graph
          </button>
          <button
            type="button"
            aria-pressed={graphMode === "ingestion"}
            onClick={() => onGraphModeChange("ingestion")}
            style={{
              display: "flex",
              alignItems: "center",
              gap: "6px",
              padding: "4px 10px",
              borderRadius: "4px",
              fontSize: "12px",
              fontWeight: 500,
              border: "none",
              cursor: "pointer",
              backgroundColor: graphMode === "ingestion" ? "var(--rs-primary)" : "transparent",
              color: graphMode === "ingestion" ? "#ffffff" : "var(--rs-fg-muted)",
            }}
          >
            <Database size={14} aria-hidden="true" />
            Ingestion graph
          </button>
        </div>
      </div>

      {/* Right: Flows, History, Providers, Save and Run Actions */}
      <div style={{ display: "flex", alignItems: "center", gap: "8px", flexShrink: 0 }}>
        {onUndo && onRedo && (
          <div style={{ display: "flex", alignItems: "center", gap: "4px" }}>
            <Button
              variant="secondary"
              size="icon"
              onClick={onUndo}
              disabled={!canUndo}
              aria-label="Undo canvas change"
              title="Undo (Ctrl+Z)"
            >
              <Undo2 size={14} aria-hidden="true" />
            </Button>
            <Button
              variant="secondary"
              size="icon"
              onClick={onRedo}
              disabled={!canRedo}
              aria-label="Redo canvas change"
              title="Redo (Ctrl+Shift+Z / Ctrl+Y)"
            >
              <Redo2 size={14} aria-hidden="true" />
            </Button>
          </div>
        )}
        <Button
          variant="secondary"
          size="md"
          onClick={onOpenWorkflows}
          title="Load Templates, Open, Rename, or Delete Saved Workflows"
        >
          <LayoutTemplate size={14} color="var(--rs-accent)" aria-hidden="true" />
          Flows
        </Button>

        {onOpenCompare && (
          <Button
            variant="secondary"
            size="md"
            onClick={onOpenCompare}
            title="Compare two Workflows side-by-side"
          >
            <GitCompare size={14} color="var(--rs-accent)" aria-hidden="true" />
            Compare
          </Button>
        )}

        <Button
          variant="secondary"
          size="md"
          onClick={onOpenProviders}
          title="Configure Local Ollama & Cloud Provider API Keys"
        >
          <KeyRound size={14} color="var(--rs-accent)" aria-hidden="true" />
          Providers
          {typeof readyProviderCount === "number" && (
            <span
              style={{
                fontSize: "10px",
                padding: "1px 6px",
                borderRadius: "999px",
                backgroundColor: "var(--rs-card)",
                color: "var(--rs-accent)",
                fontWeight: 700,
              }}
            >
              {readyProviderCount}
            </span>
          )}
        </Button>

        <Button
          variant="secondary"
          size="md"
          onClick={onSave}
          disabled={isSaving}
          title={isDirty ? "Unsaved changes — click to save" : "Save workflow"}
          style={{
            backgroundColor: justSaved ? "#065f46" : "var(--rs-border)",
            borderColor: justSaved
              ? "#10b981"
              : isDirty
              ? "var(--rs-warning)"
              : "var(--rs-border-strong)",
            fontSize: "13px",
          }}
        >
          {isSaving ? (
            <RefreshCw size={14} className="ragshell-spin" aria-hidden="true" />
          ) : justSaved ? (
            <Check size={14} color="#34d399" aria-hidden="true" />
          ) : (
            <Save size={14} aria-hidden="true" />
          )}
          {justSaved ? "Saved" : "Save"}
          {isDirty && !justSaved && (
            <span
              aria-label="Unsaved changes"
              style={{
                width: "6px",
                height: "6px",
                borderRadius: "999px",
                backgroundColor: "var(--rs-warning)",
                display: "inline-block",
              }}
            />
          )}
        </Button>

        {graphMode === "query" && onOpenChat && (
          <Button
            variant="secondary"
            size="md"
            onClick={onOpenChat}
            aria-pressed={viewMode === "run"}
            title="Open Chat panel directly without running a default query"
            style={{
              backgroundColor: viewMode === "run" ? "#0c4a6e" : undefined,
              borderColor: viewMode === "run" ? "var(--rs-accent)" : undefined,
              color: viewMode === "run" ? "#e0f2fe" : undefined,
              fontSize: "13px",
              fontWeight: 600,
            }}
          >
            <MessageSquare
              size={14}
              color={viewMode === "run" ? "#38bdf8" : "var(--rs-accent)"}
              aria-hidden="true"
            />
            Chat
          </Button>
        )}

        <Button
          variant="success"
          size="md"
          onClick={onRun}
          disabled={isRunning || isCancelling}
          title={
            isCancelling
              ? "Cancelling active run..."
              : graphMode === "ingestion"
              ? "Run ingestion pipeline"
              : "Re-run active query or open Chat"
          }
          style={{
            padding: "6px 16px",
            fontSize: "13px",
            fontWeight: 600,
            cursor: isRunning || isCancelling ? "wait" : "pointer",
          }}
        >
          <Play size={14} fill="#ffffff" aria-hidden="true" />
          {isCancelling ? "Cancelling..." : isRunning ? "Running..." : "Run"}
        </Button>
      </div>
    </header>
  );
});

TopBar.displayName = "TopBar";

