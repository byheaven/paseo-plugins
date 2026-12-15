import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { resolvePaseoHome } from "./paths";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function decodeRpcErrorMessage(
  payload: Record<string, unknown> | undefined,
  fallback: string,
): string {
  if (!payload) return fallback;
  const err =
    (typeof payload.error === "string" && payload.error.trim()) ||
    (typeof payload.message === "string" && payload.message.trim()) ||
    "";
  const code = typeof payload.code === "string" && payload.code.trim() ? payload.code.trim() : "";
  if (err && code && !err.includes(code)) return `${err} (${code})`;
  if (err) return err;
  if (code) return `${fallback} (${code})`;
  return fallback;
}

export function parseLoopbackDaemonWsUrl(listen: string): string {
  const parts = listen
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  for (const part of parts) {
    // Skip Unix domain sockets, named pipes, and non-TCP paths.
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
    readFile(join(home, "local-credential"), "utf8"),
    readFile(join(home, "config.json"), "utf8").catch(() => "{}"),
  ]);
  const credential = rawCred.trim();
  if (!credential) {
    throw new Error("Local daemon credential missing");
  }

  let listen = "";
  try {
    const parsed = JSON.parse(rawConfig.replace(/^\uFEFF/, "")) as { daemon?: { listen?: unknown } };
    if (typeof parsed.daemon?.listen === "string") {
      listen = parsed.daemon.listen;
    }
  } catch {
  }

  const wsUrl = parseLoopbackDaemonWsUrl(listen);
  // Final guard: never transmit localCredential to a non-loopback host.
  const verify = new URL(wsUrl);
  if (!LOOPBACK_HOSTS.has(verify.hostname.toLowerCase())) {
    throw new Error(`Refusing to send local daemon credential to non-loopback host ${verify.hostname}`);
  }
  return { wsUrl, credential };
}

