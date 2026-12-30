import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderRuntimeMeta } from "../shared/provider-family";
import { parseSmartRouterConfig } from "../shared/settings";
import { DecisionLogStore } from "./decision-log";
import { SMART_ROUTER_DRAFT_OVERRIDE_METADATA_KEY, SMART_ROUTER_ROUTE_METADATA_KEY } from "../shared/route-metadata";
import { routerPreviewOutputSchema } from "../shared/rpc";
import { buildRouterPreview, handleAgentCreateBefore } from "./route-hook";
import { SmartRouterUsageCache, parseCliUsageJsonForTest } from "./usage-cache";
import { createSmartRouterUsageSource } from "./usage-source";

const BASE_NOW = Date.parse("2026-12-18T12:00:00.000Z");
const HOUR_MS = 3_600_000;

function isoAfterHours(nowMs: number, hours: number): string {
  return new Date(nowMs + hours * HOUR_MS).toISOString();
}

function makeFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

async function writeCodexAuth(dirPath: string, accountId: string, label: string): Promise<void> {
  await mkdir(dirPath, { recursive: true, mode: 0o700 });
  await chmod(dirPath, 0o700);
  await writeFile(
    join(dirPath, "auth.json"),
    JSON.stringify({
      tokens: {
        account_id: accountId,
        id_token: makeFakeJwt({ sub: accountId, name: label }),
      },
    }),
    "utf8",
  );
}

function makeCodexMeta(
  overrides: Partial<ProviderRuntimeMeta> & { id: string },
): ProviderRuntimeMeta {
  return {
    label: overrides.label ?? overrides.id,
    extendsProvider: overrides.id === "codex" ? null : "codex",
    baseFamily: "codex",
    enabled: true,
    isCustomProfile: overrides.id !== "codex",
    billingMode: "subscription",
    hasApiKeyEnv: false,
    baseUrlHost: null,
    isolatedHomePath: overrides.isolatedHomePath ?? null,
    authStatus: "authenticated",
    accountLabel: null,
    ...overrides,
  };
}

interface DualClockHarnessOptions {
  singleSlot?: boolean;
  sessionUsedPct?: number;
  weeklyUsedPct?: number;
  upstreamAgeMs: number;
  pluginCacheAgeMs: number;
  allowCreditsBurn?: boolean;
  creditsRemaining?: number;
  keepStaleOnForceRefresh?: boolean;
  omitUpstreamTimestamps?: boolean;
}

