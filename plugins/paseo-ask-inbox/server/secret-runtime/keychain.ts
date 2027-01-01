import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";

const SECURITY_BIN = "/usr/bin/security";
const KEYCHAIN_TIMEOUT_MS = 8_000;
const ENVELOPE_PREFIX = "paseo-sr-v1:";
const KEYCHAIN_ITEM_LABEL = "Paseo Unified Inbox Host Sudo Password";
const SAFE_KEYCHAIN_ARG_RE = /^[A-Za-z0-9._@-]{1,128}$/;

function resolveLoginKeychainPath(): string {
  const home = process.env.HOME?.trim() || homedir();
  const dbPath = join(home, "Library", "Keychains", "login.keychain-db");
  if (existsSync(dbPath)) return dbPath;
  const legacyPath = join(home, "Library", "Keychains", "login.keychain");
  if (existsSync(legacyPath)) return legacyPath;
  return dbPath;
}

function isKeychainNotFoundError(code: number, stderr: string): boolean {
  return code === 44 || /could not be found in the keychain/i.test(stderr);
}

export interface SecurityExecResult {
  readonly code: number;
  readonly stdout: Buffer;
  readonly stderr: string;
}

function keychainItemFound(result: SecurityExecResult): boolean {
  if (result.code === 0) return true;
  if (isKeychainLockedError(result.stderr)) {
    throw new Error("KEYCHAIN_LOCKED: macOS Login Keychain is locked on this host.");
  }
  if (isKeychainNotFoundError(result.code, result.stderr)) return false;
  throw new Error("KEYCHAIN_READ_FAILED: Check Login Keychain access and retry.");
}

export type SecurityRunner = (
  args: readonly string[],
  options?: { readonly stdin?: string; readonly timeoutMs?: number },
) => Promise<SecurityExecResult>;

function defaultSecurityRunner(
  args: readonly string[],
  options?: { readonly stdin?: string; readonly timeoutMs?: number },
): Promise<SecurityExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(SECURITY_BIN, [...args], {
      stdio: [options?.stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
      shell: false,
      env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME ?? "" },
    });
    const stdoutChunks: Buffer[] = [];
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill("SIGKILL");
      } catch {}
      reject(new Error("macOS Keychain operation timed out."));
    }, options?.timeoutMs ?? KEYCHAIN_TIMEOUT_MS);

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      if (stderr.length < 16_384) stderr += chunk;
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(stdoutChunks),
        stderr,
      });
    });
    if (options?.stdin !== undefined && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.write(options.stdin, "utf8");
      child.stdin.end();
    }
  });
}

function assertSafeKeychainArg(value: string, label: string): string {
  const trimmed = value.trim();
  if (!SAFE_KEYCHAIN_ARG_RE.test(trimmed)) {
    throw new Error(`Invalid Keychain ${label} identifier.`);
  }
  return trimmed;
}

function stripSingleTrailingLineBreak(raw: string): string {
  if (raw.endsWith("\r\n")) return raw.slice(0, -2);
  if (raw.endsWith("\n")) return raw.slice(0, -1);
  return raw;
}

/**
 * Wraps arbitrary UTF-8 secret bytes into a 100%-printable ASCII envelope so Apple's
 * `/usr/bin/security find-generic-password -w` never ambiguously switches to hex output.
 */
export function encodeKeychainEnvelope(secret: Buffer): string {
  return `${ENVELOPE_PREFIX}${secret.toString("base64")}`;
}

export function decodeKeychainEnvelope(rawStdout: Buffer): Buffer | null {
  if (!rawStdout || rawStdout.length === 0) return null;
  const line = stripSingleTrailingLineBreak(rawStdout.toString("utf8"));
  if (!line) return null;
  if (line.startsWith(ENVELOPE_PREFIX)) {
    const encoded = line.slice(ENVELOPE_PREFIX.length);
    if (!/^[A-Za-z0-9+/=]+$/.test(encoded)) {
      throw new Error("Stored Keychain envelope is malformed.");
    }
    const decoded = Buffer.from(encoded, "base64");
    if (decoded.length === 0 || decoded.toString("base64") !== encoded) {
      decoded.fill(0);
      throw new Error("Stored Keychain envelope failed integrity check.");
    }
    return decoded;
  }
  // Support legacy printable ASCII entries enrolled manually with `security add-generic-password`.
  return Buffer.from(line, "utf8");
}

function isKeychainLockedError(stderr: string): boolean {
  return /user interaction is not allowed|keychain is locked/i.test(stderr);
}

export class HostKeychainStore {
  private readonly platform: NodeJS.Platform;
  private readonly account: string;
  private readonly keychainPath: string;
  private readonly run: SecurityRunner;

