import type { Edge, Node } from "@xyflow/react";
import type {
  GraphDefinition,
  GraphMode,
  ReplayStatusEvent,
  RunDetailsResponse,
  RunEvent,
  SubscribeRunEventsOptions,
} from "../types";
import {
  buildGraphDefinition,
  buildRunFlowSnapshot,
  createInitialModeRunStates,
  extractTokenText,
  getPrimaryActiveRunId,
  isModeBusy,
  routeRunUpdate,
  type ModeRunStates,
  type PendingRunBuffer,
  type RunStateAction,
} from "./modeRunState";

export interface WebSocketLike {
  readyState?: number;
  close: (code?: number, reason?: string) => void;
}

export interface RunControllerApi {
  startRun: (
    graph: GraphDefinition,
    inputs: Record<string, unknown>,
    options?: {
      workflowId?: string;
      runId?: string;
      wait?: boolean;
      fromNodeId?: string;
      bypassCache?: boolean;
    }
  ) => Promise<{ run_id: string; status?: string; result?: unknown }>;
  cancelRun: (runId: string) => Promise<{ status: string; run_id: string }>;
  getRunDetails: (runId: string) => Promise<RunDetailsResponse>;
  executeWithTrustPrompt?: <T>(fn: () => Promise<T>) => Promise<T>;
  subscribeToRunEvents: (
    runId: string,
    onEvent: (event: RunEvent) => void,
    onError?: (err: unknown) => void,
    options?: SubscribeRunEventsOptions
  ) => Promise<WebSocketLike>;
}

export interface TimerApi {
  setTimeout: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (id: ReturnType<typeof setTimeout>) => void;
  requestFrame: (cb: () => void) => number;
  cancelFrame: (id: number) => void;
  now: () => number;
}

export interface RunControllerOptions {
  api: RunControllerApi;
  timers?: Partial<TimerApi>;
  initialStates?: ModeRunStates;
  generateRunId?: () => string;
  watchdogMs?: number;
  reconcilePollMs?: number;
  maxReconnectTries?: number;
  reconnectBaseMs?: number;
}

export interface LaunchRunParams {
  mode: GraphMode;
  nodes: Node[];
  edges: Edge[];
  workflowId: string;
  workflowName: string;
  queryText?: string;
  replaceRunId?: string;
  fromNodeId?: string;
  bypassCache?: boolean;
  draftBackupOnReject?: string;
}

export interface LaunchRunResult {
  started: boolean;
  runId?: string;
  reason?: "busy" | "disposed" | "validation_error" | "rejected";
  error?: string;
}

const DEFAULT_WATCHDOG_MS = 20_000;
const DEFAULT_RECONCILE_POLL_MS = 5_000;
const DEFAULT_MAX_RECONNECT_TRIES = 3;
const DEFAULT_RECONNECT_BASE_MS = 500;

function createDefaultTimers(): TimerApi {
  const raf =
    typeof globalThis.requestAnimationFrame === "function"
      ? (cb: () => void) => globalThis.requestAnimationFrame(() => cb())
      : (cb: () => void) => Number(globalThis.setTimeout(cb, 16));
  const caf =
    typeof globalThis.cancelAnimationFrame === "function"
      ? (id: number) => globalThis.cancelAnimationFrame(id)
      : (id: number) => globalThis.clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
  return {
    setTimeout: (cb, ms) => globalThis.setTimeout(cb, ms),
    clearTimeout: (id) => globalThis.clearTimeout(id),
    requestFrame: raf,
    cancelFrame: caf,
    now: () => Date.now(),
  };
}

function defaultRunIdGenerator(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) {
    return `run_${uuid.replace(/-/g, "")}`;
  }
  const rand = Math.random().toString(36).slice(2, 10);
  return `run_${Date.now().toString(36)}_${rand}`;
}

function extractHttpStatus(err: unknown): number | null {
  if (!err || typeof err !== "object") return null;
  const candidate = (err as { status?: unknown }).status;
  return typeof candidate === "number" ? candidate : null;
}

