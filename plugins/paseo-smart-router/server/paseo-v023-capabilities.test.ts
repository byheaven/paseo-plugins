import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SMART_ROUTER_CONFIG, parseSmartRouterConfig } from "../shared/settings";
import { isCreditsBurnReportFresh, resolveSmartRoute } from "../shared/routing-engine";
import { AccountLoginManager } from "./account-login";
import { ClaudeBypassRemovalCoordinator } from "./claude-bypass-removal";
import { buildAgyProbeEnv, parseAntigravityUsagePayload } from "./engine-profile-probes";
import { resolveProviderInstanceConfig, verifyExistingPrivateDirNoSymlink } from "./isolated-home-guard";
import { readHostProviderMetaResult } from "./provider-profile-store";
import { enforceStrictNoCreditsBurnAtOpen } from "./route-hook";
import { parseUsageEntriesForTest, SmartRouterUsageCache } from "./usage-cache";

const NOW = Date.parse("2026-12-29T04:00:00.000Z");
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
});

describe("Paseo v0.23.0 Slice 1a: Antigravity usage clamping & auto-update guard", () => {
  test("clamps remaining_fraction > 1 to 100% remaining / 0% used while rejecting negative values", () => {
    const validOver = parseAntigravityUsagePayload({
      status: "SUCCESS",
      num_turns: 0,
      command: {
        name: "usage",
        data: {
          groups: [
            {
              buckets: [
                {
                  id: "gemini-weekly",
                  window: "weekly",
                  remaining_fraction: 1.25,
                  reset_time: "2027-01-04T00:00:00Z",
                },
                {
                  id: "gemini-5h",
                  window: "5h",
                  remaining_fraction: 1.05,
                  reset_time: "2026-12-29T08:00:00Z",
                },
              ],
            },
          ],
        },
      },
    });
    expect(validOver.windows).toHaveLength(2);
    expect(validOver.windows[0]).toMatchObject({ id: "gemini-weekly", remainingPct: 100, usedPct: 0 });
    expect(validOver.windows[1]).toMatchObject({ id: "gemini-5h", remainingPct: 100, usedPct: 0 });

    const invalidNeg = parseAntigravityUsagePayload({
      status: "SUCCESS",
      num_turns: 0,
      command: {
        name: "usage",
        data: {
          groups: [
            {
              buckets: [
                { id: "gemini-weekly", window: "weekly", remaining_fraction: -0.1, reset_time: null },
                { id: "gemini-5h", window: "5h", remaining_fraction: 0.5, reset_time: null },
              ],
            },
          ],
        },
      },
    });
    expect(invalidNeg.windows).toEqual([]);
  });

  test("sets AGY_CLI_DISABLE_AUTO_UPDATE=true in agy probe env", async () => {
    const dir = await makeTempDir("agy-env-");
    const env = await buildAgyProbeEnv(dir, true);
    expect(env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
  });
});

describe("Paseo v0.23.0 Slice 1b + H3/H4: native instanceSettings compatibility & precedence", () => {
  test("resolves managed & custom dirs, api_key, oauth_token, precedence over parent env, and empty-env fail-closed", async () => {
    const home = await makeTempDir("v023-inst-");
    const paseoHome = join(home, ".paseo");
    const managedCodex = join(paseoHome, "providers", "codex-managed");
    const parentCodex = join(home, ".ai-accounts", "codex", "parent-dir");
    const customCodex = join(home, ".ai-accounts", "codex", "custom-dir");
    const ownEnvCodex = join(home, ".ai-accounts", "codex", "own-env-dir");
    const claudeOauthDir = join(home, ".ai-accounts", "claude", "oauth-slot");
    const forbiddenPaseoSibling = join(paseoHome, "other-dir");

    for (const dir of [
      paseoHome,
      join(paseoHome, "providers"),
      managedCodex,
      parentCodex,
      customCodex,
      ownEnvCodex,
      claudeOauthDir,
      forbiddenPaseoSibling,
    ]) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await chmod(dir, 0o700);
    }

    await writeFile(join(managedCodex, "auth.json"), JSON.stringify({ tokens: { account_id: "acct-managed" } }));
    await writeFile(join(customCodex, "auth.json"), JSON.stringify({ tokens: { account_id: "acct-custom" } }));
    await writeFile(join(ownEnvCodex, "auth.json"), JSON.stringify({ tokens: { account_id: "acct-own-env" } }));
    await writeFile(
      join(claudeOauthDir, ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "tok-a" } }),
    );
    await writeFile(
      join(claudeOauthDir, ".claude.json"),
      JSON.stringify({ oauthAccount: { accountUuid: "cli-user", organizationUuid: "org-a", emailAddress: "cli@example.com" } }),
    );

    await writeFile(
      join(paseoHome, "config.json"),
      JSON.stringify({
        agents: {
          providers: {
            codex: { enabled: true, env: { CODEX_HOME: parentCodex } },
            "codex-managed": {
              extends: "codex",
              label: "Managed",
              enabled: true,
              instanceSettings: { codexHome: { mode: "managed" }, credentialSource: "cli_login" },
            },
            "codex-custom": {
              extends: "codex",
              label: "Custom",
              enabled: true,
              instanceSettings: {
                codexHome: { mode: "custom", path: customCodex },
                credentialSource: "cli_login",
              },
            },
            "codex-own-env": {
              extends: "codex",
              label: "Own Env Wins",
              enabled: true,
              env: { CODEX_HOME: ownEnvCodex },
              instanceSettings: { codexHome: { mode: "custom", path: customCodex } },
            },
            "codex-empty-env": {
              extends: "codex",
              label: "Empty Env Fail Closed",
              enabled: true,
              env: { CODEX_HOME: "" },
              instanceSettings: { codexHome: { mode: "managed" } },
            },
            "codex-native-api": {
              extends: "codex",
              label: "Native API Key",
              enabled: true,
              instanceSettings: {
                codexHome: { mode: "custom", path: customCodex },
                credentialSource: "api_key",
                baseUrl: "https://api.vendor.example/v1",
              },
            },
            "claude-oauth-token": {
              extends: "claude",
              label: "OAuth Token",
              enabled: true,
              instanceSettings: {
                configDir: { mode: "custom", path: claudeOauthDir },
                credentialSource: "oauth_token",
              },
            },
          },
        },
      }),
    );

    const { meta, readError } = await readHostProviderMetaResult({ paseoHome, homeOverride: home });
    expect(readError).toBe(false);
    const byId = new Map(meta.map((m) => [m.id, m]));

    // Managed dir beats parent env.CODEX_HOME (H3) and passes strict managed-dir check while other ~/.paseo paths stay forbidden.
    expect(byId.get("codex-managed")).toMatchObject({
      isolatedHomePath: managedCodex,
      authStatus: "authenticated",
      billingMode: "subscription",
    });
    expect(await verifyExistingPrivateDirNoSymlink(forbiddenPaseoSibling, home)).toBe(false);

    // Custom dir beats parent env.CODEX_HOME (H3).
    expect(byId.get("codex-custom")).toMatchObject({
      isolatedHomePath: customCodex,
      authStatus: "authenticated",
    });

    // Own env beats instanceSettings (H3).
    expect(byId.get("codex-own-env")).toMatchObject({
      isolatedHomePath: ownEnvCodex,
      authStatus: "authenticated",
    });

    // Empty own env with configured dir fails closed (H3).
    expect(byId.get("codex-empty-env")).toMatchObject({
      isolatedHomePath: null,
      authStatus: "unauthenticated",
    });

    // Native api_key marks slot metered even when auth.json on disk is ChatGPT login.
    expect(byId.get("codex-native-api")).toMatchObject({
      billingMode: "metered",
      hasApiKeyEnv: true,
      baseUrlHost: "api.vendor.example",
    });

    // Native Claude oauth_token never inherits disk CLI-login authStatus (H4).
    expect(byId.get("claude-oauth-token")).toMatchObject({
      authStatus: "unknown",
      billingMode: "subscription",
    });
  });

  test("ClaudeBypassRemovalCoordinator inspects child instanceSettings.configDir when parent sets env.CLAUDE_CONFIG_DIR (H3)", async () => {
    const home = await makeTempDir("v023-claude-bypass-");
    const paseoHome = join(home, ".paseo");
    const parentDir = join(home, ".ai-accounts", "claude", "parent");
    const childDir = join(home, ".ai-accounts", "claude", "child");
    const workspaceDir = join(home, "ws");
    for (const d of [paseoHome, parentDir, childDir, workspaceDir]) {
      await mkdir(d, { recursive: true, mode: 0o700 });
    }
    // Parent dir is clean; first verify clean child dir allows compound bypass, then add
    // permissions.ask strictly in child instanceSettings.configDir and verify it flips to passthrough (H3).
    await writeFile(join(parentDir, "settings.json"), JSON.stringify({}));
    await writeFile(join(childDir, "settings.json"), JSON.stringify({}));
    await writeFile(
      join(paseoHome, "config.json"),
      JSON.stringify({
        agents: {
          providers: {
            claude: { enabled: true, env: { CLAUDE_CONFIG_DIR: parentDir } },
            "claude-work": {
              extends: "claude",
              label: "Work",
              enabled: true,
              instanceSettings: { configDir: { mode: "custom", path: childDir } },
            },
          },
        },
      }),
    );

    const cfg = parseSmartRouterConfig({ policy: { claudeBypassCompoundRemoval: true } });
    const coord = new ClaudeBypassRemovalCoordinator({
      getConfig: () => cfg,
      homeDir: home,
      paseoHome,
      managedSettingsPath: join(home, "missing-managed.json"),
    });
    coord.onOpenBefore({ agentId: "ag-1", env: {} });
    const liveAgent = {
      id: "ag-1",
      provider: "claude-work",
      cwd: workspaceDir,
      status: "running",
      currentModeId: "bypassPermissions",
      labels: {},
      metadata: {},
      pendingPermissions: [
        {
          id: "req-1",
          kind: "tool",
          name: "Bash",
          description:
            "Dangerous rm operation on '../probe/*': Claude Code can't follow the directory changes in this command, so it can't tell what that would remove",
          input: { command: "cd /tmp/demo/src && rm ../probe/*; ls -la ../probe" },
        },
      ],
    };
    const fakePaseo = {
      agents: { ref: () => ({ refresh: async () => ({ agent: liveAgent }) }) },
    } as never;
    const allowed = await coord.onPermissionBefore(
      { agent: liveAgent as never, request: liveAgent.pendingPermissions[0] as never },
      fakePaseo,
    );
    expect(allowed).toEqual({ type: "allow" });

    await writeFile(join(childDir, "settings.json"), JSON.stringify({ permissions: { ask: ["Bash(rm:*)"] } }));
    const blocked = await coord.onPermissionBefore(
      { agent: liveAgent as never, request: liveAgent.pendingPermissions[0] as never },
      fakePaseo,
    );
    expect(blocked).toEqual({ type: "passthrough" });
    coord.dispose();
  });
});

