import assert from "node:assert/strict";
import test from "node:test";
import { LAST_ERROR_METADATA_KEY } from "../shared/ask-card.ts";
import type { NormalizedUsageReport } from "../shared/auto-resume.ts";
import { classifyErrorForRetry } from "../shared/error-retry.ts";
import {
  PI_FALLBACK_METADATA_KEY,
  detectPiGoogleUltraFallback,
  isPiGoogleUltraSession,
  mapPiGoogleUltraToAntigravity,
  parsePiFallbackRecord,
  selectAntigravityFallbackTarget,
} from "../shared/pi-fallback.ts";
import { PiFallbackCoordinator } from "./pi-fallback.ts";
import type { ProviderSwitchParams } from "./provider-switch.ts";

const NOW_MS = Date.parse("2026-12-10T08:00:00.000Z");

function makeAvailableAgyReport(usedPct = 40): NormalizedUsageReport {
  return {
    sourceId: "better-paseo-antigravity",
    status: "available",
    planLabel: "Ultra",
    windows: [
      {
        id: "gemini-5h",
        label: "Gemini · 5h",
        usedPct,
        remainingPct: 100 - usedPct,
        resetsAt: "2026-12-10T11:00:00.000Z",
      },
      {
        id: "gemini-weekly",
        label: "Gemini · Weekly",
        usedPct,
        remainingPct: 100 - usedPct,
        resetsAt: "2026-12-13T00:30:00.000Z",
      },
    ],
    balances: [],
  };
}

function createMockPaseo(agentInput: Record<string, unknown>, options?: { workspaceBackground?: boolean }) {
  const agent: Record<string, unknown> = {
    id: "agent-pi-1",
    workspaceId: "ws-main",
    title: "Pi Session",
    provider: "pi",
    model: "google-ai-ultra/gemini-4-neon",
    thinkingOptionId: "high",
    cwd: "/Users/demo/project",
    status: "error",
    background: false,
    internal: false,
    archivedAt: null,
    activeTurn: null,
    lastError: null,
    attentionReason: "error",
    attentionTimestamp: new Date(NOW_MS).toISOString(),
    lastUserMessageAt: new Date(NOW_MS - 10_000).toISOString(),
    pendingPermissions: [],
    labels: {},
    metadata: {},
    runtimeInfo: { model: "google-ai-ultra/gemini-4-neon" },
    persistence: { sessionId: "sess-pi-1" },
    timeline: [],
    ...agentInput,
  };

  const paseo = {
    hosts: {
      async list() {
        return { self: { serverId: "srv_demo", label: "Host A" }, hosts: [] };
      },
    },
    workspaces: {
      ref(id: string) {
        return {
          async refresh() {
            return { id, background: options?.workspaceBackground ?? false };
          },
        };
      },
    },
    agents: {
      ref(id: string) {
        return {
          async refresh() {
            return id === agent.id ? { agent } : null;
          },
          async setMetadata(patch: Record<string, unknown>) {
            const meta = (agent.metadata as Record<string, unknown>) ?? {};
            for (const [k, v] of Object.entries(patch)) {
              if (v === null) delete meta[k];
              else meta[k] = v;
            }
            agent.metadata = meta;
          },
          timeline: {
            async refetch() {
              return { entries: agent.timeline as unknown[] };
            },
          },
        };
      },
    },
  };

  return { agent, paseo: paseo as never };
}

test("classifyErrorForRetry treats premature Google Interactions stream ending as retryable transport_disconnect", () => {
  const result = classifyErrorForRetry({
    outcome: {
      kind: "failed",
      error: { message: "Google stream ended before interaction.completed" },
    },
    provider: "pi",
    errorMessages: [],
    noticeMessages: [],
    hasAssistantText: false,
    hasToolResults: false,
    nowMs: NOW_MS,
  });
  assert.equal(result.retryable, true);
  assert.equal(result.category, "transport_disconnect");
});

test("pi-fallback model mapping, metered-API exclusion, and Antigravity exhaustion guard", () => {
  assert.equal(isPiGoogleUltraSession("pi", "google-ai-ultra/gemini-4-neon"), true);
  assert.equal(isPiGoogleUltraSession("pi", "deepseek/deepseek-flash"), false);
  assert.equal(isPiGoogleUltraSession("pi", "openai/gpt-6.2-astra"), false);
  assert.equal(isPiGoogleUltraSession("better-paseo-antigravity", "google-ai-ultra/gemini-4-neon"), false);

  assert.deepEqual(mapPiGoogleUltraToAntigravity("google-ai-ultra/gemini-4-neon", "xhigh"), {
    model: "gemini-4-neon",
    thinkingOptionId: "xhigh",
  });
  assert.deepEqual(mapPiGoogleUltraToAntigravity("google-ai-ultra/gemini-4-carbon", "xhigh"), {
    model: "gemini-4-carbon",
    thinkingOptionId: "high",
  });
  assert.deepEqual(mapPiGoogleUltraToAntigravity("google-ai-ultra/gemini-3.5-flash-lite", "minimal"), {
    model: "gemini-4-hydrogen",
    thinkingOptionId: "low",
  });

  const exhaustedTarget = selectAntigravityFallbackTarget({
    model: "gemini-4-neon",
    reports: [makeAvailableAgyReport(100)],
    disabledProviders: new Set(["antigravity"]),
    nowMs: NOW_MS,
  });
  assert.equal(exhaustedTarget, null);

  const healthyTarget = selectAntigravityFallbackTarget({
    model: "gemini-4-neon",
    reports: [makeAvailableAgyReport(45)],
    disabledProviders: new Set(["antigravity"]),
    nowMs: NOW_MS,
  });
  assert.deepEqual(healthyTarget, {
    provider: "better-paseo-antigravity",
    modeId: "full-access",
  });

  assert.equal(
    detectPiGoogleUltraFallback({
      outcome: { kind: "failed", error: { message: "context_length_exceeded" } },
      errorMessages: [],
      nowMs: NOW_MS,
    }),
    null,
  );
});