function isAbortOrTrustDecline(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: unknown }).name;
  const msg = String((err as { message?: unknown }).message ?? "").toLowerCase();
  return (
    name === "AbortError" ||
    msg.includes("cancel") ||
    msg.includes("declined") ||
    msg.includes("not approved")
  );
}

function batchEventsForFlush(rawEvents: RunEvent[]): RunEvent[] {
  if (rawEvents.length <= 1) return rawEvents;
  const compacted: RunEvent[] = [];
  for (const ev of rawEvents) {
    const prev = compacted[compacted.length - 1];
    const prevToken = prev && prev.type === "token" ? extractTokenText(prev.data) : null;
    const curToken = ev.type === "token" ? extractTokenText(ev.data) : null;
    if (prev && prevToken !== null && curToken !== null) {
      compacted[compacted.length - 1] = {
        ...ev,
        data: prevToken + curToken,
      };
    } else {
      compacted.push(ev);
    }
  }
  return compacted;
}

export class RunController {
  private states: ModeRunStates;
  private listeners = new Set<() => void>();
  private api: RunControllerApi;
  private timers: TimerApi;
  private generateRunId: () => string;
  private watchdogMs: number;
  private reconcilePollMs: number;
  private maxReconnectTries: number;
  private reconnectBaseMs: number;

  private sockets = new Map<string, WebSocketLike>();
  private buffers = new Map<string, PendingRunBuffer>();
  private rafIds = new Map<string, number>();
  private watchdogTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private reconcileTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private inFlightReconciles = new Map<string, Promise<void>>();
  private inFlightLaunches = new Map<string, Promise<void>>();
  private reconnectAttempts = new Map<string, number>();
  private disposed = false;

  constructor(options: RunControllerOptions) {
    this.states = options.initialStates ?? createInitialModeRunStates();
    this.api = options.api;
    const defaultTimers = createDefaultTimers();
    this.timers = {
      ...defaultTimers,
      ...options.timers,
    };
    this.generateRunId = options.generateRunId ?? defaultRunIdGenerator;
    this.watchdogMs = options.watchdogMs ?? DEFAULT_WATCHDOG_MS;
    this.reconcilePollMs = options.reconcilePollMs ?? DEFAULT_RECONCILE_POLL_MS;
    this.maxReconnectTries = options.maxReconnectTries ?? DEFAULT_MAX_RECONNECT_TRIES;
    this.reconnectBaseMs = options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
  }

  getSnapshot = (): ModeRunStates => this.states;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private commit(targetMode: GraphMode, action: RunStateAction): boolean {
    if (this.disposed) return false;
    const prev = this.states;
    const next = routeRunUpdate(prev, targetMode, action);
    if (next === prev) return false;
    this.states = next;
    for (const listener of Array.from(this.listeners)) {
      listener();
    }
    return true;
  }

  setDraftQuery(draftQuery: string): void {
    this.commit("query", { type: "set_draft_query", draftQuery });
  }

  clearModePresentationHistory(mode: GraphMode): void {
    this.commit(mode, { type: "clear_presentation" });
  }

  resetForLoadedWorkflow(mode: GraphMode, preserveIfBusy = true): void {
    this.commit(mode, { type: "reset_for_loaded_workflow", preserveIfBusy });
  }

  registerCompareGroup(groupId: string, runAId: string, runBId: string): boolean {
    if (this.disposed || isModeBusy(this.states.query)) {
      return false;
    }
    return this.commit("query", {
      type: "compare_accepted",
      groupId,
      runAId,
      runBId,
    });
  }

  markCompareCancelling(groupId: string): void {
    this.commit("query", { type: "compare_cancel_requested", groupId });
  }

  updateCompareGroup(
    groupId: string,
    status: string,
    runAStatus?: string | null,
    runBStatus?: string | null
  ): void {
    this.commit("query", {
      type: "compare_updated",
      groupId,
      status,
      runAStatus,
      runBStatus,
    });
  }

