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
      chatTurns={props.activeRunSlice.chatTurns}
      ingestionRuns={props.activeRunSlice.ingestionRuns}
      onClearChat={props.onClearChat}
      sources={props.activeRunSlice.sources}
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
    />
  );
};
