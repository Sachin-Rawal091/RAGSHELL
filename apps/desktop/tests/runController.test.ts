import assert from "node:assert/strict";
import test from "node:test";
import type { Node } from "@xyflow/react";

import type { ReplayStatusEvent, RunDetailsResponse, RunEvent } from "../src/renderer/types";
import { getExecutionStatus, isModeBusy } from "../src/renderer/utils/modeRunState";
import { RunController, type RunControllerApi, type WebSocketLike } from "../src/renderer/utils/runController";
import { createEmptyModeRunState, createInitialModeRunStates } from "../src/renderer/utils/modeRunState";

interface FakeSocketControl extends WebSocketLike {
  emitEvent: (ev: RunEvent) => void;
  emitReplayStatus: (st: ReplayStatusEvent) => void;
  triggerClose: (info?: { code?: number; wasClean?: boolean }) => void;
  closedCount: number;
  sinceSeq?: number;
}

function makeSimpleNodes(): Node[] {
  return [
    {
      id: "q",
      type: "customNode",
      position: { x: 0, y: 0 },
      data: { manifestId: "query_input", config: {} },
    },
  ];
}

function createFakeTestEnv() {
  const socketsByRun = new Map<string, FakeSocketControl[]>();
  let nextSeqId = 1;
  let clock = 1000;
  let startCount = 0;
  const cancelCalls: string[] = [];
  const startCalls: Array<{ runId?: string; since?: number }> = [];
  const subscribeCalls: Array<{ runId: string; sinceSeq?: number }> = [];

  let nextTimerId = 1;
  const timeoutCallbacks = new Map<number, () => void>();
  const rafCallbacks = new Map<number, () => void>();

  const timers = {
    setTimeout: (cb: () => void, _ms: number) => {
      const id = nextTimerId++;
      timeoutCallbacks.set(id, cb);
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout: (id: ReturnType<typeof setTimeout>) => {
      timeoutCallbacks.delete(id as unknown as number);
    },
    requestFrame: (cb: () => void) => {
      const id = nextTimerId++;
      rafCallbacks.set(id, cb);
      return id;
    },
    cancelFrame: (id: number) => {
      rafCallbacks.delete(id);
    },
    now: () => clock++,
  };

  let startRunImpl: RunControllerApi["startRun"] = async (_g, _i, opts) => {
    startCount += 1;
    startCalls.push({ runId: opts?.runId });
    return { run_id: opts?.runId || "auto", status: "running" };
  };
  let cancelRunImpl: RunControllerApi["cancelRun"] = async (runId) => {
    cancelCalls.push(runId);
    return { status: "cancelled", run_id: runId };
  };
  let getRunDetailsImpl: RunControllerApi["getRunDetails"] = async (runId) => ({
    run: { id: runId, status: "finished" },
    node_runs: [],
  });
  let trustImpl: NonNullable<RunControllerApi["executeWithTrustPrompt"]> = async (fn) => fn();

  const api: RunControllerApi = {
    startRun: (g, i, opts) => startRunImpl(g, i, opts),
    cancelRun: (rid) => cancelRunImpl(rid),
    getRunDetails: (rid) => getRunDetailsImpl(rid),
    executeWithTrustPrompt: (fn) => trustImpl(fn),
    subscribeToRunEvents: async (runId, onEvent, _onError, options) => {
      subscribeCalls.push({ runId, sinceSeq: options?.sinceSeq });
      const ctrl: FakeSocketControl = {
        closedCount: 0,
        sinceSeq: options?.sinceSeq,
        emitEvent: (ev) => onEvent(ev),
        emitReplayStatus: (st) => options?.onReplayStatus?.(st),
        triggerClose: (info) => options?.onClose?.(info ?? { code: 1006, wasClean: false }),
        close: () => {
          ctrl.closedCount += 1;
        },
      };
      const arr = socketsByRun.get(runId) ?? [];
      arr.push(ctrl);
      socketsByRun.set(runId, arr);
      return ctrl;
    },
  };

  return {
    api,
    timers,
    socketsByRun,
    timeoutCallbacks,
    rafCallbacks,
    cancelCalls,
    startCalls,
    subscribeCalls,
    getStartCount: () => startCount,
    setStartRun: (fn: RunControllerApi["startRun"]) => {
      startRunImpl = fn;
    },
    setCancelRun: (fn: RunControllerApi["cancelRun"]) => {
      cancelRunImpl = fn;
    },
    setGetRunDetails: (fn: RunControllerApi["getRunDetails"]) => {
      getRunDetailsImpl = fn;
    },
    setTrustPrompt: (fn: NonNullable<RunControllerApi["executeWithTrustPrompt"]>) => {
      trustImpl = fn;
    },
    nextRunId: () => `run-test-${nextSeqId++}`,
    flushAllRafs: () => {
      for (const [id, cb] of Array.from(rafCallbacks.entries())) {
        rafCallbacks.delete(id);
        cb();
      }
    },
    flushAllTimeouts: () => {
      for (const [id, cb] of Array.from(timeoutCallbacks.entries())) {
        timeoutCallbacks.delete(id);
        cb();
      }
    },
  };
}

test("double-click during pendingLaunch blocks duplicate POST /runs and pre-flight rejection preserves draft", async () => {
  const env = createFakeTestEnv();
  let resolvePost!: (val: { run_id: string; status?: string }) => void;
  env.setStartRun(
    () =>
      new Promise((res) => {
        resolvePost = res;
      })
  );

  const controller = new RunController({
    api: env.api,
    timers: env.timers,
    generateRunId: env.nextRunId,
  });
  controller.setDraftQuery("What is hybrid retrieval?");

  const p1 = controller.run({
    mode: "query",
    nodes: makeSimpleNodes(),
    edges: [],
    workflowId: "wf",
    workflowName: "wf",
    queryText: "What is hybrid retrieval?",
  });
  // Allow async launch to pause inside startRun while pendingLaunch is set
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(getExecutionStatus(controller.getSnapshot().query), "launching");

  // Second click must fail immediately with reason="busy"
  const r2 = await controller.run({
    mode: "query",
    nodes: makeSimpleNodes(),
    edges: [],
    workflowId: "wf",
    workflowName: "wf",
    queryText: "Duplicate?",
  });
  assert.equal(r2.started, false);
  assert.equal(r2.reason, "busy");

  resolvePost({ run_id: "run-test-1", status: "running" });
  const r1 = await p1;
  assert.equal(r1.started, true);
  assert.equal(controller.getSnapshot().query.draftQuery, "");

  // Now simulate pre-flight rejection on a second run preserving draft & previous latestRunId
  const prevLatest = controller.getSnapshot().query.latestRunId;
  await controller.reconcileRunStatus("query", "run-test-1");
  controller.setDraftQuery("Will this reject?");
  env.setStartRun(async () => {
    const err = new Error("API Error 400: Invalid config") as Error & { status?: number };
    err.status = 400;
    throw err;
  });
  const rej = await controller.run({
    mode: "query",
    nodes: makeSimpleNodes(),
    edges: [],
    workflowId: "wf",
    workflowName: "wf",
    queryText: "Will this reject?",
    draftBackupOnReject: "Will this reject?",
  });
  assert.equal(rej.started, false);
  assert.equal(rej.reason, "rejected");
  assert.equal(controller.getSnapshot().query.latestRunId, prevLatest);
  assert.equal(controller.getSnapshot().query.draftQuery, "Will this reject?");
});

test("pre-accept WS events buffer cleanly and replay in seq order on launch_accepted", async () => {
  const env = createFakeTestEnv();
  let resolvePost!: (val: { run_id: string; status?: string }) => void;
  env.setStartRun(
    () =>
      new Promise((res) => {
        resolvePost = res;
      })
  );

  const controller = new RunController({
    api: env.api,
    timers: env.timers,
    generateRunId: () => "run-early-1",
  });

  const pRun = controller.run({
    mode: "query",
    nodes: makeSimpleNodes(),
    edges: [],
    workflowId: "wf",
    workflowName: "wf",
    queryText: "Early frames test",
  });
  await Promise.resolve();
  await Promise.resolve();

  const sock = env.socketsByRun.get("run-early-1")?.[0];
  assert.ok(sock);
  // Emit early out-of-order token/started frames before POST /runs finishes
  sock.emitEvent({ type: "token", data: "world", seq: 3, timestamp: "t" });
  sock.emitEvent({ type: "token", data: "Hello ", seq: 2, timestamp: "t" });
  sock.emitEvent({ type: "started", data: { run_id: "run-early-1" }, seq: 1, timestamp: "t" });
  assert.equal(controller.getSnapshot().query.chatTurns.length, 0);

  resolvePost({ run_id: "run-early-1", status: "running" });
  await pRun;
  assert.equal(controller.getSnapshot().query.chatTurns[0].answer, "Hello world");
  assert.equal(controller.getSnapshot().query.lastSeqByRunId["run-early-1"], 3);
});

test("WS drop mid-run reconciles, reconnects with since_seq, and retains busy lock on reconnect exhaustion", async () => {
  const env = createFakeTestEnv();
  env.setGetRunDetails(async (runId) => ({
    run: { id: runId, status: "running" },
    node_runs: [],
  }));

  const controller = new RunController({
    api: env.api,
    timers: env.timers,
    generateRunId: () => "run-drop-1",
    maxReconnectTries: 1,
  });

  await controller.run({
    mode: "query",
    nodes: makeSimpleNodes(),
    edges: [],
    workflowId: "wf",
    workflowName: "wf",
    queryText: "Drop test",
  });

  const sock1 = env.socketsByRun.get("run-drop-1")?.[0];
  assert.ok(sock1);
  sock1.emitEvent({ type: "token", data: "Part1 ", seq: 4, timestamp: "t" });
  env.flushAllRafs();
  assert.equal(controller.getSnapshot().query.lastSeqByRunId["run-drop-1"], 4);

  // Drop socket unexpected -> attempt 1 reconnect with since_seq=4
  sock1.triggerClose();
  await Promise.resolve();
  await Promise.resolve();
  env.flushAllTimeouts(); // Trigger reconnect delay & watchdog ticks
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(env.subscribeCalls.some((c) => c.sinceSeq === 4), true);

  // Drop second socket too -> reconnect budget (1) exhausted -> running_unstreamed & STILL BUSY!
  const sock2 = env.socketsByRun.get("run-drop-1")?.[1];
  assert.ok(sock2);
  sock2.triggerClose();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(controller.getSnapshot().query.traceHydration, "running_unstreamed");
  assert.equal(isModeBusy(controller.getSnapshot().query), true);

  // Transient network error during poll must STILL preserve busy lock!
  env.setGetRunDetails(async () => {
    throw new Error("Network unreachable");
  });
  env.flushAllTimeouts();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(isModeBusy(controller.getSnapshot().query), true);

  // Authoritative backend completion unlocks cleanly
  env.setGetRunDetails(async (runId) => ({
    run: { id: runId, status: "finished" },
    node_runs: [
      { id: "nr", run_id: runId, node_id: "llm", outputs: { answer: "Final recovered answer" }, duration_ms: 15 },
    ],
  }));
  env.flushAllTimeouts();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(isModeBusy(controller.getSnapshot().query), false);
  assert.equal(controller.getSnapshot().query.traceHydration, "ready");
  assert.equal(controller.getSnapshot().query.chatTurns[0].status, "done");
});

test("cancel during pendingLaunch holds lock, cancels after POST acceptance, and resolves cancelled", async () => {
  const env = createFakeTestEnv();
  let resolvePost!: (val: { run_id: string; status?: string }) => void;
  env.setStartRun(
    () =>
      new Promise((res) => {
        resolvePost = res;
      })
  );

  let backendStatus = "running";
  env.setCancelRun(async (rid) => {
    env.cancelCalls.push(rid);
    backendStatus = "cancelled";
    return { status: "cancelled", run_id: rid };
  });
  env.setGetRunDetails(async (rid) => ({
    run: { id: rid, status: backendStatus },
    node_runs: [],
  }));

  const controller = new RunController({
    api: env.api,
    timers: env.timers,
    generateRunId: () => "run-cancel-pend",
  });

  const pRun = controller.run({
    mode: "query",
    nodes: makeSimpleNodes(),
    edges: [],
    workflowId: "wf",
    workflowName: "wf",
    queryText: "Cancel me",
  });
  await Promise.resolve();
  await Promise.resolve();

  const pCancel = controller.cancelModeRun("query");
  assert.equal(getExecutionStatus(controller.getSnapshot().query), "cancelling");

  // Simulate POST /runs returning after server had already created the run
  resolvePost({ run_id: "run-cancel-pend", status: "running" });
  await pRun;
  await pCancel;
  await Promise.resolve();
  await Promise.resolve();

  assert.deepEqual(env.cancelCalls, ["run-cancel-pend"]);
  assert.equal(isModeBusy(controller.getSnapshot().query), false);
  assert.equal(controller.getSnapshot().query.chatTurns[0].status, "cancelled");
});

test("reload reconciliation hydrates GET first, reconnects since_seq, and marks 404 unavailable", async () => {
  const env = createFakeTestEnv();
  const initialStates = createInitialModeRunStates();
  initialStates.query = {
    ...createEmptyModeRunState(),
    latestRunId: "reloaded-live",
    traceHydration: "idle",
    lastSeqByRunId: { "reloaded-live": 7 },
    chatTurns: [{ runId: "reloaded-live", query: "hi", answer: "partial", status: "streaming", createdAt: 1 }],
  };
  initialStates.ingestion = {
    ...createEmptyModeRunState(),
    latestRunId: "purged-ing",
    traceHydration: "idle",
  };

  env.setGetRunDetails(async (runId) => {
    if (runId === "purged-ing") {
      const err = new Error("API Error 404: Run not found") as Error & { status?: number };
      err.status = 404;
      throw err;
    }
    return { run: { id: runId, status: "running" }, node_runs: [] } as RunDetailsResponse;
  });

  const controller = new RunController({
    api: env.api,
    timers: env.timers,
    initialStates,
  });

  await controller.reconcilePersistedModes();
  env.flushAllTimeouts();
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(isModeBusy(controller.getSnapshot().query), true);
  assert.equal(env.subscribeCalls.some((c) => c.runId === "reloaded-live" && c.sinceSeq === 7), true);
  assert.equal(controller.getSnapshot().ingestion.traceHydration, "unavailable");

  // dispose must close local sockets and NOT cancel backend runs
  controller.dispose();
  const openedSock = env.socketsByRun.get("reloaded-live")?.[0];
  assert.ok(openedSock && openedSock.closedCount >= 1);
  assert.equal(env.cancelCalls.length, 0);
});

test("invalid config fails synchronous validation before POST /runs and sets launchStatusNote", async () => {
  const env = createFakeTestEnv();
  const controller = new RunController({
    api: env.api,
    timers: env.timers,
  });

  const badNodes: Node[] = [
    {
      id: "llm",
      type: "customNode",
      position: { x: 0, y: 0 },
      data: { manifestId: "litellm_llm", config: { bad: Number.NaN } },
    },
  ];
  const res = await controller.run({
    mode: "query",
    nodes: badNodes,
    edges: [],
    workflowId: "wf",
    workflowName: "wf",
    queryText: "test",
  });
  assert.equal(res.started, false);
  assert.equal(res.reason, "validation_error");
  assert.equal(env.getStartCount(), 0);
  assert.ok(controller.getSnapshot().query.launchStatusNote?.includes("non-finite"));
});

test("stale RAF flush from superseded run cannot corrupt newer run", async () => {
  const env = createFakeTestEnv();
  const controller = new RunController({
    api: env.api,
    timers: env.timers,
    generateRunId: env.nextRunId,
  });

  await controller.run({
    mode: "query",
    nodes: makeSimpleNodes(),
    edges: [],
    workflowId: "wf",
    workflowName: "wf",
    queryText: "Run A",
  });
  const sockA = env.socketsByRun.get("run-test-1")?.[0];
  assert.ok(sockA);
  sockA.emitEvent({ type: "token", data: "STALE_A_TOKEN", seq: 1, timestamp: "t" });
  const staleRafCount = env.rafCallbacks.size;
  assert.equal(staleRafCount, 1);

  // Finish Run A immediately via root finished without flushing RAF yet? Wait:
  // non-token finished flushes buffer; simulate abrupt socket swap instead cleanly:
  sockA.emitEvent({ type: "finished", data: { run_id: "run-test-1" }, seq: 2, timestamp: "t" });

  await controller.run({
    mode: "query",
    nodes: makeSimpleNodes(),
    edges: [],
    workflowId: "wf",
    workflowName: "wf",
    queryText: "Run B",
  });
  const sockB = env.socketsByRun.get("run-test-2")?.[0];
  assert.ok(sockB);
  sockB.emitEvent({ type: "token", data: "FRESH_B", seq: 1, timestamp: "t" });
  // Trigger any pending RAF callbacks and verify zero A tokens inside B
  env.flushAllRafs();
  assert.equal(controller.getSnapshot().query.chatTurns[1].answer, "FRESH_B");
  assert.equal(controller.getSnapshot().query.chatTurns[1].answer.includes("STALE_A"), false);
});

test("simultaneous Query and Ingestion executions, delayed cancel after finished, and snapshot referential stability", async () => {
  const env = createFakeTestEnv();
  let resolveSlowDetails!: (d: RunDetailsResponse) => void;
  env.setGetRunDetails(async (rid) => {
    if (rid === "q-delayed") {
      return new Promise<RunDetailsResponse>((res) => {
        resolveSlowDetails = res;
      });
    }
    return { run: { id: rid, status: "finished" }, node_runs: [] };
  });

  const controller = new RunController({
    api: env.api,
    timers: env.timers,
    generateRunId: (() => {
      const ids = ["ing-parallel", "q-delayed", "q-next"];
      let idx = 0;
      return () => ids[idx++] ?? `r-${idx}`;
    })(),
  });

  let notifications = 0;
  const unsub = controller.subscribe(() => {
    notifications += 1;
  });
  const snapBefore = controller.getSnapshot();
  assert.equal(controller.getSnapshot(), snapBefore);

  // Start Ingestion and Query concurrently
  await controller.run({
    mode: "ingestion",
    nodes: makeSimpleNodes(),
    edges: [],
    workflowId: "wf-ing",
    workflowName: "Ing Flow",
  });
  await controller.run({
    mode: "query",
    nodes: makeSimpleNodes(),
    edges: [],
    workflowId: "wf-q",
    workflowName: "Query Flow",
    queryText: "delayed q",
  });

  assert.equal(isModeBusy(controller.getSnapshot().ingestion), true);
  assert.equal(isModeBusy(controller.getSnapshot().query), true);
  assert.ok(notifications >= 4);

  // Complete Ingestion -> Query must stay untouched & still running
  const sockIng = env.socketsByRun.get("ing-parallel")?.[0];
  assert.ok(sockIng);
  sockIng.emitEvent({ type: "finished", data: { run_id: "ing-parallel" }, seq: 1, timestamp: "t" });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(isModeBusy(controller.getSnapshot().ingestion), false);
  assert.equal(isModeBusy(controller.getSnapshot().query), true);

  // Finish q-delayed over WS, triggering background getRunDetails ("q-delayed"), then start q-next BEFORE old getRunDetails resolves!
  const sockQ1 = env.socketsByRun.get("q-delayed")?.[0];
  assert.ok(sockQ1);
  sockQ1.emitEvent({ type: "token", data: "Q1 answer", seq: 1, timestamp: "t" });
  sockQ1.emitEvent({ type: "finished", data: { run_id: "q-delayed" }, seq: 2, timestamp: "t" });
  await Promise.resolve();

  // Delayed cancel after already finished is ignored safely
  await controller.cancelModeRun("query");
  assert.equal(env.cancelCalls.length, 0);
  assert.equal(controller.getSnapshot().query.chatTurns[0].status, "done");

  await controller.run({
    mode: "query",
    nodes: makeSimpleNodes(),
    edges: [],
    workflowId: "wf-q",
    workflowName: "Query Flow",
    queryText: "next q",
  });
  // Old q-delayed getRunDetails finally resolves late with error status -> cannot overwrite q-next!
  resolveSlowDetails({ run: { id: "q-delayed", status: "error" }, node_runs: [] });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(controller.getSnapshot().query.latestRunId, "q-next");
  assert.equal(controller.getSnapshot().query.chatTurns[0].status, "done");
  assert.equal(isModeBusy(controller.getSnapshot().query), true);
  unsub();
});

test("late RAF callback even if cancelAnimationFrame misses and uncertain 5xx POST /runs recovery", async () => {
  const env = createFakeTestEnv();
  const capturedCallbacks: Array<() => void> = [];
  const noopCancelTimers = {
    ...env.timers,
    requestFrame: (cb: () => void) => {
      capturedCallbacks.push(cb);
      return capturedCallbacks.length;
    },
    cancelFrame: (_id: number) => {
      // Deliberately simulate an already-dispatched host RAF that ignores cancel
    },
  };

  let attempt = 0;
  env.setStartRun(async () => {
    attempt += 1;
    if (attempt === 1) {
      return { run_id: "r-first", status: "running" };
    }
    throw new Error("Connection reset during POST /runs response");
  });
  env.setGetRunDetails(async (rid) => {
    if (rid === "r-uncertain") {
      return {
        run: { id: "r-uncertain", status: "finished" },
        node_runs: [{ id: "n1", run_id: "r-uncertain", node_id: "llm", outputs: { answer: "Recovered from 5xx" } }],
      };
    }
    return { run: { id: rid, status: "finished" }, node_runs: [] };
  });

  const controller = new RunController({
    api: env.api,
    timers: noopCancelTimers,
    generateRunId: (() => {
      const ids = ["r-first", "r-uncertain"];
      let idx = 0;
      return () => ids[idx++] ?? "r-extra";
    })(),
  });

  await controller.run({
    mode: "query",
    nodes: makeSimpleNodes(),
    edges: [],
    workflowId: "wf",
    workflowName: "wf",
    queryText: "first",
  });
  const s1 = env.socketsByRun.get("r-first")?.[0];
  assert.ok(s1);
  s1.emitEvent({ type: "token", data: "STALE_RAF", seq: 1, timestamp: "t" });
  const staleCallbackIndex = capturedCallbacks.length - 1;
  s1.emitEvent({ type: "finished", data: { run_id: "r-first" }, seq: 2, timestamp: "t" });
  await Promise.resolve();

  // Fire second run whose POST throws network error AFTER backend accepted "r-uncertain"
  const res2 = await controller.run({
    mode: "query",
    nodes: makeSimpleNodes(),
    edges: [],
    workflowId: "wf",
    workflowName: "wf",
    queryText: "uncertain",
  });
  assert.equal(res2.started, true);
  assert.equal(controller.getSnapshot().query.chatTurns[1].answer, "Recovered from 5xx");

  // Trigger the zombie first RAF callback -> must be rejected cleanly by runId/handle guard!
  capturedCallbacks[staleCallbackIndex]();
  assert.equal(controller.getSnapshot().query.chatTurns[1].answer, "Recovered from 5xx");
});

test("trust prompt cancellation cleans up socket, preserves draft and latestRunId", async () => {
  const env = createFakeTestEnv();
  env.setTrustPrompt(async () => {
    throw new Error("Execution canceled: privileged workflow was not approved.");
  });
  const controller = new RunController({
    api: env.api,
    timers: env.timers,
    generateRunId: () => "run-untrusted",
  });
  controller.setDraftQuery("Check untrusted node");
  const res = await controller.run({
    mode: "query",
    nodes: makeSimpleNodes(),
    edges: [],
    workflowId: "wf",
    workflowName: "wf",
    queryText: "Check untrusted node",
  });
  assert.equal(res.started, false);
  assert.equal(res.reason, "rejected");
  assert.equal(isModeBusy(controller.getSnapshot().query), false);
  assert.equal(controller.getSnapshot().query.draftQuery, "Check untrusted node");
  assert.equal(controller.getSnapshot().query.latestRunId, null);
});