  finishCompareGroup(groupId: string, status: string): void {
    this.commit("query", { type: "compare_finished", groupId, status });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    for (const ws of this.sockets.values()) {
      try {
        ws.close();
      } catch {
        // Ignore socket teardown error on dispose
      }
    }
    this.sockets.clear();

    for (const rafId of this.rafIds.values()) {
      this.timers.cancelFrame(rafId);
    }
    this.rafIds.clear();

    for (const tid of this.watchdogTimers.values()) {
      this.timers.clearTimeout(tid);
    }
    this.watchdogTimers.clear();

    for (const tid of this.reconcileTimers.values()) {
      this.timers.clearTimeout(tid);
    }
    this.reconcileTimers.clear();

    for (const tid of this.reconnectTimers.values()) {
      this.timers.clearTimeout(tid);
    }
    this.reconnectTimers.clear();

    this.buffers.clear();
    this.reconnectAttempts.clear();
    this.inFlightReconciles.clear();
    this.inFlightLaunches.clear();
    this.listeners.clear();
  }

  private clearRunTransientHandles(runId: string): void {
    const rafId = this.rafIds.get(runId);
    if (rafId !== undefined) {
      this.timers.cancelFrame(rafId);
      this.rafIds.delete(runId);
    }
    const wd = this.watchdogTimers.get(runId);
    if (wd !== undefined) {
      this.timers.clearTimeout(wd);
      this.watchdogTimers.delete(runId);
    }
    const rec = this.reconcileTimers.get(runId);
    if (rec !== undefined) {
      this.timers.clearTimeout(rec);
      this.reconcileTimers.delete(runId);
    }
    const rc = this.reconnectTimers.get(runId);
    if (rc !== undefined) {
      this.timers.clearTimeout(rc);
      this.reconnectTimers.delete(runId);
    }
    this.buffers.delete(runId);
    this.reconnectAttempts.delete(runId);

    const ws = this.sockets.get(runId);
    if (ws) {
      this.sockets.delete(runId);
      try {
        ws.close();
      } catch {
        // Ignore already-closed WebSocket
      }
    }
  }

  private resetWatchdog(mode: GraphMode, runId: string): void {
    const prev = this.watchdogTimers.get(runId);
    if (prev !== undefined) {
      this.timers.clearTimeout(prev);
      this.watchdogTimers.delete(runId);
    }
    if (this.disposed || !this.states[mode].activeRuns[runId]) {
      return;
    }
    const tid = this.timers.setTimeout(() => {
      this.watchdogTimers.delete(runId);
      if (this.disposed || !this.states[mode].activeRuns[runId]) return;
      void this.reconcileRunStatus(mode, runId, {
        allowReconnect: !this.sockets.has(runId),
      }).finally(() => {
        if (!this.disposed && this.states[mode].activeRuns[runId]) {
          this.resetWatchdog(mode, runId);
        }
      });
    }, this.watchdogMs);
    this.watchdogTimers.set(runId, tid);
  }

  private flushBuffer(mode: GraphMode, runId: string): void {
    const rafId = this.rafIds.get(runId);
    if (rafId !== undefined) {
      this.timers.cancelFrame(rafId);
      this.rafIds.delete(runId);
    }
    if (this.disposed) return;

    const buf = this.buffers.get(runId);
    if (!buf || buf.runId !== runId || buf.events.length === 0) {
      return;
    }

    const modeState = this.states[mode];
    if (!modeState.activeRuns[runId]) {
      // Stale or unaccepted buffer must not flush into a newer run
      if (modeState.pendingLaunch?.runId !== runId) {
        this.buffers.delete(runId);
      }
      return;
    }

    const eventsToFlush = batchEventsForFlush(buf.events);
    this.buffers.set(runId, { runId, tokens: [], events: [] });

    for (const ev of eventsToFlush) {
      this.commit(mode, { type: "ws_event", runId, event: ev });
    }

    if (!this.states[mode].activeRuns[runId]) {
      this.clearRunTransientHandles(runId);
    }
  }

