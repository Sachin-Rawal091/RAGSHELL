import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Database,
  GitCompare,
  Loader2,
  PackagePlus,
  Plus,
  RefreshCw,
  Search,
  Settings,
  WifiOff,
  Workflow,
  X,
  Zap,
} from "lucide-react";
import type {
  SavedWorkflowRecord,
  WorkflowSummary,
  WorkflowTemplateDetail,
  WorkflowTemplateSummary,
} from "../types";
import {
  deleteWorkflow,
  fetchTemplate,
  fetchTemplates,
  getWorkflow,
  listWorkflows,
  renameWorkflow,
} from "../api";
import { filterWorkflowSummaries } from "../utils/workflowUtils";
import { deriveHomePanelState, getTemplateCardMeta } from "../utils/homeUtils";
import { SavedWorkflowsList } from "./WorkflowsModal";

export interface HomeScreenApi {
  fetchTemplates: () => Promise<WorkflowTemplateSummary[]>;
  fetchTemplate: (templateId: string) => Promise<WorkflowTemplateDetail>;
  listWorkflows: () => Promise<WorkflowSummary[]>;
  getWorkflow: (workflowId: string) => Promise<SavedWorkflowRecord>;
  renameWorkflow: (workflowId: string, name: string) => Promise<WorkflowSummary>;
  deleteWorkflow: (workflowId: string) => Promise<unknown>;
}

const DEFAULT_HOME_API: HomeScreenApi = {
  fetchTemplates,
  fetchTemplate,
  listWorkflows,
  getWorkflow,
  renameWorkflow,
  deleteWorkflow,
};

export interface HomeScreenProps {
  currentWorkflowId: string;
  onLoadTemplate: (template: WorkflowTemplateDetail) => void;
  onLoadWorkflow: (workflow: SavedWorkflowRecord, options?: { openChat?: boolean }) => void;
  onStartBlank: (mode: "query" | "ingestion") => void;
  onOpenSettings: () => void;
  onOpenWrapRepo: () => void;
  onOpenCompare?: () => void;
  readyProviderCount?: number;
  engineStatus?: "connecting" | "ready" | "error";
  onRenamedWorkflow?: (renamed: WorkflowSummary) => void;
  onDeletedWorkflow?: (deletedId: string) => void;
  api?: HomeScreenApi;
  initialLoading?: boolean;
}

