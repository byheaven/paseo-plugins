import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { resolvePaseoHome } from "./paths";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const DEFAULT_TIMEOUT_MS = 15_000;

export function parseLoopbackDaemonWsUrl(listen: string): string {
  const parts = listen
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  for (const part of parts) {
    if (
      part.startsWith("/") ||
      part.startsWith("~") ||
      part.startsWith("unix:") ||
      part.startsWith("\\\\.\\")
    ) {
      continue;
    }
    const candidate = /^wss?:\/\//i.test(part) ? part : `ws://${part}/ws`;
    let parsed: URL;
    try {
      parsed = new URL(candidate);
    } catch {
      continue;
    }
    if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") continue;
    if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) continue;
    if (!parsed.port || !/^\d+$/.test(parsed.port)) continue;
    return `${parsed.protocol}//${parsed.host}${parsed.pathname === "/" ? "/ws" : parsed.pathname}`;
  }
  return "ws://127.0.0.1:6767/ws";
}

export async function resolveLocalDaemonTarget(): Promise<{ wsUrl: string; credential: string }> {
  const home = resolvePaseoHome();
  const [rawCred, rawConfig] = await Promise.all([
    readFile(path.join(home, "local-credential"), "utf8"),
    readFile(path.join(home, "config.json"), "utf8").catch(() => "{}"),
  ]);
  const credential = rawCred.trim();
  if (!credential) throw new Error("Local daemon credential missing");

  let listen = "";
  try {
    const parsed = JSON.parse(rawConfig.replace(/^\uFEFF/, "")) as { daemon?: { listen?: unknown } };
    if (typeof parsed.daemon?.listen === "string") listen = parsed.daemon.listen;
  } catch {
    // Fallback to default loopback endpoint when config.json cannot be parsed.
  }

  const wsUrl = parseLoopbackDaemonWsUrl(listen);
  const verify = new URL(wsUrl);
  if (!LOOPBACK_HOSTS.has(verify.hostname.toLowerCase())) {
    throw new Error(`Refusing to send local daemon credential to non-loopback host ${verify.hostname}`);
  }
  return { wsUrl, credential };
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

interface LocalSessionResult<T> {
  result: T;
  features: DaemonFeatures;
}

async function runLocalDaemonSession<T>(
  action: (ctx: {
    send: (payload: Record<string, unknown>) => void;
    features: DaemonFeatures;
    onMessage: (handler: (msg: Record<string, unknown>) => void) => void;
  }) => Promise<T>,
  options?: {
    timeoutMs?: number;
    resolveTarget?: () => Promise<{ wsUrl: string; credential: string }>;
  },
): Promise<LocalSessionResult<T>> {
  const { wsUrl, credential } = await (options?.resolveTarget ?? resolveLocalDaemonTarget)();
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const clientId = `paseo-design-canvas-${randomUUID()}`;

  return new Promise<LocalSessionResult<T>>((resolve, reject) => {
    let settled = false;
    let ready = false;
    let features: DaemonFeatures = {};
    let handler: ((msg: Record<string, unknown>) => void) | null = null;
    const ws = new WebSocket(wsUrl);

    const finish = (err: Error | null, value?: LocalSessionResult<T>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        // ignore close errors
      }
      if (err) reject(err);
      else resolve(value as LocalSessionResult<T>);
    };

    const timer = setTimeout(() => {
      finish(new Error("Timed out communicating with local Paseo daemon"));
    }, timeoutMs);

    ws.addEventListener("open", () => {
      ws.send(
        JSON.stringify({
          type: "hello",
          clientId,
          clientType: "cli",
          version: "0.22.0",
          localCredential: credential,
        }),
      );
    });

    ws.addEventListener("error", () => {
      finish(new Error(`Local daemon WebSocket error (${wsUrl})`));
    });

    ws.addEventListener("close", (ev) => {
      if (!settled) {
        finish(new Error(`Local daemon socket closed (${ev.code} ${ev.reason || "unexpected"})`));
      }
    });

    ws.addEventListener("message", (ev) => {
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(String(ev.data)) as Record<string, unknown>;
      } catch {
        return;
      }
      if (frame.type === "error") {
        const msg = typeof frame.message === "string" ? frame.message : "Daemon rejected request";
        finish(new Error(msg));
        return;
      }
      if (frame.type !== "session" || !frame.payload || typeof frame.payload !== "object") return;
      const payload = frame.payload as Record<string, unknown>;
      if (!ready && payload.type === "server_info") {
        ready = true;
        if (payload.features && typeof payload.features === "object") {
          features = payload.features as DaemonFeatures;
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
      handler?.(payload);
    });
  });
}

function parseAgentRecord(raw: unknown): DaemonAgentRecord | null {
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
    persistence,
  };
}

