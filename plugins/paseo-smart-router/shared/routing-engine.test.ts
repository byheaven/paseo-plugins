import { describe, expect, test } from "bun:test";
import { evaluateCodexFastDecision, resolveSmartRoute } from "./routing-engine";
import {
  parseSmartRouterConfig,
  smartRouteConfigSchema,
  smartRouterSettingsSchema,
} from "./settings";
import type { NormalizedUsageReport } from "./usage-types";

const NOW = Date.parse("2026-12-14T12:00:00Z");
const HOUR = 3_600_000;

function isoAfterHours(hours: number): string {
  return new Date(NOW + hours * HOUR).toISOString();
}

const defaultPolicy = parseSmartRouterConfig({}).policy;

const featureRoute = smartRouteConfigSchema.parse({
  id: "feature",
  name: "Feature",
  strategy: "expiring",
  candidates: [
    {
      provider: "better-paseo-antigravity",
      model: "gemini-4-neon",
      modeId: "full-access",
      thinkingOptionId: "xhigh",
      tier: "primary",
    },
    {
      provider: "claude",
      model: "claude-opus-5-5",
      modeId: "bypassPermissions",
      thinkingOptionId: "xhigh",
      tier: "primary",
    },
    {
      provider: "codex",
      model: "gpt-6.3-astra",
      modeId: "full-access",
      thinkingOptionId: "max",
      tier: "secondary",
    },
    {
      provider: "pi",
      model: "deepseek/deepseek-flash",
      modeId: "default",
      tier: "fallback",
    },
  ],
});

const bugRoute = smartRouteConfigSchema.parse({
  id: "bug",
  name: "Bug",
  strategy: "expiring",
  candidates: [
    {
      provider: "codex",
      model: "gpt-6.3-astra",
      modeId: "full-access",
      thinkingOptionId: "max",
      tier: "primary",
    },
    {
      provider: "better-paseo-antigravity",
      model: "gemini-4-neon",
      modeId: "full-access",
      thinkingOptionId: "xhigh",
      tier: "secondary",
    },
  ],
});

