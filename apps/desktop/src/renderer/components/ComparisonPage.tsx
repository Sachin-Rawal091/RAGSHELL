import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  GitBranch,
  History,
  Home,
  Play,
  SlidersHorizontal,
  Sparkles,
  Trash2,
} from "lucide-react";
import {
  authorizeExternalJudgeTransfer,
  cancelComparison,
  deleteComparison,
  fetchTemplates,
  getComparison,
  listComparisons,
  listWorkflows,
  previewComparison,
  startComparison,
} from "../api";
import type {
  ComparisonDetail,
  ComparisonListItem,
  ComparisonPreviewResponse,
  ComparisonProtocol,
  ComparisonTestCaseInput,
  JudgeConfigSpec,
  ProviderCatalogEntry,
  ProviderModelsResponse,
  ProviderProfileRecord,
  WorkflowSummary,
  WorkflowTemplateSummary,
} from "../types";
import { Button, Badge } from "./ui/primitives";
import { WorkflowSelector } from "./comparison/WorkflowSelector";
import { TestCaseEditor } from "./comparison/TestCaseEditor";
import { ComparisonDashboard } from "./comparison/ComparisonDashboard";
import { ComparisonRunProgress } from "./comparison/ComparisonRunProgress";
import { WorkflowDiff } from "./comparison/WorkflowDiff";
import { getDisallowedComparisonRefReason } from "../utils/comparisonWorkflowUtils";

interface ComparisonPageProps {
  initialWorkflowARef: string;
  initialWorkflowBRef: string;
  initialComparisonId: string;
  providerProfiles: ProviderProfileRecord[];
  providerCatalog?: ProviderCatalogEntry[];
  discoveredModelsByProfile?: Record<string, ProviderModelsResponse>;
  loadingModelsProfileId?: string | null;
  onLoadProfileModels?: (profileId: string, force?: boolean) => Promise<void> | void;
  onUrlParamsChange: (params: { a: string; b: string; cid: string }) => void;
  onBackToHome: () => void;
}

const DEFAULT_PROTOCOL: ComparisonProtocol = {
  cache_mode: "cold",
  execution_order: "alternating",
  repetitions: 1,
  warmup_trials: 0,
  concurrency: "sequential",
  snapshot_policy: "warn_and_qualify",
};

