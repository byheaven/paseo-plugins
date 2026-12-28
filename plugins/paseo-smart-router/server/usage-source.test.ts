import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSmartRouterConfig } from "../shared/settings";
import type { NormalizedUsageReport } from "../shared/usage-types";
import { DEEPSEEK_USAGE_SOURCE_ID } from "./deepseek-usage-source";
import { attachProbedAccountId } from "./engine-profile-probes";
import { SmartRouterUsageCache } from "./usage-cache";
import { createSmartRouterUsageSource } from "./usage-source";

const NOW = Date.parse("2026-12-14T12:00:00Z");

describe("createSmartRouterUsageSource", () => {
  test("discovery and fetch defer background sampling until settings are usable", async () => {
    const cache = new SmartRouterUsageCache({ probeUsage: async () => [] });
    let ready = false;
    let scheduled = 0;
    cache.scheduleBackgroundRefresh = () => { scheduled++; };
    const source = createSmartRouterUsageSource({
      getConfig: () => parseSmartRouterConfig({}), isSettingsUsable: () => ready, usageCache: cache,
    });
    const scope = { kind: "session" as const, provider: "smart-router", env: {} };
    try {
      expect(await source.discover(scope)).toEqual([]);
      expect((await source.fetch({ kind: "host-summary" })).status).toBe("unavailable");
      expect(scheduled).toBe(0);
      ready = true;
      expect(await source.discover(scope)).toHaveLength(1);
      expect(scheduled).toBe(1);
    } finally {
      cache.dispose();
    }
  });

  test("hides host-summary from global and other-provider discovery while keeping it for smart-router session target discovery", async () => {
    const dir = await mkdtemp(join(tmpdir(), "smart-router-usage-src-"));
    try {
      const reports: NormalizedUsageReport[] = [
        {
          sourceId: "better-paseo-antigravity",
          status: "available",
          planLabel: "Ultra",
          windows: [
            {
              id: "gemini-weekly",
              label: "Gemini · Weekly",
              usedPct: 20,
              remainingPct: 80,
              resetsAt: new Date(NOW + 96 * 3_600_000).toISOString(),
              durationSeconds: 604800,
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
              usedPct: 10,
              remainingPct: 90,
              resetsAt: new Date(NOW + 120 * 3_600_000).toISOString(),
              durationSeconds: 604800,
            },
          ],
          balances: [],
        },
      ];

      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => NOW,
        probeUsage: async () => reports,
        readDisabledProviders: async () => new Set<string>(),
        readProviderMetaResult: async () => ({ readError: false, meta: [] }),
        probeExtendedProfiles: async () => [],
      });
      await cache.refreshUsage(null, { forceRefresh: true });

      const config = parseSmartRouterConfig({
        routes: [
          {
            id: "feature",
            name: "Feature",
            strategy: "expiring",
            candidates: [
              {
                provider: "better-paseo-antigravity",
                model: "gemini-4-neon",
                thinkingOptionId: "xhigh",
                tier: "primary",
              },
              {
                provider: "codex",
                model: "gpt-6.3-astra",
                thinkingOptionId: "max",
                tier: "secondary",
              },
            ],
          },
        ],
      });

      const source = createSmartRouterUsageSource({
        now: () => NOW,
        getConfig: () => config,
        usageCache: cache,
      });

      expect(await source.discover({ kind: "global" })).toEqual([]);
      expect(
        await source.discover({ kind: "session", provider: "codex", env: {} }),
      ).toEqual([]);

      const targetAccounts = await source.discover({
        kind: "session",
        provider: "smart-router",
        model: "feature",
        env: {},
      });
      expect(targetAccounts.length).toBe(1);
      expect(targetAccounts[0]?.key).toBe("host-summary");
      expect(targetAccounts[0]?.report?.status).toBe("available");
      if (targetAccounts[0]?.report?.status === "available") {
        expect(targetAccounts[0].report.windows.map((w) => w.id)).toEqual([
          "better-paseo-antigravity:gemini-weekly",
          "codex:weekly",
        ]);
        expect(
          targetAccounts[0].report.details?.some(
            (d) =>
              d.id === "route:feature" &&
              d.value.includes("better-paseo-antigravity/gemini-4-neon"),
          ),
        ).toBe(true);
        expect(
          targetAccounts[0].report.details?.some((d) => d.id === "codex-fast"),
        ).toBe(true);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("SmartRouterUsageCache filters out Smart Router's own DeepSeek usage source so display-only balances never enter routing or stateEpoch churn", async () => {
    const dir = await mkdtemp(join(tmpdir(), "smart-router-usage-filter-"));
    try {
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        now: () => NOW,
        probeUsage: async () => [
          {
            sourceId: DEEPSEEK_USAGE_SOURCE_ID,
            status: "available",
            planLabel: null,
            windows: [],
            balances: [{ id: "balance_usd", label: "Balance (USD)", remaining: 12.5, unit: "usd" }],
          },
          {
            sourceId: "codex",
            status: "available",
            planLabel: "prolite",
            windows: [
              {
                id: "weekly",
                label: "Weekly",
                usedPct: 10,
                remainingPct: 90,
                resetsAt: new Date(NOW + 120 * 3_600_000).toISOString(),
                durationSeconds: 604800,
              },
            ],
            balances: [],
          },
        ],
        readDisabledProviders: async () => new Set<string>(),
        readProviderMetaResult: async () => ({ readError: false, meta: [] }),
        probeExtendedProfiles: async () => [],
      });

      const refreshed = await cache.refreshUsage(null, { forceRefresh: true });
      expect(refreshed.map((r) => r.sourceId)).toEqual(["codex"]);
      expect(cache.peekReports().map((r) => r.sourceId)).toEqual(["codex"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("F10: Preferred Anthropic & Google enforce catalog model capability, rank independent model pools, and emit distinct Antigravity pool detail IDs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "smart-router-pref-3p-"));
    try {
      const agyReport: NormalizedUsageReport = {
        sourceId: "antigravity",
        status: "available",
        planLabel: null,
        observedAt: new Date(NOW).toISOString(),
        windows: [
          { id: "gemini-weekly", label: "Gemini · Weekly", usedPct: 15, remainingPct: 85, resetsAt: new Date(NOW + 96 * 3_600_000).toISOString(), durationSeconds: 604800 },
          { id: "gemini-5h", label: "Gemini · 5h", usedPct: 5, remainingPct: 95, resetsAt: new Date(NOW + 3 * 3_600_000).toISOString(), durationSeconds: 18000 },
          { id: "3p-weekly", label: "Claude and GPT · Weekly", usedPct: 0, remainingPct: 100, resetsAt: null, durationSeconds: 604800, fiveHourDisabled: true },
        ],
        balances: [],
      };
      const claudeReport: NormalizedUsageReport = {
        sourceId: "claude",
        status: "available",
        planLabel: "Max",
        observedAt: new Date(NOW).toISOString(),
        windows: [
          { id: "weekly", label: "Weekly", usedPct: 25, remainingPct: 75, resetsAt: new Date(NOW + 80 * 3_600_000).toISOString(), durationSeconds: 604800 },
          { id: "five_hour", label: "5h", usedPct: 10, remainingPct: 90, resetsAt: new Date(NOW + 3 * 3_600_000).toISOString(), durationSeconds: 18000 },
        ],
        balances: [],
      };

      const runDiscovery = async (opts: {
        agyModels: string[];
        disabledFamilies: Array<"claude">;
      }) => {
        const cache = new SmartRouterUsageCache({
          statePath: join(dir, `state-${opts.agyModels.join("-")}-${opts.disabledFamilies.length}.json`),
          now: () => NOW,
          probeUsage: async () => [claudeReport, agyReport],
          readDisabledProviders: async () => new Set<string>(),
          readProviderMetaResult: async () => ({
            readError: false,
            meta: [
              { id: "claude", label: "Claude", extendsProvider: null, baseFamily: "claude", enabled: true, isCustomProfile: false, billingMode: "subscription", hasApiKeyEnv: false, baseUrlHost: null, isolatedHomePath: null, authStatus: "authenticated", accountLabel: null },
              { id: "antigravity", label: "Antigravity", extendsProvider: null, baseFamily: "better-paseo-antigravity", enabled: true, isCustomProfile: false, billingMode: "subscription", hasApiKeyEnv: false, baseUrlHost: null, isolatedHomePath: null, authStatus: "authenticated", accountLabel: null },
            ],
          }),
          probeExtendedProfiles: async () => [],
        });
        const mockPaseo = {
          providers: {
            snapshot: async () => ({
              providers: [
                { provider: "claude", available: true, models: [{ id: "claude-opus-5-6" }] },
                { provider: "antigravity", available: true, models: opts.agyModels.map((id) => ({ id })) },
              ],
            }),
          },
        } as never;
        await cache.getHostProviders(mockPaseo);
        await cache.refreshUsage(mockPaseo, { forceRefresh: true });
        const config = parseSmartRouterConfig({
          cluster: { disabledFamilies: opts.disabledFamilies },
          routes: [
            {
              id: "design",
              name: "Design",
              strategy: "priority",
              candidates: [
                { provider: "claude", model: "claude-opus-5-6", tier: "primary" },
                { provider: "antigravity", model: "claude-opus-5-5", tier: "secondary" },
                { provider: "antigravity", model: "gemini-4-neon", tier: "secondary" },
              ],
            },
          ],
        });
        const src = createSmartRouterUsageSource({ usageCache: cache, getConfig: () => config, now: () => NOW });
        const entries = await src.discover({ kind: "session", provider: "smart-router", env: {} });
        const details = entries[0]?.report?.status === "available" ? entries[0].report.details ?? [] : [];
        cache.dispose();
        return details;
      };

      // M4: Both native Claude and AGY 3p healthy -> Preferred Anthropic picks native Claude; distinct 3p pool detail ID.
      const m4Details = await runDiscovery({
        agyModels: ["gemini-4-neon", "claude-opus-5-5"],
        disabledFamilies: [],
      });
      expect(m4Details.find((d) => d.id === "preferred-native:anthropic")?.value).toMatch(/^claude /);
      expect(m4Details.find((d) => d.id === "preferred-native:google")?.value).toContain("antigravity");
      expect(m4Details.some((d) => d.id === "pool:antigravity:3p")).toBe(true);
      expect(m4Details.filter((d) => d.id === "pool:antigravity")).toHaveLength(0);

      const discover = () => runDiscovery({ agyModels: ["gemini-4-neon", "claude-opus-5-5"], disabledFamilies: [] });
      const reset = (hours: number) => new Date(NOW + hours * 3_600_000).toISOString();
      agyReport.windows.splice(2, 1,
        { id: "3p-weekly", label: "Partner", usedPct: 60, remainingPct: 40, resetsAt: reset(6) },
        { id: "3p-5h", label: "Session", usedPct: 20, remainingPct: 80, resetsAt: reset(2) },
      );
      const expiring = await discover();
      expect(expiring.find(d => d.id === "preferred-native:anthropic")?.value).toMatch(/^antigravity .*EDF.*claude-opus-5-5/);
      expect(expiring.find(d => d.id === "route:design")?.value).toMatch(/^antigravity\/claude-opus-5-5.*expiring/);
      agyReport.windows[2] = { ...agyReport.windows[2], usedPct: 25, remainingPct: 75, resetsAt: reset(80) };
      const tied = await discover();
      expect(tied.find(d => d.id === "preferred-native:anthropic")?.value).toMatch(/^antigravity .*review/i);
      expect(tied.find(d => d.id === "route:design")?.value).toMatch(/^claude\/claude-opus-5-6/);

      // M6 (claude family disabled): Preferred Anthropic falls back to verified Antigravity 3p.
      const m6Details = await runDiscovery({
        agyModels: ["gemini-4-neon", "claude-opus-5-5"],
        disabledFamilies: ["claude"],
      });
      expect(m6Details.find((d) => d.id === "preferred-native:anthropic")?.value).toContain("antigravity");
      expect(m6Details.find((d) => d.id === "preferred-native:google")?.value).toContain("antigravity");

      // Gemini-only catalog on M6 MUST NOT falsely advertise Antigravity as Preferred Anthropic.
      const geminiOnlyDetails = await runDiscovery({
        agyModels: ["gemini-4-neon"],
        disabledFamilies: ["claude"],
      });
      expect(geminiOnlyDetails.find((d) => d.id === "preferred-native:anthropic")).toBeUndefined();
      expect(geminiOnlyDetails.find((d) => d.id === "preferred-native:google")?.value).toContain("antigravity");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("Preferred OpenAI agrees with Route after a confirmed post-declaration rebound supersedes earlyResetAt", async () => {
    const dir = await mkdtemp(join(tmpdir(), "smart-router-usage-rebound-"));
    try {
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
      const makeCodex = (sourceId: string, email: string): NormalizedUsageReport => ({
        sourceId,
        status: "available",
        observedAt: new Date(NOW - 5_000).toISOString(),
        planLabel: "prolite",
        accountLabel: email,
        windows: [
          {
            id: "weekly",
            label: "Weekly",
            usedPct: 40,
            remainingPct: 60,
            resetsAt: new Date(NOW + 156 * hour).toISOString(),
            durationSeconds: 7 * 86_400,
          },
        ],
        balances: [],
      });

      const meta = [
        { id: "codex", label: "Codex", baseFamily: "codex", extendsProvider: null, isCustomProfile: false, enabled: true, billingMode: "subscription", hasApiKeyEnv: false, baseUrlHost: null, isolatedHomePath: null, authStatus: "authenticated", accountLabel: "a@example.com" },
        { id: "codex-b", label: "Codex B", baseFamily: "codex", extendsProvider: "codex", isCustomProfile: true, enabled: true, billingMode: "subscription", hasApiKeyEnv: false, baseUrlHost: null, isolatedHomePath: homeB, authStatus: "authenticated", accountLabel: "b@example.com" },
      ] as const;

      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => NOW,
        probeUsage: async () => [{ ...makeCodex("codex", "a@example.com"), _accountId: "acct-a" } as NormalizedUsageReport],
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta: [...meta] }),
        probeExtendedProfiles: async () => [attachProbedAccountId(makeCodex("codex-b", "b@example.com"), "acct-b")],
      });
      const fakePaseo = {
        providers: {
          snapshot: async () => ({
            entries: [
              { provider: "codex", label: "Codex", available: true, models: [{ id: "gpt-6.3-astra" }] },
              { provider: "codex-b", label: "Codex B", available: true, models: [{ id: "gpt-6.3-astra" }] },
            ],
          }),
        },
      };
      try {
        await cache.getHostProviders(fakePaseo as never);
        await cache.refreshUsage(fakePaseo as never, { forceRefresh: true });
        const acctA = cache.getStableAccountKey("codex")!;
        cache.recordConfirmedRebound("codex", acctA, "weekly", declaredAtMs + 30 * 60_000);

        const config = parseSmartRouterConfig({
          policy: {
            codexFast: {
              earlyResetAt: new Date(NOW + 10 * hour).toISOString(),
              earlyResetDeclaredAt: new Date(declaredAtMs).toISOString(),
            },
          },
          routes: [
            {
              id: "bug",
              name: "Bug",
              strategy: "priority",
              candidates: [
                { provider: "codex", model: "gpt-6.3-astra", tier: "primary" },
                { provider: "codex-b", model: "gpt-6.3-astra", tier: "primary" },
              ],
            },
          ],
        });
        const src = createSmartRouterUsageSource({ usageCache: cache, getConfig: () => config, now: () => NOW });
        const entries = await src.discover({ kind: "session", provider: "smart-router", env: {} });
        const details = entries[0]?.report?.status === "available" ? entries[0].report.details ?? [] : [];
        expect(details.find((d) => d.id === "route:bug")?.value).toMatch(/^codex-b\/gpt-6\.3-astra/);
        expect(details.find((d) => d.id === "preferred-native:openai")?.value).toMatch(/^codex-b /);
      } finally {
        cache.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
