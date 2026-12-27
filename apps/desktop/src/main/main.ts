import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  protocol,
  safeStorage,
  session,
} from "electron";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import { spawn, spawnSync, ChildProcess } from "child_process";
import http from "http";
import {
  buildOpenDialogOptions,
  isAuthorizedIpcSender,
  resolveProjectRoot,
  validateSelectPathRequest,
} from "./pathDialog";
import {
  buildContentSecurityPolicy,
  buildUnsavedDialogSpec,
  computeBootHmac,
  isAllowedNavigationUrl,
  parseEngineReadyLine,
  resolveAppProtocolAssetPath,
  resolveUnloadDialogAction,
  sanitizeUnsavedStateSnapshot,
  type UnsavedStateSnapshot,
  verifyBootServerProof,
} from "./securityUtils";
import {
  EncryptedSecretStore,
  SecretStoreCorruptedError,
  validateSecretRef,
} from "./secretStore";

protocol.registerSchemesAsPrivileged([
  {
    scheme: "app",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

let mainWindow: BrowserWindow | null = null;
let engineProcess: ChildProcess | null = null;
let cachedProjectRoot: string | null = null;
let cachedSecretStore: EncryptedSecretStore | null = null;
let secretStoreError: string | null = null;
let isQuitting = false;
let clearStaticAssetCache: (() => void) | null = null;
const mainSecret = crypto.randomBytes(24).toString("hex");
const engineHttpAgent = new http.Agent({ keepAlive: true, maxSockets: 8 });

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

const DEFAULT_ENGINE_HTTP_TIMEOUT_MS = 15_000;
const HEALTH_POLL_TIMEOUT_MS = 2_500;
const WORKER_APPROVE_TIMEOUT_MS = 120_000;

function writeMainCrashLog(level: "ERROR" | "WARN", message: string, detail?: unknown): void {
  try {
    const logDir = path.join(app.getPath("userData"), "logs");
    fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
    const logPath = path.join(logDir, "electron-main.log");
    const serialized =
      detail instanceof Error
        ? detail.stack ?? detail.message
        : detail !== undefined
          ? String(detail)
          : "";
    const line = `${new Date().toISOString()} [${level}] ${message}${serialized ? ` | ${serialized}` : ""}\n`;
    fs.appendFileSync(logPath, line, { encoding: "utf8", mode: 0o600 });
  } catch {
    // never throw from crash logger
  }
}

process.on("uncaughtException", (err) => {
  console.error("[Ragshell Main] uncaughtException:", err);
  writeMainCrashLog("ERROR", "uncaughtException", err);
});

process.on("unhandledRejection", (reason) => {
  console.error("[Ragshell Main] unhandledRejection:", reason);
  writeMainCrashLog("ERROR", "unhandledRejection", reason);
});

app.on("child-process-gone", (_event, details) => {
  console.error("[Ragshell Main] child-process-gone:", details.type, details.reason, details.exitCode);
  writeMainCrashLog(
    "ERROR",
    "child-process-gone",
    `${details.type} reason=${details.reason} exitCode=${details.exitCode}`
  );
});

function getSecretStore(): EncryptedSecretStore {
  if (!cachedSecretStore) {
    const storePath = path.join(app.getPath("userData"), "provider-secrets.enc.json");
    cachedSecretStore = new EncryptedSecretStore(storePath, safeStorage);
  }
  return cachedSecretStore;
}

function sendEngineHttpJson(
  method: "GET" | "POST" | "PUT" | "DELETE",
  route: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
  includeAuth = true,
  timeoutMs = DEFAULT_ENGINE_HTTP_TIMEOUT_MS
): Promise<{ statusCode: number; data: unknown; rawText: string }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const headers: Record<string, string | number> = {
      ...(includeAuth ? { Authorization: `Bearer ${engineToken}` } : {}),
      ...extraHeaders,
      ...(payload
        ? {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(payload),
          }
        : {}),
    };
    const req = http.request(
      `${engineUrl}${route}`,
      {
        method,
        headers,
        agent: engineHttpAgent,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => {
          const rawText = Buffer.concat(chunks).toString("utf8");
          let data: unknown = undefined;
          if (rawText.trim()) {
            try {
              data = JSON.parse(rawText);
            } catch {
              data = rawText;
            }
          }
          resolve({
            statusCode: res.statusCode ?? 0,
            data,
            rawText,
          });
        });
      }
    );
    if (timeoutMs > 0) {
      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error(`Engine ${method} ${route} timed out after ${timeoutMs} ms`));
      });
    }
    req.on("error", reject);
    if (payload) {
      req.write(payload);
    }
    req.end();
  });
}

async function sendEngineJson(
  method: "GET" | "POST" | "PUT" | "DELETE",
  route: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {}
): Promise<unknown> {
  const res = await sendEngineHttpJson(method, route, body, extraHeaders, true);
  if (res.statusCode >= 200 && res.statusCode < 300) {
    return res.data;
  }
  throw new Error(`Engine ${method} ${route} returned HTTP ${res.statusCode}: ${res.rawText}`);
}

async function verifyEngineBootIdentity(bootNonce: string): Promise<void> {
  const challenge = crypto.randomBytes(16).toString("hex");
  const clientHmac = computeBootHmac(bootNonce, "client", challenge);
  const res = await sendEngineHttpJson(
    "POST",
    "/boot/verify",
    { client_challenge: challenge, client_hmac: clientHmac },
    {},
    false
  );
  if (res.statusCode !== 200 || !res.data || typeof res.data !== "object") {
    throw new Error(`Engine boot verification failed with HTTP ${res.statusCode}`);
  }
  const serverProof = (res.data as { server_proof?: unknown }).server_proof;
  if (typeof serverProof !== "string" || !verifyBootServerProof(bootNonce, challenge, serverProof)) {
    throw new Error("Engine boot nonce proof mismatch; refusing to send session token or secrets.");
  }
}

async function syncAllSecretsToEngine(): Promise<void> {
  let secrets: Record<string, string> = {};
  try {
    secrets = await getSecretStore().loadAllSecretsAsync();
    secretStoreError = null;
  } catch (err) {
    if (err instanceof SecretStoreCorruptedError) {
      secretStoreError = err.message;
      console.error("[Ragshell Main] Encrypted secret store corrupted:", err.message);
      return;
    }
    throw err;
  }
  if (Object.keys(secrets).length === 0) {
    return;
  }
  await sendEngineJson(
    "PUT",
    "/secrets",
    { secrets },
    { "X-Ragshell-Main-Secret": mainSecret }
  );
}

