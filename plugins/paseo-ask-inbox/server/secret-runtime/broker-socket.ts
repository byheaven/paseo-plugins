import { createHash, randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, rm, unlink } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const MAX_REQUEST_BYTES = 32 * 1024;
const MACOS_MAX_SUN_PATH_BYTES = 100;

export interface AskpassBrokerRequest {
  readonly op: "askpass";
  readonly sessionToken: string;
  readonly nonce: string;
  readonly prompt: string;
  readonly commandArgs: readonly string[];
  readonly parentArgs?: string;
  readonly cwd: string;
  readonly pid: number;
  readonly ppid: number;
}

export type AskpassBrokerResponse =
  | {
      readonly ok: true;
      readonly passwordB64: string;
      readonly clearSudoTimestamp: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly message: string;
    };

export interface SecretBrokerSocketOptions {
  readonly paseoHome: string;
  readonly onAskpass: (
    req: AskpassBrokerRequest,
    signal: AbortSignal,
  ) => Promise<AskpassBrokerResponse>;
}

export function resolveBrokerSocketPath(paseoHome: string): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const hash = createHash("sha256")
    .update(`${paseoHome}:${process.pid}:${randomBytes(6).toString("hex")}`)
    .digest("hex")
    .slice(0, 12);
  const candidate = join(tmpdir(), `paseo-sr-${uid}-${hash}`, "b.sock");
  if (Buffer.byteLength(candidate, "utf8") <= MACOS_MAX_SUN_PATH_BYTES) {
    return candidate;
  }
  return join("/tmp", `psr-${uid}-${hash.slice(0, 8)}`, "b.sock");
}

async function ensurePrivateSocketDir(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true, mode: 0o700 });
  const st = await lstat(dirPath);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Refusing non-directory or symlink socket directory: ${dirPath}`);
  }
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
    throw new Error(`Socket directory is not owned by current user: ${dirPath}`);
  }
  if ((st.mode & 0o777) !== 0o700) {
    await chmod(dirPath, 0o700);
  }
}

function parseAskpassRequest(raw: unknown): AskpassBrokerRequest | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.op !== "askpass") return null;
  if (typeof r.sessionToken !== "string" || r.sessionToken.length < 16 || r.sessionToken.length > 256) {
    return null;
  }
  if (typeof r.nonce !== "string" || r.nonce.length < 8 || r.nonce.length > 128) return null;
  const prompt = typeof r.prompt === "string" ? r.prompt.slice(0, 256) : "Password:";
  const commandArgs = Array.isArray(r.commandArgs)
    ? r.commandArgs
        .filter((item): item is string => typeof item === "string")
        .slice(0, 64)
        .map((item) => item.slice(0, 256))
    : [];
  const parentArgs =
    typeof r.parentArgs === "string" && r.parentArgs.trim()
      ? r.parentArgs.trim().slice(0, 800)
      : undefined;
  const cwd = typeof r.cwd === "string" ? r.cwd.slice(0, 512) : "";
  const pid = typeof r.pid === "number" && Number.isInteger(r.pid) ? r.pid : 0;
  const ppid = typeof r.ppid === "number" && Number.isInteger(r.ppid) ? r.ppid : 0;
  return {
    op: "askpass",
    sessionToken: r.sessionToken,
    nonce: r.nonce,
    prompt,
    commandArgs,
    ...(parentArgs ? { parentArgs } : {}),
    cwd,
    pid,
    ppid,
  };
}

export class SecretBrokerSocketServer {
  private readonly options: SecretBrokerSocketOptions;
  private server: net.Server | null = null;
  private socketPath: string | null = null;
  private startPromise: Promise<string> | null = null;
  private readonly activeSockets = new Set<net.Socket>();
  private disposed = false;

  constructor(options: SecretBrokerSocketOptions) {
    this.options = options;
  }

  getSocketPath(): string | null {
    return this.socketPath;
  }

  async ensureStarted(): Promise<string> {
    if (this.disposed) {
      throw new Error("Secret broker socket server has been disposed.");
    }
    if (this.socketPath && this.server?.listening) {
      return this.socketPath;
    }
    if (this.startPromise) {
      return this.startPromise;
    }
    this.startPromise = this.startInternal().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async startInternal(): Promise<string> {
    if (process.platform === "win32") {
      throw new Error("Unix domain secret broker socket is not supported on Windows.");
    }
    const targetPath = resolveBrokerSocketPath(this.options.paseoHome);
    const dir = dirname(targetPath);
    await ensurePrivateSocketDir(dir);
    await unlink(targetPath).catch(() => {});

    const server = net.createServer((socket) => {
      this.activeSockets.add(socket);
      const abortController = new AbortController();
      let buf = "";
      let handled = false;

      const reply = (payload: AskpassBrokerResponse) => {
        if (!socket.destroyed && socket.writable) {
          try {
            socket.end(`${JSON.stringify(payload)}\n`);
          } catch {}
        }
      };

      const abort = () => {
        if (!abortController.signal.aborted) {
          abortController.abort();
        }
      };

      socket.setEncoding("utf8");
      socket.on("close", () => {
        this.activeSockets.delete(socket);
        abort();
      });
      socket.on("error", () => {
        this.activeSockets.delete(socket);
        abort();
      });
      socket.on("data", (chunk: string) => {
        if (handled) return;
        buf += chunk;
        if (buf.length > MAX_REQUEST_BYTES) {
          handled = true;
          reply({ ok: false, reason: "payload_too_large", message: "Request too large." });
          return;
        }
        const newlineIndex = buf.indexOf("\n");
        if (newlineIndex === -1) return;
        handled = true;
        const line = buf.slice(0, newlineIndex).trim();
        buf = "";
        let parsed: AskpassBrokerRequest | null = null;
        try {
          parsed = parseAskpassRequest(JSON.parse(line));
        } catch {
          parsed = null;
        }
        if (!parsed) {
          reply({ ok: false, reason: "invalid_request", message: "Invalid askpass request." });
          return;
        }
        void this.options
          .onAskpass(parsed, abortController.signal)
          .then((response) => {
            if (!abortController.signal.aborted) {
              reply(response);
            }
          })
          .catch(() => {
            if (!abortController.signal.aborted) {
              reply({ ok: false, reason: "error", message: "Authorization failed." });
            }
          });
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(targetPath, () => {
        server.off("error", reject);
        resolve();
      });
    });
    await chmod(targetPath, 0o600);
    this.server = server;
    this.socketPath = targetPath;
    return targetPath;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const socket of this.activeSockets) {
      try {
        socket.destroy();
      } catch {}
    }
    this.activeSockets.clear();
    const server = this.server;
    const sockPath = this.socketPath;
    this.server = null;
    this.socketPath = null;
    if (server) {
      await new Promise<void>((resolve) => {
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
      });
    }
    if (sockPath) {
      await unlink(sockPath).catch(() => {});
      await rm(dirname(sockPath), { recursive: true, force: true }).catch(() => {});
    }
  }
}