async function createDualClockHarness(options: DualClockHarnessOptions) {
  const dir = await mkdtemp(join(tmpdir(), "sr-dual-clock-parity-"));
  const slotADir = join(dir, ".ai-accounts/codex/slot-a");
  await writeCodexAuth(join(dir, ".codex"), "acct-default", "slot-default");
  await writeCodexAuth(slotADir, "acct-a", "slot-a");

  const meta: ProviderRuntimeMeta[] = [
    makeCodexMeta({ id: "codex", label: "Codex", accountLabel: "slot-default" }),
    makeCodexMeta({
      id: "codex-a",
      label: "Codex · A",
      isolatedHomePath: slotADir,
      accountLabel: "slot-a",
    }),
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
      accountLabel: "slot-agy",
    },
  ];

  const fakePaseo = {
    providers: {
      snapshot: async () => ({
        providers: [
          { provider: "codex", label: "Codex", available: true, enabled: true, models: [{ id: "gpt-6.3-astra" }] },
          { provider: "codex-a", label: "Codex · A", available: true, enabled: true, models: [{ id: "gpt-6.3-astra" }] },
          {
            provider: "better-paseo-antigravity",
            label: "Antigravity",
            available: true,
            enabled: true,
            models: [{ id: "gemini-4-neon" }],
          },
        ],
      }),
    },
  };

  let now = BASE_NOW;
  const credits = options.creditsRemaining ?? 12_345;
  const forceFlags: boolean[] = [];
  let recordProbes = false;

  const buildCliReports = (sampledAtMs: number) => {
    const timestamps = options.omitUpstreamTimestamps
      ? {}
      : {
          fetchedAt: new Date(sampledAtMs).toISOString(),
          successfulAt: new Date(sampledAtMs).toISOString(),
        };
    return (
      parseCliUsageJsonForTest(
        JSON.stringify([
          {
            id: "codex:acct-default.acct-default",
            providerInstances: [{ id: "codex" }],
            sourceId: "codex",
            ...timestamps,
            account: { label: "slot-default" },
            report: {
              status: "available",
              planLabel: "prolite",
              windows: [
                {
                  id: "weekly",
                  label: "Weekly",
                  usedPct: 100,
                  remainingPct: 0,
                  resetsAt: isoAfterHours(now, 80),
                  durationSeconds: 604800,
                },
              ],
              balances: [{ id: "credits", label: "Credits", remaining: options.singleSlot ? credits : 0, unit: "credits" }],
            },
          },
          {
            id: "codex:acct-a.acct-a",
            providerInstances: [{ id: "codex-a" }],
            sourceId: "codex",
            ...timestamps,
            account: { label: "slot-a" },
            report: {
              status: "available",
              planLabel: "plus",
              windows: [
                {
                  id: "five_hour",
                  label: "5-hour",
                  usedPct: options.sessionUsedPct ?? 100,
                  remainingPct: 100 - (options.sessionUsedPct ?? 100),
                  resetsAt: isoAfterHours(now, 2),
                  durationSeconds: 18000,
                },
                {
                  id: "weekly",
                  label: "Weekly",
                  usedPct: options.weeklyUsedPct ?? 16,
                  remainingPct: 100 - (options.weeklyUsedPct ?? 16),
                  resetsAt: isoAfterHours(now, 150),
                  durationSeconds: 604800,
                },
              ],
              balances: [{ id: "credits", label: "Credits", remaining: credits, unit: "credits" }],
            },
          },
          {
            id: "better-paseo-antigravity:default",
            sourceId: "better-paseo-antigravity",
            ...timestamps,
            account: { label: "slot-agy" },
            report: {
              status: "available",
              planLabel: "ultra",
              windows: [
                {
                  id: "gemini-weekly",
                  label: "Gemini Weekly",
                  usedPct: 20,
                  remainingPct: 80,
                  resetsAt: isoAfterHours(now, 72),
                  durationSeconds: 604800,
                },
                {
                  id: "gemini-5h",
                  label: "Gemini 5h",
                  usedPct: 10,
                  remainingPct: 90,
                  resetsAt: isoAfterHours(now, 4),
                  durationSeconds: 18000,
                },
              ],
              balances: [],
            },
          },
        ]),
      ) ?? []
    );
  };

  const cache = new SmartRouterUsageCache({
    statePath: join(dir, "state.json"),
    homeOverride: dir,
    now: () => now,
    probeUsage: async (_paseo, opts) => {
      const forced = opts?.forceRefresh === true;
      if (recordProbes) {
        forceFlags.push(forced);
      }
      const sampledAtMs =
        recordProbes && forced && !options.keepStaleOnForceRefresh
          ? now
          : BASE_NOW - options.upstreamAgeMs;
      return buildCliReports(sampledAtMs);
    },
    readDisabledProviders: async () => new Set(),
    readProviderMetaResult: async () => ({ readError: false, meta: options.singleSlot ? meta.slice(0, 1) : meta }),
  });

  await cache.getHostProviders(fakePaseo as never, { forceRefresh: true });
  await cache.refreshUsage(fakePaseo as never, { forceRefresh: true });

  now = BASE_NOW + options.pluginCacheAgeMs;
  recordProbes = true;

  const config = parseSmartRouterConfig({
    routes: [
      {
        id: "bug",
        name: "Bug",
        strategy: "priority",
        candidates: [
          { provider: "codex-a", model: "gpt-6.3-astra", thinkingOptionId: "max", tier: "primary" },
          { provider: "codex", model: "gpt-6.3-astra", thinkingOptionId: "max", tier: "primary" },
          {
            provider: "better-paseo-antigravity",
            model: "gemini-4-neon",
            thinkingOptionId: "xhigh",
            tier: "secondary",
          },
        ],
      },
    ],
    providerControls: {
      [options.singleSlot ? "codex" : "codex-a"]: {
        paused: false,
        billingMode: "auto",
        allowCreditsBurn: options.allowCreditsBurn ?? true,
        note: "",
      },
    },
  });

  const decisionLog = new DecisionLogStore(join(dir, "decisions.json"));
  const source = createSmartRouterUsageSource({
    getConfig: () => config,
    usageCache: cache,
    now: () => now,
  });

  return {
    cache,
    config,
    decisionLog,
    fakePaseo,
    forceFlags,
    source,
    getNow: () => now,
    cleanup: async () => {
      cache.dispose();
      await decisionLog.list(1);
      await rm(dir, { recursive: true, force: true });
    },
  };
}

