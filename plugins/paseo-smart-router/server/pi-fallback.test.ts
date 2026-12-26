import { describe, expect, test } from "bun:test";
import { providerRuntimeMetaSchema } from "../shared/provider-family";
import { parseSmartRouterConfig } from "../shared/settings";
import { SmartRouterUsageCache } from "./usage-cache";
import { PiFallbackCoordinator } from "./pi-fallback";
import type { ProviderSwitchParams } from "./provider-switch";
import { resolveNativeModeForProvider } from "../shared/mode-mapping";
import {
  buildPiFallbackPrompt,
  detectPiGoogleUltraFallback,
  isPiGoogleUltraSession,
  mapPiGoogleUltraToAntigravity,
  selectAntigravityFallbackTarget,
} from "../shared/pi-fallback";
import type { NormalizedUsageReport } from "../shared/usage-types";

const NOW = Date.parse("2026-12-14T12:00:00Z");

const official = "antigravity";
const better = "better-paseo-antigravity";
const neon = "gemini-4-neon";

function catalogEntry(id: string) {
  return {
    id, label: id, available: true, disabled: false,
    models: [{ id: neon, label: neon, thinkingOptions: [{ id: "xhigh", label: "xhigh" }] }],
    modes: ["full-access", "default", "plan"].map(id => ({ id, label: id })),
    thinkingOptions: [],
  };
}

function report(sourceId: string): NormalizedUsageReport {
  return {
    sourceId, status: "available", planLabel: null, balances: [],
    observedAt: new Date(NOW).toISOString(),
    windows: [
      { id: "gemini-weekly", label: "Weekly", usedPct: 20, remainingPct: 80, resetsAt: null },
      { id: "gemini-5h", label: "5h", usedPct: 20, remainingPct: 80, resetsAt: null },
      { id: "3p-weekly", label: "Partner", usedPct: 100, remainingPct: 0, resetsAt: null },
    ],
  };
}

describe("Antigravity fallback eligibility", () => {
  const input = {
    model: neon, thinkingOptionId: "xhigh", reports: [report(official)],
    disabledProviders: new Set<string>(), catalog: [catalogEntry(official)], nowMs: NOW,
    config: parseSmartRouterConfig({}),
  };

  test("requires a live model and its requested thinking option, regardless of stale plugin reports", () => {
    const reports = [report(better), report(official)];
    expect(selectAntigravityFallbackTarget({ ...input, reports })?.id).toBe(official);
    for (const entry of [
      { ...catalogEntry(official), available: false },
      { ...catalogEntry(official), disabled: true },
      { ...catalogEntry(official), models: [] },
      { ...catalogEntry(official), models: [{ id: neon, label: neon, thinkingOptions: [] }] },
    ]) {
      expect(selectAntigravityFallbackTarget({ ...input, catalog: [entry], reports })).toBeNull();
    }
  });

  test("requires healthy subscription quota and respects account and family controls", () => {
    const exhausted = report(official);
    exhausted.windows[1] = { ...exhausted.windows[1]!, usedPct: 98, remainingPct: 2 };
    for (const reports of [
      [], [exhausted], [report(official), report(official)],
      [{ ...report(official), status: "error" as const }],
      [{ ...report(official), billingHint: "metered" as const }],
      [{ ...report(official), authStatus: "unauthenticated" as const }],
      [{ ...report(official), planLabel: "Free" }],
      [{ ...report(official), observedAt: new Date(NOW - 6 * 60_000).toISOString() }],
    ]) {
      expect(selectAntigravityFallbackTarget({ ...input, reports })).toBeNull();
    }
    for (const providerMeta of [
      [{ id: official, baseFamily: better, enabled: false }],
      [{ id: official, baseFamily: better, hasApiKeyEnv: true }],
    ]) {
      expect(selectAntigravityFallbackTarget({
        ...input, providerMeta: providerMeta.map(data => providerRuntimeMetaSchema.parse({ label: official, ...data })),
      })).toBeNull();
    }
    for (const config of [
      { providerControls: { antigravity: { paused: true } } },
      { providerControls: { antigravity: { billingMode: "metered" } } },
      { cluster: { disabledFamilies: [better] } },
    ]) {
      expect(selectAntigravityFallbackTarget({ ...input, config: parseSmartRouterConfig(config) })).toBeNull();
    }
  });
});

