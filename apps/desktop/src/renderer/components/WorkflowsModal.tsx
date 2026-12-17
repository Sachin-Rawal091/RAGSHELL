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
import { Badge, Button, Input } from "./ui/primitives";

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
  const filteredWorkflows = useMemo(
    () => filterWorkflowSummaries(workflows, searchQuery),
    [workflows, searchQuery]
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
          backgroundColor: "#1e293b",
          border: "1px solid #334155",
          borderRadius: "12px",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          color: "#f8fafc",
          boxShadow: "0 20px 50px rgba(0, 0, 0, 0.55)",
        }}
      >
        {/* Header */}
        <div
          style={{
            padding: "14px 18px",
            backgroundColor: "#0f172a",
            borderBottom: "1px solid #334155",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
            <LayoutTemplate size={18} color="#38bdf8" aria-hidden="true" />
            <div>
              <h2
                id="workflows-modal-title"
                style={{ margin: 0, fontWeight: 700, fontSize: "15px" }}
              >
                Templates & Saved Workflows
              </h2>
              <div style={{ fontSize: "11px", color: "#94a3b8" }}>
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
              color: "#94a3b8",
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
                backgroundColor: "rgba(239, 68, 68, 0.14)",
                border: "1px solid rgba(239, 68, 68, 0.45)",
                borderRadius: "6px",
                color: "#fca5a5",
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
          ) : workflows.length === 0 ? (
            <div
              style={{
                padding: "24px 16px",
                backgroundColor: "var(--rs-bg)",
                border: "1px dashed var(--rs-border-strong)",
                borderRadius: "8px",
                textAlign: "center",
                fontSize: "13px",
                color: "#cbd5e1",
              }}
            >
              No saved workflows yet. Click <strong>Save</strong> in the top bar to save your
              current graph.
            </div>
          ) : filteredWorkflows.length === 0 ? (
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
              No saved workflows match "{searchQuery}".
            </div>
          ) : (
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
                            onChange={(e) => setEditingName(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                void handleSaveRename(wf.id);
                              } else if (e.key === "Escape") {
                                e.preventDefault();
                                handleCancelRename();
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
                            onClick={() => void handleSaveRename(wf.id)}
                          >
                            <Check size={14} aria-hidden="true" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            aria-label="Cancel rename"
                            title="Cancel (Esc)"
                            disabled={busyId === wf.id}
                            onClick={handleCancelRename}
                          >
                            <X size={14} aria-hidden="true" />
                          </Button>
                        </div>
                      ) : (
                        <>
                          <div style={{ display: "flex", alignItems: "center", gap: "8px", minWidth: 0 }}>
                            <span
                              title={`${wf.name} (double-click to rename)`}
                              onDoubleClick={() => handleBeginRename(wf)}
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
                              onClick={() => void handleConfirmDelete(wf.id)}
                            >
                              Confirm Delete
                            </Button>
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={() => setConfirmDeleteId(null)}
                            >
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
                                onClick={() => void handleOpenWorkflow(wf.id, true)}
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
                              onClick={() => void handleOpenWorkflow(wf.id, false)}
                            >
                              {busyId === wf.id && busyOpenMode === "open" ? "Opening..." : "Open"}
                            </Button>
                            <Button
                              variant="secondary"
                              size="icon"
                              aria-label={`Rename workflow ${wf.name}`}
                              title={`Rename ${wf.name}`}
                              disabled={busyId !== null}
                              onClick={() => handleBeginRename(wf)}
                            >
                              <Pencil size={13} aria-hidden="true" />
                            </Button>
                            <Button
                              variant="secondary"
                              size="icon"
                              aria-label={`Delete workflow ${wf.name}`}
                              title={`Delete ${wf.name}`}
                              disabled={busyId !== null}
                              onClick={() => {
                                setEditingId(null);
                                setConfirmDeleteId(wf.id);
                              }}
                              style={{ color: "#f87171" }}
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
          )}
        </div>
      </div>
    </div>
  );
};