/** Fetches an agent snapshot (including archived agents & persistence handle) over loopback WS. */
export async function fetchLocalAgentRecord(
  agentId: string,
  options?: { resolveTarget?: () => Promise<{ wsUrl: string; credential: string }> },
): Promise<{ agent: DaemonAgentRecord | null; features: DaemonFeatures }> {
  const { result, features } = await runLocalDaemonSession<DaemonAgentRecord | null>(
    ({ send, onMessage }) =>
      new Promise((resolve, reject) => {
        const requestId = randomUUID();
        onMessage((msg) => {
          if (msg.type === "refresh_agent_response" && msg.requestId === requestId) {
            if (typeof msg.error === "string" && msg.error) {
              if (/not found/i.test(msg.error)) resolve(null);
              else reject(new Error(msg.error));
              return;
            }
            resolve(parseAgentRecord(msg.agent));
            return;
          }
          if (msg.type === "status" && msg.requestId === requestId && msg.agent) {
            resolve(parseAgentRecord(msg.agent));
          }
        });
        send({ type: "refresh_agent_request", requestId, agentId });
      }),
    options,
  );
  return { agent: result, features };
}

/** Restores an archived workspace on the local daemon via workspace.recovery.restore.request. */
export async function restoreLocalWorkspace(
  workspaceId: string,
  options?: { resolveTarget?: () => Promise<{ wsUrl: string; credential: string }> },
): Promise<void> {
  await runLocalDaemonSession<void>(
    ({ send, onMessage }) =>
      new Promise((resolve, reject) => {
        const requestId = randomUUID();
        onMessage((msg) => {
          if (msg.type === "workspace.recovery.restore.response" && msg.requestId === requestId) {
            if (msg.accepted === false || typeof msg.error === "string") {
              reject(new Error(typeof msg.error === "string" ? msg.error : "Workspace restore was rejected"));
              return;
            }
            resolve();
          }
        });
        send({ type: "workspace.recovery.restore.request", requestId, workspaceId });
      }),
    { timeoutMs: 25_000, ...options },
  );
}

/**
 * Restores an archived agent: uses native `agent.unarchive.request` when the host advertises
 * `features.unarchiveAgent`, otherwise falls back to `resume_agent_request` with the agent's
 * saved persistence handle so the original provider conversation history continues cleanly.
 */
export async function unarchiveOrResumeLocalAgent(
  input: {
    agentId: string;
    workspaceId: string;
    cwd: string;
    persistence: DaemonAgentRecord["persistence"];
    labels: Record<string, string>;
  },
  options?: { resolveTarget?: () => Promise<{ wsUrl: string; credential: string }> },
): Promise<{ agentId: string; restoredInPlace: boolean }> {
  const { result } = await runLocalDaemonSession<{ agentId: string; restoredInPlace: boolean }>(
    ({ send, features, onMessage }) =>
      new Promise((resolve, reject) => {
        const requestId = randomUUID();
        if (features.unarchiveAgent === true) {
          onMessage((msg) => {
            if (msg.type === "agent.unarchive.response" && msg.requestId === requestId) {
              if (typeof msg.error === "string" && msg.error) {
                reject(new Error(msg.error));
                return;
              }
              resolve({ agentId: input.agentId, restoredInPlace: true });
            }
          });
          send({ type: "agent.unarchive.request", requestId, agentId: input.agentId });
          return;
        }

        if (!input.persistence) {
          reject(
            new Error(
              "This Paseo host does not yet support in-place unarchive and the archived session has no resumable provider handle. Please start a new session instead.",
            ),
          );
          return;
        }

        onMessage((msg) => {
          if (msg.type === "status" && msg.requestId === requestId) {
            const payload = msg.payload && typeof msg.payload === "object" ? (msg.payload as Record<string, unknown>) : msg;
            if (typeof payload.error === "string" && payload.error) {
              reject(new Error(payload.error));
              return;
            }
            const resumed = parseAgentRecord(payload.agent ?? msg.agent);
            if (resumed) {
              resolve({ agentId: resumed.id, restoredInPlace: false });
              return;
            }
          }
          if (msg.type === "agent_create_failed" && msg.requestId === requestId) {
            reject(new Error(typeof msg.error === "string" ? msg.error : "Failed to resume archived session"));
          }
        });
        send({
          type: "resume_agent_request",
          requestId,
          handle: input.persistence,
          overrides: {
            cwd: input.cwd,
            workspaceId: input.workspaceId,
            labels: input.labels,
          },
        });
      }),
    { timeoutMs: 25_000, ...options },
  );
  return result;
}
