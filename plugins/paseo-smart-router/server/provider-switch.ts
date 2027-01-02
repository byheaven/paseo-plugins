import { resolveLocalDaemonTarget, withHostClient } from "./host-rpc";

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
  resolveTarget?: typeof resolveLocalDaemonTarget;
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
  return withHostClient(null, SWITCH_TIMEOUT_MS, async (client) => {
    const params = await request;
    if (!params) return { notice: null };
    const notice = await client.setAgentMode(params.agentId, params.modeId, {
      expectedProvider: params.expectedProvider ?? undefined,
    });
    return { notice: normalizeSetAgentModeNotice(notice) };
  }, resolveTarget);
}

export async function switchAgentProviderInPlace(params: ProviderSwitchParams): Promise<void> {
  const { agentId, serverId, text, messageId, provider, model, modeId, thinkingOptionId, providerOptions } = params;
  await withHostClient(serverId?.trim() || null, SWITCH_TIMEOUT_MS, async (client) => {
    await client.sendMessage(agentId, text, {
      messageId,
      activeTurnBehavior: "queue",
      providerSwitch: {
        provider,
        model,
        ...(modeId !== undefined ? { modeId } : {}),
        ...(thinkingOptionId !== undefined ? { thinkingOptionId } : {}),
        ...(providerOptions ? { providerOptions } : {}),
      },
    });
  });
}
