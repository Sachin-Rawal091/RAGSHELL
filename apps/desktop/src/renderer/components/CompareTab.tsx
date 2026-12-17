import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  GitCompare,
  Play,
  Save,
  Square,
  Trash2,
  Zap,
} from "lucide-react";
import {
  cancelCompareGroup,
  deleteWorkflowVariant,
  executeWithTrustPrompt,
  getCompareGroup,
  listWorkflowVariants,
  saveWorkflowVariant,
  startCompare,
  subscribeToRunEvents,
} from "../api";
import type {
  CompareGroupDetail,
  GraphDefinition,
  NodeManifest,
  RunEvent,
  VariantRecord,
} from "../types";
import {
  buildVariantBOverridePatch,
  formatDeltaMs,
  getSortedVariantChunks,
  isNodeBypassCompatible,
  summarizeCompareHeadline,
} from "../utils/compareUtils";
import { resolvePropertySchema } from "../utils/ingestionSource";
import { getChunkerUnitLabel, getChunkerValidationErrors } from "../utils/chunkerUiUtils";
import type { CompareSessionSnapshot } from "../utils/sessionUtils";
import { SchemaBasicInput } from "./SchemaPrimitives";

interface CompareTabProps {
  graph: GraphDefinition | null;
  manifests: Record<string, NodeManifest>;
  workflowId?: string | null;
  queryText: string;
  compareTriggerSeq?: number;
  onComparingChange?: (comparing: boolean) => void;
  isPrimaryQueryBusy?: boolean;
  onCompareStarted?: (groupId: string, runAId: string, runBId: string) => void;
  onCompareProgress?: (
    groupId: string,
    status: string,
    runAStatus?: string | null,
    runBStatus?: string | null
  ) => void;
  onCompareCancelling?: (groupId: string) => void;
  onCompareSettled?: (groupId: string, status: string) => void;
  initialState?: CompareSessionSnapshot | null;
  onStateChange?: (state: CompareSessionSnapshot) => void;
}

