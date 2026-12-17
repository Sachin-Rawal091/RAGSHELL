import fs from "fs";
import os from "os";
import path from "path";
import type { BrowserWindow, OpenDialogOptions, WebContents } from "electron";

export type SelectPathMode = "directory" | "file";

export interface DialogFilter {
  name: string;
  extensions: string[];
}

export interface SelectPathOptions {
  mode: SelectPathMode;
  defaultPath?: string;
  title?: string;
  filters?: DialogFilter[];
}

export type ValidationResult =
  | { ok: true; value: SelectPathOptions }
  | { ok: false; error: string };

const EXTENSION_TOKEN_RE = /^(\*|[a-zA-Z0-9][a-zA-Z0-9_-]{0,31})$/;

function isExistingDirectory(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function isProjectRoot(dirPath: string): boolean {
  return (
    fs.existsSync(path.join(dirPath, "pyproject.toml")) &&
    isExistingDirectory(path.join(dirPath, "engine"))
  );
}

/**
 * Authoritatively locate the Ragshell repository root by walking parent directories
 * from candidate starting paths until repo markers are found.
 */
export function resolveProjectRoot(candidates: string[], fallback?: string): string {
  for (const start of candidates) {
    if (!start) continue;
    let current = path.resolve(start);
    while (true) {
      if (isProjectRoot(current)) {
        return current;
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  const fallbackPath = fallback ? path.resolve(fallback) : process.cwd();
  return isExistingDirectory(fallbackPath) ? fallbackPath : os.homedir();
}

/**
 * Resolve a default path (relative or absolute) to the nearest existing directory
 * so OS file/folder pickers open in a valid location even when ./data is missing.
 */
export function resolveDefaultDirectory(rawPath: string | undefined, projectRoot: string): string {
  const safeRoot = isExistingDirectory(projectRoot) ? path.resolve(projectRoot) : os.homedir();
  const trimmed = rawPath?.trim();
  if (!trimmed) {
    return safeRoot;
  }

  let candidate = path.isAbsolute(trimmed)
    ? path.normalize(trimmed)
    : path.resolve(safeRoot, trimmed);

  try {
    const stat = fs.statSync(candidate);
    if (stat.isDirectory()) return candidate;
    if (stat.isFile()) return path.dirname(candidate);
  } catch {
    // Path does not exist yet; walk up to the nearest existing ancestor.
  }

  while (true) {
    const parent = path.dirname(candidate);
    if (isExistingDirectory(parent)) {
      return parent;
    }
    if (parent === candidate) break;
    candidate = parent;
  }

  return safeRoot;
}

/**
 * Validate untrusted renderer IPC arguments before invoking Electron's native dialog.
 */
export function validateSelectPathRequest(payload: unknown): ValidationResult {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, error: "Invalid select-path payload: expected object." };
  }

  const record = payload as Record<string, unknown>;
  const { mode, defaultPath, title, filters } = record;

  if (mode !== "directory" && mode !== "file") {
    return { ok: false, error: "Invalid select-path mode: expected 'directory' or 'file'." };
  }

  if (defaultPath !== undefined) {
    if (typeof defaultPath !== "string" || defaultPath.includes("\0") || defaultPath.length > 4096) {
      return { ok: false, error: "Invalid defaultPath in select-path request." };
    }
  }

  if (title !== undefined) {
    if (typeof title !== "string" || title.includes("\0") || title.length > 256) {
      return { ok: false, error: "Invalid title in select-path request." };
    }
  }

  let normalizedFilters: DialogFilter[] | undefined;
  if (filters !== undefined) {
    if (!Array.isArray(filters) || filters.length > 32) {
      return { ok: false, error: "Invalid filters in select-path request." };
    }
    normalizedFilters = [];
    for (const item of filters) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return { ok: false, error: "Each filter must be an object with name and extensions." };
      }
      const f = item as Record<string, unknown>;
      if (typeof f.name !== "string" || f.name.includes("\0") || !f.name.trim() || f.name.length > 100) {
        return { ok: false, error: "Filter name must be a non-empty string." };
      }
      if (!Array.isArray(f.extensions) || f.extensions.length === 0 || f.extensions.length > 64) {
        return { ok: false, error: "Filter extensions must be a non-empty array." };
      }
      const cleanExts: string[] = [];
      for (const ext of f.extensions) {
        if (typeof ext !== "string" || ext.includes("\0")) {
          return { ok: false, error: "Filter extension must be a string." };
        }
        const normalized = ext.trim().replace(/^\.+/, "");
        if (!EXTENSION_TOKEN_RE.test(normalized)) {
          return { ok: false, error: `Invalid file extension filter: '${ext}'.` };
        }
        cleanExts.push(normalized);
      }
      normalizedFilters.push({ name: f.name.trim(), extensions: cleanExts });
    }
  }

  return {
    ok: true,
    value: {
      mode,
      defaultPath,
      title: title?.trim() || undefined,
      filters: normalizedFilters,
    },
  };
}

/**
 * Authorize that an IPC request originated from the active Ragshell application window.
 */
export function isAuthorizedIpcSender(
  sender: WebContents | null | undefined,
  mainWindow: BrowserWindow | null,
  allowedDevServerUrl?: string
): boolean {
  if (!sender || !mainWindow || mainWindow.isDestroyed()) {
    return false;
  }
  if (sender !== mainWindow.webContents) {
    return false;
  }
  const url = sender.getURL();
  if (!url) return false;
  if (url.startsWith("app://bundle/")) return true;
  if (allowedDevServerUrl) {
    try {
      return new URL(url).origin === new URL(allowedDevServerUrl).origin;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Build platform-aware Electron dialog options from a validated select-path payload.
 */
export function buildOpenDialogOptions(
  validated: SelectPathOptions,
  projectRoot: string,
  platform: NodeJS.Platform = process.platform
): OpenDialogOptions {
  const defaultPath = resolveDefaultDirectory(validated.defaultPath, projectRoot);
  const properties: OpenDialogOptions["properties"] =
    validated.mode === "directory"
      ? platform === "darwin"
        ? ["openDirectory", "createDirectory"]
        : ["openDirectory"]
      : ["openFile"];

  const options: OpenDialogOptions = {
    title:
      validated.title ||
      (validated.mode === "directory" ? "Select Ingestion Folder" : "Select Ingestion File"),
    defaultPath,
    properties,
  };

  if (validated.mode === "file" && validated.filters && validated.filters.length > 0) {
    options.filters = validated.filters;
  }

  return options;
}