describe("Dual-clock parity: smart-router:host-summary vs agent.create.before", () => {
  const matrix: ReadonlyArray<{ upstreamAgeMs: number; pluginCacheAgeMs: number }> = [
    { upstreamAgeMs: 34_000, pluginCacheAgeMs: 0 },
    { upstreamAgeMs: 60_000, pluginCacheAgeMs: 0 },
    { upstreamAgeMs: 60_001, pluginCacheAgeMs: 0 },
    { upstreamAgeMs: 34_000, pluginCacheAgeMs: 88_000 },
    { upstreamAgeMs: 301_000, pluginCacheAgeMs: 0 },
    { upstreamAgeMs: 301_000, pluginCacheAgeMs: 88_000 },
    { upstreamAgeMs: 420_000, pluginCacheAgeMs: 0 },
    { upstreamAgeMs: 420_000, pluginCacheAgeMs: 88_000 },
  ];

  for (const { upstreamAgeMs, pluginCacheAgeMs } of matrix) {
    const totalUpstreamAgeMs = upstreamAgeMs + pluginCacheAgeMs;
    const expectRefresh = totalUpstreamAgeMs > 60_000;

    test(`A1–A4 parity (U=${upstreamAgeMs / 1000}s, P=${pluginCacheAgeMs / 1000}s, total=${totalUpstreamAgeMs / 1000}s)`, async () => {
      const harness = await createDualClockHarness({ upstreamAgeMs, pluginCacheAgeMs });
      try {
        const discovered = await harness.source.discover({
          kind: "session",
          provider: "smart-router",
          model: "bug",
          env: {},
        });
        const report = discovered[0]?.report;
        expect(report?.status).toBe("available");
        if (!report || report.status !== "available") return;

        const details = report.details ?? [];
        const poolA = details.find((d) => d.id === "pool:codex-a");
        const prefOpenAI = details.find((d) => d.id === "preferred-native:openai");
        const routeBug = details.find((d) => d.id === "route:bug");

        // A1: Pool reports burning credits (and refreshing iff > 60s), never session_exhausted
        expect(poolA?.value).toContain("burning credits");
        expect(poolA?.value).not.toContain("session_exhausted");
        if (expectRefresh) {
          expect(poolA?.value).toContain("refreshing");
        } else {
          expect(poolA?.value).not.toContain("refreshing");
        }

        // A2: Preferred OpenAI points to codex-a, never none healthy; refreshing iff total > 60s
        expect(prefOpenAI?.value).toContain("codex-a");
        expect(prefOpenAI?.value).not.toContain("none healthy");
        if (expectRefresh) {
          expect(prefOpenAI?.value).toContain("refreshing");
        } else {
          expect(prefOpenAI?.value).not.toContain("refreshing");
        }

        // A3: Route summary selects codex-a
        expect(routeBug?.value).toStartWith("codex-a/");

        // A4: Create hook winner matches Preferred provider, forcing refresh iff total > 60s
        const createResult = await handleAgentCreateBefore(
          {
            request: {
              workspaceId: "wks_parity",
              config: { provider: "smart-router" as never, cwd: "/tmp/proj", model: "bug" },
            },
          },
          {
            paseo: harness.fakePaseo as never,
            getConfig: () => harness.config,
            usageCache: harness.cache,
            decisionLog: harness.decisionLog,
            now: harness.getNow,
          },
        );
        const preferredProvider = prefOpenAI?.value.split(" ")[0];
        expect(createResult?.config?.provider).toBe("codex-a");
        expect(createResult?.config?.provider).toBe(preferredProvider);
        expect(createResult?.config.providerOptions?.service_tier).toBe("default");
        expect(details.find((d) => d.id === "codex-fast")?.value).toMatch(/^default .*credits.*Fast/);
        expect(harness.forceFlags).toEqual(expectRefresh ? [true] : []);
      } finally {
        await harness.cleanup();
      }
    });
  }

  test("C1 control: allowCreditsBurn=false reports session_exhausted burn OFF and Preferred none healthy", async () => {
    const harness = await createDualClockHarness({
      upstreamAgeMs: 34_000,
      pluginCacheAgeMs: 0,
      allowCreditsBurn: false,
    });
    try {
      const discovered = await harness.source.discover({
        kind: "session",
        provider: "smart-router",
        model: "bug",
        env: {},
      });
      const report = discovered[0]?.report;
      expect(report?.status).toBe("available");
      if (!report || report.status !== "available") return;
      const details = report.details ?? [];
      const poolA = details.find((d) => d.id === "pool:codex-a");
      const prefOpenAI = details.find((d) => d.id === "preferred-native:openai");
      expect(poolA?.value).toContain("session_exhausted");
      expect(poolA?.value).toContain("burn OFF");
      expect(poolA?.value).not.toContain("burning credits");
      expect(prefOpenAI?.value).toContain("none healthy");
    } finally {
      await harness.cleanup();
    }
  });

  test("C2 control: zero credits never reports burning credits anywhere", async () => {
    const harness = await createDualClockHarness({
      upstreamAgeMs: 34_000,
      pluginCacheAgeMs: 0,
      allowCreditsBurn: true,
      creditsRemaining: 0,
    });
    try {
      const discovered = await harness.source.discover({
        kind: "session",
        provider: "smart-router",
        model: "bug",
        env: {},
      });
      const report = discovered[0]?.report;
      expect(report?.status).toBe("available");
      if (!report || report.status !== "available") return;
      const details = report.details ?? [];
      for (const detail of details) {
        expect(detail.value).not.toContain("burning credits");
      }
      const prefOpenAI = details.find((d) => d.id === "preferred-native:openai");
      const routeBug = details.find((d) => d.id === "route:bug");
      expect(prefOpenAI?.value).toContain("none healthy");
      expect(routeBug?.value).toStartWith("better-paseo-antigravity/");
    } finally {
      await harness.cleanup();
    }
  });

  test("C3 control: expired plugin cache (P=286s) hides Route/Preferred and shows only Usage Freshness stale", async () => {
    const harness = await createDualClockHarness({
      upstreamAgeMs: 34_000,
      pluginCacheAgeMs: 286_000,
    });
    try {
      const discovered = await harness.source.discover({
        kind: "session",
        provider: "smart-router",
        model: "bug",
        env: {},
      });
      const report = discovered[0]?.report;
      expect(report?.status).toBe("available");
      if (!report || report.status !== "available") return;
      const details = report.details ?? [];
      expect(details.map((d) => d.id)).toEqual(["usage-freshness"]);
      expect(details[0]?.value).toContain("stale");
    } finally {
      await harness.cleanup();
    }
  });

  test("C4 control: unbounded summary pre-probe never weakens 60s spend barrier when forced refresh still returns stale 60.001s or 420s sample", async () => {
    for (const upstreamAgeMs of [60_001, 420_000]) {
      const harness = await createDualClockHarness({
        upstreamAgeMs,
        pluginCacheAgeMs: 0,
        keepStaleOnForceRefresh: true,
      });
      try {
        const createResult = await handleAgentCreateBefore(
          {
            request: {
              workspaceId: "wks_stale_guard",
              config: { provider: "smart-router" as never, cwd: "/tmp/proj", model: "bug" },
            },
          },
          {
            paseo: harness.fakePaseo as never,
            getConfig: () => harness.config,
            usageCache: harness.cache,
            decisionLog: harness.decisionLog,
            now: harness.getNow,
          },
        );
        expect(harness.forceFlags).toEqual([true]);
        expect(createResult?.config?.provider).toBe("better-paseo-antigravity");
      } finally {
        await harness.cleanup();
      }
    }
  });

  test("C5 control: stale plugin cache (P=88s) with omitted observedAt still marks Pool and Preferred as refreshing", async () => {
    const harness = await createDualClockHarness({
      upstreamAgeMs: 0,
      pluginCacheAgeMs: 88_000,
      omitUpstreamTimestamps: true,
    });
    try {
      const discovered = await harness.source.discover({
        kind: "session",
        provider: "smart-router",
        model: "bug",
        env: {},
      });
      const report = discovered[0]?.report;
      expect(report?.status).toBe("available");
      if (!report || report.status !== "available") return;
      const details = report.details ?? [];
      const poolA = details.find((d) => d.id === "pool:codex-a");
      const prefOpenAI = details.find((d) => d.id === "preferred-native:openai");
      expect(poolA?.value).toContain("burning credits · refreshing");
      expect(prefOpenAI?.value).toContain("codex-a");
      expect(prefOpenAI?.value).toContain("burning credits · refreshing");
    } finally {
      await harness.cleanup();
    }
  });
});

