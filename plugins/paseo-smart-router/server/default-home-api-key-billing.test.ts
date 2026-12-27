import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { readAgentErrorRetryState } from "../shared/error-retry";
import { deriveAccountLifecycleState } from "../shared/provider-family";
import { resolveSmartRoute } from "../shared/routing-engine";
import {
  parseSmartRouterConfig,
  routingPolicySchema,
  smartRouteConfigSchema,
} from "../shared/settings";
import type { NormalizedUsageReport } from "../shared/usage-types";
import { DecisionLogStore } from "./decision-log";
import {
  classifyCodexAuthDotJson,
  inspectClaudeIsolatedHome,
  inspectCodexIsolatedHome,
  inspectDefaultHomeApiKey,
  readClaudeHomeIdentity,
  readCodexHomeIdentity,
} from "./engine-profile-probes";
import { ErrorRetryCoordinator } from "./error-retry";
import { readHostProviderMetaResult } from "./provider-profile-store";
import { enforceStrictNoCreditsBurnAtOpen, handleAgentCreateBefore } from "./route-hook";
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
      expect(await readCodexHomeIdentity(chatgptNullDir, { homeOverride: dir })).toEqual({
        accountId: "acct-sub-null",
        email: SYNTHETIC_MAIL_A,
        isApiKey: false,
      });
      expect(await inspectCodexIsolatedHome(chatgptNullDir, { homeOverride: dir })).toMatchObject({
        authStatus: "authenticated",
        hasApiKey: false,
      });

      // 2) chatgpt + residual OPENAI_API_KEY -> subscription (no false positive!)
      expect(await readCodexHomeIdentity(chatgptResidualDir, { homeOverride: dir })).toEqual({
        accountId: "acct-sub-res",
        email: SYNTHETIC_MAIL_A,
        isApiKey: false,
      });
      expect(await inspectCodexIsolatedHome(chatgptResidualDir, { homeOverride: dir })).toMatchObject({
        authStatus: "authenticated",
        hasApiKey: false,
      });

      // 3) omitted auth_mode + OPENAI_API_KEY + tokens -> metered API key
      expect(await readCodexHomeIdentity(noModeKeyDir, { homeOverride: dir })).toEqual({
        accountId: null,
        email: null,
        isApiKey: true,
        hasApiKeyCredentials: true,
      });
      expect(await inspectCodexIsolatedHome(noModeKeyDir, { homeOverride: dir })).toMatchObject({
        authStatus: "authenticated",
        hasApiKey: true,
      });

      // 4) explicit auth_mode: "apikey" + OPENAI_API_KEY -> metered API key
      expect(await readCodexHomeIdentity(explicitApiKeyDir, { homeOverride: dir })).toEqual({
        accountId: null,
        email: null,
        isApiKey: true,
        hasApiKeyCredentials: true,
      });
      expect(await inspectCodexIsolatedHome(explicitApiKeyDir, { homeOverride: dir })).toMatchObject({
        authStatus: "authenticated",
        hasApiKey: true,
      });

      // 5) explicit auth_mode: "apikey" + null key -> never subscription, unauthenticated
      expect(await readCodexHomeIdentity(missingApiKeyDir, { homeOverride: dir })).toEqual({
        accountId: null,
        email: null,
        isApiKey: true,
        hasApiKeyCredentials: false,
      });
      expect(await inspectCodexIsolatedHome(missingApiKeyDir, { homeOverride: dir })).toMatchObject({
        authStatus: "unauthenticated",
        hasApiKey: false,
      });

      // 6) omitted auth_mode + empty-string OPENAI_API_KEY + tokens -> matches Rust Option::is_some()
      expect(
        classifyCodexAuthDotJson({
          OPENAI_API_KEY: "",
          tokens: makeChatgptTokens("acct-empty-key"),
        }),
      ).toEqual({ isApiKey: true, hasCredentials: false });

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

  test("strict reopen rechecks default billing inside the subscription cache TTL", async () => {
    const dir = await mkdtemp(join(tmpdir(), "billing-open-"));
    const auth = join(dir, ".codex", "auth.json");
    const cache = new SmartRouterUsageCache({
      statePath: join(dir, "state.json"), homeOverride: dir, now: () => NOW,
      readProviderMetaResult: () => readHostProviderMetaResult({ paseoHome: join(dir, ".paseo"), homeOverride: dir }),
      probeUsage: async () => [makeStaleCodexSubscriptionReport(false)],
      probeExtendedProfiles: async () => [],
    });
    const open = () => enforceStrictNoCreditsBurnAtOpen({
      provider: "codex", purpose: "interactive", labels: {}, env: {},
      metadata: { "smart-router.noCreditsBurn": true },
    }, { paseo: makeMockPaseo(["codex"]), usageCache: cache, now: () => NOW, getConfig: () => parseSmartRouterConfig({}) });
    try {
      await writeJsonFile(auth, { auth_mode: "chatgpt", tokens: makeChatgptTokens("subscription") });
      await expect(open()).resolves.toMatchObject({ envChanged: false });
      await writeJsonFile(auth, { auth_mode: "apikey", OPENAI_API_KEY: SYNTHETIC_CODEX_KEY });
      await expect(open()).rejects.toThrow();
    } finally {
      cache.dispose();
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

  test("default-home dotfiles symlinks are followed for both API keys and subscriptions while isolated custom symlinks stay rejected", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-default-symlink-"));
    try {
      const dotfiles = join(dir, "dotfiles");
      const codexKeyTarget = join(dotfiles, "codex-apikey.json");
      const codexSubTarget = join(dotfiles, "codex-sub.json");
      const claudeKeyTarget = join(dotfiles, "claude-settings.json");
      await writeJsonFile(codexKeyTarget, { OPENAI_API_KEY: SYNTHETIC_CODEX_KEY });
      await writeJsonFile(codexSubTarget, {
        auth_mode: "chatgpt",
        OPENAI_API_KEY: null,
        tokens: makeChatgptTokens("acct-symlink-sub"),
      });
      await writeJsonFile(claudeKeyTarget, {
        env: { ANTHROPIC_API_KEY: SYNTHETIC_CLAUDE_KEY },
      });

      // 1) Default home symlinked to API keys -> metered
      const apiHome = join(dir, "home-api");
      await mkdir(join(apiHome, ".codex"), { recursive: true, mode: 0o700 });
      await mkdir(join(apiHome, ".claude"), { recursive: true, mode: 0o700 });
      await symlink(codexKeyTarget, join(apiHome, ".codex", "auth.json"));
      await symlink(claudeKeyTarget, join(apiHome, ".claude", "settings.json"));
      await writeJsonFile(join(apiHome, ".paseo", "config.json"), {
        agents: { providers: { codex: { enabled: true }, claude: { enabled: true } } },
      });

      const apiMeta = await readHostProviderMetaResult({
        paseoHome: join(apiHome, ".paseo"),
        homeOverride: apiHome,
      });
      expect(apiMeta.meta.find((m) => m.id === "codex")?.billingMode).toBe("metered");
      expect(apiMeta.meta.find((m) => m.id === "claude")?.billingMode).toBe("metered");

      // 2) Default home symlinked to ChatGPT subscription -> stays subscription (no false positive)
      const subHome = join(dir, "home-sub");
      await mkdir(join(subHome, ".codex"), { recursive: true, mode: 0o700 });
      await symlink(codexSubTarget, join(subHome, ".codex", "auth.json"));
      expect(await inspectDefaultHomeApiKey("codex", { homeOverride: subHome })).toEqual({
        isApiKey: false,
        hasCredentials: true,
      });

      // 3) Isolated custom home symlink stays fail-closed unsafe_symlink
      const isolatedDir = join(dir, "isolated-slot");
      await mkdir(isolatedDir, { recursive: true, mode: 0o700 });
      await chmod(isolatedDir, 0o700);
      await symlink(codexKeyTarget, join(isolatedDir, "auth.json"));
      expect(await inspectCodexIsolatedHome(isolatedDir, { homeOverride: dir })).toMatchObject({
        unsafePath: true,
        authStatus: "unauthenticated",
        hasApiKey: false,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("mid-TTL switch to auth_mode=apikey with null key sets unauthenticated, Claude mid-TTL switch gates routing, and concurrent meta refresh cleanly recovers back to subscription", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-midttl-recovery-"));
    try {
      const paseoHome = join(dir, ".paseo");
      let clock = NOW;
      await writeJsonFile(join(dir, ".codex", "auth.json"), {
        auth_mode: "chatgpt",
        OPENAI_API_KEY: null,
        tokens: makeChatgptTokens("acct-recover"),
      });
      await writeJsonFile(join(dir, ".claude", "settings.json"), {});

      let releaseProbe!: () => void;
      let holdProbe = false;
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => clock,
        readProviderMetaResult: () => readHostProviderMetaResult({ paseoHome, homeOverride: dir }),
        probeUsage: async () => {
          if (holdProbe) {
            await new Promise<void>((resolve) => {
              releaseProbe = resolve;
            });
          }
          return [makeStaleCodexSubscriptionReport(false), makeStaleClaudeSubscriptionReport()];
        },
        probeExtendedProfiles: async () => [],
      });

      const paseo = makeMockPaseo(["codex", "claude"]);
      await cache.getHostProviders(paseo);
      await cache.getProviderMeta(true);
      await cache.refreshUsage(paseo, { forceRefresh: true });

      // 1) Mid-TTL switch: Codex -> apikey with null key (unauthenticated metered); Claude -> API key
      clock += 65_000;
      await writeJsonFile(join(dir, ".codex", "auth.json"), {
        auth_mode: "apikey",
        OPENAI_API_KEY: null,
      });
      await writeJsonFile(join(dir, ".claude", "settings.json"), {
        env: { ANTHROPIC_API_KEY: SYNTHETIC_CLAUDE_KEY },
      });

      const midReports = await cache.refreshUsage(paseo, { forceRefresh: false });
      expect(midReports.filter((r) => r.sourceId === "codex")).toHaveLength(0);
      expect(midReports.filter((r) => r.sourceId === "claude")).toHaveLength(0);
      const midMeta = cache.peekProviderMeta();
      expect(midMeta.find((m) => m.id === "codex")).toMatchObject({
        billingMode: "metered",
        hasApiKeyEnv: true,
        authStatus: "unauthenticated",
      });
      expect(midMeta.find((m) => m.id === "claude")).toMatchObject({
        billingMode: "metered",
        hasApiKeyEnv: true,
        authStatus: "authenticated",
      });

      // 2) Concurrent recovery: switch Codex back to ChatGPT while an older refreshUsage is in-flight
      clock += 65_000;
      await writeJsonFile(join(dir, ".codex", "auth.json"), {
        OPENAI_API_KEY: SYNTHETIC_CODEX_KEY,
      });
      holdProbe = true;
      const inflightRefresh = cache.refreshUsage(paseo, { forceRefresh: false });
      await new Promise((resolve) => setTimeout(resolve, 10));

      // Now switch back to ChatGPT subscription and force-refresh meta before old usage refresh commits
      await writeJsonFile(join(dir, ".codex", "auth.json"), {
        auth_mode: "chatgpt",
        OPENAI_API_KEY: null,
        tokens: makeChatgptTokens("acct-recover"),
      });
      const recoveredMeta = await cache.getProviderMeta(true);
      expect(recoveredMeta.find((m) => m.id === "codex")?.billingMode).toBe("subscription");

      releaseProbe();
      holdProbe = false;
      await inflightRefresh;

      // Stale in-flight usage refresh must NOT re-poison codex back to metered
      expect(cache.peekProviderMeta().find((m) => m.id === "codex")?.billingMode).toBe("subscription");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("process.env.CODEX_HOME is honored when resolving default-home Codex API keys", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-env-codex-home-"));
    const prevCodexHome = process.env.CODEX_HOME;
    try {
      await writeJsonFile(join(dir, "auth.json"), { OPENAI_API_KEY: SYNTHETIC_CODEX_KEY });
      process.env.CODEX_HOME = dir;
      expect(await inspectDefaultHomeApiKey("codex")).toEqual({
        isApiKey: true,
        hasCredentials: true,
      });
    } finally {
      if (prevCodexHome === undefined) {
        delete process.env.CODEX_HOME;
      } else {
        process.env.CODEX_HOME = prevCodexHome;
      }
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("B1: ErrorRetryCoordinator blocks automated retry when default codex switches to an API key", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-b1-error-retry-"));
    try {
      const paseoHome = join(dir, ".paseo");
      let clock = NOW;
      await writeJsonFile(join(dir, ".codex", "auth.json"), {
        auth_mode: "chatgpt",
        OPENAI_API_KEY: null,
        tokens: makeChatgptTokens("acct-retry"),
      });

      let currentReports: NormalizedUsageReport[] = [makeStaleCodexSubscriptionReport(true)];
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => clock,
        readProviderMetaResult: () => readHostProviderMetaResult({ paseoHome, homeOverride: dir }),
        probeUsage: async () => currentReports,
        probeExtendedProfiles: async () => [],
      });
      const paseo = makeMockPaseo(["codex"]);
      await cache.getHostProviders(paseo);
      await cache.getProviderMeta(true);
      await cache.refreshUsage(paseo, { forceRefresh: true });

      const retryConfig = parseSmartRouterConfig({
        policy: { exhaustionBehavior: "fail_closed" },
      });
      const coordinator = new ErrorRetryCoordinator(
        { reportFailure: async () => {} } as never,
        {
          handlingFailure: () => false,
          isEnabled: () => true,
          getConfig: () => retryConfig,
          usageCache: cache,
          now: () => clock,
          indexPath: join(dir, "er.json"),
          legacyIndexPath: join(dir, "legacy-er.json"),
          checkDiskFreeBytes: async () => 10_000_000_000,
        },
      );

      let sendCalls = 0;
      const meta: Record<string, unknown> = {};
      const agent = {
        id: "agt_b1_codex",
        provider: "codex",
        model: "gpt-6.3-astra",
        parentAgentId: null,
        workspaceId: "wks_1",
        title: "Retry test",
        cwd: dir,
        status: "idle",
        attentionReason: "finished",
        background: false,
        activeTurn: null,
        archivedAt: null,
        labels: {},
        metadata: meta,
        lastUserMessageAt: new Date(clock - 5_000).toISOString(),
      };
      const entries = [
        { turnId: "t1", item: { type: "user_message", text: "work" } },
        { turnId: "t1", item: { type: "assistant_message", text: "" } },
      ];
      const handle = {
        refresh: async () => ({ agent: { ...agent, metadata: { ...meta } } }),
        setMetadata: async (patch: Record<string, unknown>) => Object.assign(meta, patch),
        timeline: { refetch: async () => ({ entries }) },
        send: async () => {
          sendCalls += 1;
        },
      };
      const retryPaseo = {
        ...paseo,
        agents: { get: async () => handle, ref: () => handle },
        workspaces: {
          get: async () => ({ workspace: { id: "wks_1", background: false } }),
          ref: () => ({
            inspect: async () => ({ id: "wks_1", background: false }),
            refresh: async () => ({ workspace: { id: "wks_1", background: false } }),
          }),
        },
      } as unknown as PluginHandlerContext["paseo"];

      await coordinator.onTurnAfter(
        {
          agent: agent as never,
          outcome: { kind: "failed", error: { message: "HTTP 503: upstream service unavailable" } },
          turnId: "t1",
        },
        retryPaseo,
      );
      const retryJob = readAgentErrorRetryState(meta);
      expect(retryJob).not.toBeNull();

      // Switch ~/.codex/auth.json to an API key before the retry fires
      await writeJsonFile(join(dir, ".codex", "auth.json"), {
        OPENAI_API_KEY: SYNTHETIC_CODEX_KEY,
      });
      currentReports = [];
      clock += 60_000;
      const retryRes = await coordinator.triggerNow(
        { agentId: "agt_b1_codex", jobId: retryJob!.jobId },
        retryPaseo,
      );
      coordinator.dispose();
      expect(retryRes.triggered).toBe(false);
      expect(sendCalls).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("B2: catalog failure/unloaded host providers still preserves detected default-home API key billing classification in handleAgentCreateBefore", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-b2-catalog-fail-"));
    try {
      const paseoHome = join(dir, ".paseo");
      await writeJsonFile(join(dir, ".codex", "auth.json"), {
        OPENAI_API_KEY: SYNTHETIC_CODEX_KEY,
      });
      await writeJsonFile(join(dir, ".claude", "settings.json"), {
        env: { ANTHROPIC_API_KEY: SYNTHETIC_CLAUDE_KEY },
      });

      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => NOW,
        readProviderMetaResult: () => readHostProviderMetaResult({ paseoHome, homeOverride: dir }),
        probeUsage: async () => [],
        probeExtendedProfiles: async () => [],
      });
      const failingPaseo = {
        providers: {
          snapshot: async () => {
            throw new Error("daemon catalog unavailable");
          },
          listAvailable: async () => {
            throw new Error("daemon catalog unavailable");
          },
        },
      } as unknown as PluginHandlerContext["paseo"];

      const metaBeforeHost = await cache.getProviderMeta(true);
      expect(metaBeforeHost.find((m) => m.id === "codex")?.billingMode).toBe("metered");
      expect(metaBeforeHost.find((m) => m.id === "claude")?.billingMode).toBe("metered");

      const log = new DecisionLogStore(join(dir, "decisions.json"));
      const config = parseSmartRouterConfig({
        policy: { exhaustionBehavior: "fail_open_subscription" },
        routes: [
          {
            id: "bug",
            name: "Bug",
            strategy: "priority",
            candidates: [
              { provider: "codex", model: "gpt-6.3-astra", tier: "primary" },
              { provider: "claude", model: "claude-opus-5-5", tier: "secondary" },
            ],
          },
        ],
      });

      let threw = false;
      try {
        await handleAgentCreateBefore(
          {
            request: {
              config: { provider: "smart-router" as never, model: "bug", cwd: dir },
              workspaceId: "wks_1",
            },
          },
          {
            paseo: failingPaseo,
            getConfig: () => config,
            usageCache: cache,
            decisionLog: log,
            now: () => NOW,
          },
        );
      } catch {
        threw = true;
      }
      expect(threw).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("B3: handleAgentCreateBefore enforces mid-TTL default-home API key switch across virtual fail_closed and direct same-family reroute", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-b3-route-hook-"));
    const log = new DecisionLogStore(join(dir, "decisions.json"));
    let cache: SmartRouterUsageCache | undefined;
    try {
      const paseoHome = join(dir, ".paseo");
      const isolatedSubDir = join(dir, ".ai-accounts", "codex", "sub-slot");
      let clock = NOW;

      await writeJsonFile(join(dir, ".codex", "auth.json"), {
        auth_mode: "chatgpt",
        OPENAI_API_KEY: null,
        tokens: makeChatgptTokens("acct-default-sub"),
      });
      await writeJsonFile(join(isolatedSubDir, "auth.json"), {
        auth_mode: "chatgpt",
        OPENAI_API_KEY: null,
        tokens: makeChatgptTokens("acct-isolated-exhausted"),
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

      cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => clock,
        readProviderMetaResult: () => readHostProviderMetaResult({ paseoHome, homeOverride: dir }),
        probeUsage: async () => [
          {
            ...makeStaleCodexSubscriptionReport(false),
            sourceId: "codex",
            accountLabel: SYNTHETIC_MAIL_A,
          },
        ],
        probeExtendedProfiles: async () => [
          {
            sourceId: "codex-sub",
            status: "available",
            planLabel: "plus",
            authStatus: "authenticated",
            observedAt: new Date(clock).toISOString(),
            windows: [
              {
                id: "five_hour",
                label: "5-hour",
                usedPct: 100,
                remainingPct: 0,
                resetsAt: isoAfterHours(5),
                durationSeconds: 18_000,
              },
              {
                id: "weekly",
                label: "Weekly",
                usedPct: 50,
                remainingPct: 50,
                resetsAt: isoAfterHours(168),
                durationSeconds: 604_800,
              },
            ],
            balances: [],
          },
        ],
      });

      const paseo = makeMockPaseo(["codex", "codex-sub"]);
      await cache.getHostProviders(paseo);
      await cache.getProviderMeta(true);
      await cache.refreshUsage(paseo, { forceRefresh: true });

      // Switch default ~/.codex/auth.json to an API key inside the 5-min TTL
      clock += 65_000;
      await writeJsonFile(join(dir, ".codex", "auth.json"), {
        OPENAI_API_KEY: SYNTHETIC_CODEX_KEY,
      });

      const config = parseSmartRouterConfig({
        policy: { exhaustionBehavior: "fail_closed", directSameFamilyReroute: true },
        routes: [
          {
            id: "bug",
            name: "Bug",
            strategy: "priority",
            candidates: [{ provider: "codex", model: "gpt-6.3-astra", tier: "primary" }],
          },
        ],
      });

      // 3a) Virtual route under fail_closed must reject metered default codex
      let virtualRejected = false;
      try {
        await handleAgentCreateBefore(
          {
            request: {
              config: { provider: "smart-router" as never, model: "bug", cwd: dir },
              workspaceId: "wks_1",
            },
          },
          {
            paseo,
            getConfig: () => config,
            usageCache: cache,
            decisionLog: log,
            now: () => clock,
          },
        );
      } catch {
        virtualRejected = true;
      }
      expect(virtualRejected).toBe(true);

      // 3b) Direct session on exhausted codex-sub must NOT reroute onto metered default codex
      const directRes = await handleAgentCreateBefore(
        {
          request: {
            config: { provider: "codex-sub" as never, model: "gpt-6.3-astra", cwd: dir },
            workspaceId: "wks_1",
          },
        },
        {
          paseo,
          getConfig: () => config,
          usageCache: cache,
          decisionLog: log,
          now: () => clock,
        },
      );
      expect(directRes?.config?.provider).not.toBe("codex");
    } finally {
      cache?.dispose();
      await log.list();
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  test("NB1/NB2/NB3: slow getProviderMeta does not clobber newer mid-TTL API key detection, unauthenticated metered slot is not ready, and unisolated custom profile inherits detection", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-nb123-"));
    try {
      const paseoHome = join(dir, ".paseo");
      let clock = NOW;
      await writeJsonFile(join(dir, ".codex", "auth.json"), {
        auth_mode: "chatgpt",
        OPENAI_API_KEY: null,
        tokens: makeChatgptTokens("acct-nb1"),
      });
      await writeJsonFile(join(paseoHome, "config.json"), {
        agents: {
          providers: {
            "codex-unisolated": { extends: "codex", enabled: true },
          },
        },
      });

      // NB2: deriveAccountLifecycleState must not mark unauthenticated metered slot as authenticated_ready
      expect(
        deriveAccountLifecycleState({
          enabled: true,
          authStatus: "unauthenticated",
          hasApiKeyEnv: true,
          billingMode: "metered",
          isCustomProfile: false,
          hostAvailable: true,
        }),
      ).toBe("created_unauthenticated");

      let releaseMetaRead!: () => void;
      let holdMetaRead = false;
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => clock,
        readProviderMetaResult: async () => {
          if (holdMetaRead) {
            await new Promise<void>((resolve) => {
              releaseMetaRead = resolve;
            });
          }
          return readHostProviderMetaResult({ paseoHome, homeOverride: dir });
        },
        probeUsage: async () => [makeStaleCodexSubscriptionReport(false)],
        probeExtendedProfiles: async () => [],
      });

      const paseo = makeMockPaseo(["codex", "codex-unisolated"]);
      await cache.getHostProviders(paseo);
      await cache.getProviderMeta(true);
      await cache.refreshUsage(paseo, { forceRefresh: true });

      // Start slow getProviderMeta(true) before switching auth.json
      holdMetaRead = true;
      const slowMetaPromise = cache.getProviderMeta(true);
      await new Promise((resolve) => setTimeout(resolve, 10));

      // Switch ~/.codex/auth.json to API key and detect via refreshDefaultHomeApiKeys
      clock += 65_000;
      await writeJsonFile(join(dir, ".codex", "auth.json"), {
        OPENAI_API_KEY: SYNTHETIC_CODEX_KEY,
      });
      await cache.refreshDefaultHomeApiKeys();
      expect(cache.peekProviderMeta().find((m) => m.id === "codex")?.billingMode).toBe("metered");
      expect(cache.peekProviderMeta().find((m) => m.id === "codex-unisolated")?.billingMode).toBe(
        "metered",
      );

      // Release older slow getProviderMeta(true) -> must NOT clobber newer metered detection
      releaseMetaRead();
      holdMetaRead = false;
      await slowMetaPromise;
      expect(cache.peekProviderMeta().find((m) => m.id === "codex")?.billingMode).toBe("metered");
      expect(cache.peekProviderMeta().find((m) => m.id === "codex-unisolated")?.billingMode).toBe(
        "metered",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("CL-2: directory-level symlinks fail closed in inspect*IsolatedHome, read*HomeIdentity, and readHostProviderMetaResult", async () => {
    const fakeHome = await mkdtemp(join(tmpdir(), "sr-cl2-dirsym-"));
    try {
      const defaultCodex = join(fakeHome, ".codex");
      const defaultClaude = join(fakeHome, ".claude");
      await writeJsonFile(join(defaultCodex, "auth.json"), {
        auth_mode: "chatgpt",
        tokens: makeChatgptTokens("acct-default-codex"),
      });
      await writeJsonFile(join(defaultClaude, ".credentials.json"), {
        claudeAiOauth: { accessToken: "tok-default-claude" },
      });
      await writeJsonFile(join(defaultClaude, ".claude.json"), {
        oauthAccount: { accountUuid: "uuid-1", organizationUuid: "org-1", emailAddress: SYNTHETIC_MAIL_A },
      });

      const codexParent = join(fakeHome, ".ai-accounts", "codex");
      const claudeParent = join(fakeHome, ".ai-accounts", "claude");
      await mkdir(codexParent, { recursive: true, mode: 0o700 });
      await mkdir(claudeParent, { recursive: true, mode: 0o700 });
      const codexSymDir = join(codexParent, "sym");
      const claudeSymDir = join(claudeParent, "sym");
      await symlink(defaultCodex, codexSymDir);
      await symlink(defaultClaude, claudeSymDir);

      // Real isolated directory positive controls
      const realCodexDir = join(codexParent, "real");
      const realClaudeDir = join(claudeParent, "real");
      await writeJsonFile(join(realCodexDir, "auth.json"), {
        auth_mode: "chatgpt",
        tokens: makeChatgptTokens("acct-real-codex"),
      });
      await writeJsonFile(join(realClaudeDir, ".credentials.json"), {
        claudeAiOauth: { accessToken: "tok-real-claude" },
      });
      await writeJsonFile(join(realClaudeDir, ".claude.json"), {
        oauthAccount: { accountUuid: "uuid-real", organizationUuid: "org-real", emailAddress: SYNTHETIC_MAIL_A },
      });

      // Directory-level symlinks MUST fail closed (unsafePath: true / null / unauthenticated)
      expect(await inspectCodexIsolatedHome(codexSymDir, { homeOverride: fakeHome })).toMatchObject({
        unsafePath: true,
        authStatus: "unauthenticated",
        hasApiKey: false,
      });
      expect(await readCodexHomeIdentity(codexSymDir, { homeOverride: fakeHome })).toBeNull();
      expect(
        await inspectClaudeIsolatedHome(claudeSymDir, { platform: "linux", homeOverride: fakeHome }),
      ).toMatchObject({
        unsafePath: true,
        authStatus: "unauthenticated",
        hasApiKey: false,
      });
      expect(
        await readClaudeHomeIdentity(claudeSymDir, { isDefaultHome: false, homeOverride: fakeHome }),
      ).toBeNull();

      // Positive controls: real private 0700 isolated directories pass cleanly
      expect(await inspectCodexIsolatedHome(realCodexDir, { homeOverride: fakeHome })).toMatchObject({
        unsafePath: false,
        authStatus: "authenticated",
      });
      expect(await readCodexHomeIdentity(realCodexDir, { homeOverride: fakeHome })).toMatchObject({
        accountId: "acct-real-codex",
        isApiKey: false,
      });
      expect(
        await inspectClaudeIsolatedHome(realClaudeDir, { platform: "linux", homeOverride: fakeHome }),
      ).toMatchObject({
        unsafePath: false,
        authStatus: "authenticated",
      });
      expect(
        await readClaudeHomeIdentity(realClaudeDir, { isDefaultHome: false, homeOverride: fakeHome }),
      ).toMatchObject({
        accountId: "uuid-real.org-real",
        isApiKey: false,
      });

      // End-to-end meta read must mark symlinked slots unauthenticated and real slots authenticated
      const paseoHome = join(fakeHome, ".paseo");
      await writeJsonFile(join(paseoHome, "config.json"), {
        agents: {
          providers: {
            "codex-sym": { extends: "codex", enabled: true, env: { CODEX_HOME: codexSymDir } },
            "codex-real": { extends: "codex", enabled: true, env: { CODEX_HOME: realCodexDir } },
            "claude-sym": { extends: "claude", enabled: true, env: { CLAUDE_CONFIG_DIR: claudeSymDir } },
            "claude-real": { extends: "claude", enabled: true, env: { CLAUDE_CONFIG_DIR: realClaudeDir } },
          },
        },
      });
      const metaRes = await readHostProviderMetaResult({ paseoHome, homeOverride: fakeHome, platform: "linux" });
      expect(metaRes.meta.find((m) => m.id === "codex-sym")?.authStatus).toBe("unauthenticated");
      expect(metaRes.meta.find((m) => m.id === "codex-real")?.authStatus).toBe("authenticated");
      expect(metaRes.meta.find((m) => m.id === "claude-sym")?.authStatus).toBe("unauthenticated");
      expect(metaRes.meta.find((m) => m.id === "claude-real")?.authStatus).toBe("authenticated");
    } finally {
      await rm(fakeHome, { recursive: true, force: true });
    }
  });
});
