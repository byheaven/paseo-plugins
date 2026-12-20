import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { resolveSmartRoute } from "../shared/routing-engine";
import { routingPolicySchema, smartRouteConfigSchema } from "../shared/settings";
import type { NormalizedUsageReport } from "../shared/usage-types";
import {
  inspectCodexIsolatedHome,
  readCodexHomeIdentity,
} from "./engine-profile-probes";
import { readHostProviderMetaResult } from "./provider-profile-store";
import { SmartRouterUsageCache } from "./usage-cache";

const NOW = Date.parse("2026-12-20T08:00:00.000Z");
const HOUR = 3_600_000;
const SYNTHETIC_CODEX_KEY = "sk-syn-codex";
const SYNTHETIC_CLAUDE_KEY = "sk-syn-claude";
const SYNTHETIC_MAIL_A = ["acct-a", "example.invalid"].join(String.fromCharCode(64));

function isoAfterHours(hours: number): string {
  return new Date(NOW + hours * HOUR).toISOString();
}

function makeSyntheticJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

function makeChatgptTokens(accountId: string) {
  return {
    account_id: accountId,
    id_token: makeSyntheticJwt({
      email: SYNTHETIC_MAIL_A,
      "https://api.openai.com/auth": {
        chatgpt_account_id: accountId,
        chatgpt_plan_type: "plus",
      },
    }),
    access_token: "synthetic-access-token",
    refresh_token: "synthetic-refresh-token",
  };
}

async function writeJsonFile(filePath: string, data: unknown): Promise<void> {
  const dir = join(filePath, "..");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  await writeFile(filePath, JSON.stringify(data), { mode: 0o600 });
}

function makeMockPaseo(providerIds: string[]): PluginHandlerContext["paseo"] {
  return {
    providers: {
      snapshot: async () => ({
        entries: providerIds.map((id) => ({
          provider: id,
          id,
          label: id,
          enabled: true,
          available: true,
          status: "ready",
          models: [{ id: id.startsWith("codex") ? "gpt-6.3-astra" : "claude-opus-5-5" }],
          modes: [{ id: "full-access" }],
          thinkingOptions: [{ id: "max" }],
        })),
      }),
    },
  } as unknown as PluginHandlerContext["paseo"];
}

function makeStaleCodexSubscriptionReport(withCredits = true): NormalizedUsageReport {
  return {
    sourceId: "codex",
    status: "available",
    planLabel: "plus",
    accountLabel: SYNTHETIC_MAIL_A,
    authStatus: "authenticated",
    observedAt: new Date(NOW).toISOString(),
    windows: [
      {
        id: "five_hour",
        label: "5-hour",
        usedPct: 10,
        remainingPct: 90,
        resetsAt: isoAfterHours(5),
        durationSeconds: 18_000,
      },
      {
        id: "weekly",
        label: "Weekly",
        usedPct: 20,
        remainingPct: 80,
        resetsAt: isoAfterHours(168),
        durationSeconds: 604_800,
      },
    ],
    balances: withCredits
      ? [{ id: "credits", label: "Credits", remaining: 5000, unit: "credits" }]
      : [],
  };
}

function makeStaleClaudeSubscriptionReport(): NormalizedUsageReport {
  return {
    sourceId: "claude",
    status: "available",
    planLabel: "pro",
    accountLabel: SYNTHETIC_MAIL_A,
    authStatus: "authenticated",
    observedAt: new Date(NOW).toISOString(),
    windows: [
      {
        id: "five_hour",
        label: "5-hour",
        usedPct: 10,
        remainingPct: 90,
        resetsAt: isoAfterHours(5),
        durationSeconds: 18_000,
      },
      {
        id: "weekly",
        label: "Weekly",
        usedPct: 15,
        remainingPct: 85,
        resetsAt: isoAfterHours(168),
        durationSeconds: 604_800,
      },
    ],
    balances: [],
  };
}

