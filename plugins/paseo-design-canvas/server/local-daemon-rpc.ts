import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import WsClient from "ws";
import { resolvePaseoHome } from "./paths";

const DEFAULT_TIMEOUT_MS = 20_000;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export type LocalDaemonTarget =
  | { kind: "socket"; socketPath: string; serverId: string }
  | { kind: "loopback"; wsUrl: string; serverId: string; credential: string };

function isPidRunning(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Parses a local Unix socket endpoint from Paseo's `ownerEndpoint` field (`unix:///path` or `/path`). */
export function parseLocalSocketEndpoint(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let candidate = trimmed;
  if (candidate.startsWith("unix://")) candidate = candidate.slice("unix://".length);
  else if (candidate.startsWith("unix:")) candidate = candidate.slice("unix:".length);
  if (candidate.startsWith("~/")) candidate = path.join(os.homedir(), candidate.slice(2));
  if (!path.isAbsolute(candidate) || candidate.includes("\0")) return null;
  return candidate;
}

/**
 * Extracts a strict loopback host:port binding from a daemon listen string (skipping unix sockets
 * and non-loopback addresses). Only used as legacy fallback when no local IPC ownerEndpoint exists.
 */
export function parseLoopbackDaemonEndpoint(listen: unknown): string | null {
  if (typeof listen !== "string") return null;
  for (const part of listen.split(",")) {
    const match = /^(127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1?\]):(\d{1,5})$/i.exec(part.trim());
    if (!match) continue;
    const port = Number(match[2]);
    if (port < 1 || port > 65535) continue;
    return `${match[1]!.startsWith("[") ? "[::1]:" : "127.0.0.1:"}${port}`;
  }
  return null;
}

/**
 * Resolves the local Paseo daemon endpoint via `paseo.pid` (preferring local Unix IPC socket
 * `ownerEndpoint` / `worker-owner-endpoint.json`, with verified loopback fallback).
 * Never connects off-host or sends credentials to a non-loopback endpoint.
 */
export async function resolveLocalDaemonTarget(): Promise<LocalDaemonTarget> {
  const home = resolvePaseoHome();
  const readJson = async (name: string) =>
    JSON.parse(await readFile(path.join(home, name), "utf8")) as Record<string, unknown>;

  const lock = await readJson("paseo.pid");
  const serverId =
    typeof lock.serverId === "string" && lock.serverId.trim()
      ? lock.serverId.trim()
      : (await readFile(path.join(home, "server-id"), "utf8").catch(() => "")).trim();
  if (!serverId || !isPidRunning(lock.pid)) {
    throw new Error("No running local Paseo daemon owner found");
  }

  let rawOwner = lock.ownerEndpoint;
  if (!rawOwner && lock.listen) {
    const worker = await readJson("worker-owner-endpoint.json").catch(() => null);
    if (worker?.supervisorPid === lock.pid && worker?.serverId === serverId && isPidRunning(worker.pid)) {
      rawOwner = worker.ownerEndpoint;
    }
  }
  const socketPath = parseLocalSocketEndpoint(rawOwner);
  if (socketPath) {
    return { kind: "socket", socketPath, serverId };
  }

  const loopback = parseLoopbackDaemonEndpoint(lock.listen);
  if (loopback) {
    const credential = (await readFile(path.join(home, "local-credential"), "utf8").catch(() => "")).trim();
    if (/^[A-Za-z0-9_-]{43}$/.test(credential)) {
      const wsUrl = `ws://${loopback}/ws`;
      const verify = new URL(wsUrl);
      if (!LOOPBACK_HOSTS.has(verify.hostname.toLowerCase())) {
        throw new Error(`Refusing non-loopback endpoint: ${verify.hostname}`);
      }
      return { kind: "loopback", wsUrl, serverId, credential };
    }
  }
  throw new Error("Local Paseo daemon IPC endpoint unavailable");
}

export interface DaemonAgentRecord {
  id: string;
  workspaceId: string | null;
  cwd: string | null;
  title: string | null;
  provider: string;
  model: string | null;
  currentModeId: string | null;
  archivedAt: string | null;
  internal: boolean;
  background: boolean;
  persistence: {
    provider: string;
    sessionId: string;
    nativeHandle?: string;
    metadata?: Record<string, unknown>;
  } | null;
}

export interface DaemonFeatures {
  unarchiveAgent?: boolean;
  workspaceArchiveList?: boolean;
}

function openLocalSocket(target: LocalDaemonTarget): WsClient {
  if (target.kind === "socket") {
    return new WsClient("ws://localhost/ws", {
      createConnection: () => net.connect(target.socketPath),
    } as WsClient.ClientOptions);
  }
  return new WsClient(target.wsUrl);
}

/**
 * Runs a correlated request/response session over the local Paseo daemon IPC channel, verifying
 * `server_info.serverId` on handshake before issuing any command.
 */