  constructor(options?: {
    readonly platform?: NodeJS.Platform;
    readonly account?: string;
    readonly keychainPath?: string;
    readonly runner?: SecurityRunner;
  }) {
    this.platform = options?.platform ?? process.platform;
    this.account = options?.account ?? (process.env.USER || userInfo().username);
    this.keychainPath = options?.keychainPath ?? resolveLoginKeychainPath();
    this.run = options?.runner ?? defaultSecurityRunner;
  }

  get supported(): boolean {
    return this.platform === "darwin";
  }

  async hasPassword(service: string): Promise<boolean> {
    if (!this.supported) return false;
    const safeService = assertSafeKeychainArg(service, "service");
    const safeAccount = assertSafeKeychainArg(this.account, "account");
    const res = await this.run([
      "find-generic-password",
      "-a",
      safeAccount,
      "-s",
      safeService,
      this.keychainPath,
    ]);
    res.stdout.fill(0);
    return keychainItemFound(res);
  }

  async readPassword(service: string): Promise<Buffer | null> {
    if (!this.supported) return null;
    const safeService = assertSafeKeychainArg(service, "service");
    const safeAccount = assertSafeKeychainArg(this.account, "account");
    const res = await this.run([
      "find-generic-password",
      "-a",
      safeAccount,
      "-s",
      safeService,
      "-w",
      this.keychainPath,
    ]);
    try {
      if (!keychainItemFound(res)) return null;
      const value = decodeKeychainEnvelope(res.stdout);
      if (!value?.length) throw new Error("KEYCHAIN_READ_FAILED: Stored secret is empty. Replace the Keychain entry.");
      return value;
    } finally {
      res.stdout.fill(0);
    }
  }

  /**
   * Reads a pre-existing user-enrolled generic secret (such as `bws-access-token`) from the
   * user's macOS Login Keychain, checking the current OS account first and falling back to
   * service-only lookup when enrolled under a custom account label.
   */
  async readGenericSecret(service: string): Promise<Buffer | null> {
    if (!this.supported) return null;
    const direct = await this.readPassword(service);
    if (direct) return direct;
    const safeService = assertSafeKeychainArg(service, "service");
    const res = await this.run([
      "find-generic-password",
      "-s",
      safeService,
      "-w",
      this.keychainPath,
    ]);
    try {
      if (!keychainItemFound(res)) return null;
      const value = decodeKeychainEnvelope(res.stdout);
      if (!value?.length) throw new Error("KEYCHAIN_READ_FAILED: Stored secret is empty. Replace the Keychain entry.");
      return value;
    } finally {
      res.stdout.fill(0);
    }
  }

  async writePassword(service: string, secret: Buffer): Promise<void> {
    if (!this.supported) {
      throw new Error("Host Keychain storage is only supported on macOS.");
    }
    if (!secret || secret.length === 0) {
      throw new Error("Cannot store an empty password in Keychain.");
    }
    const safeService = assertSafeKeychainArg(service, "service");
    const safeAccount = assertSafeKeychainArg(this.account, "account");
    const envelope = encodeKeychainEnvelope(secret);
    const envelopeHex = Buffer.from(envelope, "ascii").toString("hex");
    // Pass via `security -i` stdin with `-X <hex>` so the password never appears in CLI argv.
    const escapedPath = JSON.stringify(this.keychainPath);
    const interactiveCmd = `add-generic-password -U -a ${safeAccount} -s ${safeService} -l "${KEYCHAIN_ITEM_LABEL}" -T ${SECURITY_BIN} -X ${envelopeHex} ${escapedPath}\n`;
    const writeRes = await this.run(["-i"], { stdin: interactiveCmd });
    writeRes.stdout.fill(0);
    if (writeRes.code !== 0) {
      if (isKeychainLockedError(writeRes.stderr)) {
        throw new Error("KEYCHAIN_LOCKED: unlock macOS Login Keychain on this host first.");
      }
      throw new Error("Failed to store password in macOS Login Keychain.");
    }
    // `security -i` can exit 0 even if an inner command failed; verify byte-for-byte readback.
    const readback = await this.readPassword(safeService);
    try {
      if (!readback || readback.length !== secret.length || !readback.equals(secret)) {
        throw new Error("Keychain write verification failed; stored value did not match.");
      }
    } finally {
      readback?.fill(0);
    }
  }

  async deletePassword(service: string): Promise<boolean> {
    if (!this.supported) return false;
    const safeService = assertSafeKeychainArg(service, "service");
    const safeAccount = assertSafeKeychainArg(this.account, "account");
    const res = await this.run([
      "delete-generic-password",
      "-a",
      safeAccount,
      "-s",
      safeService,
      this.keychainPath,
    ]);
    res.stdout.fill(0);
    if (res.code === 0) return true;
    if (isKeychainNotFoundError(res.code, res.stderr)) return false;
    if (isKeychainLockedError(res.stderr)) {
      throw new Error("KEYCHAIN_LOCKED: macOS Login Keychain is locked; could not clear entry.");
    }
    throw new Error("Failed to remove password from macOS Login Keychain.");
  }
}
