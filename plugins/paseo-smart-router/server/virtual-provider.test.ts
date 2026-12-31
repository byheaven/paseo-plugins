import { describe, expect, test } from "bun:test";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { parseSmartRouterConfig } from "../shared/settings";
import type { NormalizedUsageReport } from "../shared/usage-types";
import { SmartRouterUsageCache, type HostProvidersState } from "./usage-cache";
import {
  buildSmartRouterCatalog,
  computeSmartRouterCatalogSignature,
  createSmartRouterProvider,
} from "./virtual-provider";

const NOW = Date.parse("2026-12-14T12:00:00Z");

const HOST_PROVIDERS: HostProvidersState = {
  availableProviders: new Set(["better-paseo-antigravity", "claude", "codex"]),
  disabledProviders: new Set(),
  catalog: [
    {
      id: "better-paseo-antigravity",
      label: "Better Paseo Antigravity",
      available: true,
      disabled: false,
      models: [
        {
          id: "gemini-4-neon",
          label: "Gemini 4 Neon",
          thinkingOptions: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
            { id: "xhigh", label: "Extra High" },
          ],
          defaultThinkingOptionId: "high",
        },
        {
          id: "gemini-4-hydrogen",
          label: "Gemini 4 Hydrogen",
          thinkingOptions: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
            { id: "xhigh", label: "Extra High" },
          ],
          defaultThinkingOptionId: "high",
        },
      ],
      modes: [
        { id: "default", label: "Default", permissionTier: "safe", isUnattended: false },
        { id: "plan", label: "Plan", permissionTier: "safe", isUnattended: false },
        { id: "accept-edits", label: "Accept edits", permissionTier: "moderate", isUnattended: false },
        { id: "full-access", label: "Full access", permissionTier: "dangerous", isUnattended: true },
      ],
      thinkingOptions: [
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium" },
        { id: "high", label: "High" },
        { id: "xhigh", label: "Extra High" },
      ],
    },
    {
      id: "claude",
      label: "Claude",
      available: true,
      disabled: false,
      models: [
        {
          id: "claude-opus-5-5",
          label: "Opus 5.5",
          thinkingOptions: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
            { id: "xhigh", label: "Extra High" },
            { id: "max", label: "Max" },
          ],
          defaultThinkingOptionId: "medium",
        },
      ],
      modes: [
        { id: "plan", label: "Plan Mode" },
        { id: "default", label: "Always Ask" },
        { id: "acceptEdits", label: "Accept File Edits" },
        { id: "bypassPermissions", label: "Bypass" },
      ],
      thinkingOptions: [
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium" },
        { id: "high", label: "High" },
        { id: "xhigh", label: "Extra High" },
        { id: "max", label: "Max" },
      ],
    },
    {
      id: "codex",
      label: "Codex",
      available: true,
      disabled: false,
      models: [
        {
          id: "gpt-6.3-astra",
          label: "GPT-6.3-Astra",
          thinkingOptions: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
            { id: "xhigh", label: "Extra High" },
            { id: "max", label: "Max" },
            { id: "ultra", label: "Ultra" },
            { id: "persistent", label: "Persistent" },
          ],
          defaultThinkingOptionId: "max",
        },
      ],
      modes: [
        { id: "auto", label: "Default Permissions" },
        { id: "auto-review", label: "Auto-review" },
        { id: "full-access", label: "Full Access" },
      ],
      thinkingOptions: [
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium" },
        { id: "high", label: "High" },
        { id: "xhigh", label: "Extra High" },
        { id: "max", label: "Max" },
      ],
    },
  ],
};

const CONFIG = parseSmartRouterConfig({
  routes: [
    {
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
      ],
    },
    {
      id: "mechanical",
      name: "Mechanical",
      strategy: "priority",
      candidates: [
        {
          provider: "better-paseo-antigravity",
          model: "gemini-4-hydrogen",
          modeId: "full-access",
          thinkingOptionId: "high",
          tier: "primary",
        },
      ],
    },
  ],
});