async function runLocalDaemonSession<T>(
  action: (ctx: {
    send: (message: Record<string, unknown>) => void;
    features: DaemonFeatures;
    onMessage: (handler: (msg: Record<string, unknown>) => void) => void;
  }) => Promise<T>,
  options?: {
    timeoutMs?: number;
    resolveTarget?: () => Promise<LocalDaemonTarget>;
  },
): Promise<{ result: T; features: DaemonFeatures }> {
  const target = await (options?.resolveTarget ?? resolveLocalDaemonTarget)();
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const clientId = `paseo-design-canvas-${randomUUID()}`;

  return new Promise<{ result: T; features: DaemonFeatures }>((resolve, reject) => {
    let settled = false;
    let ready = false;
    let features: DaemonFeatures = {};
    let handler: ((msg: Record<string, unknown>) => void) | null = null;
    const ws = openLocalSocket(target);

    const finish = (err: Error | null, value?: { result: T; features: DaemonFeatures }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        // ignore close errors
      }
      if (err) reject(err);
      else resolve(value!);
    };

    const timer = setTimeout(() => {
      finish(new Error("Timed out communicating with local Paseo daemon"));
    }, timeoutMs);

    ws.on("open", () => {
      ws.send(
        JSON.stringify({
          type: "hello",
          clientId,
          clientType: "cli",
          protocolVersion: 1,
          appVersion: "0.22.0",
          capabilities: {},
          ...(target.kind === "loopback"
            ? { auth: { kind: "localCredential", token: target.credential } }
            : {}),
        }),
      );
    });

    ws.on("error", (err) => {
      finish(new Error(`Local Paseo daemon WebSocket error: ${err instanceof Error ? err.message : String(err)}`));
    });

    ws.on("close", (code, reason) => {
      if (!settled) {
        finish(new Error(`Local Paseo daemon socket closed (${code} ${reason.toString() || "unexpected"})`));
      }
    });

    ws.on("message", (data) => {
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(String(data)) as Record<string, unknown>;
      } catch {
        return;
      }
      if (frame.type === "error") {
        const msg = typeof frame.message === "string" ? frame.message : "Daemon rejected request";
        finish(new Error(msg));
        return;
      }
      if (frame.type !== "session") return;
      const inner = frame.message ?? frame.payload;
      if (!inner || typeof inner !== "object") return;
      const msg = inner as Record<string, unknown>;

      // Handshake server_info arrives as `{ type: "status", payload: { status: "server_info", serverId, features } }`.
      if (!ready && msg.type === "status" && msg.payload && typeof msg.payload === "object") {
        const statusPayload = msg.payload as Record<string, unknown>;
        if (statusPayload.status === "server_info") {
          if (statusPayload.serverId !== target.serverId) {
            finish(new Error("Local Paseo daemon serverId mismatch"));
            return;
          }
          ready = true;
          if (statusPayload.features && typeof statusPayload.features === "object") {
            features = statusPayload.features as DaemonFeatures;
          }
          void action({
            features,
            send: (message) => ws.send(JSON.stringify({ type: "session", message })),
            onMessage: (fn) => {
              handler = fn;
            },
          })
            .then((result) => finish(null, { result, features }))
            .catch((error) => finish(error instanceof Error ? error : new Error(String(error))));
          return;
        }
      }

      if (ready) handler?.(msg);
    });
  });
}

function mapSnapshot(raw: unknown): DaemonAgentRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id : null;
  const provider = typeof obj.provider === "string" ? obj.provider : null;
  if (!id || !provider) return null;
  const persistence =
    obj.persistence && typeof obj.persistence === "object"
      ? (obj.persistence as DaemonAgentRecord["persistence"])
      : null;
  return {
    id,
    workspaceId: typeof obj.workspaceId === "string" ? obj.workspaceId : null,
    cwd: typeof obj.cwd === "string" ? obj.cwd : null,
    title: typeof obj.title === "string" ? obj.title : null,
    provider,
    model: typeof obj.model === "string" ? obj.model : null,
    currentModeId: typeof obj.currentModeId === "string" ? obj.currentModeId : null,
    archivedAt: typeof obj.archivedAt === "string" ? obj.archivedAt : null,
    internal: Boolean(obj.internal),
    background: Boolean(obj.background),
    persistence,
  };
}

/**
 * Fetches an agent snapshot (including archived agents & persistence handle) via `fetch_agent_request`.
 * Returns `{ agent: null }` ONLY when the daemon confirms the agent does not exist; connection or
 * timeout errors propagate.
 */
export async function fetchLocalAgentRecord(
  agentId: string,
  options?: { resolveTarget?: () => Promise<LocalDaemonTarget> },
): Promise<{ agent: DaemonAgentRecord | null; features: DaemonFeatures }> {
  const { result, features } = await runLocalDaemonSession<DaemonAgentRecord | null>(
    ({ send, onMessage }) =>
      new Promise((resolve, reject) => {
        const requestId = randomUUID();
        onMessage((msg) => {
          if (msg.type !== "fetch_agent_response" || !msg.payload || typeof msg.payload !== "object") return;
          const payload = msg.payload as Record<string, unknown>;
          if (payload.requestId !== requestId) return;
          if (typeof payload.error === "string" && payload.error) {
            if (/not found/i.test(payload.error)) resolve(null);
            else reject(new Error(payload.error));
            return;
          }
          resolve(mapSnapshot(payload.agent));
        });
        send({ type: "fetch_agent_request", requestId, agentId });
      }),
    options,
  );
  return { agent: result, features };
}

