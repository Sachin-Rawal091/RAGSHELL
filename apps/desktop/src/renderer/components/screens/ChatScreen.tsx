import React from "react";
import type { BuilderScreenProps } from "./BuilderScreen";
import { RunView } from "../RunView";

export type ChatScreenProps = Omit<BuilderScreenProps, "viewMode">;

/**
 * Full-focus Chat screen (/chat) matching approved Stitch chat-active.png & chat-states.png.
 * Reuses the shared Trace component via RunView (layout="full") with a single top-bar Compare button.
 */
export const ChatScreen: React.FC<ChatScreenProps> = (props) => {
  return (
    <RunView
      layout="full"
      workflowName={props.workflowName}
      onOpenProviders={props.onOpenProviders}
      readyProviderCount={props.readyProviderCount}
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
      onSelectNodeInBuilder={props.onNodeSelect}
      chatSessions={props.chatSessions}
      activeChatSessionId={props.activeChatSessionId}
      chatSessionFilter={props.chatSessionFilter}
      chatSidebarOpen={props.chatSidebarOpen}
      chatInspectorOpen={props.chatInspectorOpen}
      chatSessionsLoading={props.chatSessionsLoading}
      chatSessionsError={props.chatSessionsError}
      chatSessionsNextCursor={props.chatSessionsNextCursor}
      chatSessionsLoadingMore={props.chatSessionsLoadingMore}
      chatMessagesHasMore={props.chatMessagesHasMore}
      chatMessagesLoadingMore={props.chatMessagesLoadingMore}
      selectedChatTurnRunId={props.selectedChatTurnRunId}
      traceMissingNotice={props.traceMissingNotice}
      onChatSessionFilterChange={props.onChatSessionFilterChange}
      onToggleChatSidebar={props.onToggleChatSidebar}
      onToggleChatInspector={props.onToggleChatInspector}
      onSelectChatSession={props.onSelectChatSession}
      onNewChatSession={props.onNewChatSession}
      onRenameChatSession={props.onRenameChatSession}
      onDeleteChatSession={props.onDeleteChatSession}
      onLoadMoreChatSessions={props.onLoadMoreChatSessions}
      onLoadEarlierChatMessages={props.onLoadEarlierChatMessages}
      onSelectChatTurn={props.onSelectChatTurn}
      onDismissChatSessionsError={props.onDismissChatSessionsError}
    />
  );
};
