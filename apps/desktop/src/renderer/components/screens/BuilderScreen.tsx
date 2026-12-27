import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Edge, Node } from "@xyflow/react";
import { RotateCcw, Trash2 } from "lucide-react";
import { TopBar } from "../TopBar";
import { LeftRail } from "../LeftRail";
import { Canvas } from "../Canvas";
import { ConfigPanel } from "../ConfigPanel";
import { BuilderInspectorPanel } from "../BuilderInspectorPanel";
import { Trace } from "../Trace";
import { PurgeRunsDrawer } from "../PurgeRunsDrawer";
import { buildTraceModel } from "../../utils/traceEventModel";
import {
  DEFAULT_BUILDER_SHELL_STATE,
  openPanelInMode,
  revealFailedNodeInShell,
  selectNodeInShell,
  startRunInShell,
  switchPanelMode,
  togglePaletteCollapsed,
  togglePanelCollapsed,
  type BuilderShellState,
  type InspectorMode,
} from "../../utils/builderShellUtils";
import type {
  ChatSessionSummary,
  ChatTurn,
  GraphMode,
  IndexRecord,
  KnowledgeBaseRecord,
  NodeManifest,
  ProviderCatalogEntry,
  ProviderModelsResponse,
  ProviderProfileRecord,
  RunFlowSnapshotNode,
} from "../../types";
import type { LeftRailTab, RunViewTab } from "../../utils/sessionUtils";
import type { ModeRunState } from "../../utils/modeRunState";

const RunView = lazy(() =>
  import("../RunView").then((m) => ({ default: m.RunView }))
);

export interface BuilderScreenProps {
  workflowName: string;
  savedWorkflowName: string;
  onWorkflowNameChange: (name: string) => void;
  onCommitWorkflowName: (name: string) => void;
  graphMode: GraphMode;
  viewMode: "builder" | "run";
  onGraphModeChange: (mode: GraphMode) => void;
  onOpenHome: () => void;
  onOpenWorkflows: () => void;
  onOpenCompare: () => void;
  onUndo: () => void;
  onRedo: () => void;
  canUndo: boolean;
  canRedo: boolean;
  isDirty: boolean;
  onSave: () => void;
  onOpenChat: () => void;
  onRun: () => void;
  onOpenProviders: () => void;
  readyProviderCount: number;
  isRunning: boolean;
  isCancelling: boolean;
  isSaving: boolean;
  justSaved: boolean;
  engineStatus: "connecting" | "ready" | "error";
  engineError: string | null;
  templateWarning: string | null;
  onDismissTemplateWarning: () => void;
  manifestsList: NodeManifest[];
  manifests: Record<string, NodeManifest>;
  indices: IndexRecord[];
  knowledgeBases?: KnowledgeBaseRecord[];
  onDragStartNode: (e: React.DragEvent, nodeType: string) => void;
  onAddFolderNode: () => void;
  onAddFileNode: () => void;
  onOpenWrapRepo: () => void;
  onReindex: () => void;
  onDeleteIndex: (collectionName: string) => void;
  leftRailTab: LeftRailTab;
  onLeftRailTabChange: (tab: LeftRailTab) => void;
  nodes: Node[];
  edges: Edge[];
  onNodesChange: (nodes: Node[]) => void;
  onEdgesChange: (edges: Edge[]) => void;
  selectedNodeId: string | null;
  selectedNode: Node | null;
  onNodeSelect: (nodeId: string | null) => void;
  onDropNode: (nodeType: string, position: { x: number; y: number }) => void;
  onDeleteNode: (nodeId: string) => void;
  onConfigChange: (nodeId: string, updatedConfig: Record<string, any>) => void;
  onCloseInspector: () => void;
  providerCatalog: ProviderCatalogEntry[];
  providerProfiles: ProviderProfileRecord[];
  discoveredModelsByProfile: Record<string, ProviderModelsResponse>;
  loadingModelsProfileId: string | null;
  onLoadProfileModels: (profileId: string, forceRefresh?: boolean) => void;
  // Docked RunView props preserved during pure routing refactor (Step 2)
  onBackToBuilder: () => void;
  isPrimaryRunning: boolean;
  onSendQuery: (
    queryText: string,
    options?: {
      fromNodeId?: string;
      bypassCache?: boolean;
      replaceRunId?: string;
      replaceMessageId?: string;
      targetMode?: GraphMode;
    }
  ) => void;
  onRunIngestion: (bypassCache?: boolean) => void;
  onCancelRun: () => void;
  activeRunSlice: ModeRunState;
  onClearChat: () => void;
  displayedChatTurns?: ChatTurn[];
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
  activePreviewNodes: RunFlowSnapshotNode[];
  isSnapshotStale: boolean;
  promptBanner: string | null;
  onDismissPromptBanner: () => void;
  isIngestionUpdating: boolean;
  onDraftQueryChange: (value: string) => void;
  composerFocusSeq: number;
  currentNodeIds: string[];
  onSwitchToIngestionAndReindex: () => void;
  runViewTab: RunViewTab;
  onRunViewTabChange: (tab: RunViewTab) => void;
  canvasBackground?: "dots" | "grid" | "plain";
  autoOpenTraceOnRun?: boolean;
}

