import crypto from "crypto";
import path from "path";

export const APP_PROTOCOL_HOST = "bundle";
export const ENGINE_READY_PREFIX = "RAGSHELL_ENGINE_READY ";

export interface EngineReadyPayload {
  port: number;
  host?: string;
  pid?: number;
}

export function parseEngineReadyLine(line: string): EngineReadyPayload | null {
  if (!line.startsWith(ENGINE_READY_PREFIX)) {
    return null;
  }
  const raw = line.slice(ENGINE_READY_PREFIX.length).trim();
  if (!raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.port !== "number" || !Number.isInteger(obj.port) || obj.port <= 0 || obj.port > 65535) {
      return null;
    }
    return {
      port: obj.port,
      host: typeof obj.host === "string" ? obj.host : undefined,
      pid: typeof obj.pid === "number" ? obj.pid : undefined,
    };
  } catch {
    return null;
  }
}

export function computeBootHmac(
  bootNonce: string,
  role: "client" | "server",
  challenge: string
): string {
  return crypto
    .createHmac("sha256", Buffer.from(bootNonce, "utf8"))
    .update(`${role}:${challenge}`, "utf8")
    .digest("hex");
}

export function verifyBootServerProof(
  bootNonce: string,
  challenge: string,
  presentedProof: string
): boolean {
  const expected = computeBootHmac(bootNonce, "server", challenge);
  const actual = (presentedProof || "").trim().toLowerCase();
  if (actual.length !== expected.length || !/^[a-f0-9]+$/.test(actual)) {
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(actual, "utf8"), Buffer.from(expected, "utf8"));
}

export function buildContentSecurityPolicy(enginePort: number | null): string {
  const connectSources =
    enginePort && Number.isInteger(enginePort) && enginePort > 0
      ? `'self' http://127.0.0.1:${enginePort} ws://127.0.0.1:${enginePort}`
      : `'self'`;
  return [
    "default-src 'self'",
    "script-src 'self'",
    "img-src 'self' data:",
    "style-src 'self' 'unsafe-inline'",
    `connect-src ${connectSources}`,
    "frame-ancestors 'none'",
  ].join("; ");
}

export function resolveAppProtocolAssetPath(requestUrl: string, distRoot: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(requestUrl);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== "app:" ||
    parsed.hostname.toLowerCase() !== APP_PROTOCOL_HOST ||
    parsed.username ||
    parsed.password
  ) {
    return null;
  }

  // Reject explicit dot-segments before WHATWG URL normalization hides `..` at root.
  const schemeEnd = requestUrl.indexOf("://");
  if (schemeEnd >= 0) {
    const afterHostStart = requestUrl.indexOf("/", schemeEnd + 3);
    if (afterHostStart >= 0) {
      const rawPathOnly = requestUrl.slice(afterHostStart).split(/[?#]/, 1)[0];
      for (const seg of rawPathOnly.split("/")) {
        let segDecoded = seg;
        try {
          segDecoded = decodeURIComponent(seg);
        } catch {
          return null;
        }
        if (seg === ".." || seg === "." || segDecoded === ".." || segDecoded === ".") {
          return null;
        }
      }
    }
  }

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(parsed.pathname || "/");
  } catch {
    return null;
  }
  if (decodedPath.includes("\0") || decodedPath.includes("\\")) {
    return null;
  }
  const normalizedSpaPath = decodedPath.replace(/\/+$/, "") || "/";
  const relRaw =
    normalizedSpaPath === "/" ||
    normalizedSpaPath === "/home" ||
    normalizedSpaPath === "/builder" ||
    normalizedSpaPath === "/chat" ||
    normalizedSpaPath === "/settings" ||
    normalizedSpaPath === "/compare"
      ? "index.html"
      : decodedPath.replace(/^\/+/, "");
  if (!relRaw) {
    return null;
  }
  if (relRaw.split("/").some((seg) => seg === "." || seg === "..")) {
    return null;
  }

  const rootResolved = path.resolve(distRoot);
  const candidate = path.resolve(rootResolved, relRaw);
  if (candidate !== rootResolved && !candidate.startsWith(rootResolved + path.sep)) {
    return null;
  }
  return candidate;
}

