import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  Check,
  Clock,
  FilePlus2,
  FolderOpen,
  LayoutTemplate,
  MessageSquare,
  Pencil,
  Search,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import type {
  SavedWorkflowRecord,
  WorkflowSummary,
  WorkflowTemplateDetail,
  WorkflowTemplateSummary,
} from "../types";
import type { WorkflowsModalTab } from "../utils/sessionUtils";
import {
  deleteWorkflow,
  fetchTemplate,
  fetchTemplates,
  getWorkflow,
  listWorkflows,
  renameWorkflow,
} from "../api";
import { useAccessibleModal } from "../utils/useAccessibleModal";
import {
  filterWorkflowSummaries,
  filterWorkflowTemplates,
  formatWorkflowUpdatedTime,
} from "../utils/workflowUtils";
import { formatCompactRelativeTime } from "../utils/homeUtils";
import { Badge, Button, Input } from "./ui/primitives";

export interface SavedWorkflowsListProps {
  workflows: WorkflowSummary[];
  currentWorkflowId: string;
  searchQuery: string;
  loading?: boolean;
  errorMsg?: string | null;
  variant?: "modal" | "sidebar";
  busyId?: string | null;
  busyOpenMode?: "open" | "chat" | null;
  editingId?: string | null;
  editingName?: string;
  confirmDeleteId?: string | null;
  onOpenWorkflow: (workflowId: string, openChat?: boolean) => void;
  onBeginRename: (workflow: WorkflowSummary) => void;
  onEditingNameChange: (name: string) => void;
  onCancelRename: () => void;
  onSaveRename: (workflowId: string) => void;
  onRequestDelete: (workflowId: string) => void;
  onCancelDelete: () => void;
  onConfirmDelete: (workflowId: string) => void;
  onClearSearch?: () => void;
  onRetry?: () => void;
}

