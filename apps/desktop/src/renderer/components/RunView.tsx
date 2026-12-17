import React, { Suspense, lazy, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Database,
  FileText,
  GitCompare,
  Loader2,
  MessageSquare,
  Pencil,
  Play,
  RotateCcw,
  Send,
  Sparkles,
  Square,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import type {
  ChatTurn,
  GraphDefinition,
  GraphMode,
  IndexRecord,
  IngestionRunRecord,
  NodeExecutionState,
  NodeManifest,
  NodeRun,
  RunEvent,
  RunFlowSnapshot,
  RunFlowSnapshotNode,
  RunPurgeResponse,
  SourceRecord,
  TraceHydrationState,
} from "../types";
import { purgeRuns } from "../api";
import {
  computeRunMetrics,
  isEmbeddingMismatchMessage,
  parseNodeRunOutputs,
} from "../utils/graphConversion";
import {
  extractSourceCitation,
  formatSourceText,
  summarizeIndexStatus,
} from "../utils/sourceFormatters";
import {
  resolveChatSubmitAction,
  shouldSubmitChatComposerKey,
} from "../utils/chatUtils";
import type { CompareSessionSnapshot, RunViewTab } from "../utils/sessionUtils";
import { Badge, Button } from "./ui/primitives";

const CompareTab = lazy(() =>
  import("./CompareTab").then((m) => ({ default: m.CompareTab }))
);

interface ChatTurnItemProps {
  turn: ChatTurn;
  isLatest: boolean;
  isBeingEdited: boolean;
  isCopied: boolean;
  disableActions: boolean;
  onOpenSources: () => void;
  onRerun: (turn: ChatTurn) => void;
  onEditInComposer: (turn: ChatTurn) => void;
  onCopyAnswer: (turnId: string, answer: string) => void;
}

const ChatTurnItem = memo<ChatTurnItemProps>(
  ({
    turn,
    isLatest,
    isBeingEdited,
    isCopied,
    disableActions,
    onOpenSources,
    onRerun,
    onEditInComposer,
    onCopyAnswer,
  }) => {
    const isError = turn.status === "error";
    const isCancelled = turn.status === "cancelled";
    const isStreamingTurn = turn.status === "streaming";
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
        {turn.query.trim() && (
          <div style={{ display: "flex", justifyContent: "flex-end" }}>
            <div
              className="rs-chat-bubble-user"
              style={{
                outline: isBeingEdited ? "2px solid #38bdf8" : undefined,
                outlineOffset: isBeingEdited ? "2px" : undefined,
              }}
            >
              {turn.query}
            </div>
          </div>
        )}

        <div style={{ display: "flex", justifyContent: "flex-start" }}>
          <div
            className="rs-chat-bubble-assistant"
            style={{
              borderColor: isError
                ? "rgba(239, 68, 68, 0.5)"
                : isStreamingTurn
                ? "rgba(56, 189, 248, 0.45)"
                : undefined,
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "8px",
                marginBottom: "6px",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                {isStreamingTurn ? (
                  <Loader2
                    size={12}
                    className="ragshell-spin"
                    color="#38bdf8"
                    aria-hidden="true"
                  />
                ) : (
                  <Sparkles size={12} color="#38bdf8" aria-hidden="true" />
                )}
                <span
                  style={{
                    fontSize: "11px",
                    fontWeight: 700,
                    color: "#cbd5e1",
                    letterSpacing: "0.02em",
                  }}
                >
                  Ragshell
                </span>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                {isStreamingTurn && <Badge tone="info">Streaming</Badge>}
                {isError && <Badge tone="danger">Error</Badge>}
                {isCancelled && <Badge tone="warning">Cancelled</Badge>}
              </div>
            </div>

            {turn.answer ? (
              <div style={{ whiteSpace: "pre-wrap", color: "#f8fafc" }}>{turn.answer}</div>
            ) : isStreamingTurn ? (
              <div style={{ color: "#94a3b8", fontStyle: "italic" }}>
                Thinking and running pipeline...
              </div>
            ) : null}

            {turn.error && (
              <div
                role="alert"
                style={{
                  marginTop: turn.answer ? "8px" : "0",
                  padding: "8px 10px",
                  borderRadius: "6px",
                  backgroundColor: "rgba(239, 68, 68, 0.12)",
                  border: "1px solid rgba(239, 68, 68, 0.35)",
                  color: "#fca5a5",
                  fontSize: "12px",
                  whiteSpace: "pre-wrap",
                }}
              >
                {turn.error}
              </div>
            )}

            {!isStreamingTurn &&
              (turn.answer ||
                turn.error ||
                turn.query.trim() ||
                turn.sourcesCount !== undefined) && (
                <div
                  style={{
                    marginTop: "8px",
                    paddingTop: "6px",
                    borderTop: "1px solid #1e293b",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    flexWrap: "wrap",
                    gap: "8px",
                    fontSize: "11px",
                    color: "#94a3b8",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                    {typeof turn.durationMs === "number" && (
                      <span>
                        {turn.durationMs >= 1000
                          ? `${(turn.durationMs / 1000).toFixed(2)}s`
                          : `${turn.durationMs.toFixed(0)}ms`}
                      </span>
                    )}
                    {typeof turn.cachedCount === "number" && turn.cachedCount > 0 && (
                      <span style={{ color: "#22d3ee" }}>{turn.cachedCount} cached</span>
                    )}
                    {isLatest &&
                      typeof turn.sourcesCount === "number" &&
                      turn.sourcesCount > 0 && (
                        <button
                          type="button"
                          onClick={onOpenSources}
                          style={{
                            background: "none",
                            border: "none",
                            padding: 0,
                            color: "#38bdf8",
                            fontSize: "11px",
                            fontWeight: 600,
                            cursor: "pointer",
                          }}
                        >
                          {turn.sourcesCount} source
                          {turn.sourcesCount === 1 ? "" : "s"}
                        </button>
                      )}
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                    {turn.query.trim() && (
                      <>
                        <button
                          type="button"
                          disabled={disableActions}
                          aria-label={
                            isError || isCancelled ? "Retry query" : "Rerun query"
                          }
                          title={
                            isError || isCancelled
                              ? `Retry "${turn.query}"`
                              : `Rerun "${turn.query}"`
                          }
                          onClick={() => onRerun(turn)}
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: "4px",
                            padding: "2px 7px",
                            borderRadius: "4px",
                            backgroundColor:
                              isError || isCancelled
                                ? "rgba(56, 189, 248, 0.14)"
                                : "transparent",
                            border:
                              isError || isCancelled
                                ? "1px solid rgba(56, 189, 248, 0.45)"
                                : "1px solid transparent",
                            color: disableActions
                              ? "#475569"
                              : isError || isCancelled
                              ? "#38bdf8"
                              : "#94a3b8",
                            fontSize: "11px",
                            fontWeight: isError || isCancelled ? 600 : 500,
                            cursor: disableActions ? "not-allowed" : "pointer",
                          }}
                        >
                          <RotateCcw size={11} aria-hidden="true" />
                          {isError || isCancelled ? "Retry" : "Rerun"}
                        </button>
                        <button
                          type="button"
                          disabled={disableActions}
                          aria-label={isBeingEdited ? "Editing query" : "Edit query in composer"}
                          title={
                            isBeingEdited
                              ? "Currently editing this query below"
                              : "Edit this query and rerun in place"
                          }
                          onClick={() => onEditInComposer(turn)}
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: "4px",
                            background: isBeingEdited
                              ? "rgba(56, 189, 248, 0.14)"
                              : "none",
                            border: isBeingEdited
                              ? "1px solid rgba(56, 189, 248, 0.45)"
                              : "none",
                            borderRadius: "4px",
                            padding: "2px 6px",
                            color: disableActions
                              ? "#475569"
                              : isBeingEdited
                              ? "#38bdf8"
                              : "#94a3b8",
                            fontSize: "11px",
                            fontWeight: isBeingEdited ? 600 : 400,
                            cursor: disableActions ? "not-allowed" : "pointer",
                          }}
                        >
                          <Pencil size={11} aria-hidden="true" />
                          {isBeingEdited ? "Editing" : "Edit"}
                        </button>
                      </>
                    )}
                    {turn.answer && (
                      <button
                        type="button"
                        aria-label="Copy response"
                        title="Copy response"
                        onClick={() => onCopyAnswer(turn.runId, turn.answer)}
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "4px",
                          background: "none",
                          border: "none",
                          padding: "2px 4px",
                          color: isCopied ? "#34d399" : "#94a3b8",
                          fontSize: "11px",
                          cursor: "pointer",
                        }}
                      >
                        {isCopied ? (
                          <>
                            <Check size={11} aria-hidden="true" />
                            Copied
                          </>
                        ) : (
                          <>
                            <Copy size={11} aria-hidden="true" />
                            Copy
                          </>
                        )}
                      </button>
                    )}
                  </div>
                </div>
              )}
          </div>
        </div>
      </div>
    );
  }
);
ChatTurnItem.displayName = "ChatTurnItem";