describe("pi-fallback", () => {
  test("detects OAuth expiry and maps google-ai-ultra models onto Antigravity", () => {
    const detected = detectPiGoogleUltraFallback({
      outcome: { kind: "failed", error: { message: "No credentials for provider: google-ai-ultra" } },
      errorMessages: [],
      nowMs: NOW,
    });
    expect(detected?.reason).toBe("oauth_expired");
    expect(mapPiGoogleUltraToAntigravity("google-ai-ultra/gemini-4-neon", "max")).toEqual({
      model: "gemini-4-neon",
      thinkingOptionId: "xhigh",
    });
    expect(mapPiGoogleUltraToAntigravity("google-ai-ultra/gemini-3.5-flash-lite", "high")).toEqual({
      model: "gemini-helium",
      thinkingOptionId: "high",
    });

    expect(
      selectAntigravityFallbackTarget({
        model: neon, reports: [report(better), report(official)],
        disabledProviders: new Set([official]),
        catalog: [catalogEntry(better), catalogEntry(official)],
        config: parseSmartRouterConfig({}),
        nowMs: NOW,
      })?.id,
    ).toBe(better);
    expect(
      buildPiFallbackPrompt({
        reason: "oauth_expired",
        targetProvider: "better-paseo-antigravity",
        targetModel: "gemini-4-neon",
      }),
    ).toContain("pi /login google-ai-ultra");

    expect(isPiGoogleUltraSession("omp", "google-ai-ultra/gemini-4-neon")).toBe(true);
    expect(isPiGoogleUltraSession("omp", "anthropic/claude-opus-5-5")).toBe(false);
    expect(
      buildPiFallbackPrompt({
        reason: "oauth_expired",
        targetProvider: "better-paseo-antigravity",
        targetModel: "gemini-4-neon",
        sourceProvider: "omp",
      }),
    ).toContain("omp login google-ai-ultra");
  });

  test("maps standard permission modes onto native OMP modes", () => {
    expect(resolveNativeModeForProvider({ requestedModeId: "full-access", targetProvider: "omp" })).toEqual({
      modeId: "full",
    });
    expect(resolveNativeModeForProvider({ requestedModeId: "accept-edits", targetProvider: "omp" })).toEqual({
      modeId: "write",
    });
    expect(resolveNativeModeForProvider({ requestedModeId: "default", targetProvider: "omp" })).toEqual({
      modeId: "ask",
    });
    expect(resolveNativeModeForProvider({ requestedModeId: "plan", targetProvider: "omp" })).toEqual({
      modeId: "ask",
    });
  });
});

describe("Google Ultra mid-turn grant loss", () => {
  for (const [message, code, origin, sourceMode = "full", expectedMode = "full-access", from = "omp"] of [
    ["invalid_grant"], ["Google sign-in ended"], ["run /login google-ai-ultra"],
    ["OAuth refresh failed", "invalid_grant"],
    ["Google sign-in ended", "", "background"], ["invalid_grant", "", "child"],
    ["invalid_grant", "", "manual", "ask", "default"],
    ["invalid_grant", "", "manual", "plan", "plan"],
    ["invalid_grant", "", "strict launch", "full", null],
    ["invalid_grant", "", "unsupported target mode", "write", null],
    ["invalid_grant", "", "unknown source", "", null],
    ["invalid_grant", "", "Pi without native modes", "", "default", "pi"],
  ] as const) {
    test(`preserves permissions on ${code || message} (${origin ?? "foreground"}, ${sourceMode || "unset"})`, async () => {
      const agent = {
        id: "active", provider: from, model: "google-ai-ultra/gemini-4-neon",
        currentModeId: sourceMode, thinkingOptionId: "xhigh", workspaceId: "ws",
        metadata: origin === "strict launch" ? { "smart-router.noCreditsBurn": true } : {},
        background: origin === "background",
        labels: origin === "child" ? { "paseo.parent-agent-id": "parent" } : {},
      };
      const turns: ProviderSwitchParams[] = [];
      const handle = {
        refresh: async () => ({ agent }),
        timeline: { refetch: async () => ({ entries: [
          { turnId: "turn", item: { type: "user_message", text: "Continue the task" } },
        ] }) },
        setMetadata: async (patch: object) => Object.assign(agent.metadata, patch),
      };
      const usageCache = new SmartRouterUsageCache({
        now: () => NOW, readProviderMeta: async () => [], readDisabledProviders: async () => new Set(),
      });
      const coordinator = new PiFallbackCoordinator({
        usageCache, probeUsage: async () => [report(better), report(official)],
        now: () => NOW, readDisabledProviders: async () => new Set(),
        switchProvider: async (request) => { turns.push(request); },
      });
      const event = { agent, turnId: "turn", outcome: { kind: "failed", error: { message, code } } };
      const paseo = {
        providers: { snapshot: async () => ({ entries: [catalogEntry(official)] }) },
        agents: { ref: () => handle },
        workspaces: { ref: () => ({ refresh: async () => ({ background: false }) }) },
      };
      const run = () => coordinator.onTurnAfter(event as never, paseo as never);
      try {
        const results = await Promise.all([run(), run()]);
        if (expectedMode === null) {
          expect(results).toEqual([{ handled: false }, { handled: false }]);
          expect(turns).toHaveLength(0);
          return;
        }
        expect(results).toEqual([{ handled: true }, { handled: true }]);
      } finally {
        usageCache.dispose();
      }
      expect(turns).toHaveLength(1);
      expect(turns[0]).toMatchObject({
        agentId: "active", provider: official, model: "gemini-4-neon",
        modeId: expectedMode, thinkingOptionId: "xhigh",
      });
      expect(turns[0].text).toContain(from === "omp" ? "omp login google-ai-ultra" : "pi /login google-ai-ultra");
    });
  }

  test("does not switch on transient refresh failures, examples, or canceled turns", () => {
    const input = { nowMs: NOW, errorMessages: [], closingAssistantText: "Google sign-in ended" };
    for (const outcome of [
      { kind: "failed", error: { message: "Google token refresh failed (503 timeout)" } },
      { kind: "completed" }, { kind: "canceled", reason: "invalid_grant" },
      { kind: "failed", error: { message: "HTTP 429: flagged for possible cybersecurity risk", code: "cyberPolicy" } },
      { kind: "failed", error: { message: "HTTP 429: insufficient_quota", code: "insufficient_quota" } },
    ] as const) {
      expect(detectPiGoogleUltraFallback({ ...input, outcome })).toBeNull();
    }
  });
});