  private scheduleBufferFlush(mode: GraphMode, runId: string): void {
    if (this.disposed || this.rafIds.has(runId)) return;
    const expectedRunId = runId;
    const handle = this.timers.requestFrame(() => {
      if (this.rafIds.get(expectedRunId) !== handle) {
        return;
      }
      this.rafIds.delete(expectedRunId);
      this.flushBuffer(mode, expectedRunId);
    });
    this.rafIds.set(expectedRunId, handle);
  }

  private handleIncomingWsEvent(
    mode: GraphMode,
    runId: string,
    wsRef: { current: WebSocketLike | null },
    event: RunEvent
  ): void {
    if (this.disposed) return;
    if (wsRef.current && this.sockets.get(runId) !== wsRef.current) {
      return;
    }

    const st = this.states[mode];
    const isPending = st.pendingLaunch?.runId === runId;
    const isActive = Boolean(st.activeRuns[runId]);

    if (!isPending && !isActive) {
      this.buffers.delete(runId);
      return;
    }

    this.reconnectAttempts.delete(runId);
    if (isActive) {
      this.resetWatchdog(mode, runId);
    }

    if (isPending) {
      const existing = this.buffers.get(runId) ?? { runId, tokens: [], events: [] };
      existing.events.push(event);
      if (event.type === "token") {
        const tok = extractTokenText(event.data);
        if (tok !== null) existing.tokens.push(tok);
      }
      this.buffers.set(runId, existing);
      return;
    }

    if (event.type === "token") {
      const existing = this.buffers.get(runId) ?? { runId, tokens: [], events: [] };
      existing.events.push(event);
      const tok = extractTokenText(event.data);
      if (tok !== null) existing.tokens.push(tok);
      this.buffers.set(runId, existing);
      this.scheduleBufferFlush(mode, runId);
      return;
    }

    // Flush any queued tokens before applying non-token state transition so monotonic seq order holds
    this.flushBuffer(mode, runId);
    this.commit(mode, { type: "ws_event", runId, event });

    if (event.type === "finished" && !event.node_id) {
      this.clearRunTransientHandles(runId);
      void this.reconcileRunStatus(mode, runId, { allowReconnect: false });
    }
  }

  private async openRunSocket(
    mode: GraphMode,
    runId: string,
    sinceSeq: number
  ): Promise<WebSocketLike | null> {
    if (this.disposed) return null;

    const prevWs = this.sockets.get(runId);
    if (prevWs) {
      this.sockets.delete(runId);
      try {
        prevWs.close();
      } catch {
        // Ignore old socket close failure
      }
    }

    const wsRef: { current: WebSocketLike | null } = { current: null };

    try {
      const ws = await this.api.subscribeToRunEvents(
        runId,
        (event) => this.handleIncomingWsEvent(mode, runId, wsRef, event),
        () => {
          if (this.disposed || this.sockets.get(runId) !== wsRef.current) return;
          if (this.states[mode].activeRuns[runId]) {
            this.commit(mode, {
              type: "ws_reconcile_running",
              runId,
              traceHydration: "running_unstreamed",
              note: "Live stream connection interrupted; verifying run status.",
            });
          }
        },
        {
          sinceSeq,
          onReplayStatus: (status: ReplayStatusEvent) => {
            if (this.disposed || this.sockets.get(runId) !== wsRef.current) return;
            this.commit(mode, { type: "ws_replay_status", runId, status });
          },
          onClose: () => {
            if (this.disposed || this.sockets.get(runId) !== wsRef.current) return;
            this.sockets.delete(runId);
            if (this.states[mode].activeRuns[runId]) {
              this.flushBuffer(mode, runId);
              void this.reconcileRunStatus(mode, runId, { allowReconnect: true });
            }
          },
        }
      );

      if (this.disposed) {
        try {
          ws.close();
        } catch {
          // Ignore close after dispose
        }
        return null;
      }

      wsRef.current = ws;
      this.sockets.set(runId, ws);
      return ws;
    } catch {
      return null;
    }
  }

