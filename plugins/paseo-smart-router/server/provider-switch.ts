import { randomUUID } from "node:crypto";
import { decodeRpcErrorMessage, resolveLocalDaemonTarget } from "./host-rpc";

export interface ProviderSwitchParams {
  agentId: string;
  provider: string;
  model: string;
  modeId?: string | null;
  thinkingOptionId?: string | null;
  providerOptions?: Record<string, unknown> | null;
  text: string;
  messageId: string;
  serverId?: string | null;
}

const SWITCH_TIMEOUT_MS = 20_000;

function buildSwitchMessage(params: ProviderSwitchParams, requestId: string): Record<string, unknown> {
  return {
    type: "agent.provider.switch.request",
    requestId,
    agentId: params.agentId,
    provider: params.provider,
    model: params.model,
    ...(params.modeId ? { modeId: params.modeId } : {}),
    ...(params.thinkingOptionId ? { thinkingOptionId: params.thinkingOptionId } : {}),
    ...(params.providerOptions && Object.keys(params.providerOptions).length > 0
      ? { providerOptions: params.providerOptions }
      : {}),
    text: params.text,
    messageId: params.messageId,
    activeTurnBehavior: "queue",
  };
}

export interface SetAgentModeNotice {
  type: string;
  message: string;
}

export interface SetAgentModeResult {
  notice: SetAgentModeNotice | null;
}

export function normalizeSetAgentModeNotice(raw: unknown): SetAgentModeNotice | null {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed ? { type: "info", message: trimmed } : null;
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as { type?: unknown; message?: unknown };
    if (typeof obj.message === "string" && obj.message.trim()) {
      return {
        type: typeof obj.type === "string" && obj.type.trim() ? obj.type.trim() : "info",
        message: obj.message.trim(),
      };
    }
  }
  return null;
}

export interface SetAgentModeParams {
  agentId: string;
  modeId: string;
  expectedProvider?: string | null;
  resolveTarget?: () => Promise<{ wsUrl: string; credential: string }>;
}

export function setAgentModeInPlace(params: SetAgentModeParams): Promise<SetAgentModeResult> {
  return sendAgentModeChange(Promise.resolve(params), params.resolveTarget);
}

// Antigravity locks Full access once a prompt starts. Only the handshake can run before creation.
export function prepareAgentModeChange(resolveTarget = resolveLocalDaemonTarget) {
  let release!: (change: SetAgentModeParams | null) => void;
  const request = new Promise<SetAgentModeParams | null>((resolve) => { release = resolve; });
  let expired = false;
  const result = sendAgentModeChange(request, resolveTarget);
  void result.catch(() => { expired = true; });
  return {
    apply(params: SetAgentModeParams) {
      if (expired) return setAgentModeInPlace({ ...params, resolveTarget });
      release(params);
      return result;
    },
    cancel() { release(null); },
  };
}

async function sendAgentModeChange(
  request: Promise<SetAgentModeParams | null>,
  resolveTarget = resolveLocalDaemonTarget,
): Promise<SetAgentModeResult> {
  const { wsUrl, credential } = await resolveTarget();
  const requestId = randomUUID();
  const clientId = `paseo-smart-router-mode-${requestId}`;

  return await new Promise<SetAgentModeResult>((resolve, reject) => {
    let settled = false;
    let sent = false;
    const ws = new WebSocket(wsUrl);

    const finish = (error?: Error, result?: SetAgentModeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
      }
      if (error) reject(error);
      else resolve(result ?? { notice: null });
    };

    const timer = setTimeout(() => {
      finish(new Error("Timed out waiting for set_agent_mode_response"));
    }, SWITCH_TIMEOUT_MS);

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

      if (!sent && msgType === "status") {
        const payload = msg.payload as Record<string, unknown> | undefined;
        if (payload?.status !== "server_info") return;
        sent = true;
        void request.then((params) => {
          if (settled) return;
          if (!params) return finish();
          timer.refresh();
          ws.send(JSON.stringify({
            type: "session",
            message: {
              type: "set_agent_mode_request",
              requestId,
              agentId: params.agentId,
              modeId: params.modeId,
              ...(params.expectedProvider ? { expectedProvider: params.expectedProvider } : {}),
            },
          }));
        }).catch(finish);
        return;
      }

      if (msgType === "set_agent_mode_response") {
        const payload = msg.payload as
          | { requestId?: string; accepted?: boolean; error?: string; notice?: unknown }
          | undefined;
        if (payload?.requestId !== requestId) return;
        if (payload.accepted) {
          finish(undefined, { notice: normalizeSetAgentModeNotice(payload.notice) });
        } else {
          finish(new Error(payload.error || "set_agent_mode_request rejected"));
        }
        return;
      }

      if (msgType === "rpc_error") {
        const payload = msg.payload as Record<string, unknown> | undefined;
        if (payload?.requestId && payload.requestId !== requestId) return;
        finish(new Error(decodeRpcErrorMessage(payload, "Daemon RPC error during set_agent_mode")));
      }
    });

    ws.addEventListener("error", () => {
      finish(new Error(`Local daemon WebSocket error (${wsUrl})`));
    });

    ws.addEventListener("close", (event) => {
      if (!settled) {
        finish(new Error(`Local daemon closed socket before set_agent_mode response (${event.code} ${event.reason})`));
      }
    });
  });
}

