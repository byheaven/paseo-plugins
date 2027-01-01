import { describe, expect, test } from "bun:test";
import {
  evaluateCodexFastDecision,
  resolveSmartRoute,
} from "./routing-engine";
import {
  DEFAULT_SMART_ROUTER_CONFIG,
  parseSmartRouterConfig,
  smartRouteConfigSchema,
} from "./settings";
import { codexFastReasonSchema } from "./route-metadata";
import {
  evaluateExpiringPumpCandidates,
  evaluateStrictSubscriptionAdmission,
  stepExpiringPumpConfirmations,
} from "./quota-rebound";
import { exportConfigJson, parseConfigImport } from "../client/config-edit";
import { classifyCodexFastSessionKind, nextTomorrowMorningEightIso } from "./codex-fast";
import type { NormalizedUsageReport } from "./usage-types";

const NOW = Date.parse("2026-12-26T13:05:00Z");
const HOUR = 3_600_000;

function isoAfterHours(hours: number): string {
  return new Date(NOW + hours * HOUR).toISOString();
}

function codexReport(usedPct: number, hoursToReset: number, sourceId = "codex"): NormalizedUsageReport {
  return {
    sourceId,
    status: "available",
    observedAt: new Date(NOW - 5_000).toISOString(),
    planLabel: "prolite",
    windows: [
      {
        id: "weekly",
        label: "Weekly",
        usedPct,
        remainingPct: Math.max(0, 100 - usedPct),
        resetsAt: isoAfterHours(hoursToReset),
        durationSeconds: 7 * 86_400,
      },
    ],
    balances: [],
  };
}

