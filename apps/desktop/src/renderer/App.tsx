import React, {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Node, Edge } from "@xyflow/react";
import { BuilderScreen, type BuilderScreenProps } from "./components/screens/BuilderScreen";
import { BootSplash } from "./components/BootSplash";
import { ErrorBoundary } from "./components/ErrorBoundary";

const ChatScreen = lazy(() =>
  import("./components/screens/ChatScreen").then((m) => ({ default: m.ChatScreen }))
);

const HomeScreen = lazy(() =>
  import("./components/HomeScreen").then((m) => ({ default: m.HomeScreen }))
);
const SettingsScreen = lazy(() =>
  import("./components/screens/SettingsScreen").then((m) => ({ default: m.SettingsScreen }))
);
const ComparisonPage = lazy(() =>
  import("./components/ComparisonPage").then((m) => ({ default: m.ComparisonPage }))
);

const WorkflowsModal = lazy(() =>
  import("./components/WorkflowsModal").then((m) => ({ default: m.WorkflowsModal }))
);
const WrapRepoModal = lazy(() =>
  import("./components/WrapRepoModal").then((m) => ({ default: m.WrapRepoModal }))
);
import {
  ChatSessionSummary,
  ChatTurn,
  NodeExecutionState,
  NodeManifest,
  GraphMode,
  ProviderCatalogEntry,
  ProviderModelsResponse,
  ProviderProfileRecord,
  SavedWorkflowRecord,
  IndexRecord,
  KnowledgeBaseRecord,
  WorkflowTemplateDetail,
} from "./types";
import {
  cancelRun,
  createChatSession,
  deleteChatSession,
  deleteIndex,
  discoverProviderModels,
  executeWithTrustPrompt,
  fetchIndices,
  fetchKnowledgeBases,
  fetchNodes,
  fetchProviderCatalog,
  getRunDetails,
  importLegacyChatTurns,
  listChatMessages,
  listChatSessions,
  listWorkflows,
  renameChatSession,
  saveWorkflow,
  selectLocalPath,
  startRun,
  subscribeToRunEvents,
  updateChatMessage,
  upsertChatMessage,
} from "./api";
import {
  deriveSessionTitle,
  shouldApplyMessageUpdate,
  toChatTurn,
} from "./utils/chatSessionUtils";
import {
  IngestionLoaderType,
  applyIngestionSourceSelection,
  createDefaultIngestionGraph,
  extractSchemaFilters,
  resolveDataTabDefaultPath,
} from "./utils/ingestionSource";
import { decorateEdgesWithPortColors } from "./utils/edgeUtils";
import {
  computeSnapshotSignature,
  convertGraphDefinitionToFlow,
  orderNodesForSnapshotFlow,
} from "./utils/graphConversion";
import {
  DEFAULT_WORKFLOW_NAMES,
  normalizeWorkflowName,
} from "./utils/workflowUtils";
import { resolveTopBarRunAction } from "./utils/chatUtils";
import {
  buildGraphDefinition,
  createDefaultQueryGraph,
  getExecutionStatus,
  getPrimaryActiveRunId,
  isModeBusy,
} from "./utils/modeRunState";
import { RunController } from "./utils/runController";
import {
  CanvasHistorySnapshot,
  CanvasHistoryState,
  HistoryEditMeta,
  applyRedo,
  applyUndo,
  cloneCanvasSnapshot,
  computeGraphDirtySignature,
  computePerModeDirty,
  pushHistorySnapshot,
  shouldCoalesceHistoryEdit,
  shouldIgnoreUndoShortcutTarget,
} from "./utils/historyUtils";
import {
  LeftRailTab,
  OpenModalKind,
  PersistedUiSessionV1,
  RunViewTab,
  WorkflowsModalTab,
  loadStoredUiSession,
  rehydrateCanvasGraph,
  resolveRestoredModeRunStates,
  saveStoredUiSession,
  serializeCanvasGraph,
  serializeModeRunStates,
} from "./utils/sessionUtils";
import {
  CompareRouteParams,
  buildAppRouteUrl,
  buildCompareUrl,
  parseAppRoute,
} from "./utils/routeUtils";
import { useAccessibleModal } from "./utils/useAccessibleModal";
import { buildTraceModel } from "./utils/traceEventModel";
import { deriveNodeRunStatesFromTrace } from "./utils/nodeVisualUtils";
import {
  DEFAULT_APP_SETTINGS,
  applyAppearanceSettingsToDocument,
  loadAppSettings,
  saveAppSettings,
  type AppSettingsV1,
  type SettingsSectionId,
} from "./utils/appSettingsUtils";

const CompareDirtySaveDialog: React.FC<{
  isOpen: boolean;
  workflowName: string;
  isSaving: boolean;
  saveError: string | null;
  onCancel: () => void;
  onSaveAndCompare: () => void;
}> = ({ isOpen, workflowName, isSaving, saveError, onCancel, onSaveAndCompare }) => {
  const dialogRef = useAccessibleModal(isOpen, () => {
    if (!isSaving) onCancel();
  });
  if (!isOpen) return null;

  return (
    <div
      role="presentation"
      className="rs-modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isSaving) onCancel();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="cmp-dirty-save-title"
        tabIndex={-1}
        className="rs-modal-card"
      >
        <h2 id="cmp-dirty-save-title" className="rs-modal-title">
          Save changes before comparing?
        </h2>
        <p className="rs-modal-body">
          You have unsaved edits to <strong>{workflowName}</strong>. Workflow Comparison runs
          against saved workflow snapshots so benchmark inputs and results remain reproducible.
        </p>
        {saveError && (
          <div role="alert" className="rs-modal-alert-error">
            <span>{saveError}</span>
          </div>
        )}
        <div className="rs-modal-actions">
          <button
            type="button"
            className="rs-theme-btn rs-theme-btn-outline"
            onClick={onCancel}
            disabled={isSaving}
          >
            Cancel
          </button>
          <button
            type="button"
            className="rs-theme-btn rs-theme-btn-primary"
            onClick={onSaveAndCompare}
            disabled={isSaving}
          >
            {isSaving ? "Saving..." : "Save & Compare"}
          </button>
        </div>
      </div>
    </div>
  );
};

