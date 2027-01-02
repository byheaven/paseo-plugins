import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginAccount, PluginCallOrigin, PluginHandlerContext } from "@getpaseo/plugin/server";

type ServerPaseo = PluginHandlerContext["paseo"];
type RemoteHostClient = Awaited<ReturnType<ServerPaseo["hosts"]["client"]>>;
type Obj = Record<string, unknown>;

export const PROJECTLESS_CLIENT_CAPABILITIES = {
  projectless_workspaces: true,
  workspace_archive_warnings: true,
} as const;

export const OWNER_DAEMON_PERMISSIONS = [
  "daemon.read",
  "daemon.manage",
  "tunnel.manage",
  "access.manage",
  "workspace.read",
  "workspace.write",
  "workspace.manage",
  "automation.manage",
  "hub.execute",
] as const;

const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
const WORKER_ENTRY_RE = /(?:^|[/\\])plugin-process\.(?:js|ts|mjs|cjs)$/;

export interface LocalOwnerSocketTarget {
  readonly endpoint: string;
  readonly serverId: string;
}

export interface RemoteProjectlessConnectParams {
  readonly pluginId: string;
  readonly target: LocalOwnerSocketTarget;
  readonly remoteServerId: string;
  readonly expectedLocalServerId: string;
  readonly timeoutMs: number;
}

export interface RemoteProjectlessHostsOptions {
  readonly pluginId: string;
  readonly hostServerId?: string;
  readonly enabled?: boolean;
  readonly paseoHome?: string;
  readonly connectTimeoutMs?: number;
  readonly resolveTarget?: () => Promise<LocalOwnerSocketTarget>;
  readonly connectRemote?: (params: RemoteProjectlessConnectParams) => Promise<RemoteHostClient>;
}

export interface ProjectlessRemoteHosts {
  readonly isEnabled: () => boolean;
  /** Patches only remote `hosts.client(serverId)` calls; local operations stay on native `paseo`. */
  readonly wrapPaseo: (paseo: ServerPaseo) => ServerPaseo;
  /**
   * Grants remote projectless `hosts.client(serverId)` ONLY to verified owner-grade callers while
   * keeping all local calls on caller-scoped `ctx.paseo`. Non-owners stay on raw `ctx.paseo`.
   */
  readonly wrapCallerPaseo: (
    ctx: Pick<PluginHandlerContext, "paseo"> & {
      readonly account?: PluginAccount;
      readonly origin?: PluginCallOrigin;
    },
  ) => ServerPaseo;
  readonly dispose: () => Promise<void>;
}

function hasExplicitScopeMetadata(meta: unknown): boolean {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return false;
  const obj = meta as Obj;
  for (const key of ["scope", "sessionScope", "restrictedScope"]) {
    const val = obj[key];
    if (val !== undefined && val !== null && val !== false && val !== "") return true;
  }
  return false;
}

export function hasOwnerGradeAccount(
  account: Pick<PluginAccount, "id" | "service" | "permissions" | "metadata"> | Pick<PluginAccount, "permissions"> | null | undefined,
  origin?: Pick<PluginCallOrigin, "agentId" | "scheduleId" | "sessionMetadata"> | null,
): boolean {
  if (!account || !Array.isArray(account.permissions)) return false;
  if (!OWNER_DAEMON_PERMISSIONS.every((perm) => account.permissions.includes(perm))) return false;
  const full = account as Partial<Pick<PluginAccount, "id" | "service" | "metadata">>;
  if (full.service === true && !(typeof full.id === "string" && full.id.startsWith("plugin:"))) {
    return false;
  }
  if (origin?.agentId || origin?.scheduleId) return false;
  if (hasExplicitScopeMetadata(full.metadata) || hasExplicitScopeMetadata(origin?.sessionMetadata)) {
    return false;
  }
  return true;
}

function defaultPaseoHome(): string {
  return process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo");
}

