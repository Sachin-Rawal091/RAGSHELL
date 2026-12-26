import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  ChevronRight,
  Database,
  RefreshCw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import {
  clearVectorStores,
  deleteIndex,
  deleteIndexDocuments,
  fetchIndexDocuments,
  fetchIndices,
  fetchVectorStoreBackends,
  reconcileVectorIndex,
} from "../api";
import type {
  IndexRecord,
  VectorDocumentSummary,
  VectorDocumentsResponse,
  VectorStoreBackendInfo,
} from "../types";
import { useAccessibleModal } from "../utils/useAccessibleModal";

export interface VectorStorageManagerProps {
  isRunning?: boolean;
  onIndicesChanged?: () => void;
}

const DELETE_BATCH_LIMIT = 200;

type ConfirmAction =
  | { kind: "documents"; collectionKey: string; idx: IndexRecord; docs: VectorDocumentSummary[] }
  | { kind: "collection"; collectionKey: string; idx: IndexRecord }
  | {
      kind: "clear_backend";
      backendId: string;
      backendLabel: string;
      count: number;
      totalChunks: number;
    }
  | { kind: "clear_all"; count: number; totalChunks: number };

function collectionKeyFor(idx: IndexRecord): string {
  return `${idx.backend ?? "lancedb"}::${idx.uri ?? ""}::${idx.collection_name}`;
}

function sumChunks(
  items: IndexRecord[],
  docsByKey: Record<string, VectorDocumentsResponse>
): number {
  return items.reduce((sum, idx) => {
    const live = docsByKey[collectionKeyFor(idx)]?.total_chunks;
    return sum + (typeof live === "number" ? live : idx.chunk_count || 0);
  }, 0);
}

