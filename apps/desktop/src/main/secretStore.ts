import crypto from "crypto";
import fs from "fs";
import path from "path";

export interface SecretCipher {
  isEncryptionAvailable?: () => boolean;
  isAsyncEncryptionAvailable?: () => Promise<boolean>;
  encryptString?: (plainText: string) => Buffer;
  encryptStringAsync?: (plainText: string) => Promise<Buffer>;
  decryptString?: (encrypted: Buffer) => string;
  decryptStringAsync?: (
    encrypted: Buffer
  ) => Promise<{ shouldReEncrypt: boolean; result: string }>;
  getSelectedStorageBackend?: () => string;
}

export interface SecretStorageBackendStatus {
  available: boolean;
  backend: string | null;
  isWeakFallback: boolean;
}

export class SecretStoreCorruptedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretStoreCorruptedError";
  }
}

export interface SecretStoreFsOps {
  existsSync: typeof fs.existsSync;
  readFileSync: typeof fs.readFileSync;
  mkdirSync: typeof fs.mkdirSync;
  openSync: typeof fs.openSync;
  writeSync: typeof fs.writeSync;
  fsyncSync: typeof fs.fsyncSync;
  closeSync: typeof fs.closeSync;
  copyFileSync: typeof fs.copyFileSync;
  chmodSync?: typeof fs.chmodSync;
  renameSync: typeof fs.renameSync;
  unlinkSync: typeof fs.unlinkSync;
}

export interface EncryptedSecretStoreOptions {
  fsOps?: Partial<SecretStoreFsOps>;
  platform?: NodeJS.Platform;
}

interface EncryptedSecretFile {
  version: number;
  secrets: Record<string, string>;
}

const SECRET_REF_PATTERN = /^[a-zA-Z0-9_.:-]{1,128}$/;
const TRANSIENT_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms: number): void {
  if (ms <= 0) return;
  try {
    Atomics.wait(SLEEP_BUF, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // Fallback busy wait only if Atomics is disabled
    }
  }
}

export function validateSecretRef(secretRef: unknown): string {
  if (typeof secretRef !== "string") {
    throw new Error("secretRef must be a string.");
  }
  const trimmed = secretRef.trim();
  if (!SECRET_REF_PATTERN.test(trimmed) || trimmed.includes("..")) {
    throw new Error("Invalid secretRef format.");
  }
  return trimmed;
}

export interface SetSecretOptions {
  allowWeakFallback?: boolean;
}

export class EncryptedSecretStore {
  private readonly filePath: string;
  private readonly cipher: SecretCipher;
  private readonly fsOps: SecretStoreFsOps;
  private readonly platform: NodeJS.Platform;

  constructor(
    filePath: string,
    cipher: SecretCipher,
    options: EncryptedSecretStoreOptions = {}
  ) {
    this.filePath = filePath;
    this.cipher = cipher;
    this.platform = options.platform ?? process.platform;
    this.fsOps = {
      existsSync: fs.existsSync,
      readFileSync: fs.readFileSync,
      mkdirSync: fs.mkdirSync,
      openSync: fs.openSync,
      writeSync: fs.writeSync,
      fsyncSync: fs.fsyncSync,
      closeSync: fs.closeSync,
      copyFileSync: fs.copyFileSync,
      chmodSync: fs.chmodSync,
      renameSync: fs.renameSync,
      unlinkSync: fs.unlinkSync,
      ...(options.fsOps ?? {}),
    };
  }

  isEncryptionAvailable(): boolean {
    return typeof this.cipher.isEncryptionAvailable === "function"
      ? this.cipher.isEncryptionAvailable()
      : false;
  }

  async isEncryptionAvailableAsync(): Promise<boolean> {
    if (typeof this.cipher.isAsyncEncryptionAvailable === "function") {
      return await this.cipher.isAsyncEncryptionAvailable();
    }
    return this.isEncryptionAvailable();
  }

  getStorageBackendStatus(): SecretStorageBackendStatus {
    return this.formatBackendStatus(this.isEncryptionAvailable());
  }

  async getStorageBackendStatusAsync(): Promise<SecretStorageBackendStatus> {
    return this.formatBackendStatus(await this.isEncryptionAvailableAsync());
  }

  private formatBackendStatus(available: boolean): SecretStorageBackendStatus {
    const backend =
      typeof this.cipher.getSelectedStorageBackend === "function"
        ? this.cipher.getSelectedStorageBackend()
        : null;
    const isWeakFallback =
      this.platform === "linux" && (backend === "basic_text" || backend === "unknown");
    return {
      available,
      backend,
      isWeakFallback,
    };
  }