describe("resolveSmartRoute", () => {
  test("picks higher burn urgency peer in primary tier and never promotes secondary early", () => {
    const reports: NormalizedUsageReport[] = [
      {
        sourceId: "better-paseo-antigravity",
        status: "available",
        planLabel: null,
        windows: [
          {
            id: "gemini-weekly",
            label: "Gemini · Weekly",
            usedPct: 14,
            remainingPct: 86,
            resetsAt: isoAfterHours(130),
            durationSeconds: 604800,
          },
          {
            id: "gemini-5h",
            label: "Gemini · 5h",
            usedPct: 10,
            remainingPct: 90,
            resetsAt: isoAfterHours(3),
            durationSeconds: 18000,
          },
        ],
        balances: [],
      },
      {
        sourceId: "claude",
        status: "available",
        planLabel: "Pro",
        windows: [
          {
            id: "weekly",
            label: "Weekly",
            usedPct: 1,
            remainingPct: 99,
            resetsAt: isoAfterHours(150),
            durationSeconds: 604800,
          },
          {
            id: "five_hour",
            label: "Session",
            usedPct: 0,
            remainingPct: 100,
            resetsAt: isoAfterHours(4),
            durationSeconds: 18000,
          },
        ],
        balances: [],
      },
      {
        sourceId: "codex",
        status: "available",
        planLabel: "prolite",
        windows: [
          {
            id: "weekly",
            label: "Weekly",
            usedPct: 20,
            remainingPct: 80,
            resetsAt: isoAfterHours(10),
            durationSeconds: 604800,
          },
        ],
        balances: [],
      },
    ];

    const res = resolveSmartRoute({
      route: featureRoute,
      policy: defaultPolicy,
      reports,
      availableProviders: new Set(["better-paseo-antigravity", "claude", "codex"]),
      nowMs: NOW,
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.winner.provider).toBe("better-paseo-antigravity");
    expect(res.winner.model).toBe("gemini-4-neon");
    expect(res.winner.reason).toBe("burn_urgency");
    expect(res.winner.tier).toBe("primary");
  });

  test("prioritizes expiring peer (<24h & >5% rem) over higher raw remaining peer", () => {
    const reports: NormalizedUsageReport[] = [
      {
        sourceId: "better-paseo-antigravity",
        status: "available",
        planLabel: null,
        windows: [
          { id: "gemini-weekly", label: "Gemini · Weekly", usedPct: 5, remainingPct: 95, resetsAt: isoAfterHours(120) },
          { id: "gemini-5h", label: "Gemini · 5h", usedPct: 0, remainingPct: 100, resetsAt: null },
        ],
        balances: [],
      },
      {
        sourceId: "claude",
        status: "available",
        planLabel: "Pro",
        windows: [
          { id: "weekly", label: "Weekly", usedPct: 85, remainingPct: 15, resetsAt: isoAfterHours(18) },
          { id: "five_hour", label: "Session", usedPct: 10, remainingPct: 90, resetsAt: isoAfterHours(2) },
        ],
        balances: [],
      },
    ];

    const res = resolveSmartRoute({
      route: featureRoute,
      policy: defaultPolicy,
      reports,
      availableProviders: new Set(["better-paseo-antigravity", "claude", "codex"]),
      nowMs: NOW,
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.winner.provider).toBe("claude");
    expect(res.winner.reason).toBe("expiring");
  });

  test("skips primary peer whose 5h session window hit cutoff even when weekly has headroom", () => {
    const reports: NormalizedUsageReport[] = [
      {
        sourceId: "better-paseo-antigravity",
        status: "available",
        planLabel: null,
        windows: [
          { id: "gemini-weekly", label: "Gemini · Weekly", usedPct: 15, remainingPct: 85, resetsAt: isoAfterHours(20) },
          { id: "gemini-5h", label: "Gemini · 5h", usedPct: 98, remainingPct: 2, resetsAt: isoAfterHours(2) },
        ],
        balances: [],
      },
      {
        sourceId: "claude",
        status: "available",
        planLabel: "Pro",
        windows: [
          { id: "weekly", label: "Weekly", usedPct: 30, remainingPct: 70, resetsAt: isoAfterHours(120) },
          { id: "five_hour", label: "Session", usedPct: 5, remainingPct: 95, resetsAt: isoAfterHours(4) },
        ],
        balances: [],
      },
    ];

    const res = resolveSmartRoute({
      route: featureRoute,
      policy: defaultPolicy,
      reports,
      availableProviders: new Set(["better-paseo-antigravity", "claude"]),
      nowMs: NOW,
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.winner.provider).toBe("claude");
    expect(res.evaluations[0]?.status).toBe("session_exhausted");
  });

  test("falls back to secondary when all primaries exceed 95% weekly cutoff", () => {
    const reports: NormalizedUsageReport[] = [
      {
        sourceId: "better-paseo-antigravity",
        status: "available",
        planLabel: null,
        windows: [{ id: "gemini-weekly", label: "Gemini · Weekly", usedPct: 96, remainingPct: 4, resetsAt: isoAfterHours(40) }],
        balances: [],
      },
      {
        sourceId: "claude",
        status: "available",
        planLabel: "Pro",
        windows: [{ id: "weekly", label: "Weekly", usedPct: 95, remainingPct: 5, resetsAt: isoAfterHours(60) }],
        balances: [],
      },
      {
        sourceId: "codex",
        status: "available",
        planLabel: "prolite",
        windows: [{ id: "weekly", label: "Weekly", usedPct: 40, remainingPct: 60, resetsAt: isoAfterHours(84), durationSeconds: 604800 }],
        balances: [],
      },
    ];

    const res = resolveSmartRoute({
      route: featureRoute,
      policy: defaultPolicy,
      reports,
      availableProviders: new Set(["better-paseo-antigravity", "claude", "codex"]),
      nowMs: NOW,
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.winner.provider).toBe("codex");
    expect(res.winner.tier).toBe("secondary");
    expect(res.winner.providerOptions.service_tier).toBe("priority");
  });

  test("excludes free/credits Codex account and unavailable Claude on secondary-only host", () => {
    const reports: NormalizedUsageReport[] = [
      {
        sourceId: "codex",
        status: "available",
        planLabel: "free",
        windows: [{ id: "2592000s", label: "30-day", usedPct: 1, remainingPct: 99, resetsAt: isoAfterHours(500) }],
        balances: [{ id: "credits", label: "Credits", remaining: 35000, unit: "credits" }],
      },
      {
        sourceId: "better-paseo-antigravity",
        status: "available",
        planLabel: null,
        windows: [{ id: "gemini-weekly", label: "Gemini · Weekly", usedPct: 20, remainingPct: 80, resetsAt: isoAfterHours(100) }],
        balances: [],
      },
    ];

    const res = resolveSmartRoute({
      route: bugRoute,
      policy: defaultPolicy,
      reports,
      availableProviders: new Set(["better-paseo-antigravity", "codex"]),
      disabledProviders: new Set(["claude"]),
      nowMs: NOW,
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.winner.provider).toBe("better-paseo-antigravity");
    expect(res.evaluations[0]?.status).toBe("protected_free_plan");
  });

  test("fail_open_subscription stays on subscription tier without auto-escalating to metered fallback", () => {
    const reports: NormalizedUsageReport[] = [
      {
        sourceId: "better-paseo-antigravity",
        status: "available",
        planLabel: null,
        windows: [{ id: "gemini-weekly", label: "Gemini · Weekly", usedPct: 98, remainingPct: 2, resetsAt: isoAfterHours(40) }],
        balances: [],
      },
      {
        sourceId: "claude",
        status: "available",
        planLabel: "Pro",
        windows: [{ id: "weekly", label: "Weekly", usedPct: 97, remainingPct: 3, resetsAt: isoAfterHours(50) }],
        balances: [],
      },
      {
        sourceId: "codex",
        status: "available",
        planLabel: "prolite",
        windows: [{ id: "weekly", label: "Weekly", usedPct: 99, remainingPct: 1, resetsAt: isoAfterHours(48) }],
        balances: [],
      },
    ];

    const res = resolveSmartRoute({
      route: featureRoute,
      policy: defaultPolicy,
      reports,
      availableProviders: new Set(["better-paseo-antigravity", "claude", "codex", "pi"]),
      nowMs: NOW,
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.winner.provider).toBe("better-paseo-antigravity");
    expect(res.winner.reason).toBe("fail_open_exhausted");
    expect(res.warning).toBeTruthy();
  });

  test("fails open immediately when live usage readings are completely unavailable", () => {
    const res = resolveSmartRoute({
      route: featureRoute,
      policy: defaultPolicy,
      reports: [],
      availableProviders: new Set(["better-paseo-antigravity", "claude", "codex"]),
      nowMs: NOW,
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.winner.provider).toBe("better-paseo-antigravity");
    expect(res.winner.reason).toBe("usage_unavailable");
  });

  test("requireHealthy + excludeCandidates picks next healthy peer for mid-session failover", () => {
    const reports: NormalizedUsageReport[] = [
      {
        sourceId: "better-paseo-antigravity",
        status: "available",
        planLabel: null,
        windows: [
          { id: "gemini-weekly", label: "Gemini · Weekly", usedPct: 14, remainingPct: 86, resetsAt: isoAfterHours(100) },
          { id: "gemini-5h", label: "Gemini · 5h", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(3) },
        ],
        balances: [],
      },
      {
        sourceId: "claude",
        status: "available",
        planLabel: "Pro",
        windows: [
          { id: "weekly", label: "Weekly", usedPct: 5, remainingPct: 95, resetsAt: isoAfterHours(150) },
          { id: "five_hour", label: "Session", usedPct: 0, remainingPct: 100, resetsAt: isoAfterHours(4) },
        ],
        balances: [],
      },
    ];

    const res = resolveSmartRoute({
      route: featureRoute,
      policy: defaultPolicy,
      reports,
      availableProviders: new Set(["better-paseo-antigravity", "claude"]),
      excludeCandidates: [{ provider: "better-paseo-antigravity", model: "gemini-4-neon" }],
      requireHealthy: true,
      nowMs: NOW,
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.winner.provider).toBe("claude");
    expect(res.winner.model).toBe("claude-opus-5-5");
  });

  test("mid-session failover (requireHealthy + excludeCandidates) never escalates to metered fallback tier under fail_open_subscription", () => {
    const reports: NormalizedUsageReport[] = [
      {
        sourceId: "codex",
        status: "available",
        planLabel: "prolite",
        windows: [{ id: "weekly", label: "Weekly", usedPct: 99, remainingPct: 1, resetsAt: isoAfterHours(48) }],
        balances: [],
      },
      {
        sourceId: "pi",
        status: "available",
        planLabel: "metered",
        windows: [{ id: "weekly", label: "Weekly", usedPct: 10, remainingPct: 90, resetsAt: isoAfterHours(100) }],
        balances: [],
      },
    ];

    const res = resolveSmartRoute({
      route: featureRoute,
      policy: defaultPolicy,
      reports,
      availableProviders: new Set(["codex", "pi"]),
      nowMs: NOW,
      requireHealthy: true,
      excludeCandidates: [{ provider: "codex", model: "gpt-6.3-astra" }],
    });

    expect(res.ok).toBe(false);
  });
});

describe("evaluateCodexFastDecision", () => {
  const fastPolicy = defaultPolicy.codexFast;

  function makeCodexReport(usedPct: number, remainingHours: number): NormalizedUsageReport {
    return {
      sourceId: "codex",
      status: "available",
      planLabel: "prolite",
      windows: [
        {
          id: "weekly",
          label: "Weekly",
          usedPct,
          remainingPct: 100 - usedPct,
          resetsAt: isoAfterHours(remainingHours),
          durationSeconds: 604800,
        },
      ],
      balances: [],
    };
  }

  test("turns Fast OFF when weekly ahead >= +25pp", () => {
    const d = evaluateCodexFastDecision({
      policy: fastPolicy,
      report: makeCodexReport(70, 126),
      nowMs: NOW,
      prevFastOn: true,
    });
    expect(d.fastOn).toBe(false);
    expect(d.serviceTier).toBe("default");
    expect(d.reason).toBe("pace_throttled");
  });

  test("turns Fast OFF when weekly used >= 90% outside sprint window", () => {
    const d = evaluateCodexFastDecision({
      policy: fastPolicy,
      report: makeCodexReport(91, 48),
      nowMs: NOW,
      prevFastOn: true,
    });
    expect(d.fastOn).toBe(false);
    expect(d.serviceTier).toBe("default");
    expect(d.reason).toBe("used_cutoff");
  });

  test("holds previous state inside +15pp..+25pp hysteresis deadband", () => {
    const heldOff = evaluateCodexFastDecision({
      policy: fastPolicy,
      report: makeCodexReport(70, 84),
      nowMs: NOW,
      prevFastOn: false,
    });
    expect(heldOff.fastOn).toBe(false);
    expect(heldOff.reason).toBe("hysteresis_hold");

    const heldOn = evaluateCodexFastDecision({
      policy: fastPolicy,
      report: makeCodexReport(70, 84),
      nowMs: NOW,
      prevFastOn: true,
    });
    expect(heldOn.fastOn).toBe(true);
    expect(heldOn.reason).toBe("hysteresis_hold");
  });

  test("resumes Fast ON when ahead <= +15pp", () => {
    const d = evaluateCodexFastDecision({
      policy: fastPolicy,
      report: makeCodexReport(62, 84),
      nowMs: NOW,
      prevFastOn: false,
    });
    expect(d.fastOn).toBe(true);
    expect(d.serviceTier).toBe("priority");
    expect(d.reason).toBe("pace_healthy");
  });

  test("keeps Fast ON inside expiring sprint (<= 36h remaining & > 10% left)", () => {
    const d = evaluateCodexFastDecision({
      policy: fastPolicy,
      report: makeCodexReport(88, 24),
      nowMs: NOW,
      prevFastOn: false,
    });
    expect(d.fastOn).toBe(true);
    expect(d.serviceTier).toBe("priority");
    expect(d.reason).toBe("expiring_sprint");
  });
});

describe("smartRouterSettingsSchema round-trip", () => {
  test("re-parsing parsed config with omitted optional botRule labels preserves all routes", () => {
    const firstPass = smartRouterSettingsSchema.parse({
      routes: [
        {
          id: "feature",
          name: "Feature",
          candidates: [
            { provider: "better-paseo-antigravity", model: "gemini-4-neon", tier: "primary" },
          ],
        },
      ],
      botHandoff: {
        handoffGuidance: "Route cleanly",
        botRules: [{ key: "proj-a", keywords: ["proj-a"] }],
      },
    });
    const secondPass = parseSmartRouterConfig(firstPass);
    expect(secondPass.routes).toHaveLength(1);
    expect(secondPass.routes[0]?.id).toBe("feature");
    expect(secondPass.botHandoff.botRules[0]?.label).toBe("");
  });
});
