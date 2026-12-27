import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  AgentToolDefinition,
  PluginHandlerContext,
  PluginServerContext,
} from "@getpaseo/plugin/server";

type ServerPaseo = PluginHandlerContext["paseo"];

export const PROJECTLESS_CLIENT_CAPABILITIES = {
  projectless_workspaces: true,
  workspace_archive_warnings: true,
} as const;

const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
const WORKER_ENTRY_RE = /(?:^|[/\\])plugin-process\.(?:js|ts|mjs|cjs)$/;

export type LocalOwnerSocketTarget =
  | {
      readonly kind?: "socket";
      readonly endpoint: string;
      readonly serverId: string;
    }
  | {
      readonly kind: "legacy_no_ipc";
      readonly serverId: string;
    };

export interface ProjectlessApiConnection {
  readonly api: ServerPaseo;
  readonly serverId: string;
  readonly supportsProjectless: boolean;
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
    target: { readonly endpoint: string; readonly serverId: string };
    timeoutMs: number;
    expectedServerId?: string;
    onInvalidated?: () => void;
  }) => Promise<ProjectlessApiConnection>;
}

interface DeferredHandleBase {
  readonly id: string;
}

function defaultPaseoHome(): string {
  const fromEnv = process.env.PASEO_HOME?.trim();
  return fromEnv || join(homedir(), ".paseo");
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
  if (typeof process === "undefined") return false;
  if (typeof (globalThis as { Bun?: unknown }).Bun !== "undefined") return false;
  if (process.env.NODE_ENV === "test") return false;
  if (typeof process.send !== "function" || process.connected !== true) return false;
  const entry = typeof process.argv?.[1] === "string" ? process.argv[1] : "";
  return WORKER_ENTRY_RE.test(entry);
}

