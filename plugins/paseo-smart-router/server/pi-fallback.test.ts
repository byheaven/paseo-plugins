import { describe, expect, test } from "bun:test";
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
      model: "gemini-4-hydrogen",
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
    ).toContain("omp /login google-ai-ultra");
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
