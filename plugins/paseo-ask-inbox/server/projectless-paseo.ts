import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  AgentToolDefinition,
  PluginAccount,
  PluginCallOrigin,
  PluginHandlerContext,
  PluginServerContext,
} from "@getpaseo/plugin/server";

type ServerPaseo = PluginHandlerContext["paseo"];
type Listener = (event: unknown) => void;
type ListenerEntry = { readonly fn: Listener };
type Obj = Record<string, unknown>;
type DeferredSubscriptionLike = {
  readonly ready: Promise<unknown>;
  subscribe(observer: { snapshot?: (s: unknown) => void; update?: (m: unknown) => void; error?: (e: unknown) => void }): () => void;
  release(): Promise<void>;
};
type DirectorySubscriptionLike = DeferredSubscriptionLike & {
  readonly subscriptionId?: string | null;
  readonly closed?: Promise<void>;
};
type DirectoryObserverEntry = {
  readonly observer: Parameters<DeferredSubscriptionLike["subscribe"]>[0];
  unsub?: () => void;
};
interface TrackedDirectorySubscription {
  readonly domain: string;
  readonly replayOptions: Obj;
  readonly signal: AbortSignal | null;
  readonly observers: Set<DirectoryObserverEntry>;
  readonly release: () => Promise<void>;
  inner: DirectorySubscriptionLike | null;
  attachedApi: ServerPaseo | null;
  restoringForApi: ServerPaseo | null;
  inFlightRestore: Promise<void> | null;
  released: boolean;
}
type HandleSubUnsub = (() => void) & { ready?: Promise<void>; subscriptionId?: string | null };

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
const RAW_HOST_ONLY_DOMAINS = new Set<string | symbol>(["usage", "schedules", "config", "access", "authentication"]);
const SUBSCRIBABLE_DOMAINS = new Set(["agents", "workspaces", "providers", "projects"]);
const DIRECTORY_SUB_DOMAINS = new Set(["agents", "workspaces"]);
const REF_DOMAINS = new Set(["agents", "workspaces", "terminals"]);
const HANDLE_SUB_PROXIES = new Set(["timeline", "backgroundWork", "queue", "agents", "terminals", "providerSubagents"]);

