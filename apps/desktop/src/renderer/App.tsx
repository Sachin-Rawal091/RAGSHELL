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
import { TopBar } from "./components/TopBar";
import { LeftRail } from "./components/LeftRail";
import { Canvas } from "./components/Canvas";
import { ConfigPanel } from "./components/ConfigPanel";

const RunView = lazy(() =>
  import("./components/RunView").then((m) => ({ default: m.RunView }))
);
const ComparisonPage = lazy(() =>
  import("./components/ComparisonPage").then((m) => ({ default: m.ComparisonPage }))
);

const WorkflowsModal = lazy(() =>
  import("./components/WorkflowsModal").then((m) => ({ default: m.WorkflowsModal }))
);
const ProviderSettingsModal = lazy(() =>
  import("./components/ProviderSettingsModal").then((m) => ({
    default: m.ProviderSettingsModal,
  }))
);
const WrapRepoModal = lazy(() =>
  import("./components/WrapRepoModal").then((m) => ({ default: m.WrapRepoModal }))
);
import {
  NodeExecutionState,
  NodeManifest,
  GraphMode,
  ProviderCatalogEntry,
  ProviderModelsResponse,
  ProviderProfileRecord,
  SavedWorkflowRecord,
  IndexRecord,
  WorkflowTemplateDetail,
} from "./types";
import {
  cancelRun,
  deleteIndex,
  discoverProviderModels,
  executeWithTrustPrompt,
  fetchIndices,
  fetchNodes,
  fetchProviderCatalog,
  getRunDetails,
  listWorkflows,
  saveWorkflow,
  selectLocalPath,
  startRun,
  subscribeToRunEvents,
} from "./api";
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
  computeMultiModeDirty,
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
import { CompareRouteParams, buildCompareUrl, parseAppRoute } from "./utils/routeUtils";
import { useAccessibleModal } from "./utils/useAccessibleModal";
import { Button } from "./components/ui/primitives";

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
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 1200,
        backgroundColor: "rgba(2, 6, 23, 0.72)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "16px",
      }}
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
        style={{
          width: "100%",
          maxWidth: "440px",
          backgroundColor: "var(--rs-surface)",
          border: "1px solid var(--rs-border-strong)",
          borderRadius: "10px",
          padding: "18px 20px",
          color: "var(--rs-fg)",
          boxShadow: "0 20px 50px rgba(0, 0, 0, 0.55)",
        }}
      >
        <h2
          id="cmp-dirty-save-title"
          style={{ margin: "0 0 8px", fontSize: "15px", fontWeight: 600 }}
        >
          Save changes before comparing?
        </h2>
        <p
          style={{
            margin: "0 0 14px",
            fontSize: "13px",
            lineHeight: 1.5,
            color: "var(--rs-fg-muted)",
          }}
        >
          You have unsaved edits to <strong style={{ color: "var(--rs-fg)" }}>{workflowName}</strong>.
          Workflow Comparison runs against saved workflow snapshots so benchmark inputs and results
          remain reproducible.
        </p>
        {saveError && (
          <div
            role="alert"
            className="rs-cmp-alert rs-cmp-alert-danger"
            style={{ marginBottom: "14px" }}
          >
            <span>{saveError}</span>
          </div>
        )}
        <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
          <Button variant="secondary" size="md" onClick={onCancel} disabled={isSaving}>
            Cancel
          </Button>
          <Button variant="primary" size="md" onClick={onSaveAndCompare} disabled={isSaving}>
            {isSaving ? "Saving..." : "Save & Compare"}
          </Button>
        </div>
      </div>
    </div>
  );
};