export const App: React.FC = () => {
  const [initialSession] = useState<PersistedUiSessionV1 | null>(() => loadStoredUiSession());
  const initialSessionRef = useRef<PersistedUiSessionV1 | null>(initialSession);
  const [appSettings, setAppSettings] = useState<AppSettingsV1>(() => loadAppSettings());
  const appSettingsRef = useRef(appSettings);
  appSettingsRef.current = appSettings;
  const lastNonSettingsRouteRef = useRef<CompareRouteParams>({
    page: "home",
    a: "",
    b: "",
    cid: "",
  });
  const isDirtyRef = useRef(false);

  const [manifestsList, setManifestsList] = useState<NodeManifest[]>([]);
  const [workflowName, setWorkflowName] = useState(
    () => initialSession?.workflowName ?? "My RAG Flow"
  );
  const [workflowId, setWorkflowId] = useState(
    () => initialSession?.workflowId ?? "wf-default"
  );
  const [graphMode, setGraphMode] = useState<"query" | "ingestion">(
    () => initialSession?.graphMode ?? "query"
  );

  // Multi-mode graph preservation (TopBar toggle)
  const [queryGraphState, setQueryGraphState] = useState<{ nodes: Node[]; edges: Edge[] }>({ nodes: [], edges: [] });
  const [ingestionGraphState, setIngestionGraphState] = useState<{ nodes: Node[]; edges: Edge[] }>({ nodes: [], edges: [] });

  // Canvas State
  const [nodes, setNodes] = useState<Node[]>([]);
  const [edges, setEdges] = useState<Edge[]>([]);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(
    () => initialSession?.selectedNodeId ?? null
  );

  // Layout View State: builder vs run (Decision L1) — synced with /builder & /chat routes
  const [initialRoute] = useState<CompareRouteParams>(() =>
    parseAppRoute(window.location.pathname, window.location.search)
  );
  const isInitialHome = initialRoute.page === "home";
  const [route, setRoute] = useState<CompareRouteParams>(initialRoute);
  const [viewMode, setViewMode] = useState<"builder" | "run">(() => {
    if (initialRoute.page === "chat") return "run";
    if (isInitialHome) return "builder";
    return initialSession?.viewMode ?? "builder";
  });
  const [leftRailTab, setLeftRailTab] = useState<LeftRailTab>(
    () => initialSession?.leftRailTab ?? "components"
  );
  const [runViewTab, setRunViewTab] = useState<RunViewTab>(
    () => initialSession?.runViewTab ?? "answer"
  );
  const [workflowsModalTab, setWorkflowsModalTab] = useState<WorkflowsModalTab>(
    () => initialSession?.workflowsModalTab ?? "templates"
  );
  const [selectedProviderProfileId, setSelectedProviderProfileId] = useState<string>(
    () => initialSession?.selectedProviderProfileId ?? "ollama_local"
  );

  // Run execution & Indices state
  const [indices, setIndices] = useState<IndexRecord[]>([]);
  const [knowledgeBases, setKnowledgeBases] = useState<KnowledgeBaseRecord[]>([]);
  const [providerCatalog, setProviderCatalog] = useState<ProviderCatalogEntry[]>([]);
  const [providerProfiles, setProviderProfiles] = useState<ProviderProfileRecord[]>([]);
  const [discoveredModelsByProfile, setDiscoveredModelsByProfile] = useState<
    Record<string, ProviderModelsResponse>
  >({});
  const [loadingModelsProfileId, setLoadingModelsProfileId] = useState<string | null>(null);
  const [envFile, setEnvFile] = useState<string | null>(null);
  const [isWrapRepoOpen, setIsWrapRepoOpen] = useState(
    () => !isInitialHome && initialSession?.openModal === "wrap_repo"
  );
  const [isWorkflowsOpen, setIsWorkflowsOpen] = useState(
    () => !isInitialHome && initialSession?.openModal === "workflows"
  );
  const [justSaved, setJustSaved] = useState(false);
  const [templateWarning, setTemplateWarning] = useState<string | null>(null);
  const [engineStatus, setEngineStatus] = useState<"connecting" | "ready" | "error">("connecting");
  const [engineError, setEngineError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [compareSavePromptOpen, setCompareSavePromptOpen] = useState(false);
  const [compareSaveError, setCompareSaveError] = useState<string | null>(null);
  const [composerFocusSeq, setComposerFocusSeq] = useState(0);
  const [promptBanner, setPromptBanner] = useState<string | null>(null);
  const [initializedModes, setInitializedModes] = useState<{ query: boolean; ingestion: boolean }>(
    () =>
      initialSession?.initializedModes ?? {
        query: Boolean(
          initialSession &&
            (initialSession.queryCanvas.nodes.length > 0 ||
              (initialSession.graphMode === "query" &&
                initialSession.activeCanvas.nodes.length > 0))
        ),
        ingestion: Boolean(
          initialSession &&
            (initialSession.ingestionCanvas.nodes.length > 0 ||
              (initialSession.graphMode === "ingestion" &&
                initialSession.activeCanvas.nodes.length > 0))
        ),
      }
  );
  const runControllerRef = useRef<RunController | null>(null);
  if (runControllerRef.current === null) {
    runControllerRef.current = new RunController({
      api: {
        startRun,
        cancelRun,
        getRunDetails,
        executeWithTrustPrompt,
        subscribeToRunEvents,
      },
      initialStates: resolveRestoredModeRunStates(initialSession),
    });
  }
  const runController = runControllerRef.current;
  const modeRunStates = useSyncExternalStore(
    runController.subscribe,
    runController.getSnapshot,
    runController.getSnapshot
  );

  const [hasHydratedWorkspace, setHasHydratedWorkspace] = useState(false);
  const hasRestoredLastRunRef = useRef(false);

  // Multi-session chat state (persisted in SQLite; only active session's messages live in RAM)
  const [chatSessions, setChatSessions] = useState<ChatSessionSummary[]>([]);
  const [chatSessionsNextCursor, setChatSessionsNextCursor] = useState<string | null>(null);
  const [chatSessionsLoading, setChatSessionsLoading] = useState(false);
  const [chatSessionsLoadingMore, setChatSessionsLoadingMore] = useState(false);
  const [chatSessionsError, setChatSessionsError] = useState<string | null>(null);
  const [chatSessionFilter, setChatSessionFilter] = useState<"workflow" | "all">(
    () => initialSession?.chatSessionFilter ?? "workflow"
  );
  const [chatSidebarOpen, setChatSidebarOpen] = useState<boolean>(() => {
    if (typeof initialSession?.chatSidebarOpen === "boolean") {
      return initialSession.chatSidebarOpen;
    }
    return typeof window !== "undefined" ? window.innerWidth > 1150 : true;
  });
  const [chatInspectorOpen, setChatInspectorOpen] = useState<boolean>(() => {
    if (typeof initialSession?.chatInspectorOpen === "boolean") {
      return initialSession.chatInspectorOpen;
    }
    return typeof window !== "undefined" ? window.innerWidth > 1280 : true;
  });
  const [activeChatSessionId, setActiveChatSessionId] = useState<string | null>(
    () => initialSession?.activeChatSessionId ?? null
  );
  const [chatMessages, setChatMessages] = useState<ChatTurn[]>([]);
  const [chatMessagesHasMore, setChatMessagesHasMore] = useState(false);
  const [chatMessagesNextBefore, setChatMessagesNextBefore] = useState<string | null>(null);
  const [chatMessagesLoadingMore, setChatMessagesLoadingMore] = useState(false);
  const [selectedChatTurnRunId, setSelectedChatTurnRunId] = useState<string | null>(null);
  const [traceMissingNotice, setTraceMissingNotice] = useState<string | null>(null);
  const [chatLegacyMigrated, setChatLegacyMigrated] = useState<boolean>(
    () => Boolean(initialSession?.chatLegacyMigrated)
  );
  const activeChatSessionIdRef = useRef<string | null>(activeChatSessionId);
  activeChatSessionIdRef.current = activeChatSessionId;
  const chatSessionFilterRef = useRef<"workflow" | "all">(chatSessionFilter);
  chatSessionFilterRef.current = chatSessionFilter;
  const chatLegacyMigratedRef = useRef<boolean>(chatLegacyMigrated);
  chatLegacyMigratedRef.current = chatLegacyMigrated;
  const chatRunBindingRef = useRef<
    Map<string, { sessionId: string; messageId: string }>
  >(new Map());
  const persistedChatTerminalRef = useRef<Map<string, string>>(new Map());
  const modeRunStatesRef = useRef(modeRunStates);
  modeRunStatesRef.current = modeRunStates;
  const chatDidInitRef = useRef(false);
  const chatListReqSeqRef = useRef(0);
  const chatMsgReqSeqRef = useRef(0);
  const chatTurnSelectReqSeqRef = useRef(0);
  const [canvasHistory, setCanvasHistory] = useState<CanvasHistoryState>({
    past: [],
    future: [],
  });
  const [savedSignatures, setSavedSignatures] = useState<{ query: string; ingestion: string }>(
    () => initialSession?.savedSignatures ?? { query: "", ingestion: "" }
  );
  const [savedWorkflowName, setSavedWorkflowName] = useState<string>(
    () => initialSession?.savedWorkflowName ?? "My RAG Flow"
  );
  const lastStableSnapshotRef = useRef<CanvasHistorySnapshot | null>(null);
  const lastStableSigRef = useRef<string>("");
  const lastConfigEditMetaRef = useRef<HistoryEditMeta | null>(null);
  const activeConfigNodeIdRef = useRef<string | null>(null);
  const skipHistoryCommitRef = useRef<boolean>(false);
  const hasSeededInitialRef = useRef(false);
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isPickingSourceRef = useRef(false);

  // Synchronous state mirrors so handlers executing right after graph/mode mutations read exact latest values
  const nodesRef = useRef<Node[]>(nodes);
  nodesRef.current = nodes;
  const edgesRef = useRef<Edge[]>(edges);
  edgesRef.current = edges;
  const graphModeRef = useRef<GraphMode>(graphMode);
  graphModeRef.current = graphMode;
  const queryGraphStateRef = useRef<{ nodes: Node[]; edges: Edge[] }>(queryGraphState);
  queryGraphStateRef.current = queryGraphState;
  const ingestionGraphStateRef = useRef<{ nodes: Node[]; edges: Edge[] }>(ingestionGraphState);
  ingestionGraphStateRef.current = ingestionGraphState;
  const workflowIdRef = useRef<string>(workflowId);
  workflowIdRef.current = workflowId;
  const workflowNameRef = useRef<string>(workflowName);
  workflowNameRef.current = workflowName;
  const initializedModesRef = useRef<{ query: boolean; ingestion: boolean }>(initializedModes);
  initializedModesRef.current = initializedModes;

  const setNodesSync = useCallback((updater: React.SetStateAction<Node[]>) => {
    const next = typeof updater === "function" ? updater(nodesRef.current) : updater;
    nodesRef.current = next;
    setNodes(next);
  }, []);

  const setEdgesSync = useCallback((updater: React.SetStateAction<Edge[]>) => {
    const next = typeof updater === "function" ? updater(edgesRef.current) : updater;
    edgesRef.current = next;
    setEdges(next);
  }, []);

  const setGraphModeSync = useCallback((nextMode: GraphMode) => {
    graphModeRef.current = nextMode;
    setGraphMode(nextMode);
  }, []);

  const setQueryGraphStateSync = useCallback((next: { nodes: Node[]; edges: Edge[] }) => {
    queryGraphStateRef.current = next;
    setQueryGraphState(next);
  }, []);

  const setIngestionGraphStateSync = useCallback((next: { nodes: Node[]; edges: Edge[] }) => {
    ingestionGraphStateRef.current = next;
    setIngestionGraphState(next);
  }, []);

  const setWorkflowIdSync = useCallback((nextId: string) => {
    workflowIdRef.current = nextId;
    setWorkflowId(nextId);
  }, []);

  const setWorkflowNameSync = useCallback((nextName: string) => {
    workflowNameRef.current = nextName;
    setWorkflowName(nextName);
  }, []);

  const markModeInitialized = useCallback((targetMode: GraphMode) => {
    if (initializedModesRef.current[targetMode]) return;
    const next = { ...initializedModesRef.current, [targetMode]: true };
    initializedModesRef.current = next;
    setInitializedModes(next);
  }, []);

  useEffect(() => {
    return () => {
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
      runController.dispose();
    };
  }, [runController]);

  // Manifest map by ID
  const manifests = useMemo(() => {
    return manifestsList.reduce<Record<string, NodeManifest>>((acc, m) => {
      acc[m.id] = m;
      return acc;
    }, {});
  }, [manifestsList]);

  // Load indices & logical Knowledge Bases from engine
  const loadIndices = useCallback(() => {
    fetchIndices()
      .then((data) => setIndices(data))
      .catch((err) => console.error("Failed to fetch indices:", err));
    fetchKnowledgeBases()
      .then((data) => setKnowledgeBases(data))
      .catch((err) => console.error("Failed to fetch knowledge bases:", err));
  }, []);

  const providerProfilesRef = useRef(providerProfiles);
  providerProfilesRef.current = providerProfiles;

  const loadProviders = useCallback(async () => {
    try {
      const data = await fetchProviderCatalog();
      const prevMap = new Map(providerProfilesRef.current.map((p) => [p.id, p]));
      const unchangedIds = new Set(
        data.profiles
          .filter((p) => {
            const old = prevMap.get(p.id);
            return (
              old !== undefined &&
              old.provider === p.provider &&
              (old.base_url ?? "") === (p.base_url ?? "") &&
              Boolean(old.has_api_key) === Boolean(p.has_api_key)
            );
          })
          .map((p) => p.id)
      );
      setProviderCatalog(data.catalog);
      setProviderProfiles(data.profiles);
      setEnvFile(data.env_file);
      setDiscoveredModelsByProfile((prev) => {
        const next: Record<string, ProviderModelsResponse> = {};
        for (const [k, v] of Object.entries(prev)) {
          if (unchangedIds.has(k)) next[k] = v;
        }
        return next;
      });
    } catch (err) {
      console.error("Failed to fetch provider catalog:", err);
    }
  }, []);

  const discoveredModelsRef = useRef(discoveredModelsByProfile);
  discoveredModelsRef.current = discoveredModelsByProfile;
  const inflightModelFetchRef = useRef<Set<string>>(new Set());

  const ensureProfileModelsLoaded = useCallback(
    async (profileId: string, forceRefresh = false) => {
      if (!profileId || profileId === "auto") return;
      if (!forceRefresh && discoveredModelsRef.current[profileId]) return;
      if (inflightModelFetchRef.current.has(profileId)) return;

      inflightModelFetchRef.current.add(profileId);
      setLoadingModelsProfileId(profileId);
      try {
        const result = await discoverProviderModels(profileId);
        setDiscoveredModelsByProfile((prev) => ({
          ...prev,
          [profileId]: result,
        }));
      } catch (err) {
        console.error(`Failed to discover models for ${profileId}:`, err);
      } finally {
        inflightModelFetchRef.current.delete(profileId);
        setLoadingModelsProfileId((prev) => (prev === profileId ? null : prev));
      }
    },
    []
  );

  // Load registered manifests and indices on startup with retry
  useEffect(() => {
    let cancelled = false;
    let attempt = 0;

    const loadInitial = async () => {
      while (!cancelled && attempt < 15) {
        attempt++;
        try {
          const data = await fetchNodes();
          if (cancelled) return;
          setManifestsList(data);
          setEngineStatus("ready");
          setEngineError(null);
          loadIndices();
          void loadProviders();
          return;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(`Failed to load node manifests (attempt ${attempt}):`, err);
          if (attempt >= 15 || msg.includes("exited prematurely") || msg.includes("Timed out")) {
            if (!cancelled) {
              setEngineStatus("error");
              setEngineError(msg);
            }
            return;
          }
          await new Promise((r) => setTimeout(r, 250));
        }
      }
    };

    loadInitial();
    return () => {
      cancelled = true;
    };
  }, [loadIndices, loadProviders]);

  // Restore persisted UI session OR pre-seed Phase 1 default RAG flow once manifests load
  useEffect(() => {
    if (hasSeededInitialRef.current || manifestsList.length === 0) return;
    hasSeededInitialRef.current = true;

    const saved = initialSessionRef.current;
    if (saved) {
      const restoredActive = rehydrateCanvasGraph(saved.activeCanvas, manifests);
      let restoredQuery =
        saved.graphMode === "query"
          ? restoredActive
          : rehydrateCanvasGraph(saved.queryCanvas, manifests);
      const restoredIngestion =
        saved.graphMode === "ingestion"
          ? restoredActive
          : rehydrateCanvasGraph(saved.ingestionCanvas, manifests);

      let finalActive = restoredActive;
      if (!initializedModesRef.current.query && restoredQuery.nodes.length === 0) {
        const defaultQuery = createDefaultQueryGraph(manifests);
        restoredQuery = { ...restoredQuery, nodes: defaultQuery.nodes, edges: defaultQuery.edges };
        if (saved.graphMode === "query") {
          finalActive = restoredQuery;
        }
        markModeInitialized("query");
      }

      skipHistoryCommitRef.current = true;
      const activeSig = computeGraphDirtySignature(finalActive.nodes, finalActive.edges);
      lastStableSnapshotRef.current = cloneCanvasSnapshot({
        nodes: finalActive.nodes,
        edges: finalActive.edges,
      });
      lastStableSigRef.current = activeSig;
      lastConfigEditMetaRef.current = null;
      setQueryGraphStateSync({ nodes: restoredQuery.nodes, edges: restoredQuery.edges });
      setIngestionGraphStateSync({ nodes: restoredIngestion.nodes, edges: restoredIngestion.edges });
      setNodesSync(finalActive.nodes);
      setEdgesSync(finalActive.edges);
      setSelectedNodeId((prev) =>
        prev && finalActive.nodes.some((n) => n.id === prev) ? prev : null
      );
      if (finalActive.missingNodeTypes.length > 0) {
        setTemplateWarning(
          `Skipped unavailable component type(s) on reload: ${finalActive.missingNodeTypes.join(", ")}`
        );
      }
      setHasHydratedWorkspace(true);
      return;
    }

    if (nodesRef.current.length > 0 || initializedModesRef.current.query) {
      setHasHydratedWorkspace(true);
      return;
    }

    const { nodes: initialNodes, edges: decoratedInitial } = createDefaultQueryGraph(manifests);
    skipHistoryCommitRef.current = true;
    const initSig = computeGraphDirtySignature(initialNodes, decoratedInitial);
    lastStableSnapshotRef.current = cloneCanvasSnapshot({
      nodes: initialNodes,
      edges: decoratedInitial,
    });
    lastStableSigRef.current = initSig;
    lastConfigEditMetaRef.current = null;
    markModeInitialized("query");
    setSavedWorkflowName(workflowNameRef.current.trim());
    setSavedSignatures((prev) => ({ ...prev, query: initSig }));
    setNodesSync(initialNodes);
    setEdgesSync(decoratedInitial);
    setHasHydratedWorkspace(true);
  }, [
    manifestsList,
    manifests,
    markModeInitialized,
    setEdgesSync,
    setIngestionGraphStateSync,
    setNodesSync,
    setQueryGraphStateSync,
  ]);

  // Handle Drag & Drop of new nodes onto canvas
  const handleDragStartNode = useCallback((e: React.DragEvent, nodeType: string) => {
    e.dataTransfer.setData("application/ragshell-node", nodeType);
    e.dataTransfer.effectAllowed = "move";
  }, []);

  const handleDropNode = useCallback(
    (nodeType: string, position: { x: number; y: number }) => {
      const manifest = manifests[nodeType];
      if (!manifest) return;

      const newNodeId = `${nodeType.slice(0, 4)}_${Date.now().toString(36)}`;
      const newNode: Node = {
        id: newNodeId,
        type: "customNode",
        position,
        data: {
          manifestId: nodeType,
          manifest,
          config: {},
        },
      };

      setNodesSync((prev) => [...prev, newNode]);
      setSelectedNodeId(newNodeId);
    },
    [manifests, setNodesSync]
  );

  // Mode Switcher: Query Graph vs Ingestion Graph
  const resetCanvasWithSnapshot = useCallback(
    (nextNodes: Node[], nextEdges: Edge[], nextSig?: string) => {
      skipHistoryCommitRef.current = true;
      lastStableSnapshotRef.current = cloneCanvasSnapshot({
        nodes: nextNodes,
        edges: nextEdges,
      });
      lastStableSigRef.current = nextSig ?? computeGraphDirtySignature(nextNodes, nextEdges);
      lastConfigEditMetaRef.current = null;
      setCanvasHistory({ past: [], future: [] });
      setNodesSync(nextNodes);
      setEdgesSync(nextEdges);
    },
    [setEdgesSync, setNodesSync]
  );

  const handleGraphModeChange = useCallback(
    (newMode: "query" | "ingestion") => {
      const currentMode = graphModeRef.current;
      if (newMode === currentMode) return;
      if (currentMode === "query") {
        setQueryGraphStateSync({ nodes: nodesRef.current, edges: edgesRef.current });
        let nextIngNodes = ingestionGraphStateRef.current.nodes;
        let nextIngEdges = ingestionGraphStateRef.current.edges;
        if (nextIngNodes.length === 0 && !initializedModesRef.current.ingestion) {
          const defaultIng = createDefaultIngestionGraph(manifests);
          nextIngNodes = defaultIng.nodes;
          nextIngEdges = defaultIng.edges;
          markModeInitialized("ingestion");
          const ingSig = computeGraphDirtySignature(nextIngNodes, nextIngEdges);
          setSavedSignatures((prev) => (prev.ingestion ? prev : { ...prev, ingestion: ingSig }));
        }
        resetCanvasWithSnapshot(nextIngNodes, nextIngEdges);
      } else {
        setIngestionGraphStateSync({ nodes: nodesRef.current, edges: edgesRef.current });
        let nextQueryNodes = queryGraphStateRef.current.nodes;
        let nextQueryEdges = queryGraphStateRef.current.edges;
        if (nextQueryNodes.length === 0 && !initializedModesRef.current.query) {
          const defaultQuery = createDefaultQueryGraph(manifests);
          nextQueryNodes = defaultQuery.nodes;
          nextQueryEdges = defaultQuery.edges;
          markModeInitialized("query");
        }
        resetCanvasWithSnapshot(nextQueryNodes, nextQueryEdges);
      }
      setGraphModeSync(newMode);
      setPromptBanner(null);
      setSelectedNodeId(null);
    },
    [
      manifests,
      markModeInitialized,
      resetCanvasWithSnapshot,
      setGraphModeSync,
      setIngestionGraphStateSync,
      setQueryGraphStateSync,
    ]
  );

  // Unified Data Tab Shortcut Consumer (+ Folder / + File) sharing selectLocalPath
  const handleAddIngestionSource = useCallback(
    async (sourceType: IngestionLoaderType) => {
      if (isPickingSourceRef.current) return;
      const loaderManifest = manifests[sourceType];
      if (!loaderManifest) return;

      isPickingSourceRef.current = true;
      const isFolder = sourceType === "folder_loader";
      const pathKey = isFolder ? "folder_path" : "file_path";
      const pathSchema = loaderManifest.config_schema?.properties?.[pathKey];
      const defaultPath = resolveDataTabDefaultPath(
        sourceType,
        graphMode,
        nodes,
        ingestionGraphState,
        selectedNodeId
      );

      let pickedPath: string | null = null;
      try {
        pickedPath = await selectLocalPath({
          mode: isFolder ? "directory" : "file",
          defaultPath,
          title: isFolder
            ? "Select Folder for Document Ingestion"
            : "Select File for Document Ingestion",
          filters: isFolder ? undefined : extractSchemaFilters(pathSchema),
        });
      } catch (err) {
        console.error("Failed to pick ingestion path:", err);
        return;
      } finally {
        isPickingSourceRef.current = false;
      }

      if (pickedPath === null) {
        return;
      }

      const transition = applyIngestionSourceSelection({
        sourceType,
        selectedPath: pickedPath,
        graphMode: graphModeRef.current,
        currentNodes: nodesRef.current,
        currentEdges: edgesRef.current,
        ingestionGraphState: ingestionGraphStateRef.current,
        selectedNodeId,
        manifests,
      });

      if (transition.nextQueryGraphState) {
        setQueryGraphStateSync(transition.nextQueryGraphState);
      }
      setNodesSync(transition.nextNodes);
      setEdgesSync(transition.nextEdges);
      setGraphModeSync(transition.nextGraphMode);
      markModeInitialized("ingestion");
      setSelectedNodeId(transition.focusNodeId);
      setViewMode("builder");
    },
    [manifests, selectedNodeId, markModeInitialized, setEdgesSync, setGraphModeSync, setNodesSync, setQueryGraphStateSync]
  );

  // Node Configuration Change
  const handleConfigChange = useCallback(
    (nodeId: string, updatedConfig: Record<string, any>) => {
      activeConfigNodeIdRef.current = nodeId;
      setNodesSync((prev) =>
        prev.map((n) => {
          if (n.id === nodeId) {
            return {
              ...n,
              data: {
                ...n.data,
                config: updatedConfig,
              },
            };
          }
          return n;
        })
      );
    },
    [setNodesSync]
  );

  // Save Workflow
  const saveWorkflowWithName = useCallback(
    async (targetName: string): Promise<{ ok: boolean; error?: string }> => {
      const activeMode = graphModeRef.current;
      const cleanName = normalizeWorkflowName(targetName, DEFAULT_WORKFLOW_NAMES[activeMode]);
      setIsSaving(true);
      try {
        const graph = buildGraphDefinition({
          nodes: nodesRef.current,
          edges: edgesRef.current,
          workflowId: workflowIdRef.current,
          workflowName: cleanName,
        });
        await saveWorkflow(workflowIdRef.current, cleanName, graph, activeMode);
        const savedSig = computeGraphDirtySignature(nodesRef.current, edgesRef.current);
        setSavedSignatures((prev) => ({ ...prev, [activeMode]: savedSig }));
        setWorkflowNameSync(cleanName);
        setSavedWorkflowName(cleanName);
        setJustSaved(true);
        if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
        savedTimerRef.current = setTimeout(() => setJustSaved(false), 2000);
        return { ok: true };
      } catch (err) {
        console.error("Save error:", err);
        return {
          ok: false,
          error: err instanceof Error ? err.message : "Failed to save workflow.",
        };
      } finally {
        setIsSaving(false);
      }
    },
    [setWorkflowNameSync]
  );

  const handleSave = useCallback(() => {
    void saveWorkflowWithName(workflowNameRef.current);
  }, [saveWorkflowWithName]);

  const handleCommitWorkflowName = useCallback(
    (committedName: string) => {
      const activeMode = graphModeRef.current;
      const cleanName = normalizeWorkflowName(committedName, DEFAULT_WORKFLOW_NAMES[activeMode]);
      setWorkflowNameSync(cleanName);
      void saveWorkflowWithName(cleanName);
    },
    [saveWorkflowWithName, setWorkflowNameSync]
  );

  // Apply loaded template, saved workflow, or blank canvas while preserving inactive mode & background runs
  const applyLoadedGraph = useCallback(
    (
      nextNodes: Node[],
      nextEdges: Edge[],
      targetMode: "query" | "ingestion",
      nextName: string,
      nextWorkflowId: string,
      missingNodeTypes: string[] = [],
      options?: { targetViewMode?: "builder" | "run" }
    ) => {
      const currentMode = graphModeRef.current;
      if (targetMode !== currentMode) {
        if (currentMode === "query") {
          setQueryGraphStateSync({ nodes: nodesRef.current, edges: edgesRef.current });
        } else {
          setIngestionGraphStateSync({ nodes: nodesRef.current, edges: edgesRef.current });
        }
      }
      const loadedSig = computeGraphDirtySignature(nextNodes, nextEdges);
      resetCanvasWithSnapshot(nextNodes, nextEdges, loadedSig);
      markModeInitialized(targetMode);
      setSavedSignatures((prev) => ({ ...prev, [targetMode]: loadedSig }));
      setSavedWorkflowName(nextName.trim());
      setGraphModeSync(targetMode);
      setWorkflowNameSync(nextName);
      setWorkflowIdSync(nextWorkflowId);
      setSelectedNodeId(null);
      setPromptBanner(null);
      runController.resetForLoadedWorkflow(targetMode, true);
      hasRestoredLastRunRef.current = true;
      if (targetMode === "query") {
        setSelectedChatTurnRunId(null);
        setTraceMissingNotice(null);
        setChatSessionsError(null);
      }
      const targetViewMode = options?.targetViewMode ?? "builder";
      if (targetViewMode === "run") {
        setRunViewTab("answer");
      }
      setViewMode(targetViewMode);
      const nextPage = targetViewMode === "run" ? "chat" : "builder";
      const nextUrl = buildAppRouteUrl(nextPage);
      if (window.location.pathname !== nextUrl) {
        window.history.pushState(null, "", nextUrl);
      }
      setRoute({ page: nextPage, a: "", b: "", cid: "" });
      setTemplateWarning(
        missingNodeTypes.length > 0
          ? `Loaded flow skipped unknown component type(s): ${missingNodeTypes.join(", ")}`
          : null
      );
    },
    [
      markModeInitialized,
      resetCanvasWithSnapshot,
      runController,
      setGraphModeSync,
      setIngestionGraphStateSync,
      setQueryGraphStateSync,
      setWorkflowIdSync,
      setWorkflowNameSync,
    ]
  );

  const handleLoadTemplate = useCallback(
    (template: WorkflowTemplateDetail) => {
      const converted = convertGraphDefinitionToFlow(template.graph, manifests);
      const targetMode = template.category === "ingestion" ? "ingestion" : "query";
      applyLoadedGraph(
        converted.nodes,
        converted.edges,
        targetMode,
        template.name,
        `wf-${template.id}`,
        converted.missingNodeTypes
      );
    },
    [manifests, applyLoadedGraph]
  );

  const handleLoadWorkflow = useCallback(
    (record: SavedWorkflowRecord, options?: { openChat?: boolean }) => {
      const converted = convertGraphDefinitionToFlow(record.graph, manifests);
      const targetMode = record.mode === "ingestion" ? "ingestion" : "query";
      applyLoadedGraph(
        converted.nodes,
        converted.edges,
        targetMode,
        record.name,
        record.id,
        converted.missingNodeTypes,
        { targetViewMode: options?.openChat && targetMode === "query" ? "run" : "builder" }
      );
    },
    [manifests, applyLoadedGraph]
  );

  const handleStartBlank = useCallback(
    (targetMode: "query" | "ingestion") => {
      hasSeededInitialRef.current = true;
      applyLoadedGraph(
        [],
        [],
        targetMode,
        targetMode === "ingestion" ? "Untitled Ingestion Flow" : "Untitled RAG Flow",
        `wf-custom-${Date.now().toString(36)}`
      );
    },
    [applyLoadedGraph]
  );

  const refreshChatSessions = useCallback(
    async (opts?: {
      filter?: "workflow" | "all";
      workflowIdOverride?: string;
      autoSelectLatest?: boolean;
      preferredSessionId?: string | null;
    }) => {
      const seq = ++chatListReqSeqRef.current;
      const effectiveFilter = opts?.filter ?? chatSessionFilterRef.current;
      const effectiveWf = opts?.workflowIdOverride ?? workflowIdRef.current;
      setChatSessionsLoading(true);
      try {
        const res = await listChatSessions({
          workflowId: effectiveFilter === "workflow" ? effectiveWf : undefined,
          limit: 50,
        });
        if (seq !== chatListReqSeqRef.current) return res.sessions;
        setChatSessions(res.sessions);
        setChatSessionsNextCursor(res.next_cursor);
        setChatSessionsError(null);

        if (opts?.autoSelectLatest) {
          const preferred = opts.preferredSessionId ?? null;
          const matchesPreferred =
            preferred && res.sessions.some((s) => s.id === preferred) ? preferred : null;
          const targetSid =
            matchesPreferred ??
            res.sessions.find((s) => s.workflow_id === effectiveWf)?.id ??
            null;
          activeChatSessionIdRef.current = targetSid;
          setActiveChatSessionId(targetSid);
          if (targetSid) {
            const msgSeq = ++chatMsgReqSeqRef.current;
            const msgRes = await listChatMessages(targetSid, { limit: 50 });
            if (msgSeq === chatMsgReqSeqRef.current && activeChatSessionIdRef.current === targetSid) {
              setChatMessages(msgRes.messages.map(toChatTurn));
              setChatMessagesHasMore(msgRes.has_more);
              setChatMessagesNextBefore(msgRes.next_before);
            }
          } else {
            setChatMessages([]);
            setChatMessagesHasMore(false);
            setChatMessagesNextBefore(null);
          }
        }
        return res.sessions;
      } catch (err) {
        if (seq === chatListReqSeqRef.current) {
          setChatSessionsError(
            err instanceof Error ? err.message : "Failed to load chat sessions."
          );
        }
        return [];
      } finally {
        if (seq === chatListReqSeqRef.current) {
          setChatSessionsLoading(false);
        }
      }
    },
    []
  );

  const loadSessionMessages = useCallback(async (sessionId: string) => {
    const seq = ++chatMsgReqSeqRef.current;
    activeChatSessionIdRef.current = sessionId;
    setActiveChatSessionId(sessionId);
    setChatMessages([]);
    setChatMessagesHasMore(false);
    setChatMessagesNextBefore(null);
    setSelectedChatTurnRunId(null);
    setTraceMissingNotice(null);
    try {
      const res = await listChatMessages(sessionId, { limit: 50 });
      if (seq !== chatMsgReqSeqRef.current || activeChatSessionIdRef.current !== sessionId) {
        return;
      }
      setChatMessages(res.messages.map(toChatTurn));
      setChatMessagesHasMore(res.has_more);
      setChatMessagesNextBefore(res.next_before);
    } catch (err) {
      if (seq === chatMsgReqSeqRef.current) {
        setChatSessionsError(
          err instanceof Error ? err.message : "Failed to load chat messages."
        );
      }
    }
  }, []);

  const handleLoadEarlierChatMessages = useCallback(async () => {
    const sid = activeChatSessionIdRef.current;
    if (!sid || !chatMessagesNextBefore || chatMessagesLoadingMore) return;
    setChatMessagesLoadingMore(true);
    try {
      const res = await listChatMessages(sid, {
        limit: 50,
        before: chatMessagesNextBefore,
      });
      if (activeChatSessionIdRef.current !== sid) return;
      const older = res.messages.map(toChatTurn);
      setChatMessages((prev) => {
        const seen = new Set(prev.map((m) => m.messageId ?? m.runId));
        const uniqueOlder = older.filter((m) => !seen.has(m.messageId ?? m.runId));
        return [...uniqueOlder, ...prev];
      });
      setChatMessagesHasMore(res.has_more);
      setChatMessagesNextBefore(res.next_before);
    } catch (err) {
      setChatSessionsError(
        err instanceof Error ? err.message : "Failed to load earlier messages."
      );
    } finally {
      setChatMessagesLoadingMore(false);
    }
  }, [chatMessagesNextBefore, chatMessagesLoadingMore]);

  const handleLoadMoreChatSessions = useCallback(async () => {
    if (!chatSessionsNextCursor || chatSessionsLoadingMore) return;
    const reqFilter = chatSessionFilterRef.current;
    const reqWf = workflowIdRef.current;
    const reqSeq = chatListReqSeqRef.current;
    setChatSessionsLoadingMore(true);
    try {
      const res = await listChatSessions({
        workflowId: reqFilter === "workflow" ? reqWf : undefined,
        limit: 50,
        cursor: chatSessionsNextCursor,
      });
      if (
        reqSeq !== chatListReqSeqRef.current ||
        reqFilter !== chatSessionFilterRef.current ||
        reqWf !== workflowIdRef.current
      ) {
        return;
      }
      setChatSessions((prev) => {
        const seen = new Set(prev.map((s) => s.id));
        return [...prev, ...res.sessions.filter((s) => !seen.has(s.id))];
      });
      setChatSessionsNextCursor(res.next_cursor);
    } catch (err) {
      setChatSessionsError(
        err instanceof Error ? err.message : "Failed to load more chats."
      );
    } finally {
      setChatSessionsLoadingMore(false);
    }
  }, [chatSessionsNextCursor, chatSessionsLoadingMore]);

  const handleNewChatSession = useCallback(() => {
    chatMsgReqSeqRef.current += 1;
    activeChatSessionIdRef.current = null;
    setActiveChatSessionId(null);
    setChatMessages([]);
    setChatMessagesHasMore(false);
    setChatMessagesNextBefore(null);
    setSelectedChatTurnRunId(null);
    setTraceMissingNotice(null);
    setChatSessionsError(null);
  }, []);

  const handleRenameChatSession = useCallback(async (sessionId: string, title: string) => {
    try {
      const updated = await renameChatSession(sessionId, title);
      setChatSessions((prev) => prev.map((s) => (s.id === sessionId ? updated : s)));
      setChatSessionsError(null);
    } catch (err) {
      setChatSessionsError(err instanceof Error ? err.message : "Failed to rename chat.");
      throw err;
    }
  }, []);

  const handleDeleteChatSession = useCallback(async (sessionId: string) => {
    try {
      await deleteChatSession(sessionId);
      // H8: Prune binding/terminal tracking maps for the deleted session
      for (const [rid, binding] of Array.from(chatRunBindingRef.current.entries())) {
        if (binding.sessionId === sessionId) {
          chatRunBindingRef.current.delete(rid);
          persistedChatTerminalRef.current.delete(rid);
        }
      }
      setChatSessions((prev) => prev.filter((s) => s.id !== sessionId));
      setChatSessionsError(null);
      if (activeChatSessionIdRef.current === sessionId) {
        activeChatSessionIdRef.current = null;
        setActiveChatSessionId(null);
        setChatMessages([]);
        setChatMessagesHasMore(false);
        setChatMessagesNextBefore(null);
        setSelectedChatTurnRunId(null);
        setTraceMissingNotice(null);
      }
    } catch (err) {
      setChatSessionsError(
        err instanceof Error
          ? err.message
          : "Cannot delete this chat while a run is actively streaming."
      );
      throw err;
    }
  }, []);

  const handleChatSessionFilterChange = useCallback(
    (next: "workflow" | "all") => {
      chatSessionFilterRef.current = next;
      setChatSessionFilter(next);
      void refreshChatSessions({ filter: next });
    },
    [refreshChatSessions]
  );

  const handleToggleChatSidebar = useCallback(() => {
    setChatSidebarOpen((prev) => !prev);
  }, []);

  const handleToggleChatInspector = useCallback(() => {
    setChatInspectorOpen((prev) => !prev);
  }, []);

  const handleDismissChatSessionsError = useCallback(() => {
    setChatSessionsError(null);
  }, []);

  const handleSelectChatTurn = useCallback(
    async (turn: ChatTurn) => {
      const seq = ++chatTurnSelectReqSeqRef.current;
      const targetSid = activeChatSessionIdRef.current;
      setSelectedChatTurnRunId(turn.runId);
      if (turn.traceAvailable === false) {
        setTraceMissingNotice(
          "Run trace was cleaned up — message text is still saved."
        );
        return;
      }
      setTraceMissingNotice(null);
      try {
        const details = await getRunDetails(turn.runId);
        if (
          seq !== chatTurnSelectReqSeqRef.current ||
          targetSid !== activeChatSessionIdRef.current
        ) {
          return;
        }
        // Hydrate RunView inspector sources & trace for this historical turn
        runController.hydrateRunDetails("query", turn.runId, details);
      } catch (err) {
        if (
          seq !== chatTurnSelectReqSeqRef.current ||
          targetSid !== activeChatSessionIdRef.current
        ) {
          return;
        }
        const status = (err as { status?: number })?.status;
        if (status === 404) {
          setTraceMissingNotice(
            "Run trace was cleaned up — message text is still saved."
          );
          setChatMessages((prev) =>
            prev.map((m) =>
              m.runId === turn.runId ? { ...m, traceAvailable: false } : m
            )
          );
        } else {
          setTraceMissingNotice(
            err instanceof Error ? err.message : "Unable to load trace for this turn."
          );
        }
      }
    },
    [runController]
  );

  // One-time legacy migration + initial SQLite chat session load when engine is ready
  useEffect(() => {
    if (engineStatus !== "ready" || chatDidInitRef.current) return;
    chatDidInitRef.current = true;
    void (async () => {
      const legacyTurns =
        !chatLegacyMigratedRef.current && initialSession?.chatTurns
          ? initialSession.chatTurns
          : [];
      if (legacyTurns.length > 0) {
        try {
          await importLegacyChatTurns({
            workflow_id: initialSession?.workflowId ?? workflowIdRef.current,
            workflow_name: initialSession?.workflowName ?? workflowNameRef.current,
            turns: legacyTurns.map((t) => ({
              run_id: t.runId,
              query: t.query,
              answer: t.answer,
              status: t.status,
              error: t.error ?? null,
              sources_count: t.sourcesCount ?? 0,
              cached_count: t.cachedCount ?? 0,
              duration_ms: t.durationMs ?? null,
              created_at: t.createdAt,
            })),
          });
        } catch {
          // Non-fatal: still load sessions from SQLite
        }
      }
      chatLegacyMigratedRef.current = true;
      setChatLegacyMigrated(true);
      await refreshChatSessions({
        autoSelectLatest: true,
        preferredSessionId: initialSession?.activeChatSessionId ?? null,
      });
    })();
  }, [engineStatus, initialSession, refreshChatSessions]);

  // Reload workflow-scoped session list when switching workflows
  const prevChatWfIdRef = useRef<string>(workflowId);
  useEffect(() => {
    if (engineStatus !== "ready" || !chatDidInitRef.current) return;
    if (prevChatWfIdRef.current === workflowId) return;
    prevChatWfIdRef.current = workflowId;
    if (graphMode !== "query") return;
    void refreshChatSessions({
      workflowIdOverride: workflowId,
      autoSelectLatest: true,
    });
  }, [engineStatus, graphMode, workflowId, refreshChatSessions]);

  const handleExecuteRun = useCallback(
    async (
      queryText: string,
      options?: {
        fromNodeId?: string;
        bypassCache?: boolean;
        replaceRunId?: string;
        replaceMessageId?: string;
        recordChatTurn?: boolean;
        targetMode?: GraphMode;
      }
    ) => {
      const targetMode = options?.targetMode ?? graphModeRef.current;
      const targetNodes =
        targetMode === graphModeRef.current
          ? nodesRef.current
          : targetMode === "query"
          ? queryGraphStateRef.current.nodes
          : ingestionGraphStateRef.current.nodes;
      const targetEdges =
        targetMode === graphModeRef.current
          ? edgesRef.current
          : targetMode === "query"
          ? queryGraphStateRef.current.edges
          : ingestionGraphStateRef.current.edges;

      setPromptBanner(null);
      hasRestoredLastRunRef.current = true;
      setTraceMissingNotice(null);
      if (appSettingsRef.current.saveBeforeRun && isDirtyRef.current && engineStatus === "ready") {
        await saveWorkflowWithName(workflowNameRef.current);
      }

      let boundSessionId: string | undefined;
      const shouldPersistChat = targetMode === "query" && options?.recordChatTurn !== false;
      if (shouldPersistChat && engineStatus === "ready") {
        boundSessionId = activeChatSessionIdRef.current ?? undefined;
        if (!boundSessionId) {
          try {
            const created = await createChatSession({
              workflow_id: workflowIdRef.current,
              workflow_name: workflowNameRef.current,
              title: deriveSessionTitle(queryText),
            });
            boundSessionId = created.id;
            activeChatSessionIdRef.current = created.id;
            setActiveChatSessionId(created.id);
            setChatSessions((prev) => [
              created,
              ...prev.filter((s) => s.id !== created.id),
            ]);
          } catch (err) {
            setChatSessionsError(
              err instanceof Error ? err.message : "Failed to create chat session."
            );
          }
        }
      }

      const clientRequestId =
        globalThis.crypto?.randomUUID?.() ??
        `creq_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

      const launchResult = await runController.run({
        mode: targetMode,
        nodes: targetNodes,
        edges: targetEdges,
        workflowId: workflowIdRef.current,
        workflowName: workflowNameRef.current,
        queryText,
        chatSessionId: boundSessionId,
        replaceRunId: options?.replaceRunId,
        recordChatTurn: options?.recordChatTurn,
        fromNodeId: options?.fromNodeId,
        bypassCache:
          options?.bypassCache ?? (appSettingsRef.current.enableNodeCaching ? undefined : true),
      });

      if (shouldPersistChat && boundSessionId && launchResult.started && launchResult.runId) {
        const sid = boundSessionId;
        const rid = launchResult.runId;
        setSelectedChatTurnRunId(rid);
        try {
          const msg = await upsertChatMessage(sid, {
            run_id: rid,
            client_request_id: clientRequestId,
            workflow_id: workflowIdRef.current,
            workflow_name_snapshot: workflowNameRef.current,
            query: queryText,
            answer: "",
            status: "streaming",
            replace_message_id: options?.replaceMessageId ?? null,
          });
          chatRunBindingRef.current.set(rid, { sessionId: sid, messageId: msg.id });
          if (chatRunBindingRef.current.size > 200) {
            const oldestKey = chatRunBindingRef.current.keys().next().value;
            if (oldestKey !== undefined) {
              chatRunBindingRef.current.delete(oldestKey);
              persistedChatTerminalRef.current.delete(oldestKey);
            }
          }
          // H6: If the run already reached a terminal state before binding completed,
          // flush it immediately instead of leaving the DB row stuck as "streaming".
          const existingLiveTurn = modeRunStatesRef.current.query.chatTurns.find(
            (t) => t.runId === rid
          );
          if (existingLiveTurn && existingLiveTurn.status !== "streaming") {
            const sig = `${existingLiveTurn.status}:${existingLiveTurn.answer.length}:${existingLiveTurn.durationMs ?? ""}`;
            if (persistedChatTerminalRef.current.get(rid) !== sig) {
              persistedChatTerminalRef.current.set(rid, sig);
              void updateChatMessage(msg.id, {
                answer: existingLiveTurn.answer,
                status: existingLiveTurn.status,
                error: existingLiveTurn.error ?? null,
                clear_error: !existingLiveTurn.error,
                sources_count: existingLiveTurn.sourcesCount ?? 0,
                cached_count: existingLiveTurn.cachedCount ?? 0,
                duration_ms: existingLiveTurn.durationMs ?? null,
              })
                .then((updated) => {
                  if (shouldApplyMessageUpdate(activeChatSessionIdRef.current, sid)) {
                    const mapped = toChatTurn(updated);
                    setChatMessages((prev) =>
                      prev.map((m) =>
                        m.messageId === msg.id || m.runId === rid ? mapped : m
                      )
                    );
                  }
                  void refreshChatSessions();
                })
                .catch(() => {
                  persistedChatTerminalRef.current.delete(rid);
                });
            }
          }
          if (shouldApplyMessageUpdate(activeChatSessionIdRef.current, sid)) {
            const turn = toChatTurn(msg);
            setChatMessages((prev) => {
              if (options?.replaceMessageId) {
                const idx = prev.findIndex((m) => m.messageId === options.replaceMessageId);
                if (idx >= 0) {
                  const copy = [...prev];
                  copy[idx] = turn;
                  return copy;
                }
              }
              if (prev.some((m) => m.messageId === turn.messageId || m.runId === turn.runId)) {
                return prev.map((m) => (m.runId === turn.runId ? turn : m));
              }
              return [...prev, turn];
            });
          }
          void refreshChatSessions();
        } catch {
          // Non-fatal: live run still executes and streams normally
        }
      }
    },
    [runController, engineStatus, saveWorkflowWithName, refreshChatSessions]
  );

  const handleRunIngestion = useCallback(
    (bypassCache = false) => {
      void handleExecuteRun("", { bypassCache, targetMode: "ingestion" });
    },
    [handleExecuteRun]
  );

  const handleCancelRun = useCallback(async () => {
    await runController.cancelModeRun(graphModeRef.current);
  }, [runController]);

  // Handle Node Deletion (removes node and connected edges)
  const handleDeleteNode = useCallback(
    (nodeId: string) => {
      setNodesSync((prev) => prev.filter((n) => n.id !== nodeId));
      setEdgesSync((prev) => prev.filter((e) => e.source !== nodeId && e.target !== nodeId));
      setSelectedNodeId((prev) => (prev === nodeId ? null : prev));
    },
    [setEdgesSync, setNodesSync]
  );

  const activeRunSlice = modeRunStates[graphMode];

  // Persist terminal chat turn transitions to SQLite regardless of active session
  useEffect(() => {
    if (engineStatus !== "ready") return;
    const liveTurns = modeRunStates.query.chatTurns;
    for (const turn of liveTurns) {
      if (turn.status === "streaming") continue;
      const binding = chatRunBindingRef.current.get(turn.runId);
      if (!binding) continue;
      const sig = `${turn.status}:${turn.answer.length}:${turn.durationMs ?? ""}`;
      if (persistedChatTerminalRef.current.get(turn.runId) === sig) continue;
      persistedChatTerminalRef.current.set(turn.runId, sig);
      if (persistedChatTerminalRef.current.size > 200) {
        const oldestKey = persistedChatTerminalRef.current.keys().next().value;
        if (oldestKey !== undefined) persistedChatTerminalRef.current.delete(oldestKey);
      }
      void updateChatMessage(binding.messageId, {
        answer: turn.answer,
        status: turn.status,
        error: turn.error ?? null,
        clear_error: !turn.error,
        sources_count: turn.sourcesCount ?? 0,
        cached_count: turn.cachedCount ?? 0,
        duration_ms: turn.durationMs ?? null,
      })
        .then((updated) => {
          if (shouldApplyMessageUpdate(activeChatSessionIdRef.current, binding.sessionId)) {
            const mapped = toChatTurn(updated);
            setChatMessages((prev) =>
              prev.map((m) =>
                m.messageId === binding.messageId || m.runId === turn.runId ? mapped : m
              )
            );
          }
          void refreshChatSessions();
        })
        .catch(() => {
          // Allow retry on next state change
          persistedChatTerminalRef.current.delete(turn.runId);
        });
    }
  }, [engineStatus, modeRunStates.query.chatTurns, refreshChatSessions]);

  // Overlay live streaming tokens onto active session turns (sessionId is authority)
  // H7: Also show unbound live turns if session/message persistence failed so answers never vanish.
  const displayedChatTurns = useMemo<ChatTurn[]>(() => {
    const liveTurns = modeRunStates.query.chatTurns;
    if (!activeChatSessionId && chatMessages.length === 0) {
      return liveTurns.filter((t) => !chatRunBindingRef.current.has(t.runId));
    }
    const liveByRunId = new Map<string, ChatTurn>();
    const unboundLive: ChatTurn[] = [];
    for (const t of liveTurns) {
      const binding = chatRunBindingRef.current.get(t.runId);
      if (!binding) {
        unboundLive.push(t);
      } else if (shouldApplyMessageUpdate(activeChatSessionId, binding.sessionId)) {
        liveByRunId.set(t.runId, t);
      }
    }
    const merged = chatMessages.map((msg) => {
      const live = liveByRunId.get(msg.runId);
      if (!live) return msg;
      return {
        ...msg,
        answer: live.answer || msg.answer,
        status: live.status,
        error: live.error ?? msg.error,
        sourcesCount: live.sourcesCount ?? msg.sourcesCount,
        cachedCount: live.cachedCount ?? msg.cachedCount,
        durationMs: live.durationMs ?? msg.durationMs,
      };
    });
    if (unboundLive.length === 0) return merged;
    const seen = new Set(merged.map((m) => m.runId));
    const extras = unboundLive.filter((t) => !seen.has(t.runId));
    return extras.length > 0 ? [...merged, ...extras] : merged;
  }, [activeChatSessionId, chatMessages, modeRunStates.query.chatTurns]);
  const activeExecStatus = getExecutionStatus(activeRunSlice);
  const isModeBusyActive = isModeBusy(activeRunSlice);
  const isPrimaryRunning = getPrimaryActiveRunId(activeRunSlice) !== null;
  const isActiveCancelling = activeExecStatus === "cancelling";
  const isIngestionUpdating = graphMode === "query" && isModeBusy(modeRunStates.ingestion);

  const prevIngestionBusyRef = useRef<boolean>(isModeBusy(modeRunStates.ingestion));
  useEffect(() => {
    const busyNow = isModeBusy(modeRunStates.ingestion);
    if (prevIngestionBusyRef.current && !busyNow) {
      loadIndices();
    }
    prevIngestionBusyRef.current = busyNow;
  }, [modeRunStates.ingestion, loadIndices]);

  const selectedNode = useMemo(() => {
    return nodes.find((n) => n.id === selectedNodeId) || null;
  }, [nodes, selectedNodeId]);

  const isSnapshotStale = useMemo(() => {
    if (!activeRunSlice.runSnapshot) return false;
    if (activeRunSlice.runSnapshot.mode !== graphMode) return false;
    return activeRunSlice.runSnapshot.signature !== computeSnapshotSignature(nodes, edges);
  }, [activeRunSlice.runSnapshot, graphMode, nodes, edges]);

  const activePreviewNodes = useMemo(
    () => (viewMode === "run" ? orderNodesForSnapshotFlow(nodes, edges) : []),
    [viewMode, nodes, edges]
  );

  const indexStatusByCollection = useMemo(() => {
    const map = new Map<string, IndexRecord["status"]>();
    for (const idx of indices) {
      map.set(idx.collection_name, idx.status);
    }
    return map;
  }, [indices]);

  const currentNodeIdKey = useMemo(() => nodes.map((n) => n.id).join("\0"), [nodes]);
  const currentNodeIds = useMemo(
    () => (currentNodeIdKey ? currentNodeIdKey.split("\0") : []),
    [currentNodeIdKey]
  );

  const canvasTraceModel = useMemo(
    () =>
      buildTraceModel(activeRunSlice.events, {
        nodeRuns: activeRunSlice.nodeRuns,
        expectedNodeIds: currentNodeIds,
        isRunningOverride: isPrimaryRunning,
        isCancelling: isActiveCancelling,
      }),
    [
      activeRunSlice.events,
      activeRunSlice.nodeRuns,
      currentNodeIds,
      isPrimaryRunning,
      isActiveCancelling,
    ]
  );

  const canvasNodeRunStates = useMemo(
    () =>
      activeRunSlice.events.length === 0 && activeRunSlice.nodeRuns.length === 0
        ? activeRunSlice.nodeRunStates
        : deriveNodeRunStatesFromTrace(canvasTraceModel),
    [
      activeRunSlice.events.length,
      activeRunSlice.nodeRuns.length,
      activeRunSlice.nodeRunStates,
      canvasTraceModel,
    ]
  );

  const readyProviderCount = useMemo(
    () => providerProfiles.filter((p) => p.has_api_key).length,
    [providerProfiles]
  );

  // Preserve per-node object identities for untouched nodes so React.memo(CustomNode) skips re-renders
  const enrichedNodeCacheRef = useRef<
    Map<
      string,
      {
        rawNode: Node;
        rawData: Node["data"];
        status: IndexRecord["status"] | undefined;
        runState: NodeExecutionState | undefined;
        onDelete: (nodeId: string) => void;
        dataObj: Node["data"];
        result: Node;
      }
    >
  >(new Map());

  const enrichedNodes = useMemo(() => {
    const cache = enrichedNodeCacheRef.current;
    const nextCache = new Map<
      string,
      {
        rawNode: Node;
        rawData: Node["data"];
        status: IndexRecord["status"] | undefined;
        runState: NodeExecutionState | undefined;
        onDelete: (nodeId: string) => void;
        dataObj: Node["data"];
        result: Node;
      }
    >();

    const out = nodes.map((n) => {
      const isStoreOrRetriever =
        n.data.manifestId === "lancedb_store" || n.data.manifestId === "vector_retriever";

      const tableName = (n.data.config as any)?.table_name || "default_table";
      const status = isStoreOrRetriever
        ? indexStatusByCollection.get(tableName) || "fresh"
        : undefined;
      const runState = canvasNodeRunStates[n.id];

      const prev = cache.get(n.id);
      if (
        prev &&
        prev.rawData === n.data &&
        prev.status === status &&
        prev.runState === runState &&
        prev.onDelete === handleDeleteNode
      ) {
        if (prev.rawNode === n) {
          nextCache.set(n.id, prev);
          return prev.result;
        }
        const movedResult: Node = { ...n, data: prev.dataObj };
        nextCache.set(n.id, {
          ...prev,
          rawNode: n,
          result: movedResult,
        });
        return movedResult;
      }

      const dataObj: Node["data"] = {
        ...n.data,
        indexStatus: status,
        runState,
        onDelete: handleDeleteNode,
      };
      const result: Node = {
        ...n,
        data: dataObj,
      };
      nextCache.set(n.id, {
        rawNode: n,
        rawData: n.data,
        status,
        runState,
        onDelete: handleDeleteNode,
        dataObj,
        result,
      });
      return result;
    });

    enrichedNodeCacheRef.current = nextCache;
    return out;
  }, [nodes, indexStatusByCollection, canvasNodeRunStates, handleDeleteNode]);

  const handleOpenWorkflows = useCallback(() => {
    setIsWorkflowsOpen(true);
  }, []);
  const handleCloseWorkflows = useCallback(() => setIsWorkflowsOpen(false), []);
  const handleOpenSettingsPage = useCallback(
    (section: SettingsSectionId = "general") => {
      if (route.page !== "settings") {
        lastNonSettingsRouteRef.current = route;
      }
      const nextUrl = buildAppRouteUrl("settings", { section });
      const currentUrl = `${window.location.pathname}${window.location.search}`;
      if (currentUrl !== nextUrl) {
        window.history.pushState(null, "", nextUrl);
      }
      setRoute({ page: "settings", a: "", b: "", cid: "", section });
    },
    [route]
  );
  const handleSelectSettingsSection = useCallback((section: SettingsSectionId) => {
    const nextUrl = buildAppRouteUrl("settings", { section });
    window.history.replaceState(null, "", nextUrl);
    setRoute({ page: "settings", a: "", b: "", cid: "", section });
  }, []);
  const handleBackFromSettings = useCallback(() => {
    const prev = lastNonSettingsRouteRef.current;
    const nextUrl = buildAppRouteUrl(prev.page, {
      a: prev.a,
      b: prev.b,
      cid: prev.cid,
    });
    window.history.pushState(null, "", nextUrl);
    setRoute(prev);
  }, []);
  const handleUpdateAppSettings = useCallback((patch: Partial<AppSettingsV1>) => {
    setAppSettings((prev) => {
      const next = { ...prev, ...patch };
      saveAppSettings(next);
      return next;
    });
  }, []);
  const handleResetAppSettings = useCallback(() => {
    const next = { ...DEFAULT_APP_SETTINGS };
    saveAppSettings(next);
    setAppSettings(next);
  }, []);
  const handleOpenWrapRepo = useCallback(() => {
    setIsWrapRepoOpen(true);
  }, []);
  const handleCloseWrapRepo = useCallback(() => setIsWrapRepoOpen(false), []);
  const handleRefreshNodes = useCallback(() => {
    fetchNodes()
      .then((data) => setManifestsList(data))
      .catch(() => {});
  }, []);
  const handleCloseInspector = useCallback(() => setSelectedNodeId(null), []);
  const handleOpenHome = useCallback(() => {
    const nextUrl = buildAppRouteUrl("home");
    if (window.location.pathname !== nextUrl) {
      window.history.pushState(null, "", nextUrl);
    }
    setRoute({ page: "home", a: "", b: "", cid: "" });
  }, []);
  const handleBackToBuilder = useCallback(() => {
    setViewMode("builder");
    const nextUrl = buildAppRouteUrl("builder");
    if (window.location.pathname !== nextUrl) {
      window.history.pushState(null, "", nextUrl);
    }
    setRoute({ page: "builder", a: "", b: "", cid: "" });
  }, []);
  const handleAddFolderSource = useCallback(
    () => void handleAddIngestionSource("folder_loader"),
    [handleAddIngestionSource]
  );
  const handleAddFileSource = useCallback(
    () => void handleAddIngestionSource("file_loader"),
    [handleAddIngestionSource]
  );
  const handleReindexMode = useCallback(() => {
    if (graphMode !== "ingestion") handleGraphModeChange("ingestion");
  }, [graphMode, handleGraphModeChange]);
  const handleDeleteIndex = useCallback(
    async (coll: string) => {
      await deleteIndex(coll);
      loadIndices();
    },
    [loadIndices]
  );
  const applyHistoryTransition = useCallback(
    (stepFn: typeof applyUndo) => {
      const result = stepFn(canvasHistory, { nodes, edges });
      if (!result) return;
      skipHistoryCommitRef.current = true;
      lastStableSnapshotRef.current = result.snapshot;
      lastStableSigRef.current = computeGraphDirtySignature(
        result.snapshot.nodes,
        result.snapshot.edges
      );
      const rehydratedNodes = result.snapshot.nodes.map((n) => {
        const rawData =
          n.data && typeof n.data === "object" ? (n.data as Record<string, unknown>) : {};
        const manifestId = String(rawData.manifestId ?? n.type ?? "");
        const manifest = rawData.manifest ?? manifests[manifestId] ?? undefined;
        return {
          ...n,
          data: {
            ...rawData,
            manifest,
            onDelete: handleDeleteNode,
          },
        };
      });
      setCanvasHistory(result.history);
      setNodesSync(rehydratedNodes);
      setEdgesSync(
        decorateEdgesWithPortColors(result.snapshot.edges, rehydratedNodes, manifests)
      );
    },
    [canvasHistory, nodes, edges, manifests, handleDeleteNode, setEdgesSync, setNodesSync]
  );
  const handleUndo = useCallback(() => applyHistoryTransition(applyUndo), [applyHistoryTransition]);
  const handleRedo = useCallback(() => applyHistoryTransition(applyRedo), [applyHistoryTransition]);

  useEffect(() => {
    if (!hasSeededInitialRef.current) return;
    if (nodes.some((n) => Boolean((n as { dragging?: boolean }).dragging))) {
      return;
    }
    const configNodeId = activeConfigNodeIdRef.current;
    activeConfigNodeIdRef.current = null;

    if (skipHistoryCommitRef.current) {
      skipHistoryCommitRef.current = false;
      lastConfigEditMetaRef.current = null;
      lastStableSnapshotRef.current = cloneCanvasSnapshot({ nodes, edges });
      lastStableSigRef.current = computeGraphDirtySignature(nodes, edges);
      return;
    }
    const nextSig = computeGraphDirtySignature(nodes, edges);
    if (!lastStableSnapshotRef.current) {
      lastStableSnapshotRef.current = cloneCanvasSnapshot({ nodes, edges });
      lastStableSigRef.current = nextSig;
      return;
    }
    if (nextSig !== lastStableSigRef.current) {
      const prevSnap = lastStableSnapshotRef.current;
      const nextSnap = { nodes, edges };
      const structuralKey = `${nodes.map((n) => n.id).sort().join(",")}|${edges
        .map((e) => `${e.source}:${e.target}`)
        .sort()
        .join(",")}`;
      const nowMs = Date.now();
      const nextMeta: HistoryEditMeta | null = configNodeId
        ? { nodeId: configNodeId, timestamp: nowMs, structuralKey }
        : null;

      if (nextMeta && shouldCoalesceHistoryEdit(lastConfigEditMetaRef.current, nextMeta)) {
        lastConfigEditMetaRef.current = nextMeta;
        lastStableSnapshotRef.current = cloneCanvasSnapshot(nextSnap);
        lastStableSigRef.current = nextSig;
        return;
      }

      lastConfigEditMetaRef.current = nextMeta;
      setCanvasHistory((prev) => pushHistorySnapshot(prev, prevSnap, nextSnap));
      lastStableSnapshotRef.current = cloneCanvasSnapshot(nextSnap);
      lastStableSigRef.current = nextSig;
    }
  }, [nodes, edges]);

  const inactiveDirtySignature = useMemo(() => {
    const inactiveState = graphMode === "query" ? ingestionGraphState : queryGraphState;
    return inactiveState.nodes.length > 0
      ? computeGraphDirtySignature(inactiveState.nodes, inactiveState.edges)
      : null;
  }, [graphMode, queryGraphState, ingestionGraphState]);

  const isActiveModeDirty = useMemo(() => {
    if (!hasSeededInitialRef.current) return false;
    if (workflowName.trim() !== savedWorkflowName) return true;
    const activeBaseline = savedSignatures[graphMode];
    if (!activeBaseline) return false;
    return computeGraphDirtySignature(nodes, edges) !== activeBaseline;
  }, [nodes, edges, workflowName, savedWorkflowName, graphMode, savedSignatures]);

  const dirtyByMode = useMemo(() => {
    if (!hasSeededInitialRef.current) {
      return { queryDirty: false, ingestionDirty: false, anyDirty: false };
    }
    const activeSignature = computeGraphDirtySignature(nodes, edges);
    return computePerModeDirty({
      activeMode: graphMode,
      activeSignature,
      inactiveSignature: inactiveDirtySignature,
      savedSignatures,
      activeNameDirty: workflowName.trim() !== savedWorkflowName,
    });
  }, [
    nodes,
    edges,
    workflowName,
    savedWorkflowName,
    graphMode,
    inactiveDirtySignature,
    savedSignatures,
  ]);
  const isDirty = dirtyByMode.anyDirty;
  isDirtyRef.current = isActiveModeDirty;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (shouldIgnoreUndoShortcutTarget(e.target)) return;
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const key = e.key.toLowerCase();
      if (key === "z" && !e.shiftKey) {
        e.preventDefault();
        handleUndo();
      } else if ((key === "z" && e.shiftKey) || key === "y") {
        e.preventDefault();
        handleRedo();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleUndo, handleRedo]);

  useEffect(() => {
    applyAppearanceSettingsToDocument(appSettings);
  }, [appSettings]);

  // Honor user's Default startup page preference if explicitly switched to Last workflow.
  const didApplyStartupPrefRef = useRef(false);
  useEffect(() => {
    if (didApplyStartupPrefRef.current) return;
    didApplyStartupPrefRef.current = true;
    if (isInitialHome && appSettings.startupPage === "last_workflow") {
      const builderUrl = buildAppRouteUrl("builder");
      window.history.replaceState(null, "", builderUrl);
      setRoute({ page: "builder", a: "", b: "", cid: "" });
    }
  }, [isInitialHome, appSettings.startupPage]);

  // Global Ctrl/Cmd+, shortcut toggles Settings page from anywhere.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      if (e.key === ",") {
        e.preventDefault();
        if (route.page === "settings") {
          handleBackFromSettings();
        } else {
          handleOpenSettingsPage("general");
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [route.page, handleBackFromSettings, handleOpenSettingsPage]);

  // Debounced auto-save when enabled in Settings.
  // Tracks active-mode dirtiness only so a dirty inactive mode cannot cause repeated PUT loops.
  useEffect(() => {
    if (
      !appSettings.autoSaveEnabled ||
      !isActiveModeDirty ||
      engineStatus !== "ready" ||
      isSaving ||
      isModeBusyActive ||
      nodes.length === 0 ||
      route.page === "home" ||
      route.page === "settings"
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      void saveWorkflowWithName(workflowNameRef.current);
    }, appSettings.autoSaveDelayMs);
    return () => window.clearTimeout(timer);
  }, [
    appSettings.autoSaveEnabled,
    appSettings.autoSaveDelayMs,
    isActiveModeDirty,
    engineStatus,
    isSaving,
    isModeBusyActive,
    nodes.length,
    route.page,
    saveWorkflowWithName,
  ]);

  useEffect(() => {
    const enabled = isDirty && appSettings.warnOnUnsavedClose;
    window.ragshellApi?.updateUnsavedState?.({
      page: route.page,
      queryDirty: enabled ? dirtyByMode.queryDirty : false,
      ingestionDirty: enabled ? dirtyByMode.ingestionDirty : false,
      activeMode: graphMode,
      workflowName,
    });
    if (!enabled) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [
    isDirty,
    dirtyByMode.queryDirty,
    dirtyByMode.ingestionDirty,
    appSettings.warnOnUnsavedClose,
    route.page,
    graphMode,
    workflowName,
  ]);

  useEffect(() => {
    const unsubscribe = window.ragshellApi?.onNavigateToBuilder?.((targetMode) => {
      if (graphModeRef.current !== targetMode) {
        handleGraphModeChange(targetMode);
      }
      handleBackToBuilder();
    });
    return () => {
      unsubscribe?.();
    };
  }, [handleGraphModeChange, handleBackToBuilder]);

  const handleOpenChat = useCallback(() => {
    setViewMode("run");
    const nextUrl = buildAppRouteUrl("chat");
    if (window.location.pathname !== nextUrl) {
      window.history.pushState(null, "", nextUrl);
    }
    setRoute({ page: "chat", a: "", b: "", cid: "" });
  }, []);

  const handleRunFromTopBar = useCallback(() => {
    const targetMode = graphModeRef.current;
    const modeSlice = runController.getSnapshot()[targetMode];
    if (isModeBusy(modeSlice)) return;
    const latestTurn =
      modeSlice.chatTurns.length > 0
        ? modeSlice.chatTurns[modeSlice.chatTurns.length - 1]
        : null;
    const decision = resolveTopBarRunAction({
      graphMode: targetMode,
      draftQuery: modeSlice.draftQuery,
      runSnapshotQuery: modeSlice.runSnapshot?.queryText,
      latestTurnQuery: latestTurn?.query ?? null,
    });
    setPromptBanner(null);
    setViewMode(decision.viewMode);
    if (decision.viewMode === "run") {
      const chatUrl = buildAppRouteUrl("chat");
      if (window.location.pathname !== chatUrl) {
        window.history.pushState(null, "", chatUrl);
      }
      setRoute({ page: "chat", a: "", b: "", cid: "" });
    } else if (window.location.pathname === "/chat") {
      const builderUrl = buildAppRouteUrl("builder");
      window.history.pushState(null, "", builderUrl);
      setRoute({ page: "builder", a: "", b: "", cid: "" });
    }
    if (!decision.shouldExecute) {
      if (decision.viewMode === "run") {
        setRunViewTab("answer");
        setPromptBanner(
          "Enter a question below and press Enter (or Run) to execute your query graph."
        );
        setComposerFocusSeq((s) => s + 1);
      }
      return;
    }
    void handleExecuteRun(decision.queryText, {
      targetMode,
      recordChatTurn: false,
    });
  }, [runController, handleExecuteRun]);

  const handleSwitchToIngestionAndReindex = useCallback(() => {
    setViewMode("builder");
    if (graphModeRef.current !== "ingestion") handleGraphModeChange("ingestion");
  }, [handleGraphModeChange]);

  const handleDeletedWorkflow = useCallback(
    (deletedId: string) => {
      if (deletedId === workflowIdRef.current) {
        setWorkflowIdSync("wf-default");
      }
    },
    [setWorkflowIdSync]
  );

  const handleRenamedWorkflow = useCallback(
    (renamed: { id: string; name: string }) => {
      if (renamed.id === workflowIdRef.current) {
        setWorkflowNameSync(renamed.name);
        setSavedWorkflowName(renamed.name);
      }
    },
    [setWorkflowNameSync]
  );

  const handleClearChat = useCallback(() => {
    if (graphModeRef.current === "query") {
      const sid = activeChatSessionIdRef.current;
      if (sid) {
        void handleDeleteChatSession(sid).catch(() => {});
      } else {
        handleNewChatSession();
      }
      return;
    }
    runController.clearModePresentationHistory(graphModeRef.current);
  }, [runController, handleDeleteChatSession, handleNewChatSession]);

  const handleDraftQueryChange = useCallback(
    (nextDraft: string) => {
      runController.setDraftQuery(nextDraft);
    },
    [runController]
  );

  useEffect(() => {
    const onPopState = () => {
      const next = parseAppRoute(window.location.pathname, window.location.search);
      setRoute(next);
      if (next.page === "chat") {
        setViewMode("run");
      } else if (next.page === "builder") {
        setViewMode("builder");
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const navigateToCompare = useCallback(
    (workflowARef: string, workflowBRef = "", cid = "") => {
      const nextUrl = buildCompareUrl({ a: workflowARef, b: workflowBRef, cid });
      window.history.pushState(null, "", nextUrl);
      setRoute({ page: "compare", a: workflowARef, b: workflowBRef, cid });
    },
    []
  );

  const handleCompareUrlParamsChange = useCallback(
    (params: { a: string; b: string; cid: string }) => {
      const nextUrl = buildCompareUrl(params);
      const currentUrl = `${window.location.pathname}${window.location.search}`;
      if (currentUrl !== nextUrl && window.location.pathname.startsWith("/compare")) {
        window.history.replaceState(null, "", nextUrl);
      }
      setRoute((prev) =>
        prev.page === "compare" &&
        prev.a === params.a &&
        prev.b === params.b &&
        prev.cid === params.cid
          ? prev
          : { page: "compare", a: params.a, b: params.b, cid: params.cid }
      );
    },
    []
  );

  const handleBackFromCompare = useCallback(() => {
    const nextUrl = buildAppRouteUrl("home");
    if (window.location.pathname !== nextUrl || window.location.search !== "") {
      window.history.pushState(null, "", nextUrl);
    }
    setRoute({ page: "home", a: "", b: "", cid: "" });
    void loadIndices();
  }, [loadIndices]);

  const handleOpenCompare = useCallback(async () => {
    if (isActiveModeDirty) {
      if (appSettingsRef.current.autoSaveEnabled && engineStatus === "ready") {
        const res = await saveWorkflowWithName(workflowNameRef.current);
        if (!res.ok) {
          setCompareSaveError(
            `${res.error ?? "Could not save workflow."} Edits in Builder were preserved.`
          );
          setCompareSavePromptOpen(true);
          return;
        }
      } else {
        setCompareSaveError(null);
        setCompareSavePromptOpen(true);
        return;
      }
    }
    const currentWfId = workflowIdRef.current;
    let nextRef = "";
    if (currentWfId) {
      try {
        const saved = await listWorkflows();
        if (saved.some((wf) => wf.id === currentWfId) || currentWfId !== "wf-default") {
          nextRef = `saved:${currentWfId}`;
        }
      } catch {
        if (currentWfId !== "wf-default") {
          nextRef = `saved:${currentWfId}`;
        }
      }
    }
    navigateToCompare(nextRef);
  }, [isActiveModeDirty, engineStatus, saveWorkflowWithName, navigateToCompare]);

  const handleCancelCompareSavePrompt = useCallback(() => {
    if (isSaving) return;
    setCompareSavePromptOpen(false);
    setCompareSaveError(null);
  }, [isSaving]);

  const handleConfirmSaveAndCompare = useCallback(async () => {
    setCompareSaveError(null);
    const res = await saveWorkflowWithName(workflowNameRef.current);
    if (!res.ok) {
      setCompareSaveError(
        `${res.error ?? "Could not save workflow."} Edits in Builder were preserved.`
      );
      return;
    }
    setCompareSavePromptOpen(false);
    navigateToCompare(`saved:${workflowIdRef.current}`);
  }, [saveWorkflowWithName, navigateToCompare]);

  const handleDismissPromptBanner = useCallback(() => setPromptBanner(null), []);

  // Rehydrate nodeRuns, sources, nodeRunStates & active streams cleanly after a page reload
  useEffect(() => {
    if (hasRestoredLastRunRef.current || engineStatus !== "ready" || !hasHydratedWorkspace) {
      return;
    }
    hasRestoredLastRunRef.current = true;
    void runController.reconcilePersistedModes();
  }, [engineStatus, hasHydratedWorkspace, runController]);

  const buildPersistedUiSession = useCallback((): PersistedUiSessionV1 => {
    const activeCanvas = serializeCanvasGraph(nodes, edges);
    const queryCanvas =
      graphMode === "query"
        ? activeCanvas
        : serializeCanvasGraph(queryGraphState.nodes, queryGraphState.edges);
    const ingestionCanvas =
      graphMode === "ingestion"
        ? activeCanvas
        : serializeCanvasGraph(ingestionGraphState.nodes, ingestionGraphState.edges);
    const openModal: OpenModalKind = isWorkflowsOpen
      ? "workflows"
      : isWrapRepoOpen
      ? "wrap_repo"
      : null;

    const currentSlice = modeRunStates[graphMode];
    const serializedModes = serializeModeRunStates(modeRunStates);
    if (chatLegacyMigrated) {
      serializedModes.query.chatTurns = [];
    }

    return {
      version: 1,
      workflowId,
      workflowName,
      savedWorkflowName,
      savedSignatures,
      graphMode,
      viewMode,
      selectedNodeId,
      activeCanvas,
      queryCanvas,
      ingestionCanvas,
      initializedModes,
      leftRailTab,
      runViewTab,
      openModal,
      workflowsModalTab,
      selectedProviderProfileId,
      chatTurns: chatLegacyMigrated ? [] : serializedModes.query.chatTurns,
      runSnapshot: currentSlice.runSnapshot,
      lastRunId: currentSlice.latestRunId,
      modeRunStates: serializedModes,
      activeChatSessionId,
      chatSidebarOpen,
      chatInspectorOpen,
      chatSessionFilter,
      chatLegacyMigrated,
    };
  }, [
    nodes,
    edges,
    graphMode,
    queryGraphState,
    ingestionGraphState,
    initializedModes,
    isWorkflowsOpen,
    isWrapRepoOpen,
    workflowId,
    workflowName,
    savedWorkflowName,
    savedSignatures,
    viewMode,
    selectedNodeId,
    leftRailTab,
    runViewTab,
    workflowsModalTab,
    selectedProviderProfileId,
    modeRunStates,
    activeChatSessionId,
    chatSidebarOpen,
    chatInspectorOpen,
    chatSessionFilter,
    chatLegacyMigrated,
  ]);

  const buildPersistedUiSessionRef = useRef(buildPersistedUiSession);
  buildPersistedUiSessionRef.current = buildPersistedUiSession;
  const hasHydratedWorkspaceRef = useRef(hasHydratedWorkspace);
  hasHydratedWorkspaceRef.current = hasHydratedWorkspace;

  useEffect(() => {
    if (!hasHydratedWorkspace) return;
    const timer = window.setTimeout(() => {
      saveStoredUiSession(buildPersistedUiSessionRef.current());
    }, 180);
    return () => {
      window.clearTimeout(timer);
    };
  }, [hasHydratedWorkspace, buildPersistedUiSession]);

  useEffect(() => {
    const flushNow = () => {
      if (!hasHydratedWorkspaceRef.current) return;
      saveStoredUiSession(buildPersistedUiSessionRef.current());
    };
    window.addEventListener("pagehide", flushNow);
    window.addEventListener("beforeunload", flushNow);
    return () => {
      window.removeEventListener("pagehide", flushNow);
      window.removeEventListener("beforeunload", flushNow);
    };
  }, []);

  const handleSelectChatSessionCb = useCallback(
    (sid: string) => {
      void loadSessionMessages(sid);
    },
    [loadSessionMessages]
  );
  const handleLoadMoreChatSessionsCb = useCallback(() => {
    void handleLoadMoreChatSessions();
  }, [handleLoadMoreChatSessions]);
  const handleLoadEarlierChatMessagesCb = useCallback(() => {
    void handleLoadEarlierChatMessages();
  }, [handleLoadEarlierChatMessages]);
  const handleSelectChatTurnCb = useCallback(
    (turn: ChatTurn) => {
      void handleSelectChatTurn(turn);
    },
    [handleSelectChatTurn]
  );

  if (route.page === "compare") {
    return engineStatus === "ready" ? (
      <Suspense
        fallback={
          <div
            style={{
              height: "100vh",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: "var(--rs-bg)",
              color: "var(--rs-fg-muted)",
              fontSize: "13px",
            }}
          >
            Loading Workflow Comparison...
          </div>
        }
      >
        <ComparisonPage
          initialWorkflowARef={route.a}
          initialWorkflowBRef={route.b}
          initialComparisonId={route.cid}
          providerProfiles={providerProfiles}
          providerCatalog={providerCatalog}
          discoveredModelsByProfile={discoveredModelsByProfile}
          loadingModelsProfileId={loadingModelsProfileId}
          onLoadProfileModels={ensureProfileModelsLoaded}
          onUrlParamsChange={handleCompareUrlParamsChange}
          onBackToHome={handleBackFromCompare}
        />
      </Suspense>
    ) : (
      <BootSplash status={engineStatus} error={engineError} />
    );
  }

  const sharedScreenProps: Omit<BuilderScreenProps, "viewMode"> = {
    workflowName,
    savedWorkflowName,
    onWorkflowNameChange: setWorkflowNameSync,
    onCommitWorkflowName: handleCommitWorkflowName,
    graphMode,
    onGraphModeChange: handleGraphModeChange,
    onOpenHome: handleOpenHome,
    onOpenWorkflows: handleOpenWorkflows,
    onOpenCompare: () => void handleOpenCompare(),
    onUndo: handleUndo,
    onRedo: handleRedo,
    canUndo: canvasHistory.past.length > 0,
    canRedo: canvasHistory.future.length > 0,
    isDirty: isActiveModeDirty,
    onSave: handleSave,
    onOpenChat: handleOpenChat,
    onRun: handleRunFromTopBar,
    onOpenProviders: () => handleOpenSettingsPage("providers"),
    readyProviderCount,
    isRunning: isModeBusyActive,
    isCancelling: isActiveCancelling,
    isSaving,
    justSaved,
    engineStatus,
    engineError,
    templateWarning,
    onDismissTemplateWarning: () => setTemplateWarning(null),
    manifestsList,
    manifests,
    indices,
    knowledgeBases,
    onDragStartNode: handleDragStartNode,
    onAddFolderNode: handleAddFolderSource,
    onAddFileNode: handleAddFileSource,
    onOpenWrapRepo: handleOpenWrapRepo,
    onReindex: handleReindexMode,
    onDeleteIndex: handleDeleteIndex,
    leftRailTab,
    onLeftRailTabChange: setLeftRailTab,
    nodes: enrichedNodes,
    edges,
    onNodesChange: setNodesSync,
    onEdgesChange: setEdgesSync,
    selectedNodeId,
    selectedNode,
    onNodeSelect: setSelectedNodeId,
    onDropNode: handleDropNode,
    onDeleteNode: handleDeleteNode,
    onConfigChange: handleConfigChange,
    onCloseInspector: handleCloseInspector,
    providerCatalog,
    providerProfiles,
    discoveredModelsByProfile,
    loadingModelsProfileId,
    onLoadProfileModels: ensureProfileModelsLoaded,
    onBackToBuilder: handleBackToBuilder,
    isPrimaryRunning,
    onSendQuery: handleExecuteRun,
    onRunIngestion: handleRunIngestion,
    onCancelRun: handleCancelRun,
    activeRunSlice,
    onClearChat: handleClearChat,
    displayedChatTurns,
    chatSessions,
    activeChatSessionId,
    chatSessionFilter,
    chatSidebarOpen,
    chatInspectorOpen,
    chatSessionsLoading,
    chatSessionsError,
    chatSessionsNextCursor,
    chatSessionsLoadingMore,
    chatMessagesHasMore,
    chatMessagesLoadingMore,
    selectedChatTurnRunId,
    traceMissingNotice,
    onChatSessionFilterChange: handleChatSessionFilterChange,
    onToggleChatSidebar: handleToggleChatSidebar,
    onToggleChatInspector: handleToggleChatInspector,
    onSelectChatSession: handleSelectChatSessionCb,
    onNewChatSession: handleNewChatSession,
    onRenameChatSession: handleRenameChatSession,
    onDeleteChatSession: handleDeleteChatSession,
    onLoadMoreChatSessions: handleLoadMoreChatSessionsCb,
    onLoadEarlierChatMessages: handleLoadEarlierChatMessagesCb,
    onSelectChatTurn: handleSelectChatTurnCb,
    onDismissChatSessionsError: handleDismissChatSessionsError,
    activePreviewNodes,
    isSnapshotStale,
    promptBanner,
    onDismissPromptBanner: handleDismissPromptBanner,
    isIngestionUpdating,
    onDraftQueryChange: handleDraftQueryChange,
    composerFocusSeq,
    currentNodeIds,
    onSwitchToIngestionAndReindex: handleSwitchToIngestionAndReindex,
    runViewTab,
    onRunViewTabChange: setRunViewTab,
    canvasBackground: appSettings.canvasBackground,
    autoOpenTraceOnRun: appSettings.autoOpenTraceOnRun,
  };

  return (
    <>
      <BootSplash status={engineStatus} error={engineError} />
      <ErrorBoundary
        scope={route.page}
        onReset={() => setRoute({ page: "home", a: "", b: "", cid: "" })}
      >
      {route.page === "home" ? (
        <Suspense
          fallback={
            <div
              style={{
                height: "100vh",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: "var(--bg-primary)",
                color: "var(--text-secondary)",
                fontSize: "13px",
              }}
            >
              Loading Home...
            </div>
          }
        >
          <HomeScreen
            currentWorkflowId={workflowId}
            onLoadTemplate={handleLoadTemplate}
            onLoadWorkflow={handleLoadWorkflow}
            onStartBlank={handleStartBlank}
            onOpenSettings={() => handleOpenSettingsPage("general")}
            onOpenWrapRepo={handleOpenWrapRepo}
            onOpenCompare={() => void handleOpenCompare()}
            readyProviderCount={readyProviderCount}
            engineStatus={engineStatus}
            onRenamedWorkflow={handleRenamedWorkflow}
            onDeletedWorkflow={handleDeletedWorkflow}
          />
        </Suspense>
      ) : route.page === "settings" ? (
        <Suspense
          fallback={
            <div
              style={{
                height: "100vh",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: "var(--bg-primary)",
                color: "var(--text-secondary)",
                fontSize: "13px",
              }}
            >
              Loading Settings...
            </div>
          }
        >
          <SettingsScreen
            activeSection={route.section ?? "providers"}
            onSelectSection={handleSelectSettingsSection}
            onBack={handleBackFromSettings}
            settings={appSettings}
            onUpdateSettings={handleUpdateAppSettings}
            onResetDefaults={handleResetAppSettings}
            engineStatus={engineStatus}
            engineError={engineError}
            providerCatalog={providerCatalog}
            providerProfiles={providerProfiles}
            envFile={envFile}
            onCatalogUpdated={loadProviders}
            selectedProviderProfileId={selectedProviderProfileId}
            onSelectProviderProfileId={setSelectedProviderProfileId}
            readyProviderCount={readyProviderCount}
            isRunning={isModeBusyActive}
            onIndicesChanged={loadIndices}
          />
        </Suspense>
      ) : route.page === "chat" ? (
        <Suspense
          fallback={
            <div
              style={{
                height: "100vh",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: "var(--bg-primary)",
                color: "var(--text-secondary)",
                fontSize: "13px",
              }}
            >
              Loading Chat...
            </div>
          }
        >
          <ChatScreen {...sharedScreenProps} />
        </Suspense>
      ) : (
        <BuilderScreen {...sharedScreenProps} viewMode={viewMode} />
      )}
      </ErrorBoundary>

      <CompareDirtySaveDialog
        isOpen={compareSavePromptOpen}
        workflowName={workflowName}
        isSaving={isSaving}
        saveError={compareSaveError}
        onCancel={handleCancelCompareSavePrompt}
        onSaveAndCompare={() => void handleConfirmSaveAndCompare()}
      />

      {isWorkflowsOpen && (
        <Suspense fallback={null}>
          <WorkflowsModal
            isOpen={isWorkflowsOpen}
            onClose={handleCloseWorkflows}
            currentWorkflowId={workflowId}
            onLoadTemplate={handleLoadTemplate}
            onLoadWorkflow={handleLoadWorkflow}
            onStartBlank={handleStartBlank}
            onRenamedWorkflow={handleRenamedWorkflow}
            onDeletedWorkflow={handleDeletedWorkflow}
            activeTab={workflowsModalTab}
            onTabChange={setWorkflowsModalTab}
          />
        </Suspense>
      )}

      {isWrapRepoOpen && (
        <Suspense fallback={null}>
          <WrapRepoModal
            isOpen={isWrapRepoOpen}
            onClose={handleCloseWrapRepo}
            providerProfiles={providerProfiles}
            onWorkersChanged={handleRefreshNodes}
          />
        </Suspense>
      )}
    </>
  );
};