  private scheduleReconcilePoll(mode: GraphMode, runId: string, delayMs: number): void {
    if (this.disposed || this.reconcileTimers.has(runId)) return;
    const tid = this.timers.setTimeout(() => {
      this.reconcileTimers.delete(runId);
      if (this.disposed || !this.states[mode].activeRuns[runId]) return;
      void this.reconcileRunStatus(mode, runId, { allowReconnect: false });
    }, delayMs);
    this.reconcileTimers.set(runId, tid);
  }

  private scheduleReconnect(mode: GraphMode, runId: string, attemptIdx: number): void {
    if (this.disposed || this.reconnectTimers.has(runId)) return;
    const delayMs = this.reconnectBaseMs * Math.max(1, attemptIdx);
    const tid = this.timers.setTimeout(() => {
      this.reconnectTimers.delete(runId);
      const st = this.states[mode];
      if (this.disposed || !st.activeRuns[runId]) return;
      const sinceSeq = st.lastSeqByRunId[runId] ?? 0;
      void this.openRunSocket(mode, runId, sinceSeq).then((ws) => {
        if (!ws && !this.disposed && this.states[mode].activeRuns[runId]) {
          void this.reconcileRunStatus(mode, runId, { allowReconnect: true });
        }
      });
    }, delayMs);
    this.reconnectTimers.set(runId, tid);
  }

  async reconcileRunStatus(
    mode: GraphMode,
    runId: string,
    opts: { allowReconnect?: boolean; promoteIfRunning?: boolean } = {}
  ): Promise<void> {
    if (this.disposed) return;
    const existing = this.inFlightReconciles.get(runId);
    if (existing) {
      return existing;
    }

    const work = (async () => {
      try {
        const stBefore = this.states[mode];
        const isRelevant =
          Boolean(stBefore.activeRuns[runId]) ||
          stBefore.latestRunId === runId ||
          stBefore.activeCompareGroup?.runAId === runId ||
          stBefore.activeCompareGroup?.runBId === runId;
        if (!isRelevant) return;

        const details = await this.api.getRunDetails(runId);
        if (this.disposed) return;

        const rawStatus = String(details.run?.status ?? "finished").toLowerCase();
        const isRunning = rawStatus === "running" || rawStatus === "pending";

        if (isRunning && opts.promoteIfRunning && !this.states[mode].activeRuns[runId]) {
          const restoredActive = {
            ...this.states[mode].activeRuns,
            [runId]: { runId, role: "primary" as const, status: "running" as const },
          };
          this.commit(mode, {
            type: "hydrate_persisted",
            patch: { activeRuns: restoredActive, traceHydration: "loading" },
          });
        }

        this.commit(mode, { type: "details_loaded", runId, details });

        const stAfter = this.states[mode];
        if (!stAfter.activeRuns[runId]) {
          this.clearRunTransientHandles(runId);
          return;
        }

        this.resetWatchdog(mode, runId);

        if (opts.allowReconnect && !this.sockets.has(runId)) {
          const tries = this.reconnectAttempts.get(runId) ?? 0;
          if (tries < this.maxReconnectTries) {
            this.reconnectAttempts.set(runId, tries + 1);
            this.commit(mode, {
              type: "ws_reconcile_running",
              runId,
              traceHydration: "loading",
              note: `Reconnecting live stream (${tries + 1}/${this.maxReconnectTries})...`,
            });
            this.scheduleReconnect(mode, runId, tries + 1);
            return;
          }
          // Reconnect budget exhausted: remain busy in running_unstreamed until backend finishes
          this.commit(mode, {
            type: "ws_reconcile_running",
            runId,
            traceHydration: "running_unstreamed",
            note: "Live stream disconnected; polling run status until completion.",
          });
          this.scheduleReconcilePoll(mode, runId, this.reconcilePollMs);
          return;
        }

        if (!this.sockets.has(runId)) {
          this.scheduleReconcilePoll(mode, runId, this.reconcilePollMs);
        }
      } catch (err) {
        if (this.disposed) return;
        const status = extractHttpStatus(err);
        if (status === 404) {
          this.commit(mode, { type: "details_not_found", runId });
          this.clearRunTransientHandles(runId);
          return;
        }
        const message = err instanceof Error ? err.message : "Failed to verify run status";
        this.commit(mode, { type: "details_error", runId, message });
        if (this.states[mode].activeRuns[runId]) {
          this.scheduleReconcilePoll(mode, runId, this.reconcilePollMs);
        }
      } finally {
        this.inFlightReconciles.delete(runId);
      }
    })();

    this.inFlightReconciles.set(runId, work);
    return work;
  }