describe("Codex Fast v2 (scenario + effective expiry + earlyResetAt)", () => {
  test("late quoted work labels select background pacing without marking ordinary chats", () => {
    expect(classifyCodexFastSessionKind({ labels: { '"autonomous_rsi"': '"yes"' } })).toBe("background");
    expect(classifyCodexFastSessionKind({ labels: { '"smart-router.no-credits-burn"': "true" } })).toBe("background");
    expect(classifyCodexFastSessionKind({ labels: { '"paseo.parent-agent-id"': "parent" } })).toBe("background");
    expect(classifyCodexFastSessionKind({ labels: { '"autonomous_rsi"': '"false"' } })).toBe("foreground");
  });

  test("default expiringWindowHours aligns with 48h baseline", () => {
    expect(DEFAULT_SMART_ROUTER_CONFIG.policy.expiringWindowHours).toBe(48);
  });

  test("retires linear weekly pacing: 74% used 6.5d before reset stays Fast for foreground", () => {
    const policy = parseSmartRouterConfig({}).policy;
    const decision = evaluateCodexFastDecision({
      policy: policy.codexFast,
      routingPolicy: policy,
      report: codexReport(74, 156),
      nowMs: NOW,
      sessionKind: "foreground",
    });

    expect(decision.fastOn).toBe(true);
    expect(decision.serviceTier).toBe("priority");
    expect(codexFastReasonSchema.safeParse(decision.reason).success).toBe(true);
  });

  test("non-expiring background/surplus session uses standard tier (default) even at low usage", () => {
    const policy = parseSmartRouterConfig({}).policy;
    const decision = evaluateCodexFastDecision({
      policy: policy.codexFast,
      routingPolicy: policy,
      report: codexReport(15, 140),
      nowMs: NOW,
      sessionKind: "background",
    });

    expect(decision.fastOn).toBe(false);
    expect(decision.serviceTier).toBe("default");
    expect(codexFastReasonSchema.safeParse(decision.reason).success).toBe(true);
  });

  test("upstream expiring window (<= 48h & > 2% remaining) turns Fast ON for both foreground and background even >= 90%", () => {
    const policy = parseSmartRouterConfig({}).policy;
    const report = codexReport(96, 40);
    for (const sessionKind of ["foreground", "background"] as const) {
      const decision = evaluateCodexFastDecision({
        policy: policy.codexFast,
        routingPolicy: policy,
        report,
        nowMs: NOW,
        sessionKind,
      });
      expect(decision.fastOn).toBe(true);
      expect(decision.serviceTier).toBe("priority");
      expect(decision.reason).toBe("expiring_sprint");
    }
  });

  test("persistent thinking mode forces standard tier even at low usage and during expiring or early-reset sprint", () => {
    const policy = parseSmartRouterConfig({
      policy: {
        codexFast: {
          earlyResetAt: isoAfterHours(10),
          earlyResetDeclaredAt: new Date(NOW - 30 * 60_000).toISOString(),
        },
      },
    }).policy;
    const decision = evaluateCodexFastDecision({
      policy: policy.codexFast,
      routingPolicy: policy,
      report: codexReport(10, 10),
      nowMs: NOW,
      sessionKind: "foreground",
      thinkingOptionId: "persistent",
    });

    expect(decision.fastOn).toBe(false);
    expect(decision.serviceTier).toBe("default");
    expect(decision.detail).toBe("persistent_no_fast");
    expect(codexFastReasonSchema.safeParse(decision.reason).success).toBe(true);
  });

  test("active earlyResetAt turns Fast ON for background, admits strict 96% (<98%), and qualifies expiringPump", () => {
    const declaredAt = new Date(NOW - 30 * 60_000).toISOString();
    const earlyResetAt = isoAfterHours(11);
    const config = parseSmartRouterConfig({
      policy: {
        expiringWindowHours: 48,
        expiringMinRemainingPct: 2,
        codexFast: {
          enabled: true,
          disableUsedPct: 90,
          earlyResetAt,
          earlyResetDeclaredAt: declaredAt,
        },
      },
    });
    const report = codexReport(96, 156, "codex");

    const fastBg = evaluateCodexFastDecision({
      policy: config.policy.codexFast,
      routingPolicy: config.policy,
      report,
      nowMs: NOW,
      sessionKind: "background",
    });
    expect(fastBg.fastOn).toBe(true);
    expect(fastBg.serviceTier).toBe("priority");
    expect(fastBg.reason).toBe("expiring_sprint");

    const route = smartRouteConfigSchema.parse({
      id: "bug",
      name: "Bug",
      strategy: "priority",
      candidates: [{ provider: "codex", model: "gpt-6.3-astra", tier: "primary" }],
    });
    const strictResolved = resolveSmartRoute({
      route,
      policy: config.policy,
      reports: [report],
      availableProviders: new Set(["codex"]),
      nowMs: NOW,
      strictNoCreditsBurn: true,
    });
    expect(strictResolved.ok).toBe(true);
    if (strictResolved.ok) {
      expect(strictResolved.evaluations[0]?.isExpiring).toBe(true);
      expect(strictResolved.winner.providerOptions.service_tier).toBe("priority");
    }

    const sample = {
      provider: "codex",
      accountKey: "acct:test-codex",
      observedAtMs: NOW - 5_000,
      probeStartedAtMs: NOW - 6_000,
      probeId: "probe-1",
      sourceKind: "direct_probe" as const,
      isConflicting: false,
      isMetered: false,
      isFreeOrProtected: false,
      authStatus: "authenticated" as const,
      hasPaidCredits: false,
      creditsState: "zero" as const,
      creditsRemaining: null,
      windows: [
        {
          windowId: "weekly",
          label: "Weekly",
          windowKind: "weekly" as const,
          usedPct: 74,
          remainingPct: 26,
          resetsAtMs: NOW + 156 * HOUR,
          durationSeconds: 7 * 86_400,
        },
      ],
    };
    const admission = evaluateStrictSubscriptionAdmission({
      provider: "codex",
      model: "gpt-6.3-astra",
      sample: { ...sample, windows: [{ ...sample.windows[0]!, usedPct: 96, remainingPct: 4 }] },
      policy: config.policy,
      nowMs: NOW,
    });
    expect(admission.admitted).toBe(true);
    expect(admission.isExpiring).toBe(true);

    const pumpCandidates = evaluateExpiringPumpCandidates({
      samples: [sample],
      reports: [codexReport(74, 156, "codex")],
      policy: config.policy,
      pumpPolicy: config.recovery.quotaRebound.expiringPump,
      nowMs: NOW,
    });
    expect(pumpCandidates.some((c) => c.kind === "subscription_expiring" && c.provider === "codex")).toBe(true);
  });

  test("earlyResetAt self-supersedes per account when an early reset already landed after declaredAt", () => {
    const declaredAtMs = NOW - 2 * HOUR;
    const earlyResetAt = isoAfterHours(1);
    const config = parseSmartRouterConfig({
      policy: {
        codexFast: {
          earlyResetAt,
          earlyResetDeclaredAt: new Date(declaredAtMs).toISOString(),
        },
      },
    });
    // Account A already reset 30 min ago: upstream resetsAt is now + 7d - 30min => windowStart = NOW - 30min > declaredAt + 5min.
    const accountAReset = codexReport(1, 7 * 24 - 0.5, "codex");
    // Account B has NOT reset yet: upstream resetsAt is still 6.5d out => windowStart = NOW - 12h < declaredAt.
    const accountBPending = codexReport(74, 156, "codex-b");

    const fastA = evaluateCodexFastDecision({
      policy: config.policy.codexFast,
      routingPolicy: config.policy,
      report: accountAReset,
      nowMs: NOW,
      sessionKind: "background",
    });
    const fastB = evaluateCodexFastDecision({
      policy: config.policy.codexFast,
      routingPolicy: config.policy,
      report: accountBPending,
      nowMs: NOW,
      sessionKind: "background",
    });

    expect(fastA.fastOn).toBe(false);
    expect(fastB.fastOn).toBe(true);
    expect(fastB.reason).toBe("expiring_sprint");

    // Pre-declaration stale observation or missing durationSeconds must NEVER falsely supersede earlyResetAt.
    const staleObsReport: NormalizedUsageReport = {
      ...accountAReset,
      observedAt: new Date(declaredAtMs - 60_000).toISOString(),
    };
    const fastStaleObs = evaluateCodexFastDecision({
      policy: config.policy.codexFast,
      routingPolicy: config.policy,
      report: staleObsReport,
      nowMs: NOW,
      sessionKind: "background",
    });
    expect(fastStaleObs.fastOn).toBe(true);

    const missingDurationReport: NormalizedUsageReport = {
      ...accountAReset,
      windows: [{ ...accountAReset.windows[0]!, durationSeconds: undefined }],
    };
    const fastMissingDuration = evaluateCodexFastDecision({
      policy: config.policy.codexFast,
      routingPolicy: config.policy,
      report: missingDurationReport,
      nowMs: NOW,
      sessionKind: "background",
    });
    expect(fastMissingDuration.fastOn).toBe(true);

    // Same-reset holiday top-up confirmed via reboundAfterDeclaredAt supersedes earlyResetAt cleanly.
    const fastRebounded = evaluateCodexFastDecision({
      policy: config.policy.codexFast,
      routingPolicy: config.policy,
      report: accountBPending,
      nowMs: NOW,
      sessionKind: "background",
      reboundedAfterDeclaredAt: true,
    });
    expect(fastRebounded.fastOn).toBe(false);

    // Past or malformed earlyResetAt auto-expires cleanly without sprinting.
    const expiredCfg = parseSmartRouterConfig({
      policy: {
        codexFast: {
          earlyResetAt: new Date(NOW - 1_000).toISOString(),
          earlyResetDeclaredAt: new Date(NOW - 3_600_000).toISOString(),
        },
      },
    });
    expect(
      evaluateCodexFastDecision({
        policy: expiredCfg.policy.codexFast,
        routingPolicy: expiredCfg.policy,
        report: accountBPending,
        nowMs: NOW,
        sessionKind: "background",
      }).fastOn,
    ).toBe(false);
  });

  test("healthy subscription Codex in fallback tier works when primary and secondary are exhausted, while keeping metered gated", () => {
    const route = smartRouteConfigSchema.parse({
      id: "feature",
      name: "Feature",
      strategy: "priority",
      candidates: [
        { provider: "antigravity", model: "gemini-4-neon", tier: "primary" },
        { provider: "antigravity", model: "claude-opus-5-5", tier: "secondary" },
        { provider: "codex", model: "gpt-6.3-astra", tier: "fallback" },
        { provider: "pi", model: "deepseek/deepseek-flash", tier: "fallback" },
      ],
    });
    const reports: NormalizedUsageReport[] = [
      {
        sourceId: "antigravity",
        status: "available",
        planLabel: null,
        windows: [
          { id: "gemini-weekly", label: "Gemini · Weekly", usedPct: 99, remainingPct: 1, resetsAt: isoAfterHours(20) },
          { id: "gemini-5h", label: "Gemini · 5h", usedPct: 10, remainingPct: 90, resetsAt: isoAfterHours(3) },
          { id: "3p-weekly", label: "3p · Weekly", usedPct: 99, remainingPct: 1, resetsAt: isoAfterHours(20) },
          { id: "3p-5h", label: "3p · 5h", usedPct: 10, remainingPct: 90, resetsAt: isoAfterHours(3) },
        ],
        balances: [],
      },
      codexReport(40, 120, "codex"),
    ];
    const policy = parseSmartRouterConfig({ policy: { exhaustionBehavior: "fail_open_subscription" } }).policy;
    const res = resolveSmartRoute({
      route,
      policy,
      reports,
      availableProviders: new Set(["antigravity", "codex", "pi"]),
      nowMs: NOW,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.winner.provider).toBe("codex");
      expect(res.winner.tier).toBe("fallback");
    }

    const failover = resolveSmartRoute({
      route,
      policy,
      reports,
      availableProviders: new Set(["antigravity", "codex", "pi"]),
      nowMs: NOW,
      requireHealthy: true,
    });
    expect(failover.ok).toBe(true);
    if (failover.ok) {
      expect(failover.winner.provider).toBe("codex");
      expect(failover.winner.tier).toBe("fallback");
    }
  });

  test("exportConfigJson strips ephemeral earlyResetAt and parseConfigImport preserves local host override", () => {
    const local = parseSmartRouterConfig({
      policy: {
        codexFast: {
          earlyResetAt: isoAfterHours(10),
          earlyResetDeclaredAt: new Date(NOW - 10_000).toISOString(),
        },
      },
    });
    expect(local.policy.codexFast.earlyResetAt).toBe(isoAfterHours(10));
    expect(local.policy.codexFast.earlyResetDeclaredAt).toBe(new Date(NOW - 10_000).toISOString());
    const exported = JSON.parse(exportConfigJson(local));
    expect(exported.policy.codexFast.earlyResetAt).toBeUndefined();
    expect(exported.policy.codexFast.earlyResetDeclaredAt).toBeUndefined();

    const imported = parseConfigImport(
      JSON.stringify({
        policy: {
          weeklyCutoffPct: 98,
          codexFast: {
            enabled: true,
            disableUsedPct: 85,
            earlyResetAt: "2026-12-20T00:00:00Z",
            earlyResetDeclaredAt: "2026-12-19T00:00:00Z",
          },
        },
      }),
      local,
    );
    expect(imported.ok).toBe(true);
    if (imported.ok) {
      expect(imported.config.policy.codexFast.disableUsedPct).toBe(85);
      expect(imported.config.policy.codexFast.earlyResetAt).toBe(local.policy.codexFast.earlyResetAt);
      expect(imported.config.policy.codexFast.earlyResetDeclaredAt).toBe(local.policy.codexFast.earlyResetDeclaredAt);
    }
  });

  test("H4: rejects normalValue='priority' on import and forces 'default' on credits burn & persistent even if policy object is tampered", () => {
    const local = parseSmartRouterConfig({});
    const badImport = parseConfigImport(
      JSON.stringify({ policy: { codexFast: { normalValue: "priority" } } }),
      local,
    );
    expect(badImport.ok).toBe(false);

    const tamperedPolicy = { ...local.policy.codexFast, normalValue: "priority" as never };
    const burnDec = evaluateCodexFastDecision({
      policy: tamperedPolicy,
      routingPolicy: local.policy,
      report: codexReport(50, 120),
      nowMs: NOW,
      usingCreditsBurn: true,
    });
    expect(burnDec.serviceTier).toBe("default");

    const persistentDec = evaluateCodexFastDecision({
      policy: tamperedPolicy,
      routingPolicy: local.policy,
      report: codexReport(10, 10),
      nowMs: NOW,
      thinkingOptionId: "persistent",
    });
    expect(persistentDec.serviceTier).toBe("default");
  });

  test("H6: usage_unknown fallback (e.g. pi) never bypasses allow_fallback_tier when primary is paused or excluded", () => {
    const route = smartRouteConfigSchema.parse({
      id: "feature",
      name: "Feature",
      strategy: "priority",
      candidates: [
        { provider: "antigravity", model: "gemini-4-neon", tier: "primary" },
        { provider: "pi", model: "deepseek/deepseek-flash", tier: "fallback" },
      ],
    });
    const policy = parseSmartRouterConfig({ policy: { exhaustionBehavior: "fail_open_subscription" } }).policy;

    const pausedRes = resolveSmartRoute({
      route,
      policy,
      reports: [],
      availableProviders: new Set(["antigravity", "pi"]),
      providerControls: {
        antigravity: { paused: true, billingMode: "auto", allowCreditsBurn: false, note: "" },
      },
      nowMs: NOW,
    });
    expect(pausedRes.ok).toBe(false);

    const excludedRes = resolveSmartRoute({
      route,
      policy,
      reports: [],
      availableProviders: new Set(["antigravity", "pi"]),
      excludeCandidates: [{ provider: "antigravity", model: "gemini-4-neon" }],
      forbidMetered: true,
      nowMs: NOW,
    });
    expect(excludedRes.ok).toBe(false);
  });

  test("H8: missing/invalid/future earlyResetDeclaredAt never activates sprint, missing observedAt never supersedes, and pump keeps raw null resetsAtMs separate", () => {
    const report96 = codexReport(96, 156, "codex");
    for (const badDeclared of [undefined, "not-a-date", new Date(NOW + 2 * HOUR).toISOString()]) {
      const cfg = parseSmartRouterConfig({
        policy: {
          codexFast: {
            earlyResetAt: isoAfterHours(10),
            ...(badDeclared !== undefined ? { earlyResetDeclaredAt: badDeclared } : {}),
          },
        },
      });
      const bg = evaluateCodexFastDecision({
        policy: cfg.policy.codexFast,
        routingPolicy: cfg.policy,
        report: report96,
        nowMs: NOW,
        sessionKind: "background",
      });
      expect(bg.fastOn).toBe(false);

      const strict = evaluateStrictSubscriptionAdmission({
        provider: "codex",
        model: "gpt-6.3-astra",
        sample: {
          provider: "codex",
          accountKey: "acct:1",
          observedAtMs: NOW - 5_000,
          probeStartedAtMs: NOW - 6_000,
          probeId: "p-1",
          sourceKind: "direct_probe",
          isConflicting: false,
          isMetered: false,
          isFreeOrProtected: false,
          authStatus: "authenticated",
          hasPaidCredits: false,
          creditsState: "zero",
          creditsRemaining: null,
          windows: [
            {
              windowId: "weekly",
              label: "Weekly",
              windowKind: "weekly",
              usedPct: 96,
              remainingPct: 4,
              resetsAtMs: NOW + 156 * HOUR,
              durationSeconds: 7 * 86_400,
            },
          ],
        },
        policy: cfg.policy,
        nowMs: NOW,
      });
      expect(strict.admitted).toBe(false);
    }

    // Missing observedAt must NOT supersede active earlyResetAt.
    const validCfg = parseSmartRouterConfig({
      policy: {
        codexFast: {
          earlyResetAt: isoAfterHours(10),
          earlyResetDeclaredAt: new Date(NOW - 2 * HOUR).toISOString(),
        },
      },
    });
    const noObsReport: NormalizedUsageReport = {
      ...codexReport(1, 7 * 24 - 0.5, "codex"),
      observedAt: undefined,
    };
    const stillSprinting = evaluateCodexFastDecision({
      policy: validCfg.policy.codexFast,
      routingPolicy: validCfg.policy,
      report: noObsReport,
      nowMs: NOW,
      sessionKind: "background",
    });
    expect(stillSprinting.fastOn).toBe(true);

    // Expiring pump keeps raw upstream resetsAtMs = null separate from artificial effectiveResetMs.
    const nullResetSample = {
      provider: "codex",
      accountKey: "acct:null-reset",
      observedAtMs: NOW - 5_000,
      probeStartedAtMs: NOW - 6_000,
      probeId: "p-null-1",
      refreshSeq: 1,
      sourceKind: "direct_probe" as const,
      isConflicting: false,
      isMetered: false,
      isFreeOrProtected: false,
      authStatus: "authenticated" as const,
      hasPaidCredits: false,
      creditsState: "zero" as const,
      creditsRemaining: null,
      windows: [
        {
          windowId: "weekly",
          label: "Weekly",
          windowKind: "weekly" as const,
          usedPct: 60,
          remainingPct: 40,
          resetsAtMs: null,
          durationSeconds: 7 * 86_400,
        },
      ],
    };
    const nullResetReport: NormalizedUsageReport = {
      ...codexReport(60, 156, "codex"),
      windows: [{ id: "weekly", label: "Weekly", usedPct: 60, remainingPct: 40, resetsAt: null, durationSeconds: 7 * 86_400 }],
    };
    const cands = evaluateExpiringPumpCandidates({
      samples: [nullResetSample],
      reports: [nullResetReport],
      policy: validCfg.policy,
      pumpPolicy: validCfg.recovery.quotaRebound.expiringPump,
      nowMs: NOW,
    });
    const subCand = cands.find((c) => c.kind === "subscription_expiring");
    expect(subCand).toBeDefined();
    if (subCand && subCand.kind === "subscription_expiring") {
      expect(subCand.resetsAtMs).toBeNull();
      expect(subCand.effectiveResetMs).toBe(Date.parse(isoAfterHours(10)));
      const stepped = stepExpiringPumpConfirmations({
        existing: new Map(),
        candidates: [subCand],
        refreshedProviders: new Set(["codex"]),
        nowMs: NOW,
      });
      expect(stepped.next.get(subCand.candidateKey)?.resetsAtMs).toBeNull();
    }
  });

  test("M2: EDF prefers earlier expiring Codex peer (2h over 20h) in both primary and fallback tiers", () => {
    const policy = parseSmartRouterConfig({}).policy;
    const reports = [codexReport(40, 20, "codex"), codexReport(40, 2, "codex-b")];
    for (const tier of ["primary", "fallback"] as const) {
      const route = smartRouteConfigSchema.parse({
        id: tier === "primary" ? "bug" : "feature",
        name: tier,
        strategy: "priority",
        candidates: [
          { provider: "codex", model: "gpt-6.3-astra", tier },
          { provider: "codex-b", model: "gpt-6.3-astra", tier },
        ],
      });
      const res = resolveSmartRoute({
        route,
        policy,
        reports,
        availableProviders: new Set(["codex", "codex-b"]),
        nowMs: NOW,
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.winner.provider).toBe("codex-b");
      }
    }
  });

  test("M3: nextTomorrowMorningEightIso always picks next calendar day at 08:00 even when clicked at 06:00", () => {
    const atSixAm = new Date(2026, 11, 26, 6, 0, 0, 0).getTime();
    const resSix = new Date(nextTomorrowMorningEightIso(atSixAm));
    expect(resSix.getFullYear()).toBe(2026);
    expect(resSix.getMonth()).toBe(11);
    expect(resSix.getDate()).toBe(27);
    expect(resSix.getHours()).toBe(8);
    expect(resSix.getMinutes()).toBe(0);

    const atTenPm = new Date(2026, 11, 26, 22, 0, 0, 0).getTime();
    const resTen = new Date(nextTomorrowMorningEightIso(atTenPm));
    expect(resTen.getDate()).toBe(27);
    expect(resTen.getHours()).toBe(8);
  });
});

test("missing weekly evidence cannot authorize priority, even during an early reset", () => {
  for (const earlyResetAt of [undefined, isoAfterHours(2)]) {
    const policy = parseSmartRouterConfig({ policy: { codexFast: {
      earlyResetAt, earlyResetDeclaredAt: isoAfterHours(-1),
    } } }).policy;
    const input = { policy: policy.codexFast, routingPolicy: policy, nowMs: NOW };
    for (const sessionKind of ["foreground", "background"] as const) {
      expect(evaluateCodexFastDecision({ ...input, report: undefined, sessionKind }))
        .toMatchObject({ serviceTier: "default", fastOn: false });
    }
    expect(evaluateCodexFastDecision({ ...input, report: codexReport(89, 140) }).serviceTier).toBe("priority");
  }
});
