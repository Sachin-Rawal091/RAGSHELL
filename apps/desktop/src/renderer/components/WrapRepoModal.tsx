import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  FileCode2,
  FolderOpen,
  Layers,
  Plus,
  RefreshCw,
  ShieldCheck,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import {
  approveWorker,
  deleteWorker,
  fetchWorkerLogs,
  fetchWorkers,
  registerWorker,
  scaffoldWorker,
  selectLocalPath,
} from "../api";
import type {
  ProviderProfileRecord,
  SdkConsentDetails,
  WrappedWorkerRecord,
} from "../types";
import { parseStringArrayInput } from "../utils/ingestionSource";
import { useAccessibleModal } from "../utils/useAccessibleModal";

interface WrapRepoModalProps {
  isOpen: boolean;
  onClose: () => void;
  providerProfiles: ProviderProfileRecord[];
  onWorkersChanged: () => void;
}

export const WrapRepoModal: React.FC<WrapRepoModalProps> = ({
  isOpen,
  onClose,
  providerProfiles,
  onWorkersChanged,
}) => {
  const dialogRef = useAccessibleModal(isOpen, onClose);

  const [repoPath, setRepoPath] = useState("");
  const [entrypoint, setEntrypoint] = useState("ragshell_node.py");
  const [pythonPath, setPythonPath] = useState("");
  const [workerName, setWorkerName] = useState("");
  const [secretRefsRaw, setSecretRefsRaw] = useState("");
  const [envPassthroughRaw, setEnvPassthroughRaw] = useState("");
  const [allowProxyEnv, setAllowProxyEnv] = useState(false);
  const [installSdkConsent, setInstallSdkConsent] = useState(false);
  const [cacheable, setCacheable] = useState(false);

  const [workers, setWorkers] = useState<WrappedWorkerRecord[]>([]);
  const [loadingList, setLoadingList] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [pendingConsent, setPendingConsent] = useState<SdkConsentDetails | null>(null);

  const [logsWorkerId, setLogsWorkerId] = useState<string | null>(null);
  const logsWorkerIdRef = useRef<string | null>(null);
  logsWorkerIdRef.current = logsWorkerId;
  const [workerLogs, setWorkerLogs] = useState<string[]>([]);

  const loadWorkersList = useCallback(async () => {
    setLoadingList(true);
    try {
      const list = await fetchWorkers();
      setWorkers(list);
      const openLogId = logsWorkerIdRef.current;
      if (openLogId && list.some((w) => w.worker_id === openLogId)) {
        const logRes = await fetchWorkerLogs(openLogId);
        setWorkerLogs(logRes.logs);
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to load workers");
    } finally {
      setLoadingList(false);
    }
  }, []);

  useEffect(() => {
    if (isOpen) {
      void loadWorkersList();
    } else {
      setPendingConsent(null);
      setInstallSdkConsent(false);
      setErrorMessage(null);
      setStatusMessage(null);
    }
  }, [isOpen, loadWorkersList]);

  if (!isOpen) return null;

  const parsedSecretRefs = parseStringArrayInput(secretRefsRaw);
  const parsedEnvPassthrough = parseStringArrayInput(envPassthroughRaw);

  const handleBrowseRepo = async () => {
    try {
      const picked = await selectLocalPath({
        mode: "directory",
        defaultPath: repoPath.trim() || undefined,
        title: "Select Python RAG Repository Directory",
      });
      if (picked) {
        setRepoPath(picked);
        setPendingConsent(null);
        setErrorMessage(null);
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to open folder picker");
    }
  };

  const handleBrowsePython = async () => {
    try {
      const picked = await selectLocalPath({
        mode: "file",
        defaultPath: pythonPath.trim() || repoPath.trim() || undefined,
        title: "Select Virtualenv Python Interpreter",
      });
      if (picked) {
        setPythonPath(picked);
        setPendingConsent(null);
        setErrorMessage(null);
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to open interpreter picker");
    }
  };

  const handleScaffold = async () => {
    if (!repoPath.trim()) {
      setErrorMessage("Select a repository directory first before scaffolding.");
      return;
    }
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const res = await scaffoldWorker({
        repo_path: repoPath.trim(),
        filename: entrypoint.trim() || "ragshell_node.py",
      });
      setEntrypoint(res.filename);
      setStatusMessage(
        res.created === false
          ? `Using existing starter entrypoint: ${res.file_path}`
          : `Created starter node entrypoint: ${res.file_path}`,
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Scaffold failed");
    }
  };

  const submitRegistration = async (forceConsent: boolean) => {
    if (!repoPath.trim()) {
      setErrorMessage("Repository directory is required.");
      return;
    }
    setSubmitting(true);
    setErrorMessage(null);
    setStatusMessage(null);
    setPendingConsent(null);
    try {
      const res = await registerWorker({
        repo_path: repoPath.trim(),
        name: workerName.trim() || undefined,
        entrypoint: entrypoint.trim() || "ragshell_node.py",
        python_path: pythonPath.trim() || undefined,
        secret_refs: parsedSecretRefs,
        env_passthrough: parsedEnvPassthrough,
        allow_proxy_env: allowProxyEnv,
        install_sdk: forceConsent || installSdkConsent,
        cacheable,
      });
      if (!res.ok) {
        setPendingConsent(res.consent);
        return;
      }
      if (!res.worker.approved) {
        // Two-step confirmation: Worker registered statically without executing code.
        const approvedWorker = await approveWorker(
          res.worker.worker_id,
          forceConsent || installSdkConsent,
        );
        setStatusMessage(
          `Approved & started isolated node "${approvedWorker.worker_id}" on loopback port ${approvedWorker.port ?? "lazy"}.`,
        );
      } else {
        setStatusMessage(
          `Registered isolated node "${res.worker.worker_id}" on loopback port ${res.worker.port ?? "lazy"}.`,
        );
      }
      await loadWorkersList();
      onWorkersChanged();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Worker registration failed");
    } finally {
      setSubmitting(false);
    }
  };

  const handleToggleLogs = async (workerId: string) => {
    if (logsWorkerId === workerId) {
      setLogsWorkerId(null);
      return;
    }
    try {
      const data = await fetchWorkerLogs(workerId);
      setLogsWorkerId(workerId);
      setWorkerLogs(data.logs);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to load logs");
    }
  };

  const handleApprove = async (workerId: string) => {
    try {
      const approved = await approveWorker(workerId, false);
      await loadWorkersList();
      onWorkersChanged();
      setStatusMessage(
        `Approved & started "${approved.worker_id}" on loopback port ${approved.port ?? "lazy"}.`,
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Approve failed");
    }
  };

  const handleDelete = async (workerId: string) => {
    try {
      await deleteWorker(workerId);
      if (logsWorkerId === workerId) setLogsWorkerId(null);
      await loadWorkersList();
      onWorkersChanged();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Delete failed");
    }
  };

  return (
    <div
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 1000,
        backgroundColor: "rgba(2, 6, 23, 0.72)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "20px",
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="wrap-repo-title"
        style={{
          width: "min(760px, 95vw)",
          maxHeight: "88vh",
          backgroundColor: "var(--bg-primary)",
          border: "1px solid var(--border-subtle)",
          borderRadius: "12px",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          color: "var(--text-primary)",
          boxShadow: "0 20px 50px rgba(0, 0, 0, 0.55)",
        }}
      >
        {/* Header */}
        <div
          style={{
            padding: "14px 18px",
            borderBottom: "1px solid var(--border-subtle)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            backgroundColor: "var(--bg-secondary)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            <Layers size={18} color="var(--accent-primary)" aria-hidden="true" />
            <h2 id="wrap-repo-title" style={{ margin: 0, fontSize: "15px", fontWeight: 700 }}>
              Wrap External Python RAG Repository
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close wrap repo dialog"
            style={{
              background: "none",
              border: "none",
              color: "var(--text-secondary)",
              cursor: "pointer",
              padding: "4px",
            }}
          >
            <X size={18} />
          </button>
        </div>

        {/* Body */}
        <div style={{ padding: "16px 18px", overflowY: "auto", display: "flex", flexDirection: "column", gap: "14px" }}>
          <div style={{ fontSize: "12px", color: "var(--text-secondary)", lineHeight: 1.5 }}>
            Register any local Python RAG repository cleanly in its own virtualenv as a reusable Ragshell node under{" "}
            <strong style={{ color: "var(--text-primary)" }}>Wrappers</strong>. Persisted wrappers lazy-start on first run and never store secrets in SQLite.
          </div>

          {/* Form Grid */}
          <div style={{ display: "flex", flexDirection: "column", gap: "10px", padding: "12px", backgroundColor: "var(--bg-secondary)", borderRadius: "8px", border: "1px solid var(--surface-hover)" }}>
            <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
              <label htmlFor="wrap-repo-dir" style={{ fontSize: "11px", fontWeight: 600, color: "var(--text-secondary)" }}>
                Repository Directory
              </label>
              <div style={{ display: "flex", gap: "6px" }}>
                <input
                  id="wrap-repo-dir"
                  type="text"
                  value={repoPath}
                  onChange={(e) => {
                    setRepoPath(e.target.value);
                    setPendingConsent(null);
                  }}
                  placeholder="D:\path\to\my-rag-repo"
                  style={{
                    flex: 1,
                    backgroundColor: "var(--bg-primary)",
                    border: "1px solid var(--border-subtle)",
                    borderRadius: "6px",
                    padding: "7px 10px",
                    color: "var(--text-primary)",
                    fontSize: "12px",
                  }}
                />
                <button
                  type="button"
                  onClick={handleBrowseRepo}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "5px",
                    padding: "7px 10px",
                    backgroundColor: "var(--surface-elevated)",
                    border: "1px solid var(--border-subtle)",
                    borderRadius: "6px",
                    color: "var(--accent-primary)",
                    fontSize: "12px",
                    cursor: "pointer",
                  }}
                >
                  <FolderOpen size={14} aria-hidden="true" />
                  Browse
                </button>
              </div>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
              <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                <label htmlFor="wrap-entrypoint" style={{ fontSize: "11px", fontWeight: 600, color: "var(--text-secondary)" }}>
                  Worker Entrypoint (.py)
                </label>
                <div style={{ display: "flex", gap: "6px" }}>
                  <input
                    id="wrap-entrypoint"
                    type="text"
                    value={entrypoint}
                    onChange={(e) => {
                      setEntrypoint(e.target.value);
                      setPendingConsent(null);
                    }}
                    placeholder="ragshell_node.py"
                    style={{
                      flex: 1,
                      backgroundColor: "var(--bg-primary)",
                      border: "1px solid var(--border-subtle)",
                      borderRadius: "6px",
                      padding: "6px 9px",
                      color: "var(--text-primary)",
                      fontSize: "12px",
                    }}
                  />
                  <button
                    type="button"
                    onClick={handleScaffold}
                    title="Create a starter @node adapter file inside the repo"
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "4px",
                      padding: "6px 9px",
                      backgroundColor: "var(--surface-elevated)",
                      border: "1px solid var(--border-subtle)",
                      borderRadius: "6px",
                      color: "var(--text-secondary)",
                      fontSize: "11px",
                      cursor: "pointer",
                    }}
                  >
                    <FileCode2 size={13} aria-hidden="true" />
                    Scaffold
                  </button>
                </div>
              </div>

              <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                <label htmlFor="wrap-worker-name" style={{ fontSize: "11px", fontWeight: 600, color: "var(--text-secondary)" }}>
                  Display Name (optional)
                </label>
                <input
                  id="wrap-worker-name"
                  type="text"
                  value={workerName}
                  onChange={(e) => setWorkerName(e.target.value)}
                  placeholder="My Hybrid RAG Repo"
                  style={{
                    backgroundColor: "var(--bg-primary)",
                    border: "1px solid var(--border-subtle)",
                    borderRadius: "6px",
                    padding: "6px 9px",
                    color: "var(--text-primary)",
                    fontSize: "12px",
                  }}
                />
              </div>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
              <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                <label htmlFor="wrap-python-exe" style={{ fontSize: "11px", fontWeight: 600, color: "var(--text-secondary)" }}>
                  Virtualenv Python (auto-detects .venv if blank)
                </label>
                <div style={{ display: "flex", gap: "6px" }}>
                  <input
                    id="wrap-python-exe"
                    type="text"
                    value={pythonPath}
                    onChange={(e) => {
                      setPythonPath(e.target.value);
                      setPendingConsent(null);
                    }}
                    placeholder="Auto-detect .venv / venv"
                    style={{
                      flex: 1,
                      backgroundColor: "var(--bg-primary)",
                      border: "1px solid var(--border-subtle)",
                      borderRadius: "6px",
                      padding: "6px 9px",
                      color: "var(--text-primary)",
                      fontSize: "12px",
                    }}
                  />
                  <button
                    type="button"
                    onClick={handleBrowsePython}
                    style={{
                      padding: "6px 9px",
                      backgroundColor: "var(--surface-elevated)",
                      border: "1px solid var(--border-subtle)",
                      borderRadius: "6px",
                      color: "var(--text-secondary)",
                      fontSize: "11px",
                      cursor: "pointer",
                    }}
                  >
                    Pick
                  </button>
                </div>
              </div>

              <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                <label htmlFor="wrap-secret-refs" style={{ fontSize: "11px", fontWeight: 600, color: "var(--text-secondary)" }}>
                  Keychain Secret Refs (comma-separated)
                </label>
                <input
                  id="wrap-secret-refs"
                  type="text"
                  value={secretRefsRaw}
                  onChange={(e) => {
                    setSecretRefsRaw(e.target.value);
                    setPendingConsent(null);
                  }}
                  placeholder={
                    providerProfiles
                      .filter((p) => p.secret_ref)
                      .slice(0, 2)
                      .map((p) => p.secret_ref)
                      .join(", ") || "provider:openai_cloud"
                  }
                  style={{
                    backgroundColor: "var(--bg-primary)",
                    border: "1px solid var(--border-subtle)",
                    borderRadius: "6px",
                    padding: "6px 9px",
                    color: "var(--text-primary)",
                    fontSize: "12px",
                  }}
                />
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                <label htmlFor="wrap-env-passthrough" style={{ fontSize: "11px", fontWeight: 600, color: "var(--text-secondary)" }}>
                  Optional Env Passthrough (comma-separated, e.g. CUDA_*, HF_HOME, XDG_*)
                </label>
                <input
                  id="wrap-env-passthrough"
                  type="text"
                  value={envPassthroughRaw}
                  onChange={(e) => setEnvPassthroughRaw(e.target.value)}
                  placeholder="CUDA_VISIBLE_DEVICES, HF_HOME"
                  style={{
                    backgroundColor: "var(--bg-primary)",
                    border: "1px solid var(--border-subtle)",
                    borderRadius: "6px",
                    padding: "6px 9px",
                    color: "var(--text-primary)",
                    fontSize: "12px",
                  }}
                />
              </div>
            </div>

            <div
              role="note"
              style={{
                padding: "7px 10px",
                backgroundColor: "rgba(30, 41, 59, 0.85)",
                border: "1px solid var(--border-subtle)",
                borderRadius: "6px",
                fontSize: "11px",
                color: "var(--text-secondary)",
                lineHeight: 1.4,
              }}
            >
              Environment allowlisting strips host API keys, parent VIRTUAL_ENV, and .env secrets from worker RAM; it is not an OS filesystem sandbox (worker scripts run under your desktop user permissions).
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: "16px", flexWrap: "wrap", paddingTop: "2px" }}>
              <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "11px", color: "var(--text-secondary)", cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={allowProxyEnv}
                  onChange={(e) => setAllowProxyEnv(e.target.checked)}
                />
                Allow HTTP_PROXY / HTTPS_PROXY env
              </label>
              <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "11px", color: "var(--text-secondary)", cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={installSdkConsent}
                  onChange={(e) => setInstallSdkConsent(e.target.checked)}
                />
                Allow installing bundled ragshell-sdk if missing in .venv
              </label>
              <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "11px", color: "var(--text-secondary)", cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={cacheable}
                  onChange={(e) => setCacheable(e.target.checked)}
                />
                Cacheable outputs (off by default)
              </label>

              <button
                type="button"
                disabled={submitting || !repoPath.trim()}
                onClick={() => void submitRegistration(false)}
                style={{
                  marginLeft: "auto",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                  padding: "7px 14px",
                  backgroundColor: submitting || !repoPath.trim() ? "var(--surface-panel)" : "var(--accent-primary)",
                  color: submitting || !repoPath.trim() ? "var(--text-muted)" : "var(--on-accent)",
                  border: "none",
                  borderRadius: "6px",
                  fontSize: "12px",
                  fontWeight: 600,
                  cursor: submitting || !repoPath.trim() ? "not-allowed" : "pointer",
                }}
              >
                <Plus size={14} aria-hidden="true" />
                {submitting ? "Reviewing & Approving..." : "Register & Approve Node"}
              </button>
            </div>
          </div>

          {/* Explicit SDK Installation Consent Prompt (409 guard) */}
          {pendingConsent && (
            <div
              role="alert"
              style={{
                padding: "10px 12px",
                backgroundColor: "rgba(180, 83, 9, 0.25)",
                border: "1px solid rgba(245, 158, 11, 0.5)",
                borderRadius: "8px",
                fontSize: "12px",
                color: "var(--status-warning)",
                display: "flex",
                flexDirection: "column",
                gap: "8px",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: "6px", fontWeight: 600 }}>
                <AlertTriangle size={14} aria-hidden="true" />
                ragshell-sdk is not installed in {pendingConsent.python_executable}
              </div>
              <div style={{ fontFamily: "monospace", fontSize: "11px", color: "var(--status-warning)", wordBreak: "break-all" }}>
                {pendingConsent.install_command.join(" ")}
              </div>
              <div>
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => void submitRegistration(true)}
                  style={{
                    padding: "6px 12px",
                    backgroundColor: "var(--status-warning)",
                    color: "var(--bg-preset-obsidian)",
                    border: "none",
                    borderRadius: "6px",
                    fontSize: "11px",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  Confirm & Install Bundled SDK
                </button>
              </div>
            </div>
          )}

          {errorMessage && (
            <div
              role="alert"
              style={{
                padding: "9px 12px",
                backgroundColor: "rgba(153, 27, 27, 0.3)",
                border: "1px solid rgba(239, 68, 68, 0.5)",
                borderRadius: "8px",
                fontSize: "12px",
                color: "var(--status-error)",
              }}
            >
              {errorMessage}
            </div>
          )}

          {statusMessage && (
            <div
              role="status"
              style={{
                padding: "9px 12px",
                backgroundColor: "rgba(22, 101, 52, 0.3)",
                border: "1px solid rgba(34, 197, 94, 0.5)",
                borderRadius: "8px",
                fontSize: "12px",
                color: "var(--status-success)",
              }}
            >
              {statusMessage}
            </div>
          )}

          {/* Existing Registered Wrappers */}
          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
              <span style={{ fontSize: "12px", fontWeight: 700, color: "var(--text-secondary)", textTransform: "uppercase" }}>
                Registered Repo Workers ({workers.length})
              </span>
              <button
                type="button"
                onClick={() => void loadWorkersList()}
                disabled={loadingList}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "4px",
                  background: "none",
                  border: "none",
                  color: "var(--accent-primary)",
                  fontSize: "11px",
                  cursor: "pointer",
                }}
              >
                <RefreshCw size={12} />
                Refresh
              </button>
            </div>

            {workers.length === 0 ? (
              <div style={{ fontSize: "12px", color: "var(--text-muted)", fontStyle: "italic" }}>
                No wrapped repositories registered yet.
              </div>
            ) : (
              workers.map((w) => (
                <div
                  key={w.worker_id}
                  style={{
                    padding: "10px",
                    backgroundColor: "var(--bg-secondary)",
                    border: "1px solid var(--surface-hover)",
                    borderRadius: "8px",
                    display: "flex",
                    flexDirection: "column",
                    gap: "6px",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                      <span style={{ fontSize: "13px", fontWeight: 700, color: "var(--text-primary)" }}>
                        {w.worker_id}
                      </span>
                      <span
                        style={{
                          fontSize: "10px",
                          padding: "1px 6px",
                          borderRadius: "4px",
                          backgroundColor: w.alive ? "color-mix(in srgb, var(--status-success) 18%, var(--bg-primary))" : "var(--surface-elevated)",
                          color: w.alive ? "var(--status-success)" : "var(--text-secondary)",
                        }}
                      >
                        {w.alive ? `Running :${w.port}` : "Sleeping (lazy start)"}
                      </span>
                      {w.approved ? (
                        <span style={{ display: "inline-flex", alignItems: "center", gap: "3px", fontSize: "10px", color: "var(--status-success)" }}>
                          <CheckCircle2 size={11} />
                          Approved
                        </span>
                      ) : (
                        <button
                          type="button"
                          onClick={() => void handleApprove(w.worker_id)}
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: "3px",
                            fontSize: "10px",
                            padding: "2px 6px",
                            backgroundColor: "color-mix(in srgb, var(--status-warning) 18%, var(--bg-primary))",
                            border: "1px solid var(--status-warning)",
                            borderRadius: "4px",
                            color: "var(--status-warning)",
                            cursor: "pointer",
                          }}
                        >
                          <ShieldCheck size={11} />
                          Approve Command
                        </button>
                      )}
                    </div>

                    <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                      <button
                        type="button"
                        onClick={() => void handleToggleLogs(w.worker_id)}
                        aria-expanded={logsWorkerId === w.worker_id}
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "4px",
                          padding: "4px 8px",
                          backgroundColor: "var(--surface-elevated)",
                          border: "1px solid var(--border-subtle)",
                          borderRadius: "5px",
                          color: "var(--text-secondary)",
                          fontSize: "11px",
                          cursor: "pointer",
                        }}
                      >
                        <Terminal size={11} />
                        Logs
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDelete(w.worker_id)}
                        aria-label={`Remove worker ${w.worker_id}`}
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          padding: "4px 7px",
                          backgroundColor: "var(--surface-elevated)",
                          border: "1px solid var(--border-subtle)",
                          borderRadius: "5px",
                          color: "var(--status-error)",
                          cursor: "pointer",
                        }}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>

                  {w.repo_path && (
                    <div style={{ fontSize: "10px", color: "var(--text-secondary)", fontFamily: "monospace", wordBreak: "break-all" }}>
                      repo: {w.repo_path}
                    </div>
                  )}

                  {w.command && w.command.length > 0 && (
                    <div
                      style={{
                        fontSize: "10px",
                        color: w.approved ? "var(--text-secondary)" : "var(--status-warning)",
                        fontFamily: "monospace",
                        wordBreak: "break-all",
                        padding: w.approved ? "0" : "4px 6px",
                        backgroundColor: w.approved ? "transparent" : "rgba(180, 83, 9, 0.2)",
                        borderRadius: "4px",
                      }}
                    >
                      cmd: {w.command.join(" ")}
                      {w.cwd ? ` (cwd: ${w.cwd})` : ""}
                      {w.secret_refs && w.secret_refs.length > 0
                        ? ` · secrets: ${w.secret_refs.join(", ")}`
                        : ""}
                    </div>
                  )}

                  {logsWorkerId === w.worker_id && (
                    <pre
                      style={{
                        margin: "4px 0 0 0",
                        padding: "8px",
                        backgroundColor: "var(--bg-tertiary)",
                        border: "1px solid var(--surface-elevated)",
                        borderRadius: "5px",
                        fontSize: "10px",
                        color: "var(--text-secondary)",
                        maxHeight: "140px",
                        overflowY: "auto",
                        whiteSpace: "pre-wrap",
                      }}
                    >
                      {workerLogs.length > 0 ? workerLogs.join("\n") : "(No logs captured yet)"}
                    </pre>
                  )}
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
