import { createHostChannelTransport, createLeanHostClient, parseHostTarget } from "@getpaseo/client/node";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { resolvePaseoHome } from "./paths";
import { PROJECTLESS_CLIENT_CAPABILITIES } from "./projectless-paseo";

export interface LocalDaemonTarget {
  endpoint: string;
  serverId: string;
  credential?: string;
}

function running(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function legacyLoopback(listen: unknown): string | null {
  if (typeof listen !== "string") return null;
  for (const binding of listen.split(",")) {
    const match = /^(127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1?\]):(\d{1,5})$/i.exec(binding.trim());
    if (!match || Number(match[2]) < 1 || Number(match[2]) > 65535) continue;
    return (match[1]!.startsWith("[") ? "[::1]:" : "127.0.0.1:") + match[2];
  }
  return null;
}

export async function resolveLocalDaemonTarget(): Promise<LocalDaemonTarget> {
  const home = resolvePaseoHome();
  const read = async (name: string) =>
    JSON.parse(await readFile(join(home, name), "utf8")) as Record<string, unknown>;
  const lock = await read("paseo.pid");
  const { listen } = lock;
  const serverId = lock.serverId ?? (await readFile(join(home, "server-id"), "utf8").catch(() => "")).trim();
  if (typeof serverId !== "string" || !serverId || !running(lock.pid)) {
    throw new Error("No running local Paseo owner");
  }

  // An older desktop supervisor can leave publication to the current worker.
  let endpoint = lock.ownerEndpoint;
  if (!endpoint && listen) {
    const worker = await read("worker-owner-endpoint.json").catch(() => null);
    if (worker?.supervisorPid === lock.pid && worker?.serverId === serverId && running(worker.pid)) {
      endpoint = worker.ownerEndpoint;
    }
  }
  if (typeof endpoint === "string" && endpoint) {
    const target = parseHostTarget(endpoint);
    if (target.kind !== "socket" || !target.socketPath || target.offer) {
      throw new Error("Paseo owner endpoint must be local IPC");
    }
    return { endpoint, serverId };
  }

  // Pre-IPC daemons issue a token for the exact loopback listener in their PID lock.
  const loopback = legacyLoopback(listen);
  if (loopback) {
    const credential = (await readFile(join(home, "local-credential"), "utf8").catch(() => "")).trim();
    if (/^[A-Za-z0-9_-]{43}$/.test(credential)) return { endpoint: loopback, serverId, credential };
  }
  throw new Error("Local Paseo owner endpoint unavailable");
}

type HostClient = ReturnType<typeof createLeanHostClient>;

export async function withHostClient<T>(
  serverId: string | null,
  timeoutMs: number,
  run: (client: HostClient) => Promise<T>,
  resolveTarget = resolveLocalDaemonTarget,
): Promise<T> {
  const target = await resolveTarget();
  const options = {
    clientType: "cli" as const,
    capabilities: { ...PROJECTLESS_CLIENT_CAPABILITIES },
    reconnect: { enabled: false },
    connectTimeoutMs: timeoutMs,
  };
  const local = createLeanHostClient(target.endpoint, {
    ...options,
    clientId: randomUUID(),
    ...(target.credential ? { legacyLocalCredential: target.credential } : {}),
  });
  let remote: HostClient | undefined;
  let closed = false;
  const connect = async (client: HostClient, expected: string) => {
    await client.connect();
    if (closed || client.getLastServerInfoMessage()?.serverId !== expected) {
      throw new Error("Paseo host identity mismatch or connection expired");
    }
  };
  const execute = async () => {
    await connect(local, target.serverId);
    if (!serverId || serverId === target.serverId) return run(local);
    const scope = randomUUID();
    remote = createLeanHostClient(target.endpoint, {
      ...options,
      clientId: scope,
      transportFactory: createHostChannelTransport(local, serverId, scope, null),
    });
    await connect(remote, serverId);
    return run(remote);
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      execute(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Paseo host request timed out")), timeoutMs);
      }),
    ]);
  } finally {
    closed = true;
    clearTimeout(timer);
    await remote?.close().catch(() => {});
    await local.close().catch(() => {});
  }
}

export async function invokePluginRpc<TOutput = unknown>(params: {
  serverId: string | null;
  pluginId: string;
  method: string;
  input: unknown;
  timeoutMs?: number;
}): Promise<TOutput> {
  return withHostClient(params.serverId, params.timeoutMs ?? 4_500, (client) =>
    client.invokePluginRpc(params.pluginId, params.method, params.input) as Promise<TOutput>,
  );
}