  private readRawMap(): Record<string, string> {
    if (!this.fsOps.existsSync(this.filePath)) {
      return {};
    }
    let parsed: Partial<EncryptedSecretFile>;
    try {
      parsed = JSON.parse(
        String(this.fsOps.readFileSync(this.filePath, "utf8"))
      ) as Partial<EncryptedSecretFile>;
    } catch (err) {
      throw new SecretStoreCorruptedError(
        `Encrypted secret store at '${this.filePath}' contains malformed JSON (${
          err instanceof Error ? err.message : String(err)
        }). Refusing to overwrite; restore from '${this.filePath}.bak' manually if needed.`
      );
    }

    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      parsed.version !== 1 ||
      !parsed.secrets ||
      typeof parsed.secrets !== "object" ||
      Array.isArray(parsed.secrets)
    ) {
      throw new SecretStoreCorruptedError(
        `Encrypted secret store at '${this.filePath}' has invalid schema; refusing to overwrite. Restore from '${this.filePath}.bak' manually if needed.`
      );
    }

    const clean: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed.secrets)) {
      if (typeof value !== "string") {
        throw new SecretStoreCorruptedError(
          `Encrypted secret store entry '${key}' is corrupted (non-string ciphertext).`
        );
      }
      if (value.length > 0) {
        clean[key] = value;
      }
    }
    return clean;
  }

  private renameWithRetry(srcPath: string, destPath: string): void {
    const delaysMs = [0, 10, 25, 50, 75];
    let lastError: unknown;
    for (let attempt = 0; attempt < delaysMs.length; attempt += 1) {
      if (delaysMs[attempt] > 0) {
        sleepSyncMs(delaysMs[attempt]);
      }
      try {
        this.fsOps.renameSync(srcPath, destPath);
        return;
      } catch (err) {
        lastError = err;
        const code = (err as NodeJS.ErrnoException | null)?.code ?? "";
        if (!TRANSIENT_RENAME_CODES.has(code) || attempt === delaysMs.length - 1) {
          throw err;
        }
      }
    }
    throw lastError;
  }

  private writeRawMap(secrets: Record<string, string>): void {
    const dir = path.dirname(this.filePath);
    this.fsOps.mkdirSync(dir, { recursive: true });
    const payload: EncryptedSecretFile = {
      version: 1,
      secrets,
    };
    const serialized = JSON.stringify(payload, null, 2);
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;

    let fd: number | null = null;
    try {
      fd = this.fsOps.openSync(tmpPath, "w", 0o600);
      const buf = Buffer.from(serialized, "utf8");
      let offset = 0;
      while (offset < buf.length) {
        offset += this.fsOps.writeSync(fd, buf, offset, buf.length - offset);
      }
      this.fsOps.fsyncSync(fd);
      this.fsOps.closeSync(fd);
      fd = null;

      if (this.fsOps.existsSync(this.filePath)) {
        const bakPath = `${this.filePath}.bak`;
        this.fsOps.copyFileSync(this.filePath, bakPath);
        if (this.platform !== "win32" && typeof this.fsOps.chmodSync === "function") {
          try {
            this.fsOps.chmodSync(bakPath, 0o600);
          } catch {
            // best-effort POSIX hardening; do not fail atomic save
          }
        }
      }
      this.renameWithRetry(tmpPath, this.filePath);
    } catch (err) {
      if (fd !== null) {
        try {
          this.fsOps.closeSync(fd);
        } catch {
          // ignore close error on failure
        }
      }
      try {
        if (this.fsOps.existsSync(tmpPath)) {
          this.fsOps.unlinkSync(tmpPath);
        }
      } catch {
        // ignore temp cleanup failure
      }
      throw err;
    }
  }

  private assertSafeBackendForWrite(options?: SetSecretOptions): void {
    const status = this.getStorageBackendStatus();
    if (status.isWeakFallback && !options?.allowWeakFallback) {
      throw new Error(
        `OS keychain backend '${status.backend}' provides weak plaintext-equivalent storage on Linux. Explicit user consent is required.`
      );
    }
  }

  private removeOrRefreshBackupAfterDelete(map: Record<string, string>): void {
    const bakPath = `${this.filePath}.bak`;
    if (!this.fsOps.existsSync(bakPath)) {
      return;
    }
    try {
      if (Object.keys(map).length === 0) {
        this.fsOps.unlinkSync(bakPath);
      } else {
        this.fsOps.copyFileSync(this.filePath, bakPath);
        if (this.platform !== "win32" && typeof this.fsOps.chmodSync === "function") {
          this.fsOps.chmodSync(bakPath, 0o600);
        }
      }
    } catch {
      // best-effort backup scrubbing; primary store already updated atomically
    }
  }

  setSecret(secretRef: string, plainText: string, options?: SetSecretOptions): void {
    const validRef = validateSecretRef(secretRef);
    if (typeof plainText !== "string" || plainText.trim().length === 0) {
      throw new Error("API key cannot be empty.");
    }
    if (!this.isEncryptionAvailable() || typeof this.cipher.encryptString !== "function") {
      throw new Error(
        "OS secure keychain encryption (Electron safeStorage) is unavailable on this machine. Use .env or shell environment variables instead."
      );
    }
    this.assertSafeBackendForWrite(options);

    const encrypted = this.cipher.encryptString(plainText.trim());
    const map = this.readRawMap();
    map[validRef] = encrypted.toString("base64");
    this.writeRawMap(map);
  }

  async setSecretAsync(
    secretRef: string,
    plainText: string,
    options?: SetSecretOptions
  ): Promise<void> {
    const validRef = validateSecretRef(secretRef);
    if (typeof plainText !== "string" || plainText.trim().length === 0) {
      throw new Error("API key cannot be empty.");
    }
    if (!(await this.isEncryptionAvailableAsync())) {
      throw new Error(
        "OS secure keychain encryption (Electron safeStorage) is unavailable on this machine. Use .env or shell environment variables instead."
      );
    }
    const status = await this.getStorageBackendStatusAsync();
    if (status.isWeakFallback && !options?.allowWeakFallback) {
      throw new Error(
        `OS keychain backend '${status.backend}' provides weak plaintext-equivalent storage on Linux. Explicit user consent is required.`
      );
    }
    let encrypted: Buffer;
    if (typeof this.cipher.encryptStringAsync === "function") {
      encrypted = await this.cipher.encryptStringAsync(plainText.trim());
    } else if (typeof this.cipher.encryptString === "function") {
      encrypted = this.cipher.encryptString(plainText.trim());
    } else {
      throw new Error("No safeStorage encryptString/encryptStringAsync implementation available.");
    }
    const map = this.readRawMap();
    map[validRef] = encrypted.toString("base64");
    this.writeRawMap(map);
  }

  deleteSecret(secretRef: string): boolean {
    const validRef = validateSecretRef(secretRef);
    const map = this.readRawMap();
    if (!(validRef in map)) {
      return false;
    }
    delete map[validRef];
    this.writeRawMap(map);
    this.removeOrRefreshBackupAfterDelete(map);
    return true;
  }

  loadAllSecrets(): Record<string, string> {
    if (!this.isEncryptionAvailable() || typeof this.cipher.decryptString !== "function") {
      return {};
    }
    const map = this.readRawMap();
    const decrypted: Record<string, string> = {};
    for (const [ref, b64] of Object.entries(map)) {
      try {
        validateSecretRef(ref);
        const plain = this.cipher.decryptString(Buffer.from(b64, "base64"));
        if (plain) {
          decrypted[ref] = plain;
        }
      } catch {
        // Ignore undecryptable per-key ciphertexts (e.g. rotated profile) without overwriting store
      }
    }
    return decrypted;
  }

  async loadAllSecretsAsync(): Promise<Record<string, string>> {
    if (!(await this.isEncryptionAvailableAsync())) {
      return {};
    }
    const map = this.readRawMap();
    const entries = Object.entries(map);
    if (entries.length === 0) {
      return {};
    }

    const results = await Promise.all(
      entries.map(async ([ref, b64]) => {
        try {
          validateSecretRef(ref);
          const buf = Buffer.from(b64, "base64");
          let plain = "";
          let reEncryptedB64: string | null = null;
          if (typeof this.cipher.decryptStringAsync === "function") {
            const res = await this.cipher.decryptStringAsync(buf);
            plain = res.result;
            if (res.shouldReEncrypt && plain && typeof this.cipher.encryptStringAsync === "function") {
              reEncryptedB64 = (await this.cipher.encryptStringAsync(plain)).toString("base64");
            }
          } else if (typeof this.cipher.decryptString === "function") {
            plain = this.cipher.decryptString(buf);
          }
          return { ref, plain, reEncryptedB64 };
        } catch {
          // Ignore undecryptable per-key ciphertexts (e.g. rotated profile) without overwriting store
          return null;
        }
      })
    );

    const decrypted: Record<string, string> = {};
    let needsRewrite = false;
    for (const item of results) {
      if (!item) continue;
      if (item.plain) {
        decrypted[item.ref] = item.plain;
      }
      if (item.reEncryptedB64 !== null) {
        map[item.ref] = item.reEncryptedB64;
        needsRewrite = true;
      }
    }
    if (needsRewrite) {
      this.writeRawMap(map);
    }
    return decrypted;
  }
}