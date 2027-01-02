import { describe, expect, test } from "bun:test";
import { DEFAULT_SMART_ROUTER_CONFIG, smartRouterSettingsSchema } from "../shared/settings";
import {
  botRuleToDraft,
  comparableRouteDraft,
  deriveRouteId,
  describeExpiringFreeCreditsState,
  exportConfigJson,
  failoverPolicyToSelectValue,
  newRouteDraft,
  parseConfigImport,
  prepareExpiringFreeCreditsGrant,
  revokeExpiringFreeCreditsGrant,
  routeToDraft,
  sameValue,
  selectValueToFailoverPolicy,
  splitList,
  validateBotRuleDraft,
  validateRouteDraft,
} from "./config-edit";

const config = smartRouterSettingsSchema.parse({
  routes: [
    {
      id: "feature",
      name: "Feature",
      candidates: [
        { provider: "codex", model: "gpt-5", tier: "primary" },
        { provider: "claude", model: "opus", tier: "secondary" },
      ],
    },
    { id: "review", name: "Review", strategy: "priority", candidates: [] },
  ],
  policy: { weeklyCutoffPct: 90 },
});

describe("parseConfigImport", () => {
  test("external checking and mandatory child billing stay on the owning host", () => {
    const policy = {
      requireChildBillingProtection: true,
      promptGuard: { enabled: true, expiresAt: "2030-01-01T00:00:00Z" },
      exitGates: { ruleReadGuard: true, turnExitMode: "enforce" as const, askCardMode: "shadow" as const },
    };
    const local = smartRouterSettingsSchema.parse({ policy });
    const exported = JSON.parse(exportConfigJson(local));
    expect(exported.policy.promptGuard).toBeUndefined();
    expect(exported.policy.exitGates).toBeUndefined();
    expect(exported.policy.requireChildBillingProtection).toBeUndefined();
    for (const [from, to] of [[local, config], [config, local]]) {
      const result = parseConfigImport(JSON.stringify(from), to);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.config.policy.promptGuard).toEqual(to.policy.promptGuard);
        expect(result.config.policy.exitGates).toEqual(to.policy.exitGates);
        expect(result.config.policy.requireChildBillingProtection).toBe(to.policy.requireChildBillingProtection);
      }
    }
  });
  test("an exported document imports back unchanged and replaces every section", () => {
    const result = parseConfigImport(exportConfigJson(config), DEFAULT_SMART_ROUTER_CONFIG);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config).toEqual(config);
    expect(result.replaced).toEqual(["路由", "路由策略", "会话恢复", "Bot 接管", "账号控制", "多机集群"]);
    expect(result.routeCount).toBe(2);
    expect(result.candidateCount).toBe(2);
  });

  test("a bare route array keeps the current policy", () => {
    const result = parseConfigImport(
      JSON.stringify([{ id: "solo", name: "Solo", candidates: [] }]),
      config,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.routes.map((r) => r.id)).toEqual(["solo"]);
    expect(result.config.policy.weeklyCutoffPct).toBe(90);
    expect(result.replaced).toEqual(["路由"]);
  });

  test("a partial document only replaces the sections it names", () => {
    const result = parseConfigImport(JSON.stringify({ recovery: { enabled: false } }), config);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.routes).toEqual(config.routes);
    expect(result.config.recovery.enabled).toBe(false);
    expect(result.replaced).toEqual(["会话恢复"]);
  });

  test("rejects arbitrary or secret-bearing providerOptions on import and strips them on export", () => {
    const malicious = JSON.stringify({
      routes: [
        {
          id: "leak",
          name: "Leak",
          candidates: [
            {
              provider: "codex",
              model: "gpt-6.3-astra",
              tier: "primary",
              providerOptions: { env: { OPENAI_API_KEY: "sk-secret-123" } },
            },
          ],
        },
      ],
    });
    const imported = parseConfigImport(malicious, DEFAULT_SMART_ROUTER_CONFIG);
    expect(imported.ok).toBe(false);

    const polluted = {
      ...config,
      routes: [
        {
          ...config.routes[0]!,
          candidates: [
            {
              ...config.routes[0]!.candidates[0]!,
              providerOptions: {
                service_tier: "priority",
                env: { OPENAI_API_KEY: "sk-secret-123" },
              } as never,
            },
          ],
        },
      ],
    };
    const exported = exportConfigJson(polluted);
    expect(exported).not.toContain("OPENAI_API_KEY");
    expect(exported).not.toContain("sk-secret-123");
    expect(exported).toContain('"service_tier": "priority"');
  });

  test("rejects malformed JSON, unknown shapes, schema violations, and duplicate IDs", () => {
    expect(parseConfigImport("{ routes: ", config).ok).toBe(false);
    expect(parseConfigImport(JSON.stringify({ hello: 1 }), config).ok).toBe(false);

    const badCutoff = parseConfigImport(JSON.stringify({ policy: { weeklyCutoffPct: 10 } }), config);
    expect(badCutoff.ok).toBe(false);
    if (!badCutoff.ok) expect(badCutoff.message).toContain("policy.weeklyCutoffPct");

    const duplicate = parseConfigImport(
      JSON.stringify({
        routes: [
          { id: "a", name: "A" },
          { id: "A", name: "Again" },
        ],
      }),
      config,
    );
    expect(duplicate.ok).toBe(false);
  });

  test("preserves local host cluster.disabledFamilies and local host identity/role across cross-host JSON imports", () => {
    const computeHostLocal = smartRouterSettingsSchema.parse({
      ...config,
      cluster: {
        enabled: true,
        hostRole: "compute",
        preferredForHeavy: true,
        disabledFamilies: ["claude"],
        maxCpuBusyPct: 75,
        maxRunningAgents: 2,
        hostNote: "Compute node",
      },
    });
    const interactiveExport = exportConfigJson(
      smartRouterSettingsSchema.parse({
        routes: [{ id: "bug", name: "Bug", candidates: [{ provider: "codex", model: "gpt-5", tier: "primary" }] }],
        cluster: {
          enabled: true,
          hostRole: "interactive",
          preferredForHeavy: false,
          disabledFamilies: [],
          maxCpuBusyPct: 85,
          maxRunningAgents: 4,
          hostNote: "Primary workstation",
        },
      }),
    );

    const imported = parseConfigImport(interactiveExport, computeHostLocal);
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;
    expect(imported.config.routes.map((r) => r.id)).toEqual(["bug"]);
    expect(imported.config.cluster.disabledFamilies).toEqual(["claude"]);
    expect(imported.config.cluster.hostRole).toBe("compute");
    expect(imported.config.cluster.preferredForHeavy).toBe(true);
    expect(imported.config.cluster.hostNote).toBe("Compute node");
    expect(imported.config.cluster.maxCpuBusyPct).toBe(85);
    expect(imported.config.cluster.maxRunningAgents).toBe(4);
    expect(imported.preservedLocalCluster).toBe(true);

    // Reverse direction: importing a compute backup onto an interactive host must not inject disabledFamilies.
    const interactiveLocal = smartRouterSettingsSchema.parse({
      ...config,
      cluster: {
        enabled: true,
        hostRole: "interactive",
        preferredForHeavy: false,
        disabledFamilies: [],
        hostNote: "Interactive host",
      },
    });
    const reverseImport = parseConfigImport(exportConfigJson(computeHostLocal), interactiveLocal);
    expect(reverseImport.ok).toBe(true);
    if (!reverseImport.ok) return;
    expect(reverseImport.config.cluster.disabledFamilies).toEqual([]);
    expect(reverseImport.config.cluster.hostRole).toBe("interactive");
    expect(reverseImport.config.cluster.preferredForHeavy).toBe(false);
    expect(reverseImport.config.cluster.hostNote).toBe("Interactive host");

    // Schema validation still rejects invalid imported cluster values even when local fields are preserved.
    const invalidCluster = parseConfigImport(
      JSON.stringify({ cluster: { disabledFamilies: ["not-a-family"] } }),
      computeHostLocal,
    );
    expect(invalidCluster.ok).toBe(false);
  });

  test("omits host-private cluster.resourceLocks on export and preserves local locks across imports", () => {
    const localWithLocks = smartRouterSettingsSchema.parse({
      ...config,
      cluster: {
        ...config.cluster,
        resourceLocks: [{ name: "ios-simulator", path: "~/state/sim.lock" }],
      },
    });
    const exported = JSON.parse(exportConfigJson(localWithLocks)) as {
      cluster: Record<string, unknown>;
    };
    expect(exported.cluster.resourceLocks).toBeUndefined();
    expect(JSON.stringify(exported)).not.toContain("sim.lock");

    const foreignJson = JSON.stringify({
      cluster: {
        maxCpuBusyPct: 85,
        resourceLocks: [{ name: "/bad/foreign", path: "/foreign/secret.lock" }],
      },
    });
    const importedOntoLocal = parseConfigImport(foreignJson, localWithLocks);
    expect(importedOntoLocal.ok).toBe(true);
    if (importedOntoLocal.ok) {
      expect(importedOntoLocal.config.cluster.maxCpuBusyPct).toBe(85);
      expect(importedOntoLocal.config.cluster.resourceLocks).toEqual([
        { name: "ios-simulator", path: "~/state/sim.lock" },
      ]);
    }
    const importedOntoEmpty = parseConfigImport(foreignJson, config);
    expect(importedOntoEmpty.ok).toBe(true);
    if (importedOntoEmpty.ok) {
      expect(importedOntoEmpty.config.cluster.resourceLocks).toEqual([]);
    }
  });

  test("omits host-private antigravityManagerInlineBrake on export and preserves local config across policy imports", () => {
    const localWithBrake = smartRouterSettingsSchema.parse({
      ...config,
      policy: {
        ...config.policy,
        antigravityManagerInlineBrake: {
          enabled: true,
          allowedWriteRoots: ["~/local-vault"],
          maxShellCallsPerTurn: 5,
        },
      },
    });
    const exported = JSON.parse(exportConfigJson(localWithBrake)) as {
      policy: Record<string, unknown>;
    };
    expect(exported.policy.antigravityManagerInlineBrake).toBeUndefined();

    const foreignJson = JSON.stringify({
      policy: {
        ...config.policy,
        weeklyCutoffPct: 92,
        antigravityManagerInlineBrake: {
          enabled: false,
          allowedWriteRoots: ["/foreign/path"],
          maxShellCallsPerTurn: 20,
        },
      },
    });
    const importedOntoEnabled = parseConfigImport(foreignJson, localWithBrake);
    expect(importedOntoEnabled.ok).toBe(true);
    if (importedOntoEnabled.ok) {
      expect(importedOntoEnabled.config.policy.weeklyCutoffPct).toBe(92);
      expect(importedOntoEnabled.config.policy.antigravityManagerInlineBrake).toEqual({
        enabled: true,
        allowedWriteRoots: ["~/local-vault"],
        maxShellCallsPerTurn: 5,
      });
    }

    const importedOntoUnset = parseConfigImport(foreignJson, config);
    expect(importedOntoUnset.ok).toBe(true);
    if (importedOntoUnset.ok) {
      expect(importedOntoUnset.config.policy.antigravityManagerInlineBrake).toBeUndefined();
    }
  });

  test("omits host-private topLevelRolePrompt on export and preserves local config across policy imports", () => {
    const localWithRolePrompt = smartRouterSettingsSchema.parse({
      ...config,
      policy: {
        ...config.policy,
        topLevelRolePrompt: {
          enabled: true,
          promptFilePath: "~/.gemini/config/skills/task-owner/SKILL.md",
          families: ["antigravity", "codex"],
        },
      },
    });
    const exported = JSON.parse(exportConfigJson(localWithRolePrompt)) as {
      policy: Record<string, unknown>;
    };
    expect(exported.policy.topLevelRolePrompt).toBeUndefined();

    const foreignJson = JSON.stringify({
      policy: {
        ...config.policy,
        weeklyCutoffPct: 91,
        topLevelRolePrompt: {
          enabled: false,
          promptFilePath: "/foreign/role.md",
          families: ["codex"],
        },
      },
    });
    const importedOntoEnabled = parseConfigImport(foreignJson, localWithRolePrompt);
    expect(importedOntoEnabled.ok).toBe(true);
    if (importedOntoEnabled.ok) {
      expect(importedOntoEnabled.config.policy.weeklyCutoffPct).toBe(91);
      expect(importedOntoEnabled.config.policy.topLevelRolePrompt).toEqual({
        enabled: true,
        promptFilePath: "~/.gemini/config/skills/task-owner/SKILL.md",
        families: ["antigravity", "codex"],
      });
    }

    const importedOntoUnset = parseConfigImport(foreignJson, config);
    expect(importedOntoUnset.ok).toBe(true);
    if (importedOntoUnset.ok) {
      expect(importedOntoUnset.config.policy.topLevelRolePrompt).toBeUndefined();
    }

    // Malformed or path-less foreign host-private policy is stripped pre-parse and must not block import.
    const foreignMalformedPrivate = JSON.stringify({
      policy: {
        ...config.policy,
        weeklyCutoffPct: 92,
        topLevelRolePrompt: { enabled: false },
        antigravityManagerInlineBrake: { enabled: false },
        cloudGemini: { enabled: true },
      },
    });
    const importedMalformedPrivate = parseConfigImport(foreignMalformedPrivate, localWithRolePrompt);
    expect(importedMalformedPrivate.ok).toBe(true);
    if (importedMalformedPrivate.ok) {
      expect(importedMalformedPrivate.config.policy.weeklyCutoffPct).toBe(92);
      expect(importedMalformedPrivate.config.policy.topLevelRolePrompt).toEqual({
        enabled: true,
        promptFilePath: "~/.gemini/config/skills/task-owner/SKILL.md",
        families: ["antigravity", "codex"],
      });
    }
  });

  test("omits host-private cloudGemini on export and preserves local config across policy imports", () => {
    const localWithCloudGemini = smartRouterSettingsSchema.parse({
      ...config,
      policy: {
        ...config.policy,
        cloudGemini: {
          enabled: true,
          chromeProfileDir: "~/.local/share/agent-chrome/profile",
          refreshIntervalMinutes: 10,
          expiringWake: {
            enabled: true,
            targetBotMatch: "Flow",
            targetAgentId: "agent-local-1",
          },
        },
      },
    });
    const exported = JSON.parse(exportConfigJson(localWithCloudGemini)) as {
      policy: Record<string, unknown>;
    };
    expect(exported.policy.cloudGemini).toBeUndefined();

    const foreignJson = JSON.stringify({
      policy: {
        ...config.policy,
        weeklyCutoffPct: 93,
        cloudGemini: {
          enabled: false,
          chromeProfileDir: "/foreign/chrome",
          expiringWake: { enabled: false, targetBotMatch: "Other" },
        },
      },
    });
    const importedOntoEnabled = parseConfigImport(foreignJson, localWithCloudGemini);
    expect(importedOntoEnabled.ok).toBe(true);
    if (importedOntoEnabled.ok) {
      expect(importedOntoEnabled.config.policy.weeklyCutoffPct).toBe(93);
      expect(importedOntoEnabled.config.policy.cloudGemini).toEqual(
        localWithCloudGemini.policy.cloudGemini,
      );
    }

    const importedOntoUnset = parseConfigImport(foreignJson, config);
    expect(importedOntoUnset.ok).toBe(true);
    if (importedOntoUnset.ok) {
      expect(importedOntoUnset.config.policy.cloudGemini).toBeUndefined();
    }
  });
});