function sanitizeDialogText(raw: unknown, maxLen = 400): string {
  const s = String(raw ?? "")
    // Strip ASCII control chars (keep space) and Unicode bidi override controls
    .replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, " ")
    .trim();
  return s.length > maxLen ? `${s.slice(0, maxLen)}...` : s;
}

function getEffectiveDevServerUrl(): string | undefined {
  return !app.isPackaged ? process.env.VITE_DEV_SERVER_URL : undefined;
}

function hasSymlinkInAncestors(targetPath: string): boolean {
  let current = path.resolve(targetPath);
  while (true) {
    try {
      const st = fs.lstatSync(current);
      if (st.isSymbolicLink()) return true;
    } catch {
      // path segment doesn't exist yet; continue upward
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return false;
}

function getProjectRoot(): string {
  if (!cachedProjectRoot) {
    cachedProjectRoot = resolveProjectRoot(
      [app.getAppPath(), __dirname],
      app.isPackaged ? app.getPath("userData") : process.cwd()
    );
  }
  return cachedProjectRoot;
}

let enginePort = 0;
let engineToken = crypto.randomBytes(24).toString("hex");
let engineUrl = "http://127.0.0.1:0";
let engineReadyPromise: Promise<void> | null = null;
let enginePortReadyPromise: Promise<void> | null = null;
let resolveEnginePortReady: (() => void) | null = null;

function pollHealth(
  url: string,
  token: string,
  options: { retries?: number; interval?: number; shouldAbort?: () => boolean } = {}
): Promise<boolean> {
  const explicitInterval = options.interval;
  const retries = options.retries ?? (explicitInterval !== undefined ? 60 : 90);
  const shouldAbort = options.shouldAbort;

  return new Promise((resolve) => {
    let attempts = 0;
    const nextDelayMs = () => {
      if (explicitInterval !== undefined) return explicitInterval;
      if (attempts <= 20) return 60;
      if (attempts <= 40) return 150;
      return 350;
    };
    const check = () => {
      if (shouldAbort?.() || isQuitting) {
        resolve(false);
        return;
      }
      attempts++;
      const req = http.get(
        `${url}/health`,
        { headers: { Authorization: `Bearer ${token}` }, agent: engineHttpAgent },
        (res) => {
          res.resume();
          if (res.statusCode === 200) {
            resolve(true);
          } else if (attempts < retries && !shouldAbort?.() && !isQuitting) {
            setTimeout(check, nextDelayMs());
          } else {
            resolve(false);
          }
        }
      );
      req.setTimeout(HEALTH_POLL_TIMEOUT_MS, () => {
        req.destroy(new Error("Health probe timed out"));
      });
      req.on("error", () => {
        if (attempts < retries && !shouldAbort?.() && !isQuitting) {
          setTimeout(check, nextDelayMs());
        } else {
          resolve(false);
        }
      });
    };
    check();
  });
}

function startEngine(): Promise<void> {
  return (async () => {
    engineToken = crypto.randomBytes(24).toString("hex");
    const bootNonce = crypto.randomBytes(24).toString("hex");

    const projectRoot = getProjectRoot();
    const venvWinPython = path.join(projectRoot, ".venv", "Scripts", "python.exe");
    const venvPosixPython = path.join(projectRoot, ".venv", "bin", "python");

    const sdkCandidates = [
      process.resourcesPath ? path.join(process.resourcesPath, "assets") : "",
      process.resourcesPath ? path.join(process.resourcesPath, "sdk-python") : "",
      path.join(projectRoot, "engine", "assets"),
      path.join(projectRoot, "sdk-python"),
    ].filter((cand) => Boolean(cand) && fs.existsSync(cand));
    const bundledSdkPath = sdkCandidates[0];

    let command: string;
    let args: string[];
    let useShell = false;

    const cliArgs = ["serve", "--port", "0", "--require-boot-nonce"];
    if (fs.existsSync(venvWinPython)) {
      command = venvWinPython;
      args = ["-m", "engine.cli", ...cliArgs];
    } else if (fs.existsSync(venvPosixPython)) {
      command = venvPosixPython;
      args = ["-m", "engine.cli", ...cliArgs];
    } else {
      command = process.platform === "win32" ? "uv.exe" : "uv";
      args = ["run", "ragshell", ...cliArgs];
      useShell = false;
    }

    await new Promise<void>((resolve, reject) => {
      let exitedEarly = false;
      let settled = false;
      let stdoutBuf = "";

      const userDataDir = app.getPath("userData");
      const engineDbPath = path.join(userDataDir, "ragshell.db");
      // Arguments are static/internal only (never user-derived).
      // process.env is inherited so user-configured .env, Ollama, and proxy vars remain reachable.
      engineProcess = spawn(command, args, {
        cwd: projectRoot,
        shell: useShell,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          PYTHONUNBUFFERED: "1",
          RAGSHELL_AUTH_TOKEN: engineToken,
          RAGSHELL_MAIN_SECRET: mainSecret,
          RAGSHELL_BOOT_NONCE: bootNonce,
          RAGSHELL_DATA_DIR: userDataDir,
          RAGSHELL_DB_PATH: engineDbPath,
          ...(!app.isPackaged
            ? {
                RAGSHELL_LEGACY_DB_PATH: path.join(projectRoot, "ragshell.db"),
                RAGSHELL_LEGACY_LANCEDB_URI: path.join(projectRoot, ".ragshell", "lancedb"),
              }
            : {}),
          ...(bundledSdkPath ? { RAGSHELL_SDK_PATH: bundledSdkPath } : {}),
        },
      });

      const failStartup = (err: Error) => {
        if (resolveEnginePortReady) {
          resolveEnginePortReady();
          resolveEnginePortReady = null;
        }
        if (!settled) {
          settled = true;
          reject(err);
        }
      };

      const readyTimeout = setTimeout(() => {
        if (settled) return;
        const proc = engineProcess;
        if (proc && !proc.killed) {
          terminateEngineTree(proc);
        }
        failStartup(new Error("Timed out waiting for RAGSHELL_ENGINE_READY from Python engine."));
      }, 25_000);

      engineProcess.stderr?.on("data", (chunk: Buffer | string) => {
        process.stderr.write(chunk);
      });

      engineProcess.stdout?.on("data", (chunk: Buffer | string) => {
        if (settled) return;
        const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
        process.stdout.write(text);
        stdoutBuf += text;
        let newlineIdx = stdoutBuf.indexOf("\n");
        while (newlineIdx !== -1) {
          const line = stdoutBuf.slice(0, newlineIdx).replace(/\r$/, "");
          stdoutBuf = stdoutBuf.slice(newlineIdx + 1);
          const ready = parseEngineReadyLine(line);
          if (ready && enginePort === 0 && !settled) {
            clearTimeout(readyTimeout);
            enginePort = ready.port;
            engineUrl = `http://127.0.0.1:${enginePort}`;
            if (resolveEnginePortReady) {
              resolveEnginePortReady();
              resolveEnginePortReady = null;
            }
            void (async () => {
              try {
                // Verify bidirectional boot HMAC BEFORE transmitting Bearer token or secrets!
                await verifyEngineBootIdentity(bootNonce);
                const healthy = await pollHealth(engineUrl, engineToken, {
                  shouldAbort: () => exitedEarly,
                });
                if (!healthy) {
                  throw new Error(`Python engine health endpoint failed on ${engineUrl}`);
                }
                try {
                  await syncAllSecretsToEngine();
                } catch (err) {
                  console.warn("Failed to hydrate keychain secrets to engine:", err);
                }
                console.log(`Ragshell Python engine verified & healthy on ${engineUrl}`);
                if (!settled) {
                  settled = true;
                  resolve();
                }
              } catch (err) {
                try {
                  engineProcess?.kill();
                } catch {
                  // ignore cleanup errors
                }
                failStartup(err instanceof Error ? err : new Error(String(err)));
              }
            })();
          }
          newlineIdx = stdoutBuf.indexOf("\n");
        }
      });

      engineProcess.on("error", (err) => {
        clearTimeout(readyTimeout);
        console.error("Failed to spawn engine process:", err);
        exitedEarly = true;
        failStartup(err);
      });

      engineProcess.once("exit", (code) => {
        clearTimeout(readyTimeout);
        exitedEarly = true;
        if (!settled && !isQuitting) {
          failStartup(
            new Error(`Python engine process exited prematurely with code ${code ?? "unknown"}`)
          );
        }
      });
    });
  })();
}

function assertAuthorizedIpc(event: Electron.IpcMainInvokeEvent, channel: string): void {
  const devServerUrl = getEffectiveDevServerUrl();
  if (
    !isAuthorizedIpcSender(event.sender, mainWindow, devServerUrl) ||
    !event.senderFrame ||
    event.senderFrame !== event.sender.mainFrame
  ) {
    throw new Error(`Unauthorized IPC sender for ${channel}.`);
  }
}

function buildSplashDataUrl(): string {
  const word = "RAGSHELL";
  const chars = Array.from(word)
    .map(
      (ch, i) =>
        `<span class="rs-flip-char" style="--i:${i}"><span class="rs-flip-face rs-flip-front">${ch}</span><span class="rs-flip-face rs-flip-back">${ch}</span></span>`
    )
    .join("");
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100%; height: 100%; overflow: hidden;
    background: #141414; color: #f5f5f5;
    font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 20px;
  }
  .rs-flip-word {
    display: inline-flex; align-items: center;
    perspective: 800px; perspective-origin: center center;
    font-size: clamp(40px, 5.8vw, 72px); font-weight: 600; letter-spacing: -0.02em; line-height: 1;
    user-select: none;
  }
  .rs-flip-char {
    position: relative; display: inline-block; height: 1lh; padding: 0 0.015em;
    transform-style: preserve-3d; transform: translateZ(-0.5lh) rotateX(0deg);
    animation: rs-char-flip 2.2s cubic-bezier(0.22, 1, 0.36, 1) infinite;
    animation-delay: calc(var(--i) * 55ms);
  }
  .rs-flip-face { display: block; height: 1lh; backface-visibility: hidden; -webkit-backface-visibility: hidden; }
  .rs-flip-front { color: #f5f5f5; transform: translateZ(0.5lh); }
  .rs-flip-back { position: absolute; inset: 0; color: #d7fe66; transform: rotateX(-90deg) translateZ(0.5lh); }
  .rs-boot-status { font-size: 12.5px; letter-spacing: 0.02em; color: #a3a3a3; }
  @keyframes rs-char-flip {
    0%, 10% { transform: translateZ(-0.5lh) rotateX(0deg); }
    40%, 60% { transform: translateZ(-0.5lh) rotateX(90deg); }
    90%, 100% { transform: translateZ(-0.5lh) rotateX(0deg); }
  }
  @media (prefers-reduced-motion: reduce) { .rs-flip-char { animation: none; } }
</style>
</head>
<body>
  <div class="rs-flip-word">${chars}</div>
  <span class="rs-boot-status">Starting local engine...</span>
</body>
</html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 700,
    show: true,
    center: true,
    backgroundColor: "#141414",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
    title: "Ragshell",
  });

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  const devServerUrl = getEffectiveDevServerUrl();
  mainWindow.webContents.on("will-navigate", (event, targetUrl) => {
    if (!isAllowedNavigationUrl(targetUrl, devServerUrl)) {
      event.preventDefault();
    }
  });

  let latestUnsavedState: UnsavedStateSnapshot | null = null;
  ipcMain.removeAllListeners("update-unsaved-state");
  ipcMain.on("update-unsaved-state", (event, rawState) => {
    if (!isAuthorizedIpcSender(event.sender, mainWindow, devServerUrl)) return;
    const parsed = sanitizeUnsavedStateSnapshot(rawState);
    latestUnsavedState =
      parsed && (parsed.queryDirty || parsed.ingestionDirty) ? parsed : null;
  });

  mainWindow.webContents.on("will-prevent-unload", (event) => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      event.preventDefault();
      return;
    }
    const spec = buildUnsavedDialogSpec(latestUnsavedState);
    const choice = dialog.showMessageBoxSync(mainWindow, {
      type: "warning",
      buttons: spec.buttons,
      defaultId: spec.defaultId,
      cancelId: spec.cancelId,
      title: spec.title,
      message: spec.message,
      detail: spec.detail,
    });
    const action = resolveUnloadDialogAction(choice, spec.showReturnToBuilder);
    if (action === "close") {
      latestUnsavedState = null;
      event.preventDefault();
    } else if (action === "return_to_builder") {
      mainWindow.webContents.send("navigate-to-builder", spec.targetMode);
    }
  });

  mainWindow.once("ready-to-show", () => {
    mainWindow?.show();
    mainWindow?.focus();
  });

  mainWindow.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL) => {
    console.error(`Renderer failed to load (${errorCode}): ${errorDescription} [${validatedURL}]`);
    mainWindow?.show();
  });

  mainWindow.webContents.on("render-process-gone", (_event, details) => {
    console.error("Renderer process exited:", details.reason, details.exitCode);
    writeMainCrashLog(
      "ERROR",
      "render-process-gone",
      `reason=${details.reason} exitCode=${details.exitCode}`
    );
  });

  mainWindow.on("unresponsive", () => {
    console.warn("[Ragshell Main] BrowserWindow became unresponsive.");
    writeMainCrashLog("WARN", "BrowserWindow unresponsive");
  });

  mainWindow.on("minimize", () => {
    clearStaticAssetCache?.();
  });

  mainWindow.on("hide", () => {
    clearStaticAssetCache?.();
  });

  // Show the locked-down 3D flip splash immediately in THIS same window
  // (zero second window), then navigate once the Python engine port is ready.
  const loadApp = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const handleLoadErr = (err: unknown) => {
      const code = (err as { code?: string })?.code;
      if (code === "ERR_ABORTED") return;
      console.warn("[Ragshell Main] Failed to load app URL:", err);
    };
    if (devServerUrl) {
      void mainWindow.loadURL(`${devServerUrl.replace(/\/+$/, "")}/home`).catch(handleLoadErr);
    } else {
      void mainWindow.loadURL("app://bundle/home").catch(handleLoadErr);
    }
  };
  if (devServerUrl || !enginePortReadyPromise) {
    loadApp();
  } else {
    void mainWindow.loadURL(buildSplashDataUrl()).catch((err: unknown) => {
      const code = (err as { code?: string })?.code;
      if (code === "ERR_ABORTED") return;
      console.warn("[Ragshell Main] Splash load warning:", err);
    });
    void enginePortReadyPromise.then(loadApp, loadApp);
  }

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

