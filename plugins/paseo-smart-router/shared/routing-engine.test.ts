import { describe, expect, test } from "bun:test";
import {
  evaluateCodexFastDecision,
  evaluateSameFamilySlots,
  partitionSameFamilyTargets,
  isCreditsBurnReportFresh,
  selectPoolWindows,
  selectSameFamilyDirectReroute,
  resolveSmartRoute,
} from "./routing-engine";
import {
  parseSmartRouterConfig,
  smartRouteConfigSchema,
  smartRouterSettingsSchema,
} from "./settings";
import { resolveModelFamily, type ProviderRuntimeMeta } from "./provider-family";
import { evaluateUsageReadiness } from "./auto-resume";
import { getCodexCreditsState, hasConfirmedZeroCredits } from "./usage-types";
import type { NormalizedUsageReport } from "./usage-types";

const NOW = Date.parse("2026-12-14T12:00:00Z");
const HOUR = 3_600_000;

function isoAfterHours(hours: number): string {
  return new Date(NOW + hours * HOUR).toISOString();
}

const defaultPolicy = parseSmartRouterConfig({}).policy;

test("unknown and mixed credit buckets never unlock fail-open or strict routing", () => {
  const route = smartRouteConfigSchema.parse({
    id: "work", name: "Work", candidates: [{ provider: "codex", model: "test", tier: "primary" }],
  });
  const bucket = (id: string, remaining: number | null) => ({ id, label: id, unit: "credits", remaining });
  const zero = bucket("promo_credits", 0);
  const unknown = bucket("extra_credits", null);
  const paid = bucket("purchased_credits", 500);
  const trial = (balances: NormalizedUsageReport["balances"], hasUnknownCredits = false) => {
    const report = {
      sourceId: "codex", status: "available" as const, planLabel: "plus", balances, hasUnknownCredits,
      windows: [{ id: "weekly", label: "Weekly", usedPct: 10, remainingPct: 90, resetsAt: isoAfterHours(80) }],
    };
    const resolve = (strictNoCreditsBurn: boolean) => resolveSmartRoute({
      route, policy: { ...defaultPolicy, excludeFreePlans: false, exhaustionBehavior: "fail_open_subscription" },
      reports: [report], nowMs: NOW, strictNoCreditsBurn,
    }).ok;
    const strict = resolve(true);
    report.windows[0]!.usedPct = 100;
    report.windows[0]!.remainingPct = 0;
    return [getCodexCreditsState(report), hasConfirmedZeroCredits(report), strict, resolve(false)];
  };
  expect(trial([zero])).toEqual(["zero", true, true, true]);
  expect(trial([zero, paid])).toEqual(["positive", false, false, false]);
  expect(trial([unknown, paid, zero], true)).toEqual(["positive", false, false, false]);
  expect(trial([zero, unknown])).toEqual(["unknown", false, false, false]);
  expect(trial([], true)).toEqual(["unknown", false, false, false]);
});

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
  test("picks higher burn urgency primary when the expiring secondary lacks a 5h reading", () => {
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

  test("falls back to secondary when all primaries reach 98% weekly cutoff, while admitting 97.9%", () => {
    expect(defaultPolicy.weeklyCutoffPct).toBe(98);
    expect(defaultPolicy.sessionCutoffPct).toBe(98);
    expect(defaultPolicy.expiringMinRemainingPct).toBe(2);

    const belowCutoff = resolveSmartRoute({
      route: featureRoute,
      policy: { ...defaultPolicy, expiringWindowHours: 48 },
      reports: [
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
          windows: [{ id: "weekly", label: "Weekly", usedPct: 97.9, remainingPct: 2.1, resetsAt: isoAfterHours(48) }],
          balances: [],
        },
      ],
      availableProviders: new Set(["better-paseo-antigravity", "claude"]),
      nowMs: NOW,
    });
    expect(belowCutoff.ok).toBe(true);
    if (!belowCutoff.ok) return;
    expect(belowCutoff.winner.provider).toBe("claude");
    expect(belowCutoff.evaluations[1]?.isExpiring).toBe(true);
    expect(belowCutoff.evaluations[1]?.quotaSummary).toContain("2.1%");
    expect(belowCutoff.evaluations[0]?.status).toBe("weekly_exhausted");

    const reports: NormalizedUsageReport[] = [
      {
        sourceId: "better-paseo-antigravity",
        status: "available",
        planLabel: null,
        windows: [{ id: "gemini-weekly", label: "Gemini · Weekly", usedPct: 98.5, remainingPct: 1.5, resetsAt: isoAfterHours(40) }],
        balances: [],
      },
      {
        sourceId: "claude",
        status: "available",
        planLabel: "Pro",
        windows: [{ id: "weekly", label: "Weekly", usedPct: 98, remainingPct: 2, resetsAt: isoAfterHours(60) }],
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

  test("protected credits accounts enforce a hard 98% ceiling even if policy cutoffs are set to 99% or 100%", () => {
    const protectedRoute = smartRouteConfigSchema.parse({
      id: "protected-credits",
      name: "Protected",
      strategy: "priority",
      candidates: [{ provider: "codex", model: "gpt-6.3-astra", tier: "primary" }],
    });
    const makePaidCredits = (weeklyUsed: number, sessionUsed: number, credits: number): NormalizedUsageReport => ({
      sourceId: "codex",
      status: "available",
      planLabel: "prolite",
      observedAt: new Date(NOW).toISOString(),
      windows: [
        { id: "five_hour", label: "5-hour", usedPct: sessionUsed, remainingPct: 100 - sessionUsed, resetsAt: isoAfterHours(4), durationSeconds: 18000 },
        { id: "weekly", label: "Weekly", usedPct: weeklyUsed, remainingPct: 100 - weeklyUsed, resetsAt: isoAfterHours(72), durationSeconds: 604800 },
      ],
      balances: [{ id: "credits", label: "Credits", remaining: credits, unit: "credits" }],
    });

    // 97.9% passes without allowCreditsBurn
    const pass979 = resolveSmartRoute({
      route: protectedRoute,
      policy: defaultPolicy,
      reports: [makePaidCredits(97.9, 97.9, 500)],
      availableProviders: new Set(["codex"]),
      nowMs: NOW,
    });
    expect(pass979.ok).toBe(true);
    expect(pass979.evaluations[0]?.status).toBe("healthy");

    // 98% hard-blocks even when policy sets weeklyCutoffPct/sessionCutoffPct to 99 or 100
    for (const customCutoff of [98, 99, 100]) {
      const blockedWeekly = resolveSmartRoute({
        route: protectedRoute,
        policy: { ...defaultPolicy, weeklyCutoffPct: customCutoff, sessionCutoffPct: customCutoff },
        reports: [makePaidCredits(98, 20, 500)],
        availableProviders: new Set(["codex"]),
        nowMs: NOW,
      });
      expect(blockedWeekly.ok).toBe(false);
      expect(blockedWeekly.evaluations[0]?.status).toBe("weekly_exhausted");
      expect(blockedWeekly.evaluations[0]?.hasProtectedCredits).toBe(true);
      expect(blockedWeekly.evaluations[0]?.skipReason).toContain("98%");

      const blockedSession = resolveSmartRoute({
        route: protectedRoute,
        policy: { ...defaultPolicy, weeklyCutoffPct: customCutoff, sessionCutoffPct: customCutoff },
        reports: [makePaidCredits(20, 98, 500)],
        availableProviders: new Set(["codex"]),
        nowMs: NOW,
      });
      expect(blockedSession.ok).toBe(false);
      expect(blockedSession.evaluations[0]?.status).toBe("session_exhausted");

      // Opted-in allowCreditsBurn with zero credits also reverts to the hard 98% ceiling
      const zeroCredits = resolveSmartRoute({
        route: protectedRoute,
        policy: { ...defaultPolicy, weeklyCutoffPct: customCutoff, sessionCutoffPct: customCutoff },
        reports: [makePaidCredits(98, 20, 0)],
        availableProviders: new Set(["codex"]),
        providerControls: { codex: { paused: false, billingMode: "auto", allowCreditsBurn: true, note: "" } },
        nowMs: NOW,
      });
      expect(zeroCredits.ok).toBe(false);
      expect(zeroCredits.evaluations[0]?.status).toBe("weekly_exhausted");
    }

    // Opted-in allowCreditsBurn with verified positive credits stays healthy at >= 98%,
    // while per-session `stripCreditsBurnFromControls` (noCreditsBurn) enforces subscription-only cutoff.
    const optedIn = resolveSmartRoute({
      route: protectedRoute,
      policy: defaultPolicy,
      reports: [makePaidCredits(98, 20, 500)],
      availableProviders: new Set(["codex"]),
      providerControls: { codex: { paused: false, billingMode: "auto", allowCreditsBurn: true, note: "" } },
      nowMs: NOW,
    });
    expect(optedIn.ok).toBe(true);
    expect(optedIn.evaluations[0]?.usingCreditsBurn).toBe(true);

    const noBurnControls = { codex: { paused: false, billingMode: "auto" as const, allowCreditsBurn: false, note: "" } };
    const noBurnBlocked = resolveSmartRoute({
      route: protectedRoute,
      policy: defaultPolicy,
      reports: [makePaidCredits(98, 20, 500)],
      availableProviders: new Set(["codex"]),
      providerControls: noBurnControls,
      nowMs: NOW,
    });
    expect(noBurnBlocked.ok).toBe(false);
    expect(noBurnBlocked.evaluations[0]?.status).toBe("weekly_exhausted");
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
        windows: [{ id: "weekly", label: "Weekly", usedPct: 98, remainingPct: 2, resetsAt: isoAfterHours(50) }],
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

  test("credits burn overrides sprint and missing pace without changing subscription decisions", () => {
    for (const report of [makeCodexReport(10, 8), undefined]) {
      const input = { policy: { ...fastPolicy, normalValue: "default" as const }, report, nowMs: NOW };
      expect(evaluateCodexFastDecision({ ...input, usingCreditsBurn: true })).toMatchObject({
        fastOn: false, serviceTier: "default", reason: "credits_burn_no_fast",
      });
      expect(evaluateCodexFastDecision({ ...input, usingCreditsBurn: false }).fastOn).toBe(report !== undefined);
    }
  });

  test("keeps Fast ON for foreground even when weekly ahead >= +25pp (linear pace retired) and turns OFF for background", () => {
    const fg = evaluateCodexFastDecision({
      policy: fastPolicy,
      report: makeCodexReport(70, 126),
      nowMs: NOW,
      sessionKind: "foreground",
      prevFastOn: true,
    });
    expect(fg.fastOn).toBe(true);
    expect(fg.serviceTier).toBe("priority");
    expect(fg.reason).toBe("pace_healthy");

    const bg = evaluateCodexFastDecision({
      policy: fastPolicy,
      report: makeCodexReport(70, 126),
      nowMs: NOW,
      sessionKind: "background",
      prevFastOn: true,
    });
    expect(bg.fastOn).toBe(false);
    expect(bg.serviceTier).toBe("default");
    expect(bg.reason).toBe("pace_throttled");
  });

  test("turns Fast OFF when weekly used >= 90% outside expiring sprint window", () => {
    const d = evaluateCodexFastDecision({
      policy: fastPolicy,
      report: makeCodexReport(91, 60),
      nowMs: NOW,
      sessionKind: "foreground",
      prevFastOn: true,
    });
    expect(d.fastOn).toBe(false);
    expect(d.serviceTier).toBe("default");
    expect(d.reason).toBe("used_cutoff");
  });

  test("ignores legacy prevFastOn hysteresis deadband under scenario + expiry policy", () => {
    const prevOff = evaluateCodexFastDecision({
      policy: fastPolicy,
      report: makeCodexReport(70, 84),
      nowMs: NOW,
      sessionKind: "foreground",
      prevFastOn: false,
    });
    expect(prevOff.fastOn).toBe(true);
    expect(prevOff.reason).toBe("pace_healthy");

    const prevOn = evaluateCodexFastDecision({
      policy: fastPolicy,
      report: makeCodexReport(70, 84),
      nowMs: NOW,
      sessionKind: "foreground",
      prevFastOn: true,
    });
    expect(prevOn.fastOn).toBe(true);
    expect(prevOn.reason).toBe("pace_healthy");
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

describe("multi-account, API billing guardrail, pause & cooldown", () => {
  const multiAccountRoute = smartRouteConfigSchema.parse({
    id: "bug-multi",
    name: "Bug Multi",
    strategy: "expiring",
    candidates: [
      { provider: "codex", model: "gpt-6.3-astra", tier: "primary" },
      { provider: "codex-alt", model: "gpt-6.3-astra", tier: "primary" },
      { provider: "better-paseo-antigravity", model: "gemini-4-neon", tier: "primary" },
      { provider: "codex-api", model: "gpt-6.3-astra", tier: "fallback" },
    ],
  });

  const multiMeta = [
    {
      id: "codex",
      label: "Codex",
      extendsProvider: null,
      baseFamily: "codex" as const,
      enabled: true,
      isCustomProfile: false,
      billingMode: "subscription" as const,
      hasApiKeyEnv: false,
      baseUrlHost: null,
      isolatedHomePath: null,
      authStatus: "authenticated" as const,
      accountLabel: "main@example.com",
    },
    {
      id: "codex-alt",
      label: "Codex (Alt)",
      extendsProvider: "codex",
      baseFamily: "codex" as const,
      enabled: true,
      isCustomProfile: true,
      billingMode: "subscription" as const,
      hasApiKeyEnv: false,
      baseUrlHost: null,
      isolatedHomePath: "/tmp/codex-alt",
      authStatus: "authenticated" as const,
      accountLabel: "alt@example.com",
    },
    {
      id: "codex-api",
      label: "Codex (API)",
      extendsProvider: "codex",
      baseFamily: "codex" as const,
      enabled: true,
      isCustomProfile: true,
      billingMode: "metered" as const,
      hasApiKeyEnv: true,
      baseUrlHost: "api.openai.com",
      isolatedHomePath: "/tmp/codex-api",
      authStatus: "authenticated" as const,
      accountLabel: null,
    },
  ];

  test("global temporary pause skips the paused slot and fails over to same-family sibling", () => {
    const reports: NormalizedUsageReport[] = [
      {
        sourceId: "codex",
        status: "available",
        planLabel: "pro",
        windows: [{ id: "weekly", label: "Weekly", usedPct: 10, remainingPct: 90, resetsAt: isoAfterHours(20), durationSeconds: 604800 }],
        balances: [],
      },
      {
        sourceId: "codex-alt",
        status: "available",
        planLabel: "pro",
        windows: [{ id: "weekly", label: "Weekly", usedPct: 20, remainingPct: 80, resetsAt: isoAfterHours(100), durationSeconds: 604800 }],
        balances: [],
      },
    ];

    const res = resolveSmartRoute({
      route: multiAccountRoute,
      policy: defaultPolicy,
      reports,
      availableProviders: new Set(["codex", "codex-alt", "codex-api"]),
      providerMeta: multiMeta,
      providerControls: {
        codex: { paused: true, billingMode: "auto", allowCreditsBurn: false, note: "maintenance" },
      },
      nowMs: NOW,
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.winner.provider).toBe("codex-alt");
    expect(res.winner.providerOptions.service_tier).toBe("priority");
    expect(res.evaluations[0]?.status).toBe("paused_globally");
  });

  test("runtime cooldown skips a cooled-down slot until expiry and admits it after expiry", () => {
    const reports: NormalizedUsageReport[] = [
      {
        sourceId: "codex",
        status: "available",
        planLabel: "pro",
        windows: [{ id: "weekly", label: "Weekly", usedPct: 10, remainingPct: 90, resetsAt: isoAfterHours(10), durationSeconds: 604800 }],
        balances: [],
      },
      {
        sourceId: "codex-alt",
        status: "available",
        planLabel: "pro",
        windows: [{ id: "weekly", label: "Weekly", usedPct: 30, remainingPct: 70, resetsAt: isoAfterHours(120), durationSeconds: 604800 }],
        balances: [],
      },
    ];

    const duringCooldown = resolveSmartRoute({
      route: multiAccountRoute,
      policy: defaultPolicy,
      reports,
      availableProviders: new Set(["codex", "codex-alt"]),
      providerMeta: multiMeta,
      cooldowns: [
        {
          provider: "codex",
          untilIso: isoAfterHours(2),
          reason: "5h exhausted",
          setAt: new Date(NOW - 60_000).toISOString(),
        },
      ],
      nowMs: NOW,
    });

    expect(duringCooldown.ok).toBe(true);
    if (!duringCooldown.ok) return;
    expect(duringCooldown.winner.provider).toBe("codex-alt");
    expect(duringCooldown.evaluations[0]?.status).toBe("in_cooldown");

    const afterCooldown = resolveSmartRoute({
      route: multiAccountRoute,
      policy: defaultPolicy,
      reports,
      availableProviders: new Set(["codex", "codex-alt"]),
      providerMeta: multiMeta,
      cooldowns: [
        {
          provider: "codex",
          untilIso: new Date(NOW - 1_000).toISOString(),
          reason: "expired",
          setAt: new Date(NOW - 3_600_000).toISOString(),
        },
      ],
      nowMs: NOW,
    });

    expect(afterCooldown.ok).toBe(true);
    if (!afterCooldown.ok) return;
    expect(afterCooldown.winner.provider).toBe("codex");
  });

  test("unauthenticated isolated profile is skipped even when host lists it available", () => {
    const unauthMeta = multiMeta.map((m) =>
      m.id === "codex-alt" ? { ...m, authStatus: "unauthenticated" as const } : m,
    );
    const reports: NormalizedUsageReport[] = [
      {
        sourceId: "codex-alt",
        status: "unavailable",
        planLabel: null,
        authStatus: "unauthenticated",
        windows: [],
        balances: [],
      },
      {
        sourceId: "better-paseo-antigravity",
        status: "available",
        planLabel: "Ultra",
        windows: [{ id: "gemini-weekly", label: "Gemini Weekly", usedPct: 10, remainingPct: 90, resetsAt: isoAfterHours(80) }],
        balances: [],
      },
    ];

    const res = resolveSmartRoute({
      route: multiAccountRoute,
      policy: defaultPolicy,
      reports,
      availableProviders: new Set(["codex-alt", "better-paseo-antigravity"]),
      providerMeta: unauthMeta,
      nowMs: NOW,
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.winner.provider).toBe("better-paseo-antigravity");
    expect(res.evaluations[1]?.status).toBe("unauthenticated");
  });

  test("strict API billing guardrail blocks metered API by default and allows it only when allow_fallback_tier is enabled", () => {
    const exhaustedReports: NormalizedUsageReport[] = [
      {
        sourceId: "codex",
        status: "available",
        planLabel: "pro",
        windows: [{ id: "weekly", label: "Weekly", usedPct: 98, remainingPct: 2, resetsAt: isoAfterHours(48), durationSeconds: 604800 }],
        balances: [],
      },
      {
        sourceId: "codex-alt",
        status: "available",
        planLabel: "pro",
        windows: [{ id: "weekly", label: "Weekly", usedPct: 98, remainingPct: 2, resetsAt: isoAfterHours(48), durationSeconds: 604800 }],
        balances: [],
      },
    ];

    const guarded = resolveSmartRoute({
      route: multiAccountRoute,
      policy: defaultPolicy,
      reports: exhaustedReports,
      availableProviders: new Set(["codex", "codex-alt", "codex-api"]),
      providerMeta: multiMeta,
      nowMs: NOW,
    });
    expect(guarded.ok).toBe(true);
    if (!guarded.ok) return;
    expect(guarded.winner.provider).toBe("codex");
    expect(guarded.evaluations[3]?.status).toBe("metered_gated");

    const optedIn = resolveSmartRoute({
      route: multiAccountRoute,
      policy: { ...defaultPolicy, exhaustionBehavior: "allow_fallback_tier" },
      reports: exhaustedReports,
      availableProviders: new Set(["codex", "codex-alt", "codex-api"]),
      providerMeta: multiMeta,
      nowMs: NOW,
    });
    expect(optedIn.ok).toBe(true);
    if (!optedIn.ok) return;
    expect(optedIn.winner.provider).toBe("codex-api");
    expect(optedIn.winner.codexFast).toBeNull();
    expect(optedIn.winner.providerOptions.service_tier).toBeUndefined();
  });

  test("preferSameFamily switches to healthy sibling Codex account before crossing to Antigravity", () => {
    const reports: NormalizedUsageReport[] = [
      {
        sourceId: "codex-alt",
        status: "available",
        planLabel: "pro",
        windows: [{ id: "weekly", label: "Weekly", usedPct: 20, remainingPct: 80, resetsAt: isoAfterHours(120), durationSeconds: 604800 }],
        balances: [],
      },
      {
        sourceId: "better-paseo-antigravity",
        status: "available",
        planLabel: "Ultra",
        windows: [{ id: "gemini-weekly", label: "Gemini Weekly", usedPct: 10, remainingPct: 90, resetsAt: isoAfterHours(12), durationSeconds: 604800 }],
        balances: [],
      },
    ];

    const res = resolveSmartRoute({
      route: multiAccountRoute,
      policy: defaultPolicy,
      reports,
      availableProviders: new Set(["codex", "codex-alt", "better-paseo-antigravity"]),
      providerMeta: multiMeta,
      excludeCandidates: [{ provider: "codex", model: "gpt-6.3-astra" }],
      preferSameFamily: "openai",
      requireHealthy: true,
      nowMs: NOW,
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.winner.provider).toBe("codex-alt");
  });

  test("protects free/paid-credits balance on extended codex-alt profile too", () => {
    const reports: NormalizedUsageReport[] = [
      {
        sourceId: "codex-alt",
        status: "available",
        planLabel: "free",
        windows: [{ id: "weekly", label: "Weekly", usedPct: 0, remainingPct: 100, resetsAt: isoAfterHours(120) }],
        balances: [{ id: "credits", label: "Credits", remaining: 1000, unit: "credits" }],
      },
      {
        sourceId: "better-paseo-antigravity",
        status: "available",
        planLabel: "Ultra",
        windows: [{ id: "gemini-weekly", label: "Gemini Weekly", usedPct: 25, remainingPct: 75, resetsAt: isoAfterHours(90) }],
        balances: [],
      },
    ];

    const res = resolveSmartRoute({
      route: multiAccountRoute,
      policy: defaultPolicy,
      reports,
      availableProviders: new Set(["codex-alt", "better-paseo-antigravity"]),
      providerMeta: multiMeta,
      nowMs: NOW,
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.winner.provider).toBe("better-paseo-antigravity");
    expect(res.evaluations[1]?.status).toBe("protected_free_plan");
  });

  test("never auto-selects metered API on API-only route without allow_fallback_tier, and prefers secondary subscription over primary metered API", () => {
    const apiOnlyRoute = smartRouteConfigSchema.parse({
      id: "api-only",
      name: "API Only",
      strategy: "priority",
      candidates: [{ provider: "codex-api", model: "gpt-6.3-astra", tier: "primary" }],
    });

    const failOpen = resolveSmartRoute({
      route: apiOnlyRoute,
      policy: defaultPolicy,
      reports: [],
      availableProviders: new Set(["codex-api"]),
      providerMeta: multiMeta,
      nowMs: NOW,
    });
    expect(failOpen.ok).toBe(false);

    const failClosed = resolveSmartRoute({
      route: apiOnlyRoute,
      policy: { ...defaultPolicy, exhaustionBehavior: "fail_closed" },
      reports: [],
      availableProviders: new Set(["codex-api"]),
      providerMeta: multiMeta,
      nowMs: NOW,
    });
    expect(failClosed.ok).toBe(false);

    // Primary metered API must still lose to a healthy secondary subscription even with allow_fallback_tier.
    const mixedTierRoute = smartRouteConfigSchema.parse({
      id: "mixed-tier",
      name: "Mixed Tier",
      strategy: "priority",
      candidates: [
        { provider: "codex-api", model: "gpt-6.3-astra", tier: "primary" },
        { provider: "codex-alt", model: "gpt-6.3-astra", tier: "secondary" },
      ],
    });
    const res = resolveSmartRoute({
      route: mixedTierRoute,
      policy: { ...defaultPolicy, exhaustionBehavior: "allow_fallback_tier" },
      reports: [
        {
          sourceId: "codex-alt",
          status: "available",
          planLabel: "pro",
          windows: [{ id: "weekly", label: "Weekly", usedPct: 30, remainingPct: 70, resetsAt: isoAfterHours(80) }],
          balances: [],
        },
      ],
      availableProviders: new Set(["codex-api", "codex-alt"]),
      providerMeta: multiMeta,
      nowMs: NOW,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.winner.provider).toBe("codex-alt");
  });

  test("forbidMetered blocks metered API even when allow_fallback_tier is on, and billingMode overrides cannot weaken protection", () => {
    const res = resolveSmartRoute({
      route: multiAccountRoute,
      policy: { ...defaultPolicy, exhaustionBehavior: "allow_fallback_tier" },
      reports: [],
      availableProviders: new Set(["codex-api"]),
      providerMeta: multiMeta,
      providerControls: {
        // Attempt to weaken metered API into subscription must be ignored.
        "codex-api": { paused: false, billingMode: "subscription", allowCreditsBurn: false, note: "" },
      },
      forbidMetered: true,
      nowMs: NOW,
    });
    expect(res.ok).toBe(false);
    expect(res.evaluations[3]?.status).toBe("metered_gated");

    // Attempt to bypass Codex Free protection via billingMode="metered" must also fail.
    const freeRes = resolveSmartRoute({
      route: multiAccountRoute,
      policy: { ...defaultPolicy, exhaustionBehavior: "allow_fallback_tier" },
      reports: [
        {
          sourceId: "codex-alt",
          status: "available",
          planLabel: "free",
          windows: [{ id: "weekly", label: "Weekly", usedPct: 0, remainingPct: 100, resetsAt: isoAfterHours(120) }],
          balances: [{ id: "credits", label: "Credits", remaining: null, unit: "credits" }],
          hasUnknownCredits: true,
        },
      ],
      availableProviders: new Set(["codex-alt"]),
      providerMeta: multiMeta,
      providerControls: {
        "codex-alt": { paused: false, billingMode: "metered", allowCreditsBurn: false, note: "" },
      },
      nowMs: NOW,
    });
    expect(freeRes.ok).toBe(false);
    expect(freeRes.evaluations[1]?.status).toBe("protected_free_plan");
  });

  test("in_cooldown never enters fail-open and never masks protected_free_plan or disabled_on_host", () => {
    const res = resolveSmartRoute({
      route: multiAccountRoute,
      policy: defaultPolicy,
      reports: [
        {
          sourceId: "codex",
          status: "available",
          planLabel: "pro",
          windows: [{ id: "weekly", label: "Weekly", usedPct: 99, remainingPct: 1, resetsAt: isoAfterHours(48) }],
          balances: [],
        },
        {
          sourceId: "codex-alt",
          status: "available",
          planLabel: "free",
          windows: [],
          balances: [{ id: "credits", label: "Credits", remaining: 100, unit: "credits" }],
        },
      ],
      availableProviders: new Set(["codex", "codex-alt"]),
      disabledProviders: new Set(["better-paseo-antigravity"]),
      providerMeta: multiMeta,
      cooldowns: [
        { provider: "codex", untilIso: isoAfterHours(1), reason: "5h exhausted", setAt: new Date(NOW).toISOString() },
        { provider: "codex-alt", untilIso: isoAfterHours(1), reason: "5h exhausted", setAt: new Date(NOW).toISOString() },
        { provider: "better-paseo-antigravity", untilIso: isoAfterHours(1), reason: "5h exhausted", setAt: new Date(NOW).toISOString() },
      ],
      nowMs: NOW,
    });

    expect(res.ok).toBe(false);
    expect(res.evaluations[0]?.status).toBe("in_cooldown");
    expect(res.evaluations[1]?.status).toBe("protected_free_plan");
    expect(res.evaluations[2]?.status).toBe("disabled_on_host");
  });

  test("cold-start knownProtectedProviders and conflicting duplicate reports fail safely", () => {
    const coldRes = resolveSmartRoute({
      route: multiAccountRoute,
      policy: defaultPolicy,
      reports: [],
      availableProviders: new Set(["codex-alt"]),
      providerMeta: multiMeta,
      knownProtectedProviders: new Set(["codex-alt"]),
      nowMs: NOW,
    });
    expect(coldRes.ok).toBe(false);
    expect(coldRes.evaluations[1]?.status).toBe("protected_free_plan");

    const dupRes = resolveSmartRoute({
      route: multiAccountRoute,
      policy: defaultPolicy,
      reports: [
        {
          sourceId: "codex-alt",
          status: "available",
          planLabel: "pro",
          windows: [{ id: "weekly", label: "Weekly", usedPct: 10, remainingPct: 90, resetsAt: isoAfterHours(80) }],
          balances: [],
        },
        {
          sourceId: "codex-alt",
          status: "available",
          planLabel: "free",
          windows: [],
          balances: [{ id: "credits", label: "Credits", remaining: 100, unit: "credits" }],
        },
      ],
      availableProviders: new Set(["codex-alt"]),
      providerMeta: multiMeta,
      nowMs: NOW,
    });
    expect(dupRes.ok).toBe(false);
    expect(dupRes.evaluations[1]?.status).toBe("protected_free_plan");
  });

  test("prefers healthy same-tier subscription quota over an opted-in credits-burning slot across priority, expiring, and same-family failover", () => {
    const creditsFirstMeta: ProviderRuntimeMeta[] = [
      ...multiMeta,
      {
        id: "codex-third",
        label: "Codex (Third)",
        extendsProvider: "codex",
        baseFamily: "codex",
        enabled: true,
        isCustomProfile: true,
        billingMode: "subscription",
        hasApiKeyEnv: false,
        baseUrlHost: null,
        isolatedHomePath: "/tmp/codex-third",
        authStatus: "authenticated",
        accountLabel: null,
      },
      {
        id: "better-paseo-antigravity",
        label: "Antigravity",
        extendsProvider: null,
        baseFamily: "better-paseo-antigravity",
        enabled: true,
        isCustomProfile: false,
        billingMode: "subscription",
        hasApiKeyEnv: false,
        baseUrlHost: null,
        isolatedHomePath: null,
        authStatus: "authenticated",
        accountLabel: null,
      },
    ];
    const controls = {
      "codex-alt": { paused: false, billingMode: "auto" as const, allowCreditsBurn: true, note: "" },
    };

    const creditsBurnReport: NormalizedUsageReport = {
      sourceId: "codex-alt",
      status: "available",
      planLabel: "plus",
      observedAt: new Date(NOW).toISOString(),
      windows: [
        { id: "five_hour", label: "5h", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(3), durationSeconds: 18000 },
        { id: "weekly", label: "Weekly", usedPct: 16, remainingPct: 84, resetsAt: isoAfterHours(140), durationSeconds: 604800 },
      ],
      balances: [{ id: "credits", label: "Credits", remaining: 120, unit: "credits" }],
    };
    const healthyCodexReport: NormalizedUsageReport = {
      sourceId: "codex",
      status: "available",
      planLabel: "prolite",
      windows: [
        { id: "five_hour", label: "5h", usedPct: 10, remainingPct: 90, resetsAt: isoAfterHours(4), durationSeconds: 18000 },
        { id: "weekly", label: "Weekly", usedPct: 20, remainingPct: 80, resetsAt: isoAfterHours(120), durationSeconds: 604800 },
      ],
      balances: [],
    };
    const exhaustedCodexReport: NormalizedUsageReport = {
      sourceId: "codex",
      status: "available",
      planLabel: "prolite",
      windows: [
        { id: "five_hour", label: "5h", usedPct: 10, remainingPct: 90, resetsAt: isoAfterHours(4), durationSeconds: 18000 },
        { id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(72), durationSeconds: 604800 },
      ],
      balances: [],
    };

    // 1. Priority strategy: credits-burning slot listed first must lose to healthy same-tier subscription peer.
    const priorityRoute = smartRouteConfigSchema.parse({
      id: "bug-priority",
      name: "Bug Priority",
      strategy: "priority",
      candidates: [
        { provider: "codex-alt", model: "gpt-6.3-astra", tier: "primary" },
        { provider: "codex", model: "gpt-6.3-astra", tier: "primary" },
      ],
    });
    const priorityRes = resolveSmartRoute({
      route: priorityRoute,
      policy: defaultPolicy,
      reports: [creditsBurnReport, healthyCodexReport],
      availableProviders: new Set(["codex-alt", "codex"]),
      providerMeta: creditsFirstMeta,
      providerControls: controls,
      nowMs: NOW,
    });
    expect(priorityRes.ok).toBe(true);
    if (!priorityRes.ok) return;
    expect(priorityRes.winner.provider).toBe("codex");
    expect(priorityRes.evaluations[0]?.status).toBe("healthy");
    expect(priorityRes.evaluations[0]?.usingCreditsBurn).toBe(true);

    // Control A: when the peer is exhausted, the opted-in credits-burning slot still wins.
    const onlyCreditsRes = resolveSmartRoute({
      route: priorityRoute,
      policy: defaultPolicy,
      reports: [creditsBurnReport, exhaustedCodexReport],
      availableProviders: new Set(["codex-alt", "codex"]),
      providerMeta: creditsFirstMeta,
      providerControls: controls,
      nowMs: NOW,
    });
    expect(onlyCreditsRes.ok).toBe(true);
    if (!onlyCreditsRes.ok) return;
    expect(onlyCreditsRes.winner.provider).toBe("codex-alt");
    expect(onlyCreditsRes.evaluations[0]?.usingCreditsBurn).toBe(true);

    // Control B: disabling allowCreditsBurn still blocks codex-alt when exhausted.
    const disabledBurnRes = resolveSmartRoute({
      route: priorityRoute,
      policy: defaultPolicy,
      reports: [creditsBurnReport, healthyCodexReport],
      availableProviders: new Set(["codex-alt", "codex"]),
      providerMeta: creditsFirstMeta,
      providerControls: {
        "codex-alt": { paused: false, billingMode: "auto", allowCreditsBurn: false, note: "" },
      },
      nowMs: NOW,
    });
    expect(disabledBurnRes.ok).toBe(true);
    if (!disabledBurnRes.ok) return;
    expect(disabledBurnRes.winner.provider).toBe("codex");
    expect(disabledBurnRes.evaluations[0]?.status).toBe("session_exhausted");

    // 2. Expiring strategy when healthy peer lacks resetsAt (null burnUrgency): must not tie-break to credits burn by index.
    const expiringRoute = smartRouteConfigSchema.parse({
      id: "feature-expiring",
      name: "Feature Expiring",
      strategy: "expiring",
      candidates: [
        { provider: "codex-alt", model: "gpt-6.3-astra", tier: "primary" },
        { provider: "codex", model: "gpt-6.3-astra", tier: "primary" },
      ],
    });
    const noResetHealthyReport: NormalizedUsageReport = {
      sourceId: "codex",
      status: "available",
      planLabel: "prolite",
      windows: [{ id: "weekly", label: "Weekly", usedPct: 20, remainingPct: 80, resetsAt: null, durationSeconds: 604800 }],
      balances: [],
    };
    const expiringRes = resolveSmartRoute({
      route: expiringRoute,
      policy: defaultPolicy,
      reports: [creditsBurnReport, noResetHealthyReport],
      availableProviders: new Set(["codex-alt", "codex"]),
      providerMeta: creditsFirstMeta,
      providerControls: controls,
      nowMs: NOW,
    });
    expect(expiringRes.ok).toBe(true);
    if (!expiringRes.ok) return;
    expect(expiringRes.winner.provider).toBe("codex");

    // Expiring strategy preserves reason="expiring" when narrowing away a credits-burning peer leaves one expiring peer.
    const expiringSoonReport: NormalizedUsageReport = {
      sourceId: "codex",
      status: "available",
      planLabel: "prolite",
      windows: [
        { id: "five_hour", label: "5h", usedPct: 10, remainingPct: 90, resetsAt: isoAfterHours(4), durationSeconds: 18000 },
        { id: "weekly", label: "Weekly", usedPct: 30, remainingPct: 70, resetsAt: isoAfterHours(10), durationSeconds: 604800 },
      ],
      balances: [],
    };
    const expiringReasonRes = resolveSmartRoute({
      route: expiringRoute,
      policy: defaultPolicy,
      reports: [creditsBurnReport, expiringSoonReport],
      availableProviders: new Set(["codex-alt", "codex"]),
      providerMeta: creditsFirstMeta,
      providerControls: controls,
      nowMs: NOW,
    });
    expect(expiringReasonRes.ok).toBe(true);
    if (!expiringReasonRes.ok) return;
    expect(expiringReasonRes.winner.provider).toBe("codex");
    expect(expiringReasonRes.winner.reason).toBe("expiring");

    // 3. Mid-session failover (preferSameFamily): prefer healthy same-family peer over credits-burning peer,
    //    while still keeping same-family continuity on authorized credits-burn if no non-burning same-family peer is healthy.
    const failoverRoute = smartRouteConfigSchema.parse({
      id: "failover-same-family",
      name: "Failover Same Family",
      strategy: "priority",
      candidates: [
        { provider: "codex-third", model: "gpt-6.3-astra", tier: "primary" },
        { provider: "codex-alt", model: "gpt-6.3-astra", tier: "primary" },
        { provider: "codex", model: "gpt-6.3-astra", tier: "primary" },
        { provider: "better-paseo-antigravity", model: "gemini-4-neon", tier: "primary" },
      ],
    });
    const healthyAgyReport: NormalizedUsageReport = {
      sourceId: "better-paseo-antigravity",
      status: "available",
      planLabel: "Ultra",
      windows: [{ id: "gemini-weekly", label: "Gemini Weekly", usedPct: 15, remainingPct: 85, resetsAt: isoAfterHours(20), durationSeconds: 604800 }],
      balances: [],
    };
    const failoverHealthyPeer = resolveSmartRoute({
      route: failoverRoute,
      policy: defaultPolicy,
      reports: [creditsBurnReport, healthyCodexReport, healthyAgyReport],
      availableProviders: new Set(["codex-third", "codex-alt", "codex", "better-paseo-antigravity"]),
      providerMeta: creditsFirstMeta,
      providerControls: controls,
      excludeCandidates: [{ provider: "codex-third", model: "gpt-6.3-astra" }],
      preferSameFamily: "openai",
      requireHealthy: true,
      nowMs: NOW,
    });
    expect(failoverHealthyPeer.ok).toBe(true);
    if (!failoverHealthyPeer.ok) return;
    expect(failoverHealthyPeer.winner.provider).toBe("codex");

    const failoverOnlyBurnSameFamily = resolveSmartRoute({
      route: failoverRoute,
      policy: defaultPolicy,
      reports: [creditsBurnReport, exhaustedCodexReport, healthyAgyReport],
      availableProviders: new Set(["codex-third", "codex-alt", "codex", "better-paseo-antigravity"]),
      providerMeta: creditsFirstMeta,
      providerControls: controls,
      excludeCandidates: [{ provider: "codex-third", model: "gpt-6.3-astra" }],
      preferSameFamily: "openai",
      requireHealthy: true,
      nowMs: NOW,
    });
    expect(failoverOnlyBurnSameFamily.ok).toBe(true);
    if (!failoverOnlyBurnSameFamily.ok) return;
    expect(failoverOnlyBurnSameFamily.winner.provider).toBe("codex-alt");

    // 4. Opted-in subscription credits burn still takes precedence over a same-tier metered API slot.
    const creditsVsMeteredRoute = smartRouteConfigSchema.parse({
      id: "credits-vs-metered",
      name: "Credits vs Metered",
      strategy: "priority",
      candidates: [
        { provider: "codex-api", model: "gpt-6.3-astra", tier: "primary" },
        { provider: "codex-alt", model: "gpt-6.3-astra", tier: "primary" },
      ],
    });
    const creditsVsMeteredRes = resolveSmartRoute({
      route: creditsVsMeteredRoute,
      policy: { ...defaultPolicy, exhaustionBehavior: "allow_fallback_tier" },
      reports: [creditsBurnReport],
      availableProviders: new Set(["codex-api", "codex-alt"]),
      providerMeta: creditsFirstMeta,
      providerControls: controls,
      nowMs: NOW,
    });
    expect(creditsVsMeteredRes.ok).toBe(true);
    if (!creditsVsMeteredRes.ok) return;
    expect(creditsVsMeteredRes.evaluations[0]?.status).toBe("healthy");
    expect(creditsVsMeteredRes.evaluations[0]?.isMetered).toBe(true);
    expect(creditsVsMeteredRes.evaluations[1]?.status).toBe("healthy");
    expect(creditsVsMeteredRes.evaluations[1]?.usingCreditsBurn).toBe(true);
    expect(creditsVsMeteredRes.winner.provider).toBe("codex-alt");
  });
});

test("Feature uses configured secondary order after both primaries fill even when Codex is expiring", () => {
  const agy = "better-paseo-antigravity";
  const route = smartRouteConfigSchema.parse({
    id: "feature", name: "Feature", strategy: "expiring",
    candidates: [
      { provider: "omp", model: "google-ai-ultra/gemini-4-neon", tier: "primary" },
      { provider: "claude", model: "claude-opus-5-5", tier: "primary" },
      { provider: agy, model: "gemini-4-neon", tier: "secondary" },
      { provider: "codex", model: "gpt-6.3-astra", tier: "secondary" },
    ],
  });
  const quota = (sourceId: string, id: string, usedPct: number, hours: number): NormalizedUsageReport => ({
    sourceId, status: "available", planLabel: null, balances: [],
    windows: [{ id, label: id, usedPct, remainingPct: 100 - usedPct, resetsAt: isoAfterHours(hours) }],
  });
  const reports = [
    quota("omp", "monthly", 100, 240), quota("claude", "weekly", 98, 84),
    quota(agy, "gemini-weekly", 30, 96), quota("codex", "weekly", 10, 2),
  ];
  const input = { route, policy: defaultPolicy, reports, nowMs: NOW };
  for (const preferSameFamily of [null, "openai"] as const) {
    expect(resolveSmartRoute({ ...input, preferSameFamily })).toMatchObject({
      ok: true, winner: { provider: agy, reason: "secondary_fallback" },
    });
  }
  expect(resolveSmartRoute({ ...input, disabledProviders: new Set([agy]) })).toMatchObject({
    ok: true, winner: { provider: "codex", reason: "secondary_fallback" },
  });
  expect(resolveSmartRoute({
    ...input, route: { ...route, candidates: [...route.candidates].reverse() },
  })).toMatchObject({ ok: true, winner: { provider: "codex", reason: "secondary_fallback" } });
});

test("the official Antigravity provider is preferred without a custom profile or plugin override", () => {
  const reports = ["antigravity", "antigravity-work"].map((sourceId): NormalizedUsageReport => ({
    sourceId, status: "available", planLabel: null, balances: [],
    windows: [
      { id: "gemini-weekly", label: "Weekly", usedPct: 15, remainingPct: 85, resetsAt: null },
      { id: "gemini-5h", label: "Session", usedPct: 10, remainingPct: 90, resetsAt: null },
      { id: "3p-weekly", label: "Partner", usedPct: 100, remainingPct: 0, resetsAt: null },
    ],
  }));
  const baseFamily = "better-paseo-antigravity";
  const evaluated = evaluateSameFamilySlots({
    baseFamily, slotIds: reports.map(r => r.sourceId), model: "gemini-4-neon",
    policy: defaultPolicy, routes: [], reports, nowMs: NOW,
  });
  const { eligible, excludedReasons } = partitionSameFamilyTargets({
    evaluated, reports, nowMs: NOW, baseFamily, metaMap: new Map(),
  });
  expect(eligible.map(entry => entry.provider)).toEqual(["antigravity"]);
  expect(excludedReasons.get("antigravity-work")).toBe("unverified_family");
});

test("a built-in subscription cannot win an automatic route with an unverified pool", () => {
  const route = smartRouteConfigSchema.parse({
    ...featureRoute, candidates: [{ ...featureRoute.candidates[0], provider: "antigravity" }],
  });
  const partial: NormalizedUsageReport = {
    sourceId: "antigravity", status: "available", planLabel: null, balances: [],
    windows: [{ id: "gemini-weekly", label: "Weekly", usedPct: 10, remainingPct: 90, resetsAt: isoAfterHours(26) }],
  };
  for (const reports of [[], [partial]]) {
    expect(resolveSmartRoute({ route, policy: defaultPolicy, reports, nowMs: NOW }).ok).toBe(false);
  }
});

describe("Antigravity 3p pool routing, M4/M6 design routes, and F3 cutoff consistency", () => {
  test("exhausted 3p with disabled 5h stays observable, skips fail-open, and keeps Gemini healthy", () => {
    const designRoute = smartRouteConfigSchema.parse({
      id: "design",
      name: "Design",
      strategy: "priority",
      candidates: [
        { provider: "antigravity", model: "claude-opus-5-5", tier: "primary" },
        { provider: "antigravity", model: "gemini-4-neon", tier: "secondary" },
      ],
    });
    const report: NormalizedUsageReport = {
      sourceId: "antigravity",
      status: "available",
      planLabel: null,
      balances: [],
      windows: [
        { id: "gemini-weekly", label: "Gemini · Weekly", usedPct: 19, remainingPct: 81, resetsAt: isoAfterHours(120) },
        { id: "gemini-5h", label: "Gemini · 5h", usedPct: 5, remainingPct: 95, resetsAt: isoAfterHours(4) },
        { id: "3p-weekly", label: "Claude and GPT · Weekly", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(26), fiveHourDisabled: true },
      ],
    };
    const res = resolveSmartRoute({
      route: designRoute,
      policy: defaultPolicy,
      reports: [report],
      availableProviders: new Set(["antigravity"]),
      nowMs: NOW,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.evaluations[0]?.status).toBe("weekly_exhausted");
    expect(res.evaluations[0]?.weeklyRemainingPct).toBe(0);
    expect(res.evaluations[0]?.weeklyResetsAt).toBe(isoAfterHours(26));
    expect(res.winner.model).toBe("gemini-4-neon");

    // On a 3p-only route, fail_open_subscription must NOT launch into a 0%-remaining 3p pool
    // whether 3p-5h is disabled:true OR omitted (F2).
    const only3pRoute = smartRouteConfigSchema.parse({
      id: "design-3p",
      name: "Design 3p",
      strategy: "priority",
      candidates: [{ provider: "antigravity", model: "claude-opus-5-5", tier: "primary" }],
    });
    expect(
      resolveSmartRoute({
        route: only3pRoute,
        policy: defaultPolicy,
        reports: [report],
        availableProviders: new Set(["antigravity"]),
        nowMs: NOW,
      }).ok,
    ).toBe(false);
    const omitted5hReport: NormalizedUsageReport = {
      ...report,
      windows: report.windows.map((w) => (w.id === "3p-weekly" ? { ...w, fiveHourDisabled: undefined } : w)),
    };
    expect(
      resolveSmartRoute({
        route: only3pRoute,
        policy: defaultPolicy,
        reports: [omitted5hReport],
        availableProviders: new Set(["antigravity"]),
        nowMs: NOW,
      }).ok,
    ).toBe(false);
  });

  test("unactivated 3p routes cleanly without expiring flag; M4 preserves Claude Code #1; M6 disabledFamilies:[claude] admits antigravity/claude-opus-5-5 as anthropic", () => {
    const unactivatedReport: NormalizedUsageReport = {
      sourceId: "antigravity",
      status: "available",
      planLabel: null,
      balances: [],
      windows: [
        { id: "gemini-weekly", label: "Gemini · Weekly", usedPct: 20, remainingPct: 80, resetsAt: isoAfterHours(10) },
        { id: "gemini-5h", label: "Gemini · 5h", usedPct: 10, remainingPct: 90, resetsAt: isoAfterHours(3) },
        { id: "3p-weekly", label: "Claude and GPT · Weekly", usedPct: 0, remainingPct: 100, resetsAt: null, fiveHourDisabled: true },
      ],
    };
    const claudeReport: NormalizedUsageReport = {
      sourceId: "claude",
      status: "available",
      planLabel: "Max",
      balances: [],
      windows: [
        { id: "weekly", label: "Weekly", usedPct: 30, remainingPct: 70, resetsAt: isoAfterHours(80) },
        { id: "five_hour", label: "5h", usedPct: 10, remainingPct: 90, resetsAt: isoAfterHours(3) },
      ],
    };
    const m4Design = smartRouteConfigSchema.parse({
      id: "design",
      name: "Design",
      strategy: "priority",
      candidates: [
        { provider: "claude", model: "claude-opus-5-6", tier: "primary" },
        { provider: "antigravity", model: "claude-opus-5-5", tier: "secondary" },
        { provider: "antigravity", model: "gemini-4-neon", tier: "secondary" },
      ],
    });
    const m4Healthy = resolveSmartRoute({
      route: m4Design,
      policy: defaultPolicy,
      reports: [claudeReport, unactivatedReport],
      availableProviders: new Set(["claude", "antigravity"]),
      nowMs: NOW,
    });
    expect(m4Healthy.ok).toBe(true);
    if (m4Healthy.ok) {
      expect(m4Healthy.winner).toMatchObject({ provider: "claude", model: "claude-opus-5-6" });
      expect(m4Healthy.evaluations[1]).toMatchObject({ status: "healthy", isExpiring: false });
    }

    // M6 with disabledFamilies: ["claude"] blocks native claude yet admits antigravity/claude-opus-5-5
    // while keeping its resolved modelFamily === "anthropic" for cross-family review accounting.
    const m6Res = resolveSmartRoute({
      route: m4Design,
      policy: defaultPolicy,
      reports: [claudeReport, unactivatedReport],
      availableProviders: new Set(["claude", "antigravity"]),
      disabledFamilies: ["claude"],
      nowMs: NOW,
    });
    expect(m6Res.ok).toBe(true);
    if (m6Res.ok) {
      expect(m6Res.evaluations[0]?.status).toBe("disabled_on_host");
      expect(m6Res.winner).toMatchObject({ provider: "antigravity", model: "claude-opus-5-5" });
    }
    expect(resolveModelFamily("antigravity", "claude-opus-5-5")).toBe("anthropic");
    expect(resolveModelFamily("antigravity", "gemini-4-neon")).toBe("google");

    // F3: Custom Antigravity slot missing 3p pool returns unavailable_on_host (never usage_unknown),
    // and evaluateUsageReadiness honors passed 98% / 95% cutoffs on Antigravity 3p.
    const customGeminiOnly: NormalizedUsageReport = {
      sourceId: "antigravity-work",
      status: "available",
      planLabel: null,
      balances: [],
      windows: [
        { id: "gemini-weekly", label: "Gemini · Weekly", usedPct: 20, remainingPct: 80, resetsAt: isoAfterHours(90) },
        { id: "gemini-5h", label: "Gemini · 5h", usedPct: 10, remainingPct: 90, resetsAt: isoAfterHours(3) },
      ],
    };
    const customRoute = smartRouteConfigSchema.parse({
      id: "design-custom",
      name: "Design Custom",
      strategy: "priority",
      candidates: [{ provider: "antigravity-work", model: "claude-opus-5-5", tier: "primary" }],
    });
    const customRes = resolveSmartRoute({
      route: customRoute,
      policy: defaultPolicy,
      reports: [customGeminiOnly],
      availableProviders: new Set(["antigravity-work"]),
      nowMs: NOW,
    });
    expect(customRes.ok).toBe(false);
    expect(customRes.evaluations[0]?.status).toBe("unavailable_on_host");

    const agy98Report: NormalizedUsageReport = {
      sourceId: "antigravity",
      status: "available",
      planLabel: null,
      balances: [],
      windows: [
        { id: "3p-weekly", label: "3p · Weekly", usedPct: 98, remainingPct: 2, resetsAt: isoAfterHours(50) },
        { id: "3p-5h", label: "3p · 5h", usedPct: 10, remainingPct: 90, resetsAt: isoAfterHours(3) },
      ],
    };
    expect(
      evaluateUsageReadiness({
        provider: "antigravity",
        model: "claude-opus-5-5",
        reports: [agy98Report],
        nowMs: NOW,
        weeklyCutoffPct: 98,
        sessionCutoffPct: 98,
      }).status,
    ).toBe("exhausted");
  });
});

describe("subscription evidence at selection", () => {
  const provider = "codex";
  const model = "gpt-5.4";
  const weekly = { id: "weekly", label: "Weekly", usedPct: 99, remainingPct: 1, resetsAt: isoAfterHours(80) };
  const paid: NormalizedUsageReport = {
    sourceId: provider, status: "available", planLabel: "Plus", observedAt: new Date(NOW).toISOString(),
    windows: [weekly], balances: [{ id: "credits", label: "Credits", unit: "credits", remaining: 500 }],
  };

  test("revocation prevents credit fallback in ordinary routing and recovery", () => {
    const cfg = parseSmartRouterConfig({
      routes: [{ id: "work", name: "Work", candidates: [{ provider, model, tier: "primary" }] }],
      providerControls: { codex: { allowCreditsBurn: true } },
    });
    const check = (revokedCreditsProviders: Set<string>) => {
      const common = { nowMs: NOW, reports: [paid], revokedCreditsProviders };
      return [
        resolveSmartRoute({ ...common, route: cfg.routes[0]!, policy: cfg.policy, providerControls: cfg.providerControls }).ok,
        evaluateUsageReadiness({ ...common, provider, model, allowCreditsBurn: true }).status === "ready",
      ];
    };
    expect(check(new Set())).toEqual([true, true]);
    expect(check(new Set([provider]))).toEqual([false, false]);
  });

  test("revocation preserves the protective cutoff when a balance is omitted", () => {
    expect(evaluateUsageReadiness({
      provider, model, nowMs: NOW, reports: [{ ...paid, balances: [] }],
      allowCreditsBurn: true, revokedCreditsProviders: new Set([provider]),
      enforceStrictRecoveryGuards: false,
    }).status).toBe("exhausted");
  });

  test("a strict direct reroute continues past the first revoked sibling", () => {
    const slotIds = [provider, "codex-alt", "codex-clean"];
    const providerMeta = slotIds.map(id => ({
      id, label: id, extendsProvider: id === provider ? null : provider, baseFamily: "codex" as const,
      enabled: true, isCustomProfile: id !== provider, billingMode: "subscription" as const,
      hasApiKeyEnv: false, baseUrlHost: null, isolatedHomePath: null,
      authStatus: "authenticated" as const, accountLabel: null,
    }));
    const result = selectSameFamilyDirectReroute({
      requestedProvider: provider, requestedModel: model, baseFamily: "codex", slotIds,
      providerMeta, routes: [], policy: defaultPolicy, nowMs: NOW, strictNoCreditsBurn: true,
      reports: slotIds.map((sourceId, i) => ({
        ...paid, sourceId, balances: [], windows: [i ? { ...weekly, usedPct: 10, remainingPct: 90 } : weekly],
      })),
      revokedCreditsProviders: new Set(["codex-alt"]),
    });
    expect(result.reroute && result.targetProvider).toBe("codex-clean");
  });

  test("an empty observation timestamp cannot prove fresh credits", () => {
    const fresh = (observedAt: string) => isCreditsBurnReportFresh({ report: { ...paid, observedAt }, nowMs: NOW });
    expect(fresh(new Date(NOW).toISOString())).toBe(true);
    expect(fresh("")).toBe(false);
    expect(fresh("   ")).toBe(false);
  });

  test("inferred Codex slots ignore specialty quotas", () => {
    const specialty = { ...weekly, id: "code_review:weekly" };
    expect(selectPoolWindows("codex-work", model, [specialty, weekly]).weekly?.id).toBe("weekly");
  });
});