interface RunViewProps {
  onBackToBuilder: () => void;
  graphMode?: GraphMode;
  isRunning: boolean;
  isCancelling?: boolean;
  onSendQuery: (
    query: string,
    options?: { fromNodeId?: string; bypassCache?: boolean; replaceRunId?: string }
  ) => void;
  onRunIngestion?: (bypassCache?: boolean) => void;
  onCancelRun?: () => void;
  streamingAnswer: string;
  chatTurns?: ChatTurn[];
  ingestionRuns?: IngestionRunRecord[];
  onClearChat?: () => void;
  sources: SourceRecord[];
  nodeRuns: NodeRun[];
  events: RunEvent[];
  nodeRunStates?: Record<string, NodeExecutionState>;
  runSnapshot?: RunFlowSnapshot | null;
  activePreviewNodes?: RunFlowSnapshotNode[];
  isSnapshotStale?: boolean;
  traceHydration?: TraceHydrationState;
  launchStatusNote?: string | null;
  activeRunNotice?: string | null;
  promptBanner?: string | null;
  onDismissPromptBanner?: () => void;
  isIngestionUpdating?: boolean;
  draftQuery?: string;
  onDraftQueryChange?: (value: string) => void;
  composerFocusSeq?: number;
  indices?: IndexRecord[];
  currentNodeIds?: string[];
  onSwitchToIngestionAndReindex?: () => void;
  graph?: GraphDefinition | null;
  manifests?: Record<string, NodeManifest>;
  workflowId?: string | null;
  activeTab?: RunViewTab;
  onTabChange?: (tab: RunViewTab) => void;
  compareSessionState?: CompareSessionSnapshot | null;
  onCompareSessionStateChange?: (state: CompareSessionSnapshot) => void;
  onCompareStarted?: (groupId: string, runAId: string, runBId: string) => void;
  onCompareProgress?: (
    groupId: string,
    status: string,
    runAStatus?: string | null,
    runBStatus?: string | null
  ) => void;
  onCompareCancelling?: (groupId: string) => void;
  onCompareSettled?: (groupId: string, status: string) => void;
}