app.whenReady().then(() => {
  if (!gotSingleInstanceLock) {
    return;
  }

  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false);
  });

  // Start engine in parallel; resolve index.html CSP once port is announced while HMAC/secrets finish concurrently
  enginePortReadyPromise = new Promise<void>((res) => {
    resolveEnginePortReady = res;
  });
  engineReadyPromise = startEngine();
  engineReadyPromise.catch(() => {});

  const distDir = path.resolve(__dirname, "../dist");
  const indexHtmlPath = path.join(distDir, "index.html");
  const assetsPrefix = `${path.join(distDir, "assets")}${path.sep}`;
  const MAX_STATIC_ASSET_CACHE_BYTES = 8 * 1024 * 1024;
  const assetCache = new Map<string, { body: Buffer; contentType: string; isAsset: boolean }>();
  let assetCacheBytes = 0;
  let assetCacheEpoch = 0;
  // Release re-readable static asset buffers when window is hidden or minimized (MEM-06).
  clearStaticAssetCache = () => {
    assetCacheEpoch += 1;
    assetCache.clear();
    assetCacheBytes = 0;
  };
  const mimeTypeFor = (filePath: string): string => {
    switch (path.extname(filePath).toLowerCase()) {
      case ".html":
        return "text/html; charset=utf-8";
      case ".js":
      case ".mjs":
        return "application/javascript; charset=utf-8";
      case ".css":
        return "text/css; charset=utf-8";
      case ".json":
        return "application/json; charset=utf-8";
      case ".svg":
        return "image/svg+xml";
      case ".png":
        return "image/png";
      case ".jpg":
      case ".jpeg":
        return "image/jpeg";
      case ".ico":
        return "image/x-icon";
      case ".woff2":
        return "font/woff2";
      case ".woff":
        return "font/woff";
      default:
        return "application/octet-stream";
    }
  };

  protocol.handle("app", async (request) => {
    const assetPath = resolveAppProtocolAssetPath(request.url, distDir);
    if (!assetPath) {
      return new Response("Not Found", { status: 404 });
    }
    if (assetPath === indexHtmlPath && enginePortReadyPromise) {
      await enginePortReadyPromise.catch(() => {});
    }
    let cached = assetCache.get(assetPath);
    if (cached) {
      // LRU refresh on hit.
      assetCache.delete(assetPath);
      assetCache.set(assetPath, cached);
    } else {
      const startEpoch = assetCacheEpoch;
      try {
        const body = await fs.promises.readFile(assetPath);
        cached = {
          body,
          contentType: mimeTypeFor(assetPath),
          isAsset: assetPath.startsWith(assetsPrefix),
        };
        if (startEpoch === assetCacheEpoch && body.byteLength <= MAX_STATIC_ASSET_CACHE_BYTES) {
          const existing = assetCache.get(assetPath);
          if (existing) {
            assetCache.delete(assetPath);
            assetCacheBytes = Math.max(0, assetCacheBytes - existing.body.byteLength);
          }
          while (
            assetCache.size > 0 &&
            assetCacheBytes + body.byteLength > MAX_STATIC_ASSET_CACHE_BYTES
          ) {
            const oldestKey = assetCache.keys().next().value;
            if (oldestKey === undefined) break;
            const oldest = assetCache.get(oldestKey);
            assetCache.delete(oldestKey);
            if (oldest) assetCacheBytes = Math.max(0, assetCacheBytes - oldest.body.byteLength);
          }
          assetCache.set(assetPath, cached);
          assetCacheBytes += body.byteLength;
        }
      } catch {
        return new Response("Not Found", { status: 404 });
      }
    }
    const headers = new Headers();
    headers.set("Content-Type", cached.contentType);
    headers.set(
      "Content-Security-Policy",
      buildContentSecurityPolicy(enginePort > 0 ? enginePort : null)
    );
    if (cached.isAsset) {
      headers.set("Cache-Control", "public, max-age=31536000, immutable");
    }
    return new Response(new Uint8Array(cached.body), {
      status: 200,
      headers,
    });
  });

  const waitForEngineReady = async (): Promise<void> => {
    if (engineReadyPromise) {
      await engineReadyPromise;
    }
  };

  const resolveParentWindow = (sender: Parameters<typeof BrowserWindow.fromWebContents>[0]): BrowserWindow | null => {
    const win = BrowserWindow.fromWebContents(sender) ?? mainWindow;
    return win && !win.isDestroyed() ? win : null;
  };

  const authorizePathInEngine = async (targetPath: string, kind: "file" | "directory"): Promise<void> => {
    await waitForEngineReady();
    await sendEngineJson(
      "POST",
      "/internal/paths/authorize",
      { path: targetPath, kind },
      { "X-Ragshell-Main-Secret": mainSecret }
    );
  };

  const submitWorkerApproveAttempt = async (
    cleanId: string,
    allowInstall: boolean,
    expectedCommandHash: string
  ) =>
    sendEngineHttpJson(
      "POST",
      `/workers/${encodeURIComponent(cleanId)}/approve`,
      { install_sdk: allowInstall, expected_command_hash: expectedCommandHash },
      { "X-Ragshell-Main-Secret": mainSecret },
      true,
      WORKER_APPROVE_TIMEOUT_MS
    );

  // Provide engine URL and token to renderer once engine startup finishes
  ipcMain.handle("get-engine-config", async (event) => {
    assertAuthorizedIpc(event, "get-engine-config");
    await waitForEngineReady();
    return {
      apiUrl: engineUrl,
      token: engineToken,
    };
  });

  // Shared native OS path picker for directory and file ingestion workflows
  ipcMain.handle("select-path", async (event, rawOptions) => {
    assertAuthorizedIpc(event, "select-path");

    const validation = validateSelectPathRequest(rawOptions);
    if (!validation.ok) {
      throw new Error(validation.error);
    }

    const parentWindow = resolveParentWindow(event.sender);
    if (!parentWindow) {
      throw new Error("No active application window for native dialog.");
    }

    const dialogOptions = buildOpenDialogOptions(
      validation.value,
      getProjectRoot(),
      process.platform
    );
    const result = await dialog.showOpenDialog(parentWindow, dialogOptions);
    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    const selectedPath = result.filePaths[0];
    await authorizePathInEngine(
      selectedPath,
      validation.value.mode === "file" ? "file" : "directory"
    );
    return selectedPath;
  });

  ipcMain.handle("authorize-typed-path", async (event, rawPayload: unknown) => {
    assertAuthorizedIpc(event, "authorize-typed-path");
    if (!rawPayload || typeof rawPayload !== "object") {
      throw new Error("Invalid authorize-typed-path payload.");
    }
    const { targetPath, mode } = rawPayload as { targetPath?: unknown; mode?: unknown };
    const cleanPath = typeof targetPath === "string" ? targetPath.trim() : "";
    const kind = mode === "file" ? "file" : "directory";
    if (!cleanPath) {
      throw new Error("Path cannot be empty.");
    }
    const resolvedPreview = path.isAbsolute(cleanPath)
      ? path.resolve(cleanPath)
      : path.resolve(getProjectRoot(), cleanPath);

    if (hasSymlinkInAncestors(resolvedPreview)) {
      throw new Error("Refusing to authorize a path containing symbolic links or junctions.");
    }
    let canonPath = resolvedPreview;
    try {
      canonPath = fs.realpathSync(resolvedPreview);
    } catch {
      throw new Error("Path does not exist or cannot be accessed.");
    }
    if (hasSymlinkInAncestors(canonPath)) {
      throw new Error("Refusing to authorize canonical path containing symbolic links.");
    }

    const parentWindow = resolveParentWindow(event.sender);
    if (!parentWindow) {
      return { approved: false };
    }
    const choice = await dialog.showMessageBox(parentWindow, {
      type: "question",
      buttons: ["Authorize Path", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      title: "Authorize Typed Filesystem Path",
      message: `Allow Ragshell loaders to access this local ${kind}?`,
      detail: `Path: ${sanitizeDialogText(canonPath, 1024)}`,
    });
    if (choice.response !== 0) {
      return { approved: false };
    }
    await authorizePathInEngine(canonPath, kind);
    return { approved: true, pathCanon: canonPath };
  });

  // Encrypted OS keychain secrets management (safeStorage -> engine RAM)
  ipcMain.handle("is-keychain-available", async (event) => {
    assertAuthorizedIpc(event, "is-keychain-available");
    return {
      ...(await getSecretStore().getStorageBackendStatusAsync()),
      corruptedError: secretStoreError,
    };
  });

  ipcMain.handle("save-secret", async (event, rawPayload: unknown) => {
    assertAuthorizedIpc(event, "save-secret");
    if (!rawPayload || typeof rawPayload !== "object") {
      throw new Error("Invalid save-secret payload.");
    }
    const { secretRef, value } = rawPayload as { secretRef?: unknown; value?: unknown };
    const cleanRef = validateSecretRef(secretRef);
    if (typeof value !== "string" || value.trim().length === 0) {
      throw new Error("API key cannot be empty.");
    }
    const store = getSecretStore();
    const backendStatus = await store.getStorageBackendStatusAsync();
    let allowWeakFallback = false;
    if (backendStatus.isWeakFallback) {
      const parentWindow = resolveParentWindow(event.sender);
      if (!parentWindow) {
        throw new Error("No active window to confirm weak secret storage fallback.");
      }
      const consent = await dialog.showMessageBox(parentWindow, {
        type: "warning",
        buttons: ["Store With Weak Fallback", "Cancel"],
        defaultId: 1,
        cancelId: 1,
        title: "Weak Linux Secret Storage Detected",
        message: `Your system keyring backend is '${sanitizeDialogText(backendStatus.backend, 64)}'.`,
        detail:
          "Secrets saved on this backend may be readable by other local processes running as your user. Continue only if you accept this risk.",
      });
      if (consent.response !== 0) {
        throw new Error("Secret save canceled: weak secret storage not approved.");
      }
      allowWeakFallback = true;
    }
    await store.setSecretAsync(cleanRef, value.trim(), { allowWeakFallback });
    secretStoreError = null;
    await waitForEngineReady();
    await sendEngineJson(
      "PUT",
      `/secrets/${encodeURIComponent(cleanRef)}`,
      { value: value.trim() },
      { "X-Ragshell-Main-Secret": mainSecret }
    );
    return { ok: true };
  });

  ipcMain.handle("delete-secret", async (event, rawPayload: unknown) => {
    assertAuthorizedIpc(event, "delete-secret");
    if (!rawPayload || typeof rawPayload !== "object") {
      throw new Error("Invalid delete-secret payload.");
    }
    const { secretRef } = rawPayload as { secretRef?: unknown };
    const cleanRef = validateSecretRef(secretRef);
    getSecretStore().deleteSecret(cleanRef);
    await waitForEngineReady();
    await sendEngineJson(
      "DELETE",
      `/secrets/${encodeURIComponent(cleanRef)}`,
      undefined,
      { "X-Ragshell-Main-Secret": mainSecret }
    );
    return { ok: true };
  });

  ipcMain.handle("reload-env", async (event) => {
    assertAuthorizedIpc(event, "reload-env");
    await waitForEngineReady();
    return await sendEngineJson(
      "POST",
      "/providers/reload-env",
      {},
      { "X-Ragshell-Main-Secret": mainSecret }
    );
  });

  ipcMain.handle("import-env-file", async (event) => {
    assertAuthorizedIpc(event, "import-env-file");
    const parentWindow = resolveParentWindow(event.sender);
    if (!parentWindow) {
      throw new Error("No active application window for file picker.");
    }
    const result = await dialog.showOpenDialog(parentWindow, {
      title: "Select .env File to Load Provider Keys",
      defaultPath: getProjectRoot(),
      properties: ["openFile"],
      filters: [
        { name: "Environment Files", extensions: ["env", "*"] },
      ],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true, env_file: null, profiles: [] };
    }
    const selectedPath = result.filePaths[0];
    if (hasSymlinkInAncestors(selectedPath)) {
      throw new Error("Refusing to load a .env file containing symbolic links or junctions.");
    }
    const canonPath = fs.realpathSync(selectedPath);
    const stat = fs.lstatSync(canonPath);
    if (!stat.isFile() || stat.size > 256 * 1024) {
      throw new Error("Selected .env file must be a regular file under 256 KiB.");
    }
    const choice = await dialog.showMessageBox(parentWindow, {
      type: "question",
      buttons: ["Load Allowlisted Keys", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      title: "Load .env File",
      message: "Load allowlisted provider API keys from this file into Ragshell memory?",
      detail: [
        `File: ${sanitizeDialogText(canonPath, 1024)}`,
        "Only allowlisted provider keys are loaded. Non-provider variables are ignored and no files on disk are modified.",
      ].join("\n\n"),
    });
    if (choice.response !== 0) {
      return { canceled: true, env_file: null, profiles: [] };
    }
    await waitForEngineReady();
    return await sendEngineJson(
      "POST",
      "/providers/reload-env",
      { env_path: canonPath },
      { "X-Ragshell-Main-Secret": mainSecret }
    );
  });

  ipcMain.handle("confirm-provider-origin", async (event, rawPayload: unknown) => {
    assertAuthorizedIpc(event, "confirm-provider-origin");
    if (!rawPayload || typeof rawPayload !== "object") {
      throw new Error("Invalid confirm-provider-origin payload.");
    }
    const { profileId, payload } = rawPayload as {
      profileId?: unknown;
      payload?: unknown;
    };
    const cleanProfileId = typeof profileId === "string" ? profileId.trim() : "";
    if (!cleanProfileId || !payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new Error("profileId and payload object are required.");
    }
    const parentWindow = resolveParentWindow(event.sender);
    if (!parentWindow) {
      return { approved: false };
    }
    const body = payload as Record<string, unknown>;
    const providerLabel = sanitizeDialogText(body.provider ?? "(unchanged)", 80);
    const apiBaseLabel = sanitizeDialogText(body.api_base ?? "(default)", 512);
    const choice = await dialog.showMessageBox(parentWindow, {
      type: "warning",
      buttons: ["Approve Provider Endpoint", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      title: "Confirm Provider Endpoint Change",
      message: `Allow profile '${sanitizeDialogText(cleanProfileId, 80)}' to send credentials/prompts to this endpoint?`,
      detail: [`Provider: ${providerLabel}`, `API Base: ${apiBaseLabel}`].join("\n"),
    });
    if (choice.response !== 0) {
      return { approved: false };
    }
    await waitForEngineReady();
    const updated = await sendEngineJson(
      "PUT",
      `/providers/${encodeURIComponent(cleanProfileId)}`,
      body,
      { "X-Ragshell-Main-Secret": mainSecret }
    );
    return { approved: true, profile: updated };
  });

  ipcMain.handle("confirm-workflow-trust", async (event, rawPayload: unknown) => {
    assertAuthorizedIpc(event, "confirm-workflow-trust");
    if (!rawPayload || typeof rawPayload !== "object") {
      throw new Error("Invalid confirm-workflow-trust payload.");
    }
    const { workflowId, trustHash } = rawPayload as {
      workflowId?: unknown;
      trustHash?: unknown;
    };
    const cleanHash = typeof trustHash === "string" ? trustHash.trim().toLowerCase() : "";
    if (!/^[a-f0-9]{64}$/.test(cleanHash)) {
      throw new Error("Invalid trustHash supplied for confirmation.");
    }

    await waitForEngineReady();

    // Fetch authoritative server-computed risks by trustHash (ignore any renderer-supplied risk text)
    const previewRes = await sendEngineHttpJson(
      "GET",
      `/internal/trust-previews/${encodeURIComponent(cleanHash)}`,
      undefined,
      { "X-Ragshell-Main-Secret": mainSecret },
      true
    );
    if (previewRes.statusCode !== 200 || !previewRes.data || typeof previewRes.data !== "object") {
      throw new Error("Workflow trust preview was not issued by the engine; confirmation refused.");
    }
    const previewObj = previewRes.data as {
      workflow_id?: unknown;
      risks?: unknown;
    };
    const riskList = Array.isArray(previewObj.risks) ? previewObj.risks : [];
    const lines = riskList.slice(0, 8).map((r) => {
      const obj = (r && typeof r === "object" ? r : {}) as Record<string, unknown>;
      return `• ${sanitizeDialogText(obj.node_id ?? "?", 80)} (${sanitizeDialogText(
        obj.node_type ?? "?",
        80
      )}): ${sanitizeDialogText(obj.reason ?? "privileged operation", 200)}${
        obj.target ? ` -> ${sanitizeDialogText(obj.target, 240)}` : ""
      }`;
    });

    const parentWindow = resolveParentWindow(event.sender);
    if (!parentWindow) {
      return { approved: false };
    }

    const choice = await dialog.showMessageBox(parentWindow, {
      type: "warning",
      buttons: ["Trust & Run", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      title: "Confirm Privileged Workflow Execution",
      message: "This workflow includes privileged operations that can access local files, execute code, or contact custom endpoints.",
      detail: [
        lines.length > 0 ? lines.join("\n") : "• Privileged operations detected.",
        riskList.length > 8 ? `...and ${riskList.length - 8} more item(s).` : "",
        `Trust hash: ${cleanHash}`,
      ]
        .filter(Boolean)
        .join("\n\n"),
    });

    if (choice.response !== 0) {
      return { approved: false };
    }

    await sendEngineJson(
      "POST",
      "/internal/trust-hashes",
      { trust_hash: cleanHash },
      { "X-Ragshell-Main-Secret": mainSecret }
    );

    const effWfId =
      typeof previewObj.workflow_id === "string" && previewObj.workflow_id.trim()
        ? previewObj.workflow_id.trim()
        : typeof workflowId === "string" && workflowId.trim()
        ? workflowId.trim()
        : "";
    if (effWfId) {
      try {
        await sendEngineJson(
          "POST",
          `/internal/workflows/${encodeURIComponent(effWfId)}/trust`,
          { expected_trust_hash: cleanHash },
          { "X-Ragshell-Main-Secret": mainSecret }
        );
      } catch {
        // Ignore if workflowId is ephemeral / unsaved on server
      }
    }

    return { approved: true };
  });

  ipcMain.handle("confirm-judge-transfer", async (event, rawPayload: unknown) => {
    assertAuthorizedIpc(event, "confirm-judge-transfer");
    if (!rawPayload || typeof rawPayload !== "object") {
      throw new Error("Invalid confirm-judge-transfer payload.");
    }
    const { provider_profile, model, api_base, ttl_seconds, workflow_a_ref, workflow_b_ref } =
      rawPayload as {
        provider_profile?: unknown;
        model?: unknown;
        api_base?: unknown;
        ttl_seconds?: unknown;
        workflow_a_ref?: unknown;
        workflow_b_ref?: unknown;
      };
    const modelStr = typeof model === "string" ? model.trim() : "";
    if (!modelStr) {
      throw new Error("Judge model is required.");
    }
    const profileStr = typeof provider_profile === "string" && provider_profile.trim() ? provider_profile.trim() : "auto";
    const apiBaseStr = typeof api_base === "string" && api_base.trim() ? api_base.trim() : null;
    const wfAStr = typeof workflow_a_ref === "string" && workflow_a_ref.trim() ? workflow_a_ref.trim() : null;
    const wfBStr = typeof workflow_b_ref === "string" && workflow_b_ref.trim() ? workflow_b_ref.trim() : null;
    const ttl =
      typeof ttl_seconds === "number" && Number.isFinite(ttl_seconds)
        ? Math.min(1800, Math.max(30, Math.round(ttl_seconds)))
        : 900;

    await waitForEngineReady();
    const inspectRaw = await sendEngineJson(
      "POST",
      "/internal/judge-grants/inspect",
      {
        provider_profile: profileStr,
        model: modelStr,
        api_base: apiBaseStr,
        ttl_seconds: ttl,
      },
      { "X-Ragshell-Main-Secret": mainSecret }
    );
    const inspected = (inspectRaw && typeof inspectRaw === "object" ? inspectRaw : {}) as Record<
      string,
      unknown
    >;
    if (!inspected.requires_external_consent) {
      return {
        approved: true,
        provider: typeof inspected.provider === "string" ? inspected.provider : undefined,
        model: typeof inspected.resolved_model === "string" ? inspected.resolved_model : modelStr,
        resolved_origin: typeof inspected.resolved_origin === "string" ? inspected.resolved_origin : null,
        requires_external_consent: false,
      };
    }

    const parentWindow = resolveParentWindow(event.sender);
    if (!parentWindow) {
      return { approved: false };
    }

    const resolvedOriginStr =
      typeof inspected.resolved_origin === "string" && inspected.resolved_origin
        ? inspected.resolved_origin
        : apiBaseStr || "Provider default HTTPS endpoint";
    const resolvedProviderStr =
      typeof inspected.provider === "string" && inspected.provider ? inspected.provider : profileStr;
    const resolvedModelStr =
      typeof inspected.resolved_model === "string" && inspected.resolved_model
        ? inspected.resolved_model
        : modelStr;
    const categories = Array.isArray(inspected.data_categories)
      ? (inspected.data_categories as unknown[]).map(String).join(", ")
      : "queries, retrieved context, workflow outputs";

    const choice = await dialog.showMessageBox(parentWindow, {
      type: "warning",
      buttons: ["Authorize Data Transfer", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      title: "Authorize External LLM Judge Evaluation",
      message:
        "Sending comparison test data to an external LLM Judge transmits local data outside this machine.",
      detail: [
        `Provider Profile: ${profileStr} (${resolvedProviderStr})`,
        `Resolved Endpoint Origin: ${resolvedOriginStr}`,
        `Judge Model: ${resolvedModelStr}`,
        wfAStr || wfBStr ? `Scoped Workflows: ${wfAStr || "(selected)"} vs ${wfBStr || "(selected)"}` : null,
        `Data Categories Transmitted: ${categories}`,
        `Grant Lifetime: ${Math.round(ttl / 60)} min · Credentials and API keys are never included.`,
      ]
        .filter(Boolean)
        .join("\n\n"),
    });
    if (choice.response !== 0) {
      return { approved: false };
    }

    const res = await sendEngineJson(
      "POST",
      "/internal/judge-grants",
      {
        provider_profile: profileStr,
        model: modelStr,
        api_base: apiBaseStr,
        ttl_seconds: ttl,
        workflow_a_ref: wfAStr,
        workflow_b_ref: wfBStr,
        expected_origin: typeof inspected.resolved_origin === "string" ? inspected.resolved_origin : null,
        expected_provider: resolvedProviderStr,
        expected_model: resolvedModelStr,
      },
      { "X-Ragshell-Main-Secret": mainSecret }
    );
    const obj = (res && typeof res === "object" ? res : {}) as Record<string, unknown>;
    if (
      (typeof inspected.resolved_origin === "string" &&
        obj.resolved_origin !== inspected.resolved_origin) ||
      obj.provider !== resolvedProviderStr ||
      obj.model !== resolvedModelStr
    ) {
      throw new Error("Issued judge grant did not match the approved preview parameters.");
    }
    return {
      approved: true,
      grant_id: typeof obj.grant_id === "string" ? obj.grant_id : undefined,
      provider: typeof obj.provider === "string" ? obj.provider : undefined,
      model: typeof obj.model === "string" ? obj.model : undefined,
      resolved_origin: typeof obj.resolved_origin === "string" ? obj.resolved_origin : null,
      requires_external_consent: Boolean(obj.requires_external_consent),
    };
  });

  ipcMain.handle("approve-worker", async (event, rawPayload: unknown) => {
    assertAuthorizedIpc(event, "approve-worker");
    if (!rawPayload || typeof rawPayload !== "object") {
      throw new Error("Invalid approve-worker payload.");
    }
    const { workerId } = rawPayload as { workerId?: unknown };
    const cleanId = typeof workerId === "string" ? workerId.trim() : "";
    if (!cleanId) {
      throw new Error("workerId is required.");
    }
    await waitForEngineReady();

    const workersRes = await sendEngineHttpJson("GET", "/workers", undefined, {}, true);
    const workersList = Array.isArray(workersRes.data)
      ? (workersRes.data as Array<Record<string, unknown>>)
      : [];
    const targetWorker = workersList.find((w) => w.worker_id === cleanId);
    if (!targetWorker) {
      throw new Error(`Wrapped worker "${cleanId}" not found.`);
    }

    const parentWindow = resolveParentWindow(event.sender);
    if (!parentWindow) {
      throw new Error("No active application window for worker approval dialog.");
    }

    const cmdStr = Array.isArray(targetWorker.command)
      ? JSON.stringify((targetWorker.command as unknown[]).map((p) => sanitizeDialogText(p, 240)))
      : "(custom command)";
    const secretRefs = Array.isArray(targetWorker.secret_refs)
      ? (targetWorker.secret_refs as unknown[]).map((s) => sanitizeDialogText(s, 80))
      : [];
    const envPass = Array.isArray(targetWorker.env_passthrough)
      ? (targetWorker.env_passthrough as unknown[]).map((s) => sanitizeDialogText(s, 80))
      : [];
    const previewCommandHash = String(targetWorker.command_hash ?? "").trim().toLowerCase();
    if (!previewCommandHash) {
      throw new Error(`Wrapped worker "${cleanId}" lacks a verifiable command_hash.`);
    }
    const previewChoice = await dialog.showMessageBox(parentWindow, {
      type: "warning",
      buttons: ["Approve & Launch Worker", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      title: `Approve External Worker (${sanitizeDialogText(cleanId, 80)})`,
      message: "Review the exact command and environment permissions before spawning external repo code.",
      detail: [
        `Command: ${cmdStr}`,
        `Working Dir: ${sanitizeDialogText(targetWorker.cwd ?? targetWorker.repo_path ?? "(default)", 512)}`,
        `Secret Refs: ${secretRefs.length > 0 ? secretRefs.join(", ") : "(none)"}`,
        `Env Passthrough: ${envPass.length > 0 ? envPass.join(", ") : "(none)"}`,
        `Proxy Env: ${targetWorker.allow_proxy_env ? "Enabled" : "Disabled"}`,
        `Command Hash: ${previewCommandHash}`,
      ].join("\n"),
    });
    if (previewChoice.response !== 0) {
      throw new Error("Worker approval canceled.");
    }

    // Always force install_sdk=false on first attempt; never trust renderer-supplied installSdk.
    let allowInstall = false;
    let approveRes = await submitWorkerApproveAttempt(cleanId, allowInstall, previewCommandHash);

    if (
      approveRes.statusCode === 409 &&
      approveRes.data &&
      typeof approveRes.data === "object" &&
      (approveRes.data as { code?: unknown }).code === "SDK_NOT_INSTALLED"
    ) {
      const consent = approveRes.data as {
        python_executable?: string;
        install_command?: string[];
      };
      const sdkChoice = await dialog.showMessageBox(parentWindow, {
        type: "question",
        buttons: ["Install Prebuilt SDK Wheel & Start", "Cancel"],
        defaultId: 1,
        cancelId: 1,
        title: "Install Bundled Ragshell SDK",
        message: `ragshell-sdk is not installed in ${consent.python_executable ?? "target venv"}.`,
        detail: `Command: ${(consent.install_command || []).join(" ")}`,
      });
      if (sdkChoice.response !== 0) {
        throw new Error("SDK wheel installation canceled.");
      }
      allowInstall = true;
      approveRes = await submitWorkerApproveAttempt(cleanId, allowInstall, previewCommandHash);
    }

    if (approveRes.statusCode < 200 || approveRes.statusCode >= 300) {
      throw new Error(`Engine POST /workers/${cleanId}/approve returned HTTP ${approveRes.statusCode}: ${approveRes.rawText}`);
    }
    return approveRes.data;
  });

  ipcMain.handle("scaffold-worker", async (event, rawPayload: unknown) => {
    assertAuthorizedIpc(event, "scaffold-worker");
    if (!rawPayload || typeof rawPayload !== "object") {
      throw new Error("Invalid scaffold-worker payload.");
    }
    const { repo_path, filename, node_id } = rawPayload as {
      repo_path?: unknown;
      filename?: unknown;
      node_id?: unknown;
    };
    const repoPathStr = typeof repo_path === "string" ? repo_path.trim() : "";
    const fileStr = typeof filename === "string" && filename.trim() ? filename.trim() : "ragshell_node.py";
    if (!repoPathStr) {
      throw new Error("repo_path is required for scaffolding.");
    }
    if (/[\\/]/.test(fileStr) || fileStr.includes("..") || !/^[a-zA-Z0-9_.-]+\.py$/.test(fileStr)) {
      throw new Error("Invalid scaffold filename; expected a simple .py filename.");
    }
    if (hasSymlinkInAncestors(repoPathStr)) {
      throw new Error("Refusing to scaffold inside a path containing symbolic links.");
    }
    const canonRepoPath = fs.realpathSync(repoPathStr);
    const cleanNodeId =
      typeof node_id === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(node_id.trim())
        ? node_id.trim()
        : undefined;
    const parentWindow = resolveParentWindow(event.sender);
    if (!parentWindow) {
      throw new Error("No active application window for scaffold confirmation.");
    }
    const choice = await dialog.showMessageBox(parentWindow, {
      type: "question",
      buttons: ["Create Entrypoint", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      title: "Scaffold Starter Worker File",
      message: `Create starter adapter script "${sanitizeDialogText(fileStr, 100)}" inside target repository?`,
      detail: `Target folder: ${sanitizeDialogText(canonRepoPath, 512)}\n(Existing files will never be overwritten.)`,
    });
    if (choice.response !== 0) {
      throw new Error("Scaffold canceled.");
    }
    await waitForEngineReady();
    return await sendEngineJson(
      "POST",
      "/workers/scaffold",
      {
        repo_path: canonRepoPath,
        filename: fileStr,
        node_id: cleanNodeId,
        overwrite: false,
      },
      { "X-Ragshell-Main-Secret": mainSecret }
    );
  });

  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

function terminateEngineTree(proc: NonNullable<typeof engineProcess>): void {
  const pid = proc.pid;
  if (process.platform === "win32" && pid) {
    // Bounded synchronous tree-kill so wrapped workers never orphan on exit/timeout.
    try {
      spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        timeout: 3000,
      });
    } catch (err) {
      writeMainCrashLog("WARN", "taskkill failed during quit", err);
    }
    return;
  }
  if (pid) {
    try {
      // Kill the detached POSIX process group (-pid) so shell + child workers exit together.
      process.kill(-pid, "SIGTERM");
      return;
    } catch {
      // fall through to direct kill
    }
  }
  try {
    proc.kill("SIGTERM");
  } catch {
    // process already exited
  }
}

app.on("will-quit", () => {
  isQuitting = true;
  engineHttpAgent.destroy();
  if (engineProcess) {
    console.log("Terminating Python engine process...");
    terminateEngineTree(engineProcess);
    engineProcess = null;
  }
});