describe("Red-First: default-home API key billing classification & Codex auth_mode precedence", () => {
  test("default ~/.codex/auth.json API key is classified metered and gated under fail_open_subscription and fail_closed, while allow_fallback_tier can still select it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-default-codex-apikey-"));
    try {
      const paseoHome = join(dir, ".paseo");
      await writeJsonFile(join(dir, ".codex", "auth.json"), {
        OPENAI_API_KEY: SYNTHETIC_CODEX_KEY,
      });

      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => NOW,
        readProviderMetaResult: () => readHostProviderMetaResult({ paseoHome, homeOverride: dir }),
        probeUsage: async () => [makeStaleCodexSubscriptionReport(true)],
        probeExtendedProfiles: async () => [],
      });

      const paseo = makeMockPaseo(["codex"]);
      await cache.getHostProviders(paseo);
      const meta = await cache.getProviderMeta(true);
      const codexMeta = meta.find((m) => m.id === "codex");
      expect(codexMeta).toBeDefined();
      expect(codexMeta?.billingMode).toBe("metered");
      expect(codexMeta?.hasApiKeyEnv).toBe(true);
      expect(JSON.stringify(meta)).not.toContain(SYNTHETIC_CODEX_KEY);

      const route = smartRouteConfigSchema.parse({
        id: "bug",
        name: "Bug",
        strategy: "priority",
        candidates: [{ provider: "codex", model: "gpt-6.3-astra", tier: "primary" }],
      });

      // 1) fail_open_subscription with NO report must gate as metered_gated
      const failOpenNoReport = resolveSmartRoute({
        route,
        policy: routingPolicySchema.parse({
          exhaustionBehavior: "fail_open_subscription",
          allowCodexCreditsBurn: true,
        }),
        reports: [],
        availableProviders: new Set(["codex"]),
        providerMeta: meta,
        nowMs: NOW,
      });
      expect(failOpenNoReport.ok).toBe(false);
      expect(failOpenNoReport.evaluations[0]?.status).toBe("metered_gated");
      expect(failOpenNoReport.evaluations[0]?.isMetered).toBe(true);

      // 2) fail_closed with stale CLI subscription + credits report must drop report & gate as metered_gated
      const reports = await cache.refreshUsage(paseo, { forceRefresh: true });
      expect(reports.filter((r) => r.sourceId === "codex")).toHaveLength(0);
      const failClosedStale = resolveSmartRoute({
        route,
        policy: routingPolicySchema.parse({
          exhaustionBehavior: "fail_closed",
          allowCodexCreditsBurn: true,
        }),
        reports,
        availableProviders: new Set(["codex"]),
        providerMeta: cache.peekProviderMeta(),
        nowMs: NOW,
      });
      expect(failClosedStale.ok).toBe(false);
      expect(failClosedStale.evaluations[0]?.status).toBe("metered_gated");
      expect(failClosedStale.evaluations[0]?.isMetered).toBe(true);
      expect(failClosedStale.evaluations[0]?.usingCreditsBurn).not.toBe(true);
      expect(JSON.stringify(failClosedStale)).not.toContain(SYNTHETIC_CODEX_KEY);

      // 3) Explicit allow_fallback_tier can still select the metered slot
      const explicitFallback = resolveSmartRoute({
        route: smartRouteConfigSchema.parse({
          id: "bug",
          name: "Bug",
          strategy: "priority",
          candidates: [{ provider: "codex", model: "gpt-6.3-astra", tier: "fallback" }],
        }),
        policy: routingPolicySchema.parse({
          exhaustionBehavior: "allow_fallback_tier",
        }),
        reports,
        availableProviders: new Set(["codex"]),
        providerMeta: cache.peekProviderMeta(),
        nowMs: NOW,
      });
      expect(explicitFallback.ok).toBe(true);
      if (explicitFallback.ok) {
        expect(explicitFallback.winner.provider).toBe("codex");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("explicit config.json built-in codex without CODEX_HOME matches isolated custom Codex slot parity", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-default-codex-parity-"));
    try {
      const paseoHome = join(dir, ".paseo");
      const customCodexHome = join(dir, ".ai-accounts", "codex", "api-slot");
      await writeJsonFile(join(dir, ".codex", "auth.json"), {
        OPENAI_API_KEY: SYNTHETIC_CODEX_KEY,
      });
      await writeJsonFile(join(customCodexHome, "auth.json"), {
        OPENAI_API_KEY: SYNTHETIC_CODEX_KEY,
      });
      await writeJsonFile(join(paseoHome, "config.json"), {
        agents: {
          providers: {
            codex: { enabled: true },
            "codex-api": {
              extends: "codex",
              enabled: true,
              env: { CODEX_HOME: customCodexHome },
            },
          },
        },
      });

      const res = await readHostProviderMetaResult({ paseoHome, homeOverride: dir });
      const defaultMeta = res.meta.find((m) => m.id === "codex");
      const customMeta = res.meta.find((m) => m.id === "codex-api");
      expect(defaultMeta?.billingMode).toBe("metered");
      expect(defaultMeta?.hasApiKeyEnv).toBe(true);
      expect(defaultMeta?.billingMode).toBe(customMeta?.billingMode);
      expect(defaultMeta?.hasApiKeyEnv).toBe(customMeta?.hasApiKeyEnv);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("default ~/.claude/settings.json ANTHROPIC_API_KEY is classified metered and gated under fail_open_subscription and fail_closed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-default-claude-apikey-"));
    try {
      const paseoHome = join(dir, ".paseo");
      await writeJsonFile(join(dir, ".claude", "settings.json"), {
        env: { ANTHROPIC_API_KEY: SYNTHETIC_CLAUDE_KEY },
      });

      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => NOW,
        readProviderMetaResult: () => readHostProviderMetaResult({ paseoHome, homeOverride: dir }),
        probeUsage: async () => [makeStaleClaudeSubscriptionReport()],
        probeExtendedProfiles: async () => [],
      });

      const paseo = makeMockPaseo(["claude"]);
      await cache.getHostProviders(paseo);
      const meta = await cache.getProviderMeta(true);
      const claudeMeta = meta.find((m) => m.id === "claude");
      expect(claudeMeta?.billingMode).toBe("metered");
      expect(claudeMeta?.hasApiKeyEnv).toBe(true);
      expect(JSON.stringify(meta)).not.toContain(SYNTHETIC_CLAUDE_KEY);

      const route = smartRouteConfigSchema.parse({
        id: "feature",
        name: "Feature",
        strategy: "priority",
        candidates: [{ provider: "claude", model: "claude-opus-5-5", tier: "primary" }],
      });

      const failOpenNoReport = resolveSmartRoute({
        route,
        policy: routingPolicySchema.parse({ exhaustionBehavior: "fail_open_subscription" }),
        reports: [],
        availableProviders: new Set(["claude"]),
        providerMeta: meta,
        nowMs: NOW,
      });
      expect(failOpenNoReport.ok).toBe(false);
      expect(failOpenNoReport.evaluations[0]?.status).toBe("metered_gated");
      expect(failOpenNoReport.evaluations[0]?.isMetered).toBe(true);

      const reports = await cache.refreshUsage(paseo, { forceRefresh: true });
      expect(reports.filter((r) => r.sourceId === "claude")).toHaveLength(0);
      const failClosedStale = resolveSmartRoute({
        route,
        policy: routingPolicySchema.parse({ exhaustionBehavior: "fail_closed" }),
        reports,
        availableProviders: new Set(["claude"]),
        providerMeta: cache.peekProviderMeta(),
        nowMs: NOW,
      });
      expect(failClosedStale.ok).toBe(false);
      expect(failClosedStale.evaluations[0]?.status).toBe("metered_gated");
      expect(failClosedStale.evaluations[0]?.isMetered).toBe(true);

      const explicitFallback = resolveSmartRoute({
        route: smartRouteConfigSchema.parse({
          id: "feature",
          name: "Feature",
          strategy: "priority",
          candidates: [{ provider: "claude", model: "claude-opus-5-5", tier: "fallback" }],
        }),
        policy: routingPolicySchema.parse({ exhaustionBehavior: "allow_fallback_tier" }),
        reports,
        availableProviders: new Set(["claude"]),
        providerMeta: cache.peekProviderMeta(),
        nowMs: NOW,
      });
      expect(explicitFallback.ok).toBe(true);
      if (explicitFallback.ok) {
        expect(explicitFallback.winner.provider).toBe("claude");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("Codex auth_mode precedence matches openai/codex resolved_mode(): chatgpt stays subscription even with residual OPENAI_API_KEY, while omitted auth_mode or apikey is metered", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-codex-auth-mode-"));
    try {
      const chatgptNullDir = join(dir, "chatgpt-null");
      await writeJsonFile(join(chatgptNullDir, "auth.json"), {
        auth_mode: "chatgpt",
        OPENAI_API_KEY: null,
        tokens: makeChatgptTokens("acct-sub-null"),
      });

      const chatgptResidualDir = join(dir, "chatgpt-residual");
      await writeJsonFile(join(chatgptResidualDir, "auth.json"), {
        auth_mode: "chatgpt",
        OPENAI_API_KEY: SYNTHETIC_CODEX_KEY,
        tokens: makeChatgptTokens("acct-sub-res"),
      });

      const noModeKeyDir = join(dir, "nomode-key");
      await writeJsonFile(join(noModeKeyDir, "auth.json"), {
        OPENAI_API_KEY: SYNTHETIC_CODEX_KEY,
        tokens: makeChatgptTokens("acct-sub-legacy"),
      });

      const explicitApiKeyDir = join(dir, "explicit-apikey");
      await writeJsonFile(join(explicitApiKeyDir, "auth.json"), {
        auth_mode: "apikey",
        OPENAI_API_KEY: SYNTHETIC_CODEX_KEY,
        tokens: makeChatgptTokens("acct-sub-explicit"),
      });

      const missingApiKeyDir = join(dir, "missing-apikey");
      await writeJsonFile(join(missingApiKeyDir, "auth.json"), {
        auth_mode: "apikey",
        OPENAI_API_KEY: null,
        tokens: makeChatgptTokens("acct-sub-broken"),
      });

      // 1) chatgpt + null key -> subscription
      expect(await readCodexHomeIdentity(chatgptNullDir)).toEqual({
        accountId: "acct-sub-null",
        email: SYNTHETIC_MAIL_A,
        isApiKey: false,
      });
      expect(await inspectCodexIsolatedHome(chatgptNullDir)).toMatchObject({
        authStatus: "authenticated",
        hasApiKey: false,
      });

      // 2) chatgpt + residual OPENAI_API_KEY -> subscription (no false positive!)
      expect(await readCodexHomeIdentity(chatgptResidualDir)).toEqual({
        accountId: "acct-sub-res",
        email: SYNTHETIC_MAIL_A,
        isApiKey: false,
      });
      expect(await inspectCodexIsolatedHome(chatgptResidualDir)).toMatchObject({
        authStatus: "authenticated",
        hasApiKey: false,
      });

      // 3) omitted auth_mode + OPENAI_API_KEY + tokens -> metered API key
      expect(await readCodexHomeIdentity(noModeKeyDir)).toEqual({
        accountId: null,
        email: null,
        isApiKey: true,
      });
      expect(await inspectCodexIsolatedHome(noModeKeyDir)).toMatchObject({
        authStatus: "authenticated",
        hasApiKey: true,
      });

      // 4) explicit auth_mode: "apikey" + OPENAI_API_KEY -> metered API key
      expect(await readCodexHomeIdentity(explicitApiKeyDir)).toEqual({
        accountId: null,
        email: null,
        isApiKey: true,
      });
      expect(await inspectCodexIsolatedHome(explicitApiKeyDir)).toMatchObject({
        authStatus: "authenticated",
        hasApiKey: true,
      });

      // 5) explicit auth_mode: "apikey" + null key -> never subscription, unauthenticated
      expect(await readCodexHomeIdentity(missingApiKeyDir)).toEqual({
        accountId: null,
        email: null,
        isApiKey: true,
      });
      expect(await inspectCodexIsolatedHome(missingApiKeyDir)).toMatchObject({
        authStatus: "unauthenticated",
        hasApiKey: false,
      });

      // Also verify default-home classification does NOT false-positive on chatgpt + residual key
      const subHome = join(dir, "sub-home");
      await writeJsonFile(join(subHome, ".codex", "auth.json"), {
        auth_mode: "chatgpt",
        OPENAI_API_KEY: SYNTHETIC_CODEX_KEY,
        tokens: makeChatgptTokens("acct-default-sub"),
      });
      await writeJsonFile(join(subHome, ".paseo", "config.json"), {
        agents: { providers: { codex: { enabled: true } } },
      });
      const subMetaRes = await readHostProviderMetaResult({
        paseoHome: join(subHome, ".paseo"),
        homeOverride: subHome,
      });
      const subCodex = subMetaRes.meta.find((m) => m.id === "codex");
      expect(subCodex?.billingMode).toBe("subscription");
      expect(subCodex?.hasApiKeyEnv).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("mid-TTL switch of default ~/.codex/auth.json from ChatGPT subscription to API key immediately drops stale report and gates routing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-codex-midttl-switch-"));
    try {
      const paseoHome = join(dir, ".paseo");
      let clock = NOW;
      await writeJsonFile(join(dir, ".codex", "auth.json"), {
        auth_mode: "chatgpt",
        OPENAI_API_KEY: null,
        tokens: makeChatgptTokens("acct-before"),
      });

      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => clock,
        readProviderMetaResult: () => readHostProviderMetaResult({ paseoHome, homeOverride: dir }),
        probeUsage: async () => [makeStaleCodexSubscriptionReport(true)],
        probeExtendedProfiles: async () => [],
      });

      const paseo = makeMockPaseo(["codex"]);
      await cache.getHostProviders(paseo);
      await cache.getProviderMeta(true);
      const initialReports = await cache.refreshUsage(paseo, { forceRefresh: true });
      expect(initialReports.filter((r) => r.sourceId === "codex")).toHaveLength(1);
      expect(cache.peekProviderMeta().find((m) => m.id === "codex")?.billingMode).toBe("subscription");

      // Switch default ~/.codex/auth.json to an API key inside the 5-min providerMetaCache TTL
      // (past 60s FRESH_TTL_MS so refreshUsage re-runs, while getProviderMeta(false) stays cached)
      clock += 65_000;
      await writeJsonFile(join(dir, ".codex", "auth.json"), {
        OPENAI_API_KEY: SYNTHETIC_CODEX_KEY,
      });

      const afterReports = await cache.refreshUsage(paseo, { forceRefresh: false });
      expect(afterReports.filter((r) => r.sourceId === "codex")).toHaveLength(0);
      const afterMeta = cache.peekProviderMeta();
      expect(afterMeta.find((m) => m.id === "codex")?.billingMode).toBe("metered");
      expect(afterMeta.find((m) => m.id === "codex")?.hasApiKeyEnv).toBe(true);

      const decision = resolveSmartRoute({
        route: smartRouteConfigSchema.parse({
          id: "bug",
          name: "Bug",
          strategy: "priority",
          candidates: [{ provider: "codex", model: "gpt-6.3-astra", tier: "primary" }],
        }),
        policy: routingPolicySchema.parse({
          exhaustionBehavior: "fail_closed",
          allowCodexCreditsBurn: true,
        }),
        reports: afterReports,
        availableProviders: new Set(["codex"]),
        providerMeta: afterMeta,
        nowMs: clock,
      });
      expect(decision.ok).toBe(false);
      expect(decision.evaluations[0]?.status).toBe("metered_gated");
      expect(decision.evaluations[0]?.isMetered).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("default ~/.codex/auth.json API key never contaminates an isolated custom ChatGPT subscription slot", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-codex-isolation-"));
    try {
      const paseoHome = join(dir, ".paseo");
      const isolatedSubDir = join(dir, ".ai-accounts", "codex", "sub-slot");
      await writeJsonFile(join(dir, ".codex", "auth.json"), {
        OPENAI_API_KEY: SYNTHETIC_CODEX_KEY,
      });
      await writeJsonFile(join(isolatedSubDir, "auth.json"), {
        auth_mode: "chatgpt",
        OPENAI_API_KEY: null,
        tokens: makeChatgptTokens("acct-isolated-sub"),
      });
      await writeJsonFile(join(paseoHome, "config.json"), {
        agents: {
          providers: {
            "codex-sub": {
              extends: "codex",
              enabled: true,
              env: { CODEX_HOME: isolatedSubDir },
            },
          },
        },
      });

      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => NOW,
        readProviderMetaResult: () => readHostProviderMetaResult({ paseoHome, homeOverride: dir }),
        probeUsage: async () => [],
        probeExtendedProfiles: async () => [],
      });

      const paseo = makeMockPaseo(["codex", "codex-sub"]);
      await cache.getHostProviders(paseo);
      const meta = await cache.getProviderMeta(true);
      expect(meta.find((m) => m.id === "codex")?.billingMode).toBe("metered");
      expect(meta.find((m) => m.id === "codex-sub")?.billingMode).toBe("subscription");
      expect(meta.find((m) => m.id === "codex-sub")?.hasApiKeyEnv).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