export const App: React.FC = () => {
  const [initialSession] = useState<PersistedUiSessionV1 | null>(() => loadStoredUiSession());
  const initialSessionRef = useRef<PersistedUiSessionV1 | null>(initialSession);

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

  // Layout View State: builder vs run (Decision L1)
  const [viewMode, setViewMode] = useState<"builder" | "run">(
    () => initialSession?.viewMode ?? "builder"
  );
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
  const [providerCatalog, setProviderCatalog] = useState<ProviderCatalogEntry[]>([]);
  const [providerProfiles, setProviderProfiles] = useState<ProviderProfileRecord[]>([]);
  const [discoveredModelsByProfile, setDiscoveredModelsByProfile] = useState<
    Record<string, ProviderModelsResponse>
  >({});
  const [loadingModelsProfileId, setLoadingModelsProfileId] = useState<string | null>(null);
  const [envFile, setEnvFile] = useState<string | null>(null);
  const [isProvidersOpen, setIsProvidersOpen] = useState(
    () => initialSession?.openModal === "providers"
  );
  const [hasOpenedProviders, setHasOpenedProviders] = useState(
    () => initialSession?.openModal === "providers"
  );
  const [isWrapRepoOpen, setIsWrapRepoOpen] = useState(
    () => initialSession?.openModal === "wrap_repo"
  );
  const [hasOpenedWrapRepo, setHasOpenedWrapRepo] = useState(
    () => initialSession?.openModal === "wrap_repo"
  );
  const [isWorkflowsOpen, setIsWorkflowsOpen] = useState(
    () => initialSession?.openModal === "workflows"
  );
  const [hasOpenedWorkflows, setHasOpenedWorkflows] = useState(
    () => initialSession?.openModal === "workflows"
  );
  const [justSaved, setJustSaved] = useState(false);
  const [templateWarning, setTemplateWarning] = useState<string | null>(null);
  const [engineStatus, setEngineStatus] = useState<"connecting" | "ready" | "error">("connecting");
  const [engineError, setEngineError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [route, setRoute] = useState<CompareRouteParams>(() =>
    parseAppRoute(window.location.pathname, window.location.search)
  );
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

  // Load indices from engine
  const loadIndices = useCallback(() => {
    fetchIndices()
      .then((data) => setIndices(data))
      .catch((err) => console.error("Failed to fetch indices:", err));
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
      if (options?.targetViewMode === "run") {
        setRunViewTab("answer");
      }
      setViewMode(options?.targetViewMode ?? "builder");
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

  const handleExecuteRun = useCallback(
    async (
      queryText: string,
      options?: {
        fromNodeId?: string;
        bypassCache?: boolean;
        replaceRunId?: string;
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
      await runController.run({
        mode: targetMode,
        nodes: targetNodes,
        edges: targetEdges,
        workflowId: workflowIdRef.current,
        workflowName: workflowNameRef.current,
        queryText,
        replaceRunId: options?.replaceRunId,
        fromNodeId: options?.fromNodeId,
        bypassCache: options?.bypassCache,
      });
    },
    [runController]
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
    if (viewMode !== "run" || !activeRunSlice.runSnapshot) return false;
    if (activeRunSlice.runSnapshot.mode !== graphMode) return false;
    return activeRunSlice.runSnapshot.signature !== computeSnapshotSignature(nodes, edges);
  }, [viewMode, activeRunSlice.runSnapshot, graphMode, nodes, edges]);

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
      const runState = activeRunSlice.nodeRunStates[n.id];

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
  }, [nodes, indexStatusByCollection, activeRunSlice.nodeRunStates, handleDeleteNode]);

  const handleOpenWorkflows = useCallback(() => {
    setHasOpenedWorkflows(true);
    setIsWorkflowsOpen(true);
  }, []);
  const handleCloseWorkflows = useCallback(() => setIsWorkflowsOpen(false), []);
  const handleOpenProviders = useCallback(() => {
    setHasOpenedProviders(true);
    setIsProvidersOpen(true);
  }, []);
  const handleCloseProviders = useCallback(() => setIsProvidersOpen(false), []);
  const handleOpenWrapRepo = useCallback(() => {
    setHasOpenedWrapRepo(true);
    setIsWrapRepoOpen(true);
  }, []);
  const handleCloseWrapRepo = useCallback(() => setIsWrapRepoOpen(false), []);
  const handleRefreshNodes = useCallback(() => {
    fetchNodes()
      .then((data) => setManifestsList(data))
      .catch(() => {});
  }, []);
  const handleCloseInspector = useCallback(() => setSelectedNodeId(null), []);
  const handleBackToBuilder = useCallback(() => setViewMode("builder"), []);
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
      setCanvasHistory(result.history);
      setNodesSync(result.snapshot.nodes);
      setEdgesSync(
        decorateEdgesWithPortColors(result.snapshot.edges, result.snapshot.nodes, manifests)
      );
    },
    [canvasHistory, nodes, edges, manifests, setEdgesSync, setNodesSync]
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

  const isDirty = useMemo(() => {
    if (!hasSeededInitialRef.current) return false;
    if (workflowName.trim() !== savedWorkflowName) return true;
    const activeSignature = computeGraphDirtySignature(nodes, edges);
    return computeMultiModeDirty({
      activeMode: graphMode,
      activeSignature,
      inactiveSignature: inactiveDirtySignature,
      savedSignatures,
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
    if (!isDirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [isDirty]);

  const handleOpenChat = useCallback(() => {
    setViewMode("run");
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
    if (!decision.shouldExecute) {
      setRunViewTab("answer");
      setPromptBanner(
        "Enter a question below and press Enter (or Run) to execute your query graph."
      );
      setComposerFocusSeq((s) => s + 1);
      return;
    }
    const shouldReplaceFailedLatest =
      targetMode === "query" &&
      !modeSlice.draftQuery.trim() &&
      Boolean(latestTurn) &&
      (latestTurn!.status === "error" || latestTurn!.status === "cancelled") &&
      latestTurn!.query.trim() === decision.queryText;
    void handleExecuteRun(decision.queryText, {
      targetMode,
      replaceRunId: shouldReplaceFailedLatest ? latestTurn!.runId : undefined,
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
    runController.clearModePresentationHistory(graphModeRef.current);
  }, [runController]);

  const handleDraftQueryChange = useCallback(
    (nextDraft: string) => {
      runController.setDraftQuery(nextDraft);
    },
    [runController]
  );

  useEffect(() => {
    const onPopState = () => {
      setRoute(parseAppRoute(window.location.pathname, window.location.search));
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
    if (window.location.pathname !== "/" || window.location.search !== "") {
      window.history.pushState(null, "", "/");
    }
    setRoute({ page: "builder", a: "", b: "", cid: "" });
    void loadIndices();
  }, [loadIndices]);

  const handleOpenCompare = useCallback(async () => {
    if (isDirty) {
      setCompareSaveError(null);
      setCompareSavePromptOpen(true);
      return;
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
  }, [isDirty, navigateToCompare]);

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
      : isProvidersOpen
      ? "providers"
      : isWrapRepoOpen
      ? "wrap_repo"
      : null;

    const currentSlice = modeRunStates[graphMode];
    const serializedModes = serializeModeRunStates(modeRunStates);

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
      chatTurns: serializedModes.query.chatTurns,
      runSnapshot: currentSlice.runSnapshot,
      lastRunId: currentSlice.latestRunId,
      modeRunStates: serializedModes,
    };
  }, [
    nodes,
    edges,
    graphMode,
    queryGraphState,
    ingestionGraphState,
    initializedModes,
    isWorkflowsOpen,
    isProvidersOpen,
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
          onUrlParamsChange={handleCompareUrlParamsChange}
          onBackToBuilder={handleBackFromCompare}
        />
      </Suspense>
    ) : (
      <div
        style={{
          height: "100vh",
          display: "flex",
          flexDirection: "column",
          backgroundColor: "var(--rs-bg)",
          color: "var(--rs-fg)",
        }}
      >
        <div
          style={{
            padding: "10px 18px",
            borderBottom: "1px solid var(--rs-border)",
            backgroundColor: "var(--rs-surface)",
            display: "flex",
            alignItems: "center",
            gap: "12px",
          }}
        >
          <Button variant="secondary" size="sm" onClick={handleBackFromCompare}>
            Back to Builder
          </Button>
          <span style={{ fontSize: "14px", fontWeight: 600 }}>Workflow Comparison</span>
        </div>
        <div
          role={engineStatus === "error" ? "alert" : "status"}
          style={{
            padding: "16px 20px",
            margin: "24px auto",
            maxWidth: "560px",
            backgroundColor: engineStatus === "error" ? "#7f1d1d" : "#1e3a8a",
            borderRadius: "8px",
            fontSize: "13px",
          }}
        >
          {engineStatus === "connecting"
            ? "Starting local Ragshell Python engine..."
            : `Engine connection failed: ${engineError || "Could not reach Python backend"}`}
        </div>
      </div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100vh", width: "100vw", overflow: "hidden" }}>
      {/* Top Bar */}
      <TopBar
        workflowName={workflowName}
        savedWorkflowName={savedWorkflowName}
        onWorkflowNameChange={setWorkflowNameSync}
        onCommitWorkflowName={handleCommitWorkflowName}
        graphMode={graphMode}
        viewMode={viewMode}
        onGraphModeChange={handleGraphModeChange}
        onOpenWorkflows={handleOpenWorkflows}
        onOpenCompare={() => void handleOpenCompare()}
        onUndo={handleUndo}
        onRedo={handleRedo}
        canUndo={canvasHistory.past.length > 0}
        canRedo={canvasHistory.future.length > 0}
        isDirty={isDirty}
        onSave={handleSave}
        onOpenChat={handleOpenChat}
        onRun={handleRunFromTopBar}
        onOpenProviders={handleOpenProviders}
        readyProviderCount={readyProviderCount}
        isRunning={isModeBusyActive}
        isCancelling={isActiveCancelling}
        isSaving={isSaving}
        justSaved={justSaved}
      />

      {/* Engine Connecting / Error Banner */}
      {engineStatus !== "ready" && (
        <div
          style={{
            padding: "6px 16px",
            backgroundColor: engineStatus === "error" ? "#7f1d1d" : "#1e3a8a",
            color: "#f8fafc",
            fontSize: "12px",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <span>
            {engineStatus === "connecting"
              ? "Starting local Ragshell Python engine..."
              : `Engine connection failed: ${engineError || "Could not reach Python backend"}`}
          </span>
        </div>
      )}

      {templateWarning && (
        <div
          role="alert"
          style={{
            padding: "6px 16px",
            backgroundColor: "#78350f",
            color: "#fef3c7",
            fontSize: "12px",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <span>{templateWarning}</span>
          <button
            type="button"
            onClick={() => setTemplateWarning(null)}
            style={{
              background: "none",
              border: "none",
              color: "#fde68a",
              cursor: "pointer",
              fontSize: "12px",
              fontWeight: 600,
            }}
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Main Workspace: Left Rail + Canvas + Right Docked Panel */}
      <div style={{ display: "flex", flex: 1, position: "relative", overflow: "hidden" }}>
        <LeftRail
          manifests={manifestsList}
          indices={indices}
          onDragStartNode={handleDragStartNode}
          onAddFolderNode={handleAddFolderSource}
          onAddFileNode={handleAddFileSource}
          onOpenWrapRepo={handleOpenWrapRepo}
          onReindex={handleReindexMode}
          onDeleteIndex={handleDeleteIndex}
          activeTab={leftRailTab}
          onTabChange={setLeftRailTab}
        />

        <Canvas
          nodes={enrichedNodes}
          edges={edges}
          onNodesChange={setNodesSync}
          onEdgesChange={setEdgesSync}
          manifests={manifests}
          onNodeSelect={setSelectedNodeId}
          onDropNode={handleDropNode}
          onDeleteNode={handleDeleteNode}
        />

        {/* Right Docked Panel: Config in Builder Mode, RunView in Run Mode (Decision L1) */}
        {viewMode === "builder" ? (
          <ConfigPanel
            nodeId={selectedNodeId}
            manifest={selectedNode ? manifests[selectedNode.data.manifestId as string] : null}
            config={selectedNode ? (selectedNode.data.config as Record<string, any>) || {} : {}}
            onConfigChange={handleConfigChange}
            onDeleteNode={handleDeleteNode}
            onClose={handleCloseInspector}
            providerCatalog={providerCatalog}
            providerProfiles={providerProfiles}
            discoveredModelsByProfile={discoveredModelsByProfile}
            loadingModelsProfileId={loadingModelsProfileId}
            onLoadProfileModels={ensureProfileModelsLoaded}
            onOpenProviders={handleOpenProviders}
          />
        ) : (
          <Suspense fallback={null}>
            <RunView
              onBackToBuilder={handleBackToBuilder}
              graphMode={graphMode}
              isRunning={isPrimaryRunning}
              isCancelling={isActiveCancelling}
              onSendQuery={handleExecuteRun}
              onRunIngestion={handleRunIngestion}
              onCancelRun={handleCancelRun}
              streamingAnswer={activeRunSlice.streamingAnswer}
              chatTurns={activeRunSlice.chatTurns}
              ingestionRuns={activeRunSlice.ingestionRuns}
              onClearChat={handleClearChat}
              sources={activeRunSlice.sources}
              nodeRuns={activeRunSlice.nodeRuns}
              events={activeRunSlice.events}
              nodeRunStates={activeRunSlice.nodeRunStates}
              runSnapshot={activeRunSlice.runSnapshot}
              activePreviewNodes={activePreviewNodes}
              isSnapshotStale={isSnapshotStale}
              traceHydration={activeRunSlice.traceHydration}
              launchStatusNote={activeRunSlice.launchStatusNote}
              activeRunNotice={activeRunSlice.activeRunNotice}
              promptBanner={promptBanner}
              onDismissPromptBanner={handleDismissPromptBanner}
              isIngestionUpdating={isIngestionUpdating}
              draftQuery={activeRunSlice.draftQuery}
              onDraftQueryChange={handleDraftQueryChange}
              composerFocusSeq={composerFocusSeq}
              indices={indices}
              currentNodeIds={currentNodeIds}
              onSwitchToIngestionAndReindex={handleSwitchToIngestionAndReindex}
              activeTab={runViewTab}
              onTabChange={setRunViewTab}
              onOpenCompare={() => void handleOpenCompare()}
            />
          </Suspense>
        )}
      </div>

      <CompareDirtySaveDialog
        isOpen={compareSavePromptOpen}
        workflowName={workflowName}
        isSaving={isSaving}
        saveError={compareSaveError}
        onCancel={handleCancelCompareSavePrompt}
        onSaveAndCompare={() => void handleConfirmSaveAndCompare()}
      />

      {hasOpenedWorkflows && (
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

      {hasOpenedProviders && (
        <Suspense fallback={null}>
          <ProviderSettingsModal
            isOpen={isProvidersOpen}
            onClose={handleCloseProviders}
            catalog={providerCatalog}
            profiles={providerProfiles}
            envFile={envFile}
            onCatalogUpdated={loadProviders}
            selectedProfileId={selectedProviderProfileId}
            onSelectProfileId={setSelectedProviderProfileId}
          />
        </Suspense>
      )}

      {hasOpenedWrapRepo && (
        <Suspense fallback={null}>
          <WrapRepoModal
            isOpen={isWrapRepoOpen}
            onClose={handleCloseWrapRepo}
            providerProfiles={providerProfiles}
            onWorkersChanged={handleRefreshNodes}
          />
        </Suspense>
      )}
    </div>
  );
};