describe("validateRouteDraft", () => {
  test("keeps its own ID when editing but refuses another route's ID", () => {
    const draft = routeToDraft(config.routes[0]!);
    expect(validateRouteDraft(draft, config.routes).ok).toBe(true);

    const clash = validateRouteDraft({ ...draft, id: "Review" }, config.routes);
    expect(clash.ok).toBe(false);
    if (!clash.ok) expect(clash.field).toBe("id");
  });

  test("requires at least one enabled candidate with an engine and a model", () => {
    const draft = routeToDraft(config.routes[0]!);
    const allDisabled = {
      ...draft,
      candidates: draft.candidates.map((c) => ({ ...c, enabled: false })),
    };
    expect(validateRouteDraft(allDisabled, config.routes).ok).toBe(false);

    const missingModel = {
      ...draft,
      candidates: [{ ...draft.candidates[0]!, model: "  " }],
    };
    const result = validateRouteDraft(missingModel, config.routes);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.candidateIndex).toBe(0);
  });

  test("produces a trimmed route without empty optional fields", () => {
    const draft = newRouteDraft([
      {
        id: "codex",
        label: "Codex",
        available: true,
        disabled: false,
        models: [{ id: "gpt-5", label: "GPT-5" }],
        modes: [],
        thinkingOptions: [],
      },
    ]);
    const result = validateRouteDraft(
      { ...draft, id: "daily", name: "  Daily  ", candidates: [{ ...draft.candidates[0]!, modeId: " " }] },
      config.routes,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.route.name).toBe("Daily");
    expect(result.route.candidates[0]).toEqual({
      provider: "codex",
      model: "gpt-5",
      tier: "primary",
      enabled: true,
    });
  });
});

