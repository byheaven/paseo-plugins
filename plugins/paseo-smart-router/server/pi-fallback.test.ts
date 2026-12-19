import { describe, expect, test } from "bun:test";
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

    const reports: NormalizedUsageReport[] = [
      {
        sourceId: "better-paseo-antigravity",
        status: "available",
        planLabel: null,
        windows: [
          { id: "gemini-weekly", label: "Gemini · Weekly", usedPct: 20, remainingPct: 80, resetsAt: null },
        ],
        balances: [],
      },
    ];
    expect(
      selectAntigravityFallbackTarget({
        model: "gemini-4-neon",
        reports,
        disabledProviders: new Set(["antigravity"]),
        nowMs: NOW,
      }),
    ).toEqual({ provider: "better-paseo-antigravity", modeId: "full-access" });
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

describe("OMP Ultra mid-turn grant loss", () => {
  for (const [message, code, origin] of [
    ["invalid_grant"], ["Google sign-in ended"], ["run /login google-ai-ultra"],
    ["OAuth refresh failed", "invalid_grant"],
    ["Google sign-in ended", "", "background"], ["invalid_grant", "", "child"],
  ]) {
    test(`switches once in place on ${code || message} (${origin ?? "foreground"})`, async () => {
      const agent = {
        id: "active", provider: "omp", model: "google-ai-ultra/gemini-4-neon",
        currentModeId: "full", thinkingOptionId: "xhigh", metadata: {}, workspaceId: "ws",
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
      const coordinator = new PiFallbackCoordinator({
        now: () => NOW, readDisabledProviders: async () => new Set(),
        switchProvider: async (request) => { turns.push(request); },
      });
      const event = { agent, turnId: "turn", outcome: { kind: "failed", error: { message, code } } };
      const paseo = {
        agents: { ref: () => handle },
        workspaces: { ref: () => ({ refresh: async () => ({ background: false }) }) },
      };
      const run = () => coordinator.onTurnAfter(event as never, paseo as never);
      expect(await Promise.all([run(), run()])).toEqual([{ handled: true }, { handled: true }]);
      expect(turns).toHaveLength(1);
      expect(turns[0]).toMatchObject({
        agentId: "active", provider: "better-paseo-antigravity", model: "gemini-4-neon",
        modeId: "full-access", thinkingOptionId: "xhigh",
      });
      expect(turns[0].text).toContain("omp login google-ai-ultra");
    });
  }

  test("does not switch on transient refresh failures, examples, or canceled turns", () => {
    const input = { nowMs: NOW, errorMessages: [], closingAssistantText: "Google sign-in ended" };
    for (const outcome of [
      { kind: "failed", error: { message: "Google token refresh failed (503 timeout)" } },
      { kind: "completed" }, { kind: "canceled", reason: "invalid_grant" },
    ] as const) {
      expect(detectPiGoogleUltraFallback({ ...input, outcome })).toBeNull();
    }
  });
});
