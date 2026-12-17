import React, { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, Check, Copy, History, Trash2, AlertTriangle, Sparkles } from "lucide-react";
import {
  authorizeExternalJudgeTransfer,
  cancelComparison,
  deleteComparison,
  fetchTemplates,
  getComparison,
  listComparisons,
  listWorkflows,
  previewComparison,
  runComparisonSwap,
  startComparison,
} from "../api";
import type {
  ComparisonDetail,
  ComparisonListItem,
  ComparisonPreviewResponse,
  ComparisonProtocol,
  ComparisonTestCaseInput,
  JudgeConfigSpec,
  ProviderProfileRecord,
  SwapPlanItem,
  WorkflowSummary,
  WorkflowTemplateSummary,
} from "../types";
import { Button, Badge } from "./ui/primitives";
import { WorkflowSelector } from "./comparison/WorkflowSelector";
import { TestCaseEditor } from "./comparison/TestCaseEditor";
import { ComparisonSummary } from "./comparison/ComparisonSummary";
import { WorkflowDiff } from "./comparison/WorkflowDiff";
import { CaseResults } from "./comparison/CaseResults";
import { ComponentAttribution } from "./comparison/ComponentAttribution";
import { DecisionSummary } from "./comparison/DecisionSummary";

interface ComparisonPageProps {
  initialWorkflowARef: string;
  initialWorkflowBRef: string;
  initialComparisonId: string;
  providerProfiles: ProviderProfileRecord[];
  onUrlParamsChange: (params: { a: string; b: string; cid: string }) => void;
  onBackToBuilder: () => void;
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
  onUrlParamsChange,
  onBackToBuilder,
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
  const [runningSwapPlanId, setRunningSwapPlanId] = useState<string | null>(null);
  const [swapError, setSwapError] = useState<string | null>(null);

  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyItems, setHistoryItems] = useState<ComparisonListItem[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);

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
    let cancelled = false;
    getComparison(activeComparisonId)
      .then((detail) => {
        if (cancelled) return;
        setComparison(detail);
        setWorkflowARef(detail.workflow_a_ref);
        setWorkflowBRef(detail.workflow_b_ref);
        setProtocol(detail.protocol);
        setCases(
          detail.cases.map((c) => ({ query: c.query, expected_answer: c.expected_answer ?? null }))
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
      window.clearInterval(pollTimerRef.current);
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
    pollTimerRef.current = window.setInterval(() => {
      getComparison(cmpId)
        .then((nextDetail) => {
          setComparison(nextDetail);
        })
        .catch(() => {
          // Transient poll failure; retry next tick
        });
    }, 600);

    return () => {
      if (pollTimerRef.current !== null) {
        window.clearInterval(pollTimerRef.current);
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
      .map((c) => ({
        query: c.query.trim(),
        expected_answer: c.expected_answer?.trim() || null,
      }));
    if (validCases.length === 0 || !workflowARef || !workflowBRef) return;

    setIsLaunching(true);
    setActionError(null);
    setSwapError(null);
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
      setComparison(detail);
      setActiveComparisonId(detail.id);
      setSelectedCaseIndex(0);
    } catch (err) {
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
      setActionError(err instanceof Error ? err.message : "Cancel failed.");
    }
  };

  const handleRunSwap = async (plan: SwapPlanItem, caseId: string) => {
    if (!comparison || !plan.operation) return;
    setRunningSwapPlanId(plan.plan_id);
    setSwapError(null);
    try {
      await runComparisonSwap(comparison.id, {
        case_id: caseId,
        operation: plan.operation,
        client_request_id:
          typeof crypto !== "undefined" && crypto.randomUUID
            ? `swp_${crypto.randomUUID()}`
            : `swp_${Date.now()}`,
      });
      const updated = await getComparison(comparison.id);
      setComparison(updated);
    } catch (err) {
      setSwapError(err instanceof Error ? err.message : "Counterfactual swap failed.");
    } finally {
      setRunningSwapPlanId(null);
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
          <Button variant="secondary" size="sm" onClick={onBackToBuilder}>
            <ArrowLeft size={14} aria-hidden="true" />
            Back to Builder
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
        <div style={{ maxWidth: "1280px", margin: "0 auto", display: "flex", flexDirection: "column", gap: "16px" }}>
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

          {/* 1. Workflow Selectors & Test Inputs */}
          <WorkflowSelector
            workflowARef={workflowARef}
            workflowBRef={workflowBRef}
            savedWorkflows={savedWorkflows}
            templates={templates}
            protocol={protocol}
            judgeConfig={judgeConfig}
            providerProfiles={providerProfiles}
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
            onRun={handleRunComparison}
            onCancel={handleCancel}
            canRun={Boolean(workflowARef && workflowBRef && !previewError)}
            isRunning={Boolean(isRunning)}
            isCancelling={isCancelling}
          />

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

          {/* 2. Summary (when comparison exists) */}
          {comparison && <ComparisonSummary comparison={comparison} />}

          {/* 3. Side-by-Side Component Diff (live from preview or persisted comparison) */}
          {activeAlignment && (
            <WorkflowDiff
              alignment={activeAlignment}
              nameA={comparison?.name_a ?? preview?.name_a ?? "Workflow A"}
              nameB={comparison?.name_b ?? preview?.name_b ?? "Workflow B"}
            />
          )}

          {/* 4. Case & Intermediate Outputs */}
          {comparison && comparison.cases.length > 0 && (
            <CaseResults
              comparison={comparison}
              selectedCaseIndex={selectedCaseIndex}
              onSelectCaseIndex={setSelectedCaseIndex}
            />
          )}

          {/* 5. Counterfactual Swap Attribution & Decision Summary */}
          {comparison && (
            <>
              <ComponentAttribution
                comparison={comparison}
                selectedCaseIndex={selectedCaseIndex}
                runningSwapPlanId={runningSwapPlanId}
                swapError={swapError}
                onRunSwap={handleRunSwap}
              />
              <DecisionSummary comparison={comparison} />
            </>
          )}
        </div>
      </main>
    </div>
  );
};