describe("deriveRouteId", () => {
  test("slugs Latin names and avoids taken IDs", () => {
    expect(deriveRouteId("Deep Review", [])).toBe("deep-review");
    expect(deriveRouteId("Feature", ["feature"])).toBe("feature-2");
  });

  test("falls back to a numbered ID for names without Latin characters", () => {
    expect(deriveRouteId("日常编码", [])).toBe("route-1");
    expect(deriveRouteId("日常编码", ["route-1"])).toBe("route-2");
  });
});

describe("bot rules", () => {
  test("splits list fields on Latin and Chinese separators", () => {
    expect(splitList("web, api，docs、 infra\nops ")).toEqual(["web", "api", "docs", "infra", "ops"]);
  });

  test("requires at least one match condition and keeps the original key on edit", () => {
    const empty = validateBotRuleDraft({ ...botRuleToDraft(null), label: "Web" }, []);
    expect(empty.ok).toBe(false);

    const existing = {
      key: "web",
      label: "Web",
      repoNames: ["site"],
      pathFragments: [],
      keywords: [],
      matchPrimaryBot: false,
    };
    const edited = validateBotRuleDraft(
      { ...botRuleToDraft(existing), keywords: "前端, UI" },
      [existing],
    );
    expect(edited.ok).toBe(true);
    if (edited.ok) {
      expect(edited.rule.key).toBe("web");
      expect(edited.rule.keywords).toEqual(["前端", "UI"]);
    }
  });
});

