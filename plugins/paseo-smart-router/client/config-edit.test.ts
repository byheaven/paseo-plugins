import { describe, expect, test } from "bun:test";
import { DEFAULT_SMART_ROUTER_CONFIG, smartRouterSettingsSchema } from "../shared/settings";
import {
  deriveRouteId,
  exportConfigJson,
  newRouteDraft,
  parseConfigImport,
  routeToDraft,
  splitList,
  validateBotRuleDraft,
  botRuleToDraft,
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