export async function invokePluginRpc<TOutput = unknown>(params: {
  serverId: string | null;
  pluginId: string;
  method: string;
  input: unknown;
  timeoutMs?: number;
}): Promise<TOutput> {
  const { wsUrl, credential } = await resolveLocalDaemonTarget();
  const timeoutMs = params.timeoutMs ?? 4_500;
  const routeRequestId = randomUUID();
  const rpcRequestId = randomUUID();
  const scopeId = randomUUID();
  const clientId = `paseo-smart-router-rpc-${Date.now().toString(36)}`;

  return new Promise<TOutput>((resolve, reject) => {
    let settled = false;
    let stage: "init" | "opening_route" | "awaiting_hello" | "invoking" = "init";
    let routeId: string | null = null;
    const ws = new WebSocket(wsUrl);

    const finish = (error: Error | null, output?: TOutput) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (ws.readyState === WebSocket.OPEN) {
        if (routeId) {
          try {
            ws.send(
              JSON.stringify({
                type: "session",
                message: { type: "hosts.route.close.request", routeId },
              }),
            );
          } catch {
          }
        } else if (stage === "opening_route") {
          try {
            ws.send(
              JSON.stringify({
                type: "session",
                message: { type: "hosts.route.cancel.request", scopeId },
              }),
            );
          } catch {
          }
        }
      }
      try {
        ws.close();
      } catch {
      }
      if (error) reject(error);
      else resolve(output as TOutput);
    };

    const timer = setTimeout(() => {
      finish(new Error(`Timed out calling ${params.method} on host ${params.serverId}`));
    }, timeoutMs);

    const sendFrame = (innerPayload: Record<string, unknown>) => {
      if (params.serverId === null) {
        ws.send(JSON.stringify(innerPayload));
        return;
      }
      if (!routeId) return;
      ws.send(
        JSON.stringify({
          type: "session",
          message: {
            type: "hosts.route.frame.request",
            routeId,
            data: JSON.stringify(innerPayload),
            binary: false,
          },
        }),
      );
    };

    const handleInnerMessage = (msg: Record<string, unknown>) => {
      const msgType = typeof msg.type === "string" ? msg.type : "";
      if (msgType === "status" && stage === "awaiting_hello") {
        const payload = msg.payload as Record<string, unknown> | undefined;
        if (payload?.status === "server_info") {
          stage = "invoking";
          sendFrame({
            type: "session",
            message: {
              type: "plugin.rpc.invoke.request",
              requestId: rpcRequestId,
              pluginId: params.pluginId,
              method: params.method,
              input: params.input,
            },
          });
        }
        return;
      }

      if (msgType === "plugin.rpc.invoke.response") {
        const payload = msg.payload as
          | { requestId?: string; output?: TOutput; error?: string }
          | undefined;
        if (payload?.requestId !== rpcRequestId) return;
        if (payload.error) {
          finish(new Error(payload.error));
        } else {
          finish(null, payload.output);
        }
        return;
      }

      if (msgType === "rpc_error") {
        const payload = msg.payload as Record<string, unknown> | undefined;
        if (payload?.requestId && payload.requestId !== rpcRequestId) return;
        finish(new Error(decodeRpcErrorMessage(payload, `Remote RPC error on ${params.serverId}`)));
      }
    };

    ws.addEventListener("open", () => {
      ws.send(
        JSON.stringify({
          type: "hello",
          clientId,
          clientType: "cli",
          protocolVersion: 1,
          auth: { kind: "localCredential", token: credential },
          capabilities: {},
        }),
      );
    });

    ws.addEventListener("message", (event) => {
      let envelope: { type?: unknown; message?: Record<string, unknown> };
      try {
        const text = typeof event.data === "string" ? event.data : String(event.data);
        envelope = JSON.parse(text) as { type?: unknown; message?: Record<string, unknown> };
      } catch {
        return;
      }
      if (envelope.type !== "session" || !envelope.message || typeof envelope.message !== "object") {
        return;
      }
      const msg = envelope.message;
      const msgType = typeof msg.type === "string" ? msg.type : "";

      if (params.serverId === null) {
        if (stage === "init") stage = "awaiting_hello";
        handleInnerMessage(msg);
        return;
      }

      if (stage === "init" && msgType === "status") {
        const payload = msg.payload as Record<string, unknown> | undefined;
        if (payload?.status !== "server_info") return;
        stage = "opening_route";
        ws.send(
          JSON.stringify({
            type: "session",
            message: {
              type: "hosts.route.open.request",
              requestId: routeRequestId,
              serverId: params.serverId,
              scopeId,
            },
          }),
        );
        return;
      }

      if (stage === "opening_route") {
        if (msgType === "hosts.route.open.response") {
          const payload = msg.payload as { requestId?: string; routeId?: string; error?: string } | undefined;
          if (payload?.requestId !== routeRequestId) return;
          if (!payload.routeId) {
            finish(new Error(payload.error || `Failed to route to ${params.serverId}`));
            return;
          }
          routeId = payload.routeId;
          stage = "awaiting_hello";
          sendFrame({
            type: "hello",
            clientId: `${clientId}-remote`,
            clientType: "cli",
            protocolVersion: 1,
            capabilities: {},
          });
          return;
        }
        if (msgType === "rpc_error") {
          const payload = msg.payload as Record<string, unknown> | undefined;
          if (payload?.requestId && payload.requestId !== routeRequestId) return;
          finish(new Error(decodeRpcErrorMessage(payload, `Failed to open route to ${params.serverId}`)));
        }
        return;
      }

      if (routeId) {
        if (msgType === "hosts.route.closed") {
          const payload = msg.payload as { subscriptionId?: string; message?: string; error?: string } | undefined;
          if (payload?.subscriptionId === routeId) {
            finish(
              new Error(payload.error || payload.message || `Remote route to ${params.serverId} closed`),
            );
          }
          return;
        }
        if (msgType === "hosts.route.frame") {
          const payload = msg.payload as { subscriptionId?: string; data?: string } | undefined;
          if (payload?.subscriptionId !== routeId || typeof payload.data !== "string") return;
          try {
            const inner = JSON.parse(payload.data) as {
              type?: unknown;
              message?: Record<string, unknown>;
            };
            if (inner.type === "session" && inner.message && typeof inner.message === "object") {
              handleInnerMessage(inner.message);
            }
          } catch {
          }
        }
      }
    });

    ws.addEventListener("error", () => {
      finish(new Error(`Local daemon WebSocket error (${wsUrl})`));
    });

    ws.addEventListener("close", (event) => {
      if (!settled) {
        finish(new Error(`Local daemon socket closed (${event.code} ${event.reason})`));
      }
    });
  });
}