test("PiFallbackCoordinator auto-switches both Bot and task sessions on OAuth expiry or monthly allowance exhaustion", async () => {
  const switches: ProviderSwitchParams[] = [];

  // Standing Bot in background workspace hitting 7-day OAuth expiry
  const botHarness = createMockPaseo(
    {
      id: "bot-flow",
      provider: "pi",
      model: "google-ai-ultra/gemini-4-neon",
      thinkingOptionId: "high",
      cwd: "/Users/demo/.paseo/plugin-data/personal-assistants/bots/primary/workspace",
      metadata: {
        "personal-assistants.bot-id": "primary",
        [LAST_ERROR_METADATA_KEY]: { message: "Session expired", occurredAt: new Date(NOW_MS).toISOString() },
      },
      timeline: [
        { turnId: "t-1", timestamp: new Date(NOW_MS - 5000).toISOString(), item: { type: "user_message", text: "hi" } },
      ],
    },
    { workspaceBackground: true },
  );

  const coord = new PiFallbackCoordinator({
    now: () => NOW_MS,
    probeUsage: async () => [makeAvailableAgyReport(35)],
    readDisabledProviders: async () => new Set(["antigravity"]),
    switchProvider: async (params) => {
      switches.push(params);
    },
  });

  const botRes = await coord.onTurnAfter(
    {
      agent: botHarness.agent as never,
      outcome: {
        kind: "failed",
        error: { message: "No credentials for provider: google-ai-ultra. Run /login google-ai-ultra to sign in again." },
      },
      turnId: "t-1",
    },
    botHarness.paseo,
  );
  assert.equal(botRes.handled, true);
  assert.equal(switches.length, 1);
  assert.equal(switches[0]!.provider, "better-paseo-antigravity");
  assert.equal(switches[0]!.model, "gemini-4-neon");
  assert.equal(switches[0]!.modeId, "full-access");
  assert.equal(switches[0]!.thinkingOptionId, "high");
  assert.match(switches[0]!.text, /pi \/login google-ai-ultra/);

  const savedRecord = parsePiFallbackRecord(
    (botHarness.agent.metadata as Record<string, unknown>)[PI_FALLBACK_METADATA_KEY],
  );
  assert.equal(savedRecord?.reason, "oauth_expired");
  assert.equal((botHarness.agent.metadata as Record<string, unknown>)[LAST_ERROR_METADATA_KEY], undefined);

  // Ordinary task hitting monthly Google AI Ultra allowance exhaustion
  const taskHarness = createMockPaseo({
    id: "task-ultra",
    provider: "pi",
    model: "google-ai-ultra/gemini-4-hydrogen",
    thinkingOptionId: "high",
    timeline: [
      { turnId: "t-2", timestamp: new Date(NOW_MS - 5000).toISOString(), item: { type: "user_message", text: "run" } },
    ],
  });
  const taskRes = await coord.onTurnAfter(
    {
      agent: taskHarness.agent as never,
      outcome: {
        kind: "failed",
        error: { message: "You have reached your monthly Google AI Ultra allowance in third-party apps." },
      },
      turnId: "t-2",
    },
    taskHarness.paseo,
  );
  assert.equal(taskRes.handled, true);
  assert.equal(switches.length, 2);
  assert.equal(switches[1]!.model, "gemini-4-hydrogen");
  assert.match(switches[1]!.text, /独立月度额度/);
});

test("PiFallbackCoordinator skips metered API models, unsettled high-risk tools, and exhausted Antigravity", async () => {
  const switches: ProviderSwitchParams[] = [];
  const coord = new PiFallbackCoordinator({
    now: () => NOW_MS,
    probeUsage: async () => [makeAvailableAgyReport(20)],
    readDisabledProviders: async () => new Set(["antigravity"]),
    switchProvider: async (params) => {
      switches.push(params);
    },
  });

  // Metered DeepSeek on Pi must never auto-fallback
  const deepseekHarness = createMockPaseo({
    id: "pi-deepseek",
    provider: "pi",
    model: "deepseek/deepseek-flash",
  });
  const dsRes = await coord.onTurnAfter(
    {
      agent: deepseekHarness.agent as never,
      outcome: { kind: "failed", error: { message: "HTTP 429 rate limit exceeded" } },
      turnId: "t-ds",
    },
    deepseekHarness.paseo,
  );
  assert.equal(dsRes.handled, false);

  // Unsettled high-risk external tool call blocks silent fallback
  const highRiskHarness = createMockPaseo({
    id: "pi-high-risk",
    provider: "pi",
    model: "google-ai-ultra/gemini-4-neon",
    timeline: [
      { turnId: "t-hr", timestamp: new Date(NOW_MS - 6000).toISOString(), item: { type: "user_message", text: "push" } },
      {
        turnId: "t-hr",
        timestamp: new Date(NOW_MS - 3000).toISOString(),
        item: {
          type: "tool_call",
          callId: "c1",
          name: "bash",
          status: "running",
          detail: { command: "git push origin main" },
        },
      },
    ],
  });
  const hrRes = await coord.onTurnAfter(
    {
      agent: highRiskHarness.agent as never,
      outcome: { kind: "failed", error: { message: "HTTP 429 monthly Google AI Ultra allowance" } },
      turnId: "t-hr",
    },
    highRiskHarness.paseo,
  );
  assert.equal(hrRes.handled, false);
  assert.equal(switches.length, 0);
});