export const RunView: React.FC<RunViewProps> = React.memo(({
  onBackToBuilder,
  graphMode = "query",
  isRunning,
  isCancelling = false,
  onSendQuery,
  onRunIngestion,
  onCancelRun,
  streamingAnswer,
  chatTurns = [],
  ingestionRuns = [],
  onClearChat,
  sources,
  nodeRuns,
  events,
  nodeRunStates = {},
  runSnapshot = null,
  activePreviewNodes = [],
  isSnapshotStale = false,
  traceHydration = "none",
  launchStatusNote = null,
  activeRunNotice = null,
  promptBanner = null,
  onDismissPromptBanner,
  isIngestionUpdating = false,
  draftQuery,
  onDraftQueryChange,
  composerFocusSeq = 0,
  indices = [],
  currentNodeIds = [],
  onSwitchToIngestionAndReindex,
  graph = null,
  manifests = {},
  workflowId = null,
  activeTab: controlledTab,
  onTabChange,
  compareSessionState = null,
  onCompareSessionStateChange,
  onCompareStarted,
  onCompareProgress,
  onCompareCancelling,
  onCompareSettled,
}) => {
  const [internalTab, setInternalTab] = useState<RunViewTab>(controlledTab ?? "answer");
  const activeTab = controlledTab ?? internalTab;
  const setActiveTab = useCallback(
    (next: RunViewTab) => {
      setInternalTab(next);
      onTabChange?.(next);
    },
    [onTabChange]
  );
  const [localInputQuery, setLocalInputQuery] = useState("");
  const inputQuery = typeof draftQuery === "string" ? draftQuery : localInputQuery;
  const setInputQuery = useCallback(
    (next: string) => {
      if (onDraftQueryChange) {
        onDraftQueryChange(next);
      } else {
        setLocalInputQuery(next);
      }
      if (next.length > 0 && promptBanner) {
        onDismissPromptBanner?.();
      }
    },
    [onDraftQueryChange, promptBanner, onDismissPromptBanner]
  );
  const [editingTurnRunId, setEditingTurnRunId] = useState<string | null>(null);
  const [copiedTurnId, setCopiedTurnId] = useState<string | null>(null);
  const [focusedTraceNodeId, setFocusedTraceNodeId] = useState<string | null>(null);
  const [traceFocusSeq, setTraceFocusSeq] = useState<number>(0);
  const [isComparing, setIsComparing] = useState<boolean>(false);
  const [compareTriggerSeq, setCompareTriggerSeq] = useState<number>(0);
  const [purgeKeepLatest, setPurgeKeepLatest] = useState<number>(10);
  const [purgePreview, setPurgePreview] = useState<RunPurgeResponse | null>(null);
  const [purgeBusy, setPurgeBusy] = useState<boolean>(false);
  const [purgeNotice, setPurgeNotice] = useState<string | null>(null);
  const traceCardRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const chatEndRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const isNearBottomRef = useRef<boolean>(true);
  const lastFocusSeqRef = useRef<number>(composerFocusSeq);

  useEffect(() => {
    if (activeTab === "answer" && isNearBottomRef.current) {
      chatEndRef.current?.scrollIntoView({
        behavior: isRunning ? "auto" : "smooth",
        block: "end",
      });
    }
  }, [activeTab, chatTurns, ingestionRuns, isRunning]);

  useEffect(() => {
    if (graphMode === "query" && activeTab === "answer" && chatTurns.length === 0 && !isRunning) {
      composerRef.current?.focus();
    }
  }, [graphMode, activeTab, chatTurns.length, isRunning]);

  useEffect(() => {
    if (composerFocusSeq !== lastFocusSeqRef.current) {
      lastFocusSeqRef.current = composerFocusSeq;
      if (graphMode === "query") {
        requestAnimationFrame(() => {
          composerRef.current?.focus();
        });
      }
    }
  }, [composerFocusSeq, graphMode]);

  useEffect(() => {
    if (!inputQuery && composerRef.current) {
      composerRef.current.style.height = "auto";
    }
  }, [inputQuery]);

  useEffect(() => {
    if (editingTurnRunId && !chatTurns.some((t) => t.runId === editingTurnRunId)) {
      setEditingTurnRunId(null);
    }
  }, [chatTurns, editingTurnRunId]);

  useEffect(() => {
    if (activeTab === "trace" && focusedTraceNodeId) {
      const targetEl = traceCardRefs.current[focusedTraceNodeId];
      if (targetEl) {
        targetEl.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
    }
  }, [activeTab, focusedTraceNodeId, traceFocusSeq, nodeRuns.length]);

  const metrics = useMemo(() => computeRunMetrics(nodeRuns, events), [nodeRuns, events]);

  const indexSummary = useMemo(() => summarizeIndexStatus(indices), [indices]);

  const showMismatchReindexCta = useMemo(() => {
    if (isEmbeddingMismatchMessage(streamingAnswer)) return true;
    return nodeRuns.some((nr) => isEmbeddingMismatchMessage(nr.error));
  }, [streamingAnswer, nodeRuns]);

  const currentNodeIdSet = useMemo(() => new Set(currentNodeIds), [currentNodeIds]);

  const latestTurnQuery =
    chatTurns.length > 0 ? chatTurns[chatTurns.length - 1].query : "";

  const activeQueryForRerun =
    inputQuery.trim() || runSnapshot?.queryText?.trim() || latestTurnQuery.trim() || "";

  const editingTurn = useMemo(
    () =>
      editingTurnRunId
        ? chatTurns.find((turn) => turn.runId === editingTurnRunId) ?? null
        : null,
    [chatTurns, editingTurnRunId]
  );

  const submitQuery = () => {
    if (isRunning || isComparing) return;
    if (activeTab === "compare") {
      if (!inputQuery.trim()) return;
      setCompareTriggerSeq((s) => s + 1);
      return;
    }
    const decision = resolveChatSubmitAction({
      inputQuery,
      editingTurnRunId,
      chatTurns,
    });
    if (!decision) return;
    const isLatestEdited =
      Boolean(decision.replaceRunId) &&
      chatTurns.length > 0 &&
      chatTurns[chatTurns.length - 1].runId === decision.replaceRunId;
    isNearBottomRef.current = decision.replaceRunId ? isLatestEdited : true;
    setEditingTurnRunId(null);
    if (!onDraftQueryChange) {
      setLocalInputQuery("");
      if (composerRef.current) {
        composerRef.current.style.height = "auto";
      }
    }
    onSendQuery(decision.queryText, { replaceRunId: decision.replaceRunId });
  };

  const handleSend = (e: React.FormEvent) => {
    e.preventDefault();
    submitQuery();
  };

  const triggerActiveQuery = (bypassCache: boolean) => {
    if (!activeQueryForRerun || isRunning || isComparing) return;
    isNearBottomRef.current = true;
    const latestTurn = chatTurns.length > 0 ? chatTurns[chatTurns.length - 1] : null;
    const shouldReplaceLatest =
      !inputQuery.trim() &&
      Boolean(latestTurn) &&
      latestTurn!.query.trim() === activeQueryForRerun;
    const replaceTargetId =
      editingTurn?.runId ?? (shouldReplaceLatest ? latestTurn!.runId : undefined);
    if (editingTurn) {
      setEditingTurnRunId(null);
      if (!onDraftQueryChange) {
        setLocalInputQuery("");
        if (composerRef.current) {
          composerRef.current.style.height = "auto";
        }
      }
    }
    onSendQuery(activeQueryForRerun, {
      bypassCache,
      replaceRunId: replaceTargetId,
    });
  };

  const chatTurnsRef = useRef(chatTurns);
  chatTurnsRef.current = chatTurns;
  const isRunningRef = useRef(isRunning);
  isRunningRef.current = isRunning;
  const isComparingRef = useRef(isComparing);
  isComparingRef.current = isComparing;
  const editingTurnRunIdRef = useRef(editingTurnRunId);
  editingTurnRunIdRef.current = editingTurnRunId;
  const resizeRafRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (resizeRafRef.current !== null) {
        cancelAnimationFrame(resizeRafRef.current);
      }
    };
  }, []);

  const handleOpenSourcesTab = useCallback(() => setActiveTab("sources"), [setActiveTab]);

  const handleRerunTurn = useCallback(
    (turn: ChatTurn) => {
      const trimmed = turn.query.trim();
      if (!trimmed || isRunningRef.current || isComparingRef.current) return;
      const currentTurns = chatTurnsRef.current;
      const isLatestTurn =
        currentTurns.length > 0 && currentTurns[currentTurns.length - 1].runId === turn.runId;
      isNearBottomRef.current = isLatestTurn;
      if (editingTurnRunIdRef.current === turn.runId) {
        setEditingTurnRunId(null);
      }
      onSendQuery(trimmed, { replaceRunId: turn.runId });
    },
    [onSendQuery]
  );

  const handleCancelEditTurn = () => {
    setEditingTurnRunId(null);
    setInputQuery("");
    if (composerRef.current) {
      composerRef.current.style.height = "auto";
    }
  };

  const handleReuseQueryInComposer = useCallback((turn: ChatTurn) => {
    setEditingTurnRunId(turn.runId);
    setInputQuery(turn.query);
    setActiveTab("answer");
    requestAnimationFrame(() => {
      if (composerRef.current) {
        composerRef.current.focus();
        composerRef.current.style.height = "auto";
        composerRef.current.style.height = `${Math.min(composerRef.current.scrollHeight, 96)}px`;
      }
    });
  }, [setActiveTab]);

  const handleCopyAnswer = useCallback(async (turnId: string, text: string) => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedTurnId(turnId);
      setTimeout(() => {
        setCopiedTurnId((prev) => (prev === turnId ? null : prev));
      }, 1600);
    } catch {
      // Clipboard API may be unavailable in restricted contexts
    }
  }, []);

  const handleSelectSnapshotNode = (nodeId: string) => {
    setFocusedTraceNodeId(nodeId);
    setTraceFocusSeq((s) => s + 1);
    setActiveTab("trace");
  };

  return (
    <div
      style={{
        width: activeTab === "compare" ? "min(860px, 66vw)" : "430px",
        transition: "width 140ms ease",
        backgroundColor: "#1e293b",
        borderLeft: "1px solid #334155",
        display: "flex",
        flexDirection: "column",
        height: "100%",
        userSelect: "none",
      }}
    >
      {/* Top Header & Back to Builder (Decision L1) */}
      <div
        style={{
          padding: "10px 14px",
          borderBottom: "1px solid #334155",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          backgroundColor: "#0f172a",
        }}
      >
        <button
          type="button"
          onClick={onBackToBuilder}
          style={{
            display: "flex",
            alignItems: "center",
            gap: "6px",
            background: "none",
            border: "none",
            color: "#38bdf8",
            fontSize: "12px",
            fontWeight: 600,
            cursor: "pointer",
            padding: "2px 4px",
            borderRadius: "4px",
          }}
        >
          <ArrowLeft size={14} aria-hidden="true" />
          Back to builder
        </button>

        <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
          {isRunning && onCancelRun && (
            <button
              type="button"
              disabled={isCancelling}
              onClick={onCancelRun}
              title={isCancelling ? "Cancellation requested..." : "Cancel active run"}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "4px",
                padding: "3px 8px",
                backgroundColor: isCancelling ? "#7f1d1d" : "#dc2626",
                border: "1px solid #ef4444",
                borderRadius: "4px",
                color: "#ffffff",
                fontSize: "11px",
                fontWeight: 600,
                cursor: isCancelling ? "wait" : "pointer",
                opacity: isCancelling ? 0.75 : 1,
              }}
            >
              <Square size={10} fill="#ffffff" aria-hidden="true" />
              {isCancelling ? "Cancelling..." : "Cancel"}
            </button>
          )}
          {!isRunning && graphMode === "ingestion" && onRunIngestion && (
            <>
              <button
                type="button"
                onClick={() => onRunIngestion(false)}
                title="Run ingestion pipeline"
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "4px",
                  padding: "3px 8px",
                  backgroundColor: "#0c4a6e",
                  border: "1px solid #0284c7",
                  borderRadius: "4px",
                  color: "#e0f2fe",
                  fontSize: "11px",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                <Play size={10} fill="#e0f2fe" aria-hidden="true" />
                Run Ingestion
              </button>
              <button
                type="button"
                onClick={() => onRunIngestion(true)}
                title="Run ingestion pipeline ignoring cache"
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "4px",
                  padding: "3px 8px",
                  backgroundColor: "#1e293b",
                  border: "1px solid #334155",
                  borderRadius: "4px",
                  color: "#cbd5e1",
                  fontSize: "11px",
                  cursor: "pointer",
                }}
              >
                <RotateCcw size={11} aria-hidden="true" />
                Fresh run
              </button>
            </>
          )}
          {!isRunning && graphMode === "query" && runSnapshot && runSnapshot.mode === "query" && activeQueryForRerun && (
            <>
              <button
                type="button"
                onClick={() => triggerActiveQuery(false)}
                disabled={isComparing}
                title={`Rerun "${activeQueryForRerun}" using cache where unchanged`}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "4px",
                  padding: "3px 8px",
                  backgroundColor: "#0c4a6e",
                  border: "1px solid #0284c7",
                  borderRadius: "4px",
                  color: "#e0f2fe",
                  fontSize: "11px",
                  fontWeight: 600,
                  cursor: isComparing ? "not-allowed" : "pointer",
                }}
              >
                <Play size={10} fill="#e0f2fe" aria-hidden="true" />
                Rerun
              </button>
              <button
                type="button"
                onClick={() => triggerActiveQuery(true)}
                disabled={isComparing}
                title="Run full pipeline ignoring cached node outputs"
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "4px",
                  padding: "3px 8px",
                  backgroundColor: "#1e293b",
                  border: "1px solid #334155",
                  borderRadius: "4px",
                  color: "#cbd5e1",
                  fontSize: "11px",
                  cursor: isComparing ? "not-allowed" : "pointer",
                }}
              >
                <RotateCcw size={11} aria-hidden="true" />
                Fresh run
              </button>
            </>
          )}
        </div>
      </div>

      {/* Flow (this run) Snapshot OR Active Mode Graph Preview */}
      {runSnapshot && runSnapshot.mode === graphMode && runSnapshot.nodes.length > 0 ? (
        <div
          style={{
            padding: "8px 12px",
            backgroundColor: "#0b1324",
            borderBottom: "1px solid #334155",
            display: "flex",
            flexDirection: "column",
            gap: "6px",
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "8px",
            }}
          >
            <span style={{ fontSize: "10px", color: "#94a3b8", fontWeight: 600 }}>
              Click a node to inspect Trace
            </span>
            {isSnapshotStale && (
              <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                <span
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "4px",
                    fontSize: "10px",
                    fontWeight: 600,
                    padding: "2px 7px",
                    borderRadius: "4px",
                    backgroundColor: "rgba(245, 158, 11, 0.16)",
                    border: "1px solid rgba(245, 158, 11, 0.45)",
                    color: "#fde68a",
                  }}
                >
                  <AlertTriangle size={11} aria-hidden="true" />
                  Edited since this run
                </span>
                {!isRunning && (graphMode === "ingestion" ? Boolean(onRunIngestion) : Boolean(activeQueryForRerun)) && (
                  <button
                    type="button"
                    disabled={isComparing}
                    onClick={() =>
                      graphMode === "ingestion" ? onRunIngestion?.(false) : triggerActiveQuery(false)
                    }
                    title={
                      graphMode === "ingestion"
                        ? "Run updated ingestion workflow"
                        : `Rerun "${activeQueryForRerun}" with updated workflow`
                    }
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "4px",
                      padding: "2px 7px",
                      borderRadius: "4px",
                      backgroundColor: "#0284c7",
                      border: "1px solid #38bdf8",
                      color: "#ffffff",
                      fontSize: "10px",
                      fontWeight: 600,
                      cursor: isComparing ? "not-allowed" : "pointer",
                    }}
                  >
                    <Play size={9} fill="#ffffff" aria-hidden="true" />
                    Rerun
                  </button>
                )}
              </div>
            )}
          </div>

          <div
            style={{
              display: "flex",
              alignItems: "center",
              flexWrap: "wrap",
              gap: "4px",
            }}
          >
            {runSnapshot.nodes.map((sNode, idx) => {
              const st = nodeRunStates[sNode.id]?.status || "idle";
              const isSelected = activeTab === "trace" && focusedTraceNodeId === sNode.id;
              const borderCol =
                st === "error"
                  ? "#ef4444"
                  : st === "running"
                  ? "#f59e0b"
                  : st === "cached"
                  ? "#06b6d4"
                  : st === "skipped"
                  ? "#64748b"
                  : st === "success"
                  ? "#22c55e"
                  : "#334155";
              return (
                <React.Fragment key={sNode.id}>
                  <button
                    type="button"
                    onClick={() => handleSelectSnapshotNode(sNode.id)}
                    title={`Inspect trace for ${sNode.label} (${sNode.id})`}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "4px",
                      padding: "3px 7px",
                      borderRadius: "5px",
                      backgroundColor: isSelected ? "#1e3a5f" : "#1e293b",
                      border: `1px solid ${isSelected ? "#38bdf8" : borderCol}`,
                      color: "#f8fafc",
                      fontSize: "10px",
                      fontWeight: 500,
                      cursor: "pointer",
                    }}
                  >
                    {st === "running" && (
                      <Loader2 size={10} className="ragshell-spin" color="#fde68a" aria-hidden="true" />
                    )}
                    {st === "success" && (
                      <CheckCircle2 size={10} color="#4ade80" aria-hidden="true" />
                    )}
                    {st === "cached" && <Zap size={10} color="#22d3ee" aria-hidden="true" />}
                    {st === "skipped" && <ArrowRight size={10} color="#94a3b8" aria-hidden="true" />}
                    {st === "error" && (
                      <AlertCircle size={10} color="#f87171" aria-hidden="true" />
                    )}
                    <span>{sNode.id}</span>
                  </button>
                  {idx < runSnapshot.nodes.length - 1 && (
                    <ArrowRight size={10} color="#64748b" aria-hidden="true" />
                  )}
                </React.Fragment>
              );
            })}
          </div>
        </div>
      ) : activePreviewNodes.length > 0 ? (
        <div
          style={{
            padding: "8px 12px",
            backgroundColor: "#0b1324",
            borderBottom: "1px solid #334155",
            display: "flex",
            flexDirection: "column",
            gap: "6px",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
            <span style={{ fontSize: "10px", color: "#94a3b8", fontWeight: 600 }}>
              {graphMode === "ingestion" ? "Active Ingestion Flow" : "Active Query Flow"}
            </span>
            <span style={{ fontSize: "10px", color: "#64748b" }}>
              Not executed yet
            </span>
          </div>
          <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "4px" }}>
            {activePreviewNodes.map((pNode, idx) => (
              <React.Fragment key={pNode.id}>
                <span
                  title={`${pNode.label} (${pNode.id})`}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "4px",
                    padding: "3px 7px",
                    borderRadius: "5px",
                    backgroundColor: "#1e293b",
                    border: "1px solid #334155",
                    color: "#cbd5e1",
                    fontSize: "10px",
                    fontWeight: 500,
                  }}
                >
                  {pNode.id}
                </span>
                {idx < activePreviewNodes.length - 1 && (
                  <ArrowRight size={10} color="#64748b" aria-hidden="true" />
                )}
              </React.Fragment>
            ))}
          </div>
        </div>
      ) : null}

      {/* Metrics Bar */}
      <div
        style={{
          padding: "6px 12px",
          backgroundColor: "#131c31",
          borderBottom: "1px solid #334155",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: "8px",
          fontSize: "11px",
          color: "#cbd5e1",
        }}
      >
        <span style={{ display: "inline-flex", alignItems: "center", gap: "5px" }}>
          <Clock size={12} color="#38bdf8" aria-hidden="true" />
          {metrics.totalDurationMs >= 1000
            ? `${(metrics.totalDurationMs / 1000).toFixed(2)} s`
            : `${metrics.totalDurationMs.toFixed(0)} ms`}
        </span>

        <span style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
          <Zap size={12} color="#22d3ee" aria-hidden="true" />
          cache: {metrics.cachedCount} node{metrics.cachedCount === 1 ? "" : "s"} reused
        </span>

        {indexSummary && (
          <span style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
            <Database
              size={12}
              color={
                indexSummary === "fresh"
                  ? "#34d399"
                  : indexSummary === "stale" || indexSummary === "legacy"
                  ? "#fde047"
                  : "#f87171"
              }
              aria-hidden="true"
            />
            index: {indexSummary}
          </span>
        )}

        {traceHydration === "running_unstreamed" && (
          <Badge tone="warning">Polling (stream paused)</Badge>
        )}
        {traceHydration === "unavailable" && (
          <Badge tone="neutral">Trace unavailable (404)</Badge>
        )}
      </div>

      {/* Tabs: Answer, Sources, Trace (Decision L2) */}
      <div
        role="tablist"
        aria-label="Run output sections"
        style={{ display: "flex", borderBottom: "1px solid #334155", backgroundColor: "#0f172a" }}
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "answer"}
          onClick={() => setActiveTab("answer")}
          style={{
            flex: 1,
            padding: "8px 0",
            fontSize: "12px",
            fontWeight: 500,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: "4px",
            border: "none",
            backgroundColor: activeTab === "answer" ? "#1e293b" : "transparent",
            color: activeTab === "answer" ? "#38bdf8" : "#94a3b8",
            borderBottom: activeTab === "answer" ? "2px solid #38bdf8" : "2px solid transparent",
            cursor: "pointer",
          }}
        >
          <MessageSquare size={14} aria-hidden="true" />
          {graphMode === "ingestion"
            ? `Activity${ingestionRuns.length > 0 ? ` (${ingestionRuns.length})` : ""}`
            : `Chat${chatTurns.length > 0 ? ` (${chatTurns.length})` : ""}`}
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "sources"}
          onClick={() => setActiveTab("sources")}
          style={{
            flex: 1,
            padding: "8px 0",
            fontSize: "12px",
            fontWeight: 500,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: "4px",
            border: "none",
            backgroundColor: activeTab === "sources" ? "#1e293b" : "transparent",
            color: activeTab === "sources" ? "#38bdf8" : "#94a3b8",
            borderBottom: activeTab === "sources" ? "2px solid #38bdf8" : "2px solid transparent",
            cursor: "pointer",
          }}
        >
          <FileText size={14} aria-hidden="true" />
          Sources ({sources.length})
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "trace"}
          onClick={() => setActiveTab("trace")}
          style={{
            flex: 1,
            padding: "8px 0",
            fontSize: "12px",
            fontWeight: 500,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: "4px",
            border: "none",
            backgroundColor: activeTab === "trace" ? "#1e293b" : "transparent",
            color: activeTab === "trace" ? "#38bdf8" : "#94a3b8",
            borderBottom: activeTab === "trace" ? "2px solid #38bdf8" : "2px solid transparent",
            cursor: "pointer",
          }}
        >
          <Activity size={14} aria-hidden="true" />
          Trace ({nodeRuns.length})
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "compare"}
          onClick={() => setActiveTab("compare")}
          style={{
            flex: 1,
            padding: "8px 0",
            fontSize: "12px",
            fontWeight: 500,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: "4px",
            border: "none",
            backgroundColor: activeTab === "compare" ? "#1e293b" : "transparent",
            color: activeTab === "compare" ? "#38bdf8" : "#94a3b8",
            borderBottom: activeTab === "compare" ? "2px solid #38bdf8" : "2px solid transparent",
            cursor: "pointer",
          }}
        >
          <GitCompare size={14} aria-hidden="true" />
          Compare
        </button>
      </div>

      {/* Main Tab Content */}
      <div
        ref={scrollContainerRef}
        onScroll={() => {
          const el = scrollContainerRef.current;
          if (!el) return;
          isNearBottomRef.current = el.scrollTop + el.clientHeight >= el.scrollHeight - 72;
        }}
        style={{ flex: 1, overflowY: "auto", padding: "14px", userSelect: "text" }}
      >
        {showMismatchReindexCta && (
          <div
            role="alert"
            style={{
              marginBottom: "12px",
              padding: "10px 12px",
              backgroundColor: "rgba(153, 27, 27, 0.32)",
              border: "1px solid rgba(239, 68, 68, 0.55)",
              borderRadius: "8px",
              display: "flex",
              flexDirection: "column",
              gap: "8px",
              fontSize: "12px",
              color: "#fecaca",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: "6px", fontWeight: 600 }}>
              <AlertCircle size={14} aria-hidden="true" />
              Embedding fingerprint mismatch with existing index
            </div>
            <div style={{ color: "#cbd5e1", fontSize: "11px" }}>
              Your query embedder differs from the stored LanceDB index. Re-index documents or align
              the embedder model and dimension.
            </div>
            {onSwitchToIngestionAndReindex && (
              <button
                type="button"
                onClick={onSwitchToIngestionAndReindex}
                style={{
                  alignSelf: "flex-start",
                  padding: "5px 10px",
                  backgroundColor: "#2563eb",
                  color: "#ffffff",
                  border: "none",
                  borderRadius: "5px",
                  fontSize: "11px",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Switch to Ingestion & Re-index
              </button>
            )}
          </div>
        )}

        {launchStatusNote && (
          <div
            role="alert"
            style={{
              marginBottom: "10px",
              padding: "8px 10px",
              backgroundColor: "rgba(239, 68, 68, 0.14)",
              border: "1px solid rgba(239, 68, 68, 0.45)",
              borderRadius: "6px",
              fontSize: "11px",
              color: "#fecaca",
            }}
          >
            {launchStatusNote}
          </div>
        )}

        {activeRunNotice && (
          <div
            style={{
              marginBottom: "10px",
              padding: "8px 10px",
              backgroundColor: "rgba(56, 189, 248, 0.12)",
              border: "1px solid rgba(56, 189, 248, 0.35)",
              borderRadius: "6px",
              fontSize: "11px",
              color: "#bae6fd",
            }}
          >
            {activeRunNotice}
          </div>
        )}

        {graphMode === "query" && isIngestionUpdating && (
          <div
            style={{
              marginBottom: "10px",
              padding: "8px 10px",
              backgroundColor: "rgba(245, 158, 11, 0.12)",
              border: "1px solid rgba(245, 158, 11, 0.4)",
              borderRadius: "6px",
              fontSize: "11px",
              color: "#fde68a",
              display: "flex",
              alignItems: "center",
              gap: "6px",
            }}
          >
            <Database size={12} color="#f59e0b" aria-hidden="true" />
            Ingestion is updating the vector index in the background; query results may reflect partial writes.
          </div>
        )}

        {activeTab === "answer" && graphMode === "ingestion" && (
          <div style={{ display: "flex", flexDirection: "column", gap: "12px", minHeight: "100%" }}>
            {ingestionRuns.length > 0 && (
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "8px",
                }}
              >
                <span
                  style={{
                    fontSize: "11px",
                    fontWeight: 700,
                    color: "#94a3b8",
                    textTransform: "uppercase",
                    letterSpacing: "0.03em",
                  }}
                >
                  Ingestion Activity
                </span>
                {onClearChat && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={onClearChat}
                    title="Clear completed ingestion records"
                    style={{ height: "24px", padding: "0 8px", fontSize: "11px" }}
                  >
                    <Trash2 size={11} aria-hidden="true" />
                    Clear history
                  </Button>
                )}
              </div>
            )}

            {ingestionRuns.length === 0 ? (
              <div
                style={{
                  margin: "auto 0",
                  padding: "20px 16px",
                  backgroundColor: "#0f172a",
                  border: "1px dashed #334155",
                  borderRadius: "10px",
                  textAlign: "center",
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                  gap: "10px",
                }}
              >
                <Database size={20} color="#38bdf8" aria-hidden="true" />
                <div style={{ fontSize: "13px", fontWeight: 600, color: "#f8fafc" }}>
                  Ready to ingest documents
                </div>
                <div style={{ fontSize: "12px", color: "#94a3b8", lineHeight: 1.5 }}>
                  Run your ingestion pipeline to load, chunk, embed, and store vectors in LanceDB.
                </div>
                {onRunIngestion && (
                  <Button variant="success" size="md" onClick={() => onRunIngestion(false)} disabled={isRunning}>
                    <Play size={13} fill="#ffffff" aria-hidden="true" />
                    Run Ingestion Pipeline
                  </Button>
                )}
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                {ingestionRuns.map((rec) => (
                  <div
                    key={rec.runId}
                    style={{
                      padding: "10px 12px",
                      backgroundColor: "#0f172a",
                      border: `1px solid ${
                        rec.status === "error"
                          ? "rgba(239, 68, 68, 0.55)"
                          : rec.status === "running" || rec.status === "cancelling"
                          ? "rgba(245, 158, 11, 0.5)"
                          : "#334155"
                      }`,
                      borderRadius: "8px",
                      display: "flex",
                      flexDirection: "column",
                      gap: "6px",
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: "8px",
                      }}
                    >
                      <span style={{ fontSize: "12px", fontWeight: 600, color: "#f8fafc" }}>
                        {rec.workflowName || "Ingestion Flow"}
                      </span>
                      <Badge
                        tone={
                          rec.status === "done"
                            ? "success"
                            : rec.status === "error"
                            ? "danger"
                            : rec.status === "running" || rec.status === "cancelling"
                            ? "warning"
                            : "neutral"
                        }
                      >
                        {rec.status === "cancelling"
                          ? "Cancelling..."
                          : rec.status === "running"
                          ? "Running"
                          : rec.status === "done"
                          ? "Completed"
                          : rec.status === "cancelled"
                          ? "Cancelled"
                          : "Error"}
                      </Badge>
                    </div>
                    <div style={{ fontSize: "11px", color: "#94a3b8", display: "flex", gap: "10px", flexWrap: "wrap" }}>
                      <span>{rec.nodeCount} node(s)</span>
                      {typeof rec.durationMs === "number" && (
                        <span>
                          {rec.durationMs >= 1000
                            ? `${(rec.durationMs / 1000).toFixed(2)}s`
                            : `${rec.durationMs.toFixed(0)}ms`}
                        </span>
                      )}
                      {rec.summary && <span style={{ color: "#34d399" }}>{rec.summary}</span>}
                    </div>
                    {rec.error && (
                      <div style={{ fontSize: "11px", color: "#fca5a5" }}>{rec.error}</div>
                    )}
                  </div>
                ))}
                <div ref={chatEndRef} />
              </div>
            )}
          </div>
        )}

        {activeTab === "answer" && graphMode === "query" && (
          <div style={{ display: "flex", flexDirection: "column", gap: "12px", minHeight: "100%" }}>
            {chatTurns.length > 0 && (
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "8px",
                }}
              >
                <span
                  style={{
                    fontSize: "11px",
                    fontWeight: 700,
                    color: "#94a3b8",
                    textTransform: "uppercase",
                    letterSpacing: "0.03em",
                  }}
                >
                  Conversation
                </span>
                {onClearChat && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={onClearChat}
                    title="Clear conversation history"
                    style={{ height: "24px", padding: "0 8px", fontSize: "11px" }}
                  >
                    <Trash2 size={11} aria-hidden="true" />
                    Clear chat
                  </Button>
                )}
              </div>
            )}

            {chatTurns.length === 0 ? (
              <div
                style={{
                  margin: "auto 0",
                  padding: "20px 16px",
                  backgroundColor: "#0f172a",
                  border: `1px dashed ${promptBanner ? "#38bdf8" : "#334155"}`,
                  borderRadius: "10px",
                  textAlign: "center",
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                  gap: "8px",
                }}
              >
                <Sparkles size={20} color="#38bdf8" aria-hidden="true" />
                <div style={{ fontSize: "13px", fontWeight: 600, color: "#f8fafc" }}>
                  Ask a question about your documents
                </div>
                <div style={{ fontSize: "12px", color: "#94a3b8", lineHeight: 1.5 }}>
                  {promptBanner || (
                    <>
                      Type a message below and press <strong>Enter</strong> to stream answers from your
                      pipeline.
                    </>
                  )}
                </div>
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
                {chatTurns.map((turn, idx) => (
                  <ChatTurnItem
                    key={turn.runId}
                    turn={turn}
                    isLatest={idx === chatTurns.length - 1}
                    isBeingEdited={editingTurnRunId === turn.runId}
                    isCopied={copiedTurnId === turn.runId}
                    disableActions={isRunning || isComparing}
                    onOpenSources={handleOpenSourcesTab}
                    onRerun={handleRerunTurn}
                    onEditInComposer={handleReuseQueryInComposer}
                    onCopyAnswer={handleCopyAnswer}
                  />
                ))}
                <div ref={chatEndRef} />
              </div>
            )}
          </div>
        )}

        {activeTab === "sources" && (
          <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
            <div
              style={{
                fontSize: "11px",
                fontWeight: 700,
                color: "#94a3b8",
                textTransform: "uppercase",
              }}
            >
              Retrieved Context Chunks
            </div>
            {sources.length === 0 ? (
              <div style={{ fontSize: "12px", color: "#94a3b8", fontStyle: "italic" }}>
                No chunks retrieved in this run.
              </div>
            ) : (
              sources.map((src, i) => {
                const citation = extractSourceCitation(src);
                return (
                  <div
                    key={src.chunk_id || src.id || `src-${i}`}
                    style={{
                      padding: "10px",
                      backgroundColor: "#0f172a",
                      border: "1px solid #334155",
                      borderRadius: "6px",
                      display: "flex",
                      flexDirection: "column",
                      gap: "6px",
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        gap: "8px",
                        flexWrap: "wrap",
                      }}
                    >
                      <span style={{ fontSize: "12px", fontWeight: 600, color: "#38bdf8" }}>
                        [{i + 1}] {src.asset_id || src.id || "Document"}
                      </span>
                      <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                        {citation?.page !== undefined && (
                          <span
                            style={{
                              fontSize: "10px",
                              color: "#cbd5e1",
                              backgroundColor: "#1e293b",
                              padding: "1px 5px",
                              borderRadius: "4px",
                            }}
                          >
                            Page {citation.page}
                          </span>
                        )}
                        {citation?.startChar !== undefined && citation?.endChar !== undefined && (
                          <span
                            style={{
                              fontSize: "10px",
                              color: "#93c5fd",
                              backgroundColor: "#1e293b",
                              padding: "1px 5px",
                              borderRadius: "4px",
                              fontFamily: "monospace",
                            }}
                          >
                            chars {citation.startChar}–{citation.endChar}
                            {citation.spanCount && citation.spanCount > 1
                              ? ` (${citation.spanCount} spans)`
                              : ""}
                          </span>
                        )}
                        {typeof src._distance === "number" && (
                          <span style={{ fontSize: "10px", color: "#10b981", fontWeight: 600 }}>
                            score: {(1 - src._distance).toFixed(2)}
                          </span>
                        )}
                      </div>
                    </div>
                    <div style={{ fontSize: "12px", color: "#cbd5e1" }}>
                      {formatSourceText(src)}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        )}

        {activeTab === "trace" && (
          <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "8px",
                flexWrap: "wrap",
              }}
            >
              <div
                style={{
                  fontSize: "11px",
                  fontWeight: 700,
                  color: "#94a3b8",
                  textTransform: "uppercase",
                }}
              >
                Node Execution Traces (NODE_RUN)
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                <label
                  style={{
                    fontSize: "10px",
                    color: "#94a3b8",
                    display: "flex",
                    alignItems: "center",
                    gap: "4px",
                  }}
                >
                  Keep latest
                  <input
                    type="number"
                    min={0}
                    max={500}
                    value={purgeKeepLatest}
                    onChange={(e) => {
                      const val = Number.parseInt(e.target.value, 10);
                      setPurgeKeepLatest(Number.isNaN(val) ? 0 : Math.max(0, val));
                      setPurgePreview(null);
                    }}
                    style={{
                      width: "46px",
                      padding: "2px 4px",
                      fontSize: "10px",
                      borderRadius: "4px",
                      border: "1px solid #334155",
                      backgroundColor: "#0f172a",
                      color: "#e2e8f0",
                    }}
                  />
                </label>
                <button
                  type="button"
                  disabled={purgeBusy || isRunning}
                  onClick={() => {
                    setPurgeBusy(true);
                    setPurgeNotice(null);
                    purgeRuns({ dry_run: true, keep_latest: purgeKeepLatest })
                      .then((res) => setPurgePreview(res))
                      .catch((err) =>
                        setPurgeNotice(
                          err instanceof Error ? err.message : "Failed to preview run purge."
                        )
                      )
                      .finally(() => setPurgeBusy(false));
                  }}
                  style={{
                    padding: "3px 8px",
                    borderRadius: "4px",
                    border: "1px solid #475569",
                    backgroundColor: "#1e293b",
                    color: "#cbd5e1",
                    fontSize: "10px",
                    fontWeight: 600,
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "4px",
                    cursor: purgeBusy || isRunning ? "not-allowed" : "pointer",
                  }}
                >
                  <Trash2 size={11} aria-hidden="true" />
                  Preview Purge
                </button>
              </div>
            </div>

            {purgePreview && (
              <div
                role="region"
                aria-label="Run purge dry-run confirmation"
                style={{
                  padding: "8px 10px",
                  borderRadius: "6px",
                  border: "1px solid rgba(245, 158, 11, 0.45)",
                  backgroundColor: "rgba(120, 53, 15, 0.25)",
                  fontSize: "11px",
                  color: "#fde68a",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "8px",
                  flexWrap: "wrap",
                }}
              >
                <span>
                  {purgePreview.candidate_count === 0
                    ? "No stored older runs match this purge filter."
                    : `Dry run: ${purgePreview.candidate_count} run(s) (${purgePreview.node_run_count} traces, ~${Math.max(
                        1,
                        Math.round(purgePreview.estimated_bytes / 1024)
                      )} KB) ready to remove.`}
                </span>
                <div style={{ display: "flex", gap: "6px" }}>
                  {purgePreview.candidate_count > 0 && (
                    <button
                      type="button"
                      disabled={purgeBusy}
                      onClick={() => {
                        setPurgeBusy(true);
                        purgeRuns({ dry_run: false, keep_latest: purgeKeepLatest })
                          .then((res) => {
                            setPurgePreview(null);
                            setPurgeNotice(`Purged ${res.deleted_count} historical run(s).`);
                          })
                          .catch((err) =>
                            setPurgeNotice(
                              err instanceof Error ? err.message : "Failed to purge runs."
                            )
                          )
                          .finally(() => setPurgeBusy(false));
                      }}
                      style={{
                        padding: "3px 8px",
                        borderRadius: "4px",
                        border: "none",
                        backgroundColor: "#dc2626",
                        color: "#ffffff",
                        fontSize: "10px",
                        fontWeight: 600,
                        cursor: "pointer",
                      }}
                    >
                      Confirm Delete
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setPurgePreview(null)}
                    style={{
                      padding: "3px 8px",
                      borderRadius: "4px",
                      border: "1px solid #475569",
                      backgroundColor: "transparent",
                      color: "#cbd5e1",
                      fontSize: "10px",
                      cursor: "pointer",
                    }}
                  >
                    Dismiss
                  </button>
                </div>
              </div>
            )}

            {purgeNotice && (
              <div style={{ fontSize: "11px", color: "#94a3b8" }}>{purgeNotice}</div>
            )}

            {nodeRuns.length === 0 ? (
              <div style={{ fontSize: "12px", color: "#94a3b8", fontStyle: "italic" }}>
                No trace data available. Run the pipeline first.
              </div>
            ) : (
              nodeRuns.map((nr, nrIdx) => {
                const isFocused = focusedTraceNodeId === nr.node_id;
                const isSkipped =
                  nodeRunStates[nr.node_id]?.status === "skipped" ||
                  Boolean(parseNodeRunOutputs(nr.outputs)?.__skipped__);
                const isCached = !nr.error && !isSkipped && Boolean(nr.cache_hit);
                const iterNum = typeof nr.iteration === "number" ? nr.iteration : 1;
                const canRerunFromHere =
                  !isRunning &&
                  !isComparing &&
                  (currentNodeIdSet.size === 0 || currentNodeIdSet.has(nr.node_id));

                return (
                  <div
                    key={nr.id || `${nr.node_id}:${iterNum}:${nrIdx}`}
                    ref={(el) => {
                      traceCardRefs.current[nr.node_id] = el;
                    }}
                    style={{
                      padding: "10px",
                      backgroundColor: "#0f172a",
                      border: isFocused ? "1px solid #38bdf8" : "1px solid #334155",
                      boxShadow: isFocused ? "0 0 0 1px rgba(56, 189, 248, 0.35)" : "none",
                      borderRadius: "6px",
                      display: "flex",
                      flexDirection: "column",
                      gap: "6px",
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        gap: "6px",
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                        {nr.error ? (
                          <AlertCircle size={14} color="#ef4444" aria-hidden="true" />
                        ) : isSkipped ? (
                          <ArrowRight size={14} color="#64748b" aria-hidden="true" />
                        ) : isCached ? (
                          <Zap size={14} color="#22d3ee" aria-hidden="true" />
                        ) : (
                          <CheckCircle2 size={14} color="#22c55e" aria-hidden="true" />
                        )}
                        <span style={{ fontWeight: 600, fontSize: "13px" }}>{nr.node_id}</span>
                        {isSkipped && (
                          <span
                            style={{
                              fontSize: "10px",
                              padding: "1px 6px",
                              borderRadius: "4px",
                              backgroundColor: "#1e293b",
                              color: "#94a3b8",
                              fontWeight: 600,
                            }}
                          >
                            skipped
                          </span>
                        )}
                        {iterNum > 1 && (
                          <span
                            style={{
                              fontSize: "10px",
                              padding: "1px 6px",
                              borderRadius: "4px",
                              backgroundColor: "#312e81",
                              color: "#c7d2fe",
                              fontWeight: 600,
                            }}
                          >
                            iter #{iterNum}
                          </span>
                        )}
                        {isCached && (
                          <span
                            style={{
                              fontSize: "10px",
                              padding: "1px 6px",
                              borderRadius: "4px",
                              backgroundColor: "#083344",
                              color: "#67e8f9",
                              fontWeight: 600,
                            }}
                          >
                            cached
                            {typeof nr.original_duration_ms === "number" &&
                            nr.original_duration_ms > 0
                              ? ` (orig ${nr.original_duration_ms.toFixed(1)} ms)`
                              : ""}
                          </span>
                        )}
                      </div>

                      <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                        <span
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: "4px",
                            fontSize: "11px",
                            color: "#94a3b8",
                          }}
                        >
                          <Clock size={12} aria-hidden="true" />
                          {typeof nr.duration_ms === "number"
                            ? `${nr.duration_ms.toFixed(1)} ms`
                            : "-"}
                        </span>

                        {canRerunFromHere && (
                          <button
                            type="button"
                            onClick={() =>
                              onSendQuery(activeQueryForRerun, { fromNodeId: nr.node_id })
                            }
                            title={`Re-run starting from ${nr.node_id} (reuses cached upstream nodes)`}
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: "3px",
                              padding: "3px 7px",
                              backgroundColor: "#1e293b",
                              border: "1px solid #334155",
                              borderRadius: "4px",
                              color: "#38bdf8",
                              fontSize: "10px",
                              fontWeight: 600,
                              cursor: "pointer",
                            }}
                          >
                            <RotateCcw size={10} aria-hidden="true" />
                            Re-run
                          </button>
                        )}
                      </div>
                    </div>

                    {nr.inputs && (
                      <div
                        style={{
                          fontSize: "11px",
                          color: "#94a3b8",
                          fontFamily: "monospace",
                          wordBreak: "break-word",
                        }}
                      >
                        in: {typeof nr.inputs === "string" ? nr.inputs : JSON.stringify(nr.inputs)}
                      </div>
                    )}
                    {nr.outputs && (
                      <div
                        style={{
                          fontSize: "11px",
                          color: "#38bdf8",
                          fontFamily: "monospace",
                          wordBreak: "break-word",
                        }}
                      >
                        out:{" "}
                        {typeof nr.outputs === "string" ? nr.outputs : JSON.stringify(nr.outputs)}
                      </div>
                    )}
                    {nr.error && (
                      <div style={{ fontSize: "11px", color: "#f87171", wordBreak: "break-word" }}>
                        error: {nr.error}
                      </div>
                    )}
                  </div>
                );
              })
            )}

            {events.length > 0 && (
              <div style={{ marginTop: "12px", display: "flex", flexDirection: "column", gap: "8px" }}>
                <div
                  style={{
                    fontSize: "11px",
                    fontWeight: 700,
                    color: "#94a3b8",
                    textTransform: "uppercase",
                  }}
                >
                  Live Event Stream ({events.length})
                </div>
                <div
                  style={{
                    backgroundColor: "#0f172a",
                    border: "1px solid #334155",
                    borderRadius: "6px",
                    padding: "8px",
                    maxHeight: "180px",
                    overflowY: "auto",
                    fontFamily: "monospace",
                    fontSize: "10px",
                    display: "flex",
                    flexDirection: "column",
                    gap: "4px",
                  }}
                >
                  {events.map((ev, i) => (
                    <div
                      key={`${ev.timestamp}-${ev.type}-${ev.node_id ?? "graph"}-${i}`}
                      style={{ color: ev.type === "error" ? "#f87171" : "#cbd5e1" }}
                    >
                      <span style={{ color: "#38bdf8" }}>[{ev.type}]</span>{" "}
                      {ev.node_id ? `node:${ev.node_id} ` : ""}
                      {ev.data
                        ? typeof ev.data === "string"
                          ? ev.data
                          : JSON.stringify(ev.data)
                        : ""}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {activeTab === "compare" && (
          <Suspense fallback={null}>
            <CompareTab
              graph={graph}
              manifests={manifests}
              workflowId={workflowId}
              queryText={activeQueryForRerun}
              compareTriggerSeq={compareTriggerSeq}
              onComparingChange={setIsComparing}
              isPrimaryQueryBusy={isRunning}
              onCompareStarted={onCompareStarted}
              onCompareProgress={onCompareProgress}
              onCompareCancelling={onCompareCancelling}
              onCompareSettled={onCompareSettled}
              initialState={compareSessionState}
              onStateChange={onCompareSessionStateChange}
            />
          </Suspense>
        )}
      </div>

      {/* Input / Chat Composer or Ingestion Footer at Bottom */}
      {graphMode === "ingestion" && activeTab !== "compare" ? (
        <div
          style={{
            padding: "10px 12px 12px",
            borderTop: "1px solid #334155",
            backgroundColor: "#0f172a",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "8px",
          }}
        >
          <span style={{ fontSize: "11px", color: "#94a3b8" }}>
            {isCancelling
              ? "Cancelling ingestion run..."
              : isRunning
              ? "Ingestion pipeline running..."
              : "Run ingestion pipeline to index documents."}
          </span>
          {isRunning && onCancelRun ? (
            <Button
              variant="destructive"
              size="md"
              disabled={isCancelling}
              onClick={onCancelRun}
              title="Cancel running ingestion pipeline"
            >
              <Square size={12} fill="#ffffff" aria-hidden="true" />
              {isCancelling ? "Cancelling..." : "Cancel Ingestion"}
            </Button>
          ) : (
            <Button
              variant="success"
              size="md"
              onClick={() => onRunIngestion?.(false)}
              disabled={isRunning || !onRunIngestion}
            >
              <Play size={13} fill="#ffffff" aria-hidden="true" />
              Run Ingestion
            </Button>
          )}
        </div>
      ) : (
      <form
        onSubmit={handleSend}
        style={{
          padding: "10px 12px 12px",
          borderTop: "1px solid #334155",
          backgroundColor: "#0f172a",
          display: "flex",
          flexDirection: "column",
          gap: "6px",
        }}
      >
        {editingTurn && activeTab !== "compare" && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "8px",
              padding: "4px 8px",
              borderRadius: "6px",
              backgroundColor: "rgba(56, 189, 248, 0.12)",
              border: "1px solid rgba(56, 189, 248, 0.35)",
              fontSize: "11px",
              color: "#bae6fd",
            }}
          >
            <span
              style={{
                display: "flex",
                alignItems: "center",
                gap: "5px",
                minWidth: 0,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              <Pencil size={11} aria-hidden="true" />
              Editing query — submit to update &amp; rerun
            </span>
            <button
              type="button"
              onClick={handleCancelEditTurn}
              aria-label="Cancel editing query"
              title="Cancel edit (Esc)"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "3px",
                background: "none",
                border: "none",
                padding: "1px 4px",
                color: "#94a3b8",
                fontSize: "11px",
                cursor: "pointer",
                flexShrink: 0,
              }}
            >
              <X size={11} aria-hidden="true" />
              Cancel
            </button>
          </div>
        )}
        <div
          className="rs-chat-composer"
          style={{
            borderColor: editingTurn && activeTab !== "compare" ? "#38bdf8" : undefined,
          }}
        >
          <textarea
            ref={composerRef}
            rows={1}
            aria-label="Query input"
            placeholder={
              activeTab === "compare"
                ? "Compare query (A | B)... (Enter to run)"
                : editingTurn
                ? "Edit message... (Enter to update & rerun, Esc to cancel)"
                : "Message Ragshell... (Enter to send, Shift+Enter newline)"
            }
            value={inputQuery}
            onChange={(e) => {
              const target = e.target;
              setInputQuery(target.value);
              if (resizeRafRef.current !== null) {
                cancelAnimationFrame(resizeRafRef.current);
              }
              resizeRafRef.current = requestAnimationFrame(() => {
                resizeRafRef.current = null;
                target.style.height = "auto";
                target.style.height = `${Math.min(target.scrollHeight, 96)}px`;
              });
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape" && editingTurnRunId) {
                e.preventDefault();
                handleCancelEditTurn();
                return;
              }
              if (
                shouldSubmitChatComposerKey({
                  key: e.key,
                  shiftKey: e.shiftKey,
                  ctrlKey: e.ctrlKey,
                  metaKey: e.metaKey,
                  altKey: e.altKey,
                  isComposing: e.nativeEvent.isComposing,
                  keyCode: e.keyCode,
                  repeat: e.repeat,
                })
              ) {
                e.preventDefault();
                submitQuery();
              }
            }}
            disabled={isRunning || isComparing}
            className="rs-chat-textarea"
          />
          {isRunning && onCancelRun ? (
            <Button
              variant="destructive"
              size="icon"
              disabled={isCancelling}
              onClick={onCancelRun}
              aria-label={isCancelling ? "Cancelling pipeline" : "Cancel running pipeline"}
              title={isCancelling ? "Cancellation requested..." : "Cancel running pipeline"}
            >
              <Square size={13} fill="#ffffff" aria-hidden="true" />
            </Button>
          ) : (
            <Button
              type="submit"
              variant="primary"
              size="icon"
              aria-label={
                activeTab === "compare"
                  ? "Run A | B Compare"
                  : editingTurn
                  ? "Update message and rerun"
                  : "Send query"
              }
              title={
                activeTab === "compare"
                  ? "Run A | B Compare with this query"
                  : editingTurn
                  ? "Update message & rerun (Enter)"
                  : "Send message (Enter)"
              }
              disabled={isRunning || isComparing || !inputQuery.trim()}
            >
              <Send size={14} aria-hidden="true" />
            </Button>
          )}
        </div>
      </form>
      )}
    </div>
  );
});

RunView.displayName = "RunView";