function isProcessRunning(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function isLivePluginWorkerRuntime(): boolean {
  if (typeof process === "undefined" || typeof (globalThis as { Bun?: unknown }).Bun !== "undefined") return false;
  if (process.env.NODE_ENV === "test" || typeof process.send !== "function" || process.connected !== true) return false;
  return WORKER_ENTRY_RE.test(typeof process.argv?.[1] === "string" ? process.argv[1] : "");
}

export async function resolveLocalOwnerSocket(
  paseoHome = defaultPaseoHome(),
  parseTarget?: (endpoint: string) => { kind: string; socketPath?: string; offer?: unknown },
): Promise<LocalOwnerSocketTarget> {
  const readJson = async (name: string) => JSON.parse(await readFile(join(paseoHome, name), "utf8")) as Obj;
  const lock = await readJson("paseo.pid");
  const serverId =
    (typeof lock.serverId === "string" && lock.serverId.trim()) ||
    (await readFile(join(paseoHome, "server-id"), "utf8").catch(() => "")).trim();
  if (!serverId || !isProcessRunning(lock.pid)) {
    throw new Error("No running local Paseo owner for cross-host projectless client");
  }

  let endpoint = lock.ownerEndpoint;
  if (!endpoint && lock.listen) {
    try {
      const worker = await readJson("worker-owner-endpoint.json");
      if (worker?.supervisorPid === lock.pid && worker.serverId === serverId && isProcessRunning(worker.pid)) {
        endpoint = worker.ownerEndpoint;
      }
    } catch {
      // Missing or unreadable sidecar falls through to unavailable error below.
    }
  }
  if (typeof endpoint !== "string" || !endpoint.trim()) {
    throw new Error("Local Paseo owner IPC socket unavailable");
  }
  const validate = parseTarget ?? (await import("@getpaseo/client/node")).parseHostTarget;
  const parsed = validate(endpoint);
  if (parsed.kind !== "socket" || !parsed.socketPath || parsed.offer) {
    throw new Error("Cross-host projectless client requires a local IPC socket");
  }
  return { endpoint, serverId };
}

async function withTimeout<T>(work: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// @getpaseo/client@0.23.3 hosts.client() hardcodes SDK_CLIENT_CAPABILITIES (which omits
// projectless_workspaces). Open a routed channel carrying PROJECTLESS_CLIENT_CAPABILITIES
// only for remote hosts; local server.paseo and ctx.paseo are natively projectless in v0.23.3.
async function defaultConnectRemoteProjectlessClient(
  params: RemoteProjectlessConnectParams,
): Promise<RemoteHostClient> {
  const [{ createPaseoApi }, { createHostClient, createHostChannelTransport }] = await Promise.all([
    import("@getpaseo/client"),
    import("@getpaseo/client/node"),
  ]);
  const localClient = createHostClient(params.target.endpoint, {
    clientId: `paseo-remote:${params.pluginId}:${randomUUID()}`,
    clientType: "cli",
    capabilities: { ...PROJECTLESS_CLIENT_CAPABILITIES },
    reconnect: { enabled: false },
    connectTimeoutMs: params.timeoutMs,
    livenessHeartbeat: false,
  });

  let remoteApi: ReturnType<typeof createPaseoApi> | null = null;
  let remoteClient: ReturnType<typeof createHostClient> | null = null;
  let routeId: string | null = null;
  let closing: Promise<void> | null = null;

  const closeAll = () => {
    if (closing) return closing;
    closing = (async () => {
      try { await remoteApi?.dispose(); } catch {}
      if (remoteClient) {
        await remoteClient.close().catch(() => {});
      } else if (routeId) {
        try { localClient.closeHostRoute(routeId); } catch {}
      }
      await localClient.close().catch(() => {});
    })();
    return closing;
  };

  try {
    await withTimeout(localClient.connect(), params.timeoutMs, "Local Paseo connect for remote host");
    const localInfo = localClient.getLastServerInfoMessage();
    if (!localInfo?.serverId || localInfo.serverId !== params.target.serverId || localInfo.serverId !== params.expectedLocalServerId) {
      throw new Error("Host serverId mismatch between plugin session and local IPC socket");
    }
    localClient.requireConnectedHosts();

    const scopeId = `paseo-remote:${params.pluginId}:${randomUUID()}`;
    try {
      routeId = await withTimeout(
        localClient.openHostRoute(params.remoteServerId, scopeId),
        params.timeoutMs,
        `Open routed host channel (${params.remoteServerId})`,
      );
    } catch (error) {
      try { localClient.cancelHostRoute(scopeId); } catch {}
      throw error;
    }

    const frameCodecs = localClient.getFrameCodecs();
    remoteClient = createHostClient(params.target.endpoint, {
      clientId: scopeId,
      clientType: "cli",
      capabilities: { ...PROJECTLESS_CLIENT_CAPABILITIES },
      ...(frameCodecs.length > 0 ? { frameCodecs } : {}),
      transportFactory: createHostChannelTransport(localClient, params.remoteServerId, scopeId, routeId),
      reconnect: { enabled: false },
      connectTimeoutMs: params.timeoutMs,
      livenessHeartbeat: false,
    });
    remoteApi = createPaseoApi(remoteClient);

    await withTimeout(remoteClient.connect(), params.timeoutMs, `Connect routed host (${params.remoteServerId})`);
    const remoteInfo = remoteClient.getLastServerInfoMessage();
    if (!remoteInfo?.serverId || remoteInfo.serverId !== params.remoteServerId) {
      throw new Error(`Remote host serverId mismatch (expected ${params.remoteServerId})`);
    }
    if (remoteInfo.features?.projectlessWorkspaces !== true) {
      throw new Error(`Remote Paseo daemon (${params.remoteServerId}) does not advertise projectlessWorkspaces capability`);
    }

    return { ...remoteApi, dispose: closeAll } as unknown as RemoteHostClient;
  } catch (error) {
    await closeAll();
    throw error;
  }
}

export function createProjectlessRemoteHosts(options: RemoteProjectlessHostsOptions): ProjectlessRemoteHosts {
  const pluginId = options.pluginId;
  const enabled = options.enabled ?? isLivePluginWorkerRuntime();
  const paseoHome = options.paseoHome ?? defaultPaseoHome();
  const timeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const hostServerId = options.hostServerId?.trim() || null;
  const resolveTarget = options.resolveTarget ?? (() => resolveLocalOwnerSocket(paseoHome));
  const connectRemote = options.connectRemote ?? defaultConnectRemoteProjectlessClient;
  const activeDisposers = new Set<() => Promise<void>>();
  let disposed = false;

  const openRemote = async (remoteServerId: string): Promise<RemoteHostClient> => {
    if (disposed) throw new Error(`Remote projectless host helper for ${pluginId} is disposed`);
    if (!hostServerId) {
      throw new Error("Missing server.host.id for cross-host projectless client");
    }
    const target = await resolveTarget();
    if (disposed) throw new Error(`Remote projectless host helper for ${pluginId} is disposed`);
    if (target.serverId !== hostServerId) {
      throw new Error("Host serverId mismatch between plugin session and local IPC socket");
    }
    const remote = await connectRemote({
      pluginId,
      target,
      remoteServerId,
      expectedLocalServerId: hostServerId,
      timeoutMs,
    });
    let released = false;
    const release = async () => {
      if (released) return;
      released = true;
      activeDisposers.delete(release);
      await remote.dispose().catch(() => {});
    };
    if (disposed) {
      await release();
      throw new Error(`Remote projectless host helper for ${pluginId} is disposed`);
    }
    activeDisposers.add(release);
    return { ...remote, dispose: release };
  };

  const wrapPaseo = (paseo: ServerPaseo): ServerPaseo => {
    if (!enabled || !paseo?.hosts || typeof paseo.hosts.client !== "function") return paseo;
    const nativeClient = paseo.hosts.client.bind(paseo.hosts);
    return {
      ...paseo,
      hosts: {
        ...paseo.hosts,
        async client(serverId: string) {
          if (hostServerId && serverId === hostServerId) {
            return nativeClient(serverId);
          }
          return openRemote(serverId);
        },
      },
    };
  };

  return {
    isEnabled: () => enabled,
    wrapPaseo,
    wrapCallerPaseo: (ctx) =>
      enabled && hasOwnerGradeAccount(ctx.account, ctx.origin) ? wrapPaseo(ctx.paseo) : ctx.paseo,
    async dispose() {
      if (disposed) return;
      disposed = true;
      const closers = Array.from(activeDisposers);
      activeDisposers.clear();
      await Promise.allSettled(closers.map((fn) => fn()));
    },
  };
}