function makeReports(agyRemainingPct: number, claudeHoursToReset: number): NormalizedUsageReport[] {
  return [
    {
      sourceId: "better-paseo-antigravity",
      status: "available",
      planLabel: "Ultra",
      windows: [
        {
          id: "gemini-weekly",
          label: "Gemini Weekly",
          usedPct: 100 - agyRemainingPct,
          remainingPct: agyRemainingPct,
          resetsAt: new Date(NOW + 100 * 3_600_000).toISOString(),
          durationSeconds: 604800,
        },
        {
          id: "gemini-5h",
          label: "Gemini 5h",
          usedPct: 5,
          remainingPct: 95,
          resetsAt: new Date(NOW + 4 * 3_600_000).toISOString(),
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
          usedPct: 40,
          remainingPct: 60,
          resetsAt: new Date(NOW + claudeHoursToReset * 3_600_000).toISOString(),
          durationSeconds: 604800,
        },
        {
          id: "five_hour",
          label: "5h",
          usedPct: 5,
          remainingPct: 95,
          resetsAt: new Date(NOW + 4 * 3_600_000).toISOString(),
          durationSeconds: 18000,
        },
      ],
      balances: [],
    },
  ];
}

describe("buildSmartRouterCatalog & computeSmartRouterCatalogSignature", () => {
  test("surfaces live winning model, Full access default mode, and per-route thinkingOptions", () => {
    const reports = makeReports(90, 120);
    const catalog = buildSmartRouterCatalog({
      config: CONFIG,
      reports,
      hostProviders: HOST_PROVIDERS,
      nowMs: NOW,
    });

    expect(catalog.defaultMode).toBe("full-access");
    expect(catalog.modes.map((m) => m.id)).toEqual(["plan", "default", "accept-edits", "full-access"]);
    const fullAccess = catalog.modes.find((m) => m.id === "full-access");
    expect(fullAccess?.permissionTier).toBe("dangerous");
    expect(fullAccess?.isUnattended).toBe(true);

    const feature = catalog.models.find((m) => m.id === "feature");
    expect(feature?.label).toBe("Feature · Gemini 4 Neon");
    expect(feature?.defaultThinkingOptionId).toBe("auto");
    expect(feature?.thinkingOptions?.[0]).toMatchObject({
      id: "auto",
      label: "自动 (xhigh)",
      isDefault: true,
    });
    expect(feature?.thinkingOptions?.map((t) => t.id)).toEqual([
      "auto",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);

    const mechanical = catalog.models.find((m) => m.id === "mechanical");
    expect(mechanical?.label).toBe("Mechanical · Gemini 4 Hydrogen");
    expect(mechanical?.thinkingOptions?.[0]?.label).toBe("自动 (high)");
    expect(mechanical?.thinkingOptions?.map((t) => t.id)).toEqual([
      "auto",
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
  });

  test("signature stays stable when quota changes without changing winner, and updates when winner flips", () => {
    const sigBefore = computeSmartRouterCatalogSignature({
      config: CONFIG,
      reports: makeReports(90, 120),
      hostProviders: HOST_PROVIDERS,
      nowMs: NOW,
    });
    const sigSameWinner = computeSmartRouterCatalogSignature({
      config: CONFIG,
      reports: makeReports(85, 120),
      hostProviders: HOST_PROVIDERS,
      nowMs: NOW,
    });
    expect(sigSameWinner).toBe(sigBefore);

    const flippedReports = makeReports(85, 12);
    const sigFlipped = computeSmartRouterCatalogSignature({
      config: CONFIG,
      reports: flippedReports,
      hostProviders: HOST_PROVIDERS,
      nowMs: NOW,
    });
    expect(sigFlipped).not.toBe(sigBefore);

    const flippedCatalog = buildSmartRouterCatalog({
      config: CONFIG,
      reports: flippedReports,
      hostProviders: HOST_PROVIDERS,
      nowMs: NOW,
    });
    expect(flippedCatalog.models.find((m) => m.id === "feature")?.label).toBe(
      "Feature · Opus 5.5",
    );
  });

  test("session.open draft controls probe emits selected route thinkingOptions and Full access mode", async () => {
    const cache = new SmartRouterUsageCache({
      now: () => NOW,
      probeUsage: async () => makeReports(90, 120),
      readDisabledProviders: async () => new Set(),
    });
    await cache.refreshUsage(null, { forceRefresh: true });
    await cache.getHostProviders({
      providers: {
        snapshot: async () => ({ providers: HOST_PROVIDERS.catalog }),
      },
    } as never);

    const provider = createSmartRouterProvider({
      getConfig: () => CONFIG,
      usageCache: cache,
      now: () => NOW,
    });
    const conn = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.configure"],
    });
    const events: ProviderEvent[] = [];
    conn.onEvent((event) => events.push(event));

    await conn.send({
      type: "session.open",
      requestId: "req-1",
      sessionId: "draft-probe-1",
      history: "skip",
      config: {
        cwd: "/tmp/proj",
        env: {},
        mcpServers: {},
        settings: {},
        persist: false,
        model: "mechanical",
      },
    });

    const configEvent = events.find((e) => e.type === "session.config");
    expect(configEvent?.type).toBe("session.config");
    if (configEvent?.type === "session.config") {
      expect(configEvent.config.model).toBe("mechanical");
      expect(configEvent.config.mode).toBe("full-access");
      expect(configEvent.config.thinkingOption).toBe("auto");
      expect(configEvent.config.thinkingOptions[0]?.label).toBe("自动 (high)");
      expect(configEvent.config.thinkingOptions.map((t) => t.id)).toEqual([
        "auto",
        "low",
        "medium",
        "high",
        "xhigh",
      ]);
    }
  });

  test("catalog winner and Fast badge reflect confirmed post-declaration rebound", async () => {
    const { mkdir, mkdtemp, rm, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = await mkdtemp(join(tmpdir(), "vp-rebound-"));
    const hour = 3_600_000;
    const declaredAtMs = NOW - 2 * hour;
    const homeA = join(dir, ".codex");
    const homeB = join(dir, "codex-b");
    await Promise.all([
      mkdir(homeA, { recursive: true, mode: 0o700 }),
      mkdir(homeB, { recursive: true, mode: 0o700 }),
    ]);
    await Promise.all([
      writeFile(join(homeA, "auth.json"), JSON.stringify({ tokens: { account_id: "acct-a" } })),
      writeFile(join(homeB, "auth.json"), JSON.stringify({ tokens: { account_id: "acct-b" } })),
    ]);
    const codexReport = (sourceId: string, usedPct = 50): NormalizedUsageReport => ({
      sourceId,
      status: "available",
      observedAt: new Date(NOW - 5_000).toISOString(),
      planLabel: "prolite",
      windows: [
        {
          id: "weekly",
          label: "Weekly",
          usedPct,
          remainingPct: 100 - usedPct,
          resetsAt: new Date(NOW + 156 * hour).toISOString(),
          durationSeconds: 7 * 86_400,
        },
      ],
      balances: [],
    });

    const cache = new SmartRouterUsageCache({
      statePath: join(dir, "state.json"),
      homeOverride: dir,
      now: () => NOW,
      probeUsage: async () => [
        { ...codexReport("codex", 92), _accountId: "acct-a" } as NormalizedUsageReport,
        { ...codexReport("codex", 50), _accountId: "acct-b", _providerInstanceIds: ["codex-b"] } as NormalizedUsageReport,
      ],
      readDisabledProviders: async () => new Set(),
      readProviderMetaResult: async () => ({
        readError: false,
        meta: [
          { id: "codex", label: "Codex", baseFamily: "codex", extendsProvider: null, isCustomProfile: false, enabled: true, billingMode: "subscription", hasApiKeyEnv: false, baseUrlHost: null, isolatedHomePath: null, authStatus: "authenticated", accountLabel: null },
          { id: "codex-b", label: "Codex B", baseFamily: "codex", extendsProvider: "codex", isCustomProfile: true, enabled: true, billingMode: "subscription", hasApiKeyEnv: false, baseUrlHost: null, isolatedHomePath: homeB, authStatus: "authenticated", accountLabel: null },
        ],
      }),
    });
    try {
      const fakePaseo = {
        providers: {
          snapshot: async () => ({
            providers: [
              { provider: "codex", label: "Codex", available: true, models: [{ id: "gpt-6.3-astra", label: "GPT-6.3-Astra" }] },
              { provider: "codex-b", label: "Codex B", available: true, models: [{ id: "gpt-6.3-astra", label: "GPT-6.3-Astra" }] },
            ],
          }),
        },
      };
      await cache.getHostProviders(fakePaseo as never);
      await cache.refreshUsage(fakePaseo as never, { forceRefresh: true });
      const acctA = cache.getStableAccountKey("codex")!;
      cache.recordConfirmedRebound("codex", acctA, "weekly", declaredAtMs + 30 * 60_000);

      const cfg = parseSmartRouterConfig({
        policy: {
          codexFast: {
            earlyResetAt: new Date(NOW + 10 * hour).toISOString(),
            earlyResetDeclaredAt: new Date(declaredAtMs).toISOString(),
          },
        },
        routes: [
          {
            id: "dual",
            name: "Dual",
            strategy: "priority",
            candidates: [
              { provider: "codex", model: "gpt-6.3-astra", tier: "primary" },
              { provider: "codex-b", model: "gpt-6.3-astra", tier: "primary" },
            ],
          },
          {
            id: "single",
            name: "Single",
            strategy: "priority",
            candidates: [{ provider: "codex", model: "gpt-6.3-astra", tier: "primary" }],
          },
        ],
      });

      const provider = createSmartRouterProvider({
        getConfig: () => cfg,
        usageCache: cache,
        now: () => NOW,
      });
      const conn = await provider.connect({
        versions: [1],
        capabilities: ["prompt.message", "session.configure"],
      });
      const events: ProviderEvent[] = [];
      conn.onEvent((event) => events.push(event));
      await conn.send({ type: "catalog", requestId: "cat-1" });
      const catEvent = events.find((e) => e.type === "catalog");
      expect(catEvent?.type).toBe("catalog");
      if (catEvent?.type === "catalog") {
        const dual = catEvent.catalog.models.find((m) => m.id === "dual");
        const single = catEvent.catalog.models.find((m) => m.id === "single");
        expect(dual?.description).toContain("Codex B");
        expect(dual?.description).toContain("Fast");
        expect(single?.description).toContain("标准");
        expect(single?.description).not.toContain("Fast");
      }
    } finally {
      cache.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("F20: unavailable routes and empty-route placeholder emit isSelectable: false", () => {
    const unavailableCfg = parseSmartRouterConfig({
      routes: [
        {
          id: "healthy",
          name: "Healthy",
          strategy: "priority",
          candidates: [{ provider: "codex", model: "gpt-6.3-astra", tier: "primary" }],
        },
        {
          id: "broken",
          name: "Broken",
          strategy: "priority",
          candidates: [],
        },
      ],
    });
    const catalog = buildSmartRouterCatalog({
      config: unavailableCfg,
      reports: makeReports(50, 50),
      hostProviders: HOST_PROVIDERS,
      nowMs: NOW,
    });
    const healthy = catalog.models.find((m) => m.id === "healthy");
    const broken = catalog.models.find((m) => m.id === "broken");
    expect(healthy?.isSelectable).not.toBe(false);
    expect(broken?.isSelectable).toBe(false);

    const emptyCatalog = buildSmartRouterCatalog({
      config: parseSmartRouterConfig({ routes: [] }),
      reports: [],
      hostProviders: HOST_PROVIDERS,
      nowMs: NOW,
    });
    expect(emptyCatalog.models[0]?.id).toBe("default");
    expect(emptyCatalog.models[0]?.isSelectable).toBe(false);
  });
});