export const SavedWorkflowsList: React.FC<SavedWorkflowsListProps> = ({
  workflows,
  currentWorkflowId,
  searchQuery,
  loading = false,
  errorMsg = null,
  variant = "modal",
  busyId = null,
  busyOpenMode = null,
  editingId = null,
  editingName = "",
  confirmDeleteId = null,
  onOpenWorkflow,
  onBeginRename,
  onEditingNameChange,
  onCancelRename,
  onSaveRename,
  onRequestDelete,
  onCancelDelete,
  onConfirmDelete,
  onClearSearch,
  onRetry,
}) => {
  const isSidebar = variant === "sidebar";
  const filteredWorkflows = useMemo(
    () => filterWorkflowSummaries(workflows, searchQuery),
    [workflows, searchQuery]
  );

  if (loading) {
    if (isSidebar) {
      return (
        <div className="rs-wf-skeleton-stack" role="status" aria-label="Loading saved workflows">
          {[0, 1, 2].map((i) => (
            <div key={i} className="rs-wf-skeleton-row" aria-hidden="true">
              <div className="rs-home-shimmer rs-wf-skeleton-title" />
              <div className="rs-home-shimmer rs-wf-skeleton-meta" />
            </div>
          ))}
        </div>
      );
    }
    return (
      <div style={{ fontSize: "13px", color: "var(--rs-fg-muted)", padding: "12px 0" }}>
        Loading workflows and templates...
      </div>
    );
  }

  if (isSidebar && errorMsg) {
    return (
      <div className="rs-wf-sidebar-error" role="alert">
        <div className="rs-wf-sidebar-error-body">
          <div className="rs-wf-sidebar-error-title">Failed to load saved workflows</div>
          <div className="rs-wf-sidebar-error-detail">{errorMsg}</div>
        </div>
        {onRetry && (
          <button type="button" className="rs-theme-btn rs-theme-btn-outline rs-theme-btn-sm" onClick={onRetry}>
            Retry
          </button>
        )}
      </div>
    );
  }

  if (workflows.length === 0) {
    if (isSidebar) {
      return (
        <div className="rs-wf-sidebar-empty">
          <FolderOpen size={18} aria-hidden="true" />
          <div className="rs-wf-sidebar-empty-title">No saved workflows yet</div>
          <div className="rs-wf-sidebar-empty-desc">
            Start from Blank or a template and save your pipeline.
          </div>
        </div>
      );
    }
    return (
      <div
        style={{
          padding: "24px 16px",
          backgroundColor: "var(--rs-bg)",
          border: "1px dashed var(--rs-border-strong)",
          borderRadius: "8px",
          textAlign: "center",
          fontSize: "13px",
          color: "var(--text-primary)",
        }}
      >
        No saved workflows yet. Click <strong>Save</strong> in the top bar to save your current graph.
      </div>
    );
  }

  if (filteredWorkflows.length === 0) {
    if (isSidebar) {
      return (
        <div className="rs-wf-sidebar-empty">
          <FolderOpen size={18} aria-hidden="true" />
          <div className="rs-wf-sidebar-empty-title">
            No saved workflows match &ldquo;{searchQuery}&rdquo;
          </div>
          {onClearSearch && (
            <button type="button" className="rs-wf-clear-link" onClick={onClearSearch}>
              Clear filter
            </button>
          )}
        </div>
      );
    }
    return (
      <div
        style={{
          padding: "20px 16px",
          backgroundColor: "var(--rs-bg)",
          border: "1px dashed var(--rs-border-strong)",
          borderRadius: "8px",
          textAlign: "center",
          fontSize: "13px",
          color: "var(--rs-fg-muted)",
        }}
      >
        No saved workflows match &ldquo;{searchQuery}&rdquo;.
      </div>
    );
  }

  if (isSidebar) {
    return (
      <div className="rs-wf-sidebar-list" role="list" aria-label="Saved workflows">
        {filteredWorkflows.map((wf) => {
          const isActive = wf.id === currentWorkflowId;
          const isEditing = editingId === wf.id;
          const isConfirming = confirmDeleteId === wf.id;
          const isUntrusted = wf.trust_level === "untrusted";
          const updatedFull = new Date(wf.updated_at).toLocaleString();
          const updatedShort = formatCompactRelativeTime(wf.updated_at);

          return (
            <div
              key={wf.id}
              role="listitem"
              className={`rs-wf-sidebar-card${isActive ? " is-active" : ""}`}
            >
              {isEditing ? (
                <div className="rs-wf-sidebar-edit">
                  <input
                    type="text"
                    autoFocus
                    maxLength={120}
                    aria-label={`Rename workflow ${wf.name}`}
                    className="rs-theme-input rs-wf-sidebar-input"
                    value={editingName}
                    disabled={busyId === wf.id}
                    onChange={(e) => onEditingNameChange(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        onSaveRename(wf.id);
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        onCancelRename();
                      }
                    }}
                  />
                  <div className="rs-wf-sidebar-edit-actions">
                    <button
                      type="button"
                      className="rs-theme-btn rs-theme-btn-primary rs-theme-btn-sm"
                      aria-label="Save workflow name"
                      disabled={busyId !== null}
                      onClick={() => onSaveRename(wf.id)}
                    >
                      <Check size={13} aria-hidden="true" />
                      Save
                    </button>
                    <button
                      type="button"
                      className="rs-theme-btn rs-theme-btn-outline rs-theme-btn-sm"
                      aria-label="Cancel rename"
                      disabled={busyId === wf.id}
                      onClick={onCancelRename}
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <div className="rs-wf-sidebar-top">
                    <button
                      type="button"
                      className="rs-wf-sidebar-title-btn"
                      title={`${wf.name} — click to open in Builder (double-click to rename)`}
                      onClick={() => onOpenWorkflow(wf.id, false)}
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        onBeginRename(wf);
                      }}
                    >
                      <span className="rs-wf-sidebar-title">{wf.name}</span>
                    </button>
                    <span
                      className="rs-wf-sidebar-time"
                      title={`ID: ${wf.id}\nLast saved: ${updatedFull}`}
                    >
                      {updatedShort}
                    </span>
                  </div>

                  <div className="rs-wf-sidebar-badges">
                    <span className="rs-theme-badge rs-theme-badge-info">
                      <Sparkles size={10} aria-hidden="true" />
                      {wf.mode}
                    </span>
                    {isActive && (
                      <span className="rs-theme-badge rs-theme-badge-success">
                        <Check size={10} aria-hidden="true" />
                        Active
                      </span>
                    )}
                    {isUntrusted && (
                      <span className="rs-theme-badge rs-theme-badge-warning">Review</span>
                    )}
                  </div>

                  {isConfirming ? (
                    <div className="rs-wf-sidebar-confirm">
                      <button
                        type="button"
                        className="rs-theme-btn rs-theme-btn-danger rs-theme-btn-sm"
                        disabled={busyId !== null}
                        onClick={() => onConfirmDelete(wf.id)}
                      >
                        Confirm Delete
                      </button>
                      <button
                        type="button"
                        className="rs-theme-btn rs-theme-btn-outline rs-theme-btn-sm"
                        onClick={onCancelDelete}
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <div className="rs-wf-sidebar-actions">
                      {wf.mode !== "ingestion" && (
                        <button
                          type="button"
                          className="rs-wf-icon-btn"
                          aria-label={`Open ${wf.name} in Chat`}
                          title={`Chat with ${wf.name}`}
                          disabled={busyId !== null}
                          onClick={() => onOpenWorkflow(wf.id, true)}
                        >
                          <MessageSquare size={13} aria-hidden="true" />
                        </button>
                      )}
                      <button
                        type="button"
                        className="rs-wf-icon-btn"
                        aria-label={`Open ${wf.name} in Builder`}
                        title={`Open ${wf.name} in Builder`}
                        disabled={busyId !== null}
                        onClick={() => onOpenWorkflow(wf.id, false)}
                      >
                        <FolderOpen size={13} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="rs-wf-icon-btn"
                        aria-label={`Rename workflow ${wf.name}`}
                        title={`Rename ${wf.name}`}
                        disabled={busyId !== null}
                        onClick={() => onBeginRename(wf)}
                      >
                        <Pencil size={13} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="rs-wf-icon-btn is-danger"
                        aria-label={`Delete workflow ${wf.name}`}
                        title={`Delete ${wf.name}`}
                        disabled={busyId !== null}
                        onClick={() => onRequestDelete(wf.id)}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          );
        })}
      </div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
      {filteredWorkflows.map((wf) => {
        const isActive = wf.id === currentWorkflowId;
        const isEditing = editingId === wf.id;
        const isConfirming = confirmDeleteId === wf.id;
        const isUntrusted = wf.trust_level === "untrusted";
        const updatedFull = new Date(wf.updated_at).toLocaleString();
        const updatedShort = formatWorkflowUpdatedTime(wf.updated_at);

        return (
          <div
            key={wf.id}
            className="rs-workflow-card"
            style={{
              padding: "11px 14px",
              borderColor: isActive ? "var(--rs-accent)" : undefined,
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "12px",
            }}
          >
            <div style={{ flex: 1, minWidth: 0 }}>
              {isEditing ? (
                <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                  <Input
                    type="text"
                    autoFocus
                    maxLength={120}
                    aria-label={`Rename workflow ${wf.name}`}
                    value={editingName}
                    disabled={busyId === wf.id}
                    onChange={(e) => onEditingNameChange(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        onSaveRename(wf.id);
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        onCancelRename();
                      }
                    }}
                    style={{ height: "30px", fontSize: "13px", fontWeight: 600 }}
                  />
                  <Button
                    variant="primary"
                    size="icon"
                    aria-label="Save workflow name"
                    title="Save name (Enter)"
                    disabled={busyId !== null}
                    onClick={() => onSaveRename(wf.id)}
                  >
                    <Check size={14} aria-hidden="true" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label="Cancel rename"
                    title="Cancel (Esc)"
                    disabled={busyId === wf.id}
                    onClick={onCancelRename}
                  >
                    <X size={14} aria-hidden="true" />
                  </Button>
                </div>
              ) : (
                <>
                  <div style={{ display: "flex", alignItems: "center", gap: "8px", minWidth: 0 }}>
                    <span
                      title={`${wf.name} (double-click to rename)`}
                      onDoubleClick={() => onBeginRename(wf)}
                      style={{
                        fontWeight: 600,
                        fontSize: "14px",
                        color: "var(--rs-fg)",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                        minWidth: 0,
                        cursor: "text",
                      }}
                    >
                      {wf.name}
                    </span>
                    <Badge tone={wf.mode === "ingestion" ? "purple" : "info"}>
                      {wf.mode}
                    </Badge>
                    {isActive && <Badge tone="success">Active</Badge>}
                    {isUntrusted && <Badge tone="warning">Review</Badge>}
                  </div>
                  <div
                    title={`ID: ${wf.id}\nLast saved: ${updatedFull}`}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: "5px",
                      fontSize: "11px",
                      color: "var(--rs-fg-muted)",
                      marginTop: "3px",
                    }}
                  >
                    <Clock size={11} aria-hidden="true" />
                    <span>{updatedShort}</span>
                  </div>
                </>
              )}
            </div>

            {!isEditing && (
              <div style={{ display: "flex", alignItems: "center", gap: "6px", flexShrink: 0 }}>
                {isConfirming ? (
                  <>
                    <Button
                      variant="destructive"
                      size="sm"
                      disabled={busyId !== null}
                      onClick={() => onConfirmDelete(wf.id)}
                    >
                      Confirm Delete
                    </Button>
                    <Button variant="secondary" size="sm" onClick={onCancelDelete}>
                      Cancel
                    </Button>
                  </>
                ) : (
                  <>
                    {wf.mode !== "ingestion" && (
                      <Button
                        variant="primary"
                        size="sm"
                        disabled={busyId !== null}
                        title={`Open ${wf.name} and start chatting directly`}
                        onClick={() => onOpenWorkflow(wf.id, true)}
                      >
                        <MessageSquare size={13} aria-hidden="true" />
                        {busyId === wf.id && busyOpenMode === "chat" ? "Opening..." : "Chat"}
                      </Button>
                    )}
                    <Button
                      variant={wf.mode === "ingestion" ? "primary" : "secondary"}
                      size="sm"
                      disabled={busyId !== null}
                      title={`Open ${wf.name} in canvas builder`}
                      onClick={() => onOpenWorkflow(wf.id, false)}
                    >
                      {busyId === wf.id && busyOpenMode === "open" ? "Opening..." : "Open"}
                    </Button>
                    <Button
                      variant="secondary"
                      size="icon"
                      aria-label={`Rename workflow ${wf.name}`}
                      title={`Rename ${wf.name}`}
                      disabled={busyId !== null}
                      onClick={() => onBeginRename(wf)}
                    >
                      <Pencil size={13} aria-hidden="true" />
                    </Button>
                    <Button
                      variant="secondary"
                      size="icon"
                      aria-label={`Delete workflow ${wf.name}`}
                      title={`Delete ${wf.name}`}
                      disabled={busyId !== null}
                      onClick={() => onRequestDelete(wf.id)}
                      style={{ color: "var(--status-error)" }}
                    >
                      <Trash2 size={13} aria-hidden="true" />
                    </Button>
                  </>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
};

interface WorkflowsModalProps {
  isOpen: boolean;
  onClose: () => void;
  currentWorkflowId: string;
  onLoadTemplate: (template: WorkflowTemplateDetail) => void;
  onLoadWorkflow: (workflow: SavedWorkflowRecord, options?: { openChat?: boolean }) => void;
  onStartBlank: (mode: "query" | "ingestion") => void;
  onRenamedWorkflow?: (renamed: WorkflowSummary) => void;
  onDeletedWorkflow?: (deletedId: string) => void;
  activeTab?: WorkflowsModalTab;
  onTabChange?: (tab: WorkflowsModalTab) => void;
}

export const WorkflowsModal: React.FC<WorkflowsModalProps> = ({
  isOpen,
  onClose,
  currentWorkflowId,
  onLoadTemplate,
  onLoadWorkflow,
  onStartBlank,
  onRenamedWorkflow,
  onDeletedWorkflow,
  activeTab: controlledTab,
  onTabChange,
}) => {
  const [internalTab, setInternalTab] = useState<WorkflowsModalTab>(controlledTab ?? "templates");
  const activeTab = controlledTab ?? internalTab;
  const setActiveTab = useCallback(
    (next: WorkflowsModalTab) => {
      setInternalTab(next);
      onTabChange?.(next);
    },
    [onTabChange]
  );
  const [searchQuery, setSearchQuery] = useState("");
  const [templates, setTemplates] = useState<WorkflowTemplateSummary[]>([]);
  const [workflows, setWorkflows] = useState<WorkflowSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [busyOpenMode, setBusyOpenMode] = useState<"open" | "chat" | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const dialogRef = useAccessibleModal(isOpen, onClose);

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    setLoading(true);
    setErrorMsg(null);
    setConfirmDeleteId(null);
    setEditingId(null);
    setEditingName("");
    setSearchQuery("");

    Promise.all([fetchTemplates(), listWorkflows()])
      .then(([tplList, wfList]) => {
        if (cancelled) return;
        setTemplates(tplList);
        setWorkflows(wfList);
      })
      .catch((err) => {
        if (!cancelled) {
          setErrorMsg(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [isOpen]);

  const filteredTemplates = useMemo(
    () => filterWorkflowTemplates(templates, searchQuery),
    [templates, searchQuery]
  );

  if (!isOpen) return null;

  const handlePickTemplate = async (templateId: string) => {
    setBusyId(templateId);
    setErrorMsg(null);
    try {
      const detail = await fetchTemplate(templateId);
      onLoadTemplate(detail);
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleOpenWorkflow = async (workflowId: string, openChat = false) => {
    setBusyId(workflowId);
    setBusyOpenMode(openChat ? "chat" : "open");
    setErrorMsg(null);
    try {
      const record = await getWorkflow(workflowId);
      onLoadWorkflow(record, { openChat });
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
      setBusyOpenMode(null);
    }
  };

  const handleBeginRename = (wf: WorkflowSummary) => {
    setConfirmDeleteId(null);
    setErrorMsg(null);
    setEditingId(wf.id);
    setEditingName(wf.name);
  };

  const handleCancelRename = () => {
    setEditingId(null);
    setEditingName("");
  };

  const handleSaveRename = async (workflowId: string) => {
    const trimmed = editingName.trim().replace(/\s+/g, " ");
    if (!trimmed) {
      setErrorMsg("Workflow name cannot be empty.");
      return;
    }
    setBusyId(workflowId);
    setErrorMsg(null);
    try {
      const updated = await renameWorkflow(workflowId, trimmed);
      setWorkflows((prev) =>
        prev.map((w) => (w.id === workflowId ? { ...w, name: updated.name, updated_at: updated.updated_at } : w))
      );
      setEditingId(null);
      setEditingName("");
      if (onRenamedWorkflow) {
        onRenamedWorkflow(updated);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleConfirmDelete = async (workflowId: string) => {
    setBusyId(workflowId);
    setErrorMsg(null);
    try {
      await deleteWorkflow(workflowId);
      setWorkflows((prev) => prev.filter((w) => w.id !== workflowId));
      setConfirmDeleteId(null);
      if (editingId === workflowId) {
        setEditingId(null);
        setEditingName("");
      }
      if (onDeletedWorkflow) {
        onDeletedWorkflow(workflowId);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        backgroundColor: "rgba(2, 6, 23, 0.74)",
        backdropFilter: "blur(4px)",
        zIndex: 1000,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "24px",
      }}
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="workflows-modal-title"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        style={{
          width: "min(760px, 100%)",
          maxHeight: "84vh",
          backgroundColor: "var(--surface-elevated)",
          border: "1px solid var(--border-subtle)",
          borderRadius: "var(--radius-panel)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          color: "var(--text-primary)",
          boxShadow: "var(--shadow-card)",
        }}
      >
        {/* Header */}
        <div
          style={{
            padding: "14px 18px",
            backgroundColor: "var(--bg-secondary)",
            borderBottom: "1px solid var(--border-subtle)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
            <LayoutTemplate size={18} color="var(--accent-primary)" aria-hidden="true" />
            <div>
              <h2
                id="workflows-modal-title"
                style={{ margin: 0, fontWeight: 700, fontSize: "15px" }}
              >
                Templates & Saved Workflows
              </h2>
              <div style={{ fontSize: "11px", color: "var(--text-secondary)" }}>
                Start from a prebuilt RAG architecture, open a saved workflow, or clear to blank
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close templates and workflows dialog"
            style={{
              background: "none",
              border: "none",
              color: "var(--text-secondary)",
              cursor: "pointer",
              padding: "6px",
              borderRadius: "6px",
              display: "flex",
            }}
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>

        {/* Tabs & Search Bar */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            backgroundColor: "var(--rs-bg)",
            borderBottom: "1px solid var(--rs-border)",
            padding: "0 18px",
            gap: "12px",
          }}
        >
          <div
            role="tablist"
            aria-label="Workflow source sections"
            style={{ display: "flex", gap: "14px" }}
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "templates"}
              onClick={() => setActiveTab("templates")}
              style={{
                padding: "10px 4px",
                fontSize: "13px",
                fontWeight: 600,
                background: "none",
                border: "none",
                borderBottom:
                  activeTab === "templates" ? "2px solid var(--rs-accent)" : "2px solid transparent",
                color: activeTab === "templates" ? "var(--rs-accent)" : "var(--rs-fg-muted)",
                cursor: "pointer",
                display: "flex",
                alignItems: "center",
                gap: "6px",
              }}
            >
              <Sparkles size={14} aria-hidden="true" />
              Templates ({templates.length})
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "saved"}
              onClick={() => setActiveTab("saved")}
              style={{
                padding: "10px 4px",
                fontSize: "13px",
                fontWeight: 600,
                background: "none",
                border: "none",
                borderBottom:
                  activeTab === "saved" ? "2px solid var(--rs-accent)" : "2px solid transparent",
                color: activeTab === "saved" ? "var(--rs-accent)" : "var(--rs-fg-muted)",
                cursor: "pointer",
                display: "flex",
                alignItems: "center",
                gap: "6px",
              }}
            >
              <FolderOpen size={14} aria-hidden="true" />
              Saved Workflows ({workflows.length})
            </button>
          </div>

          <div
            style={{
              position: "relative",
              display: "flex",
              alignItems: "center",
              width: "220px",
              margin: "6px 0",
            }}
          >
            <Search
              size={13}
              aria-hidden="true"
              style={{
                position: "absolute",
                left: "9px",
                color: "var(--rs-fg-muted)",
                pointerEvents: "none",
              }}
            />
            <Input
              type="text"
              aria-label="Filter templates and saved workflows"
              placeholder={activeTab === "templates" ? "Filter templates..." : "Search saved flows..."}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              style={{
                paddingLeft: "28px",
                paddingRight: searchQuery ? "26px" : "10px",
                height: "30px",
                fontSize: "12px",
              }}
            />
            {searchQuery && (
              <Button
                variant="ghost"
                size="icon"
                aria-label="Clear search filter"
                onClick={() => setSearchQuery("")}
                style={{
                  position: "absolute",
                  right: "2px",
                  width: "24px",
                  height: "24px",
                }}
              >
                <X size={12} aria-hidden="true" />
              </Button>
            )}
          </div>
        </div>

        {/* Body */}
        <div
          style={{
            flex: 1,
            overflowY: "auto",
            padding: "16px 18px",
            display: "flex",
            flexDirection: "column",
            gap: "12px",
          }}
        >
          {errorMsg && (
            <div
              role="alert"
              style={{
                padding: "9px 12px",
                backgroundColor: "color-mix(in srgb, var(--status-error) 14%, transparent)",
                border: "1px solid color-mix(in srgb, var(--status-error) 45%, transparent)",
                borderRadius: "6px",
                color: "var(--status-error)",
                fontSize: "12px",
              }}
            >
              {errorMsg}
            </div>
          )}

          {loading ? (
            <div style={{ fontSize: "13px", color: "var(--rs-fg-muted)", padding: "12px 0" }}>
              Loading workflows and templates...
            </div>
          ) : activeTab === "templates" ? (
            <>
              {filteredTemplates.length === 0 ? (
                <div
                  style={{
                    padding: "20px 16px",
                    backgroundColor: "var(--rs-bg)",
                    border: "1px dashed var(--rs-border-strong)",
                    borderRadius: "8px",
                    textAlign: "center",
                    fontSize: "13px",
                    color: "var(--rs-fg-muted)",
                  }}
                >
                  No templates match "{searchQuery}".
                </div>
              ) : (
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(auto-fill, minmax(300px, 1fr))",
                    gap: "10px",
                  }}
                >
                  {filteredTemplates.map((tpl) => {
                    const isIng = tpl.category === "ingestion";
                    return (
                      <div
                        key={tpl.id}
                        className="rs-workflow-card"
                        style={{
                          padding: "14px",
                          display: "flex",
                          flexDirection: "column",
                          justifyContent: "space-between",
                          gap: "12px",
                        }}
                      >
                        <div style={{ display: "flex", flexDirection: "column", gap: "6px", minWidth: 0 }}>
                          <div
                            style={{
                              display: "flex",
                              justifyContent: "space-between",
                              alignItems: "center",
                              gap: "8px",
                            }}
                          >
                            <div
                              title={tpl.name}
                              style={{
                                fontWeight: 600,
                                fontSize: "14px",
                                color: "var(--rs-fg)",
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                                minWidth: 0,
                              }}
                            >
                              {tpl.name}
                            </div>
                            <Badge tone={isIng ? "purple" : "info"}>
                              {tpl.category}
                            </Badge>
                          </div>
                          <p className="rs-template-desc" title={tpl.description}>
                            {tpl.description}
                          </p>
                        </div>

                        <Button
                          variant="primary"
                          size="sm"
                          disabled={busyId !== null}
                          onClick={() => handlePickTemplate(tpl.id)}
                          style={{ alignSelf: "flex-start" }}
                        >
                          {busyId === tpl.id ? "Loading..." : "Load Template"}
                        </Button>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Blank Canvas Options */}
              <div
                style={{
                  marginTop: "4px",
                  padding: "12px 14px",
                  backgroundColor: "var(--rs-bg)",
                  border: "1px dashed var(--rs-border-strong)",
                  borderRadius: "8px",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  flexWrap: "wrap",
                  gap: "10px",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                  <FilePlus2 size={16} color="var(--rs-fg-muted)" aria-hidden="true" />
                  <div>
                    <div style={{ fontSize: "13px", fontWeight: 600 }}>Start Blank Canvas</div>
                    <div style={{ fontSize: "11px", color: "var(--rs-fg-muted)" }}>
                      Clear the active graph and wire components from scratch
                    </div>
                  </div>
                </div>
                <div style={{ display: "flex", gap: "8px" }}>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      onStartBlank("query");
                      onClose();
                    }}
                  >
                    Blank Query
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      onStartBlank("ingestion");
                      onClose();
                    }}
                  >
                    Blank Ingestion
                  </Button>
                </div>
              </div>
            </>
          ) : (
            <SavedWorkflowsList
              variant="modal"
              workflows={workflows}
              currentWorkflowId={currentWorkflowId}
              searchQuery={searchQuery}
              busyId={busyId}
              busyOpenMode={busyOpenMode}
              editingId={editingId}
              editingName={editingName}
              confirmDeleteId={confirmDeleteId}
              onOpenWorkflow={(id, openChat) => void handleOpenWorkflow(id, openChat)}
              onBeginRename={handleBeginRename}
              onEditingNameChange={setEditingName}
              onCancelRename={handleCancelRename}
              onSaveRename={(id) => void handleSaveRename(id)}
              onRequestDelete={(id) => {
                setEditingId(null);
                setConfirmDeleteId(id);
              }}
              onCancelDelete={() => setConfirmDeleteId(null)}
              onConfirmDelete={(id) => void handleConfirmDelete(id)}
            />
          )}
        </div>
      </div>
    </div>
  );
};