export const VectorStorageManager: React.FC<VectorStorageManagerProps> = ({
  isRunning = false,
  onIndicesChanged,
}) => {
  const [backends, setBackends] = useState<VectorStoreBackendInfo[]>([]);
  const [indices, setIndices] = useState<IndexRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [reconcileHintKey, setReconcileHintKey] = useState<string | null>(null);

  const [activeBackendId, setActiveBackendId] = useState<string | null>(null);
  const [selectedCollectionKey, setSelectedCollectionKey] = useState<string>("");
  const [docsByKey, setDocsByKey] = useState<Record<string, VectorDocumentsResponse>>({});
  const [docsErrorByKey, setDocsErrorByKey] = useState<Record<string, string>>({});
  const [loadingDocsKey, setLoadingDocsKey] = useState<string | null>(null);
  const [docQuery, setDocQuery] = useState("");
  const [selectedByKey, setSelectedByKey] = useState<Record<string, Record<string, boolean>>>({});
  const [confirmAction, setConfirmAction] = useState<ConfirmAction | null>(null);

  // Generation guards prevent stale or post-close async responses from overwriting state.
  const overviewSeqRef = useRef(0);
  const docsSeqRef = useRef(0);
  const activeBackendRef = useRef<string | null>(null);
  activeBackendRef.current = activeBackendId;
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      overviewSeqRef.current += 1;
      docsSeqRef.current += 1;
    };
  }, []);

  const loadOverview = useCallback(async (opts?: { preserveError?: boolean }) => {
    const seq = ++overviewSeqRef.current;
    setLoading(true);
    if (!opts?.preserveError) {
      setError(null);
    }
    try {
      const [backendList, idxList] = await Promise.all([
        fetchVectorStoreBackends(),
        fetchIndices({ includeUnregistered: true }),
      ]);
      if (!mountedRef.current || seq !== overviewSeqRef.current) return;
      setBackends(Array.isArray(backendList) ? backendList : []);
      setIndices(Array.isArray(idxList) ? idxList : []);
    } catch (err) {
      if (!mountedRef.current || seq !== overviewSeqRef.current) return;
      if (!opts?.preserveError) {
        setError(err instanceof Error ? err.message : "Failed to load vector databases.");
      }
    } finally {
      if (mountedRef.current && seq === overviewSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const loadDocs = useCallback(async (idx: IndexRecord, opts?: { preserveError?: boolean }) => {
    const key = collectionKeyFor(idx);
    const seq = ++docsSeqRef.current;
    setLoadingDocsKey(key);
    if (!opts?.preserveError) {
      setError(null);
    }
    setDocsErrorByKey((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    try {
      const res = await fetchIndexDocuments(idx.collection_name, {
        backend: idx.backend,
        uri: idx.uri ?? undefined,
      });
      if (!mountedRef.current || seq !== docsSeqRef.current || activeBackendRef.current === null) {
        return;
      }
      setDocsByKey((prev) => ({ ...prev, [key]: res }));
    } catch (err) {
      if (!mountedRef.current || seq !== docsSeqRef.current || activeBackendRef.current === null) {
        return;
      }
      const msg =
        err instanceof Error
          ? err.message
          : `Failed to inspect documents in '${idx.collection_name}'.`;
      setDocsErrorByKey((prev) => ({ ...prev, [key]: msg }));
      if (!opts?.preserveError) {
        setError(msg);
      }
    } finally {
      if (mountedRef.current && seq === docsSeqRef.current) {
        setLoadingDocsKey((prev) => (prev === key ? null : prev));
      }
    }
  }, []);

  const closeModal = useCallback(() => {
    if (busyKey) return;
    // Escape dismisses an open inline confirmation first before closing the whole modal.
    if (confirmAction && confirmAction.kind !== "clear_all") {
      setConfirmAction(null);
      return;
    }
    docsSeqRef.current += 1;
    setActiveBackendId(null);
    setConfirmAction(null);
    setDocQuery("");
    setError(null);
    setDocsByKey({});
    setDocsErrorByKey({});
    setLoadingDocsKey(null);
  }, [busyKey, confirmAction]);

  const dismissClearAll = useCallback(() => {
    if (!busyKey) setConfirmAction(null);
  }, [busyKey]);

  const dialogRef = useAccessibleModal(activeBackendId !== null, closeModal);
  const clearAllDialogRef = useAccessibleModal(
    !activeBackendId && confirmAction?.kind === "clear_all",
    dismissClearAll
  );

  const activeBackend = useMemo(
    () => backends.find((b) => b.id === activeBackendId) ?? null,
    [backends, activeBackendId]
  );

  const backendIndices = useMemo(() => {
    if (!activeBackendId) return [];
    return indices.filter((idx) => (idx.backend ?? "lancedb") === activeBackendId);
  }, [indices, activeBackendId]);

  const activeIndex = useMemo(() => {
    if (backendIndices.length === 0) return null;
    return (
      backendIndices.find((idx) => collectionKeyFor(idx) === selectedCollectionKey) ??
      backendIndices[0]
    );
  }, [backendIndices, selectedCollectionKey]);

  // Single fetch trigger for active collection docs; skips already-loaded or previously failed keys.
  useEffect(() => {
    if (!activeBackendId) return;
    if (!activeIndex) {
      if (selectedCollectionKey !== "") setSelectedCollectionKey("");
      return;
    }
    const key = collectionKeyFor(activeIndex);
    if (selectedCollectionKey !== key) {
      setSelectedCollectionKey(key);
      return;
    }
    if (
      activeIndex.capabilities?.list_documents !== false &&
      !docsByKey[key] &&
      !(key in docsErrorByKey) &&
      loadingDocsKey !== key
    ) {
      void loadDocs(activeIndex);
    }
  }, [
    activeBackendId,
    activeIndex,
    selectedCollectionKey,
    docsByKey,
    docsErrorByKey,
    loadingDocsKey,
    loadDocs,
  ]);

  const openBackendModal = useCallback(
    (backendId: string) => {
      if (busyKey === "__clear__") return;
      setError(null);
      setNotice(null);
      setConfirmAction(null);
      setDocQuery("");
      setDocsErrorByKey({});
      setActiveBackendId(backendId);
      const first = indices.find((idx) => (idx.backend ?? "lancedb") === backendId);
      setSelectedCollectionKey(first ? collectionKeyFor(first) : "");
    },
    [indices, busyKey]
  );

  const populatedBackendCount = useMemo(
    () => new Set(indices.map((i) => i.backend ?? "lancedb")).size,
    [indices]
  );

  const totalAllChunks = useMemo(() => sumChunks(indices, docsByKey), [indices, docsByKey]);

  const toggleDocSelection = useCallback((key: string, assetId: string) => {
    setSelectedByKey((prev) => {
      const current = prev[key] ?? {};
      return {
        ...prev,
        [key]: { ...current, [assetId]: !current[assetId] },
      };
    });
  }, []);

  const toggleSelectAll = useCallback((key: string, docs: VectorDocumentSummary[]) => {
    setSelectedByKey((prev) => {
      const current = prev[key] ?? {};
      const allSelected = docs.length > 0 && docs.every((d) => current[d.asset_id]);
      const next: Record<string, boolean> = { ...current };
      for (const d of docs) {
        next[d.asset_id] = !allSelected;
      }
      return { ...prev, [key]: next };
    });
  }, []);

  const dropCollectionState = useCallback((key: string) => {
    setDocsByKey((prev) => {
      if (!(key in prev)) return prev;
      const copy = { ...prev };
      delete copy[key];
      return copy;
    });
    setDocsErrorByKey((prev) => {
      if (!(key in prev)) return prev;
      const copy = { ...prev };
      delete copy[key];
      return copy;
    });
    setSelectedByKey((prev) => {
      if (!(key in prev)) return prev;
      const copy = { ...prev };
      delete copy[key];
      return copy;
    });
  }, []);

  const handleConfirm = useCallback(async () => {
    if (!confirmAction || isRunning || busyKey) return;
    setError(null);
    setNotice(null);

    if (confirmAction.kind === "documents") {
      const { idx, collectionKey, docs } = confirmAction;
      setBusyKey(collectionKey);
      let totalDeleted = 0;
      let lastRes: Awaited<ReturnType<typeof deleteIndexDocuments>> | null = null;
      try {
        const allIds = docs.map((d) => d.asset_id);
        for (let i = 0; i < allIds.length; i += DELETE_BATCH_LIMIT) {
          const batch = allIds.slice(i, i + DELETE_BATCH_LIMIT);
          const res = await deleteIndexDocuments(idx.collection_name, batch, {
            backend: idx.backend,
            uri: idx.uri ?? undefined,
          });
          lastRes = res;
          totalDeleted += res.deleted_chunks;
          if (res.dropped_collection) break;
        }
        setConfirmAction(null);
        setReconcileHintKey(null);
        if (lastRes?.dropped_collection) {
          dropCollectionState(collectionKey);
          setNotice(
            `Deleted ${totalDeleted} chunk(s) and removed empty collection '${idx.collection_name}'.`
          );
        } else {
          setSelectedByKey((prev) => {
            const copy = { ...prev };
            delete copy[collectionKey];
            return copy;
          });
          setNotice(
            `Deleted ${totalDeleted} chunk(s) from '${idx.collection_name}'. ${
              lastRes?.remaining_documents ?? 0
            } doc(s), ${lastRes?.remaining_chunks ?? 0} chunk(s) remain.`
          );
          await loadDocs(idx, { preserveError: true });
        }
        await loadOverview({ preserveError: true });
        onIndicesChanged?.();
      } catch (err) {
        const baseMsg =
          err instanceof Error ? err.message : "Failed to delete selected documents.";
        setError(
          totalDeleted > 0
            ? `${baseMsg} (${totalDeleted} chunk(s) were deleted before failure.)`
            : baseMsg
        );
        setReconcileHintKey(collectionKey);
        setConfirmAction(null);
        await loadOverview({ preserveError: true });
        onIndicesChanged?.();
      } finally {
        setBusyKey(null);
      }
      return;
    }

    if (confirmAction.kind === "collection") {
      const { idx, collectionKey } = confirmAction;
      setBusyKey(collectionKey);
      try {
        await deleteIndex(idx.collection_name, {
          backend: idx.backend,
          uri: idx.uri ?? undefined,
        });
        dropCollectionState(collectionKey);
        setConfirmAction(null);
        setReconcileHintKey(null);
        setNotice(`Deleted collection '${idx.collection_name}'.`);
        await loadOverview({ preserveError: true });
        onIndicesChanged?.();
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to delete collection.");
        setReconcileHintKey(collectionKey);
        setConfirmAction(null);
        await loadOverview({ preserveError: true });
        onIndicesChanged?.();
      } finally {
        setBusyKey(null);
      }
      return;
    }

    if (confirmAction.kind === "clear_backend" || confirmAction.kind === "clear_all") {
      const targetBackend = confirmAction.kind === "clear_backend" ? confirmAction.backendId : null;
      const label =
        confirmAction.kind === "clear_backend" ? confirmAction.backendLabel : "all vector stores";
      setBusyKey("__clear__");
      try {
        const res = await clearVectorStores({
          confirm: true,
          backend: targetBackend,
          include_unregistered: true,
        });
        if (!targetBackend) {
          setDocsByKey({});
          setDocsErrorByKey({});
          setSelectedByKey({});
        } else {
          for (const item of res.cleared_collections) {
            dropCollectionState(`${item.backend}::${item.uri}::${item.collection_name}`);
          }
        }
        setConfirmAction(null);
        setReconcileHintKey(null);
        setNotice(
          `Cleared ${res.cleared_collections.length} collection(s) from ${label}. Workflows, runs, and API keys were preserved.`
        );
        await loadOverview({ preserveError: true });
        onIndicesChanged?.();
      } catch (err) {
        // Evict caches for any collections reported as cleared before the partial failure.
        const payload = (err as { payload?: Record<string, unknown> } | null)?.payload;
        const clearedList = Array.isArray(payload?.cleared_collections)
          ? (payload.cleared_collections as Array<{
              backend?: string;
              uri?: string;
              collection_name?: string;
            }>)
          : [];
        for (const item of clearedList) {
          if (item.collection_name) {
            dropCollectionState(
              `${item.backend ?? "lancedb"}::${item.uri ?? ""}::${item.collection_name}`
            );
          }
        }
        setError(
          err instanceof Error
            ? err.message
            : "Clear operation reported partial failures. Refresh or reconcile to inspect state."
        );
        setConfirmAction(null);
        await loadOverview({ preserveError: true });
        onIndicesChanged?.();
      } finally {
        setBusyKey(null);
      }
    }
  }, [
    confirmAction,
    isRunning,
    busyKey,
    dropCollectionState,
    loadDocs,
    loadOverview,
    onIndicesChanged,
  ]);

  const handleReconcile = useCallback(
    async (idx: IndexRecord) => {
      const key = collectionKeyFor(idx);
      if (isRunning || busyKey) return;
      setBusyKey(key);
      setError(null);
      setNotice(null);
      try {
        const res = await reconcileVectorIndex(idx.collection_name, {
          backend: idx.backend,
          uri: idx.uri ?? undefined,
        });
        setReconcileHintKey((prev) => (prev === key ? null : prev));
        if (res.action === "removed_missing_or_empty") {
          dropCollectionState(key);
          setNotice(`Reconciled '${idx.collection_name}': removed missing/empty record.`);
        } else {
          setNotice(
            `Reconciled '${idx.collection_name}': ${res.document_count} doc(s), ${res.chunk_count} chunk(s).`
          );
          await loadDocs(idx, { preserveError: true });
        }
        await loadOverview({ preserveError: true });
        onIndicesChanged?.();
      } catch (err) {
        setError(
          err instanceof Error ? err.message : `Failed to reconcile '${idx.collection_name}'.`
        );
      } finally {
        setBusyKey(null);
      }
    },
    [isRunning, busyKey, dropCollectionState, loadDocs, loadOverview, onIndicesChanged]
  );

  const activeKey = activeIndex ? collectionKeyFor(activeIndex) : "";
  const activeDocState = activeKey ? docsByKey[activeKey] : undefined;
  const activeDocError = activeKey ? docsErrorByKey[activeKey] : undefined;
  const activeCaps = activeIndex?.capabilities ?? activeBackend?.capabilities ?? {};
  const canListDocs = activeCaps.list_documents !== false;
  const canDeleteDocs = activeCaps.delete_documents !== false;
  const canDrop = activeCaps.drop_collection !== false;
  const canReconcile = activeCaps.reconcile !== false;
  const activeIsUnregistered =
    activeIndex?.record_state === "unregistered" || Boolean(activeIndex?.unregistered);
  const activeNeedsReconcile = Boolean(
    activeIndex &&
      (activeDocState?.drift_detected ||
        reconcileHintKey === activeKey ||
        activeIsUnregistered ||
        activeIndex.status === "missing")
  );
  const activeNeedle = docQuery.trim().toLowerCase();
  const filteredDocs = (activeDocState?.documents ?? []).filter((d) => {
    if (!activeNeedle) return true;
    return `${d.file_name} ${d.source} ${d.asset_id}`.toLowerCase().includes(activeNeedle);
  });
  const selectedMap = activeKey ? selectedByKey[activeKey] ?? {} : {};
  // Scope actionable deletion strictly to visible filtered rows so hidden items are never removed by surprise.
  const selectedDocs = filteredDocs.filter((d) => selectedMap[d.asset_id]);
  const hiddenSelectedCount = (activeDocState?.documents ?? []).filter(
    (d) => selectedMap[d.asset_id] && !filteredDocs.some((f) => f.asset_id === d.asset_id)
  ).length;
  const selectedChunks = selectedDocs.reduce((s, d) => s + d.chunk_count, 0);
  const allFilteredSelected =
    filteredDocs.length > 0 && filteredDocs.every((d) => selectedMap[d.asset_id]);
  const activeBackendTotalChunks = useMemo(
    () => sumChunks(backendIndices, docsByKey),
    [backendIndices, docsByKey]
  );

  return (
    <div className="rs-set-card rs-vs-card" role="region" aria-label="Vector databases">
      <div className="rs-set-row">
        <div className="rs-set-row-copy">
          <span className="rs-set-row-title">Vector databases</span>
          <span className="rs-set-row-desc">
            Select a database to inspect collections, delete specific files, or clear stored
            vectors. Workflows, runs, and API keys are never affected.
          </span>
        </div>
        <div className="rs-vs-head-actions">
          {populatedBackendCount > 1 && (
            <button
              type="button"
              className="rs-theme-btn rs-theme-btn-danger rs-theme-btn-sm"
              disabled={isRunning || Boolean(busyKey)}
              onClick={() => {
                setError(null);
                setNotice(null);
                setConfirmAction({
                  kind: "clear_all",
                  count: indices.length,
                  totalChunks: totalAllChunks,
                });
              }}
            >
              Clear all
            </button>
          )}
          <button
            type="button"
            className="rs-theme-btn rs-theme-btn-outline rs-theme-btn-sm"
            disabled={loading || Boolean(busyKey)}
            onClick={() => void loadOverview()}
          >
            <RefreshCw size={13} aria-hidden="true" />
            <span>{loading ? "Refreshing..." : "Refresh"}</span>
          </button>
        </div>
      </div>

      {!activeBackend && notice && (
        <div className="rs-vs-banner rs-vs-banner-ok" role="status">
          <span className="rs-vs-banner-text">{notice}</span>
          <button
            type="button"
            className="rs-vs-icon-btn"
            aria-label="Dismiss notice"
            onClick={() => setNotice(null)}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      )}

      {!activeBackend && error && (
        <div className="rs-vs-banner rs-vs-banner-error" role="alert">
          <AlertTriangle size={14} aria-hidden="true" />
          <span className="rs-vs-banner-text">{error}</span>
          <button
            type="button"
            className="rs-vs-icon-btn"
            aria-label="Dismiss error"
            onClick={() => setError(null)}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      )}

      {!activeBackend && confirmAction?.kind === "clear_all" && (
        <div
          ref={clearAllDialogRef}
          className="rs-vs-confirm"
          role="alertdialog"
          aria-modal="false"
          aria-label="Confirm clear all"
          aria-describedby="rs-vs-clear-all-desc"
          tabIndex={-1}
        >
          <div className="rs-vs-confirm-body">
            <strong>Clear all vector databases?</strong>
            <div id="rs-vs-clear-all-desc" className="rs-vs-confirm-meta">
              <span>
                Drops {confirmAction.count} collection(s) (~{confirmAction.totalChunks} chunks)
                across authorized storage locations. Workflows, runs, provider profiles, API keys,
                and backups are NOT deleted.
              </span>
            </div>
          </div>
          <div className="rs-vs-confirm-actions">
            <button
              type="button"
              className="rs-theme-btn rs-theme-btn-danger rs-theme-btn-sm"
              disabled={isRunning || Boolean(busyKey)}
              onClick={() => void handleConfirm()}
            >
              {busyKey ? "Clearing..." : "Confirm clear all"}
            </button>
            <button
              type="button"
              className="rs-theme-btn rs-theme-btn-outline rs-theme-btn-sm"
              disabled={Boolean(busyKey)}
              onClick={dismissClearAll}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      <div className="rs-vs-db-list">
        {backends.length === 0 ? (
          <div className="rs-vs-empty">
            <Database size={15} aria-hidden="true" />
            <span>{loading ? "Loading vector databases..." : "No vector backends registered."}</span>
          </div>
        ) : (
          backends.map((b) => {
            const dbColls = indices.filter((i) => (i.backend ?? "lancedb") === b.id);
            const dbChunks = sumChunks(dbColls, docsByKey);
            const isEmpty = dbColls.length === 0;

            return (
              <button
                key={b.id}
                type="button"
                className="rs-vs-db-row"
                disabled={busyKey === "__clear__"}
                onClick={() => openBackendModal(b.id)}
              >
                <Database size={16} className="rs-vs-db-icon" aria-hidden="true" />
                <div className="rs-vs-db-copy">
                  <span className="rs-vs-db-name">{b.display_name}</span>
                  <span className="rs-vs-db-summary">
                    {isEmpty
                      ? "Empty — no collections stored"
                      : `${dbColls.length} collection${dbColls.length === 1 ? "" : "s"} · ${dbChunks} chunk${dbChunks === 1 ? "" : "s"}`}
                  </span>
                </div>
                <span className="rs-vs-db-open">
                  <span>{isEmpty ? "View" : "Manage"}</span>
                  <ChevronRight size={14} aria-hidden="true" />
                </span>
              </button>
            );
          })
        )}
      </div>

      {activeBackend &&
        createPortal(
          <div
            className="rs-vs-backdrop"
            onClick={(e) => {
              if (e.target === e.currentTarget && !busyKey) {
                setConfirmAction(null);
                closeModal();
              }
            }}
          >
            <div
              ref={dialogRef}
              role="dialog"
              aria-modal="true"
              aria-label={`${activeBackend.display_name} storage manager`}
              className="rs-vs-modal"
              tabIndex={-1}
            >
              <div className="rs-vs-modal-head">
                <div className="rs-vs-modal-title-wrap">
                  <h3 className="rs-vs-modal-title">{activeBackend.display_name}</h3>
                  <span className="rs-vs-modal-sub" title={activeIndex?.uri ?? ""}>
                    {activeIndex?.uri
                      ? activeIndex.uri
                      : backendIndices.length === 0
                      ? "No collections stored in this database yet."
                      : `${backendIndices.length} collection(s)`}
                  </span>
                </div>
                <button
                  type="button"
                  className="rs-vs-icon-btn"
                  aria-label="Close database manager"
                  disabled={Boolean(busyKey)}
                  onClick={() => {
                    setConfirmAction(null);
                    closeModal();
                  }}
                >
                  <X size={16} aria-hidden="true" />
                </button>
              </div>

              {isRunning && (
                <div className="rs-vs-banner rs-vs-banner-warn rs-vs-banner-flush">
                  <AlertTriangle size={14} aria-hidden="true" />
                  <span className="rs-vs-banner-text">
                    Destructive operations are paused while a workflow run is active.
                  </span>
                </div>
              )}

              {error && (
                <div className="rs-vs-banner rs-vs-banner-error rs-vs-banner-flush" role="alert">
                  <AlertTriangle size={14} aria-hidden="true" />
                  <span className="rs-vs-banner-text">{error}</span>
                  <button
                    type="button"
                    className="rs-vs-icon-btn"
                    aria-label="Dismiss error"
                    onClick={() => setError(null)}
                  >
                    <X size={13} aria-hidden="true" />
                  </button>
                </div>
              )}

              {notice && (
                <div className="rs-vs-banner rs-vs-banner-ok rs-vs-banner-flush" role="status">
                  <span className="rs-vs-banner-text">{notice}</span>
                  <button
                    type="button"
                    className="rs-vs-icon-btn"
                    aria-label="Dismiss notice"
                    onClick={() => setNotice(null)}
                  >
                    <X size={13} aria-hidden="true" />
                  </button>
                </div>
              )}

              {backendIndices.length === 0 ? (
                <div className="rs-vs-modal-empty">
                  <Database size={22} aria-hidden="true" />
                  <span>No data stored in {activeBackend.display_name}.</span>
                </div>
              ) : (
                <>
                  <div className="rs-vs-modal-toolbar">
                    <select
                      aria-label="Select collection"
                      className="rs-input"
                      value={activeKey}
                      onChange={(e) => {
                        setSelectedCollectionKey(e.target.value);
                        setConfirmAction(null);
                        setDocQuery("");
                      }}
                    >
                      {backendIndices.map((idx) => {
                        const k = collectionKeyFor(idx);
                        const suffix =
                          idx.record_state === "unregistered"
                            ? " (unregistered)"
                            : idx.status === "missing"
                            ? " (missing)"
                            : "";
                        return (
                          <option key={k} value={k}>
                            {idx.collection_name}
                            {suffix}
                          </option>
                        );
                      })}
                    </select>

                    <label className="rs-vs-search">
                      <Search size={13} aria-hidden="true" />
                      <input
                        type="text"
                        placeholder="Filter by filename, source, or asset_id..."
                        value={docQuery}
                        onChange={(e) => setDocQuery(e.target.value)}
                      />
                    </label>
                  </div>

                  {activeIndex && (
                    <div className="rs-vs-status-strip">
                      <div className="rs-vs-badges">
                        {activeIsUnregistered ? (
                          <span className="rs-theme-badge rs-theme-badge-warning">Unregistered</span>
                        ) : activeIndex.status === "missing" ? (
                          <span className="rs-theme-badge rs-theme-badge-error">Missing</span>
                        ) : (
                          <span className="rs-theme-badge rs-theme-badge-success">
                            {activeIndex.status}
                          </span>
                        )}
                        {activeDocState?.drift_detected && (
                          <span className="rs-theme-badge rs-theme-badge-warning">
                            Sync drift ({activeDocState.total_chunks} live /{" "}
                            {activeDocState.recorded_chunk_count ?? 0} recorded)
                          </span>
                        )}
                        <span className="rs-vs-strip-meta">
                          {activeDocState
                            ? `${activeDocState.total_documents} doc(s) · ${activeDocState.total_chunks} chunk(s)`
                            : `${activeIndex.document_count} doc(s) · ${activeIndex.chunk_count} chunk(s)`}
                          {activeDocState && activeDocState.unidentified_chunk_count > 0
                            ? ` · ${activeDocState.unidentified_chunk_count} unidentified`
                            : ""}
                          {hiddenSelectedCount > 0 ? ` · ${hiddenSelectedCount} hidden selected` : ""}
                        </span>
                      </div>
                      <div className="rs-vs-head-actions">
                        {canReconcile && activeNeedsReconcile && (
                          <button
                            type="button"
                            className="rs-theme-btn rs-theme-btn-outline rs-theme-btn-sm"
                            disabled={isRunning || Boolean(busyKey)}
                            onClick={() => void handleReconcile(activeIndex)}
                          >
                            Reconcile
                          </button>
                        )}
                        <button
                          type="button"
                          className="rs-theme-btn rs-theme-btn-outline rs-theme-btn-sm"
                          disabled={isRunning || Boolean(busyKey) || !canDrop}
                          title={
                            canDrop
                              ? `Drop collection '${activeIndex.collection_name}'`
                              : "Backend does not support dropping collections"
                          }
                          onClick={() =>
                            setConfirmAction({
                              kind: "collection",
                              collectionKey: activeKey,
                              idx: activeIndex,
                            })
                          }
                        >
                          <Trash2 size={12} aria-hidden="true" />
                          <span>Delete collection</span>
                        </button>
                      </div>
                    </div>
                  )}

                  <div className="rs-vs-modal-body">
                    {!canListDocs ? (
                      <div className="rs-vs-empty">
                        This backend does not support listing individual documents.
                      </div>
                    ) : loadingDocsKey === activeKey ? (
                      <div className="rs-vs-empty">Loading documents...</div>
                    ) : activeDocError ? (
                      <div className="rs-vs-empty">
                        <span>{activeDocError}</span>
                        {activeIndex && (
                          <button
                            type="button"
                            className="rs-theme-btn rs-theme-btn-outline rs-theme-btn-sm"
                            onClick={() => void loadDocs(activeIndex)}
                          >
                            Retry
                          </button>
                        )}
                      </div>
                    ) : !activeDocState ? (
                      <div className="rs-vs-empty">Unable to read collection documents.</div>
                    ) : (
                      <>
                        {activeDocState.truncated && (
                          <div className="rs-vs-banner rs-vs-banner-warn rs-vs-banner-flush">
                            <AlertTriangle size={13} aria-hidden="true" />
                            <span>Collection exceeds scan cap; document list may be partial.</span>
                          </div>
                        )}
                        {filteredDocs.length === 0 ? (
                          <div className="rs-vs-empty">No documents match this filter.</div>
                        ) : (
                          <div className="rs-vs-doc-list">
                            {filteredDocs.map((doc) => {
                              const checked = Boolean(selectedMap[doc.asset_id]);
                              return (
                                <label
                                  key={doc.asset_id}
                                  className={`rs-vs-doc-row ${
                                    doc.is_unidentified ? "is-unidentified" : ""
                                  } ${checked ? "is-selected" : ""}`}
                                >
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    disabled={!canDeleteDocs || isRunning || Boolean(busyKey)}
                                    onChange={() => toggleDocSelection(activeKey, doc.asset_id)}
                                  />
                                  <div className="rs-vs-doc-copy">
                                    <div className="rs-vs-doc-title-row">
                                      <span className="rs-vs-doc-name">{doc.file_name}</span>
                                      {doc.is_unidentified ? (
                                        <span className="rs-theme-badge rs-theme-badge-warning">
                                          Unidentified legacy
                                        </span>
                                      ) : (
                                        <span className="rs-vs-asset-tag" title={doc.asset_id}>
                                          {doc.asset_id.slice(0, 10)}
                                        </span>
                                      )}
                                    </div>
                                    <span
                                      className="rs-vs-doc-source"
                                      title={doc.sources.join("\n") || doc.source}
                                    >
                                      {doc.is_unidentified
                                        ? "Legacy chunks missing asset_id metadata"
                                        : doc.source || "(no source path recorded)"}
                                    </span>
                                  </div>
                                  <span className="rs-theme-badge rs-theme-badge-neutral">
                                    {doc.chunk_count} chunk{doc.chunk_count === 1 ? "" : "s"}
                                  </span>
                                </label>
                              );
                            })}
                          </div>
                        )}
                      </>
                    )}
                  </div>

                  {confirmAction && confirmAction.kind !== "clear_all" && (
                    <div
                      className="rs-vs-confirm rs-vs-confirm-flush"
                      role="alertdialog"
                      aria-label="Confirm vector data deletion"
                      aria-describedby="rs-vs-modal-confirm-desc"
                    >
                      <div className="rs-vs-confirm-body">
                        {confirmAction.kind === "documents" && (
                          <>
                            <strong>
                              Delete {confirmAction.docs.length} document(s) (
                              {confirmAction.docs.reduce((s, d) => s + d.chunk_count, 0)} chunks)?
                            </strong>
                            <div id="rs-vs-modal-confirm-desc" className="rs-vs-confirm-meta">
                              <span>
                                Collection: <code>{confirmAction.idx.collection_name}</code> ·
                                Backend: {activeBackend.display_name}
                              </span>
                              <span>Storage: {confirmAction.idx.uri ?? "(default)"}</span>
                            </div>
                            <ul className="rs-vs-confirm-list">
                              {confirmAction.docs.map((d) => (
                                <li key={d.asset_id}>
                                  {d.file_name} ({d.chunk_count} chunks)
                                  {d.is_unidentified
                                    ? " — Unidentified legacy"
                                    : ` — ${d.asset_id}`}
                                </li>
                              ))}
                            </ul>
                          </>
                        )}
                        {confirmAction.kind === "collection" && (
                          <>
                            <strong>
                              Drop collection <code>{confirmAction.idx.collection_name}</code>?
                            </strong>
                            <div id="rs-vs-modal-confirm-desc" className="rs-vs-confirm-meta">
                              <span>
                                Backend: {activeBackend.display_name} · State:{" "}
                                {confirmAction.idx.record_state ?? "registered"}
                              </span>
                              <span>Storage: {confirmAction.idx.uri ?? "(default)"}</span>
                              <span>
                                Affected:{" "}
                                {docsByKey[confirmAction.collectionKey]?.total_documents ??
                                  confirmAction.idx.document_count}{" "}
                                doc(s),{" "}
                                {docsByKey[confirmAction.collectionKey]?.total_chunks ??
                                  confirmAction.idx.chunk_count}{" "}
                                chunk(s).
                              </span>
                            </div>
                          </>
                        )}
                        {confirmAction.kind === "clear_backend" && (
                          <>
                            <strong>Clear all data in {confirmAction.backendLabel}?</strong>
                            <div id="rs-vs-modal-confirm-desc" className="rs-vs-confirm-meta">
                              <span>
                                Drops {confirmAction.count} collection(s) (~
                                {confirmAction.totalChunks} chunks), including unregistered tables
                                at the authorized storage location. Workflows, run history, provider
                                profiles, API keys, and backups are NOT deleted.
                              </span>
                            </div>
                          </>
                        )}
                      </div>
                      <div className="rs-vs-confirm-actions">
                        <button
                          type="button"
                          className="rs-theme-btn rs-theme-btn-danger rs-theme-btn-sm"
                          disabled={isRunning || Boolean(busyKey)}
                          onClick={() => void handleConfirm()}
                        >
                          {busyKey ? "Deleting..." : "Confirm delete"}
                        </button>
                        <button
                          type="button"
                          className="rs-theme-btn rs-theme-btn-outline rs-theme-btn-sm"
                          disabled={Boolean(busyKey)}
                          onClick={() => setConfirmAction(null)}
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}

                  <div className="rs-vs-modal-foot">
                    <div className="rs-vs-doc-actions">
                      <button
                        type="button"
                        className="rs-theme-btn rs-theme-btn-outline rs-theme-btn-sm"
                        disabled={!canListDocs || !canDeleteDocs || filteredDocs.length === 0}
                        onClick={() => toggleSelectAll(activeKey, filteredDocs)}
                      >
                        {allFilteredSelected ? "Unselect all" : "Select all"}
                      </button>
                      <button
                        type="button"
                        className="rs-theme-btn rs-theme-btn-danger rs-theme-btn-sm"
                        disabled={
                          isRunning ||
                          Boolean(busyKey) ||
                          !activeIndex ||
                          !canDeleteDocs ||
                          selectedDocs.length === 0
                        }
                        onClick={() =>
                          activeIndex &&
                          setConfirmAction({
                            kind: "documents",
                            collectionKey: activeKey,
                            idx: activeIndex,
                            docs: selectedDocs,
                          })
                        }
                      >
                        Delete selected ({selectedDocs.length}
                        {selectedChunks > 0 ? ` · ${selectedChunks} chunks` : ""})
                      </button>
                    </div>

                    <button
                      type="button"
                      className="rs-theme-btn rs-theme-btn-danger rs-theme-btn-sm"
                      disabled={isRunning || Boolean(busyKey) || backendIndices.length === 0}
                      onClick={() =>
                        setConfirmAction({
                          kind: "clear_backend",
                          backendId: activeBackend.id,
                          backendLabel: activeBackend.display_name,
                          count: backendIndices.length,
                          totalChunks: activeBackendTotalChunks,
                        })
                      }
                    >
                      Clear {activeBackend.display_name.replace(/\s*\(.*\)$/, "")}
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>,
          document.body
        )}
    </div>
  );
};