export function isAllowedNavigationUrl(targetUrl: string, allowedDevServerUrl?: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return false;
  }
  if (parsed.protocol === "app:" && parsed.hostname.toLowerCase() === APP_PROTOCOL_HOST) {
    return true;
  }
  if (allowedDevServerUrl) {
    try {
      const devOrigin = new URL(allowedDevServerUrl).origin;
      return parsed.origin === devOrigin;
    } catch {
      return false;
    }
  }
  return false;
}

export interface UnsavedStateSnapshot {
  page: "home" | "builder" | "chat" | "compare" | "settings";
  queryDirty: boolean;
  ingestionDirty: boolean;
  activeMode: "query" | "ingestion";
  workflowName: string;
}

export interface UnsavedDialogSpec {
  buttons: string[];
  defaultId: number;
  cancelId: number;
  title: string;
  message: string;
  detail: string;
  showReturnToBuilder: boolean;
  targetMode: "query" | "ingestion";
}

const PAGE_LABELS: Record<UnsavedStateSnapshot["page"], string> = {
  home: "Home",
  builder: "Builder",
  chat: "Chat",
  compare: "Workflow Comparison",
  settings: "Settings",
};

export function sanitizeUnsavedStateSnapshot(raw: unknown): UnsavedStateSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const pageRaw = String(obj.page || "builder");
  const page: UnsavedStateSnapshot["page"] =
    pageRaw === "home" ||
    pageRaw === "builder" ||
    pageRaw === "chat" ||
    pageRaw === "compare" ||
    pageRaw === "settings"
      ? pageRaw
      : "builder";
  const activeMode: "query" | "ingestion" =
    obj.activeMode === "ingestion" ? "ingestion" : "query";
  return {
    page,
    queryDirty: Boolean(obj.queryDirty),
    ingestionDirty: Boolean(obj.ingestionDirty),
    activeMode,
    workflowName: String(obj.workflowName || "").trim().slice(0, 120),
  };
}

export function buildUnsavedDialogSpec(state: UnsavedStateSnapshot | null): UnsavedDialogSpec {
  const queryDirty = state ? state.queryDirty : true;
  const ingestionDirty = state ? state.ingestionDirty : false;
  const activeMode = state?.activeMode ?? "query";
  const page = state?.page ?? "builder";
  const showReturnToBuilder = page !== "builder";

  const targetMode: "query" | "ingestion" =
    queryDirty && ingestionDirty
      ? activeMode
      : ingestionDirty
      ? "ingestion"
      : "query";

  const dirtyLabel =
    queryDirty && ingestionDirty
      ? "Query and Ingestion canvases"
      : ingestionDirty
      ? "Ingestion canvas"
      : queryDirty
      ? "Query canvas"
      : "Builder canvas";

  const nameSuffix = state?.workflowName ? ` (${state.workflowName})` : "";
  const message = `You have unsaved changes in the ${dirtyLabel}${nameSuffix}.`;
  const detail = showReturnToBuilder
    ? `You are currently on ${PAGE_LABELS[page]}. Closing or reloading now will discard those unsaved Builder edits.`
    : "Closing or reloading now will discard unsaved canvas edits. Do you want to continue?";

  return showReturnToBuilder
    ? {
        buttons: ["Close Without Saving", "Return to Builder", "Stay Here"],
        defaultId: 2,
        cancelId: 2,
        title: "Unsaved Workflow Changes",
        message,
        detail,
        showReturnToBuilder: true,
        targetMode,
      }
    : {
        buttons: ["Close Without Saving", "Stay & Keep Editing"],
        defaultId: 1,
        cancelId: 1,
        title: "Unsaved Workflow Changes",
        message,
        detail,
        showReturnToBuilder: false,
        targetMode,
      };
}

export function resolveUnloadDialogAction(
  dialogButtonIndex: number,
  showReturnToBuilder: boolean
): "close" | "return_to_builder" | "stay" {
  if (dialogButtonIndex === 0) return "close";
  if (showReturnToBuilder && dialogButtonIndex === 1) return "return_to_builder";
  return "stay";
}

export function shouldAllowUnloadOnPrevent(dialogButtonIndex: number): boolean {
  return dialogButtonIndex === 0;
}