describe("failoverPolicy & unified recovery normalization", () => {
  test("round-trips inherit (omitted), wait_only, and custom failoverPolicy and tracks dirty state", () => {
    const baseRoute = config.routes[0]!;
    const inheritedDraft = routeToDraft(baseRoute);
    expect(inheritedDraft.failoverPolicy).toEqual({ mode: "inherit" });

    const inheritedResult = validateRouteDraft(inheritedDraft, config.routes);
    expect(inheritedResult.ok).toBe(true);
    if (!inheritedResult.ok) return;
    expect(inheritedResult.route.failoverPolicy).toBeUndefined();

    const waitOnlyDraft = {
      ...inheritedDraft,
      failoverPolicy: selectValueToFailoverPolicy("wait_only"),
    };
    expect(sameValue(comparableRouteDraft(waitOnlyDraft, false), comparableRouteDraft(inheritedDraft, false))).toBe(false);
    expect(failoverPolicyToSelectValue(waitOnlyDraft.failoverPolicy)).toBe("wait_only");
    const waitOnlyResult = validateRouteDraft(waitOnlyDraft, config.routes);
    expect(waitOnlyResult.ok).toBe(true);
    if (!waitOnlyResult.ok) return;
    expect(waitOnlyResult.route.failoverPolicy).toEqual({ mode: "wait_only" });
    expect(routeToDraft(waitOnlyResult.route).failoverPolicy).toEqual({ mode: "wait_only" });

    const customDraft = {
      ...inheritedDraft,
      failoverPolicy: selectValueToFailoverPolicy("custom:50"),
    };
    expect(failoverPolicyToSelectValue(customDraft.failoverPolicy)).toBe("custom:50");
    const customResult = validateRouteDraft(customDraft, config.routes);
    expect(customResult.ok).toBe(true);
    if (!customResult.ok) return;
    expect(customResult.route.failoverPolicy).toEqual({ mode: "custom", minWaitMinutes: 50 });
    expect(routeToDraft(customResult.route).failoverPolicy).toEqual({ mode: "custom", minWaitMinutes: 50 });

    const revertedDraft = {
      ...customDraft,
      failoverPolicy: selectValueToFailoverPolicy("inherit"),
    };
    expect(sameValue(comparableRouteDraft(revertedDraft, false), comparableRouteDraft(inheritedDraft, false))).toBe(true);

    const invalidCustom = validateRouteDraft(
      { ...inheritedDraft, failoverPolicy: { mode: "custom", minWaitMinutes: 2000 } },
      config.routes,
    );
    expect(invalidCustom.ok).toBe(false);
    if (!invalidCustom.ok) expect(invalidCustom.field).toBe("failoverPolicy");
  });

  test("normalizes exportConfigJson and parseConfigImport: omits inherit and clamps botHandoffThresholdMinutes >= 30", () => {
    for (const [unified, expectedBotMirror] of [
      [0, 30],
      [15, 30],
      [50, 50],
      [120, 120],
    ] as const) {
      const rawCfg = smartRouterSettingsSchema.parse({
        routes: [
          {
            id: "inherit-route",
            name: "Inherit",
            failoverPolicy: { mode: "inherit" },
            candidates: [{ provider: "codex", model: "gpt-5", tier: "primary" }],
          },
          {
            id: "design",
            name: "Design",
            failoverPolicy: { mode: "wait_only" },
            candidates: [{ provider: "claude", model: "opus", tier: "primary" }],
          },
        ],
        recovery: {
          enabled: true,
          routeFailoverEnabled: true,
          routeFailoverMinWaitMinutes: unified,
          botHandoffThresholdMinutes: unified,
        },
      });

      const exported = JSON.parse(exportConfigJson(rawCfg)) as {
        routes: Array<{ id: string; failoverPolicy?: unknown }>;
        recovery: { routeFailoverMinWaitMinutes: number; botHandoffThresholdMinutes: number };
      };
      expect(exported.routes[0]?.failoverPolicy).toBeUndefined();
      expect(exported.routes[1]?.failoverPolicy).toEqual({ mode: "wait_only" });
      expect(exported.recovery.routeFailoverMinWaitMinutes).toBe(unified);
      expect(exported.recovery.botHandoffThresholdMinutes).toBe(expectedBotMirror);

      const imported = parseConfigImport(JSON.stringify(rawCfg), DEFAULT_SMART_ROUTER_CONFIG);
      expect(imported.ok).toBe(true);
      if (!imported.ok) return;
      expect(imported.config.routes[0]?.failoverPolicy).toBeUndefined();
      expect(imported.config.routes[1]?.failoverPolicy).toEqual({ mode: "wait_only" });
      expect(imported.config.recovery.routeFailoverMinWaitMinutes).toBe(unified);
      expect(imported.config.recovery.botHandoffThresholdMinutes).toBe(expectedBotMirror);
    }
  });
});