export async function switchAgentProviderInPlace(params: ProviderSwitchParams): Promise<void> {
  const { wsUrl, credential } = await resolveLocalDaemonTarget();
  const requestId = randomUUID();
  const routeRequestId = randomUUID();
  const scopeId = randomUUID();
  const clientId = `paseo-smart-router-switch-${Date.now().toString(36)}`;
  const targetServerId = params.serverId?.trim() || null;

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let stage: "init" | "opening_route" | "remote_hello" | "switching" = "init";
    let routeId: string | null = null;
    const ws = new WebSocket(wsUrl);

    const finish = (error?: Error) => {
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
      else resolve();
    };

    const timer = setTimeout(() => {
      finish(new Error("Timed out waiting for agent.provider.switch.response"));
    }, SWITCH_TIMEOUT_MS);

    const sendRemoteFrame = (innerPayload: Record<string, unknown>) => {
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

    const handleSwitchSessionMessage = (msg: Record<string, unknown>, sendSwitch: () => void) => {
      const msgType = typeof msg.type === "string" ? msg.type : "";
      if (msgType === "status" && stage !== "switching") {
        const payload = msg.payload as Record<string, unknown> | undefined;
        if (payload?.status === "server_info") {
          const features = payload.features as Record<string, unknown> | undefined;
          if (features?.providerSwitching !== true) {
            finish(new Error("Target daemon does not support in-place provider switching"));
            return;
          }
          stage = "switching";
          sendSwitch();
        }
        return;
      }

      if (msgType === "agent.provider.switch.response") {
        const payload = msg.payload as { requestId?: string; accepted?: boolean; error?: string } | undefined;
        if (payload?.requestId !== requestId) return;
        if (payload.accepted) finish();
        else finish(new Error(payload.error || "agent.provider.switch.request rejected"));
        return;
      }

      if (msgType === "rpc_error") {
        const payload = msg.payload as Record<string, unknown> | undefined;
        if (payload?.requestId && payload.requestId !== requestId) return;
        finish(new Error(decodeRpcErrorMessage(payload, "Daemon RPC error during provider switch")));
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

      if (stage === "init" && msgType === "status") {
        const payload = msg.payload as Record<string, unknown> | undefined;
        if (payload?.status !== "server_info") return;
        const localServerId = typeof payload.serverId === "string" ? payload.serverId : null;

        if (targetServerId && localServerId && targetServerId !== localServerId) {
          stage = "opening_route";
          ws.send(
            JSON.stringify({
              type: "session",
              message: {
                type: "hosts.route.open.request",
                requestId: routeRequestId,
                serverId: targetServerId,
                scopeId,
              },
            }),
          );
          return;
        }

        handleSwitchSessionMessage(msg, () => {
          ws.send(
            JSON.stringify({
              type: "session",
              message: buildSwitchMessage(params, requestId),
            }),
          );
        });
        return;
      }

      if (stage === "opening_route") {
        if (msgType === "hosts.route.open.response") {
          const payload = msg.payload as { requestId?: string; routeId?: string; error?: string } | undefined;
          if (payload?.requestId !== routeRequestId) return;
          if (!payload.routeId) {
            finish(new Error(payload.error || `Failed to open route to host ${targetServerId}`));
            return;
          }
          routeId = payload.routeId;
          stage = "remote_hello";
          sendRemoteFrame({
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
          finish(new Error(decodeRpcErrorMessage(payload, `Failed to route to host ${targetServerId}`)));
        }
        return;
      }

      if (routeId) {
        if (msgType === "hosts.route.closed") {
          const payload = msg.payload as { subscriptionId?: string; message?: string } | undefined;
          if (payload?.subscriptionId === routeId) {
            finish(new Error(payload.message || `Remote host ${targetServerId} route closed`));
          }
          return;
        }
        if (msgType === "hosts.route.frame") {
          const payload = msg.payload as { subscriptionId?: string; data?: string } | undefined;
          if (payload?.subscriptionId !== routeId || typeof payload.data !== "string") return;
          let inner: { type?: unknown; message?: Record<string, unknown> };
          try {
            inner = JSON.parse(payload.data) as { type?: unknown; message?: Record<string, unknown> };
          } catch {
            return;
          }
          if (inner.type !== "session" || !inner.message || typeof inner.message !== "object") return;
          handleSwitchSessionMessage(inner.message, () => {
            sendRemoteFrame({
              type: "session",
              message: buildSwitchMessage(params, requestId),
            });
          });
        }
        return;
      }

      handleSwitchSessionMessage(msg, () => {
        ws.send(
          JSON.stringify({
            type: "session",
            message: buildSwitchMessage(params, requestId),
          }),
        );
      });
    });

    ws.addEventListener("error", () => {
      finish(new Error(`Local daemon WebSocket error (${wsUrl})`));
    });

    ws.addEventListener("close", (event) => {
      if (!settled) {
        finish(new Error(`Local daemon closed socket before response (${event.code} ${event.reason})`));
      }
    });
  });
}