export const ComparisonPage: React.FC<ComparisonPageProps> = ({
  initialWorkflowARef,
  initialWorkflowBRef,
  initialComparisonId,
  providerProfiles,
  providerCatalog = [],
  discoveredModelsByProfile = {},
  loadingModelsProfileId = null,
  onLoadProfileModels,
  onUrlParamsChange,
  onBackToHome,
}) => {
  const [savedWorkflows, setSavedWorkflows] = useState<WorkflowSummary[]>([]);
  const [templates, setTemplates] = useState<WorkflowTemplateSummary[]>([]);

  const [workflowARef, setWorkflowARef] = useState<string>(initialWorkflowARef);
  const [workflowBRef, setWorkflowBRef] = useState<string>(initialWorkflowBRef);
  const [protocol, setProtocol] = useState<ComparisonProtocol>(DEFAULT_PROTOCOL);
  const [judgeConfig, setJudgeConfig] = useState<JudgeConfigSpec>({
    enabled: false,
    provider_profile: "auto",
    model: "",
    temperature: 0.0,
    grant_id: null,
  });
  const [cases, setCases] = useState<ComparisonTestCaseInput[]>([
    { query: "", expected_answer: null },
  ]);

  const [preview, setPreview] = useState<ComparisonPreviewResponse | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const [comparison, setComparison] = useState<ComparisonDetail | null>(null);
  const [activeComparisonId, setActiveComparisonId] = useState<string>(initialComparisonId);
  const [selectedCaseIndex, setSelectedCaseIndex] = useState<number>(0);

  const [actionError, setActionError] = useState<string | null>(null);
  const [isLaunching, setIsLaunching] = useState(false);
  const [isCancelling, setIsCancelling] = useState(false);
  const [authorizingJudge, setAuthorizingJudge] = useState(false);

  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyItems, setHistoryItems] = useState<ComparisonListItem[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [setupExpanded, setSetupExpanded] = useState(true);
  const [previewDiffOpen, setPreviewDiffOpen] = useState(false);
  const hasAutoCollapsedRef = useRef(false);
  const skipFetchIdRef = useRef("");

  useEffect(() => {
    if (
      comparison &&
      !hasAutoCollapsedRef.current &&
      comparison.status !== "queued" &&
      comparison.status !== "running" &&
      comparison.status !== "cancelling"
    ) {
      setSetupExpanded(false);
      hasAutoCollapsedRef.current = true;
    }
  }, [comparison]);

  const pollTimerRef = useRef<number | null>(null);

  // Sync incoming route prop updates (e.g. browser back/forward navigation)
  useEffect(() => {
    setWorkflowARef((prev) => (prev === initialWorkflowARef ? prev : initialWorkflowARef));
  }, [initialWorkflowARef]);

  useEffect(() => {
    setWorkflowBRef((prev) => (prev === initialWorkflowBRef ? prev : initialWorkflowBRef));
  }, [initialWorkflowBRef]);

  useEffect(() => {
    setActiveComparisonId((prev) => (prev === initialComparisonId ? prev : initialComparisonId));
  }, [initialComparisonId]);

  // Sync URL cleanly whenever selection or active comparison changes
  useEffect(() => {
    onUrlParamsChange({ a: workflowARef, b: workflowBRef, cid: activeComparisonId });
  }, [workflowARef, workflowBRef, activeComparisonId, onUrlParamsChange]);

  // Load saved workflows & templates
  useEffect(() => {
    let active = true;
    Promise.all([listWorkflows(), fetchTemplates()])
      .then(([wfs, tpls]) => {
        if (!active) return;
        setSavedWorkflows(wfs);
        setTemplates(tpls);
        if (!initialComparisonId) {
          const msgs: string[] = [];
          const badA = getDisallowedComparisonRefReason(initialWorkflowARef, wfs, tpls);
          if (badA) {
            setWorkflowARef("");
            msgs.push(badA);
          }
          const badB = getDisallowedComparisonRefReason(initialWorkflowBRef, wfs, tpls);
          if (badB) {
            setWorkflowBRef("");
            msgs.push(badB);
          }
          if (msgs.length > 0) {
            setPreviewError(msgs.join(" "));
          }
        }
      })
      .catch(() => {
        // Keep partial empty state until engine responds
      });
    return () => {
      active = false;
    };
  }, []);

  // Load persisted comparison by ?cid=... if provided
  useEffect(() => {
    if (!activeComparisonId) {
      setComparison(null);
      return;
    }
    if (skipFetchIdRef.current === activeComparisonId) {
      skipFetchIdRef.current = "";
      return;
    }
    let cancelled = false;
    getComparison(activeComparisonId)
      .then((detail) => {
        if (cancelled) return;
        setComparison(detail);
        setWorkflowARef(detail.workflow_a_ref);
        setWorkflowBRef(detail.workflow_b_ref);
        setProtocol(detail.protocol);
        if (detail.judge_config) {
          setJudgeConfig(detail.judge_config);
        } else {
          setJudgeConfig((prev) => ({ ...prev, enabled: false }));
        }
        setCases(
          detail.cases.map((c) => ({
            query: c.query,
            expected_answer: c.expected_answer ?? null,
            ...(c.relevance_judgments && c.relevance_judgments.length > 0
              ? { relevant_items: c.relevance_judgments }
              : {}),
          }))
        );
        setSelectedCaseIndex(0);
        setActionError(null);
      })
      .catch((err) => {
        if (cancelled) return;
        setActionError(err instanceof Error ? err.message : "Failed to load comparison.");
      });
    return () => {
      cancelled = true;
    };
  }, [activeComparisonId]);

  // Poll while comparison status is active (queued | running | cancelling)
  useEffect(() => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    const isActiveStatus =
      comparison &&
      (comparison.status === "queued" ||
        comparison.status === "running" ||
        comparison.status === "cancelling");
    if (!isActiveStatus) {
      setIsCancelling(false);
      return;
    }

    const cmpId = comparison.id;
    let cancelled = false;
    const scheduleNext = () => {
      if (cancelled) return;
      pollTimerRef.current = window.setTimeout(() => {
        if (cancelled) return;
        getComparison(cmpId)
          .then((nextDetail) => {
            if (cancelled) return;
            setComparison(nextDetail);
            const stillActive =
              nextDetail.status === "queued" ||
              nextDetail.status === "running" ||
              nextDetail.status === "cancelling";
            if (stillActive) scheduleNext();
          })
          .catch(() => {
            // Transient poll failure; retry next tick
            scheduleNext();
          });
      }, 600);
    };
    scheduleNext();

    return () => {
      cancelled = true;
      if (pollTimerRef.current !== null) {
        window.clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [comparison?.id, comparison?.status]);

  // Fetch upfront alignment + snapshot preview when both sides are chosen
  useEffect(() => {
    if (!workflowARef || !workflowBRef) {
      setPreview(null);
      setPreviewError(null);
      return;
    }
    let cancelled = false;
    setPreviewLoading(true);
    setPreviewError(null);
    previewComparison({
      workflow_a_ref: workflowARef,
      workflow_b_ref: workflowBRef,
      judge_config: judgeConfig.enabled && judgeConfig.model.trim() ? judgeConfig : null,
    })
      .then((res) => {
        if (cancelled) return;
        setPreview(res);
      })
      .catch((err) => {
        if (cancelled) return;
        setPreview(null);
        setPreviewError(err instanceof Error ? err.message : "Failed to preview comparison.");
      })
      .finally(() => {
        if (!cancelled) setPreviewLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [workflowARef, workflowBRef, judgeConfig.enabled, judgeConfig.provider_profile, judgeConfig.model, judgeConfig.api_base]);

  const isRunning =
    isLaunching ||
    comparison?.status === "queued" ||
    comparison?.status === "running" ||
    comparison?.status === "cancelling";

  const handleWorkflowAChange = (nextA: string) => {
    setWorkflowARef(nextA);
    setActiveComparisonId("");
    setComparison(null);
    setActionError(null);
    setJudgeConfig((prev) => ({ ...prev, grant_id: null }));
  };

  const handleWorkflowBChange = (nextB: string) => {
    setWorkflowBRef(nextB);
    setActiveComparisonId("");
    setComparison(null);
    setActionError(null);
    setJudgeConfig((prev) => ({ ...prev, grant_id: null }));
  };

  const handleSwapSides = () => {
    const a = workflowARef;
    const b = workflowBRef;
    setWorkflowARef(b);
    setWorkflowBRef(a);
    setActiveComparisonId("");
    setComparison(null);
    setJudgeConfig((prev) => ({ ...prev, grant_id: null }));
  };

  const handleAuthorizeJudge = async () => {
    setAuthorizingJudge(true);
    setActionError(null);
    try {
      const consent = await authorizeExternalJudgeTransfer({
        provider_profile: judgeConfig.provider_profile,
        model: judgeConfig.model,
        api_base: judgeConfig.api_base,
        workflow_a_ref: workflowARef || null,
        workflow_b_ref: workflowBRef || null,
      });
      if (consent.approved && consent.grant_id) {
        setJudgeConfig((prev) => ({ ...prev, grant_id: consent.grant_id }));
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Judge authorization failed.");
    } finally {
      setAuthorizingJudge(false);
    }
  };

  const handleRunComparison = async () => {
    const validCases = cases
      .filter((c) => c.query.trim().length > 0)
      .map((c) => {
        const cleanEvidence = (c.relevant_items ?? [])
          .map((item) => ({
            asset_id: item.asset_id?.trim() || null,
            chunk_id: item.chunk_id?.trim() || null,
            page: item.page && item.page >= 1 ? Math.floor(item.page) : null,
            source_spans:
              item.source_spans && item.source_spans.length > 0 ? item.source_spans : null,
            start_ms: item.start_ms ?? null,
            end_ms: item.end_ms ?? null,
            grade: typeof item.grade === "number" ? item.grade : 3,
            coord_semantics: "0based_end_exclusive" as const,
          }))
          .filter((item) => Boolean(item.asset_id || item.chunk_id));
        return {
          query: c.query.trim(),
          expected_answer: c.expected_answer?.trim() || null,
          ...(cleanEvidence.length > 0 ? { relevant_items: cleanEvidence } : {}),
        };
      });
    if (validCases.length === 0 || !workflowARef || !workflowBRef) return;

    setIsLaunching(true);
    setActionError(null);
    setPreviewDiffOpen(false);
    setSetupExpanded(false);
    try {
      // Prompt external Judge transfer grant upfront if required by endpoint inspection
      let effJudge = judgeConfig.enabled ? { ...judgeConfig } : null;
      if (effJudge && preview?.judge_requirement?.requires_external_consent && !effJudge.grant_id) {
        const consent = await authorizeExternalJudgeTransfer({
          provider_profile: effJudge.provider_profile,
          model: effJudge.model,
          api_base: effJudge.api_base,
          workflow_a_ref: workflowARef || null,
          workflow_b_ref: workflowBRef || null,
        });
        if (!consent.approved || !consent.grant_id) {
          setSetupExpanded(true);
          setIsLaunching(false);
          return;
        }
        effJudge.grant_id = consent.grant_id;
        setJudgeConfig(effJudge);
      }

      const clientRequestId =
        typeof crypto !== "undefined" && crypto.randomUUID
          ? `cmp_req_${crypto.randomUUID()}`
          : `cmp_req_${Date.now()}`;

      const detail = await startComparison({
        workflow_a_ref: workflowARef,
        workflow_b_ref: workflowBRef,
        cases: validCases,
        protocol,
        judge_config: effJudge,
        expected_graph_a_hash: preview?.graph_a_hash ?? null,
        expected_graph_b_hash: preview?.graph_b_hash ?? null,
        client_request_id: clientRequestId,
        wait: false,
      });
      skipFetchIdRef.current = detail.id;
      setComparison(detail);
      setActiveComparisonId(detail.id);
      setSelectedCaseIndex(0);
    } catch (err) {
      setSetupExpanded(true);
      setActionError(err instanceof Error ? err.message : "Failed to start comparison.");
    } finally {
      setIsLaunching(false);
    }
  };

  const handleCancel = async () => {
    if (!comparison) return;
    setIsCancelling(true);
    try {
      await cancelComparison(comparison.id);
      const updated = await getComparison(comparison.id);
      setComparison(updated);
    } catch (err) {
      setIsCancelling(false);
      setActionError(err instanceof Error ? err.message : "Cancel failed.");
    }
  };

  const openHistory = useCallback(async () => {
    const next = !historyOpen;
    setHistoryOpen(next);
    if (!next) return;
    setHistoryLoading(true);
    try {
      const res = await listComparisons(20, 0);
      setHistoryItems(res.items);
    } catch {
      // ignore
    } finally {
      setHistoryLoading(false);
    }
  }, [historyOpen]);

  const handleDeleteHistory = async (cmpId: string) => {
    setActionError(null);
    try {
      await deleteComparison(cmpId);
      setHistoryItems((prev) => prev.filter((item) => item.id !== cmpId));
      if (activeComparisonId === cmpId) {
        setActiveComparisonId("");
        setComparison(null);
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Cannot delete comparison.");
    }
  };

  const copyShareUrl = () => {
    if (typeof window !== "undefined" && navigator.clipboard) {
      navigator.clipboard.writeText(window.location.href).then(() => {
        setCopiedLink(true);
        window.setTimeout(() => setCopiedLink(false), 1800);
      }).catch(() => {});
    }
  };

  const activeAlignment = comparison?.alignment ?? preview?.alignment ?? null;

  return (
    <div
      style={{
        height: "100vh",
        display: "flex",
        flexDirection: "column",
        backgroundColor: "var(--rs-bg)",
        color: "var(--rs-fg)",
        overflow: "hidden",
      }}
    >
      {/* Dedicated Header */}
      <header
        style={{
          height: "56px",
          padding: "0 16px",
          borderBottom: "1px solid var(--rs-border)",
          backgroundColor: "var(--rs-card)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "12px",
          flexShrink: 0,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "12px", minWidth: 0 }}>
          <Button
            variant="secondary"
            size="sm"
            onClick={onBackToHome}
            aria-label="Back to Home"
            title="Home — Saved workflows & templates"
          >
            <Home size={14} aria-hidden="true" />
            Home
          </Button>
          <h1 style={{ margin: 0, fontSize: "15px", fontWeight: 600 }}>Workflow Comparison</h1>
          {activeComparisonId && (
            <Badge tone="info" className="rs-mono">
              {activeComparisonId}
            </Badge>
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
          <Button variant="secondary" size="sm" onClick={copyShareUrl}>
            {copiedLink ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
            {copiedLink ? "Copied" : "Copy Link"}
          </Button>
          <Button variant="secondary" size="sm" onClick={openHistory}>
            <History size={13} aria-hidden="true" />
            History
          </Button>
        </div>
      </header>

      {/* Scrollable Workspace */}
      <main style={{ flex: 1, overflowY: "auto", padding: "16px 20px" }}>
        <div style={{ maxWidth: "1360px", margin: "0 auto", display: "flex", flexDirection: "column", gap: "14px" }}>
          {historyOpen && (
            <section aria-label="Comparison History" className="rs-cmp-card">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "8px" }}>
                <h2 className="rs-cmp-section-title">Saved Comparisons</h2>
                <Button variant="ghost" size="sm" onClick={() => setHistoryOpen(false)}>
                  Close
                </Button>
              </div>
              {historyLoading ? (
                <div style={{ fontSize: "12px", color: "var(--rs-fg-muted)" }}>Loading history...</div>
              ) : historyItems.length === 0 ? (
                <div style={{ fontSize: "12px", color: "var(--rs-fg-muted)" }}>No persisted comparisons yet.</div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                  {historyItems.map((h) => (
                    <div
                      key={h.id}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: "8px",
                        padding: "6px 10px",
                        borderRadius: "6px",
                        border: "1px solid var(--rs-border)",
                        backgroundColor: "var(--rs-bg)",
                      }}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          setActiveComparisonId(h.id);
                          setHistoryOpen(false);
                        }}
                        style={{
                          background: "none",
                          border: "none",
                          color: "var(--rs-fg)",
                          textAlign: "left",
                          cursor: "pointer",
                          flex: 1,
                          fontSize: "12px",
                        }}
                      >
                        <strong>{h.name_a}</strong> vs <strong>{h.name_b}</strong> ·{" "}
                        <span className="rs-mono" style={{ color: "var(--rs-fg-muted)" }}>
                          {h.id}
                        </span>{" "}
                        · <Badge tone="neutral">{h.status}</Badge>
                      </button>
                      <Button
                        variant="ghost"
                        size="icon"
                        onClick={() => handleDeleteHistory(h.id)}
                        aria-label={`Delete comparison ${h.id}`}
                        title="Delete comparison"
                      >
                        <Trash2 size={13} aria-hidden="true" />
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}

          {actionError && (
            <div role="alert" className="rs-cmp-alert rs-cmp-alert-danger">
              <AlertTriangle size={14} aria-hidden="true" />
              <span>{actionError}</span>
            </div>
          )}

          {/* 1. Workflow Selectors & Test Inputs (collapses cleanly after results load) */}
          {comparison && !setupExpanded ? (
            <div className="rs-cmp-setup-bar" aria-label="Comparison setup summary">
              <div className="rs-cmp-setup-bar-copy">
                <span style={{ color: "var(--text-secondary)" }}>Comparing:</span>
                <span className="rs-cmp-side-badge rs-cmp-side-badge-a">A</span>
                <strong>{comparison.name_a}</strong>
                <span style={{ color: "var(--text-secondary)" }}>vs</span>
                <span className="rs-cmp-side-badge rs-cmp-side-badge-b">B</span>
                <strong>{comparison.name_b}</strong>
                <span className="rs-cmp-setup-sep" aria-hidden="true">&middot;</span>
                <span className="rs-cmp-setup-meta">
                  {comparison.cases.length} case{comparison.cases.length === 1 ? "" : "s"} &middot;{" "}
                  {comparison.protocol.repetitions} run{comparison.protocol.repetitions === 1 ? "" : "s"} each &middot;{" "}
                  {comparison.protocol.cache_mode} cache
                </span>
              </div>
              <div style={{ display: "inline-flex", alignItems: "center", gap: "8px", flexShrink: 0 }}>
                <button
                  type="button"
                  className="rs-theme-btn rs-theme-btn-outline rs-theme-btn-sm"
                  onClick={() => setSetupExpanded(true)}
                >
                  <SlidersHorizontal size={12} aria-hidden="true" />
                  <span>Edit Setup</span>
                </button>
                <button
                  type="button"
                  className="rs-theme-btn rs-theme-btn-primary rs-theme-btn-sm"
                  disabled={!workflowARef || !workflowBRef || Boolean(previewError) || Boolean(isRunning)}
                  onClick={() => {
                    hasAutoCollapsedRef.current = false;
                    void handleRunComparison();
                  }}
                >
                  <Play size={12} fill="currentColor" aria-hidden="true" />
                  <span>{isRunning ? "Running..." : "Run Again"}</span>
                </button>
              </div>
            </div>
          ) : (
            <>
              <WorkflowSelector
                workflowARef={workflowARef}
                workflowBRef={workflowBRef}
                savedWorkflows={savedWorkflows}
                templates={templates}
                protocol={protocol}
                judgeConfig={judgeConfig}
                providerProfiles={providerProfiles}
                providerCatalog={providerCatalog}
                discoveredModelsByProfile={discoveredModelsByProfile}
                loadingModelsProfileId={loadingModelsProfileId}
                onLoadProfileModels={onLoadProfileModels}
                preview={preview}
                previewLoading={previewLoading}
                previewError={previewError}
                disabled={Boolean(isRunning)}
                onChangeWorkflowA={handleWorkflowAChange}
                onChangeWorkflowB={handleWorkflowBChange}
                onSwapSides={handleSwapSides}
                onChangeProtocol={setProtocol}
                onChangeJudgeConfig={setJudgeConfig}
                onAuthorizeJudge={handleAuthorizeJudge}
                authorizingJudge={authorizingJudge}
              />

              <TestCaseEditor
                cases={cases}
                onChangeCases={setCases}
                onRun={() => {
                  hasAutoCollapsedRef.current = false;
                  void handleRunComparison();
                }}
                onCancel={handleCancel}
                canRun={Boolean(workflowARef && workflowBRef && !previewError)}
                isRunning={Boolean(isRunning)}
                isCancelling={isCancelling}
              />
              {comparison && (
                <div style={{ display: "flex", justifyContent: "flex-end" }}>
                  <button
                    type="button"
                    className="rs-theme-btn rs-theme-btn-ghost rs-theme-btn-sm"
                    onClick={() => setSetupExpanded(false)}
                  >
                    Hide Setup
                  </button>
                </div>
              )}
            </>
          )}

          {/* Empty state starter pair suggestion */}
          {!workflowARef || !workflowBRef ? (
            <div className="rs-cmp-card" style={{ textAlign: "center", padding: "28px" }}>
              <Sparkles size={20} color="var(--rs-accent)" aria-hidden="true" />
              <p style={{ margin: "8px 0 12px", fontSize: "13px", color: "var(--rs-fg-muted)" }}>
                Select two saved workflows or templates above to inspect structural diffs and benchmark outputs side-by-side.
              </p>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  setWorkflowARef("template:naive_rag");
                  setWorkflowBRef("template:hybrid_rerank");
                }}
              >
                Load Starter Pair (Naive RAG vs Hybrid + Reranker)
              </Button>
            </div>
          ) : null}

          {/* Optional collapsed graph-diff preview BEFORE running (zero tabs shown upfront) */}
          {!comparison && !isRunning && activeAlignment && (
            <div className="rs-cmp-preview-diff-wrap">
              <button
                type="button"
                className="rs-cmp-preview-diff-toggle"
                aria-expanded={previewDiffOpen}
                onClick={() => setPreviewDiffOpen((prev) => !prev)}
              >
                <GitBranch size={13} aria-hidden="true" />
                <span>
                  {previewDiffOpen ? "Hide graph diff preview" : "Preview graph diff before running"}
                </span>
                {previewDiffOpen ? (
                  <ChevronUp size={13} aria-hidden="true" />
                ) : (
                  <ChevronDown size={13} aria-hidden="true" />
                )}
              </button>
              {previewDiffOpen && (
                <div className="rs-cmp-card rs-cmp-reveal">
                  <WorkflowDiff
                    alignment={activeAlignment}
                    nameA={preview?.name_a ?? "Workflow A"}
                    nameB={preview?.name_b ?? "Workflow B"}
                  />
                </div>
              )}
            </div>
          )}

          {/* State 2: Live Multi-Step Progress Card while running */}
          {isRunning && (
            <ComparisonRunProgress
              comparison={isLaunching ? null : comparison}
              nameA={
                isLaunching
                  ? preview?.name_a ?? "Workflow A"
                  : comparison?.name_a ?? preview?.name_a ?? "Workflow A"
              }
              nameB={
                isLaunching
                  ? preview?.name_b ?? "Workflow B"
                  : comparison?.name_b ?? preview?.name_b ?? "Workflow B"
              }
              plannedCaseCount={cases.filter((c) => c.query.trim()).length}
              repetitions={protocol.repetitions}
              isCancelling={isCancelling}
              onCancel={handleCancel}
            />
          )}

          {/* State 3: Full 5-Tab Evaluation Dashboard shown ONLY after run finishes (or from History) */}
          {comparison && !isRunning && (
            <div className="rs-cmp-reveal">
              <ComparisonDashboard
                comparison={comparison}
                activeAlignment={activeAlignment}
                nameA={comparison.name_a}
                nameB={comparison.name_b}
                selectedCaseIndex={selectedCaseIndex}
                onSelectCaseIndex={setSelectedCaseIndex}
              />
            </div>
          )}
        </div>
      </main>
    </div>
  );
};
