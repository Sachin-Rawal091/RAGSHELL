import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Database,
  ExternalLink,
  FileText,
  GitCompare,
  KeyRound,
  Loader2,
  MessageSquare,
  MessageSquarePlus,
  PanelLeft,
  PanelRight,
  PanelRightClose,
  Pencil,
  Play,
  RotateCcw,
  Sparkles,
  Square,
  Trash2,
  Workflow,
  X,
  Zap,
} from "lucide-react";
import type {
  ChatSessionSummary,
  ChatTurn,
  GraphMode,
  IndexRecord,
  IngestionRunRecord,
  NodeExecutionState,
  NodeRun,
  RunEvent,
  RunFlowSnapshot,
  RunFlowSnapshotNode,
  SourceRecord,
  TraceHydrationState,
} from "../types";
import {
  computeRunMetrics,
  isEmbeddingMismatchMessage,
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
import type { RunViewTab } from "../utils/sessionUtils";
import { Trace } from "./Trace";
import { PurgeRunsDrawer } from "./PurgeRunsDrawer";
import { MarkdownText } from "./MarkdownText";
import { ChatSessionSidebar } from "./ChatSessionSidebar";

const STARTER_PROMPTS = [
  "Summarize the main concepts in my documents",
  "What are the key policy rules or thresholds?",
  "List the indexed sources and their focus",
];

interface ChatTurnItemProps {
  turn: ChatTurn;
  isLatest: boolean;
  isSelected?: boolean;
  isBeingEdited: boolean;
  isCopied: boolean;
  disableActions: boolean;
  sources: SourceRecord[];
  onOpenSources: () => void;
  onSelectTurn?: (turn: ChatTurn) => void;
  onRerun: (turn: ChatTurn) => void;
  onEditInComposer: (turn: ChatTurn) => void;
  onCopyAnswer: (turnId: string, answer: string) => void;
}

const ChatTurnItem = memo<ChatTurnItemProps>(
  ({
    turn,
    isLatest,
    isSelected = false,
    isBeingEdited,
    isCopied,
    disableActions,
    sources,
    onOpenSources,
    onSelectTurn,
    onRerun,
    onEditInComposer,
    onCopyAnswer,
  }) => {
    const isError = turn.status === "error";
    const isCancelled = turn.status === "cancelled";
    const isInterrupted = turn.status === "interrupted";
    const isStreamingTurn = turn.status === "streaming";
    const latestCitations = isLatest && sources.length > 0 ? sources.slice(0, 4) : [];

    return (
      <div
        className={`rs-chat-turn${isSelected ? " is-selected" : ""}${isLatest ? " is-latest" : ""}`}
      >
        {turn.query.trim() && (
          <div className="rs-chat-turn-user-row">
            <div
              className={`rs-chat-bubble-user${isBeingEdited ? " is-editing" : ""}`}
            >
              <span className="rs-chat-user-dot" aria-hidden="true" />
              <span className="rs-chat-user-text">{turn.query}</span>
            </div>
          </div>
        )}

        <div className="rs-chat-turn-assistant-row">
          <div
            className={`rs-chat-bubble-assistant${
              isError ? " is-error" : isStreamingTurn ? " is-streaming" : ""
            }`}
          >
            <div
              className="rs-chat-assistant-head"
              onClick={onSelectTurn && !isStreamingTurn ? () => onSelectTurn(turn) : undefined}
              style={onSelectTurn && !isStreamingTurn ? { cursor: "pointer" } : undefined}
              title={onSelectTurn && !isStreamingTurn ? "Inspect Sources & Trace for this turn" : undefined}
            >
              <div className="rs-chat-assistant-brand">
                <span
                  className={`rs-chat-brand-icon${
                    isStreamingTurn ? " is-streaming" : ""
                  }`}
                  aria-hidden="true"
                >
                  {isStreamingTurn ? (
                    <Loader2 size={12} className="ragshell-spin" />
                  ) : (
                    <Sparkles size={12} />
                  )}
                </span>
                <span className="rs-chat-assistant-name">Ragshell</span>
                {!isStreamingTurn && typeof turn.durationMs === "number" && (
                  <span className="rs-chat-meta-mono">
                    {turn.durationMs >= 1000
                      ? `${(turn.durationMs / 1000).toFixed(2)}s`
                      : `${turn.durationMs.toFixed(0)}ms`}
                  </span>
                )}
                {!isStreamingTurn &&
                  typeof turn.cachedCount === "number" &&
                  turn.cachedCount > 0 && (
                    <span className="rs-theme-badge rs-theme-badge-info">
                      <Zap size={10} aria-hidden="true" />
                      {turn.cachedCount} cached
                    </span>
                  )}
              </div>

              <div className="rs-chat-assistant-badges">
                {isStreamingTurn && (
                  <span className="rs-theme-badge rs-theme-badge-warning">
                    Streaming...
                  </span>
                )}
                {isError && (
                  <span className="rs-theme-badge rs-theme-badge-error">Error</span>
                )}
                {isCancelled && (
                  <span className="rs-theme-badge rs-theme-badge-warning">
                    Cancelled
                  </span>
                )}
                {isInterrupted && (
                  <span className="rs-theme-badge rs-theme-badge-warning">
                    Interrupted
                  </span>
                )}

                {!isStreamingTurn && turn.query.trim() && (
                  <div className="rs-chat-turn-actions" onClick={(e) => e.stopPropagation()}>
                    {!isError && !isCancelled && (
                      <button
                        type="button"
                        disabled={disableActions}
                        aria-label="Rerun query"
                        title={`Rerun "${turn.query}" (adds a new reply)`}
                        onClick={() => onRerun(turn)}
                        className="rs-chat-action-btn"
                      >
                        <RotateCcw size={11} aria-hidden="true" />
                        <span>Rerun</span>
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={disableActions}
                      aria-label={
                        isBeingEdited ? "Editing query" : "Edit query in composer"
                      }
                      title={
                        isBeingEdited
                          ? "Currently editing this query below"
                          : "Edit this query and rerun in place"
                      }
                      onClick={() => onEditInComposer(turn)}
                      className={`rs-chat-action-btn${
                        isBeingEdited ? " is-active" : ""
                      }`}
                    >
                      <Pencil size={11} aria-hidden="true" />
                      <span>{isBeingEdited ? "Editing" : "Edit"}</span>
                    </button>
                    {turn.answer && (
                      <button
                        type="button"
                        aria-label="Copy response"
                        title="Copy response"
                        onClick={() => onCopyAnswer(turn.runId, turn.answer)}
                        className={`rs-chat-action-btn${isCopied ? " is-copied" : ""}`}
                      >
                        {isCopied ? (
                          <>
                            <Check size={11} aria-hidden="true" />
                            <span>Copied</span>
                          </>
                        ) : (
                          <>
                            <Copy size={11} aria-hidden="true" />
                            <span>Copy</span>
                          </>
                        )}
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>

            {turn.answer ? (
              <div className="rs-chat-answer-text rs-chat-answer-md">
                <MarkdownText content={turn.answer} />
                {isStreamingTurn && (
                  <span className="rs-trace-cursor" aria-hidden="true" />
                )}
              </div>
            ) : isStreamingTurn ? (
              <div className="rs-chat-thinking">
                Thinking and running pipeline...
              </div>
            ) : null}

            {turn.error && (
              <div className="rs-chat-error-card" role="alert">
                <div className="rs-chat-error-text">
                  <AlertCircle size={14} aria-hidden="true" />
                  <span>{turn.error}</span>
                </div>
                {!isStreamingTurn && turn.query.trim() && (
                  <div className="rs-chat-error-actions">
                    <button
                      type="button"
                      disabled={disableActions}
                      aria-label="Retry query"
                      title={`Retry "${turn.query}"`}
                      onClick={() => onRerun(turn)}
                      className="rs-theme-btn rs-theme-btn-primary rs-theme-btn-sm"
                    >
                      <RotateCcw size={11} aria-hidden="true" />
                      <span>Retry</span>
                    </button>
                    <button
                      type="button"
                      disabled={disableActions}
                      onClick={() => onEditInComposer(turn)}
                      className="rs-theme-btn rs-theme-btn-outline rs-theme-btn-sm"
                    >
                      <Pencil size={11} aria-hidden="true" />
                      <span>Edit query</span>
                    </button>
                  </div>
                )}
              </div>
            )}

            {isCancelled && !turn.error && !isStreamingTurn && turn.query.trim() && (
              <div className="rs-chat-error-actions">
                <button
                  type="button"
                  disabled={disableActions}
                  aria-label="Retry query"
                  title={`Retry "${turn.query}"`}
                  onClick={() => onRerun(turn)}
                  className="rs-theme-btn rs-theme-btn-primary rs-theme-btn-sm"
                >
                  <RotateCcw size={11} aria-hidden="true" />
                  <span>Retry</span>
                </button>
              </div>
            )}

            {!isStreamingTurn &&
              (latestCitations.length > 0 ||
                (isLatest &&
                  typeof turn.sourcesCount === "number" &&
                  turn.sourcesCount > 0)) && (
                <div className="rs-chat-citation-row">
                  {latestCitations.length > 0 ? (
                    latestCitations.map((src, idx) => {
                      const citation = extractSourceCitation(src);
                      const score =
                        typeof src._distance === "number"
                          ? (1 - src._distance).toFixed(2)
                          : null;
                      return (
                        <button
                          key={src.chunk_id || src.id || `cite-${idx}`}
                          type="button"
                          onClick={onOpenSources}
                          className="rs-chat-citation-chip"
                          title="View retrieved source chunks"
                        >
                          <span className="rs-chat-citation-idx">[{idx + 1}]</span>
                          <span className="rs-chat-citation-name">
                            {src.asset_id || src.id || "source"}
                          </span>
                          {citation?.page !== undefined && (
                            <span className="rs-chat-citation-meta">
                              p.{citation.page}
                            </span>
                          )}
                          {score !== null && (
                            <span className="rs-chat-citation-meta">{score}</span>
                          )}
                        </button>
                      );
                    })
                  ) : (
                    <button
                      type="button"
                      onClick={onOpenSources}
                      className="rs-chat-citation-chip"
                    >
                      <span className="rs-chat-citation-idx">
                        {turn.sourcesCount} source
                        {turn.sourcesCount === 1 ? "" : "s"}
                      </span>
                    </button>
                  )}
                </div>
              )}
          </div>
        </div>
      </div>
    );
  }
);
ChatTurnItem.displayName = "ChatTurnItem";

export interface RunViewProps {
  layout?: "docked" | "full";
  workflowName?: string;
  onOpenProviders?: () => void;
  readyProviderCount?: number;
  onBackToBuilder: () => void;
  graphMode?: GraphMode;
  isRunning: boolean;
  isCancelling?: boolean;
  onSendQuery: (
    query: string,
    options?: {
      fromNodeId?: string;
      bypassCache?: boolean;
      replaceRunId?: string;
      replaceMessageId?: string;
    }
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
  activeTab?: RunViewTab;
  onTabChange?: (tab: RunViewTab) => void;
  onOpenCompare?: () => void;
  onSelectNodeInBuilder?: (nodeId: string) => void;
  chatSessions?: ChatSessionSummary[];
  activeChatSessionId?: string | null;
  chatSessionFilter?: "workflow" | "all";
  chatSidebarOpen?: boolean;
  chatInspectorOpen?: boolean;
  chatSessionsLoading?: boolean;
  chatSessionsError?: string | null;
  chatSessionsNextCursor?: string | null;
  chatSessionsLoadingMore?: boolean;
  chatMessagesHasMore?: boolean;
  chatMessagesLoadingMore?: boolean;
  selectedChatTurnRunId?: string | null;
  sourcesRunId?: string | null;
  traceMissingNotice?: string | null;
  onChatSessionFilterChange?: (next: "workflow" | "all") => void;
  onToggleChatSidebar?: () => void;
  onToggleChatInspector?: () => void;
  onSelectChatSession?: (sessionId: string) => void;
  onNewChatSession?: () => void;
  onRenameChatSession?: (sessionId: string, title: string) => Promise<void>;
  onDeleteChatSession?: (sessionId: string) => Promise<void>;
  onLoadMoreChatSessions?: () => void;
  onLoadEarlierChatMessages?: () => void;
  onSelectChatTurn?: (turn: ChatTurn) => void;
  onDismissChatSessionsError?: () => void;
}

export const RunView: React.FC<RunViewProps> = React.memo(({
  layout = "docked",
  workflowName,
  onOpenProviders,
  readyProviderCount,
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
  activeTab: controlledTab,
  onTabChange,
  onOpenCompare,
  onSelectNodeInBuilder,
  chatSessions,
  activeChatSessionId = null,
  chatSessionFilter = "workflow",
  chatSidebarOpen = false,
  chatInspectorOpen = true,
  chatSessionsLoading = false,
  chatSessionsError = null,
  chatSessionsNextCursor = null,
  chatSessionsLoadingMore = false,
  chatMessagesHasMore = false,
  chatMessagesLoadingMore = false,
  selectedChatTurnRunId = null,
  sourcesRunId = null,
  traceMissingNotice = null,
  onChatSessionFilterChange,
  onToggleChatSidebar,
  onToggleChatInspector,
  onSelectChatSession,
  onNewChatSession,
  onRenameChatSession,
  onDeleteChatSession,
  onLoadMoreChatSessions,
  onLoadEarlierChatMessages,
  onSelectChatTurn,
  onDismissChatSessionsError,
}) => {
  const isFull = layout === "full";
  const [internalTab, setInternalTab] = useState<RunViewTab>(
    controlledTab ?? (isFull ? "trace" : "answer")
  );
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
  const [purgeOpen, setPurgeOpen] = useState(false);

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const chatEndRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const isNearBottomRef = useRef<boolean>(true);
  const lastFocusSeqRef = useRef<number>(composerFocusSeq);
  const resizeRafRef = useRef<number | null>(null);

  useEffect(() => {
    if ((isFull || activeTab === "answer") && isNearBottomRef.current) {
      chatEndRef.current?.scrollIntoView({
        behavior: isRunning ? "auto" : "smooth",
        block: "end",
      });
    }
  }, [isFull, activeTab, chatTurns, ingestionRuns, isRunning]);

  useEffect(() => {
    if (
      graphMode === "query" &&
      (isFull || activeTab === "answer") &&
      chatTurns.length === 0 &&
      !isRunning
    ) {
      composerRef.current?.focus();
    }
  }, [graphMode, isFull, activeTab, chatTurns.length, isRunning]);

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
    return () => {
      if (resizeRafRef.current !== null) {
        cancelAnimationFrame(resizeRafRef.current);
      }
    };
  }, []);

  const metrics = useMemo(
    () => computeRunMetrics(nodeRuns, events),
    [nodeRuns, events]
  );

  const indexSummary = useMemo(() => summarizeIndexStatus(indices), [indices]);

  const showMismatchReindexCta = useMemo(() => {
    if (isEmbeddingMismatchMessage(streamingAnswer)) return true;
    return nodeRuns.some((nr) => isEmbeddingMismatchMessage(nr.error));
  }, [streamingAnswer, nodeRuns]);

  const nodeLabels = useMemo(() => {
    const map: Record<string, string> = {};
    for (const n of activePreviewNodes) {
      map[n.id] = n.label || n.id;
    }
    if (runSnapshot?.nodes) {
      for (const n of runSnapshot.nodes) {
        map[n.id] = n.label || n.id;
      }
    }
    return map;
  }, [activePreviewNodes, runSnapshot]);

  const latestTurn = chatTurns.length > 0 ? chatTurns[chatTurns.length - 1] : null;
  const latestTurnQuery = latestTurn?.query ?? "";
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
    if (isRunning) return;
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
    onSendQuery(decision.queryText, {
      replaceRunId: decision.replaceRunId,
      replaceMessageId: editingTurn?.messageId,
    });
  };

  const handleSend = (e: React.FormEvent) => {
    e.preventDefault();
    submitQuery();
  };

  const triggerActiveQuery = (bypassCache: boolean) => {
    if (!activeQueryForRerun || isRunning) return;
    isNearBottomRef.current = true;
    const replaceRunId = editingTurn?.runId;
    const replaceMessageId = editingTurn?.messageId;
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
      replaceRunId,
      replaceMessageId,
    });
  };

  const chatTurnsRef = useRef(chatTurns);
  chatTurnsRef.current = chatTurns;
  const isRunningRef = useRef(isRunning);
  isRunningRef.current = isRunning;
  const editingTurnRunIdRef = useRef(editingTurnRunId);
  editingTurnRunIdRef.current = editingTurnRunId;

  const handleOpenSourcesTab = useCallback(() => setActiveTab("sources"), [setActiveTab]);

  const handleRerunTurn = useCallback(
    (turn: ChatTurn) => {
      const trimmed = turn.query.trim();
      if (!trimmed || isRunningRef.current) return;
      isNearBottomRef.current = true;
      if (editingTurnRunIdRef.current === turn.runId) {
        setEditingTurnRunId(null);
      }
      // Rerun appends a new message by default so previous answers remain comparable
      onSendQuery(trimmed, { bypassCache: true });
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

  const handleReuseQueryInComposer = useCallback(
    (turn: ChatTurn) => {
      setEditingTurnRunId(turn.runId);
      setInputQuery(turn.query);
      if (!isFull) {
        setActiveTab("answer");
      }
      requestAnimationFrame(() => {
        if (composerRef.current) {
          composerRef.current.focus();
          composerRef.current.style.height = "auto";
          composerRef.current.style.height = `${Math.min(composerRef.current.scrollHeight, 120)}px`;
        }
      });
    },
    [isFull, setActiveTab, setInputQuery]
  );

  const handleApplyStarterPrompt = (prompt: string) => {
    setInputQuery(prompt);
    requestAnimationFrame(() => {
      composerRef.current?.focus();
    });
  };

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
    setActiveTab("trace");
  };

  const handleRetryTraceNode = useCallback(
    (nodeId: string) => {
      if (isRunning) return;
      if (graphMode === "ingestion") {
        onSendQuery("", { fromNodeId: nodeId });
        return;
      }
      if (!activeQueryForRerun) {
        composerRef.current?.focus();
        return;
      }
      onSendQuery(activeQueryForRerun, { fromNodeId: nodeId });
    },
    [isRunning, graphMode, activeQueryForRerun, onSendQuery]
  );

  const handleOpenConfigFromTrace = useCallback(
    (nodeId: string) => {
      onSelectNodeInBuilder?.(nodeId);
      onBackToBuilder();
    },
    [onSelectNodeInBuilder, onBackToBuilder]
  );

  const shortRunId = runSnapshot?.runId
    ? runSnapshot.runId.slice(0, 10)
    : latestTurn?.runId
    ? latestTurn.runId.slice(0, 10)
    : null;

  const expectedNodeIdsForTrace =
    isRunning || events.length > 0 || nodeRuns.length > 0 ? currentNodeIds : [];

  const renderAlerts = () => (
    <>
      {showMismatchReindexCta && (
        <div className="rs-chat-alert rs-chat-alert-error" role="alert">
          <div className="rs-chat-alert-title">
            <AlertCircle size={14} aria-hidden="true" />
            <span>Embedding fingerprint mismatch with existing index</span>
          </div>
          <p className="rs-chat-alert-desc">
            Your query embedder differs from the stored LanceDB index. Re-index documents or align
            the embedder model and dimension.
          </p>
          {onSwitchToIngestionAndReindex && (
            <button
              type="button"
              onClick={onSwitchToIngestionAndReindex}
              className="rs-theme-btn rs-theme-btn-primary rs-theme-btn-sm"
            >
              Switch to Ingestion &amp; Re-index
            </button>
          )}
        </div>
      )}

      {activeRunNotice && (
        <div className="rs-chat-alert rs-chat-alert-info">{activeRunNotice}</div>
      )}

      {graphMode === "query" && isIngestionUpdating && (
        <div className="rs-chat-alert rs-chat-alert-warning" role="status">
          <Database size={13} aria-hidden="true" />
          <span>
            Ingestion is updating the vector index in the background; query results may reflect
            partial writes.
          </span>
        </div>
      )}
    </>
  );

  const renderConversationArea = () => (
    <>
      {graphMode === "ingestion" ? (
        <div className="rs-chat-section">
          {ingestionRuns.length > 0 && (
            <div className="rs-chat-section-head">
              <span className="rs-chat-section-label">Ingestion Activity</span>
              {onClearChat && (
                <button
                  type="button"
                  className="rs-theme-btn rs-theme-btn-ghost rs-theme-btn-sm"
                  onClick={onClearChat}
                  title="Clear completed ingestion records"
                >
                  <Trash2 size={11} aria-hidden="true" />
                  <span>Clear history</span>
                </button>
              )}
            </div>
          )}

          {ingestionRuns.length === 0 ? (
            <div className="rs-chat-empty-card">
              <span className="rs-chat-empty-icon" aria-hidden="true">
                <Database size={20} />
              </span>
              <div className="rs-chat-empty-title">Ready to ingest documents</div>
              <p className="rs-chat-empty-desc">
                Run your ingestion pipeline to load, chunk, embed, and store vectors in LanceDB.
              </p>
              {onRunIngestion && (
                <button
                  type="button"
                  className="rs-theme-btn rs-theme-btn-primary"
                  onClick={() => onRunIngestion(false)}
                  disabled={isRunning}
                >
                  <Play size={13} fill="currentColor" aria-hidden="true" />
                  <span>Run Ingestion Pipeline</span>
                </button>
              )}
            </div>
          ) : (
            <div className="rs-chat-turn-list">
              {ingestionRuns.map((rec) => (
                <div
                  key={rec.runId}
                  className={`rs-chat-ingest-card is-${rec.status}`}
                >
                  <div className="rs-chat-ingest-head">
                    <span className="rs-chat-ingest-title">
                      {rec.workflowName || "Ingestion Flow"}
                    </span>
                    <span
                      className={`rs-theme-badge ${
                        rec.status === "done"
                          ? "rs-theme-badge-success"
                          : rec.status === "error"
                          ? "rs-theme-badge-error"
                          : rec.status === "running" || rec.status === "cancelling"
                          ? "rs-theme-badge-warning"
                          : "rs-theme-badge-neutral"
                      }`}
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
                    </span>
                  </div>
                  <div className="rs-chat-ingest-meta">
                    <span>{rec.nodeCount} node(s)</span>
                    {typeof rec.durationMs === "number" && (
                      <span>
                        {rec.durationMs >= 1000
                          ? `${(rec.durationMs / 1000).toFixed(2)}s`
                          : `${rec.durationMs.toFixed(0)}ms`}
                      </span>
                    )}
                    {rec.summary && (
                      <span className="rs-chat-ingest-summary">{rec.summary}</span>
                    )}
                  </div>
                  {rec.error && (
                    <div className="rs-chat-ingest-error">{rec.error}</div>
                  )}
                </div>
              ))}
              <div ref={chatEndRef} />
            </div>
          )}
        </div>
      ) : (
        <div className="rs-chat-section">
          {!isFull && chatTurns.length > 0 && (
            <div className="rs-chat-section-head">
              <span className="rs-chat-section-label">Conversation</span>
              {onClearChat && (
                <button
                  type="button"
                  className="rs-theme-btn rs-theme-btn-ghost rs-theme-btn-sm"
                  onClick={onClearChat}
                  title="Clear conversation history"
                >
                  <Trash2 size={11} aria-hidden="true" />
                  <span>Clear chat</span>
                </button>
              )}
            </div>
          )}

          {chatTurns.length === 0 ? (
            <div
              className={`rs-chat-empty-card${promptBanner ? " is-highlighted" : ""}`}
            >
              <span className="rs-chat-empty-icon" aria-hidden="true">
                <Sparkles size={20} />
              </span>
              <div className="rs-chat-empty-title">
                Ask a question about your documents
              </div>
              <p className="rs-chat-empty-desc">
                {promptBanner ||
                  "Type a message below and press Enter to stream answers from your pipeline."}
              </p>
              <div className="rs-chat-starter-row">
                {STARTER_PROMPTS.map((starter) => (
                  <button
                    key={starter}
                    type="button"
                    className="rs-chat-starter-pill"
                    onClick={() => handleApplyStarterPrompt(starter)}
                  >
                    {starter}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="rs-chat-turn-list">
              {chatMessagesHasMore && onLoadEarlierChatMessages && (
                <button
                  type="button"
                  disabled={chatMessagesLoadingMore}
                  className="rs-theme-btn rs-theme-btn-ghost rs-theme-btn-sm rs-chat-load-earlier"
                  onClick={onLoadEarlierChatMessages}
                >
                  {chatMessagesLoadingMore ? "Loading earlier..." : "Load earlier messages"}
                </button>
              )}
              {chatTurns.map((turn, idx) => (
                <ChatTurnItem
                  key={turn.messageId ?? turn.runId}
                  turn={turn}
                  isLatest={idx === chatTurns.length - 1}
                  isSelected={
                    selectedChatTurnRunId != null && selectedChatTurnRunId === turn.runId
                  }
                  isBeingEdited={editingTurnRunId === turn.runId}
                  isCopied={copiedTurnId === turn.runId}
                  disableActions={isRunning}
                  sources={
                    sourcesRunId == null || sourcesRunId === turn.runId ? sources : []
                  }
                  onOpenSources={handleOpenSourcesTab}
                  onSelectTurn={onSelectChatTurn}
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
    </>
  );

  const renderFlowAndMetrics = () => (
    <div className="rs-chat-overview-stack">
      {runSnapshot && runSnapshot.mode === graphMode && runSnapshot.nodes.length > 0 ? (
        <div className="rs-chat-flow-card">
          <div className="rs-chat-flow-head">
            <span className="rs-chat-section-label">Flow (this run)</span>
            {isSnapshotStale && (
              <div className="rs-chat-stale-row">
                <span className="rs-trace-stale-pill" role="status">
                  <AlertTriangle size={11} aria-hidden="true" />
                  <span>Edited since this run</span>
                </span>
                {!isRunning &&
                  (graphMode === "ingestion"
                    ? Boolean(onRunIngestion)
                    : Boolean(activeQueryForRerun)) && (
                    <button
                      type="button"
                      onClick={() =>
                        graphMode === "ingestion"
                          ? onRunIngestion?.(true)
                          : triggerActiveQuery(true)
                      }
                      className="rs-theme-btn rs-theme-btn-primary rs-theme-btn-sm"
                    >
                      <Play size={10} fill="currentColor" aria-hidden="true" />
                      <span>Rerun</span>
                    </button>
                  )}
              </div>
            )}
          </div>
          <div className="rs-chat-flow-pills">
            {runSnapshot.nodes.map((sNode, idx) => {
              const st = nodeRunStates[sNode.id]?.status || "idle";
              const isSelected = activeTab === "trace" && focusedTraceNodeId === sNode.id;
              return (
                <React.Fragment key={sNode.id}>
                  <button
                    type="button"
                    onClick={() => handleSelectSnapshotNode(sNode.id)}
                    title={`Inspect trace for ${sNode.label} (${sNode.id})`}
                    className={`rs-chat-flow-pill is-${st}${
                      isSelected ? " is-selected" : ""
                    }`}
                  >
                    {st === "running" && (
                      <Loader2 size={10} className="ragshell-spin" aria-hidden="true" />
                    )}
                    {st === "success" && <CheckCircle2 size={10} aria-hidden="true" />}
                    {st === "cached" && <Zap size={10} aria-hidden="true" />}
                    {st === "skipped" && <ArrowRight size={10} aria-hidden="true" />}
                    {st === "error" && <AlertCircle size={10} aria-hidden="true" />}
                    <span>{sNode.label || sNode.id}</span>
                  </button>
                  {idx < runSnapshot.nodes.length - 1 && (
                    <ArrowRight size={10} className="rs-chat-flow-arrow" aria-hidden="true" />
                  )}
                </React.Fragment>
              );
            })}
          </div>
        </div>
      ) : activePreviewNodes.length > 0 ? (
        <div className="rs-chat-flow-card">
          <div className="rs-chat-flow-head">
            <span className="rs-chat-section-label">
              {graphMode === "ingestion" ? "Active Ingestion Flow" : "Active Query Flow"}
            </span>
            <span className="rs-chat-flow-pending">Not executed yet</span>
          </div>
          <div className="rs-chat-flow-pills">
            {activePreviewNodes.map((pNode, idx) => (
              <React.Fragment key={pNode.id}>
                <span className="rs-chat-flow-pill is-idle" title={pNode.id}>
                  {pNode.label || pNode.id}
                </span>
                {idx < activePreviewNodes.length - 1 && (
                  <ArrowRight size={10} className="rs-chat-flow-arrow" aria-hidden="true" />
                )}
              </React.Fragment>
            ))}
          </div>
        </div>
      ) : null}

      <div className="rs-chat-metrics-bar">
        <span className="rs-chat-metric">
          <Clock size={12} aria-hidden="true" />
          {metrics.totalDurationMs >= 1000
            ? `${(metrics.totalDurationMs / 1000).toFixed(2)}s`
            : `${metrics.totalDurationMs.toFixed(0)}ms`}
        </span>
        <span className="rs-chat-metric">
          <Zap size={12} aria-hidden="true" />
          cache: {metrics.cachedCount} node{metrics.cachedCount === 1 ? "" : "s"}
        </span>
        {indexSummary && (
          <span className={`rs-chat-metric is-${indexSummary}`}>
            <Database size={12} aria-hidden="true" />
            index: {indexSummary}
          </span>
        )}
        {traceHydration === "running_unstreamed" && (
          <span className="rs-theme-badge rs-theme-badge-warning">
            Polling (stream paused)
          </span>
        )}
        {traceHydration === "unavailable" && (
          <span className="rs-theme-badge rs-theme-badge-neutral">
            Trace unavailable (404)
          </span>
        )}
      </div>
    </div>
  );

  const renderSourcesPanel = () => (
    <div className="rs-chat-sources">
      <div className="rs-chat-section-label">Retrieved Context Chunks</div>
      {sources.length === 0 ? (
        <div className="rs-chat-muted-note">No chunks retrieved in this run.</div>
      ) : (
        sources.map((src, i) => {
          const citation = extractSourceCitation(src);
          return (
            <div
              key={src.chunk_id || src.id || `src-${i}`}
              className="rs-chat-source-card"
            >
              <div className="rs-chat-source-head">
                <span className="rs-chat-source-title">
                  <span className="rs-chat-citation-idx">[{i + 1}]</span>{" "}
                  {src.asset_id || src.id || "Document"}
                </span>
                <div className="rs-chat-source-badges">
                  {citation?.page !== undefined && (
                    <span className="rs-theme-badge rs-theme-badge-neutral">
                      Page {citation.page}
                    </span>
                  )}
                  {citation?.startChar !== undefined &&
                    citation?.endChar !== undefined && (
                      <span className="rs-theme-badge rs-theme-badge-neutral">
                        chars {citation.startChar}–{citation.endChar}
                        {citation.spanCount && citation.spanCount > 1
                          ? ` (${citation.spanCount})`
                          : ""}
                      </span>
                    )}
                  {typeof src._distance === "number" && (
                    <span className="rs-theme-badge rs-theme-badge-success">
                      {(1 - src._distance).toFixed(2)}
                    </span>
                  )}
                </div>
              </div>
              <div className="rs-chat-source-body">{formatSourceText(src)}</div>
            </div>
          );
        })
      )}
    </div>
  );

  const renderSharedTrace = () => (
    <div className="rs-inspector-trace-wrap">
      <Trace
        events={events}
        nodeRuns={nodeRuns}
        expectedNodeIds={expectedNodeIdsForTrace}
        nodeLabels={nodeLabels}
        isRunning={isRunning}
        isCancelling={isCancelling}
        isStale={isSnapshotStale}
        selectedNodeId={focusedTraceNodeId}
        onSelectNode={(nid) => setFocusedTraceNodeId(nid)}
        onRetryNode={handleRetryTraceNode}
        onOpenConfig={onSelectNodeInBuilder ? handleOpenConfigFromTrace : undefined}
        footerActions={
          <button
            type="button"
            className="rs-theme-btn rs-theme-btn-ghost rs-theme-btn-sm"
            aria-expanded={purgeOpen}
            onClick={() => setPurgeOpen((v) => !v)}
          >
            <Trash2 size={12} aria-hidden="true" />
            <span>Purge runs</span>
          </button>
        }
      />
      <PurgeRunsDrawer open={purgeOpen} isRunning={isRunning} inputId="rs-chat-purge-keep" />
    </div>
  );

  const renderComposer = () =>
    graphMode === "ingestion" ? (
      <div className="rs-chat-composer-shell">
        <div className="rs-chat-ingest-footer">
          <span className="rs-chat-footer-note">
            {isCancelling
              ? "Cancelling ingestion run..."
              : isRunning
              ? "Ingestion pipeline running..."
              : "Run ingestion pipeline to index documents."}
          </span>
          {isRunning && onCancelRun ? (
            <button
              type="button"
              className="rs-theme-btn rs-theme-btn-danger"
              disabled={isCancelling}
              onClick={onCancelRun}
              title="Cancel running ingestion pipeline"
            >
              <Square size={12} fill="currentColor" aria-hidden="true" />
              <span>{isCancelling ? "Cancelling..." : "Cancel Ingestion"}</span>
            </button>
          ) : (
            <button
              type="button"
              className="rs-theme-btn rs-theme-btn-primary"
              onClick={() => onRunIngestion?.(false)}
              disabled={isRunning || !onRunIngestion}
            >
              <Play size={13} fill="currentColor" aria-hidden="true" />
              <span>Run Ingestion</span>
            </button>
          )}
        </div>
      </div>
    ) : (
      <form onSubmit={handleSend} className="rs-chat-composer-shell">
        {editingTurn && (
          <div className="rs-chat-editing-banner">
            <span className="rs-chat-editing-text">
              <Pencil size={11} aria-hidden="true" />
              <span>Editing query — submit to update &amp; rerun</span>
            </span>
            <button
              type="button"
              onClick={handleCancelEditTurn}
              aria-label="Cancel editing query"
              title="Cancel edit (Esc)"
              className="rs-theme-btn rs-theme-btn-ghost rs-theme-btn-sm"
            >
              <X size={11} aria-hidden="true" />
              <span>Cancel</span>
            </button>
          </div>
        )}

        <div
          className={`rs-chat-composer${editingTurn ? " is-editing" : ""}`}
        >
          <textarea
            ref={composerRef}
            rows={1}
            aria-label="Query input"
            placeholder={
              editingTurn
                ? "Edit message... (Enter to update & rerun, Esc to cancel)"
                : isRunning
                ? "Generating response..."
                : "Ask a follow-up question..."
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
                target.style.height = `${Math.min(target.scrollHeight, 120)}px`;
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
            disabled={isRunning}
            className="rs-chat-textarea"
          />

          {isRunning && onCancelRun ? (
            <button
              type="button"
              className="rs-theme-btn rs-theme-btn-danger rs-chat-stop-btn"
              disabled={isCancelling}
              onClick={onCancelRun}
              aria-label={isCancelling ? "Cancelling pipeline" : "Cancel running pipeline"}
              title={isCancelling ? "Cancellation requested..." : "Stop active run"}
            >
              <Square size={11} fill="currentColor" aria-hidden="true" />
              <span>{isCancelling ? "Stopping..." : "Stop"}</span>
            </button>
          ) : (
            <button
              type="submit"
              className="rs-theme-btn rs-theme-btn-primary rs-chat-send-btn"
              aria-label={editingTurn ? "Update message and rerun" : "Send query"}
              title={
                editingTurn
                  ? "Update message & rerun (Enter)"
                  : "Send message (Enter)"
              }
              disabled={isRunning || !inputQuery.trim()}
            >
              <ArrowUp size={16} aria-hidden="true" />
            </button>
          )}
        </div>

        <div className="rs-chat-caption">
          Enter to send &middot; Shift+Enter newline &middot; All runs stored locally on 127.0.0.1
        </div>
      </form>
    );

  const renderInspectorTabs = () => (
    <div
      role="tablist"
      aria-label="Run output sections"
      className="rs-chat-tabs"
    >
      <button
        type="button"
        role="tab"
        aria-selected={activeTab === "answer"}
        onClick={() => setActiveTab("answer")}
        className={`rs-chat-tab${activeTab === "answer" ? " is-active" : ""}`}
      >
        <MessageSquare size={13} aria-hidden="true" />
        <span>
          {isFull
            ? "Answer"
            : graphMode === "ingestion"
            ? `Activity${ingestionRuns.length > 0 ? ` (${ingestionRuns.length})` : ""}`
            : `Chat${chatTurns.length > 0 ? ` (${chatTurns.length})` : ""}`}
        </span>
      </button>

      <button
        type="button"
        role="tab"
        aria-selected={activeTab === "sources"}
        onClick={() => setActiveTab("sources")}
        className={`rs-chat-tab${activeTab === "sources" ? " is-active" : ""}`}
      >
        <FileText size={13} aria-hidden="true" />
        <span>Sources ({sources.length})</span>
      </button>

      <button
        type="button"
        role="tab"
        aria-selected={activeTab === "trace"}
        onClick={() => setActiveTab("trace")}
        className={`rs-chat-tab${activeTab === "trace" ? " is-active" : ""}`}
      >
        <Activity size={13} aria-hidden="true" />
        <span>Trace ({nodeRuns.length})</span>
      </button>
    </div>
  );

  // Full-focus Chat screen matching Stitch chat-active.png & chat-states.png
  if (isFull) {
    return (
      <div className="rs-chat-page">
        <header className="rs-chat-topbar">
          <div className="rs-chat-topbar-left">
            <button
              type="button"
              onClick={onBackToBuilder}
              className="rs-topbar-btn"
              title="Back to Builder"
            >
              <ArrowLeft size={14} aria-hidden="true" />
              <span>Builder</span>
            </button>

            <span className="rs-chat-topbar-sep" aria-hidden="true" />

            {graphMode === "query" && onToggleChatSidebar && (
              <button
                type="button"
                className="rs-topbar-icon-btn"
                onClick={onToggleChatSidebar}
                aria-label={chatSidebarOpen ? "Hide chat history" : "Show chat history"}
                title={chatSidebarOpen ? "Hide chat history" : "Show chat history"}
              >
                <PanelLeft size={15} aria-hidden="true" />
              </button>
            )}

            <span className="rs-chat-workflow-name">
              <Workflow size={13} className="rs-topbar-accent-icon" aria-hidden="true" />
              <span>{workflowName || "Workflow"}</span>
            </span>

            <span className="rs-theme-badge rs-theme-badge-info">
              {graphMode}
            </span>

            {indexSummary && (
              <span
                className={`rs-theme-badge ${
                  indexSummary === "fresh"
                    ? "rs-theme-badge-success"
                    : indexSummary === "stale" || indexSummary === "legacy"
                    ? "rs-theme-badge-warning"
                    : "rs-theme-badge-error"
                }`}
              >
                <Database size={10} aria-hidden="true" />
                {indexSummary} index
              </span>
            )}
          </div>

          <div className="rs-chat-topbar-right">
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
            {onOpenProviders && (
              <button
                type="button"
                className="rs-topbar-icon-btn"
                onClick={onOpenProviders}
                aria-label="Providers & API keys"
                title={
                  typeof readyProviderCount === "number"
                    ? `Providers (${readyProviderCount} configured)`
                    : "Configure Providers & API keys"
                }
              >
                <KeyRound size={15} aria-hidden="true" />
              </button>
            )}
            {onToggleChatInspector && (
              <button
                type="button"
                className={`rs-topbar-icon-btn${chatInspectorOpen ? " is-active" : ""}`}
                onClick={onToggleChatInspector}
                aria-label={chatInspectorOpen ? "Hide inspector" : "Show inspector"}
                title={chatInspectorOpen ? "Hide inspector" : "Show inspector"}
              >
                <PanelRight size={15} aria-hidden="true" />
              </button>
            )}
          </div>
        </header>

        <div className="rs-chat-layout">
          {graphMode === "query" &&
            chatSidebarOpen &&
            chatSessions &&
            onSelectChatSession &&
            onNewChatSession &&
            onRenameChatSession &&
            onDeleteChatSession &&
            onChatSessionFilterChange &&
            onToggleChatSidebar && (
              <ChatSessionSidebar
                sessions={chatSessions}
                activeSessionId={activeChatSessionId}
                filter={chatSessionFilter}
                loading={chatSessionsLoading}
                error={chatSessionsError}
                nextCursor={chatSessionsNextCursor}
                loadingMore={chatSessionsLoadingMore}
                onFilterChange={onChatSessionFilterChange}
                onSelectSession={onSelectChatSession}
                onNewChat={onNewChatSession}
                onRenameSession={onRenameChatSession}
                onDeleteSession={onDeleteChatSession}
                onLoadMore={() => onLoadMoreChatSessions?.()}
                onCollapse={onToggleChatSidebar}
                onDismissError={onDismissChatSessionsError}
              />
            )}

          {/* Primary Conversation Column */}
          <main className="rs-chat-main" aria-label="Chat conversation">
            <div
              ref={scrollContainerRef}
              onScroll={() => {
                const el = scrollContainerRef.current;
                if (!el) return;
                isNearBottomRef.current =
                  el.scrollTop + el.clientHeight >= el.scrollHeight - 72;
              }}
              className="rs-chat-scroll"
            >
              <div className="rs-chat-container">
                {renderAlerts()}
                {renderConversationArea()}
              </div>
            </div>

            {/* Pinned launch error note right above footer so it cannot be scrolled out of view */}
            {launchStatusNote && (
              <div className="rs-chat-launch-wrap">
                <div className="rs-chat-launch-error" role="alert">
                  <AlertCircle size={13} aria-hidden="true" />
                  <span>{launchStatusNote}</span>
                </div>
              </div>
            )}

            {renderComposer()}
          </main>

          {/* Right Shared Inspector Panel (collapsible) */}
          {chatInspectorOpen && (
          <aside className="rs-chat-inspector" aria-label="Run inspector">
            <div className="rs-chat-inspector-head">
              <div className="rs-chat-inspector-title-row">
                <span className="rs-chat-inspector-title">Inspector</span>
                {shortRunId && (
                  <code className="rs-chat-run-id">{shortRunId}</code>
                )}
              </div>
              <div className="rs-chat-inspector-actions">
                {!isRunning &&
                  graphMode === "query" &&
                  runSnapshot?.mode === "query" &&
                  activeQueryForRerun && (
                    <button
                      type="button"
                      className="rs-theme-btn rs-theme-btn-ghost rs-theme-btn-sm"
                      onClick={() => triggerActiveQuery(true)}
                      title={`Rerun "${activeQueryForRerun}" without cached outputs`}
                    >
                      <RotateCcw size={11} aria-hidden="true" />
                      <span>Rerun</span>
                    </button>
                  )}
                {onToggleChatInspector && (
                  <button
                    type="button"
                    className="rs-topbar-icon-btn"
                    onClick={onToggleChatInspector}
                    aria-label="Hide inspector"
                    title="Hide inspector"
                  >
                    <PanelRightClose size={15} aria-hidden="true" />
                  </button>
                )}
              </div>
            </div>

            {renderInspectorTabs()}

            <div className="rs-chat-inspector-body" role="tabpanel">
              {activeTab === "answer" && (
                <div className="rs-chat-inspector-scroll">
                  {renderFlowAndMetrics()}
                  {latestTurn?.answer ? (
                    <div className="rs-chat-summary-card rs-chat-inspector-shortcuts">
                      <div className="rs-chat-section-label">Inspect run details</div>
                      <div className="rs-chat-shortcut-row">
                        <button
                          type="button"
                          className="rs-theme-btn rs-theme-btn-outline rs-theme-btn-sm"
                          onClick={() => setActiveTab("sources")}
                        >
                          <FileText size={12} aria-hidden="true" />
                          <span>Sources ({sources.length})</span>
                        </button>
                        <button
                          type="button"
                          className="rs-theme-btn rs-theme-btn-outline rs-theme-btn-sm"
                          onClick={() => setActiveTab("trace")}
                        >
                          <Activity size={12} aria-hidden="true" />
                          <span>Trace ({nodeRuns.length})</span>
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="rs-chat-muted-note">
                      Send a message or run ingestion to view run metrics and flow details.
                    </div>
                  )}
                </div>
              )}
              {activeTab === "sources" && (
                <div className="rs-chat-inspector-scroll">
                  {traceMissingNotice && (
                    <div className="rs-chat-trace-notice" role="status">
                      {traceMissingNotice}
                    </div>
                  )}
                  {renderSourcesPanel()}
                </div>
              )}
              {activeTab === "trace" && (
                traceMissingNotice && nodeRuns.length === 0 ? (
                  <div className="rs-chat-inspector-scroll">
                    <div className="rs-chat-trace-notice" role="status">
                      {traceMissingNotice}
                    </div>
                  </div>
                ) : (
                  renderSharedTrace()
                )
              )}
            </div>

            <div className="rs-chat-inspector-foot">
              <button
                type="button"
                className="rs-theme-btn rs-theme-btn-outline rs-chat-open-builder-btn"
                onClick={onBackToBuilder}
              >
                <ExternalLink size={13} aria-hidden="true" />
                <span>Open in builder</span>
              </button>
            </div>
          </aside>
          )}
        </div>
      </div>
    );
  }

  // Docked 430px RunView fallback (used only if BuilderScreen renders viewMode="run")
  return (
    <div className="rs-chat-docked">
      <div className="rs-chat-docked-head">
        <button
          type="button"
          onClick={onBackToBuilder}
          className="rs-topbar-btn"
        >
          <ArrowLeft size={14} aria-hidden="true" />
          <span>Back to builder</span>
        </button>

        {graphMode === "query" && onNewChatSession && (
          <div style={{ display: "inline-flex", alignItems: "center", gap: "6px", minWidth: 0 }}>
            {activeChatSessionId && chatSessions && (
              <span
                className="rs-chat-docked-session-pill"
                title={
                  chatSessions.find((s) => s.id === activeChatSessionId)?.title ?? "Current chat"
                }
              >
                {chatSessions.find((s) => s.id === activeChatSessionId)?.title ?? "Current chat"}
              </span>
            )}
            <button
              type="button"
              className="rs-topbar-icon-btn"
              onClick={onNewChatSession}
              aria-label="New chat"
              title="Start a new chat thread"
            >
              <MessageSquarePlus size={14} aria-hidden="true" />
            </button>
          </div>
        )}

        {isRunning && onCancelRun && (
          <button
            type="button"
            disabled={isCancelling}
            onClick={onCancelRun}
            className="rs-theme-btn rs-theme-btn-danger rs-theme-btn-sm"
          >
            <Square size={10} fill="currentColor" aria-hidden="true" />
            <span>{isCancelling ? "Cancelling..." : "Stop"}</span>
          </button>
        )}
      </div>

      {renderFlowAndMetrics()}
      {renderInspectorTabs()}

      {activeTab === "trace" ? (
        <div className="rs-chat-docked-trace">{renderSharedTrace()}</div>
      ) : (
        <div
          ref={scrollContainerRef}
          onScroll={() => {
            const el = scrollContainerRef.current;
            if (!el) return;
            isNearBottomRef.current =
              el.scrollTop + el.clientHeight >= el.scrollHeight - 72;
          }}
          className="rs-chat-docked-scroll"
        >
          {renderAlerts()}
          {activeTab === "answer" && renderConversationArea()}
          {activeTab === "sources" && renderSourcesPanel()}
        </div>
      )}

      {/* Pinned launch error note right above footer so it cannot be scrolled out of view */}
      {launchStatusNote && (
        <div className="rs-chat-launch-wrap is-docked">
          <div className="rs-chat-launch-error" role="alert">
            <AlertCircle size={13} aria-hidden="true" />
            <span>{launchStatusNote}</span>
          </div>
        </div>
      )}

      {renderComposer()}
    </div>
  );
});

RunView.displayName = "RunView";