function isPlainObject(value: unknown): value is Obj {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function buildDirectoryReplayOptions(options: Obj): { readonly replayOptions: Obj; readonly signal: AbortSignal | null } {
  const { requestId: _ignoredRequestId, signal: rawSignal, subscribe: rawSubscribe, ...rest } = options;
  const signal = rawSignal instanceof AbortSignal ? rawSignal : null;
  const subscribe: Obj = isPlainObject(rawSubscribe) ? { ...rawSubscribe } : {};
  delete subscribe.subscriptionId;
  const replayOptions: Obj = { ...rest, subscribe };
  if (isPlainObject(rest.page)) replayOptions.page = { ...rest.page };
  if (isPlainObject(rest.filter)) replayOptions.filter = { ...rest.filter };
  if (signal) replayOptions.signal = signal;
  return { replayOptions, signal };
}

export interface LocalOwnerSocketTarget {
  readonly endpoint: string;
  readonly serverId: string;
}

export interface ProjectlessApiConnection {
  readonly api: ServerPaseo;
  readonly serverId: string;
  readonly close: () => Promise<void>;
}

export interface ProjectlessBridgeOptions {
  readonly pluginId: string;
  readonly enabled?: boolean;
  readonly paseoHome?: string;
  readonly connectTimeoutMs?: number;
  readonly hostPaseo?: ServerPaseo;
  readonly hostServerId?: string;
  readonly resolveTarget?: () => Promise<LocalOwnerSocketTarget>;
  readonly connectApi?: (params: {
    pluginId: string;
    target: LocalOwnerSocketTarget;
    timeoutMs: number;
    expectedServerId: string;
    onInvalidated?: () => void;
  }) => Promise<ProjectlessApiConnection>;
}

function hasExplicitScopeMetadata(meta: unknown): boolean {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return false;
  const obj = meta as Record<string, unknown>;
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
    throw new Error("No running local Paseo owner for projectless capability bridge");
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
    throw new Error("Projectless capability bridge requires a local IPC socket");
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

async function defaultConnectProjectlessApi(params: {
  pluginId: string;
  target: LocalOwnerSocketTarget;
  timeoutMs: number;
  expectedServerId: string;
  onInvalidated?: () => void;
}): Promise<ProjectlessApiConnection> {
  const [{ createPaseoApi }, { createHostClient, createHostChannelTransport }] = await Promise.all([
    import("@getpaseo/client"),
    import("@getpaseo/client/node"),
  ]);
  const client = createHostClient(params.target.endpoint, {
    clientId: `paseo-bridge:${params.pluginId}:${randomUUID()}`,
    clientType: "cli",
    capabilities: { ...PROJECTLESS_CLIENT_CAPABILITIES },
    reconnect: { enabled: false },
    connectTimeoutMs: params.timeoutMs,
    livenessHeartbeat: false,
  });

  const remoteScopes = new Set<() => Promise<void>>();
  let api: ReturnType<typeof createPaseoApi> | null = null;
  let stopStatusSub: (() => void) | null = null;
  let closed = false;
  let invalidated = false;
  let closing: Promise<void> | null = null;

  const closeAll = () => {
    if (closing) return closing;
    closed = true;
    closing = (async () => {
      try { stopStatusSub?.(); } catch {}
      stopStatusSub = null;
      const closers = Array.from(remoteScopes);
      remoteScopes.clear();
      await Promise.allSettled(closers.map((fn) => fn()));
      try { await api?.dispose(); } catch {}
      await client.close().catch(() => {});
    })();
    return closing;
  };

  const trackScope = (fn: () => Promise<void>) => {
    let released = false;
    const release = async () => {
      if (released) return;
      released = true;
      remoteScopes.delete(release);
      await fn();
    };
    remoteScopes.add(release);
    return release;
  };

  try {
    await withTimeout(client.connect(), params.timeoutMs, "Local Paseo projectless bridge connect");
    const initialInfo = client.getLastServerInfoMessage();
    const liveServerId = initialInfo?.serverId ?? "";
    if (!liveServerId || liveServerId !== params.target.serverId || liveServerId !== params.expectedServerId) {
      throw new Error("Host serverId mismatch between plugin session and local IPC socket");
    }
    if (initialInfo?.features?.projectlessWorkspaces !== true) {
      throw new Error("Local Paseo daemon does not advertise projectlessWorkspaces capability");
    }

    if (typeof client.subscribeConnectionStatus === "function") {
      const unsubStatus = client.subscribeConnectionStatus((state) => {
        if (closed || invalidated || state.status !== "connected") return;
        const info = client.getLastServerInfoMessage();
        if (info?.serverId !== liveServerId || info?.features?.projectlessWorkspaces !== true) {
          invalidated = true;
          params.onInvalidated?.();
          void closeAll();
        }
      });
      if (closed || invalidated) {
        try { unsubStatus(); } catch {}
      } else {
        stopStatusSub = unsubStatus;
      }
    }
    if (closed || invalidated) {
      throw new Error("Local Paseo projectless bridge connection invalidated during setup");
    }

    client.setReconnectEnabled(true);
    const rawApi = createPaseoApi(client);
    api = rawApi;

    // @getpaseo/client hosts.client() omits projectless_workspaces on routed remote hosts.
    const patchedHosts: typeof rawApi.hosts = {
      ...rawApi.hosts,
      async client(serverId: string) {
        if (closed) throw new Error("Projectless bridge is disposed");
        client.requireConnectedHosts();
        if (client.getLastServerInfoMessage()?.serverId === serverId) {
          const sameHostApi = createPaseoApi(client);
          const release = trackScope(() => sameHostApi.dispose().catch(() => {}));
          return { ...sameHostApi, hosts: patchedHosts, dispose: release };
        }

        const scopeId = `paseo-bridge-remote:${params.pluginId}:${randomUUID()}`;
        let routeId: string;
        try {
          routeId = await withTimeout(
            client.openHostRoute(serverId, scopeId),
            params.timeoutMs,
            `Open routed host channel (${serverId})`,
          );
        } catch (error) {
          try { client.cancelHostRoute(scopeId); } catch {}
          throw error;
        }
        if (closed) {
          client.closeHostRoute(routeId);
          throw new Error("Projectless bridge is disposed");
        }
        const frameCodecs = client.getFrameCodecs();
        const remoteClient = createHostClient(params.target.endpoint, {
          clientId: scopeId,
          clientType: "cli",
          capabilities: { ...PROJECTLESS_CLIENT_CAPABILITIES },
          ...(frameCodecs.length > 0 ? { frameCodecs } : {}),
          transportFactory: createHostChannelTransport(client, serverId, scopeId, routeId),
          reconnect: { enabled: false },
          connectTimeoutMs: params.timeoutMs,
        });
        const remoteApi = createPaseoApi(remoteClient);
        const release = trackScope(async () => {
          try { await remoteApi.dispose(); } finally { await remoteClient.close().catch(() => {}); }
        });
        try {
          await withTimeout(remoteClient.connect(), params.timeoutMs, `Connect routed host (${serverId})`);
          if (closed) {
            await release();
            throw new Error("Projectless bridge is disposed");
          }
          remoteClient.setReconnectEnabled(true);
          return { ...remoteApi, dispose: release };
        } catch (error) {
          await release();
          throw error;
        }
      },
    };

    return {
      api: { ...rawApi, hosts: patchedHosts } as unknown as ServerPaseo,
      serverId: liveServerId,
      close: closeAll,
    };
  } catch (error) {
    await closeAll();
    throw error;
  }
}

export class ProjectlessPaseoBridge {
  private readonly pluginId: string;
  private readonly paseoHome: string;
  private readonly connectTimeoutMs: number;
  private readonly hostServerId: string | null;
  private readonly persistentHostPaseo: ServerPaseo | null;
  private readonly resolveTarget: () => Promise<LocalOwnerSocketTarget>;
  private readonly connectApi: NonNullable<ProjectlessBridgeOptions["connectApi"]>;

  private state: "disabled" | "idle" | "connecting" | "ready" | "disposed";
  private connection: ProjectlessApiConnection | null = null;
  private connecting: Promise<ProjectlessApiConnection> | null = null;
  private proxyPaseo: ServerPaseo | null = null;
  private readonly listeners = new Map<string, Set<ListenerEntry>>();
  private readonly domainUnsubscribes = new Map<string, () => void>();
  private readonly directorySubscriptions = new Set<TrackedDirectorySubscription>();
  private readonly observationCleanups = new Set<() => void>();

  constructor(options: ProjectlessBridgeOptions) {
    this.pluginId = options.pluginId;
    this.paseoHome = options.paseoHome ?? defaultPaseoHome();
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.persistentHostPaseo = options.hostPaseo ?? null;
    this.hostServerId = options.hostServerId?.trim() || null;
    this.resolveTarget = options.resolveTarget ?? (() => resolveLocalOwnerSocket(this.paseoHome));
    this.connectApi = options.connectApi ?? defaultConnectProjectlessApi;
    this.state = (options.enabled ?? isLivePluginWorkerRuntime()) ? "idle" : "disabled";
  }

  isEnabled(): boolean {
    return this.state !== "disabled";
  }

  private isDisposed(): boolean {
    return this.state === "disposed";
  }

  warmup(): void {
    if (this.state === "idle" && this.hostServerId) {
      void this.establishConnection(this.hostServerId).catch(() => {});
    }
  }

  getPaseo(fallback?: ServerPaseo): ServerPaseo {
    if (!this.isEnabled()) {
      const target = this.persistentHostPaseo ?? fallback;
      if (!target) throw new Error("Host Paseo API unavailable");
      return target;
    }
    return (this.proxyPaseo ??= this.createDeferredPaseoProxy());
  }

  private async closeConnection(conn: ProjectlessApiConnection): Promise<void> {
    try {
      await conn.close();
    } catch {
      // Teardown failures on invalidated or disposed connections must not mask caller outcomes.
    }
  }

  private async establishConnection(expectedServerId: string): Promise<ProjectlessApiConnection> {
    if (this.state === "disposed") throw new Error(`Projectless bridge for ${this.pluginId} is disposed`);
    if (this.connecting) return this.connecting;
    if (this.state === "ready" && this.connection) return this.connection;

    this.state = "connecting";
    let attempt!: Promise<ProjectlessApiConnection>;
    attempt = (async () => {
      try {
        const target = await this.resolveTarget();
        if (this.isDisposed()) throw new Error(`Projectless bridge for ${this.pluginId} is disposed`);
        if (target.serverId !== expectedServerId) {
          throw new Error("Host serverId mismatch between plugin session and local IPC socket");
        }
        let invalidated = false;
        let conn: ProjectlessApiConnection | null = null;
        conn = await this.connectApi({
          pluginId: this.pluginId,
          target,
          timeoutMs: this.connectTimeoutMs,
          expectedServerId,
          onInvalidated: () => {
            invalidated = true;
            if (conn && this.connection === conn) {
              this.detachDomainListeners();
              this.detachDirectorySubscriptions();
              this.connection = null;
              if (this.state === "ready") this.state = "idle";
              void this.closeConnection(conn);
            }
          },
        });
        if (this.isDisposed()) {
          await this.closeConnection(conn);
          throw new Error(`Projectless bridge for ${this.pluginId} is disposed`);
        }
        if (invalidated) {
          await this.closeConnection(conn);
          throw new Error(`Projectless bridge for ${this.pluginId} was invalidated during connect`);
        }
        if (conn.serverId !== expectedServerId) {
          await this.closeConnection(conn);
          throw new Error("Host serverId mismatch between plugin session and local IPC socket");
        }
        this.connection = conn;
        this.state = "ready";
        try {
          this.attachPendingListeners(conn.api);
        } catch (error) {
          if (this.connection === conn) {
            this.detachDomainListeners();
            this.detachDirectorySubscriptions();
            this.connection = null;
            if (this.state === "ready") this.state = "idle";
          }
          await this.closeConnection(conn);
          throw error;
        }
        if (this.directorySubscriptions.size > 0) {
          await this.restoreDirectorySubscriptions(conn.api);
        }
        if (this.isDisposed()) {
          await this.closeConnection(conn);
          throw new Error(`Projectless bridge for ${this.pluginId} is disposed`);
        }
        if (invalidated || this.connection !== conn) {
          if (this.connection === conn) {
            this.detachDomainListeners();
            this.detachDirectorySubscriptions();
            this.connection = null;
            if (this.state === "ready") this.state = "idle";
          }
          await this.closeConnection(conn);
          throw new Error(`Projectless bridge for ${this.pluginId} was invalidated during connect`);
        }
        return conn;
      } catch (error) {
        if (this.state === "connecting") this.state = "idle";
        throw error;
      } finally {
        if (this.connecting === attempt) this.connecting = null;
      }
    })();
    this.connecting = attempt;
    return attempt;
  }

  async ensureApi(): Promise<ServerPaseo> {
    if (this.state === "disposed") throw new Error(`Projectless bridge for ${this.pluginId} is disposed`);
    if (this.state === "disabled") {
      if (!this.persistentHostPaseo) throw new Error("Host Paseo API unavailable");
      return this.persistentHostPaseo;
    }
    if (!this.hostServerId) {
      throw new Error("Missing server.host.id for Paseo >=0.22.5 projectless bridge");
    }
    const established = await this.establishConnection(this.hostServerId);
    this.attachPendingListeners(established.api);
    return established.api;
  }

  private detachDomainListeners(): void {
    const stops = Array.from(this.domainUnsubscribes.values());
    this.domainUnsubscribes.clear();
    for (const stop of stops) {
      try { stop(); } catch {}
    }
  }

  private detachDirectorySubscriptions(): void {
    for (const entry of Array.from(this.directorySubscriptions)) {
      for (const obs of entry.observers) {
        try { obs.unsub?.(); } catch {}
        obs.unsub = undefined;
      }
      const sub = entry.inner;
      entry.inner = null;
      entry.attachedApi = null;
      entry.restoringForApi = null;
      if (sub) void sub.release().catch(() => {});
    }
  }

  private async disposeDirectorySubscriptions(): Promise<void> {
    const entries = Array.from(this.directorySubscriptions);
    this.directorySubscriptions.clear();
    await Promise.allSettled(entries.map((entry) => entry.release()));
  }

  private async restoreSingleDirectorySubscription(
    api: ServerPaseo,
    entry: TrackedDirectorySubscription,
  ): Promise<void> {
    if (
      entry.released ||
      this.isDisposed() ||
      this.connection?.api !== api ||
      entry.attachedApi === api ||
      entry.restoringForApi === api
    ) {
      return;
    }
    if (entry.signal?.aborted) {
      await entry.release();
      return;
    }
    const targetDomain = (api as unknown as Record<string, Obj>)[entry.domain];
    const fn = targetDomain?.list;
    if (typeof fn !== "function") return;

    entry.restoringForApi = api;
    let work!: Promise<void>;
    work = (async () => {
      try {
        const result = (await (fn as (opts: Obj) => Promise<unknown>).call(targetDomain, entry.replayOptions)) as
          | (Obj & { subscription?: DirectorySubscriptionLike })
          | null
          | undefined;
        const restoredSub = result?.subscription;
        if (!restoredSub || typeof restoredSub.release !== "function") return;
        if (entry.released || this.isDisposed() || this.connection?.api !== api || entry.signal?.aborted) {
          await restoredSub.release().catch(() => {});
          return;
        }
        entry.inner = restoredSub;
        entry.attachedApi = api;
        for (const obs of Array.from(entry.observers)) {
          if (entry.released || this.isDisposed() || this.connection?.api !== api) break;
          if (!entry.observers.has(obs)) continue;
          if (typeof restoredSub.subscribe === "function") {
            obs.unsub = restoredSub.subscribe(obs.observer);
          }
        }
        if (entry.released || this.isDisposed() || this.connection?.api !== api) {
          for (const obs of entry.observers) {
            try { obs.unsub?.(); } catch {}
            obs.unsub = undefined;
          }
          if (entry.inner === restoredSub) {
            entry.inner = null;
            entry.attachedApi = null;
          }
          await restoredSub.release().catch(() => {});
        }
      } catch (error) {
        if (!entry.released && !this.isDisposed() && this.connection?.api === api) {
          for (const obs of Array.from(entry.observers)) {
            if (!entry.observers.has(obs)) continue;
            try { obs.observer.error?.(error); } catch {}
          }
        }
      } finally {
        if (entry.restoringForApi === api) entry.restoringForApi = null;
        if (entry.inFlightRestore === work) entry.inFlightRestore = null;
      }
    })();
    entry.inFlightRestore = work;
    await work;
  }

  private async restoreDirectorySubscriptions(api: ServerPaseo): Promise<void> {
    if (this.isDisposed() || this.connection?.api !== api || this.directorySubscriptions.size === 0) return;
    await Promise.all(
      Array.from(this.directorySubscriptions).map((entry) => this.restoreSingleDirectorySubscription(api, entry)),
    );
  }

  private async listWithDirectoryTracking(domain: string, args: unknown[]): Promise<unknown> {
    const options = args[0];
    const hasSubscribe = Boolean(isPlainObject(options) && "subscribe" in options && options.subscribe);
    const api = await this.ensureApi();
    const targetDomain = (api as unknown as Record<string, Obj>)[domain];
    const fn = targetDomain?.list;
    if (typeof fn !== "function") throw new Error(`Method paseo.${domain}.list is unavailable`);
    if (!hasSubscribe) {
      return (fn as (...a: unknown[]) => unknown).apply(targetDomain, args);
    }

    const result = (await (fn as (...a: unknown[]) => Promise<unknown>).apply(targetDomain, args)) as
      | (Obj & { subscription?: DirectorySubscriptionLike })
      | null
      | undefined;
    const initialSub = result?.subscription;
    if (!result || typeof result !== "object" || !initialSub || typeof initialSub.release !== "function") {
      return result;
    }
    if (this.isDisposed()) {
      await initialSub.release().catch(() => {});
      throw new Error(`Projectless bridge for ${this.pluginId} is disposed`);
    }

    const { replayOptions, signal } = buildDirectoryReplayOptions(options as Obj);
    let resolveClosed!: () => void;
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    let releasePromise: Promise<void> | null = null;
    const onAbort = () => {
      void releaseEntry();
    };

    const entry: TrackedDirectorySubscription = {
      domain,
      replayOptions,
      signal,
      observers: new Set(),
      release: () => releaseEntry(),
      inner: null,
      attachedApi: null,
      restoringForApi: null,
      inFlightRestore: null,
      released: false,
    };

    const releaseEntry = (): Promise<void> => {
      if (releasePromise) return releasePromise;
      entry.released = true;
      this.directorySubscriptions.delete(entry);
      if (signal) signal.removeEventListener("abort", onAbort);
      for (const obs of entry.observers) {
        try { obs.unsub?.(); } catch {}
        obs.unsub = undefined;
      }
      entry.observers.clear();
      const sub = entry.inner;
      const pendingRestore = entry.inFlightRestore;
      entry.inner = null;
      entry.attachedApi = null;
      entry.restoringForApi = null;
      releasePromise = (async () => {
        try {
          if (sub) await sub.release().catch(() => {});
          if (pendingRestore) await pendingRestore.catch(() => {});
        } finally {
          resolveClosed();
        }
      })();
      return releasePromise;
    };

    const wrapped: DirectorySubscriptionLike = {
      get subscriptionId() {
        return entry.inner?.subscriptionId ?? null;
      },
      ready: initialSub.ready,
      closed,
      subscribe(observer) {
        if (entry.released) throw new Error("Subscription released");
        const obsEntry: DirectoryObserverEntry = { observer };
        entry.observers.add(obsEntry);
        if (entry.inner && typeof entry.inner.subscribe === "function") {
          obsEntry.unsub = entry.inner.subscribe(observer);
        }
        return () => {
          entry.observers.delete(obsEntry);
          try { obsEntry.unsub?.(); } catch {}
          obsEntry.unsub = undefined;
        };
      },
      release: releaseEntry,
    };

    if (signal?.aborted) {
      await initialSub.release().catch(() => {});
      void releaseEntry();
      return { ...result, subscription: wrapped };
    }

    this.directorySubscriptions.add(entry);
    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    if (this.connection?.api === api) {
      entry.inner = initialSub;
      entry.attachedApi = api;
    } else {
      void initialSub.release().catch(() => {});
      if (this.state === "ready" && this.connection) {
        await this.restoreSingleDirectorySubscription(this.connection.api, entry);
      }
    }

    return { ...result, subscription: wrapped };
  }

  private attachDomainListener(api: ServerPaseo, domain: string): void {
    if (this.isDisposed() || this.connection?.api !== api || this.domainUnsubscribes.has(domain)) return;
    const set = this.listeners.get(domain);
    if (!set || set.size === 0) return;
    const anyApi = api as unknown as Record<string, { subscribe?: (h: Listener) => () => void }>;
    const sub = anyApi[domain]?.subscribe;
    if (typeof sub !== "function") return;
    const placeholder = () => {};
    this.domainUnsubscribes.set(domain, placeholder);
    let rawUnsub: (() => void) | undefined;
    try {
      rawUnsub = sub((event) => {
        const active = this.listeners.get(domain);
        if (!active) return;
        for (const entry of Array.from(active)) {
          if (active.has(entry)) entry.fn(event);
        }
      });
    } catch (error) {
      if (this.domainUnsubscribes.get(domain) === placeholder) {
        this.domainUnsubscribes.delete(domain);
      }
      throw error;
    }
    if (typeof rawUnsub !== "function") {
      if (this.domainUnsubscribes.get(domain) === placeholder) {
        this.domainUnsubscribes.delete(domain);
      }
      return;
    }
    if (
      this.isDisposed() ||
      this.connection?.api !== api ||
      this.domainUnsubscribes.get(domain) !== placeholder ||
      !this.listeners.get(domain)?.size
    ) {
      if (this.domainUnsubscribes.get(domain) === placeholder) {
        this.domainUnsubscribes.delete(domain);
      }
      try { rawUnsub(); } catch {}
      return;
    }
    this.domainUnsubscribes.set(domain, rawUnsub);
  }

  private attachPendingListeners(api: ServerPaseo): void {
    if (this.isDisposed() || this.connection?.api !== api || this.listeners.size === 0) return;
    for (const domain of Array.from(this.listeners.keys())) {
      if (this.isDisposed() || this.connection?.api !== api) return;
      this.attachDomainListener(api, domain);
    }
  }

  private registerListener(domain: string, handler: Listener): () => void {
    if (this.isDisposed()) return () => {};
    let set = this.listeners.get(domain);
    if (!set) {
      set = new Set();
      this.listeners.set(domain, set);
    }
    const entry: ListenerEntry = { fn: handler };
    set.add(entry);
    if (this.state === "ready" && this.connection) {
      try {
        this.attachDomainListener(this.connection.api, domain);
      } catch (error) {
        set.delete(entry);
        if (this.listeners.get(domain) === set && set.size === 0) this.listeners.delete(domain);
        throw error;
      }
    } else if (this.state === "idle" && this.hostServerId) {
      void this.ensureApi().catch(() => {});
    }
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const current = this.listeners.get(domain);
      if (!current) return;
      current.delete(entry);
      if (current.size === 0) {
        this.listeners.delete(domain);
        const stop = this.domainUnsubscribes.get(domain);
        if (stop) {
          this.domainUnsubscribes.delete(domain);
          try { stop(); } catch {}
        }
      }
    };
  }

  private createDeferredObservation(start: (api: ServerPaseo) => DeferredSubscriptionLike): DeferredSubscriptionLike {
    let released = false;
    let inner: DeferredSubscriptionLike | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let retryAttempt = 0;
    const observers = new Set<{ observer: Parameters<DeferredSubscriptionLike["subscribe"]>[0]; unsub?: () => void }>();

    const clearRetry = () => {
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    };

    const observationCleanups = this.observationCleanups;
    const cleanupOnDispose = () => {
      released = true;
      clearRetry();
      for (const entry of observers) entry.unsub?.();
      observers.clear();
      const sub = inner;
      inner = null;
      if (sub) void sub.release().catch(() => {});
    };
    observationCleanups.add(cleanupOnDispose);

    const connectOnce = async (): Promise<unknown> => {
      if (released || this.isDisposed()) return undefined;
      try {
        const api = await this.ensureApi();
        if (released || this.isDisposed()) return undefined;
        const sub = start(api);
        if (released || this.isDisposed()) {
          await sub.release().catch(() => {});
          return undefined;
        }
        retryAttempt = 0;
        inner = sub;
        for (const entry of observers) entry.unsub = sub.subscribe(entry.observer);
        return await sub.ready;
      } catch (error) {
        if (!released && !this.isDisposed()) {
          const delayMs = [1_000, 3_000, 5_000, 10_000][Math.min(retryAttempt, 3)]!;
          retryAttempt += 1;
          clearRetry();
          retryTimer = setTimeout(() => {
            retryTimer = null;
            void connectOnce().catch(() => {});
          }, delayMs);
          retryTimer.unref?.();
        }
        throw error;
      }
    };

    const ready = connectOnce();
    ready.catch(() => {});

    return {
      ready,
      subscribe(observer) {
        if (released) return () => {};
        const entry: { observer: typeof observer; unsub?: () => void } = { observer };
        observers.add(entry);
        if (inner) entry.unsub = inner.subscribe(observer);
        return () => {
          observers.delete(entry);
          entry.unsub?.();
        };
      },
      async release() {
        if (released) return;
        released = true;
        clearRetry();
        observationCleanups.delete(cleanupOnDispose);
        for (const entry of observers) entry.unsub?.();
        observers.clear();
        const sub = inner;
        inner = null;
        if (sub) await sub.release().catch(() => {});
      },
    };
  }

  private createDeferredHandle(domain: string, target: string | { readonly id: string }): Obj {
    if (this.state === "ready" && this.connection) {
      return ((this.connection.api as unknown as Record<string, { ref: (t: unknown) => Obj }>)[domain]!).ref(target);
    }
    const id = typeof target === "string" ? target : target.id;
    let bound: Obj | null = null;
    let binding: Promise<Obj> | null = null;
    const ensureHandle = (): Promise<Obj> => {
      if (bound) return Promise.resolve(bound);
      if (binding) return binding;
      let promise!: Promise<Obj>;
      promise = this.ensureApi()
        .then((api) => (bound = ((api as unknown as Record<string, { ref: (t: unknown) => Obj }>)[domain]!).ref(target)))
        .finally(() => { if (binding === promise) binding = null; });
      return (binding = promise);
    };

    const makeSubProxy = (subKey: string) =>
      new Proxy<Obj>({}, {
        get(_t, prop) {
          if (typeof prop !== "string") return undefined;
          if (subKey === "timeline" && prop === "pages") {
            return async function* (...args: unknown[]) {
              const sub = (await ensureHandle())[subKey] as { pages?: (...a: unknown[]) => AsyncIterable<unknown> } | undefined;
              if (typeof sub?.pages !== "function") throw new Error(`Method ${domain}.ref.${subKey}.pages is unavailable`);
              yield* sub.pages(...args);
            };
          }
          if (prop === "subscribe") {
            return (...args: unknown[]) => {
              let cancelled = false;
              let inner: HandleSubUnsub | null = null;
              const ready = ensureHandle().then(async (handle) => {
                if (cancelled) return;
                const sub = handle[subKey] as { subscribe?: (...a: unknown[]) => HandleSubUnsub } | undefined;
                if (typeof sub?.subscribe !== "function") throw new Error(`Method ${domain}.ref.${subKey}.subscribe is unavailable`);
                const unsub = sub.subscribe(...args);
                if (cancelled) { unsub(); return; }
                inner = unsub;
                if (unsub.ready) await unsub.ready;
              });
              ready.catch(() => {});
              const stop = (() => { cancelled = true; inner?.(); }) as HandleSubUnsub;
              Object.defineProperties(stop, {
                ready: { value: ready, enumerable: true },
                subscriptionId: { get: () => inner?.subscriptionId ?? null, enumerable: true },
              });
              return stop;
            };
          }
          return async (...args: unknown[]) => {
            const sub = (await ensureHandle())[subKey] as Record<string, (...a: unknown[]) => unknown> | undefined;
            if (typeof sub?.[prop] !== "function") throw new Error(`Method ${domain}.ref.${subKey}.${prop} is unavailable`);
            return sub[prop]!.apply(sub, args);
          };
        },
      });

    return new Proxy<Obj>({}, {
      get(_t, prop) {
        if (prop === "id") return id;
        if (prop === "then") return undefined;
        if (bound) {
          const val = bound[prop as string];
          return typeof val === "function" ? val.bind(bound) : val;
        }
        if (prop === "current") return () => (typeof target === "string" ? null : target);
        if (typeof prop === "string" && HANDLE_SUB_PROXIES.has(prop)) return makeSubProxy(prop);
        if (typeof prop === "string" && typeof target === "object" && target !== null && Object.hasOwn(target, prop)) {
          return (target as unknown as Obj)[prop];
        }
        if (prop === "subscribe") {
          return (handler: Listener) => {
            let cancelled = false;
            let stop: (() => void) | null = null;
            void ensureHandle().then((h) => {
              if (!cancelled && typeof h.subscribe === "function") stop = (h.subscribe as (cb: Listener) => () => void)(handler);
            }).catch(() => {});
            return () => { cancelled = true; stop?.(); };
          };
        }
        if (typeof prop !== "string") return undefined;
        return async (...args: unknown[]) => {
          const handle = await ensureHandle();
          const fn = handle[prop];
          if (typeof fn !== "function") throw new Error(`Method ${domain}.ref.${prop} is unavailable`);
          return (fn as (...a: unknown[]) => unknown).apply(handle, args);
        };
      },
    });
  }

  private createDeferredPaseoProxy(): ServerPaseo {
    const bridge = this;
    const domains: Obj = {};
    for (const domain of ["agents", "workspaces", "hosts", "providers", "projects", "terminals"]) {
      domains[domain] = new Proxy<Obj>({}, {
        get(_t, prop) {
          if (typeof prop !== "string") return undefined;
          if (prop === "ref" && REF_DOMAINS.has(domain)) {
            return (target: string | { readonly id: string }) => bridge.createDeferredHandle(domain, target);
          }
          if (domain === "agents" && prop === "subscribeAttention") {
            return (listener: Listener) =>
              bridge.createDeferredObservation((api) =>
                (api.agents as unknown as { subscribeAttention: (l: Listener) => DeferredSubscriptionLike }).subscribeAttention(listener),
              );
          }
          if (prop === "subscribe" && SUBSCRIBABLE_DOMAINS.has(domain)) {
            return (handler: Listener) => bridge.registerListener(domain, handler);
          }
          if (prop === "list" && DIRECTORY_SUB_DOMAINS.has(domain)) {
            return (...args: unknown[]) => bridge.listWithDirectoryTracking(domain, args);
          }
          return async (...args: unknown[]) => {
            const targetDomain = ((await bridge.ensureApi()) as unknown as Record<string, Obj>)[domain];
            const fn = targetDomain?.[prop];
            if (typeof fn !== "function") throw new Error(`Method paseo.${domain}.${prop} is unavailable`);
            return (fn as (...a: unknown[]) => unknown).apply(targetDomain, args);
          };
        },
      });
    }

    const pickProp = (src: unknown, prop: string | symbol) => {
      const val = (src as Record<string | symbol, unknown> | null)?.[prop];
      return typeof val === "function" ? val.bind(src) : val;
    };

    return new Proxy<Obj>(domains, {
      get(target, prop) {
        if (prop === "then") return undefined;
        if (RAW_HOST_ONLY_DOMAINS.has(prop)) return pickProp(bridge.persistentHostPaseo, prop);
        if (prop === "observeEvents") {
          return (...args: unknown[]) =>
            bridge.createDeferredObservation((api) =>
              (api.observeEvents as (...a: unknown[]) => DeferredSubscriptionLike)(...args),
            );
        }
        if (prop in target) return target[prop as string];
        if (bridge.state === "ready" && bridge.connection) return pickProp(bridge.connection.api, prop);
        return bridge.persistentHostPaseo ? pickProp(bridge.persistentHostPaseo, prop) : undefined;
      },
    }) as unknown as ServerPaseo;
  }

  async dispose(): Promise<void> {
    if (this.state === "disposed") return;
    this.state = "disposed";
    this.detachDomainListeners();
    for (const cleanup of this.observationCleanups) {
      try { cleanup(); } catch {}
    }
    this.observationCleanups.clear();
    this.listeners.clear();
    const conn = this.connection;
    this.connection = null;
    this.proxyPaseo = null;
    await this.disposeDirectorySubscriptions();
    if (conn) await this.closeConnection(conn);
  }
}

export function wrapPluginServerForProjectless(
  rawServer: PluginServerContext,
  options: ProjectlessBridgeOptions,
): {
  readonly server: PluginServerContext;
  readonly bridge: ProjectlessPaseoBridge;
  /**
   * Returns projectless-capable service Paseo ONLY for verified owner-grade RPC callers.
   * Non-owners, scoped callers, or missing accounts stay strictly on caller-scoped `ctx.paseo`.
   */
  readonly resolveOwnerPaseo: (
    ctx: Pick<PluginHandlerContext, "paseo"> & {
      readonly account?: PluginAccount;
      readonly origin?: PluginCallOrigin;
    },
  ) => ServerPaseo;
  readonly dispose: () => Promise<void>;
} {
  const persistentHostPaseo = options.hostPaseo ?? rawServer.paseo;
  const hostServerId =
    options.hostServerId?.trim() ||
    (typeof rawServer.host?.id === "string" && rawServer.host.id.trim() ? rawServer.host.id.trim() : undefined);

  const bridge = new ProjectlessPaseoBridge({
    ...options,
    ...(persistentHostPaseo ? { hostPaseo: persistentHostPaseo } : {}),
    ...(hostServerId ? { hostServerId } : {}),
  });
  if (!bridge.isEnabled()) {
    return { server: rawServer, bridge, resolveOwnerPaseo: (ctx) => ctx.paseo, dispose: async () => {} };
  }

  bridge.warmup();
  const bridgedServicePaseo = bridge.getPaseo(persistentHostPaseo);
  const wrappedTools = new WeakMap<AgentToolDefinition, AgentToolDefinition>();
  const wrapTool = (tool: AgentToolDefinition): AgentToolDefinition => {
    if (typeof tool.execute !== "function") return tool;
    const cached = wrappedTools.get(tool);
    if (cached) return cached;
    const origExecute = tool.execute;
    const wrapped: AgentToolDefinition = {
      ...tool,
      execute: (input, ctx) => origExecute(input, { ...ctx, paseo: bridgedServicePaseo }),
    };
    wrappedTools.set(tool, wrapped);
    wrappedTools.set(wrapped, wrapped);
    return wrapped;
  };

  const wrapHookHandler = (name: string, handler: (...args: unknown[]) => unknown) =>
    async (payload: unknown, rawCtx?: unknown) => {
      const ctx = rawCtx && typeof rawCtx === "object" && "paseo" in rawCtx
        ? { ...(rawCtx as Obj), paseo: bridgedServicePaseo }
        : rawCtx;
      const result = await handler(payload, ctx);
      if (
        (name === "agent.open.before" || name === "agent.session_open") &&
        result && typeof result === "object" && "tools" in result && Array.isArray((result as { tools?: unknown }).tools)
      ) {
        const res = result as { tools: AgentToolDefinition[] };
        return { ...res, tools: res.tools.map(wrapTool) };
      }
      return result;
    };

  const server = new Proxy(rawServer, {
    get(target, prop, receiver) {
      if (prop === "paseo") return bridgedServicePaseo;
      if (prop === "addHook" || prop === "on" || prop === "before") {
        const orig = Reflect.get(target, prop, receiver) as ((n: string, h: (...a: unknown[]) => unknown) => unknown) | undefined;
        return typeof orig === "function" ? (n: string, h: (...a: unknown[]) => unknown) => orig.call(target, n, wrapHookHandler(n, h)) : orig;
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });

  return {
    server,
    bridge,
    resolveOwnerPaseo: (ctx) => (hasOwnerGradeAccount(ctx.account, ctx.origin) ? bridgedServicePaseo : ctx.paseo),
    dispose: () => bridge.dispose(),
  };
}