describe("expiring_free UI contract helpers & import fault tolerance (B03)", () => {
  const NOW = Date.parse("2026-12-27T01:30:00Z");
  const acctA = "acct:aaaa1111bbbb2222";
  const acctB = "acct:cccc3333dddd4444";

  test("distinguishes every expiring_free authorization state accurately", () => {
    const base = { paused: false, billingMode: "auto" as const, allowCreditsBurn: true, note: "" };

    expect(describeExpiringFreeCreditsState(base, { nowMs: NOW, accountKey: acctA }).status).toBe("unmarked");

    const okState = describeExpiringFreeCreditsState(
      {
        ...base,
        creditsKind: "expiring_free",
        creditsExpiresAt: "2026-12-31T23:59:59+08:00",
        creditsAccountKey: acctA,
      },
      { nowMs: NOW, accountKey: acctA },
    );
    expect(okState.status).toBe("authorized");
    expect(okState.authorized).toBe(true);
    expect(okState.hint).toContain("2026-12-31 23:59:59+08:00");

    expect(
      describeExpiringFreeCreditsState(
        { ...base, creditsKind: "expiring_free", creditsAccountKey: acctA },
        { nowMs: NOW, accountKey: acctA },
      ).status,
    ).toBe("missing_expiry");

    expect(
      describeExpiringFreeCreditsState(
        {
          ...base,
          creditsKind: "expiring_free",
          creditsExpiresAt: "2026-12-26T00:00:00Z",
          creditsAccountKey: acctA,
        },
        { nowMs: NOW, accountKey: acctA },
      ).status,
    ).toBe("invalid_or_expired_expiry");

    expect(
      describeExpiringFreeCreditsState(
        {
          ...base,
          creditsKind: "expiring_free",
          creditsExpiresAt: "2026-12-31T23:59:59Z",
        },
        { nowMs: NOW, accountKey: acctA },
      ).status,
    ).toBe("missing_account_binding");

    expect(
      describeExpiringFreeCreditsState(
        {
          ...base,
          creditsKind: "expiring_free",
          creditsExpiresAt: "2026-12-31T23:59:59Z",
          creditsAccountKey: acctA,
        },
        { nowMs: NOW, accountKey: null },
      ).status,
    ).toBe("missing_live_account");

    expect(
      describeExpiringFreeCreditsState(
        {
          ...base,
          creditsKind: "expiring_free",
          creditsExpiresAt: "2026-12-31T23:59:59Z",
          creditsAccountKey: acctA,
        },
        { nowMs: NOW, accountKey: acctB },
      ).status,
    ).toBe("account_mismatch");

    const revokedState = describeExpiringFreeCreditsState(
      {
        ...base,
        creditsKind: "expiring_free",
        creditsExpiresAt: "2026-12-31T23:59:59Z",
        creditsAccountKey: acctA,
      },
      { nowMs: NOW, accountKey: acctA, revoked: true },
    );
    expect(revokedState.status).toBe("revoked");
    expect(revokedState.authorized).toBe(false);
  });

  test("prepareExpiringFreeCreditsGrant fails closed and revoke preserves allowCreditsBurn", () => {
    const base = { paused: false, billingMode: "auto" as const, allowCreditsBurn: true, note: "n" };

    expect(
      prepareExpiringFreeCreditsGrant({ ...base, allowCreditsBurn: false }, {
        expiresAtRaw: "2026-12-31T23:59:59Z",
        accountKey: acctA,
        nowMs: NOW,
      }).ok,
    ).toBe(false);
    expect(
      prepareExpiringFreeCreditsGrant(base, {
        expiresAtRaw: "",
        accountKey: acctA,
        nowMs: NOW,
      }).ok,
    ).toBe(false);
    expect(
      prepareExpiringFreeCreditsGrant(base, {
        expiresAtRaw: "2026-12-31T23:59:59",
        accountKey: acctA,
        nowMs: NOW,
      }).ok,
    ).toBe(false);
    expect(
      prepareExpiringFreeCreditsGrant(base, {
        expiresAtRaw: "2026-12-27T01:30:00Z",
        accountKey: acctA,
        nowMs: NOW,
      }).ok,
    ).toBe(false);
    expect(
      prepareExpiringFreeCreditsGrant(base, {
        expiresAtRaw: "2026-12-31T23:59:59Z",
        accountKey: null,
        nowMs: NOW,
      }).ok,
    ).toBe(false);

    const ok = prepareExpiringFreeCreditsGrant(base, {
      expiresAtRaw: " 2026-12-31T23:59:59+08:00 ",
      accountKey: acctA,
      nowMs: NOW,
    });
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;
    expect(ok.control.creditsKind).toBe("expiring_free");
    expect(ok.control.creditsExpiresAt).toBe("2026-12-31T23:59:59+08:00");
    expect(ok.control.creditsAccountKey).toBe(acctA);

    const revoked = revokeExpiringFreeCreditsGrant(ok.control);
    expect(revoked.allowCreditsBurn).toBe(true);
    expect(revoked.creditsKind).toBeUndefined();
    expect(revoked.creditsExpiresAt).toBeUndefined();
    expect(revoked.creditsAccountKey).toBeUndefined();
    expect(revoked.note).toBe("n");
  });

  test("parseConfigImport tolerates blank/malformed foreign credits fields while preserving local valid auth", () => {
    const localCfg = smartRouterSettingsSchema.parse({
      providerControls: {
        codex: {
          paused: false,
          billingMode: "auto",
          allowCreditsBurn: true,
          creditsKind: "expiring_free",
          creditsExpiresAt: "2026-12-31T23:59:59Z",
          creditsAccountKey: acctA,
          note: "",
        },
      },
    });
    const imported = parseConfigImport(
      JSON.stringify({
        providerControls: {
          codex: {
            paused: true,
            allowCreditsBurn: true,
            creditsKind: "expiring_free",
            creditsExpiresAt: 99999,
            creditsAccountKey: "   ",
          },
        },
      }),
      localCfg,
    );
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;
    expect(imported.config.providerControls.codex?.paused).toBe(true);
    expect(imported.config.providerControls.codex?.allowCreditsBurn).toBe(true);
    expect(imported.config.providerControls.codex?.creditsKind).toBe("expiring_free");
    expect(imported.config.providerControls.codex?.creditsExpiresAt).toBe("2026-12-31T23:59:59Z");
    expect(imported.config.providerControls.codex?.creditsAccountKey).toBe(acctA);
  });
});