describe("Paseo v0.23.0 Slice 2 + C1/C2/H1/H2: providerInstances attribution & billing guardrails", () => {
  test("C1: shared-login providerInstances quarantines entire report when ANY listed instance conflicts on disk", async () => {
    const home = await makeTempDir("v023-c1-");
    const dirA = join(home, ".ai-accounts", "codex", "slot-a");
    const dirB = join(home, ".ai-accounts", "codex", "slot-b");
    for (const d of [dirA, dirB]) {
      await mkdir(d, { recursive: true, mode: 0o700 });
      await chmod(d, 0o700);
    }
    // Slot A switched to acct-Y on disk, while Slot B still holds acct-X.
    // Paseo hasn't re-discovered yet and returns codex:acct-X with providerInstances [codex-a, codex-b] carrying acct-Y's quota.
    await writeFile(join(dirA, "auth.json"), JSON.stringify({ tokens: { account_id: "acct-y" } }));
    await writeFile(join(dirB, "auth.json"), JSON.stringify({ tokens: { account_id: "acct-x" } }));

    const cache = new SmartRouterUsageCache({
      statePath: join(home, "router-state.json"),
      homeOverride: home,
      now: () => NOW,
      readDisabledProviders: async () => new Set(),
      readProviderMetaResult: async () => ({
        readError: false,
        meta: [
          {
            id: "codex-a",
            label: "A",
            extendsProvider: "codex",
            baseFamily: "codex",
            enabled: true,
            isCustomProfile: true,
            billingMode: "subscription",
            hasApiKeyEnv: false,
            baseUrlHost: null,
            isolatedHomePath: dirA,
            authStatus: "authenticated",
            accountLabel: null,
          },
          {
            id: "codex-b",
            label: "B",
            extendsProvider: "codex",
            baseFamily: "codex",
            enabled: true,
            isCustomProfile: true,
            billingMode: "subscription",
            hasApiKeyEnv: false,
            baseUrlHost: null,
            isolatedHomePath: dirB,
            authStatus: "authenticated",
            accountLabel: null,
          },
        ],
      }),
      probeUsage: async () =>
        parseUsageEntriesForTest([
          {
            id: "codex:acct-x",
            sourceId: "codex",
            providerInstances: [{ id: "codex-a" }, { id: "codex-b" }],
            report: {
              status: "available",
              planLabel: "Pro",
              observedAt: new Date(NOW - 5_000).toISOString(),
              windows: [
                { id: "weekly", label: "Weekly", usedPct: 5, remainingPct: 95, resetsAt: null, durationSeconds: 604800 },
                { id: "five_hour", label: "5h", usedPct: 5, remainingPct: 95, resetsAt: null, durationSeconds: 18000 },
              ],
              balances: [{ id: "credits", label: "Credits", remaining: 0, unit: "credits" }],
            },
          },
        ])!,
    });

    try {
      const reports = await cache.refreshUsage(null, { forceRefresh: true });
      // NEITHER codex-a NOR codex-b may receive the tainted shared report!
      expect(reports.find((r) => r.sourceId === "codex-a")).toBeUndefined();
      expect(reports.find((r) => r.sourceId === "codex-b")).toBeUndefined();
      expect(cache.peekRevokedCreditsBurnProviders().has("codex-a")).toBe(true);

      // Once Paseo re-discovers cleanly (A=acct-y, B=acct-x), both slots receive their own attributed reports.
      await writeFile(join(dirA, "auth.json"), JSON.stringify({ tokens: { account_id: "acct-x" } }));
      const cleanReports = await cache.refreshUsage(null, { forceRefresh: true });
      expect(cleanReports.find((r) => r.sourceId === "codex-a")?.status).toBe("available");
      expect(cleanReports.find((r) => r.sourceId === "codex-b")?.status).toBe("available");
    } finally {
      cache.dispose();
    }
  });

  test("C2: native api_key hot-switch inside 5-min TTL is detected by refreshDefaultHomeApiKeys and purges subscription cache", async () => {
    const home = await makeTempDir("v023-c2-");
    const paseoHome = join(home, ".paseo");
    const slotDir = join(home, ".ai-accounts", "codex", "hot");
    for (const d of [paseoHome, slotDir]) {
      await mkdir(d, { recursive: true, mode: 0o700 });
      await chmod(d, 0o700);
    }
    await writeFile(join(slotDir, "auth.json"), JSON.stringify({ tokens: { account_id: "acct-hot" } }));
    const writeCfg = (credentialSource: "cli_login" | "api_key") =>
      writeFile(
        join(paseoHome, "config.json"),
        JSON.stringify({
          agents: {
            providers: {
              "codex-hot": {
                extends: "codex",
                label: "Hot",
                enabled: true,
                instanceSettings: {
                  codexHome: { mode: "custom", path: slotDir },
                  credentialSource,
                },
              },
            },
          },
        }),
      );

    await writeCfg("cli_login");
    const cache = new SmartRouterUsageCache({
      statePath: join(home, "router-state.json"),
      homeOverride: home,
      now: () => NOW,
      readDisabledProviders: async () => new Set(),
      readProviderMetaResult: () => readHostProviderMetaResult({ paseoHome, homeOverride: home }),
      probeUsage: async () =>
        parseUsageEntriesForTest([
          {
            id: "codex:acct-hot",
            sourceId: "codex",
            providerInstances: [{ id: "codex-hot" }],
            report: {
              status: "available",
              planLabel: "Pro",
              observedAt: new Date(NOW - 5_000).toISOString(),
              windows: [
                { id: "weekly", label: "Weekly", usedPct: 10, remainingPct: 90, resetsAt: null, durationSeconds: 604800 },
                { id: "five_hour", label: "5h", usedPct: 10, remainingPct: 90, resetsAt: null, durationSeconds: 18000 },
              ],
              balances: [{ id: "credits", label: "Credits", remaining: 0, unit: "credits" }],
            },
          },
        ])!,
    });

    try {
      await cache.refreshUsage(null, { forceRefresh: true });
      expect(cache.peekProviderMeta().find((m) => m.id === "codex-hot")?.billingMode).toBe("subscription");
      expect(cache.peekReports().find((r) => r.sourceId === "codex-hot")?.status).toBe("available");

      // User hot-switches to native api_key in Paseo config while leaving auth.json intact on disk.
      await writeCfg("api_key");
      await cache.refreshDefaultHomeApiKeys({ creditsProviders: ["codex-hot"] });

      expect(cache.peekProviderMeta().find((m) => m.id === "codex-hot")).toMatchObject({
        billingMode: "metered",
        hasApiKeyEnv: true,
      });
      expect(cache.peekReports().find((r) => r.sourceId === "codex-hot")).toBeUndefined();
      expect(cache.peekLatestEvidence("codex-hot")).toBeUndefined();
    } finally {
      cache.dispose();
    }
  });

  test("H1: window-only successfulAt bumps and refreshDeferred cannot extend stale Codex credits or clear Claude extra_usage lock", async () => {
    const home = await makeTempDir("v023-h1-");
    const codexDir = join(home, ".codex");
    await mkdir(codexDir, { recursive: true, mode: 0o700 });
    await writeFile(join(codexDir, "auth.json"), JSON.stringify({ tokens: { account_id: "acct-h1" } }));

    // 1) Deferred refresh on Codex credits marks creditsObservedAt=null -> never authorizes burn.
    const deferredCodex = parseUsageEntriesForTest([
      {
        id: "codex:acct-h1",
        sourceId: "codex",
        refreshDeferred: { reason: "rate_limited", retryAt: new Date(NOW + 60_000).toISOString() },
        successfulAt: new Date(NOW).toISOString(),
        report: {
          status: "available",
          planLabel: "Pro",
          windows: [
            { id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: null, durationSeconds: 604800 },
            { id: "five_hour", label: "5h", usedPct: 100, remainingPct: 0, resetsAt: null, durationSeconds: 18000 },
          ],
          balances: [{ id: "credits", label: "Credits", remaining: 75, unit: "credits" }],
        },
      },
    ])![0]!;
    expect(isCreditsBurnReportFresh({ report: deferredCodex, nowMs: NOW, creditsBurnStale: false })).toBe(false);

    // 2) T0 positive credits=75 -> T0+70s window-only merge bumps successfulAt=NOW while keeping credits=75
    // -> anchored creditsObservedAt stays T0 (stale!) and failed forceRefresh probe marks creditsObservedAt=null.
    let clock = NOW;
    let extrasOk = true;
    const codexCache = new SmartRouterUsageCache({
      statePath: join(home, "codex-state.json"),
      homeOverride: home,
      now: () => clock,
      readDisabledProviders: async () => new Set(),
      readProviderMetaResult: async () => ({ readError: false, meta: [] }),
      probeUsage: async () =>
        parseUsageEntriesForTest([
          {
            id: "codex:acct-h1",
            sourceId: "codex",
            providerInstances: [{ id: "codex" }],
            successfulAt: new Date(clock).toISOString(),
            report: {
              status: "available",
              planLabel: "Pro",
              windows: [
                { id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: null, durationSeconds: 604800 },
                { id: "five_hour", label: "5h", usedPct: 100, remainingPct: 0, resetsAt: null, durationSeconds: 18000 },
              ],
              balances: [{ id: "credits", label: "Credits", remaining: 75, unit: "credits" }],
            },
          },
        ])!,
      probeCodexExtras: async () =>
        extrasOk
          ? [
              {
                sourceId: "codex",
                status: "available",
                authStatus: "authenticated",
                accountId: "acct-h1",
                resetCredits: null,
                additionalWindows: [],
                creditsState: "positive",
                creditsRemaining: 75,
                observedAt: new Date(clock).toISOString(),
              },
            ]
          : [
              {
                sourceId: "codex",
                status: "error",
                authStatus: "unknown",
                accountId: null,
                resetCredits: null,
                additionalWindows: [],
                creditsState: "absent",
                creditsRemaining: null,
                observedAt: null,
              },
            ],
    });
    const burnCfg = {
      ...DEFAULT_SMART_ROUTER_CONFIG,
      providerControls: { codex: { paused: false, billingMode: "auto" as const, allowCreditsBurn: true } },
    };
    const codexRoute = {
      id: "coding",
      label: "Coding",
      strategy: "priority" as const,
      candidates: [{ provider: "codex", model: "gpt-5.4", tier: "primary" as const, enabled: true }],
    };
    try {
      // T0: live probe confirms 75 credits -> fresh & burnable.
      const r0 = await codexCache.refreshUsage(null, { forceRefresh: true });
      expect(isCreditsBurnReportFresh({ report: r0[0], nowMs: clock, creditsBurnStale: false })).toBe(true);

      // T0+70s: Paseo pushes window-only merge (successfulAt=T70, stale balance=75) while direct probe fails.
      extrasOk = false;
      clock = NOW + 70_000;
      const rNonForce = await codexCache.refreshUsage(null, { forceRefresh: false });
      await codexCache.waitForCodexExtras();
      expect(isCreditsBurnReportFresh({ report: rNonForce[0], nowMs: clock, creditsBurnStale: false })).toBe(false);

      // T0+70s: forceRefresh runs while direct probe FAILS -> creditsObservedAt=null -> burn denied!
      const rFailedForce = await codexCache.refreshUsage(null, { forceRefresh: true });
      expect(isCreditsBurnReportFresh({ report: rFailedForce[0], nowMs: clock, creditsBurnStale: false })).toBe(false);
      const resolved = resolveSmartRoute({
        route: codexRoute,
        policy: burnCfg.policy,
        reports: rFailedForce,
        availableProviders: new Set(["codex"]),
        providerControls: burnCfg.providerControls,
        nowMs: clock,
        creditsBurnStale: false,
      });
      expect(resolved.evaluations.find((e) => e.candidate.provider === "codex")?.usingCreditsBurn).toBeFalsy();

      // Finding 5 reverse: background re-confirmation of the SAME 75 balance updates fingerprint & restores freshness!
      extrasOk = true;
      clock = NOW + 140_000;
      await codexCache.refreshUsage(null, { forceRefresh: false });
      await codexCache.waitForCodexExtras();
      const recovered = codexCache.peekReports().find((r) => r.sourceId === "codex");
      expect(isCreditsBurnReportFresh({ report: recovered, nowMs: clock, creditsBurnStale: false })).toBe(true);
    } finally {
      codexCache.dispose();
    }

    // 3) Claude refreshDeferred with extra_usage=Disabled cannot clear knownProtectedProviders.
    await writeFile(
      join(home, ".claude.json"),
      JSON.stringify({
        oauthAccount: {
          accountUuid: "sub",
          organizationUuid: "org",
          billingType: "stripe_subscription",
          hasExtraUsageEnabled: false,
        },
      }),
    );
    let entries: unknown[] = [
      {
        id: "claude:sub.org",
        sourceId: "claude",
        successfulAt: new Date(NOW).toISOString(),
        report: {
          status: "available",
          planLabel: "Max",
          details: [{ id: "extra_usage", value: "Enabled" }],
          windows: [
            { id: "weekly", label: "Weekly", usedPct: 10, remainingPct: 90, resetsAt: null, durationSeconds: 604800 },
          ],
        },
      },
    ];
    const claudeCache = new SmartRouterUsageCache({
      statePath: join(home, "claude-state.json"),
      homeOverride: home,
      now: () => NOW,
      canRecoverSubscription: () => true,
      readDisabledProviders: async () => new Set(),
      readProviderMetaResult: async () => ({ readError: false, meta: [] }),
      probeUsage: async () => parseUsageEntriesForTest(entries)!,
    });
    try {
      await claudeCache.refreshUsage(null, { forceRefresh: true });
      expect(claudeCache.peekKnownProtectedProviders().has("claude")).toBe(true);

      entries = [
        {
          id: "claude:sub.org",
          sourceId: "claude",
          refreshDeferred: true,
          successfulAt: new Date(NOW).toISOString(),
          report: {
            status: "available",
            planLabel: "Max",
            details: [{ id: "extra_usage", value: "Disabled" }],
            windows: [
              { id: "weekly", label: "Weekly", usedPct: 12, remainingPct: 88, resetsAt: null, durationSeconds: 604800 },
            ],
          },
        },
      ];
      await claudeCache.refreshUsage(null, { forceRefresh: true });
      expect(claudeCache.peekKnownProtectedProviders().has("claude")).toBe(true);

      entries = [
        {
          id: "claude:sub.org",
          sourceId: "claude",
          successfulAt: new Date(NOW).toISOString(),
          report: {
            status: "available",
            planLabel: "Max",
            details: [{ id: "extra_usage", value: "Disabled" }],
            windows: [
              { id: "weekly", label: "Weekly", usedPct: 12, remainingPct: 88, resetsAt: null, durationSeconds: 604800 },
            ],
          },
        },
      ];
      await claudeCache.refreshUsage(null, { forceRefresh: true });
      expect(claudeCache.peekKnownProtectedProviders().has("claude")).toBe(false);
    } finally {
      claudeCache.dispose();
    }
  });

  test("H4: Claude oauth_token blocks strict subscription authorization even when disk holds CLI login", async () => {
    const home = await makeTempDir("v023-h4-");
    const paseoHome = join(home, ".paseo");
    const slotDir = join(home, ".ai-accounts", "claude", "tok");
    for (const d of [paseoHome, slotDir]) {
      await mkdir(d, { recursive: true, mode: 0o700 });
      await chmod(d, 0o700);
    }
    await writeFile(
      join(slotDir, ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "tok-a" } }),
    );
    await writeFile(
      join(slotDir, ".claude.json"),
      JSON.stringify({ oauthAccount: { accountUuid: "a", organizationUuid: "org", billingType: "stripe_subscription", hasExtraUsageEnabled: false } }),
    );
    await writeFile(
      join(paseoHome, "config.json"),
      JSON.stringify({
        agents: {
          providers: {
            "claude-tok": {
              extends: "claude",
              label: "Token Slot",
              enabled: true,
              instanceSettings: {
                configDir: { mode: "custom", path: slotDir },
                credentialSource: "oauth_token",
              },
            },
          },
        },
      }),
    );

    const cache = new SmartRouterUsageCache({
      statePath: join(home, "router-state.json"),
      homeOverride: home,
      now: () => NOW,
      readDisabledProviders: async () => new Set(),
      readProviderMetaResult: () => readHostProviderMetaResult({ paseoHome, homeOverride: home }),
      probeUsage: async () =>
        parseUsageEntriesForTest([
          {
            id: "claude:a.org",
            sourceId: "claude",
            report: {
              status: "available",
              planLabel: "Max",
              observedAt: new Date(NOW - 5_000).toISOString(),
              windows: [
                { id: "weekly", label: "Weekly", usedPct: 10, remainingPct: 90, resetsAt: null, durationSeconds: 604800 },
              ],
            },
          },
        ])!,
    });
    try {
      await cache.refreshUsage(null, { forceRefresh: true });
      // Must NOT inherit disk CLI login `a.org` or receive its usage report!
      expect(cache.getStableAccountKey("claude-tok")).toBeNull();
      expect(cache.peekReports().find((r) => r.sourceId === "claude-tok")).toBeUndefined();
      await expect(
        enforceStrictNoCreditsBurnAtOpen(
          {
            provider: "claude-tok",
            purpose: "interactive",
            env: {},
            metadata: {},
            labels: { "smart-router.no-credits-burn": "true" },
          },
          { paseo: {} as never, usageCache: cache, getConfig: () => parseSmartRouterConfig({}), now: () => NOW },
        ),
      ).rejects.toThrow();
    } finally {
      cache.dispose();
    }

    // AccountLoginManager must also reject in-plugin CLI login on oauth_token slots (H4).
    const prevPaseoHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = paseoHome;
    let spawned = false;
    const loginMgr = new AccountLoginManager({
      spawnCli: () => {
        spawned = true;
        throw new Error("should not spawn");
      },
    });
    try {
      await expect(loginMgr.start("claude-tok")).rejects.toThrow(/OAuth Token/);
      expect(spawned).toBe(false);
    } finally {
      loginMgr.dispose();
      if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevPaseoHome;
    }
  });

  test("H1+H2: probeCodexExtras unknown credits latches protection and zero veto survives stale Paseo balances + failed probes", async () => {
    const home = await makeTempDir("v023-h2-");
    const codexDir = join(home, ".codex");
    await mkdir(codexDir, { recursive: true, mode: 0o700 });
    await writeFile(join(codexDir, "auth.json"), JSON.stringify({ tokens: { account_id: "acct-h2" } }));

    let extrasResult: Array<{
      sourceId: string;
      status: "available" | "error";
      authStatus: "authenticated" | "unknown";
      accountId: string | null;
      resetCredits: null;
      additionalWindows: [];
      creditsState: "unknown" | "zero" | "positive" | "absent";
      creditsRemaining: number | null;
      observedAt: string | null;
    }> = [
      {
        sourceId: "codex",
        status: "available",
        authStatus: "authenticated",
        accountId: "acct-h2",
        resetCredits: null,
        additionalWindows: [],
        creditsState: "unknown",
        creditsRemaining: null,
        observedAt: new Date(NOW).toISOString(),
      },
    ];
    let paseoBalances: Array<{ id: string; label: string; remaining: number; unit: string }> = [];

    const cache = new SmartRouterUsageCache({
      statePath: join(home, "router-state.json"),
      homeOverride: home,
      now: () => NOW,
      readDisabledProviders: async () => new Set(),
      readProviderMetaResult: async () => ({ readError: false, meta: [] }),
      probeUsage: async () =>
        parseUsageEntriesForTest([
          {
            id: "codex:acct-h2",
            sourceId: "codex",
            providerInstances: [{ id: "codex" }],
            report: {
              status: "available",
              planLabel: "Pro",
              observedAt: new Date(NOW - 2_000).toISOString(),
              windows: [
                { id: "weekly", label: "Weekly", usedPct: 20, remainingPct: 80, resetsAt: null, durationSeconds: 604800 },
                { id: "five_hour", label: "5h", usedPct: 10, remainingPct: 90, resetsAt: null, durationSeconds: 18000 },
              ],
              balances: paseoBalances,
            },
          },
        ])!,
      probeCodexExtras: async () => extrasResult,
    });

    try {
      // H2: Paseo omitted balances (absent), probeCodexExtras detected unknown credits -> must latch protection!
      const r1 = await cache.refreshUsage(null, { forceRefresh: true });
      expect(r1[0]?.hasUnknownCredits).toBe(true);
      expect(cache.peekKnownProtectedProviders().has("codex")).toBe(true);

      // Even if subsequent extras probe errors out while Paseo reports stale 75 credits, unknown protection holds!
      paseoBalances = [{ id: "credits", label: "Credits", remaining: 75, unit: "credits" }];
      extrasResult = [
        {
          sourceId: "codex",
          status: "error",
          authStatus: "unknown",
          accountId: null,
          resetCredits: null,
          additionalWindows: [],
          creditsState: "absent",
          creditsRemaining: null,
          observedAt: null,
        },
      ];
      const r2 = await cache.refreshUsage(null, { forceRefresh: true });
      expect(r2[0]?.hasUnknownCredits).toBe(true);
      expect(cache.peekKnownProtectedProviders().has("codex")).toBe(true);

      // H1: probeCodexExtras confirms zero credits -> overrides stale Paseo 75 down to 0 and clears protection.
      extrasResult = [
        {
          sourceId: "codex",
          status: "available",
          authStatus: "authenticated",
          accountId: "acct-h2",
          resetCredits: null,
          additionalWindows: [],
          creditsState: "zero",
          creditsRemaining: 0,
          observedAt: new Date(NOW).toISOString(),
        },
      ];
      const r3 = await cache.refreshUsage(null, { forceRefresh: true });
      expect(r3[0]?.hasUnknownCredits).toBeFalsy();
      expect(r3[0]?.balances.find((b) => b.id === "credits")?.remaining).toBe(0);
      expect(cache.peekKnownProtectedProviders().has("codex")).toBe(false);

      // Next refresh: extras probe fails while Paseo STILL sends stale 75 -> zero veto MUST persist!
      extrasResult = [
        {
          sourceId: "codex",
          status: "error",
          authStatus: "unknown",
          accountId: null,
          resetCredits: null,
          additionalWindows: [],
          creditsState: "absent",
          creditsRemaining: null,
          observedAt: null,
        },
      ];
      const r4 = await cache.refreshUsage(null, { forceRefresh: true });
      expect(r4[0]?.balances.find((b) => b.id === "credits")?.remaining).toBe(0);
    } finally {
      cache.dispose();
    }
  });

  test("M1b: post-login scheduleBackgroundRefresh discovers newly authenticated slot after Paseo discovery TTL", async () => {
    const home = await makeTempDir("v023-m1b-");
    const slotDir = join(home, ".ai-accounts", "codex", "fresh");
    await mkdir(slotDir, { recursive: true, mode: 0o700 });
    await chmod(slotDir, 0o700);
    await writeFile(join(slotDir, "auth.json"), JSON.stringify({ tokens: { account_id: "acct-fresh" } }));

    let discovered = false;
    let probeCalls = 0;
    const cache = new SmartRouterUsageCache({
      statePath: join(home, "router-state.json"),
      homeOverride: home,
      now: () => NOW,
      readDisabledProviders: async () => new Set(),
      readProviderMetaResult: async () => ({
        readError: false,
        meta: [
          {
            id: "codex-fresh",
            label: "Fresh",
            extendsProvider: "codex",
            baseFamily: "codex",
            enabled: true,
            isCustomProfile: true,
            billingMode: "subscription",
            hasApiKeyEnv: false,
            baseUrlHost: null,
            isolatedHomePath: slotDir,
            authStatus: "authenticated",
            accountLabel: null,
          },
        ],
      }),
      probeUsage: async () => {
        probeCalls += 1;
        if (!discovered) return [];
        return parseUsageEntriesForTest([
          {
            id: "codex:acct-fresh",
            sourceId: "codex",
            providerInstances: [{ id: "codex-fresh" }],
            report: {
              status: "available",
              planLabel: "Pro",
              observedAt: new Date(NOW).toISOString(),
              windows: [
                { id: "weekly", label: "Weekly", usedPct: 5, remainingPct: 95, resetsAt: null, durationSeconds: 604800 },
                { id: "five_hour", label: "5h", usedPct: 5, remainingPct: 95, resetsAt: null, durationSeconds: 18000 },
              ],
              balances: [{ id: "credits", label: "Credits", remaining: 0, unit: "credits" }],
            },
          },
        ])!;
      },
    });

    try {
      // Immediately after login, Paseo's 60s discovery cache has not picked up the new slot yet.
      const first = await cache.refreshUsage(null, { forceRefresh: true });
      expect(first.find((r) => r.sourceId === "codex-fresh")).toBeUndefined();

      // Bounded background rediscovery clears the gap once Paseo's discovery TTL expires.
      discovered = true;
      cache.scheduleBackgroundRefresh(25);
      await new Promise((r) => setTimeout(r, 80));
      expect(probeCalls).toBeGreaterThanOrEqual(2);
      expect(cache.peekReports().find((r) => r.sourceId === "codex-fresh")?.status).toBe("available");
    } finally {
      cache.dispose();
    }
  });

  test("Review settlement F1-F7: racing config fail-closed, newer positive balance protection, unowned foreign drop, discovery-gap latch, built-in oauth_token/empty-env/split-store guards, and managed+baseUrl edit", async () => {
    const home = await makeTempDir("v023-review-f17-");
    const paseoHome = join(home, ".paseo");
    const managedDir = join(paseoHome, "providers", "codex-managed-api");
    const customDir = join(home, ".ai-accounts", "codex", "custom-api");
    const storeA = join(home, ".ai-accounts", "claude", "cfg-a");
    const storeB = join(home, ".ai-accounts", "claude", "store-b");
    for (const d of [paseoHome, managedDir, customDir, storeA, storeB]) {
      await mkdir(d, { recursive: true, mode: 0o700 });
      await chmod(d, 0o700);
    }

    // F6: empty CODEX_HOME without instanceSettings and split CLAUDE_SECURESTORAGE_CONFIG_DIR both fail closed.
    const providersF6: Record<string, unknown> = {
      claude: { enabled: true, instanceSettings: { credentialSource: "oauth_token" } },
      "codex-empty": { extends: "codex", enabled: true, env: { CODEX_HOME: "" } },
      "claude-split": {
        extends: "claude",
        enabled: true,
        instanceSettings: { configDir: { mode: "custom", path: storeA } },
        env: { CLAUDE_SECURESTORAGE_CONFIG_DIR: storeB },
      },
    };
    expect(resolveProviderInstanceConfig(providersF6, "codex-empty", "codex", { paseoHome, homeOverride: home }).invalidHomeConfig).toBe(true);
    const splitRes = resolveProviderInstanceConfig(providersF6, "claude-split", "claude", { paseoHome, homeOverride: home });
    expect(splitRes.invalidHomeConfig).toBe(true);
    expect(splitRes.claudeLoginStorePath).toBe(storeB);
    // Built-in claude with oauth_token is rejected in ordinary routing (never usage_unavailable fail-open).
    await writeFile(join(paseoHome, "config.json"), JSON.stringify({ agents: { providers: providersF6 } }));
    const metaF6 = await readHostProviderMetaResult({ paseoHome, homeOverride: home });
    const claudeBuiltInRoute = resolveSmartRoute({
      route: {
        id: "r-claude",
        name: "Claude",
        strategy: "priority",
        candidates: [{ provider: "claude", model: "claude-opus-5-6", tier: "primary", enabled: true }],
      },
      policy: DEFAULT_SMART_ROUTER_CONFIG.policy,
      reports: [],
      availableProviders: new Set(["claude"]),
      providerMeta: metaF6.meta,
      nowMs: NOW,
    });
    expect(claudeBuiltInRoute.ok).toBe(false);
    expect(claudeBuiltInRoute.evaluations[0]?.status).toBe("unauthenticated");

    // F2 + F3 + F4: older direct zero cannot erase newer Paseo positive balance; unowned foreign report dropped; direct unknown latches during discovery gap.
    let clock = NOW;
    const codexHome = join(home, ".codex");
    await mkdir(codexHome, { recursive: true, mode: 0o700 });
    await writeFile(join(codexHome, "auth.json"), JSON.stringify({ tokens: { account_id: "acct-local" } }));
    let baseEntries: unknown[] = [
      {
        id: "codex:acct-local",
        sourceId: "codex",
        providerInstances: [{ id: "codex" }],
        report: {
          status: "available",
          planLabel: "Pro",
          observedAt: new Date(NOW).toISOString(),
          windows: [
            { id: "weekly", label: "Weekly", usedPct: 20, remainingPct: 80, resetsAt: null, durationSeconds: 604800 },
            { id: "five_hour", label: "5h", usedPct: 10, remainingPct: 90, resetsAt: null, durationSeconds: 18000 },
          ],
          balances: [{ id: "credits", label: "Credits", remaining: 0, unit: "credits" }],
        },
      },
    ];
    let extrasMode: "zero" | "error" | "unknown" = "zero";
    let holdMeta = false;
    let releaseMeta!: () => void;
    const cache = new SmartRouterUsageCache({
      statePath: join(home, "state-f234.json"),
      homeOverride: home,
      now: () => clock,
      readDisabledProviders: async () => new Set(),
      readProviderMetaResult: async () => {
        if (holdMeta) await new Promise<void>((r) => { releaseMeta = r; });
        return { readError: false, meta: [] };
      },
      probeUsage: async () => parseUsageEntriesForTest(baseEntries)!,
      probeCodexExtras: async () =>
        extrasMode === "zero"
          ? [{ sourceId: "codex", status: "available", authStatus: "authenticated", accountId: "acct-local", resetCredits: null, additionalWindows: [], creditsState: "zero", creditsRemaining: 0, observedAt: new Date(clock).toISOString() }]
          : extrasMode === "unknown"
            ? [{ sourceId: "codex", status: "available", authStatus: "authenticated", accountId: "acct-local", resetCredits: null, additionalWindows: [], creditsState: "unknown", creditsRemaining: null, observedAt: new Date(clock).toISOString() }]
            : [{ sourceId: "codex", status: "error", authStatus: "unknown", accountId: null, resetCredits: null, additionalWindows: [], creditsState: "absent", creditsRemaining: null, observedAt: null }],
    });
    try {
      // Seed direct zero at T0.
      await cache.refreshUsage(null, { forceRefresh: true });
      // T0+125s: newer Paseo report finds 12 credits while direct probe fails -> MUST preserve 12 (protected) & creditsObservedAt=null!
      clock = NOW + 125_000;
      extrasMode = "error";
      baseEntries = [
        {
          id: "codex:acct-local",
          sourceId: "codex",
          providerInstances: [{ id: "codex" }],
          report: {
            status: "available",
            planLabel: "Pro",
            observedAt: new Date(clock).toISOString(),
            windows: [
              { id: "weekly", label: "Weekly", usedPct: 20, remainingPct: 80, resetsAt: null, durationSeconds: 604800 },
              { id: "five_hour", label: "5h", usedPct: 10, remainingPct: 90, resetsAt: null, durationSeconds: 18000 },
            ],
            balances: [{ id: "credits", label: "Credits", remaining: 12, unit: "credits" }],
          },
        },
      ];
      const f2 = await cache.refreshUsage(null, { forceRefresh: true });
      expect(f2[0]?.balances.find((b) => b.id === "credits")?.remaining).toBe(12);
      expect(f2[0]?.creditsObservedAt).toBeNull();
      expect(cache.peekKnownCreditsProviders().has("codex")).toBe(true);

      // F4: Even with 0 Paseo reports (discovery gap), direct unknown latches knownProtectedProviders immediately.
      clock += 10_000;
      baseEntries = [];
      extrasMode = "unknown";
      await cache.refreshUsage(null, { forceRefresh: true });
      expect(cache.peekKnownProtectedProviders().has("codex")).toBe(true);

      // F1a: When getProviderMeta(true) completes within wait budget, refreshDefaultHomeApiKeys waits and verifies cleanly.
      holdMeta = true;
      const racingMetaOk = cache.getProviderMeta(true);
      await Promise.resolve();
      const checkPromise = cache.refreshDefaultHomeApiKeys({ creditsProviders: ["codex"] });
      await Promise.resolve();
      releaseMeta();
      holdMeta = false;
      const [checkAfterRelease] = await Promise.all([checkPromise, racingMetaOk]);
      expect(checkAfterRelease.verified).toBe(true);

      // F1b: When getProviderMeta(true) genuinely hangs past metaWaitTimeoutMs, refreshDefaultHomeApiKeys fails closed.
      let releaseHungMeta!: () => void;
      const hungEntered = Promise.withResolvers<void>();
      const hungCache = new SmartRouterUsageCache({
        statePath: join(home, "state-f1-hung.json"),
        homeOverride: home,
        metaWaitTimeoutMs: 35,
        now: () => clock,
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => {
          hungEntered.resolve();
          await new Promise<void>((r) => {
            releaseHungMeta = r;
          });
          return { readError: false, meta: [] };
        },
        probeUsage: async () => [],
      });
      try {
        const hungMeta = hungCache.getProviderMeta(true);
        await hungEntered.promise;
        const timedOutCheck = await hungCache.refreshDefaultHomeApiKeys({ creditsProviders: ["codex"] });
        expect(timedOutCheck.verified).toBe(false);
        releaseHungMeta();
        await hungMeta;
      } finally {
        hungCache.dispose();
      }
    } finally {
      cache.dispose();
    }

    // F3: Unowned foreign-tool report (no providerInstances) with no matching local ~/.codex/auth.json is NOT attributed to default codex.
    await rm(join(codexHome, "auth.json"));
    const foreignCache = new SmartRouterUsageCache({
      statePath: join(home, "state-f3.json"),
      homeOverride: home,
      now: () => NOW,
      readDisabledProviders: async () => new Set(),
      readProviderMetaResult: async () => ({ readError: false, meta: [] }),
      probeUsage: async () =>
        parseUsageEntriesForTest([
          {
            id: "codex:acct-opencode-foreign",
            sourceId: "codex",
            report: {
              status: "available",
              planLabel: "Pro",
              observedAt: new Date(NOW).toISOString(),
              windows: [{ id: "weekly", label: "Weekly", usedPct: 5, remainingPct: 95, resetsAt: null, durationSeconds: 604800 }],
              balances: [],
            },
          },
        ])!,
    });
    try {
      const f3 = await foreignCache.refreshUsage(null, { forceRefresh: true });
      expect(f3.find((r) => r.sourceId === "codex")).toBeUndefined();
    } finally {
      foreignCache.dispose();
    }

    // F7: Editing apiKey + baseUrl clears conflicting instanceSettings.baseUrl AND permits managed dirs.
    await writeFile(join(managedDir, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-old-1" }), { mode: 0o600 });
    await writeFile(join(customDir, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-old-2" }), { mode: 0o600 });
    await writeFile(
      join(paseoHome, "config.json"),
      JSON.stringify({
        agents: {
          providers: {
            "codex-managed-api": {
              extends: "codex",
              enabled: true,
              instanceSettings: { codexHome: { mode: "managed" }, baseUrl: "https://previous.example/v1" },
            },
            "codex-custom-api": {
              extends: "codex",
              enabled: true,
              instanceSettings: { codexHome: { mode: "custom", path: customDir }, baseUrl: "https://previous.example/v1" },
            },
          },
        },
      }),
    );
    const { manageNativeProviderProfile } = await import("./provider-profile-store");
    for (const id of ["codex-managed-api", "codex-custom-api"]) {
      const editRes = await manageNativeProviderProfile(
        { action: "edit", id, apiKey: "sk-new-rotated", baseUrl: "https://new.example/v1" },
        { paseoHome, homeOverride: home, reloadConfig: async () => ({ ok: true }) },
      );
      expect(editRes.ok).toBe(true);
    }
    const afterF7 = await readHostProviderMetaResult({ paseoHome, homeOverride: home });
    expect(afterF7.meta.find((m) => m.id === "codex-managed-api")?.baseUrlHost).toBe("new.example");
    expect(afterF7.meta.find((m) => m.id === "codex-custom-api")?.baseUrlHost).toBe("new.example");
  });
});