export async function resolveLocalOwnerSocket(
  paseoHome = defaultPaseoHome(),
  parseTarget?: (endpoint: string) => { kind: string; socketPath?: string; offer?: unknown },
): Promise<LocalOwnerSocketTarget> {
  const readJson = async (name: string) =>
    JSON.parse(await readFile(join(paseoHome, name), "utf8")) as Record<string, unknown>;

  const lock = await readJson("paseo.pid");
  const serverId =
    typeof lock.serverId === "string" && lock.serverId.trim()
      ? lock.serverId.trim()
      : (await readFile(join(paseoHome, "server-id"), "utf8").catch(() => "")).trim();
  if (!serverId || !isProcessRunning(lock.pid)) {
    throw new Error("No running local Paseo owner for projectless capability bridge");
  }

  let endpoint = lock.ownerEndpoint;
  let sawWorkerSidecar = false;
  if (!endpoint && lock.listen) {
    try {
      const worker = await readJson("worker-owner-endpoint.json");
      sawWorkerSidecar = true;
      if (
        worker &&
        worker.supervisorPid === lock.pid &&
        worker.serverId === serverId &&
        isProcessRunning(worker.pid)
      ) {
        endpoint = worker.ownerEndpoint;
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT") {
        sawWorkerSidecar = true;
      }
    }
  }
  if (typeof endpoint !== "string" || !endpoint.trim()) {
    // Pre-v0.21.4 daemons expose only loopback `listen` with no owner IPC socket or worker sidecar.
    if (!sawWorkerSidecar && typeof lock.listen === "string" && lock.listen.trim()) {
      return { kind: "legacy_no_ipc", serverId };
    }
    throw new Error("Local Paseo owner IPC socket unavailable");
  }
  const validate = parseTarget ?? (await import("@getpaseo/client/node")).parseHostTarget;
  const parsed = validate(endpoint);
  if (parsed.kind !== "socket" || !parsed.socketPath || parsed.offer) {
    throw new Error("Projectless capability bridge requires a local IPC socket");
  }
  return { kind: "socket", endpoint, serverId };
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
  target: { readonly endpoint: string; readonly serverId: string };
  timeoutMs: number;
  expectedServerId?: string;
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

  const closeAll = async () => {
    if (closed) return;
    closed = true;
    try {
      stopStatusSub?.();
    } catch {
    }
    stopStatusSub = null;
    const scopeClosers = Array.from(remoteScopes);
    remoteScopes.clear();
    await Promise.allSettled(scopeClosers.map((fn) => fn()));
    try {
      await api?.dispose();
    } catch {
    }
    await client.close().catch(() => {});
  };

  try {
    await withTimeout(client.connect(), params.timeoutMs, "Local Paseo projectless bridge connect");
    const serverInfo = client.getLastServerInfoMessage();
    const liveServerId = serverInfo?.serverId ?? "";
    if (!liveServerId || liveServerId !== params.target.serverId) {
      throw new Error("Local Paseo host identity mismatch on projectless bridge");
    }
    if (params.expectedServerId && liveServerId !== params.expectedServerId) {
      throw new Error("Host serverId mismatch between plugin session and local IPC socket");
    }
    const supportsProjectless = serverInfo?.features?.projectlessWorkspaces === true;
    if (!supportsProjectless) {
      await closeAll();
      return {
        api: null as unknown as ServerPaseo,
        serverId: liveServerId,
        supportsProjectless: false,
        close: async () => {},
      };
    }

    // Invalidate the bridge if a reconnect ever lands on a different daemon identity.
    if (typeof client.subscribeConnectionStatus === "function") {
      stopStatusSub = client.subscribeConnectionStatus((state) => {
        if (closed || state.status !== "connected") return;
        const info = client.getLastServerInfoMessage();
        if (
          info?.serverId !== liveServerId ||
          info?.features?.projectlessWorkspaces !== true
        ) {
          params.onInvalidated?.();
          void closeAll();
        }
      });
    }

    client.setReconnectEnabled(true);
    const rawApi = createPaseoApi(client);
    api = rawApi;

    // @getpaseo/client 0.22.4's built-in hosts.client() omits projectless_workspaces on routed remote hosts.
    const baseHosts = rawApi.hosts;
    const patchedHosts: typeof baseHosts = {
      ...baseHosts,
      async client(serverId: string) {
        if (closed) throw new Error("Projectless bridge is disposed");
        client.requireConnectedHosts();
        if (client.getLastServerInfoMessage()?.serverId === serverId) {
          const sameHostApi = createPaseoApi(client);
          let released = false;
          const release = async () => {
            if (released) return;
            released = true;
            remoteScopes.delete(release);
            await sameHostApi.dispose().catch(() => {});
          };
          remoteScopes.add(release);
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
          try {
            client.cancelHostRoute(scopeId);
          } catch {
          }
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
        let released = false;
        const release = async () => {
          if (released) return;
          released = true;
          remoteScopes.delete(release);
          try {
            await remoteApi.dispose();
          } finally {
            await remoteClient.close().catch(() => {});
          }
        };
        remoteScopes.add(release);
        try {
          await withTimeout(
            remoteClient.connect(),
            params.timeoutMs,
            `Connect routed host (${serverId})`,
          );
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

    const bridgedApi = { ...rawApi, hosts: patchedHosts } as unknown as ServerPaseo;
    return {
      api: bridgedApi,
      serverId: liveServerId,
      supportsProjectless: true,
      close: closeAll,
    };
  } catch (error) {
    await closeAll();
    throw error;
  }
}

export class ProjectlessPaseoBridge {
  private readonly pluginId: string;
  private readonly enabledFlag: boolean;
  private readonly paseoHome: string;
  private readonly connectTimeoutMs: number;
  private readonly resolveTarget: () => Promise<LocalOwnerSocketTarget>;
  private readonly connectApi: NonNullable<ProjectlessBridgeOptions["connectApi"]>;

  private state: "disabled" | "idle" | "connecting" | "ready" | "legacy_daemon" | "disposed";
  private connection: ProjectlessApiConnection | null = null;
  private connecting: Promise<ProjectlessApiConnection | "legacy_daemon"> | null = null;
  private readonly persistentHostPaseo: ServerPaseo | null;
  private hostPaseo: ServerPaseo | null = null;
  private verifiedHostServerId: string | null = null;
  private verifyingHost: Promise<string> | null = null;
  private proxyPaseo: ServerPaseo | null = null;

  private readonly agentListeners = new Set<(event: unknown) => void>();
  private readonly workspaceListeners = new Set<(event: unknown) => void>();
  private readonly providerListeners = new Set<(event: unknown) => void>();
  private readonly projectListeners = new Set<(event: unknown) => void>();
  private readonly unsubscribes = new Set<() => void>();

  constructor(options: ProjectlessBridgeOptions) {
    this.pluginId = options.pluginId;
    this.enabledFlag = options.enabled ?? isLivePluginWorkerRuntime();
    this.paseoHome = options.paseoHome ?? defaultPaseoHome();
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.persistentHostPaseo = options.hostPaseo ?? null;
    this.hostPaseo = options.hostPaseo ?? null;
    this.verifiedHostServerId = options.hostServerId?.trim() || null;
    this.resolveTarget = options.resolveTarget ?? (() => resolveLocalOwnerSocket(this.paseoHome));
    this.connectApi = options.connectApi ?? defaultConnectProjectlessApi;
    this.state = this.enabledFlag ? "idle" : "disabled";
  }

  isEnabled(): boolean {
    return this.state !== "disabled" && this.state !== "legacy_daemon";
  }

  private isDisposed(): boolean {
    return this.state === "disposed";
  }

  private fallbackHostPaseo(): ServerPaseo | null {
    return this.persistentHostPaseo ?? this.hostPaseo;
  }

  warmup(): void {
    if (this.state !== "idle") return;
    if (this.verifiedHostServerId === null && this.persistentHostPaseo) {
      void this.verifyHostServerId(this.persistentHostPaseo).catch(() => {});
    }
    void this.establishConnection(this.verifiedHostServerId ?? undefined).catch(() => {});
  }

  getPaseo(hostPaseo: ServerPaseo): ServerPaseo {
    this.hostPaseo = hostPaseo;
    if (!this.isEnabled()) return this.fallbackHostPaseo() ?? hostPaseo;
    if (this.verifiedHostServerId === null) {
      // Prime identity lookup while caller-scoped context.paseo (Paseo >=0.22.5) is still open.
      void this.verifyHostServerId(this.persistentHostPaseo ?? hostPaseo).catch(() => {});
    }
    if (
      this.state === "ready" &&
      this.connection &&
      this.verifiedHostServerId !== null &&
      this.verifiedHostServerId === this.connection.serverId
    ) {
      return this.connection.api;
    }
    if (!this.proxyPaseo) {
      this.proxyPaseo = this.createDeferredPaseoProxy();
    }
    return this.proxyPaseo;
  }

  private async verifyHostServerId(candidatePaseo?: ServerPaseo): Promise<string> {
    if (this.verifiedHostServerId !== null) return this.verifiedHostServerId;
    if (this.verifyingHost) return this.verifyingHost;
    // Prefer persistent server.paseo (Paseo >=0.22.5) because handler context.paseo closes on return.
    const probePaseo = this.persistentHostPaseo ?? candidatePaseo ?? this.hostPaseo;
    if (!probePaseo?.hosts?.list) {
      throw new Error("Host Paseo API unavailable for identity verification");
    }
    let promise!: Promise<string>;
    promise = (async () => {
      const listed = await probePaseo.hosts.list();
      const serverId = typeof listed?.self?.serverId === "string" ? listed.self.serverId.trim() : "";
      if (!serverId) {
        throw new Error("Host Paseo API returned empty self.serverId");
      }
      this.verifiedHostServerId = serverId;
      return serverId;
    })().finally(() => {
      if (this.verifyingHost === promise) this.verifyingHost = null;
    });
    this.verifyingHost = promise;
    return promise;
  }

  private async establishConnection(
    expectedServerId?: string,
  ): Promise<ProjectlessApiConnection | "legacy_daemon"> {
    if (this.state === "disposed") {
      throw new Error(`Projectless bridge for ${this.pluginId} is disposed`);
    }
    if (this.state === "legacy_daemon") return "legacy_daemon";
    if (this.state === "ready" && this.connection) return this.connection;
    if (this.connecting) return this.connecting;

    this.state = "connecting";
    let attempt!: Promise<ProjectlessApiConnection | "legacy_daemon">;
    attempt = (async (): Promise<ProjectlessApiConnection | "legacy_daemon"> => {
      try {
        const target = await this.resolveTarget();
        if (this.isDisposed()) {
          throw new Error(`Projectless bridge for ${this.pluginId} is disposed`);
        }
        if (expectedServerId && target.serverId !== expectedServerId) {
          throw new Error("Host serverId mismatch between plugin session and local IPC socket");
        }
        if (target.kind === "legacy_no_ipc") {
          this.state = "legacy_daemon";
          const fallback = this.fallbackHostPaseo();
          if (fallback) this.attachPendingListeners(fallback);
          return "legacy_daemon";
        }
        let conn!: ProjectlessApiConnection;
        conn = await this.connectApi({
          pluginId: this.pluginId,
          target: { endpoint: target.endpoint, serverId: target.serverId },
          timeoutMs: this.connectTimeoutMs,
          expectedServerId,
          onInvalidated: () => {
            if (this.connection === conn) {
              this.connection = null;
              if (this.state === "ready") this.state = "idle";
            }
          },
        });
        if (this.isDisposed()) {
          await conn.close().catch(() => {});
          throw new Error(`Projectless bridge for ${this.pluginId} is disposed`);
        }
        if (!conn.supportsProjectless) {
          await conn.close().catch(() => {});
          this.state = "legacy_daemon";
          const fallback = this.fallbackHostPaseo();
          if (fallback) this.attachPendingListeners(fallback);
          return "legacy_daemon";
        }
        this.connection = conn;
        this.state = "ready";
        return conn;
      } catch (error) {
        if (this.state === "connecting") {
          this.state = "idle";
        }
        throw error;
      } finally {
        if (this.connecting === attempt) {
          this.connecting = null;
        }
      }
    })();

    this.connecting = attempt;
    return attempt;
  }

  async ensureApi(): Promise<ServerPaseo> {
    if (this.state === "disposed") {
      throw new Error(`Projectless bridge for ${this.pluginId} is disposed`);
    }
    if (this.state === "disabled" || this.state === "legacy_daemon") {
      const fallback = this.fallbackHostPaseo();
      if (!fallback) throw new Error("Host Paseo API unavailable");
      this.attachPendingListeners(fallback);
      return fallback;
    }

    // Always bind and verify the host plugin session identity before vending a bridged API.
    const hostServerId = await this.verifyHostServerId();
    const established = await this.establishConnection(hostServerId);
    if (this.isDisposed()) {
      throw new Error(`Projectless bridge for ${this.pluginId} is disposed`);
    }
    if (established === "legacy_daemon") {
      const fallback = this.fallbackHostPaseo();
      if (!fallback) throw new Error("Host Paseo API unavailable");
      this.attachPendingListeners(fallback);
      return fallback;
    }
    if (established.serverId !== hostServerId) {
      if (this.connection === established) {
        this.connection = null;
        this.state = "idle";
      }
      await established.close().catch(() => {});
      throw new Error("Host serverId mismatch between plugin session and local IPC socket");
    }
    this.attachPendingListeners(established.api);
    return established.api;
  }

  private pendingListenersAttachedTo: ServerPaseo | null = null;

  private attachPendingListeners(api: ServerPaseo): void {
    if (this.pendingListenersAttachedTo === api) return;
    const hasAny =
      this.agentListeners.size > 0 ||
      this.workspaceListeners.size > 0 ||
      this.providerListeners.size > 0 ||
      this.projectListeners.size > 0;
    if (!hasAny) return;
    this.pendingListenersAttachedTo = api;
    const bind = (
      listeners: Set<(event: unknown) => void>,
      subscribeFn: ((handler: (event: unknown) => void) => () => void) | undefined,
    ) => {
      if (!subscribeFn || listeners.size === 0) return;
      const stop = subscribeFn((event) => {
        for (const listener of listeners) listener(event);
      });
      this.unsubscribes.add(stop);
    };
    const anyApi = api as unknown as Record<string, { subscribe?: (h: (e: unknown) => void) => () => void }>;
    bind(this.agentListeners, anyApi.agents?.subscribe);
    bind(this.workspaceListeners, anyApi.workspaces?.subscribe);
    bind(this.providerListeners, anyApi.providers?.subscribe);
    bind(this.projectListeners, anyApi.projects?.subscribe);
  }

  private registerListener(
    domain: "agents" | "workspaces" | "providers" | "projects",
    set: Set<(event: unknown) => void>,
    handler: (event: unknown) => void,
  ): () => void {
    if (
      this.state === "ready" &&
      this.connection &&
      this.verifiedHostServerId !== null &&
      this.verifiedHostServerId === this.connection.serverId
    ) {
      const apiDomain = (this.connection.api as unknown as Record<string, { subscribe?: (h: (e: unknown) => void) => () => void }>)[domain];
      return apiDomain?.subscribe?.(handler) ?? (() => {});
    }
    const fallback = this.fallbackHostPaseo();
    if (this.state === "legacy_daemon" && fallback) {
      const apiDomain = (fallback as unknown as Record<string, { subscribe?: (h: (e: unknown) => void) => () => void }>)[domain];
      return apiDomain?.subscribe?.(handler) ?? (() => {});
    }
    const wasEmpty = set.size === 0;
    set.add(handler);
    if (wasEmpty && this.state === "idle") {
      if (this.hostPaseo) void this.ensureApi().catch(() => {});
      else this.warmup();
    }
    return () => {
      set.delete(handler);
    };
  }

  private createDeferredHandle(
    domain: "agents" | "workspaces" | "terminals",
    target: string | DeferredHandleBase,
  ): Record<string, unknown> {
    if (
      this.state === "ready" &&
      this.connection &&
      this.verifiedHostServerId !== null &&
      this.verifiedHostServerId === this.connection.serverId
    ) {
      const apiDomain = (this.connection.api as unknown as Record<string, { ref: (t: unknown) => Record<string, unknown> }>)[domain];
      return apiDomain!.ref(target);
    }
    const id = typeof target === "string" ? target : target.id;
    let bound: Record<string, unknown> | null = null;
    let binding: Promise<Record<string, unknown>> | null = null;
    const ensureHandle = (): Promise<Record<string, unknown>> => {
      if (bound) return Promise.resolve(bound);
      if (binding) return binding;
      let promise!: Promise<Record<string, unknown>>;
      promise = this.ensureApi()
        .then((api) => {
          const apiDomain = (api as unknown as Record<string, { ref: (t: unknown) => Record<string, unknown> }>)[domain];
          bound = apiDomain!.ref(target);
          return bound;
        })
        .finally(() => {
          if (binding === promise) binding = null;
        });
      binding = promise;
      return promise;
    };

    const makeSubProxy = (subKey: string) =>
      new Proxy<Record<string, unknown>>(
        {},
        {
          get(_t, prop) {
            if (typeof prop !== "string") return undefined;
            if (prop === "subscribe") {
              return (...args: unknown[]) => {
                let cancelled = false;
                let inner: ((() => void) & { ready?: Promise<void>; subscriptionId?: string | null }) | null = null;
                const ready = ensureHandle().then(async (handle) => {
                  if (cancelled) return;
                  const sub = handle[subKey] as
                    | { subscribe?: (...a: unknown[]) => (() => void) & { ready?: Promise<void>; subscriptionId?: string | null } }
                    | undefined;
                  if (typeof sub?.subscribe !== "function") {
                    throw new Error(`Method ${domain}.ref.${subKey}.subscribe is unavailable`);
                  }
                  const unsub = sub.subscribe(...args);
                  if (cancelled) {
                    unsub();
                    return;
                  }
                  inner = unsub;
                  if (unsub.ready) await unsub.ready;
                });
                // Prevent unhandled rejection if caller does not await `.ready` (e.g. queue/backgroundWork).
                ready.catch(() => {});
                const stop = (() => {
                  cancelled = true;
                  inner?.();
                }) as (() => void) & { readonly ready: Promise<void>; readonly subscriptionId: string | null };
                Object.defineProperty(stop, "ready", { value: ready, enumerable: true });
                Object.defineProperty(stop, "subscriptionId", {
                  get: () => inner?.subscriptionId ?? null,
                  enumerable: true,
                });
                return stop;
              };
            }
            return async (...args: unknown[]) => {
              const handle = await ensureHandle();
              const sub = handle[subKey] as Record<string, (...a: unknown[]) => unknown> | undefined;
              const fn = sub?.[prop];
              if (typeof fn !== "function") {
                throw new Error(`Method ${domain}.ref.${subKey}.${prop} is unavailable`);
              }
              return fn.apply(sub, args);
            };
          },
        },
      );

    return new Proxy<Record<string, unknown>>(
      {},
      {
        get(_t, prop) {
          if (prop === "id") return id;
          if (prop === "then") return undefined;
          if (bound) {
            const val = bound[prop as string];
            return typeof val === "function" ? val.bind(bound) : val;
          }
          if (prop === "current") {
            return () => (typeof target === "string" ? null : target);
          }
          if (
            prop === "timeline" ||
            prop === "backgroundWork" ||
            prop === "queue" ||
            prop === "agents" ||
            prop === "terminals" ||
            prop === "providerSubagents"
          ) {
            return makeSubProxy(prop);
          }
          if (typeof prop === "string" && typeof target === "object" && target !== null && Object.hasOwn(target, prop)) {
            return (target as unknown as Record<string, unknown>)[prop];
          }
          if (prop === "subscribe") {
            return (handler: (event: unknown) => void) => {
              let cancelled = false;
              let stop: (() => void) | null = null;
              void ensureHandle()
                .then((handle) => {
                  if (cancelled) return;
                  const fn = handle.subscribe as ((h: (e: unknown) => void) => () => void) | undefined;
                  stop = fn ? fn.call(handle, handler) : null;
                })
                .catch(() => {});
              return () => {
                cancelled = true;
                stop?.();
              };
            };
          }
          if (typeof prop !== "string") return undefined;
          return async (...args: unknown[]) => {
            const handle = await ensureHandle();
            const fn = handle[prop];
            if (typeof fn !== "function") {
              throw new Error(`Method ${domain}.ref.${prop} is unavailable`);
            }
            return (fn as (...a: unknown[]) => unknown).apply(handle, args);
          };
        },
      },
    );
  }

  private createDeferredPaseoProxy(): ServerPaseo {
    const bridge = this;
    const wrapDomain = (
      domain: "agents" | "workspaces" | "hosts" | "providers" | "projects" | "terminals" | "config",
    ) =>
      new Proxy<Record<string, unknown>>(
        {},
        {
          get(_t, prop) {
            if (typeof prop !== "string") return undefined;
            if (prop === "ref" && (domain === "agents" || domain === "workspaces" || domain === "terminals")) {
              return (target: string | DeferredHandleBase) => bridge.createDeferredHandle(domain, target);
            }
            if (
              prop === "subscribe" &&
              (domain === "agents" ||
                domain === "workspaces" ||
                domain === "providers" ||
                domain === "projects")
            ) {
              const listenerSet =
                domain === "agents"
                  ? bridge.agentListeners
                  : domain === "workspaces"
                    ? bridge.workspaceListeners
                    : domain === "providers"
                      ? bridge.providerListeners
                      : bridge.projectListeners;
              return (handler: (event: unknown) => void) =>
                bridge.registerListener(domain, listenerSet, handler);
            }
            return async (...args: unknown[]) => {
              const api = await bridge.ensureApi();
              const targetDomain = (api as unknown as Record<string, Record<string, unknown>>)[domain];
              const fn = targetDomain?.[prop];
              if (typeof fn !== "function") {
                throw new Error(`Method paseo.${domain}.${prop} is unavailable`);
              }
              return (fn as (...a: unknown[]) => unknown).apply(targetDomain, args);
            };
          },
        },
      );

    const domains = {
      agents: wrapDomain("agents"),
      workspaces: wrapDomain("workspaces"),
      hosts: wrapDomain("hosts"),
      providers: wrapDomain("providers"),
      projects: wrapDomain("projects"),
      terminals: wrapDomain("terminals"),
      config: wrapDomain("config"),
    };

    return new Proxy<Record<string, unknown>>(domains, {
      get(target, prop) {
        if (prop === "then") return undefined;
        if (prop in target) return target[prop as keyof typeof target];
        if (
          bridge.state === "ready" &&
          bridge.connection &&
          bridge.verifiedHostServerId !== null &&
          bridge.verifiedHostServerId === bridge.connection.serverId
        ) {
          const val = (bridge.connection.api as unknown as Record<string | symbol, unknown>)[prop];
          return typeof val === "function" ? val.bind(bridge.connection.api) : val;
        }
        if (bridge.hostPaseo) {
          const val = (bridge.hostPaseo as unknown as Record<string | symbol, unknown>)[prop];
          return typeof val === "function" ? val.bind(bridge.hostPaseo) : val;
        }
        return undefined;
      },
    }) as unknown as ServerPaseo;
  }

  async dispose(): Promise<void> {
    if (this.state === "disposed") return;
    this.state = "disposed";
    for (const stop of this.unsubscribes) {
      try {
        stop();
      } catch {
      }
    }
    this.unsubscribes.clear();
    this.agentListeners.clear();
    this.workspaceListeners.clear();
    this.providerListeners.clear();
    this.projectListeners.clear();
    this.pendingListenersAttachedTo = null;
    this.verifiedHostServerId = null;
    this.verifyingHost = null;
    const conn = this.connection;
    this.connection = null;
    this.proxyPaseo = null;
    if (conn) {
      await conn.close().catch(() => {});
    }
  }
}

export function wrapPluginServerForProjectless(
  rawServer: PluginServerContext,
  options: ProjectlessBridgeOptions,
): { readonly server: PluginServerContext; readonly bridge: ProjectlessPaseoBridge; readonly dispose: () => Promise<void> } {
  const rawExtras = rawServer as unknown as {
    paseo?: ServerPaseo;
    host?: { serverId?: unknown };
  };
  const persistentHostPaseo = options.hostPaseo ?? rawExtras.paseo;
  const hostServerId =
    options.hostServerId ??
    (typeof rawExtras.host?.serverId === "string" && rawExtras.host.serverId.trim()
      ? rawExtras.host.serverId.trim()
      : undefined);

  const bridge = new ProjectlessPaseoBridge({
    ...options,
    ...(persistentHostPaseo ? { hostPaseo: persistentHostPaseo } : {}),
    ...(hostServerId ? { hostServerId } : {}),
  });
  if (!bridge.isEnabled()) {
    return { server: rawServer, bridge, dispose: async () => {} };
  }

  bridge.warmup();
  const wrappedTools = new WeakMap<AgentToolDefinition, AgentToolDefinition>();

  const wrapTool = (tool: AgentToolDefinition): AgentToolDefinition => {
    if (typeof tool.execute !== "function") return tool;
    const cached = wrappedTools.get(tool);
    if (cached) return cached;
    const origExecute = tool.execute;
    const wrapped: AgentToolDefinition = {
      ...tool,
      execute(input, ctx) {
        return origExecute(input, { ...ctx, paseo: bridge.getPaseo(ctx.paseo) });
      },
    };
    wrappedTools.set(tool, wrapped);
    wrappedTools.set(wrapped, wrapped);
    return wrapped;
  };

  const wrapHandlerCtx = <TCtx extends { paseo?: ServerPaseo }>(ctx: TCtx): TCtx =>
    ctx && ctx.paseo ? { ...ctx, paseo: bridge.getPaseo(ctx.paseo) } : ctx;

  const wrapHookHandler = (
    name: string,
    handler: (...args: unknown[]) => unknown,
  ): ((...args: unknown[]) => Promise<unknown>) => {
    return async (payload: unknown, rawCtx?: unknown) => {
      const ctx =
        rawCtx && typeof rawCtx === "object"
          ? wrapHandlerCtx(rawCtx as { paseo?: ServerPaseo })
          : rawCtx;
      const result = await handler(payload, ctx);
      if (
        (name === "agent.open.before" || name === "agent.session_open") &&
        result &&
        typeof result === "object" &&
        "tools" in result &&
        Array.isArray((result as { tools?: unknown }).tools)
      ) {
        const res = result as { tools: AgentToolDefinition[] };
        return { ...res, tools: res.tools.map(wrapTool) };
      }
      return result;
    };
  };

  const server = new Proxy(rawServer, {
    get(target, prop, receiver) {
      if (prop === "paseo" && persistentHostPaseo) {
        return bridge.getPaseo(persistentHostPaseo);
      }
      if (prop === "handle") {
        return (contract: unknown, handler: (input: unknown, ctx: { paseo?: ServerPaseo }) => unknown) =>
          (target.handle as (c: unknown, h: unknown) => unknown)(
            contract,
            (input: unknown, ctx: { paseo?: ServerPaseo }) => handler(input, wrapHandlerCtx(ctx)),
          );
      }
      if (prop === "addHook" || prop === "on" || prop === "before") {
        const orig = Reflect.get(target, prop, receiver) as
          | ((name: string, handler: (...args: unknown[]) => unknown) => unknown)
          | undefined;
        if (typeof orig !== "function") return orig;
        return (name: string, handler: (...args: unknown[]) => unknown) =>
          orig.call(target, name, wrapHookHandler(name, handler));
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });

  return {
    server,
    bridge,
    dispose: () => bridge.dispose(),
  };
}