/** Restores an archived workspace on the local daemon via `workspace.recovery.restore.request`. */
export async function restoreLocalWorkspace(
  workspaceId: string,
  options?: { resolveTarget?: () => Promise<LocalDaemonTarget> },
): Promise<void> {
  await runLocalDaemonSession<void>(
    ({ send, onMessage }) =>
      new Promise((resolve, reject) => {
        const requestId = randomUUID();
        onMessage((msg) => {
          if (msg.type !== "workspace.recovery.restore.response" || !msg.payload || typeof msg.payload !== "object") return;
          const payload = msg.payload as Record<string, unknown>;
          if (payload.requestId !== requestId) return;
          if (payload.accepted !== true || (typeof payload.error === "string" && payload.error)) {
            reject(new Error(typeof payload.error === "string" ? payload.error : "Workspace restore was rejected"));
            return;
          }
          resolve();
        });
        send({ type: "workspace.recovery.restore.request", requestId, workspaceId });
      }),
    { timeoutMs: 30_000, ...options },
  );
}

/**
 * Restores an archived agent aligned with Paseo v0.22.0 / v0.23+ wire codecs:
 * - Uses `agent.unarchive.request` -> `agent.unarchive.response` (`payload.requestId`) when supported.
 * - Otherwise uses `resume_agent_request` -> `status` with `payload.status === "agent_resumed"` or
 *   `"agent_create_failed"` matching `payload.requestId`.
 * On timeout, reconciles against live daemon state before failing so a late success is not duplicated.
 */
export async function unarchiveOrResumeLocalAgent(
  input: {
    agentId: string;
    workspaceId: string;
    cwd: string;
    persistence: DaemonAgentRecord["persistence"];
    labels: Record<string, string>;
  },
  options?: { resolveTarget?: () => Promise<LocalDaemonTarget> },
): Promise<{ agentId: string; restoredInPlace: boolean }> {
  try {
    const { result } = await runLocalDaemonSession<{ agentId: string; restoredInPlace: boolean }>(
      ({ send, features, onMessage }) =>
        new Promise((resolve, reject) => {
          const requestId = randomUUID();
          if (features.unarchiveAgent === true) {
            onMessage((msg) => {
              if (msg.type !== "agent.unarchive.response" || !msg.payload || typeof msg.payload !== "object") return;
              const payload = msg.payload as Record<string, unknown>;
              if (payload.requestId !== requestId) return;
              if (typeof payload.error === "string" && payload.error) {
                reject(new Error(payload.error));
                return;
              }
              resolve({ agentId: input.agentId, restoredInPlace: true });
            });
            send({ type: "agent.unarchive.request", requestId, agentId: input.agentId });
            return;
          }

          if (!input.persistence) {
            reject(
              new Error(
                "This Paseo host does not support in-place unarchive and the archived session has no resumable provider handle. Please start a new session instead.",
              ),
            );
            return;
          }

          onMessage((msg) => {
            if (msg.type !== "status" || !msg.payload || typeof msg.payload !== "object") return;
            const payload = msg.payload as Record<string, unknown>;
            if (payload.requestId !== requestId) return;
            if (payload.status === "agent_create_failed") {
              reject(new Error(typeof payload.error === "string" ? payload.error : "Failed to resume archived session"));
              return;
            }
            if (payload.status === "agent_resumed") {
              const resumed = mapSnapshot(payload.agent);
              if (!resumed) {
                reject(new Error("Daemon returned agent_resumed without a valid agent snapshot"));
                return;
              }
              // Attach design-canvas label best-effort via update_agent_request before returning.
              if (Object.keys(input.labels).length > 0) {
                send({
                  type: "update_agent_request",
                  requestId: randomUUID(),
                  agentId: resumed.id,
                  labels: input.labels,
                });
              }
              resolve({ agentId: resumed.id, restoredInPlace: false });
            }
          });
          send({
            type: "resume_agent_request",
            requestId,
            handle: input.persistence,
            overrides: { cwd: input.cwd },
          });
        }),
      { timeoutMs: 30_000, ...options },
    );
    return result;
  } catch (error) {
    if (/timed out/i.test(error instanceof Error ? error.message : String(error))) {
      try {
        const rechecked = await fetchLocalAgentRecord(input.agentId, options);
        if (rechecked.agent && !rechecked.agent.archivedAt) {
          return { agentId: rechecked.agent.id, restoredInPlace: true };
        }
      } catch {
        // Reconcile probe failed; fall through to original timeout error.
      }
    }
    throw error;
  }
}