export const HomeScreen: React.FC<HomeScreenProps> = ({
  currentWorkflowId,
  onLoadTemplate,
  onLoadWorkflow,
  onStartBlank,
  onOpenSettings,
  onOpenWrapRepo,
  onOpenCompare,
  readyProviderCount,
  engineStatus = "ready",
  onRenamedWorkflow,
  onDeletedWorkflow,
  api = DEFAULT_HOME_API,
  initialLoading = true,
}) => {
  const searchInputRef = useRef<HTMLInputElement>(null);

  const [templates, setTemplates] = useState<WorkflowTemplateSummary[]>([]);
  const [workflows, setWorkflows] = useState<WorkflowSummary[]>([]);
  const [loading, setLoading] = useState(initialLoading);
  const [templatesError, setTemplatesError] = useState<string | null>(null);
  const [workflowsError, setWorkflowsError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [busyOpenMode, setBusyOpenMode] = useState<"open" | "chat" | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    setTemplatesError(null);
    setWorkflowsError(null);
    setActionError(null);

    const [tplResult, wfResult] = await Promise.allSettled([
      api.fetchTemplates(),
      api.listWorkflows(),
    ]);

    if (tplResult.status === "fulfilled") {
      setTemplates(tplResult.value);
    } else {
      const msg =
        tplResult.reason instanceof Error
          ? tplResult.reason.message
          : String(tplResult.reason);
      setTemplates([]);
      setTemplatesError(msg);
    }

    if (wfResult.status === "fulfilled") {
      setWorkflows(wfResult.value);
    } else {
      const msg =
        wfResult.reason instanceof Error
          ? wfResult.reason.message
          : String(wfResult.reason);
      setWorkflows([]);
      setWorkflowsError(msg);
    }

    setLoading(false);
  }, [api]);

  useEffect(() => {
    if (engineStatus === "connecting") {
      setLoading(true);
      return;
    }
    if (engineStatus === "error") {
      setLoading(false);
      return;
    }
    void loadData();
  }, [engineStatus, loadData]);

  // Keyboard shortcuts: Ctrl/Cmd+K focus search, Ctrl/Cmd+N blank query, Ctrl/Cmd+, settings
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      const key = e.key.toLowerCase();
      if (key === "k") {
        e.preventDefault();
        searchInputRef.current?.focus();
      } else if (key === "n") {
        e.preventDefault();
        onStartBlank("query");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onStartBlank]);

  const filteredWorkflows = useMemo(
    () => filterWorkflowSummaries(workflows, searchQuery),
    [workflows, searchQuery]
  );

  const panelState = useMemo(
    () =>
      deriveHomePanelState({
        loading,
        templatesCount: templates.length,
        workflowsCount: workflows.length,
        filteredWorkflowsCount: filteredWorkflows.length,
        searchQuery,
        templatesError,
        workflowsError,
      }),
    [
      loading,
      templates.length,
      workflows.length,
      filteredWorkflows.length,
      searchQuery,
      templatesError,
      workflowsError,
    ]
  );

  const effectiveEngineStatus = panelState.engineOffline ? "error" : loading ? "connecting" : engineStatus;

  const handlePickTemplate = useCallback(
    async (templateId: string) => {
      setBusyId(templateId);
      setActionError(null);
      try {
        const detail = await api.fetchTemplate(templateId);
        onLoadTemplate(detail);
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyId(null);
      }
    },
    [api, onLoadTemplate]
  );

  const handleOpenWorkflow = useCallback(
    async (workflowId: string, openChat = false) => {
      setBusyId(workflowId);
      setBusyOpenMode(openChat ? "chat" : "open");
      setActionError(null);
      try {
        const record = await api.getWorkflow(workflowId);
        onLoadWorkflow(record, { openChat });
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyId(null);
        setBusyOpenMode(null);
      }
    },
    [api, onLoadWorkflow]
  );

  const handleBeginRename = useCallback((wf: WorkflowSummary) => {
    setConfirmDeleteId(null);
    setActionError(null);
    setEditingId(wf.id);
    setEditingName(wf.name);
  }, []);

  const handleCancelRename = useCallback(() => {
    setEditingId(null);
    setEditingName("");
  }, []);

  const handleSaveRename = useCallback(
    async (workflowId: string) => {
      const trimmed = editingName.trim().replace(/\s+/g, " ");
      if (!trimmed) {
        setActionError("Workflow name cannot be empty.");
        return;
      }
      setBusyId(workflowId);
      setActionError(null);
      try {
        const updated = await api.renameWorkflow(workflowId, trimmed);
        setWorkflows((prev) =>
          prev.map((w) =>
            w.id === workflowId
              ? { ...w, name: updated.name, updated_at: updated.updated_at }
              : w
          )
        );
        setEditingId(null);
        setEditingName("");
        onRenamedWorkflow?.(updated);
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyId(null);
      }
    },
    [api, editingName, onRenamedWorkflow]
  );

  const handleConfirmDelete = useCallback(
    async (workflowId: string) => {
      setBusyId(workflowId);
      setActionError(null);
      try {
        await api.deleteWorkflow(workflowId);
        setWorkflows((prev) => prev.filter((w) => w.id !== workflowId));
        setConfirmDeleteId(null);
        if (editingId === workflowId) {
          setEditingId(null);
          setEditingName("");
        }
        onDeletedWorkflow?.(workflowId);
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyId(null);
      }
    },
    [api, editingId, onDeletedWorkflow]
  );

  return (
    <div className="rs-home-shell">
      {/* Left Sidebar Panel */}
      <aside className="rs-home-sidebar" aria-label="Workflows navigation">
        <div className="rs-home-sidebar-top">
          <div className="rs-home-brand-row">
            <div className="rs-home-brand">
              <span className="rs-home-brand-mark" aria-hidden="true">
                <Workflow size={15} />
              </span>
              <span className="rs-home-brand-name">Ragshell</span>
            </div>

            <span
              className={`rs-theme-badge ${
                effectiveEngineStatus === "error"
                  ? "rs-theme-badge-error"
                  : effectiveEngineStatus === "connecting"
                  ? "rs-theme-badge-warning"
                  : "rs-theme-badge-success"
              }`}
            >
              {effectiveEngineStatus === "error" ? (
                <>
                  <AlertTriangle size={11} aria-hidden="true" />
                  Offline
                </>
              ) : effectiveEngineStatus === "connecting" ? (
                <>
                  <Loader2 size={11} className="ragshell-spin" aria-hidden="true" />
                  Connecting
                </>
              ) : (
                <>
                  <CheckCircle2 size={11} aria-hidden="true" />
                  Engine Ready
                </>
              )}
            </span>
          </div>

          <button
            type="button"
            className="rs-theme-btn rs-theme-btn-primary rs-home-new-btn"
            onClick={() => onStartBlank("query")}
          >
            <Plus size={15} aria-hidden="true" />
            <span>Workflow</span>
          </button>

          <div className="rs-home-search-wrap">
            <Search size={14} className="rs-home-search-icon" aria-hidden="true" />
            <input
              ref={searchInputRef}
              type="text"
              aria-label="Search saved workflows"
              placeholder="Search workflows..."
              className="rs-theme-input rs-home-search-input"
              value={searchQuery}
              disabled={loading && workflows.length === 0}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            {searchQuery && (
              <button
                type="button"
                className="rs-home-search-clear"
                aria-label="Clear search"
                onClick={() => setSearchQuery("")}
              >
                <X size={13} aria-hidden="true" />
              </button>
            )}
          </div>

          <div className="rs-home-section-head">
            <span className="rs-home-section-label">Saved workflows</span>
            <span className="rs-home-count-pill">{workflows.length}</span>
          </div>

          <div className="rs-home-sidebar-scroll">
            <SavedWorkflowsList
              variant="sidebar"
              workflows={workflows}
              currentWorkflowId={currentWorkflowId}
              searchQuery={searchQuery}
              loading={panelState.workflowsState === "loading"}
              errorMsg={workflowsError}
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
              onClearSearch={() => setSearchQuery("")}
              onRetry={() => void loadData()}
            />
          </div>
        </div>

        <div className="rs-home-sidebar-footer">
          <button
            type="button"
            className="rs-theme-btn rs-theme-btn-outline rs-home-footer-btn"
            onClick={onOpenSettings}
          >
            <span className="rs-home-footer-btn-left">
              <Settings size={14} aria-hidden="true" />
              <span>Settings</span>
            </span>
            {typeof readyProviderCount === "number" && (
              <span className="rs-theme-badge rs-theme-badge-success">
                {readyProviderCount} ready
              </span>
            )}
          </button>

          <button
            type="button"
            className="rs-theme-btn rs-theme-btn-outline rs-home-footer-btn"
            onClick={onOpenWrapRepo}
          >
            <span className="rs-home-footer-btn-left">
              <PackagePlus size={14} aria-hidden="true" />
              <span>Wrap Repo</span>
            </span>
          </button>
        </div>
      </aside>

      {/* Main Template Workspace */}
      <main className="rs-home-main">
        <div className="rs-home-main-inner">
          <header className="rs-home-header">
            <div className="rs-home-header-copy">
              <h1 className="rs-home-title">Start from a template</h1>
              <p className="rs-home-subtitle">
                Pick a blank canvas or launch a prebuilt local RAG architecture
              </p>
            </div>
            {onOpenCompare && (
              <button
                type="button"
                className="rs-theme-btn rs-theme-btn-outline"
                onClick={onOpenCompare}
              >
                <GitCompare size={14} aria-hidden="true" />
                <span>Compare Workflows</span>
              </button>
            )}
          </header>

          {(panelState.bannerError || actionError) && (
            <div className="rs-home-error-banner" role="alert">
              <div className="rs-home-error-banner-copy">
                <AlertTriangle size={15} aria-hidden="true" />
                <span>{actionError || panelState.bannerError}</span>
              </div>
              <button
                type="button"
                className="rs-theme-btn rs-theme-btn-primary rs-theme-btn-sm"
                onClick={() => void loadData()}
              >
                <RefreshCw size={12} aria-hidden="true" />
                <span>Retry</span>
              </button>
            </div>
          )}

          <section className="rs-home-grid" aria-label="Workflow templates">
            {/* Blank Canvas Card — always first and usable offline */}
            <article className="rs-tpl-card rs-tpl-card-blank">
              <button
                type="button"
                className="rs-tpl-blank-plus"
                aria-label="Start blank query workflow"
                onClick={() => onStartBlank("query")}
              >
                <Plus size={22} aria-hidden="true" />
              </button>
              <div className="rs-tpl-blank-title">Blank Canvas</div>
              <div className="rs-tpl-blank-subtitle">
                Start from scratch (Query or Ingestion)
              </div>
              <div className="rs-tpl-blank-pills">
                <button
                  type="button"
                  className="rs-theme-btn rs-theme-btn-outline rs-theme-btn-sm"
                  onClick={() => onStartBlank("query")}
                >
                  Query
                </button>
                <button
                  type="button"
                  className="rs-theme-btn rs-theme-btn-outline rs-theme-btn-sm"
                  onClick={() => onStartBlank("ingestion")}
                >
                  Ingestion
                </button>
              </div>
            </article>

            {panelState.templatesState === "loading" &&
              [0, 1, 2, 3, 4].map((i) => (
                <article
                  key={`tpl-skeleton-${i}`}
                  className="rs-tpl-card rs-tpl-card-skeleton"
                  aria-hidden="true"
                >
                  <div className="rs-home-shimmer rs-tpl-sk-badge" />
                  <div className="rs-home-shimmer rs-tpl-sk-title" />
                  <div className="rs-home-shimmer rs-tpl-sk-line" />
                  <div className="rs-home-shimmer rs-tpl-sk-line short" />
                  <div className="rs-home-shimmer rs-tpl-sk-cta" />
                </article>
              ))}

            {panelState.templatesState === "error" && (
              <article className="rs-tpl-card rs-tpl-card-error" role="alert">
                <WifiOff size={22} aria-hidden="true" />
                <div className="rs-tpl-error-title">Templates unavailable</div>
                <code className="rs-tpl-error-code">{templatesError}</code>
                <button
                  type="button"
                  className="rs-theme-btn rs-theme-btn-outline rs-theme-btn-sm"
                  onClick={() => void loadData()}
                >
                  <RefreshCw size={12} aria-hidden="true" />
                  <span>Retry connection</span>
                </button>
              </article>
            )}

            {panelState.templatesState === "empty" && (
              <article className="rs-tpl-card rs-tpl-card-empty">
                <Workflow size={22} aria-hidden="true" />
                <div className="rs-tpl-empty-title">No templates available</div>
                <p className="rs-tpl-empty-desc">
                  Start from Blank Canvas above or reload templates from the engine.
                </p>
                <button
                  type="button"
                  className="rs-theme-btn rs-theme-btn-outline rs-theme-btn-sm"
                  onClick={() => void loadData()}
                >
                  <RefreshCw size={12} aria-hidden="true" />
                  <span>Reload templates</span>
                </button>
              </article>
            )}

            {panelState.templatesState === "ready" &&
              templates.map((tpl) => {
                const meta = getTemplateCardMeta(tpl);
                const isBusy = busyId === tpl.id;
                return (
                  <article
                    key={tpl.id}
                    className="rs-tpl-card rs-tpl-card-gradient"
                    style={{ backgroundImage: meta.gradient }}
                  >
                    <div className="rs-tpl-card-top">
                      <span
                        className={`rs-theme-badge ${
                          meta.isIngestion ? "rs-theme-badge-info" : "rs-theme-badge-neutral"
                        }`}
                      >
                        {meta.isIngestion ? (
                          <Database size={11} aria-hidden="true" />
                        ) : (
                          <Zap size={11} aria-hidden="true" />
                        )}
                        {meta.isIngestion ? "Ingestion" : "Query"}
                      </span>
                      <h2 className="rs-tpl-card-title" title={tpl.name}>
                        {meta.shortTitle}
                      </h2>
                      <p className="rs-tpl-card-desc" title={tpl.description}>
                        {tpl.description}
                      </p>
                    </div>

                    <div className="rs-tpl-card-bottom">
                      {meta.pipelineSteps.length > 0 ? (
                        <div className="rs-tpl-pipeline" aria-label="Pipeline flow">
                          {meta.pipelineSteps.map((step, idx) => (
                            <React.Fragment key={step}>
                              <span className="rs-tpl-step-chip">{step}</span>
                              {idx < meta.pipelineSteps.length - 1 && (
                                <ArrowRight size={11} aria-hidden="true" />
                              )}
                            </React.Fragment>
                          ))}
                        </div>
                      ) : (
                        <code className="rs-tpl-node-tag">{meta.tagLabel}</code>
                      )}

                      <button
                        type="button"
                        className="rs-tpl-use-btn"
                        disabled={busyId !== null}
                        onClick={() => void handlePickTemplate(tpl.id)}
                      >
                        {isBusy ? (
                          <>
                            <Loader2 size={13} className="ragshell-spin" aria-hidden="true" />
                            <span>Loading...</span>
                          </>
                        ) : (
                          <>
                            <span>Use template</span>
                            <ArrowRight size={13} aria-hidden="true" />
                          </>
                        )}
                      </button>
                    </div>
                  </article>
                );
              })}
          </section>
        </div>

        <footer className="rs-home-footer">
          <span className="rs-home-footer-note">
            <span className="rs-home-footer-dot" aria-hidden="true" />
            Local-first &mdash; all pipelines and indices stay on your machine
          </span>
          <div className="rs-home-shortcuts" aria-label="Keyboard shortcuts">
            <span>Ctrl/⌘+K Search</span>
            <span>Ctrl/⌘+N New workflow</span>
            <span>Ctrl/⌘+, Settings</span>
          </div>
        </footer>
      </main>
    </div>
  );
};