describe("Codex Fast during credits burn", () => {
  async function setup(options: DualClockHarnessOptions) {
    const h = await createDualClockHarness(options);
    const context = {
      paseo: h.fakePaseo as never,
      usageCache: h.cache,
      getConfig: () => h.config,
      decisionLog: h.decisionLog,
      now: h.getNow,
    };
    const model = "gpt-6.3-astra";
    const create = (provider: string, overrides = {}, extra = {}) => handleAgentCreateBefore({
      request: {
        workspaceId: "workspace",
        config: { provider: provider as never, cwd: process.cwd(), model: provider === "smart-router" ? "bug" : model, ...overrides },
        ...extra,
      },
    }, context);
    const preview = async () => routerPreviewOutputSchema.parse(
      await buildRouterPreview({ ...context, config: h.config }),
    );
    return { ...h, create, preview, model };
  }

  test("a cached upstream sample still previews the tier that creation must revalidate", async () => {
    const h = await setup({ upstreamAgeMs: 90_000, pluginCacheAgeMs: 0 });
    try {
      const result = await h.preview();
      expect(result.codexFastByProvider["codex-a"]).toMatchObject({
        serviceTier: "default", reason: "credits_burn_no_fast",
      });
      expect(result.routes[0]?.winner).toMatchObject({
        provider: "codex-a", serviceTier: "default", codexFastReason: "credits_burn_no_fast",
      });
      expect(h.forceFlags).toEqual([]);
      expect((await h.create("smart-router"))?.config.providerOptions?.service_tier).toBe("default");
      expect(h.forceFlags).toEqual([true]);
    } finally {
      await h.cleanup();
    }
  });

  test("draft pin and per-slot preview preserve the pre-burn hysteresis state through a reset", async () => {
    const options = { upstreamAgeMs: 0, pluginCacheAgeMs: 0, weeklyUsedPct: 31, sessionUsedPct: 5 };
    const h = await setup(options);
    try {
      expect((await h.create("smart-router"))?.config.providerOptions?.service_tier).toBe("priority");
      options.sessionUsedPct = 100;
      await h.cache.refreshUsage(h.fakePaseo as never, { forceRefresh: true });
      const draft = await h.create("smart-router", {}, { metadata: {
        [SMART_ROUTER_DRAFT_OVERRIDE_METADATA_KEY]: {
          routeId: "bug", candidateIndex: 0, provider: "codex-a", model: h.model,
        },
      } });
      expect(draft?.metadata?.[SMART_ROUTER_ROUTE_METADATA_KEY]).toMatchObject({
        reason: "manual_override", codexFastReason: "credits_burn_no_fast", serviceTier: "default",
      });
      expect(draft?.config.providerOptions?.service_tier).toBe("default");
      const result = await h.preview();
      expect(result.routes[0]?.winner?.serviceTier).toBe("default");
      expect(result.codexFastByProvider["codex-a"]).toMatchObject({
        fastOn: false, serviceTier: "default", reason: "credits_burn_no_fast",
      });
      expect(result.codexFast?.reason).toBe("used_cutoff");
      expect((await h.create("smart-router"))?.config.providerOptions?.service_tier).toBe("default");
      options.sessionUsedPct = 0;
      await h.cache.refreshUsage(h.fakePaseo as never, { forceRefresh: true });
      expect((await h.preview()).codexFastByProvider["codex-a"]).toMatchObject({
        fastOn: true, serviceTier: "priority", reason: "pace_healthy",
      });
      const healthyNative = await h.create("codex-a");
      expect(healthyNative?.config.provider).toBe("codex-a");
      expect(healthyNative?.config.providerOptions?.service_tier).toBe("priority");
    } finally {
      await h.cleanup();
    }
  });

  test("the only native subscription slot also overrides local Fast and drives the primary preview", async () => {
    const h = await setup({ upstreamAgeMs: 0, pluginCacheAgeMs: 0, singleSlot: true });
    try {
      expect((await h.create("codex"))?.config.providerOptions?.service_tier).toBe("default");
      expect((await h.preview()).codexFast?.reason).toBe("credits_burn_no_fast");
      expect(h.forceFlags).toEqual([]);
    } finally {
      await h.cleanup();
    }
  });

  for (const provider of ["codex", "codex-a"]) {
    test(`direct ${provider} refreshes a stale burn once and overrides native Fast on the effective slot`, async () => {
      const h = await setup({ upstreamAgeMs: 60_001, pluginCacheAgeMs: 0 });
      try {
        const result = await h.create(provider, { providerOptions: { plan_mode: false } });
        expect(result?.config.provider).toBe("codex-a");
        expect(result?.config.providerOptions).toMatchObject({ service_tier: "default", plan_mode: false });
        expect(h.forceFlags).toEqual([true]);
        expect((await h.cache.getCodexFastPrevStateByProvider())["codex-a"]).toBeUndefined();
      } finally {
        await h.cleanup();
      }
    });
  }

  test("a healthy native subscription with credits avoids a synchronous burn refresh", async () => {
    const h = await setup({ upstreamAgeMs: 90_000, pluginCacheAgeMs: 0, sessionUsedPct: 5 });
    try {
      const res = await h.create("codex-a");
      expect(res?.config.provider).toBe("codex-a");
      expect(res?.config.providerOptions?.service_tier).toBe("priority");
      expect(h.forceFlags).toEqual([]);
    } finally {
      await h.cleanup();
    }
  });

  test("native tier pins, internal and API sessions, disabled policy and unverified burn stay untouched", async () => {
    const h = await setup({ upstreamAgeMs: 0, pluginCacheAgeMs: 0 });
    try {
      expect(await h.create("codex-a", { internal: true })).toBeUndefined();
      expect(await h.create("codex-a", { providerOptions: { service_tier: "priority" } })).toBeUndefined();
      expect((await h.create("codex-a", {}, { env: { OPENAI_API_KEY: "test" } }))?.config.providerOptions).toBeUndefined();
      expect((await h.create("codex-a", { env: { OPENAI_BASE_URL: "https://example.invalid" } }))?.config.providerOptions).toBeUndefined();
      h.config.policy.codexFast.enabled = false;
      expect(await h.create("codex-a")).toBeUndefined();
    } finally {
      await h.cleanup();
    }
    const stale = await setup({ upstreamAgeMs: 61_000, pluginCacheAgeMs: 0, keepStaleOnForceRefresh: true });
    try {
      expect(await stale.create("codex-a")).toBeUndefined();
      expect(stale.forceFlags).toEqual([true]);
    } finally {
      await stale.cleanup();
    }
  });
});
