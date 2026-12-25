import { contextBridge, ipcRenderer } from "electron";
import type { SelectPathOptions } from "./pathDialog";

export type { DialogFilter, SelectPathMode, SelectPathOptions } from "./pathDialog";

export interface RagshellApi {
  getEngineConfig: () => Promise<{ apiUrl: string; token: string }>;
  selectPath: (options: SelectPathOptions) => Promise<string | null>;
  authorizeTypedPath: (payload: {
    targetPath: string;
    mode: "directory" | "file";
  }) => Promise<{ approved: boolean; pathCanon?: string }>;
  isKeychainAvailable: () => Promise<{
    available: boolean;
    backend?: string | null;
    isWeakFallback?: boolean;
    corruptedError?: string | null;
  }>;
  saveSecret: (secretRef: string, value: string) => Promise<{ ok: boolean }>;
  deleteSecret: (secretRef: string) => Promise<{ ok: boolean }>;
  confirmWorkflowTrust: (payload: {
    workflowId?: string | null;
    trustHash: string;
  }) => Promise<{ approved: boolean }>;
  approveWorker: (payload: { workerId: string; installSdk?: boolean }) => Promise<unknown>;
  scaffoldWorker: (payload: {
    repo_path: string;
    filename?: string;
    node_id?: string;
  }) => Promise<{ file_path: string; filename: string; created?: boolean }>;
  reloadEnv: () => Promise<{ env_file: string | null; profiles: unknown[] }>;
  importEnvFile: () => Promise<{
    canceled?: boolean;
    env_file: string | null;
    profiles: unknown[];
  }>;
  confirmProviderOrigin: (payload: {
    profileId: string;
    payload: Record<string, unknown>;
  }) => Promise<{ approved: boolean; profile?: unknown }>;
  confirmJudgeTransfer: (payload: {
    provider_profile: string;
    model: string;
    api_base?: string | null;
    ttl_seconds?: number;
    workflow_a_ref?: string | null;
    workflow_b_ref?: string | null;
  }) => Promise<{
    approved: boolean;
    grant_id?: string;
    provider?: string;
    model?: string;
    resolved_origin?: string | null;
    requires_external_consent?: boolean;
  }>;
}

const api: RagshellApi = {
  getEngineConfig: () => ipcRenderer.invoke("get-engine-config"),
  selectPath: (options: SelectPathOptions) => ipcRenderer.invoke("select-path", options),
  authorizeTypedPath: (payload) => ipcRenderer.invoke("authorize-typed-path", payload),
  isKeychainAvailable: () => ipcRenderer.invoke("is-keychain-available"),
  saveSecret: (secretRef: string, value: string) =>
    ipcRenderer.invoke("save-secret", { secretRef, value }),
  deleteSecret: (secretRef: string) =>
    ipcRenderer.invoke("delete-secret", { secretRef }),
  confirmWorkflowTrust: (payload) => ipcRenderer.invoke("confirm-workflow-trust", payload),
  approveWorker: (payload) => ipcRenderer.invoke("approve-worker", payload),
  scaffoldWorker: (payload) => ipcRenderer.invoke("scaffold-worker", payload),
  reloadEnv: () => ipcRenderer.invoke("reload-env"),
  importEnvFile: () => ipcRenderer.invoke("import-env-file"),
  confirmProviderOrigin: (payload) => ipcRenderer.invoke("confirm-provider-origin", payload),
  confirmJudgeTransfer: (payload) => ipcRenderer.invoke("confirm-judge-transfer", payload),
};

contextBridge.exposeInMainWorld("ragshellApi", api);