export const CompareTab: React.FC<CompareTabProps> = ({
  graph,
  manifests,
  workflowId,
  queryText,
  compareTriggerSeq = 0,
  onComparingChange,
  isPrimaryQueryBusy = false,
  onCompareStarted,
  onCompareProgress,
  onCompareCancelling,
  onCompareSettled,
  initialState = null,
  onStateChange,
}) => {
  const nodes = useMemo(() => graph?.nodes ?? [], [graph]);
  const [selectedNodeId, setSelectedNodeId] = useState<string>(() => {
    if (
      initialState?.selectedNodeId &&
      nodes.some((n) => n.id === initialState.selectedNodeId)
    ) {
      return initialState.selectedNodeId;
    }
    const preferred = nodes.find((n) => n.type === "reranker" || n.type === "vector_retriever" || n.type === "litellm_llm");
    return preferred?.id || nodes[0]?.id || "";
  });
  const [overridesB, setOverridesB] = useState<Record<string, Record<string, unknown>>>(
    () => initialState?.overridesB ?? {}
  );
  const [savedVariants, setSavedVariants] = useState<VariantRecord[]>([]);
  const [selectedVariantId, setSelectedVariantId] = useState<string>(
    () => initialState?.selectedVariantId ?? ""
  );
  const [variantName, setVariantName] = useState<string>(
    () => initialState?.variantName || "Variant B"
  );
  const [bypassCache, setBypassCache] = useState<boolean>(
    () => Boolean(initialState?.bypassCache)
  );
  const [executionOrder, setExecutionOrder] = useState<"ab" | "ba">(
    () => initialState?.executionOrder ?? "ab"
  );

  const [isComparing, setIsComparing] = useState<boolean>(false);
  const [activeGroupId, setActiveGroupId] = useState<string | null>(
    () => initialState?.activeGroupId ?? null
  );
  const [compareResult, setCompareResult] = useState<CompareGroupDetail | null>(null);
  const [compareError, setCompareError] = useState<string | null>(null);
  const [liveStatusHint, setLiveStatusHint] = useState<string | null>(null);
  const [subTab, setSubTab] = useState<"answer" | "sources" | "trace">(
    () => initialState?.subTab ?? "answer"
  );
  const pollTimerRef = useRef<number | null>(null);
  const compareSeqRef = useRef<number>(0);
  const cancelRequestedRef = useRef<boolean>(false);
  const socketsRef = useRef<WebSocket[]>([]);
  const lastTriggerSeqRef = useRef<number>(compareTriggerSeq);
  const prevWorkflowIdRef = useRef<string | null | undefined>(workflowId);
  const hydratedGroupIdRef = useRef<string | null>(null);
  const didMountReportRef = useRef<boolean>(false);

  const closeSockets = () => {
    for (const ws of socketsRef.current) {
      try {
        ws.close();
      } catch {
        // Ignore already-closed WebSockets
      }
    }
    socketsRef.current = [];
  };

  const stopPolling = () => {
    compareSeqRef.current += 1;
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    closeSockets();
  };

  useEffect(() => {
    onComparingChange?.(isComparing);
  }, [isComparing, onComparingChange]);

  useEffect(() => {
    if (!nodes.some((n) => n.id === selectedNodeId)) {
      const preferred = nodes.find((n) => n.type === "reranker" || n.type === "vector_retriever" || n.type === "litellm_llm");
      setSelectedNodeId(preferred?.id || nodes[0]?.id || "");
    }
  }, [nodes, selectedNodeId]);

  useEffect(() => {
    if (!didMountReportRef.current) {
      didMountReportRef.current = true;
      return;
    }
    onStateChange?.({
      selectedNodeId,
      overridesB,
      selectedVariantId,
      variantName,
      bypassCache,
      executionOrder,
      activeGroupId,
      subTab,
    });
  }, [
    selectedNodeId,
    overridesB,
    selectedVariantId,
    variantName,
    bypassCache,
    executionOrder,
    activeGroupId,
    subTab,
    onStateChange,
  ]);

  // Reset Compare state cleanly ONLY when switching workflows after mount
  useEffect(() => {
    const workflowChanged = prevWorkflowIdRef.current !== workflowId;
    prevWorkflowIdRef.current = workflowId;

    if (workflowChanged) {
      stopPolling();
      cancelRequestedRef.current = false;
      setIsComparing(false);
      setActiveGroupId(null);
      setCompareResult(null);
      setCompareError(null);
      setLiveStatusHint(null);
      setSelectedVariantId("");
      setVariantName("Variant B");
      setOverridesB({});
    }

    if (!workflowId) {
      setSavedVariants([]);
      return;
    }
    let active = true;
    listWorkflowVariants(workflowId)
      .then((rows) => {
        if (active) setSavedVariants(rows);
      })
      .catch(() => {
        if (active) setSavedVariants([]);
      });
    return () => {
      active = false;
    };
  }, [workflowId]);

  const monitorCompareGroup = (
    groupId: string,
    runAId: string | null,
    runBId: string | null,
    mySeq: number
  ) => {
    const fetchAndCheck = async (): Promise<boolean> => {
      if (compareSeqRef.current !== mySeq) return true;
      try {
        const detail = await getCompareGroup(groupId);
        if (compareSeqRef.current !== mySeq) return true;
        setCompareResult(detail);
        onCompareProgress?.(
          groupId,
          detail.status,
          detail.diff?.summary?.run_a_status ?? null,
          detail.diff?.summary?.run_b_status ?? null
        );
        if (
          detail.status === "finished" ||
          detail.status === "cancelled" ||
          detail.status === "error"
        ) {
          stopPolling();
          setIsComparing(false);
          setLiveStatusHint(null);
          onCompareSettled?.(groupId, detail.status);
          return true;
        }
        return false;
      } catch (err) {
        if (compareSeqRef.current === mySeq) {
          stopPolling();
          setIsComparing(false);
          setLiveStatusHint(null);
          setCompareError(err instanceof Error ? err.message : "Compare poll failed");
          onCompareSettled?.(groupId, "error");
        }
        return true;
      }
    };

    let wsConnectedCount = 0;
    const attachWs = (runId: string, label: string) => {
      subscribeToRunEvents(runId, (ev: RunEvent) => {
        if (compareSeqRef.current !== mySeq) return;
        if (ev.type === "started" && ev.node_id) {
          setLiveStatusHint(`${label}: ${ev.node_id}...`);
        } else if (!ev.node_id && (ev.type === "finished" || ev.type === "error")) {
          void fetchAndCheck();
        }
      })
        .then((ws) => {
          if (compareSeqRef.current !== mySeq) {
            try {
              ws.close();
            } catch {
              // Ignore
            }
            return;
          }
          wsConnectedCount += 1;
          socketsRef.current.push(ws);
        })
        .catch(() => {
          // Polling handles fallback seamlessly when WebSocket is unavailable
        });
    };

    if (runAId) attachWs(runAId, "Variant A");
    if (runBId) attachWs(runBId, "Variant B");

    let pollAttempt = 0;
    const scheduleNext = async () => {
      const done = await fetchAndCheck();
      if (!done && compareSeqRef.current === mySeq) {
        pollAttempt += 1;
        const nextDelay =
          wsConnectedCount >= 2 ? 1200 : Math.min(1200, 400 + pollAttempt * 200);
        pollTimerRef.current = window.setTimeout(() => {
          void scheduleNext();
        }, nextDelay);
      }
    };
    return scheduleNext();
  };

  // Rehydrate compare results cleanly after an app reload if activeGroupId was restored
  useEffect(() => {
    const targetGroupId = activeGroupId;
    if (!targetGroupId || compareResult || hydratedGroupIdRef.current === targetGroupId) {
      return;
    }
    hydratedGroupIdRef.current = targetGroupId;
    const mySeq = compareSeqRef.current;
    let active = true;
    getCompareGroup(targetGroupId)
      .then((detail) => {
        if (!active || compareSeqRef.current !== mySeq) return;
        setCompareResult(detail);
        if (detail.status !== "finished" && detail.status !== "cancelled" && detail.status !== "error") {
          setIsComparing(true);
          setLiveStatusHint("Resuming live A | B compare...");
          if (detail.run_a_id && detail.run_b_id) {
            onCompareStarted?.(targetGroupId, detail.run_a_id, detail.run_b_id);
          }
          void monitorCompareGroup(targetGroupId, detail.run_a_id, detail.run_b_id, mySeq);
        }
      })
      .catch(() => {
        if (!active) return;
        // Persisted group was purged/missing from SQLite; clear stale group reference
        setActiveGroupId(null);
      });
    return () => {
      active = false;
    };
  }, [activeGroupId, compareResult]);

  useEffect(() => {
    return () => {
      stopPolling();
    };
  }, []);

  const selectedNode = useMemo(
    () => nodes.find((n) => n.id === selectedNodeId) ?? null,
    [nodes, selectedNodeId],
  );
  const selectedManifest = selectedNode ? manifests[selectedNode.type] : undefined;
  const canBypassSelected = isNodeBypassCompatible(selectedManifest);
  const selectedOverrides = overridesB[selectedNodeId] ?? {};
  const isSelectedBypassed = Boolean(selectedOverrides.__bypass__);

  const schemaProps = useMemo(() => {
    const props = selectedManifest?.config_schema?.properties;
    if (!props || typeof props !== "object") return [];
    return Object.entries(props).filter(([key]) => !key.startsWith("__") && key !== "secret_ref");
  }, [selectedManifest]);

  const handleOverrideChange = (key: string, value: unknown) => {
    if (!selectedNodeId) return;
    setOverridesB((prev) => buildVariantBOverridePatch(nodes, selectedNodeId, { [key]: value }, prev));
  };

  const handleSaveVariant = async () => {
    if (!workflowId) return;
    const cleanName = variantName.trim() || "Variant B";
    const vid = selectedVariantId || `var_${Date.now()}`;
    try {
      const saved = await saveWorkflowVariant(workflowId, vid, {
        name: cleanName,
        overrides: overridesB,
      });
      setSelectedVariantId(saved.id);
      const refreshed = await listWorkflowVariants(workflowId);
      setSavedVariants(refreshed);
      setCompareError(null);
    } catch (err) {
      setCompareError(err instanceof Error ? err.message : "Failed to save variant");
    }
  };

  const handleSelectSavedVariant = (id: string) => {
    setSelectedVariantId(id);
    if (!id) {
      setOverridesB({});
      setVariantName("Variant B");
      return;
    }
    const match = savedVariants.find((v) => v.id === id);
    if (match) {
      setVariantName(match.name);
      setOverridesB(match.overrides || {});
    }
  };

  const handleDeleteSavedVariant = async () => {
    if (!workflowId || !selectedVariantId) return;
    try {
      await deleteWorkflowVariant(workflowId, selectedVariantId);
      setSavedVariants((prev) => prev.filter((v) => v.id !== selectedVariantId));
      setSelectedVariantId("");
    } catch (err) {
      setCompareError(err instanceof Error ? err.message : "Failed to delete variant");
    }
  };

  const handleRunCompare = async () => {
    if (isPrimaryQueryBusy) {
      setCompareError("Wait for the active Query run to finish before starting A | B Compare.");
      return;
    }
    if (!graph || !queryText.trim()) {
      setCompareError("Enter a query below and ensure a valid graph is loaded.");
      return;
    }
    stopPolling();
    const mySeq = compareSeqRef.current;
    cancelRequestedRef.current = false;
    setCompareError(null);
    setLiveStatusHint("Starting A | B compare...");
    setIsComparing(true);

    try {
      const startRes = await executeWithTrustPrompt(() =>
        startCompare({
          graph,
          inputs: { query: queryText.trim() },
          workflow_id: workflowId && workflowId !== "wf-default" ? workflowId : null,
          variant_a_name: "Variant A (Baseline)",
          variant_b_name: variantName.trim() || "Variant B",
          variant_b_overrides: overridesB,
          bypass_cache: bypassCache,
          execution_order: executionOrder,
          wait: false,
        })
      );

      if (compareSeqRef.current !== mySeq) {
        return;
      }
      hydratedGroupIdRef.current = startRes.compare_group_id;
      setActiveGroupId(startRes.compare_group_id);
      onCompareStarted?.(startRes.compare_group_id, startRes.run_a_id, startRes.run_b_id);

      if (cancelRequestedRef.current) {
        onCompareCancelling?.(startRes.compare_group_id);
        let cancelledStatus = "cancelled";
        try {
          await cancelCompareGroup(startRes.compare_group_id);
          const detail = await getCompareGroup(startRes.compare_group_id);
          cancelledStatus = detail.status || "cancelled";
          if (compareSeqRef.current === mySeq) setCompareResult(detail);
        } finally {
          onCompareSettled?.(startRes.compare_group_id, cancelledStatus);
          if (compareSeqRef.current === mySeq) {
            stopPolling();
            setIsComparing(false);
            setLiveStatusHint(null);
          }
        }
        return;
      }

      await monitorCompareGroup(
        startRes.compare_group_id,
        startRes.run_a_id,
        startRes.run_b_id,
        mySeq
      );
    } catch (err) {
      if (compareSeqRef.current === mySeq) {
        stopPolling();
        setIsComparing(false);
        setLiveStatusHint(null);
        setCompareError(err instanceof Error ? err.message : "Compare failed to start");
      }
    }
  };

  useEffect(() => {
    if (compareTriggerSeq !== lastTriggerSeqRef.current) {
      lastTriggerSeqRef.current = compareTriggerSeq;
      if (compareTriggerSeq > 0) {
        void handleRunCompare();
      }
    }
  }, [compareTriggerSeq]);

  const handleCancelCompare = async () => {
    cancelRequestedRef.current = true;
    if (!activeGroupId) {
      stopPolling();
      setIsComparing(false);
      setLiveStatusHint(null);
      return;
    }
    onCompareCancelling?.(activeGroupId);
    let finalStatus = "cancelled";
    try {
      await cancelCompareGroup(activeGroupId);
      const detail = await getCompareGroup(activeGroupId);
      finalStatus = detail.status || "cancelled";
      setCompareResult(detail);
    } catch (err) {
      setCompareError(err instanceof Error ? err.message : "Cancel failed");
    } finally {
      onCompareSettled?.(activeGroupId, finalStatus);
      stopPolling();
      setIsComparing(false);
      setLiveStatusHint(null);
    }
  };

  const diff = compareResult?.diff;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
      {/* Variant B Configurator */}
      <div
        style={{
          padding: "10px",
          backgroundColor: "#0f172a",
          border: "1px solid #334155",
          borderRadius: "8px",
          display: "flex",
          flexDirection: "column",
          gap: "8px",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: "8px",
          }}
        >
          <span
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
              fontSize: "12px",
              fontWeight: 700,
              color: "#e2e8f0",
            }}
          >
            <GitCompare size={14} color="#38bdf8" aria-hidden="true" />
            Variant B Overrides vs Baseline A
          </span>

          <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
            {workflowId ? (
              <>
                <select
                  aria-label="Saved variants"
                  value={selectedVariantId}
                  onChange={(e) => handleSelectSavedVariant(e.target.value)}
                  style={{
                    backgroundColor: "#1e293b",
                    color: "#e2e8f0",
                    border: "1px solid #334155",
                    borderRadius: "5px",
                    padding: "4px 6px",
                    fontSize: "11px",
                  }}
                >
                  <option value="">Unsaved variant</option>
                  {savedVariants.map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.name}
                    </option>
                  ))}
                </select>
                <input
                  type="text"
                  aria-label="Variant B name"
                  value={variantName}
                  onChange={(e) => setVariantName(e.target.value)}
                  placeholder="Variant B name"
                  style={{
                    width: "120px",
                    backgroundColor: "#1e293b",
                    color: "#f8fafc",
                    border: "1px solid #334155",
                    borderRadius: "5px",
                    padding: "4px 6px",
                    fontSize: "11px",
                  }}
                />
                <button
                  type="button"
                  onClick={handleSaveVariant}
                  title="Save Variant B preset"
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "4px",
                    padding: "4px 8px",
                    backgroundColor: "#1e293b",
                    border: "1px solid #334155",
                    borderRadius: "5px",
                    color: "#38bdf8",
                    fontSize: "11px",
                    cursor: "pointer",
                  }}
                >
                  <Save size={11} aria-hidden="true" />
                  Save
                </button>
                {selectedVariantId && (
                  <button
                    type="button"
                    onClick={handleDeleteSavedVariant}
                    title="Delete selected variant"
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      padding: "4px 6px",
                      backgroundColor: "#1e293b",
                      border: "1px solid #334155",
                      borderRadius: "5px",
                      color: "#f87171",
                      cursor: "pointer",
                    }}
                  >
                    <Trash2 size={11} aria-hidden="true" />
                  </button>
                )}
              </>
            ) : (
              <span style={{ fontSize: "10px", color: "#94a3b8" }}>
                Save workflow to persist named presets
              </span>
            )}
          </div>
        </div>

        <div style={{ fontSize: "11px", color: "#94a3b8", display: "flex", justifyContent: "space-between", gap: "8px", flexWrap: "wrap" }}>
          <span>
            Compare query (edit in bar below):{" "}
            <strong style={{ color: "#e2e8f0" }}>{queryText.trim() || "(empty)"}</strong>
          </span>
          {liveStatusHint && (
            <span style={{ color: "#38bdf8", fontWeight: 600 }}>{liveStatusHint}</span>
          )}
        </div>

        {/* Node Selector + Fields */}
        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          <label style={{ fontSize: "11px", color: "#94a3b8" }}>
            Node:
            <select
              aria-label="Variant B target node"
              value={selectedNodeId}
              onChange={(e) => setSelectedNodeId(e.target.value)}
              style={{
                marginLeft: "6px",
                backgroundColor: "#1e293b",
                color: "#f8fafc",
                border: "1px solid #334155",
                borderRadius: "5px",
                padding: "4px 6px",
                fontSize: "11px",
              }}
            >
              {nodes.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.id} ({n.type}){overridesB[n.id] ? " *" : ""}
                </option>
              ))}
            </select>
          </label>

          {canBypassSelected && (
            <label
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "5px",
                fontSize: "11px",
                color: isSelectedBypassed ? "#fde047" : "#cbd5e1",
                cursor: "pointer",
              }}
            >
              <input
                type="checkbox"
                checked={isSelectedBypassed}
                onChange={(e) => handleOverrideChange("__bypass__", e.target.checked)}
              />
              Bypass node (pass-through)
            </label>
          )}

          <label
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "5px",
              fontSize: "11px",
              color: "#94a3b8",
              cursor: "pointer",
              marginLeft: "auto",
            }}
          >
            <input
              type="checkbox"
              checked={bypassCache}
              onChange={(e) => setBypassCache(e.target.checked)}
            />
            Cold benchmark (bypass cache)
          </label>

          <select
            aria-label="Execution order"
            title="Switch Variant execution order to check OS/provider cache bias"
            value={executionOrder}
            onChange={(e) => setExecutionOrder(e.target.value === "ba" ? "ba" : "ab")}
            style={{
              backgroundColor: "#1e293b",
              color: "#cbd5e1",
              border: "1px solid #334155",
              borderRadius: "5px",
              padding: "4px 6px",
              fontSize: "11px",
            }}
          >
            <option value="ab">Order: A then B</option>
            <option value="ba">Order: B then A</option>
          </select>

          {isComparing ? (
            <button
              type="button"
              onClick={handleCancelCompare}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "5px",
                padding: "5px 10px",
                backgroundColor: "#dc2626",
                color: "#ffffff",
                border: "none",
                borderRadius: "6px",
                fontSize: "11px",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              <Square size={11} fill="#ffffff" aria-hidden="true" />
              Cancel Compare
            </button>
          ) : (
            <button
              type="button"
              onClick={handleRunCompare}
              disabled={!graph || nodes.length === 0 || isPrimaryQueryBusy}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "5px",
                padding: "5px 11px",
                backgroundColor: "#2563eb",
                color: "#ffffff",
                border: "none",
                borderRadius: "6px",
                fontSize: "11px",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              <Play size={11} fill="#ffffff" aria-hidden="true" />
              Run A | B Compare
            </button>
          )}
        </div>

        {/* All JSON-Schema config fields for selected node (Hard Rule 10) */}
        {!isSelectedBypassed && schemaProps.length > 0 && (() => {
          const mergedVariantConfig = {
            ...(selectedNode?.config ?? {}),
            ...selectedOverrides,
          };
          const chunkerErrors = selectedManifest
            ? getChunkerValidationErrors(selectedManifest.id, mergedVariantConfig)
            : [];
          return (
            <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
              {chunkerErrors.length > 0 && (
                <div
                  role="alert"
                  style={{
                    padding: "5px 8px",
                    borderRadius: "5px",
                    backgroundColor: "rgba(239, 68, 68, 0.12)",
                    border: "1px solid rgba(239, 68, 68, 0.4)",
                    color: "#fca5a5",
                    fontSize: "10px",
                  }}
                >
                  {chunkerErrors[0]}
                </div>
              )}
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(170px, 1fr))", gap: "8px" }}>
                {schemaProps.map(([propKey, rawSchema]) => {
                  const prop = resolvePropertySchema(rawSchema, selectedManifest?.config_schema);
                  const baseVal = selectedNode?.config?.[propKey];
                  const overrideVal = selectedOverrides[propKey];
                  const hasExplicitOverride = Object.prototype.hasOwnProperty.call(
                    selectedOverrides,
                    propKey,
                  );
                  const displayVal = hasExplicitOverride
                    ? overrideVal
                    : baseVal !== undefined
                    ? baseVal
                    : prop.default ?? "";
                  const fieldId = `cmp-b-${selectedNodeId}-${propKey}`;
                  const dynamicUnit = selectedManifest
                    ? getChunkerUnitLabel(selectedManifest.id, mergedVariantConfig, propKey)
                    : null;
                  const isFullSpan = prop.format === "separators_list";

                  return (
                    <div
                      key={propKey}
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        gap: "3px",
                        gridColumn: isFullSpan ? "1 / -1" : undefined,
                      }}
                    >
                      {prop.type !== "boolean" && (
                        <label htmlFor={fieldId} style={{ fontSize: "10px", color: "#94a3b8" }}>
                          {propKey}
                          {dynamicUnit ? ` (${dynamicUnit})` : ""}
                        </label>
                      )}
                      <SchemaBasicInput
                        id={fieldId}
                        fieldKey={propKey}
                        propSchema={prop}
                        value={displayVal}
                        explicitValue={hasExplicitOverride ? overrideVal : baseVal}
                        compact
                        highlighted={hasExplicitOverride}
                        onChange={(nextVal) => handleOverrideChange(propKey, nextVal)}
                      />
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })()}

        {Object.keys(overridesB).length > 0 && (
          <div style={{ fontSize: "10px", color: "#38bdf8", fontFamily: "monospace" }}>
            Active Variant B overrides: {JSON.stringify(overridesB)}
          </div>
        )}
      </div>

      {compareError && (
        <div
          role="alert"
          style={{
            padding: "8px 10px",
            borderRadius: "6px",
            backgroundColor: "rgba(153, 27, 27, 0.3)",
            border: "1px solid rgba(239, 68, 68, 0.5)",
            color: "#fecaca",
            fontSize: "11px",
          }}
        >
          {compareError}
        </div>
      )}

      {/* Index Mismatch / Embedder Warnings */}
      {compareResult && compareResult.warnings.length > 0 && (
        <div
          role="status"
          style={{
            padding: "8px 10px",
            borderRadius: "6px",
            backgroundColor: "rgba(180, 83, 9, 0.25)",
            border: "1px solid rgba(245, 158, 11, 0.5)",
            color: "#fde68a",
            fontSize: "11px",
            display: "flex",
            flexDirection: "column",
            gap: "4px",
          }}
        >
          {compareResult.warnings.map((w, idx) => (
            <div key={idx} style={{ display: "flex", alignItems: "center", gap: "6px" }}>
              <AlertTriangle size={12} aria-hidden="true" />
              <span>{w}</span>
            </div>
          ))}
        </div>
      )}

      {/* Results View */}
      {compareResult && diff ? (
        <>
          <div style={{ display: "flex", gap: "6px", borderBottom: "1px solid #334155", paddingBottom: "6px" }}>
            {(["answer", "sources", "trace"] as const).map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => setSubTab(t)}
                style={{
                  padding: "4px 10px",
                  borderRadius: "5px",
                  border: "none",
                  backgroundColor: subTab === t ? "#1e3a5f" : "#1e293b",
                  color: subTab === t ? "#38bdf8" : "#94a3b8",
                  fontSize: "11px",
                  fontWeight: 600,
                  cursor: "pointer",
                  textTransform: "capitalize",
                }}
              >
                {t}
              </button>
            ))}
            <span style={{ marginLeft: "auto", fontSize: "11px", color: "#94a3b8" }}>
              status: <strong style={{ color: "#f8fafc" }}>{compareResult.status}</strong>
            </span>
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
            {[
              {
                label: compareResult.variant_a_name || "Variant A",
                timing: diff.timing_a,
                answer: diff.answer_a,
                nodeRuns: compareResult.node_runs_a,
                runStatus: diff.summary.run_a_status ?? (compareResult.run_a?.status as string | undefined),
                isB: false,
              },
              {
                label: compareResult.variant_b_name || "Variant B",
                timing: diff.timing_b,
                answer: diff.answer_b,
                nodeRuns: compareResult.node_runs_b,
                runStatus: diff.summary.run_b_status ?? (compareResult.run_b?.status as string | undefined),
                isB: true,
              },
            ].map((col) => {
              const sortedChunks = getSortedVariantChunks(diff, col.isB);
              const firstNodeError = col.timing.per_node.find((pn) => pn.error)?.error;
              const colHasError = col.runStatus === "error" || Boolean(firstNodeError);
              return (
              <div
                key={col.isB ? "variant-b" : "variant-a"}
                style={{
                  padding: "10px",
                  backgroundColor: "#0f172a",
                  border: colHasError ? "1px solid rgba(239, 68, 68, 0.55)" : "1px solid #334155",
                  borderRadius: "8px",
                  display: "flex",
                  flexDirection: "column",
                  gap: "8px",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "6px" }}>
                  <span style={{ fontSize: "12px", fontWeight: 700, color: colHasError ? "#f87171" : col.isB ? "#38bdf8" : "#f8fafc" }}>
                    {col.label}
                    {colHasError ? " (Error)" : ""}
                  </span>
                  <span style={{ fontSize: "10px", color: "#94a3b8" }}>
                    wall: {col.timing.wall_ms.toFixed(1)} ms · compute:{" "}
                    <strong style={{ color: "#e2e8f0" }}>{col.timing.effective_ms.toFixed(1)} ms</strong>
                  </span>
                </div>

                {subTab === "answer" && (
                  <div
                    style={{
                      fontSize: "12px",
                      lineHeight: 1.5,
                      color: colHasError && !col.answer ? "#fca5a5" : "#e2e8f0",
                      whiteSpace: "pre-wrap",
                      minHeight: "80px",
                    }}
                  >
                    {col.answer ||
                      (colHasError
                        ? `Run failed${firstNodeError ? `: ${firstNodeError}` : " (see Trace tab)"}`
                        : "(Waiting / no answer)")}
                  </div>
                )}

                {subTab === "sources" && (
                  <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                    {sortedChunks.length === 0 ? (
                      <div style={{ fontSize: "11px", color: "#94a3b8", fontStyle: "italic" }}>
                        No chunks retrieved for this variant.
                      </div>
                    ) : (
                      sortedChunks.map((c) => (
                        <div key={c.key} style={{ padding: "6px", backgroundColor: "#1e293b", borderRadius: "5px", fontSize: "11px" }}>
                          <div
                            style={{
                              display: "flex",
                              justifyContent: "space-between",
                              color: c.membership === "shared" ? "#34d399" : "#fde047",
                              fontWeight: 600,
                              gap: "6px",
                            }}
                          >
                            <span>
                              #{c.rank} {c.asset_id || c.key}
                            </span>
                            <span>
                              {c.score !== null && c.score !== undefined ? `${c.score.toFixed(3)} · ` : ""}
                              {c.membership === "shared"
                                ? "shared"
                                : c.membership === "only_b"
                                ? "only B"
                                : "only A"}
                            </span>
                          </div>
                          <div style={{ color: "#cbd5e1", marginTop: "2px" }}>{c.text_preview}</div>
                        </div>
                      ))
                    )}
                  </div>
                )}

                {subTab === "trace" && (
                  <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                    {col.timing.per_node.map((pn, i) => (
                      <div
                        key={`${pn.node_id}-${pn.iteration}-${i}`}
                        style={{
                          display: "flex",
                          flexDirection: "column",
                          gap: "3px",
                          padding: "4px 6px",
                          backgroundColor: "#1e293b",
                          borderRadius: "4px",
                          fontSize: "11px",
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                          <span style={{ display: "inline-flex", alignItems: "center", gap: "5px" }}>
                            {pn.error ? (
                              <AlertCircle size={11} color="#f87171" aria-hidden="true" />
                            ) : pn.cache_hit ? (
                              <Zap size={11} color="#22d3ee" aria-hidden="true" />
                            ) : (
                              <CheckCircle2 size={11} color="#4ade80" aria-hidden="true" />
                            )}
                            {pn.node_id}
                            {pn.iteration > 1 && (
                              <span style={{ color: "#a5b4fc", fontSize: "10px" }}>
                                iter #{pn.iteration}
                              </span>
                            )}
                            {pn.bypassed && (
                              <span style={{ color: "#fde047", fontSize: "10px" }}>bypassed</span>
                            )}
                            {pn.cache_hit && (
                              <span style={{ color: "#67e8f9", fontSize: "10px" }}>
                                cached (orig {pn.original_duration_ms.toFixed(1)} ms)
                              </span>
                            )}
                          </span>
                          <span style={{ color: "#94a3b8" }}>{pn.duration_ms.toFixed(1)} ms</span>
                        </div>
                        {pn.error && (
                          <div style={{ fontSize: "10px", color: "#fca5a5", wordBreak: "break-word" }}>
                            {pn.error}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
            })}
          </div>

          {/* Bottom Diff Summary */}
          <div
            style={{
              padding: "8px 12px",
              backgroundColor: "#131c31",
              border: "1px solid #334155",
              borderRadius: "6px",
              fontSize: "11px",
              color: "#cbd5e1",
              display: "flex",
              flexDirection: "column",
              gap: "4px",
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}>
              <span style={{ fontWeight: 600, color: "#38bdf8" }}>{summarizeCompareHeadline(diff)}</span>
              <span style={{ color: "#94a3b8" }}>
                wall Δ {formatDeltaMs(diff.summary.wall_delta_ms)} · order:{" "}
                {compareResult.execution_order === "ba" ? "B → A" : "A → B"}
              </span>
            </div>
            {diff.shared_chunks.some((c) => typeof c.rank_delta === "number" && c.rank_delta !== 0) && (
              <div style={{ display: "flex", gap: "6px", flexWrap: "wrap", fontSize: "10px" }}>
                {diff.shared_chunks.map((c) => {
                  const delta = typeof c.rank_delta === "number" ? c.rank_delta : 0;
                  return (
                    <span
                      key={c.key}
                      style={{
                        padding: "2px 6px",
                        backgroundColor: "#1e293b",
                        borderRadius: "4px",
                      }}
                    >
                      {c.asset_id || c.key}: #{c.rank_a} → #{c.rank_b}
                      {delta !== 0 ? ` (${delta > 0 ? `+${delta}` : delta})` : ""}
                    </span>
                  );
                })}
              </div>
            )}
          </div>
        </>
      ) : (
        <div style={{ fontSize: "12px", color: "#94a3b8", fontStyle: "italic" }}>
          Select a node override or toggle node bypass above, then click <strong>Run A | B Compare</strong> to run both variants side by side with shared cache and uncached compute metrics.
        </div>
      )}
    </div>
  );
};