  async reconcilePersistedModes(): Promise<void> {
    if (this.disposed) return;
    const modes: GraphMode[] = ["query", "ingestion"];
    await Promise.all(
      modes.map(async (mode) => {
        const st = this.states[mode];
        if (!st.latestRunId) return;
        const runId = st.latestRunId;
        await this.reconcileRunStatus(mode, runId, {
          promoteIfRunning: true,
          allowReconnect: true,
        });
      })
    );
  }

  private async dispatchCancelHttp(mode: GraphMode, runId: string): Promise<void> {
    try {
      await this.api.cancelRun(runId);
      if (this.disposed) return;
      await this.reconcileRunStatus(mode, runId, { allowReconnect: false });
    } catch (err) {
      if (this.disposed) return;
      if (this.states[mode].activeRuns[runId]) {
        const msg = err instanceof Error ? err.message : "Cancel request failed";
        this.commit(mode, { type: "cancel_rejected", runId, note: msg });
        await this.reconcileRunStatus(mode, runId, { allowReconnect: false });
      }
    }
  }

  async cancelModeRun(mode: GraphMode): Promise<void> {
    if (this.disposed) return;
    const st = this.states[mode];

    if (st.pendingLaunch) {
      const pendingId = st.pendingLaunch.runId;
      this.commit(mode, { type: "cancel_requested", runId: pendingId });
      const inFlight = this.inFlightLaunches.get(pendingId);
      if (inFlight) {
        await inFlight;
      } else {
        await this.reconcileRunStatus(mode, pendingId, { allowReconnect: false });
      }
      return;
    }

    const activeId = getPrimaryActiveRunId(st);
    if (!activeId) return;
    this.commit(mode, { type: "cancel_requested", runId: activeId });
    await this.dispatchCancelHttp(mode, activeId);
  }