export const BuilderScreen: React.FC<BuilderScreenProps> = (props) => {
  const [shellState, setShellState] = useState<BuilderShellState>(
    DEFAULT_BUILDER_SHELL_STATE
  );
  const [purgeOpen, setPurgeOpen] = useState(false);

  const nodeLabels = useMemo(() => {
    const labels: Record<string, string> = {};
    for (const node of props.nodes) {
      const manifestId =
        typeof node.data?.manifestId === "string" ? node.data.manifestId : node.id;
      labels[node.id] = manifestId.replace(/_/g, " ");
    }
    return labels;
  }, [props.nodes]);

  const traceModel = useMemo(
    () =>
      buildTraceModel(props.activeRunSlice.events, {
        nodeRuns: props.activeRunSlice.nodeRuns,
        expectedNodeIds: props.currentNodeIds,
        nodeLabels,
        isRunningOverride: props.isRunning,
        isCancelling: props.isCancelling,
      }),
    [
      props.activeRunSlice.events,
      props.activeRunSlice.nodeRuns,
      props.currentNodeIds,
      nodeLabels,
      props.isRunning,
      props.isCancelling,
    ]
  );

  // Auto-fold palette and open Trace when a run starts in Builder mode (Builder C).
  const prevRunningRef = useRef(props.isRunning);
  useEffect(() => {
    if (
      !prevRunningRef.current &&
      props.isRunning &&
      props.viewMode === "builder" &&
      props.autoOpenTraceOnRun !== false
    ) {
      setShellState((prev) => startRunInShell(prev));
    }
    prevRunningRef.current = props.isRunning;
  }, [props.isRunning, props.viewMode, props.autoOpenTraceOnRun]);

  // Auto-select newly failed node and reveal Trace mode (Builder D).
  const prevFailedNodeRef = useRef<string | null>(traceModel.failedNodeId);
  useEffect(() => {
    const nextFailed = traceModel.failedNodeId;
    if (
      nextFailed &&
      nextFailed !== prevFailedNodeRef.current &&
      props.viewMode === "builder" &&
      !props.isRunning
    ) {
      props.onNodeSelect(nextFailed);
      setShellState((prev) => revealFailedNodeInShell(prev));
    }
    prevFailedNodeRef.current = nextFailed;
  }, [traceModel.failedNodeId, props.viewMode, props.isRunning, props.onNodeSelect]);

  const latestQueryText = useMemo(() => {
    const turns = props.activeRunSlice.chatTurns;
    const latestTurnQuery = turns.length > 0 ? turns[turns.length - 1].query : "";
    return (
      props.activeRunSlice.runSnapshot?.queryText ||
      props.activeRunSlice.draftQuery.trim() ||
      latestTurnQuery ||
      ""
    );
  }, [
    props.activeRunSlice.chatTurns,
    props.activeRunSlice.runSnapshot?.queryText,
    props.activeRunSlice.draftQuery,
  ]);

  const handleRetryNode = useCallback(
    (nodeId: string) => {
      if (props.isRunning) return;
      if (props.graphMode === "ingestion") {
        props.onSendQuery("", { fromNodeId: nodeId, targetMode: "ingestion" });
        return;
      }
      if (!latestQueryText) {
        props.onOpenChat();
        return;
      }
      props.onSendQuery(latestQueryText, {
        fromNodeId: nodeId,
        targetMode: "query",
      });
    },
    [props, latestQueryText]
  );

  const handleOpenConfigFromTrace = useCallback(
    (nodeId: string) => {
      props.onNodeSelect(nodeId);
      setShellState((prev) => openPanelInMode(prev, "config"));
    },
    [props]
  );

  const handleSelectTraceNode = useCallback(
    (nodeId: string) => {
      props.onNodeSelect(nodeId);
    },
    [props]
  );

  const handleTogglePalette = useCallback(() => {
    setShellState((prev) => togglePaletteCollapsed(prev));
  }, []);

  const handleExpandPaletteToTab = useCallback(
    (tab: LeftRailTab) => {
      props.onLeftRailTabChange(tab);
      setShellState((prev) => ({ ...prev, paletteCollapsed: false }));
    },
    [props]
  );

  const handleTogglePanel = useCallback(() => {
    setShellState((prev) => togglePanelCollapsed(prev));
  }, []);

  const handlePanelModeChange = useCallback((mode: InspectorMode) => {
    setShellState((prev) => switchPanelMode(prev, mode));
  }, []);

  const handleExpandPanelToMode = useCallback((mode: InspectorMode) => {
    setShellState((prev) => openPanelInMode(prev, mode));
  }, []);

  const handleNodeSelect = useCallback(
    (nodeId: string | null) => {
      props.onNodeSelect(nodeId);
      setShellState((prev) => selectNodeInShell(prev, nodeId));
    },
    [props]
  );

  const handleCloseConfig = useCallback(() => {
    props.onCloseInspector();
    setShellState((prev) => ({ ...prev, panelCollapsed: true }));
  }, [props]);

  return (
    <div className="rs-builder-shell">
      <TopBar
        workflowName={props.workflowName}
        savedWorkflowName={props.savedWorkflowName}
        onWorkflowNameChange={props.onWorkflowNameChange}
        onCommitWorkflowName={props.onCommitWorkflowName}
        graphMode={props.graphMode}
        viewMode={props.viewMode}
        onGraphModeChange={props.onGraphModeChange}
        onOpenHome={props.onOpenHome}
        onOpenWorkflows={props.onOpenWorkflows}
        onOpenCompare={props.onOpenCompare}
        onUndo={props.onUndo}
        onRedo={props.onRedo}
        canUndo={props.canUndo}
        canRedo={props.canRedo}
        isDirty={props.isDirty}
        onSave={props.onSave}
        onOpenChat={props.onOpenChat}
        onRun={props.onRun}
        onCancelRun={props.onCancelRun}
        onOpenProviders={props.onOpenProviders}
        readyProviderCount={props.readyProviderCount}
        isRunning={props.isRunning}
        isCancelling={props.isCancelling}
        isSaving={props.isSaving}
        justSaved={props.justSaved}
      />

      {props.engineStatus !== "ready" && (
        <div
          style={{
            padding: "6px 16px",
            backgroundColor:
              props.engineStatus === "error"
                ? "color-mix(in srgb, var(--status-error) 18%, var(--bg-primary))"
                : "color-mix(in srgb, var(--accent-primary) 12%, var(--bg-secondary))",
            color:
              props.engineStatus === "error"
                ? "var(--status-error)"
                : "var(--text-primary)",
            fontSize: "12px",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <span>
            {props.engineStatus === "connecting"
              ? "Starting local Ragshell Python engine..."
              : `Engine connection failed: ${props.engineError || "Could not reach Python backend"}`}
          </span>
        </div>
      )}

      {props.templateWarning && (
        <div
          role="alert"
          style={{
            padding: "6px 16px",
            backgroundColor: "color-mix(in srgb, var(--status-warning) 16%, var(--bg-primary))",
            color: "var(--status-warning)",
            fontSize: "12px",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <span>{props.templateWarning}</span>
          <button
            type="button"
            onClick={props.onDismissTemplateWarning}
            style={{
              background: "none",
              border: "none",
              color: "var(--status-warning)",
              cursor: "pointer",
              fontSize: "12px",
              fontWeight: 600,
            }}
          >
            Dismiss
          </button>
        </div>
      )}

      <div className="rs-builder-workspace">
        <LeftRail
          manifests={props.manifestsList}
          indices={props.indices}
          onDragStartNode={props.onDragStartNode}
          onAddFolderNode={props.onAddFolderNode}
          onAddFileNode={props.onAddFileNode}
          onOpenWrapRepo={props.onOpenWrapRepo}
          onReindex={props.onReindex}
          onDeleteIndex={props.onDeleteIndex}
          activeTab={props.leftRailTab}
          onTabChange={props.onLeftRailTabChange}
          collapsed={shellState.paletteCollapsed}
          onToggleCollapse={handleTogglePalette}
          onExpandToTab={handleExpandPaletteToTab}
        />

        <Canvas
          nodes={props.nodes}
          edges={props.edges}
          onNodesChange={props.onNodesChange}
          onEdgesChange={props.onEdgesChange}
          manifests={props.manifests}
          onNodeSelect={handleNodeSelect}
          onDropNode={props.onDropNode}
          onDeleteNode={props.onDeleteNode}
          canvasBackground={props.canvasBackground}
        />

        {props.viewMode === "builder" ? (
          <BuilderInspectorPanel
            collapsed={shellState.panelCollapsed}
            mode={shellState.panelMode}
            hasSelectedNode={Boolean(props.selectedNodeId && props.selectedNode)}
            isRunning={props.isRunning}
            onToggleCollapse={handleTogglePanel}
            onModeChange={handlePanelModeChange}
            onExpandToMode={handleExpandPanelToMode}
            configContent={
              <ConfigPanel
                nodeId={props.selectedNodeId}
                manifest={
                  props.selectedNode
                    ? props.manifests[props.selectedNode.data.manifestId as string]
                    : null
                }
                config={
                  props.selectedNode
                    ? (props.selectedNode.data.config as Record<string, any>) || {}
                    : {}
                }
                onConfigChange={props.onConfigChange}
                onDeleteNode={props.onDeleteNode}
                onClose={handleCloseConfig}
                readOnly={props.isRunning}
                providerCatalog={props.providerCatalog}
                providerProfiles={props.providerProfiles}
                discoveredModelsByProfile={props.discoveredModelsByProfile}
                loadingModelsProfileId={props.loadingModelsProfileId}
                onLoadProfileModels={props.onLoadProfileModels}
                onOpenProviders={props.onOpenProviders}
                knowledgeBases={props.knowledgeBases}
              />
            }
            traceContent={
              <div className="rs-inspector-trace-wrap">
                <Trace
                  events={props.activeRunSlice.events}
                  nodeRuns={props.activeRunSlice.nodeRuns}
                  expectedNodeIds={
                    props.isRunning ||
                    props.activeRunSlice.events.length > 0 ||
                    props.activeRunSlice.nodeRuns.length > 0
                      ? props.currentNodeIds
                      : []
                  }
                  nodeLabels={nodeLabels}
                  isRunning={props.isRunning}
                  isCancelling={props.isCancelling}
                  isStale={props.isSnapshotStale}
                  selectedNodeId={props.selectedNodeId}
                  onSelectNode={handleSelectTraceNode}
                  onRetryNode={handleRetryNode}
                  onOpenConfig={handleOpenConfigFromTrace}
                  footerActions={
                    <div className="rs-trace-footer-actions">
                      <button
                        type="button"
                        className="rs-theme-btn rs-theme-btn-ghost rs-theme-btn-sm"
                        aria-expanded={purgeOpen}
                        onClick={() => setPurgeOpen((v) => !v)}
                      >
                        <Trash2 size={12} aria-hidden="true" />
                        <span>Purge runs</span>
                      </button>
                      {!props.isRunning && (props.graphMode === "ingestion" || Boolean(latestQueryText)) && (
                        <button
                          type="button"
                          className="rs-theme-btn rs-theme-btn-outline rs-theme-btn-sm"
                          onClick={props.onRun}
                        >
                          <RotateCcw size={12} aria-hidden="true" />
                          <span>Re-run</span>
                        </button>
                      )}
                    </div>
                  }
                />

                <PurgeRunsDrawer open={purgeOpen} isRunning={props.isRunning} />
              </div>
            }
          />
        ) : (
          <Suspense fallback={null}>
            <RunView
              onBackToBuilder={props.onBackToBuilder}
              graphMode={props.graphMode}
              isRunning={props.isPrimaryRunning}
              isCancelling={props.isCancelling}
              onSendQuery={props.onSendQuery}
              onRunIngestion={props.onRunIngestion}
              onCancelRun={props.onCancelRun}
              streamingAnswer={props.activeRunSlice.streamingAnswer}
              chatTurns={props.displayedChatTurns ?? props.activeRunSlice.chatTurns}
              ingestionRuns={props.activeRunSlice.ingestionRuns}
              onClearChat={props.onClearChat}
              chatSessions={props.chatSessions}
              activeChatSessionId={props.activeChatSessionId}
              onNewChatSession={props.onNewChatSession}
              sources={props.activeRunSlice.sources}
              sourcesRunId={props.activeRunSlice.latestRunId}
              nodeRuns={props.activeRunSlice.nodeRuns}
              events={props.activeRunSlice.events}
              nodeRunStates={props.activeRunSlice.nodeRunStates}
              runSnapshot={props.activeRunSlice.runSnapshot}
              activePreviewNodes={props.activePreviewNodes}
              isSnapshotStale={props.isSnapshotStale}
              traceHydration={props.activeRunSlice.traceHydration}
              launchStatusNote={props.activeRunSlice.launchStatusNote}
              activeRunNotice={props.activeRunSlice.activeRunNotice}
              promptBanner={props.promptBanner}
              onDismissPromptBanner={props.onDismissPromptBanner}
              isIngestionUpdating={props.isIngestionUpdating}
              draftQuery={props.activeRunSlice.draftQuery}
              onDraftQueryChange={props.onDraftQueryChange}
              composerFocusSeq={props.composerFocusSeq}
              indices={props.indices}
              currentNodeIds={props.currentNodeIds}
              onSwitchToIngestionAndReindex={props.onSwitchToIngestionAndReindex}
              activeTab={props.runViewTab}
              onTabChange={props.onRunViewTabChange}
              onOpenCompare={props.onOpenCompare}
            />
          </Suspense>
        )}
      </div>
    </div>
  );
};