  async run(params: LaunchRunParams): Promise<LaunchRunResult> {
    if (this.disposed) {
      return { started: false, reason: "disposed" };
    }
    const {
      mode,
      nodes,
      edges,
      workflowId,
      workflowName,
      queryText = "",
      replaceRunId,
      fromNodeId,
      bypassCache = false,
      draftBackupOnReject,
    } = params;

    if (isModeBusy(this.states[mode])) {
      return { started: false, reason: "busy" };
    }

    let graphDef: GraphDefinition;
    try {
      graphDef = buildGraphDefinition({
        nodes,
        edges,
        workflowId,
        workflowName,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Invalid graph configuration.";
      this.commit(mode, { type: "set_launch_note", note: message });
      return { started: false, reason: "validation_error", error: message };
    }

    const snapshotQueryText = mode === "query" ? queryText : "";
    const runId = this.generateRunId();
    const startedAt = this.timers.now();
    const snapshot = buildRunFlowSnapshot({
      runId,
      mode,
      nodes,
      edges,
      queryText: snapshotQueryText,
      workflowId,
      workflowName,
    });

    this.commit(mode, {
      type: "request_launch",
      runId,
      kind: "primary",
      startedAt,
    });

    this.buffers.set(runId, { runId, tokens: [], events: [] });

    const executeRunner = async (): Promise<{ run_id: string; status?: string }> => {
      if (this.states[mode].pendingLaunch?.cancelRequested) {
        const abortErr = new Error("Launch cancelled before submission");
        abortErr.name = "AbortError";
        throw abortErr;
      }

      if (!this.sockets.has(runId)) {
        await this.openRunSocket(mode, runId, 0);
      }

      if (this.states[mode].pendingLaunch?.cancelRequested) {
        const abortErr = new Error("Launch cancelled before POST /runs");
        abortErr.name = "AbortError";
        throw abortErr;
      }

      const inputs = mode === "query" ? { query: snapshotQueryText } : {};
      return this.api.startRun(graphDef, inputs, {
        workflowId,
        runId,
        wait: false,
        fromNodeId,
        bypassCache,
      });
    };

    const launchPromise = (async () => {
      try {
        if (this.api.executeWithTrustPrompt) {
          await this.api.executeWithTrustPrompt(executeRunner);
        } else {
          await executeRunner();
        }
      } catch (err) {
        if (this.disposed) return;

        const httpStatus = extractHttpStatus(err);
        const definitelyNotAccepted =
          (httpStatus !== null && httpStatus >= 400 && httpStatus < 500) ||
          isAbortOrTrustDecline(err);

        if (!definitelyNotAccepted) {
          // Uncertain network/5xx outcome: verify whether the backend created the run idempotently
          try {
            const details = await this.api.getRunDetails(runId);
            if (!this.disposed) {
              const buffered = this.buffers.get(runId)?.events ?? [];
              this.buffers.delete(runId);
              this.commit(mode, {
                type: "launch_accepted",
                runId,
                snapshot,
                submittedQuery: snapshotQueryText,
                replaceRunId,
                nodeCount: graphDef.nodes.length,
                startedAt,
                initialEvents: buffered,
              });
              this.commit(mode, { type: "details_loaded", runId, details });
              if (this.states[mode].activeRuns[runId]) {
                if (this.states[mode].activeRuns[runId].status === "cancelling") {
                  void this.dispatchCancelHttp(mode, runId);
                } else {
                  this.resetWatchdog(mode, runId);
                }
              } else {
                this.clearRunTransientHandles(runId);
              }
              return;
            }
          } catch {
            // 404 or unreachable: treat as cleanly rejected below
          }
        }

        const errMessage = err instanceof Error ? err.message : "Failed to start run";
        this.clearRunTransientHandles(runId);
        this.commit(mode, {
          type: "launch_rejected",
          runId,
          errorMessage: errMessage,
          restoreDraft: draftBackupOnReject,
        });
        return;
      }

      if (this.disposed) return;

      const buffered = this.buffers.get(runId)?.events ?? [];
      this.buffers.delete(runId);

      this.commit(mode, {
        type: "launch_accepted",
        runId,
        snapshot,
        submittedQuery: snapshotQueryText,
        replaceRunId,
        nodeCount: graphDef.nodes.length,
        startedAt,
        initialEvents: buffered,
      });

      const afterAccept = this.states[mode].activeRuns[runId];
      if (!afterAccept) {
        this.clearRunTransientHandles(runId);
        void this.reconcileRunStatus(mode, runId, { allowReconnect: false });
      } else if (afterAccept.status === "cancelling") {
        this.resetWatchdog(mode, runId);
        void this.dispatchCancelHttp(mode, runId);
      } else {
        this.resetWatchdog(mode, runId);
        if (!this.sockets.has(runId)) {
          void this.reconcileRunStatus(mode, runId, { allowReconnect: true });
        }
      }
    })();

    this.inFlightLaunches.set(runId, launchPromise);
    try {
      await launchPromise;
    } finally {
      this.inFlightLaunches.delete(runId);
    }

    const st = this.states[mode];
    if (st.latestRunId === runId) {
      return { started: true, runId };
    }
    return {
      started: false,
      runId,
      reason: "rejected",
      error: st.launchStatusNote ?? "Run did not start.",
    };
  }
}
