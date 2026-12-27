import { describe, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
  deriveAccountLifecycleState,
  type ProviderRuntimeMeta,
} from "../shared/provider-family";
import { createSmartRouterServer } from "../index.server";
import {
  accountStateEventsSub,
  clusterStatusRpc,
  manageProviderProfileInputSchema,
  routerPreviewRpc,
  type AccountStateEvent,
} from "../shared/rpc";
import { ERROR_RETRY_METADATA_KEY } from "../shared/route-metadata";
import { parseSmartRouterConfig } from "../shared/settings";
import { resolveSmartRoute } from "../shared/routing-engine";
import type { NormalizedUsageReport } from "../shared/usage-types";
import { AccountLoginManager } from "./account-login";
import { ClusterHealthCollector } from "./cluster-health";
import { CooldownStore } from "./cooldown-store";
import { DecisionLogStore } from "./decision-log";
import {
  inspectAntigravityIsolatedHome,
  inspectClaudeIsolatedHome,
  probeExtendedProfileUsages,
  probeIsolatedClaudeAuth,
  probeIsolatedClaudeProfile,
} from "./engine-profile-probes";
import { ErrorRetryCoordinator } from "./error-retry";
import {
  discoverRetainedAccountDirs,
  manageNativeProviderProfile,
  readHostProviderMetaResult,
} from "./provider-profile-store";
import { buildRouterPreview, handleAgentCreateBefore } from "./route-hook";
import { HostStateEpochTracker } from "./state-epoch";
import { createSwitchAgentProviderTool } from "./switch-tool";
import { SmartRouterUsageCache, hasValidQuotaWindows } from "./usage-cache";

const NOW = Date.parse("2026-12-15T12:00:00Z");

class FakeChildProcess extends EventEmitter {
  pid = 88888;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    this.killed = true;
    if (this.exitCode === null) {
      this.exitCode = 143;
      this.signalCode = signal;
      this.emit("exit", 143, signal);
      this.emit("close", 143, signal);
    }
    return true;
  }

  finish(code: number): void {
    this.exitCode = code;
    this.emit("exit", code, null);
    this.emit("close", code, null);
  }
}

describe("Slice 3A Red-First behavioral acceptance tests", () => {
  test("Defect 1: host disabledFamilies blocks routing, direct creation, login, preview metadata, and cluster telemetry", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-defect1-"));
    try {
      const config = parseSmartRouterConfig({
        cluster: {
          disabledFamilies: ["claude"],
        },
        routes: [
          {
            id: "main",
            name: "Main",
            strategy: "priority",
            candidates: [
              { provider: "claude", model: "claude-opus-5-5", tier: "primary" },
              { provider: "codex", model: "gpt-6.3-astra", tier: "secondary" },
            ],
          },
        ],
      });
      expect((config.cluster as Record<string, unknown>).disabledFamilies).toEqual(["claude"]);

      const routeRes = resolveSmartRoute({
        route: config.routes[0]!,
        policy: config.policy,
        reports: [],
        availableProviders: new Set(["claude", "codex"]),
        disabledProviders: new Set(),
        nowMs: NOW,
        ...({ disabledFamilies: ["claude"] } as Record<string, unknown>),
      });
      expect(routeRes.ok).toBe(true);
      if (routeRes.ok) {
        expect(routeRes.winner.provider).toBe("codex");
      }
      expect(routeRes.evaluations[0]?.status).toBe("disabled_on_host");

      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        now: () => NOW,
        probeUsage: async () => [],
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta: [] }),
      });
      const log = new DecisionLogStore(join(dir, "decisions.json"));
      const fakePaseo = {
        providers: {
          snapshot: async () => ({
            providers: [
              { provider: "claude", label: "Claude", available: true },
              { provider: "codex", label: "Codex", available: true },
            ],
          }),
        },
      };

      // Direct creation targeting disabled family must be refused.
      await expect(
        handleAgentCreateBefore(
          {
            request: {
              config: { provider: "claude" as never, cwd: "/tmp/proj", model: "claude-opus-5-5" },
              workspaceId: "ws-1",
            },
          },
          {
            paseo: fakePaseo as never,
            getConfig: () => config,
            usageCache: cache,
            decisionLog: log,
            now: () => NOW,
          },
        ),
      ).rejects.toThrow(/禁用|disabled/i);

      // buildRouterPreview exposes disabledFamilies and does not select disabled family.
      const preview = await buildRouterPreview({
        paseo: fakePaseo as never,
        config,
        usageCache: cache,
        decisionLog: log,
        now: () => NOW,
      });
      expect((preview as Record<string, unknown>).disabledFamilies).toEqual(["claude"]);
      expect(preview.routes[0]?.winner?.provider).toBe("codex");

      // ClusterHealthCollector excludes disabled families from availableProviders/availableFamilies.
      const collector = new ClusterHealthCollector();
      const cooldownStore = new CooldownStore(join(dir, "cooldowns.json"));
      const localHealth = await collector.collectLocalHostHealth({
        paseo: {
          ...fakePaseo,
          hosts: { list: async () => ({ self: { serverId: "srv_local", label: "Local" }, hosts: [] }) },
          agents: { list: async () => ({ entries: [] }) },
        } as never,
        config,
        usageCache: cache,
        cooldownStore,
        refresh: true,
        nowMs: NOW,
      });
      expect(localHealth.availableProviders).not.toContain("claude");
      expect(localHealth.availableFamilies).not.toContain("claude");
      expect((localHealth as Record<string, unknown>).disabledFamilies).toEqual(["claude"]);

      // AccountLoginManager refuses starting login for disabled family.
      const loginMgr = new AccountLoginManager({
        ...({ getDisabledFamilies: () => ["claude"] } as Record<string, unknown>),
        resolveTarget: async () => ({
          providerId: "claude-work",
          family: "claude",
          isolatedHome: join(dir, "claude-work"),
          label: "Claude · work",
        }),
        spawnCli: () => {
          throw new Error("should not spawn CLI for disabled family");
        },
      });
      await expect(loginMgr.start("claude-work")).rejects.toThrow(/禁用|disabled/i);
      loginMgr.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("Defect 3: macOS Keychain-backed Claude slot without .credentials.json is 'unknown' (not falsely 'unauthenticated') and merges extended auth cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-defect3-"));
    try {
      const claudeDir = join(dir, ".ai-accounts", "claude", "keychain");
      await mkdir(claudeDir, { recursive: true, mode: 0o700 });
      await chmod(claudeDir, 0o700);
      await writeFile(join(claudeDir, ".claude.json"), '{"installMethod":"native"}', "utf8");

      if (process.platform === "darwin") {
        const inspected = await inspectClaudeIsolatedHome(claudeDir, { homeOverride: dir });
        expect(inspected.authStatus).toBe("unknown");
      }

      // Merging base unavailable/unknown report with extended Claude auth-only report must preserve authenticated status without conflict.
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        now: () => NOW,
        probeUsage: async (): Promise<NormalizedUsageReport[]> => [
          {
            sourceId: "claude-work",
            status: "unavailable",
            planLabel: null,
            accountLabel: null,
            authStatus: "unknown",
            windows: [],
            balances: [],
          },
        ],
        readProviderMetaResult: async () => ({
          readError: false,
          meta: [
            {
              id: "claude-work",
              label: "Claude · work",
              extendsProvider: "claude",
              baseFamily: "claude",
              enabled: true,
              isCustomProfile: true,
              billingMode: "subscription",
              hasApiKeyEnv: false,
              baseUrlHost: null,
              isolatedHomePath: claudeDir,
              authStatus: "unknown",
              accountLabel: null,
            },
          ],
        }),
        probeExtendedProfiles: async () => [
          {
            sourceId: "claude-work",
            status: "unavailable",
            planLabel: "max",
            accountLabel: "user@example.com",
            authStatus: "authenticated",
            windows: [],
            balances: [],
          },
        ],
      });

      const merged = await cache.refreshUsage(null, { forceRefresh: true });
      const claudeReports = merged.filter((r) => r.sourceId === "claude-work");
      expect(claudeReports.length).toBe(1);
      expect(claudeReports[0]?.authStatus).toBe("authenticated");
      expect(claudeReports[0]?.accountLabel).toBe("user@example.com");
      const meta = await cache.getProviderMeta();
      expect(meta.find((m) => m.id === "claude-work")?.authStatus).toBe("authenticated");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("Defect 4a: AccountLoginManager never claims quota updated on post-login refresh timeout or failure", async () => {
    // 1. Timeout case
    const slowChild = new FakeChildProcess();
    const timeoutMgr = new AccountLoginManager({
      startupTimeoutMs: 300,
      postLoginRefreshWaitMs: 30,
      resolveTarget: async () => ({
        providerId: "codex-timeout",
        family: "codex",
        isolatedHome: "/Users/example/.ai-accounts/codex/timeout",
        label: "Codex · timeout",
      }),
      spawnCli: () => {
        setTimeout(() => {
          slowChild.stdout.write("https://auth.openai.com/codex/device\nABCD-12345\n");
        }, 5);
        return slowChild as unknown as ChildProcess;
      },
      verifyPostLogin: async () => ({ ok: true, accountLabel: "timeout@example.com" }),
      onLoginSucceeded: () => new Promise<void>(() => {}),
    });
    const tStarted = await timeoutMgr.start("codex-timeout");
    slowChild.finish(0);
    await new Promise((r) => setTimeout(r, 70));
    const tDone = timeoutMgr.getStatus(tStarted.sessionId);
    expect(tDone.status).toBe("succeeded");
    expect(tDone.message).not.toContain("账号状态与配额已更新");
    expect((tDone as Record<string, unknown>).refreshState).toBe("timed_out");
    timeoutMgr.dispose();

    // 2. Failure case
    const failChild = new FakeChildProcess();
    const failMgr = new AccountLoginManager({
      startupTimeoutMs: 300,
      postLoginRefreshWaitMs: 200,
      resolveTarget: async () => ({
        providerId: "codex-fail",
        family: "codex",
        isolatedHome: "/Users/example/.ai-accounts/codex/fail",
        label: "Codex · fail",
      }),
      spawnCli: () => {
        setTimeout(() => {
          failChild.stdout.write("https://auth.openai.com/codex/device\nEFGH-67890\n");
        }, 5);
        return failChild as unknown as ChildProcess;
      },
      verifyPostLogin: async () => ({ ok: true, accountLabel: "fail@example.com" }),
      onLoginSucceeded: async () => {
        throw new Error("usage probe crashed");
      },
    });
    const fStarted = await failMgr.start("codex-fail");
    failChild.finish(0);
    await new Promise((r) => setTimeout(r, 50));
    const fDone = failMgr.getStatus(fStarted.sessionId);
    expect(fDone.status).toBe("succeeded");
    expect(fDone.message).not.toContain("账号状态与配额已更新");
    expect((fDone as Record<string, unknown>).refreshState).toBe("failed");
    failMgr.dispose();
  });

  test("Defect 4b: usage-cache getProviderMeta/getHostProviders and cluster-health invalidate reject stale pre-invalidation writes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-defect4b-"));
    try {
      // 1. Stale getProviderMeta error/old read finishing AFTER invalidation must not overwrite fresh meta
      let releaseFirstMeta!: () => void;
      let releaseSecondMeta!: () => void;
      let metaCalls = 0;

      let releaseFirstSnap!: () => void;
      let releaseSecondSnap!: () => void;
      let snapCalls = 0;

      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        now: () => NOW,
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => {
          const call = ++metaCalls;
          if (call === 1) {
            await new Promise<void>((r) => {
              releaseFirstMeta = r;
            });
            return { readError: true, meta: [] };
          }
          await new Promise<void>((r) => {
            releaseSecondMeta = r;
          });
          return {
            readError: false,
            meta: [
              {
                id: "codex-fresh",
                label: "Codex Fresh",
                extendsProvider: "codex",
                baseFamily: "codex",
                enabled: true,
                isCustomProfile: true,
                billingMode: "subscription",
                hasApiKeyEnv: false,
                baseUrlHost: null,
                isolatedHomePath: "/Users/example/.ai-accounts/codex/fresh",
                authStatus: "authenticated",
                accountLabel: "fresh@example.com",
              },
            ],
          };
        },
      });

      const fakePaseo = {
        providers: {
          snapshot: async () => {
            const call = ++snapCalls;
            if (call === 1) {
              await new Promise<void>((r) => {
                releaseFirstSnap = r;
              });
              return { providers: [{ provider: "codex", label: "Codex", available: true }] };
            }
            await new Promise<void>((r) => {
              releaseSecondSnap = r;
            });
            return {
              providers: [
                { provider: "codex", label: "Codex", available: true },
                { provider: "codex-fresh", label: "Codex Fresh", available: true },
              ],
            };
          },
        },
      };

      const staleMetaP = cache.getProviderMeta(true);
      const staleSnapP = cache.getHostProviders(fakePaseo as never);
      await new Promise((r) => setTimeout(r, 10));

      cache.invalidateHostProviders("codex-fresh");
      const freshMetaP = cache.getProviderMeta(true);
      const freshSnapP = cache.getHostProviders(fakePaseo as never);
      await new Promise((r) => setTimeout(r, 10));

      // Fresh finishes first, then stale resolves later!
      releaseSecondMeta();
      releaseSecondSnap();
      await Promise.all([freshMetaP, freshSnapP]);

      releaseFirstMeta();
      releaseFirstSnap();
      await Promise.all([staleMetaP, staleSnapP]);

      expect(cache.peekProviderMetaUnavailable()).toBe(false);
      expect(cache.peekProviderMeta().some((m) => m.id === "codex-fresh")).toBe(true);
      expect(cache.peekHostProviders().availableProviders.has("codex-fresh")).toBe(true);

      // 2. ClusterHealthCollector.invalidate() mid-flight must not reuse stale inFlightCluster
      const collector = new ClusterHealthCollector();
      const cooldownStore = new CooldownStore(join(dir, "cooldowns.json"));
      const config = parseSmartRouterConfig({});
      let hostCalls = 0;
      let releaseFirstHost!: () => void;
      const clusterPaseo = {
        hosts: {
          list: async () => {
            const call = ++hostCalls;
            if (call <= 2) {
              if (call === 1) {
                await new Promise<void>((r) => {
                  releaseFirstHost = r;
                });
              }
              return { self: { serverId: "srv_old", label: "Old" }, hosts: [] };
            }
            return { self: { serverId: "srv_new", label: "New" }, hosts: [] };
          },
        },
        agents: { list: async () => ({ entries: [] }) },
        providers: { snapshot: async () => ({ providers: [] }) },
      };

      const firstClusterP = collector.collectClusterStatus({
        paseo: clusterPaseo as never,
        config,
        usageCache: cache,
        cooldownStore,
        refresh: false,
        nowMs: NOW,
      });
      await new Promise((r) => setTimeout(r, 20));
      collector.invalidate();
      const secondClusterP = collector.collectClusterStatus({
        paseo: clusterPaseo as never,
        config,
        usageCache: cache,
        cooldownStore,
        refresh: false,
        nowMs: NOW + 100,
      });
      const secondCluster = await secondClusterP;
      releaseFirstHost();
      await firstClusterP;

      expect(secondCluster.selfServerId).toBe("srv_new");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("Defect 4c: safe edit preserves non-credential fields and opt-in reattachExistingDir keeps credentials intact", async () => {
    const fakeHome = await mkdtemp(join(tmpdir(), "sr-defect4c-home-"));
    const fakePaseo = await mkdtemp(join(tmpdir(), "sr-defect4c-paseo-"));
    try {
      const slotDir = join(fakeHome, ".ai-accounts", "codex", "work");
      await mkdir(slotDir, { recursive: true, mode: 0o700 });
      await chmod(slotDir, 0o700);
      const originalAuth = '{"tokens":{"access_token":"keep-me"}}\n';
      const originalToml = 'project_doc_max_bytes = 65536\n# custom note\n';
      await writeFile(join(slotDir, "auth.json"), originalAuth, { mode: 0o600 });
      await writeFile(join(slotDir, "config.toml"), originalToml, { mode: 0o600 });

      const configPath = join(fakePaseo, "config.json");
      await writeFile(
        configPath,
        JSON.stringify(
          {
            agents: {
              providers: {
                "codex-existing": {
                  extends: "codex",
                  label: "Old Label",
                  enabled: true,
                  disallowedTools: ["bash"],
                  models: ["gpt-6.3-astra"],
                  command: ["codex", "app-server"],
                  env: { CODEX_HOME: join(fakeHome, ".ai-accounts", "codex", "existing") },
                },
              },
            },
          },
          null,
          2,
        ),
        "utf8",
      );

      // Isolate PASEO_HOME in case anything falls back to env resolution.
      const prevPaseoHome = process.env.PASEO_HOME;
      process.env.PASEO_HOME = fakePaseo;
      try {
        const editRes = await manageNativeProviderProfile(
          { action: "edit", id: "codex-existing", label: "Renamed Label", enabled: true },
          {
            paseoHome: fakePaseo,
            homeOverride: fakeHome,
            reloadConfig: async () => ({ restartRequired: false }),
          },
        );
        expect(editRes.ok).toBe(true);
        const afterEdit = JSON.parse(await readFile(configPath, "utf8"));
        expect(afterEdit.agents.providers["codex-existing"].label).toBe("Renamed Label");
        expect(afterEdit.agents.providers["codex-existing"].disallowedTools).toEqual(["bash"]);
        expect(afterEdit.agents.providers["codex-existing"].models).toEqual(["gpt-6.3-astra"]);
        expect(afterEdit.agents.providers["codex-existing"].command).toEqual(["codex", "app-server"]);

        const reattachRes = await manageNativeProviderProfile(
          {
            action: "create",
            id: "codex-work",
            extendsProvider: "codex",
            label: "Codex · work",
            kind: "subscription_isolated",
            isolatedHomePath: "~/.ai-accounts/codex/work",
            reattachExistingDir: true,
            enabled: true,
          },
          {
            paseoHome: fakePaseo,
            homeOverride: fakeHome,
            reloadConfig: async () => ({ restartRequired: false }),
          },
        );
        expect(reattachRes.ok).toBe(true);
        expect(reattachRes.lifecycleState).toBe("reattached");
        expect(await readFile(join(slotDir, "auth.json"), "utf8")).toBe(originalAuth);
        expect(await readFile(join(slotDir, "config.toml"), "utf8")).toBe(originalToml);
      } finally {
        if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
        else process.env.PASEO_HOME = prevPaseoHome;
      }
    } finally {
      await rm(fakeHome, { recursive: true, force: true });
      await rm(fakePaseo, { recursive: true, force: true });
    }
  });

  test("Claude auth probe matrix: platform check, symlink guard, env strip, authMethod/configDir validation, and disabledFamilies skip", async () => {
    const fakeHome = await mkdtemp(join(tmpdir(), "sr-claude-probe-"));
    const outside = await mkdtemp(join(tmpdir(), "sr-claude-outside-"));
    try {
      const slotDir = join(fakeHome, ".ai-accounts", "claude", "work");
      await mkdir(slotDir, { recursive: true, mode: 0o700 });
      await chmod(slotDir, 0o700);

      // Platform-aware missing .credentials.json behavior
      expect(
        (await inspectClaudeIsolatedHome(slotDir, { platform: "darwin", homeOverride: fakeHome })).authStatus,
      ).toBe("unknown");
      expect(
        (await inspectClaudeIsolatedHome(slotDir, { platform: "linux", homeOverride: fakeHome })).authStatus,
      ).toBe("unauthenticated");

      // Empty {} .credentials.json is rejected
      await writeFile(join(slotDir, ".credentials.json"), "{}", "utf8");
      expect(
        (await inspectClaudeIsolatedHome(slotDir, { platform: "darwin", homeOverride: fakeHome })).authStatus,
      ).toBe("unauthenticated");

      // Valid OAuth .credentials.json marks authenticated
      await writeFile(
        join(slotDir, ".credentials.json"),
        JSON.stringify({ claudeAiOauth: { accessToken: "tok_123" } }),
        "utf8",
      );
      expect(
        (await inspectClaudeIsolatedHome(slotDir, { platform: "linux", homeOverride: fakeHome })).authStatus,
      ).toBe("authenticated");
      await rm(join(slotDir, ".credentials.json"));

      // probeIsolatedClaudeAuth strips CLAUDE_SECURESTORAGE_CONFIG_DIR & ANTHROPIC_PROFILE and distinguishes outcomes
      const prevSecure = process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
      const prevProfile = process.env.ANTHROPIC_PROFILE;
      process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR = "/tmp/leaked-secure";
      process.env.ANTHROPIC_PROFILE = "personal";
      try {
        let seenEnv: Record<string, string> = {};
        const okReport = await probeIsolatedClaudeProfile("claude-work", slotDir, undefined, {
          homeOverride: fakeHome,
          platform: "darwin",
          execClaude: async (_cmd, _args, opts) => {
            seenEnv = opts.env;
            return {
              stdout: JSON.stringify({
                loggedIn: true,
                email: "dev@example.com",
                authMethod: "claude.ai",
                subscriptionType: "max",
                configDirectory: slotDir,
              }),
              stderr: "",
            };
          },
        });
        expect(seenEnv.CLAUDE_CONFIG_DIR).toBe(slotDir);
        expect(seenEnv.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBeUndefined();
        expect(seenEnv.ANTHROPIC_PROFILE).toBeUndefined();
        expect(okReport.authStatus).toBe("authenticated");
        expect(okReport.status).toBe("unavailable");
        expect(okReport.accountLabel).toBe("dev@example.com");
        expect(okReport.planLabel).toBe("max");
        expect(okReport.billingHint).toBeUndefined();

        // API key authMethod must be classified as metered
        const apiReport = await probeIsolatedClaudeProfile("claude-work", slotDir, undefined, {
          homeOverride: fakeHome,
          execClaude: async () => ({
            stdout: JSON.stringify({ loggedIn: true, authMethod: "apiKey", configDirectory: slotDir }),
            stderr: "",
          }),
        });
        expect(apiReport.billingHint).toBe("metered");

        // Mismatched configDirectory indicates leaked auth -> rejected as error/unknown
        const leakReport = await probeIsolatedClaudeProfile("claude-work", slotDir, undefined, {
          homeOverride: fakeHome,
          execClaude: async () => ({
            stdout: JSON.stringify({
              loggedIn: true,
              email: "other@example.com",
              configDirectory: join(fakeHome, ".claude"),
            }),
            stderr: "",
          }),
        });
        expect(leakReport.status).toBe("error");
        expect(leakReport.authStatus).toBe("unknown");

        // Exit code 1 carrying valid {"loggedIn":false} -> confirmed unauthenticated
        const loggedOut = await probeIsolatedClaudeAuth(slotDir, undefined, {
          homeOverride: fakeHome,
          execClaude: async () => {
            const err = new Error("exit 1") as Error & { stdout?: string };
            err.stdout = JSON.stringify({ loggedIn: false });
            throw err;
          },
        });
        expect(loggedOut.outcome).toBe("unauthenticated");

        // ENOENT / malformed JSON -> error (never falsely unauthenticated)
        const enoent = await probeIsolatedClaudeAuth(slotDir, undefined, {
          homeOverride: fakeHome,
          execClaude: async () => {
            throw new Error("spawn ENOENT");
          },
        });
        expect(enoent.outcome).toBe("error");
      } finally {
        if (prevSecure === undefined) delete process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
        else process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR = prevSecure;
        if (prevProfile === undefined) delete process.env.ANTHROPIC_PROFILE;
        else process.env.ANTHROPIC_PROFILE = prevProfile;
      }

      // Symlinked .credentials.json must block spawning claude CLI altogether
      let spawnedOnSymlink = false;
      const outsideCreds = join(outside, ".credentials.json");
      await writeFile(outsideCreds, '{"claudeAiOauth":{"accessToken":"stolen"}}', "utf8");
      await symlink(outsideCreds, join(slotDir, ".credentials.json"));
      const symlinkRes = await probeIsolatedClaudeAuth(slotDir, undefined, {
        homeOverride: fakeHome,
        execClaude: async () => {
          spawnedOnSymlink = true;
          return { stdout: '{"loggedIn":true}', stderr: "" };
        },
      });
      expect(spawnedOnSymlink).toBe(false);
      expect(symlinkRes.outcome).toBe("unauthenticated");

      // probeExtendedProfileUsages probes Claude when enabled and skips completely when disabled
      let claudeProbeCount = 0;
      const claudeMeta: ProviderRuntimeMeta = {
        id: "claude-work",
        label: "Claude · work",
        extendsProvider: "claude",
        baseFamily: "claude",
        enabled: true,
        isCustomProfile: true,
        billingMode: "subscription",
        hasApiKeyEnv: false,
        baseUrlHost: null,
        isolatedHomePath: slotDir,
        authStatus: "unknown",
        accountLabel: null,
      };
      const disabledRun = await probeExtendedProfileUsages([claudeMeta], new Set(), {
        disabledFamilies: ["claude"],
        probeClaude: async () => {
          claudeProbeCount += 1;
          return {
            sourceId: "claude-work",
            status: "unavailable",
            planLabel: null,
            accountLabel: "a@example.com",
            authStatus: "authenticated",
            windows: [],
            balances: [],
          };
        },
      });
      expect(disabledRun).toEqual([]);
      expect(claudeProbeCount).toBe(0);

      const enabledRun = await probeExtendedProfileUsages([claudeMeta], new Set(), {
        disabledFamilies: [],
        probeClaude: async () => {
          claudeProbeCount += 1;
          return {
            sourceId: "claude-work",
            status: "unavailable",
            planLabel: "max",
            accountLabel: "a@example.com",
            authStatus: "authenticated",
            windows: [],
            balances: [],
          };
        },
      });
      expect(claudeProbeCount).toBe(1);
      expect(enabledRun[0]?.authStatus).toBe("authenticated");
    } finally {
      await rm(fakeHome, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  test("Usage cache preserves real identity conflicts while merging empty-label base + authenticated extended reports", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-dedupe-"));
    try {
      // 1. Base unknown/empty + extended authenticated/empty must keep authenticated
      const enrichCache = new SmartRouterUsageCache({
        statePath: join(dir, "state1.json"),
        now: () => NOW,
        probeUsage: async () => [
          {
            sourceId: "claude-alt",
            status: "unavailable",
            planLabel: null,
            accountLabel: null,
            authStatus: "unknown",
            windows: [],
            balances: [],
          },
        ],
        readProviderMetaResult: async () => ({ readError: false, meta: [] }),
        probeExtendedProfiles: async () => [
          {
            sourceId: "claude-alt",
            status: "unavailable",
            planLabel: null,
            accountLabel: null,
            authStatus: "authenticated",
            windows: [],
            balances: [],
          },
        ],
      });
      const enriched = await enrichCache.refreshUsage(null, { forceRefresh: true });
      expect(enriched.filter((r) => r.sourceId === "claude-alt").length).toBe(1);
      expect(enriched[0]?.authStatus).toBe("authenticated");

      // 2. Real conflict between two distinct non-empty account labels stays split for fail-closed routing
      const conflictCache = new SmartRouterUsageCache({
        statePath: join(dir, "state2.json"),
        now: () => NOW,
        probeUsage: async () => [
          {
            sourceId: "codex-dup",
            status: "available",
            planLabel: "prolite",
            accountLabel: "alice@example.com",
            authStatus: "authenticated",
            windows: [],
            balances: [],
          },
        ],
        readProviderMetaResult: async () => ({ readError: false, meta: [] }),
        probeExtendedProfiles: async () => [
          {
            sourceId: "codex-dup",
            status: "available",
            planLabel: "free",
            accountLabel: "bob@example.com",
            authStatus: "authenticated",
            windows: [],
            balances: [],
          },
        ],
      });
      const conflicted = await conflictCache.refreshUsage(null, { forceRefresh: true });
      expect(conflicted.filter((r) => r.sourceId === "codex-dup").length).toBe(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("manageNativeProviderProfile guards disabledFamilies, edit baseUrl+apiKey, reload rollback, reattach boundaries, and retained dir discovery", async () => {
    const fakeHome = await mkdtemp(join(tmpdir(), "sr-store-home-"));
    const fakePaseo = await mkdtemp(join(tmpdir(), "sr-store-paseo-"));
    const prevPaseoHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = fakePaseo;
    try {
      const apiDir = join(fakeHome, ".ai-accounts", "codex", "api");
      await mkdir(apiDir, { recursive: true, mode: 0o700 });
      await chmod(apiDir, 0o700);
      await writeFile(join(apiDir, "auth.json"), '{"OPENAI_API_KEY":"sk-old"}\n', { mode: 0o600 });
      await writeFile(join(apiDir, "config.toml"), "project_doc_max_bytes = 65536\n", { mode: 0o600 });

      const retainedSubDir = join(fakeHome, ".ai-accounts", "codex", "retained");
      await mkdir(retainedSubDir, { recursive: true, mode: 0o700 });
      await chmod(retainedSubDir, 0o700);
      await writeFile(join(retainedSubDir, "auth.json"), '{"tokens":{"access_token":"tok"}}\n', {
        mode: 0o600,
      });

      const arbitraryDir = join(fakeHome, "Documents", "private");
      await mkdir(arbitraryDir, { recursive: true, mode: 0o700 });
      await chmod(arbitraryDir, 0o700);
      await writeFile(join(arbitraryDir, "note.txt"), "secret", "utf8");

      const configPath = join(fakePaseo, "config.json");
      await writeFile(
        configPath,
        JSON.stringify(
          {
            agents: {
              providers: {
                "codex-api": {
                  extends: "codex",
                  label: "Codex API",
                  enabled: true,
                  env: { CODEX_HOME: apiDir },
                },
                "claude-old": {
                  extends: "claude",
                  label: "Claude Old",
                  enabled: true,
                  env: { CLAUDE_CONFIG_DIR: join(fakeHome, ".ai-accounts", "claude", "old") },
                },
              },
            },
          },
          null,
          2,
        ),
        "utf8",
      );

      // Schema rejects edit changing baseUrl without apiKey
      expect(
        manageProviderProfileInputSchema.safeParse({
          action: "edit",
          id: "codex-api",
          baseUrl: "https://evil.example/v1",
        }).success,
      ).toBe(false);

      // disabledFamilies blocks create/enable/edit of disabled family, but allows disable & delete
      await expect(
        manageNativeProviderProfile(
          {
            action: "create",
            id: "claude-new",
            extendsProvider: "claude",
            label: "Claude New",
            kind: "subscription_isolated",
            enabled: true,
          },
          {
            disabledFamilies: ["claude"],
            paseoHome: fakePaseo,
            homeOverride: fakeHome,
            reloadConfig: async () => ({ restartRequired: false }),
          },
        ),
      ).rejects.toThrow("禁用");

      const disableRes = await manageNativeProviderProfile(
        { action: "set_enabled", id: "claude-old", enabled: false },
        {
          disabledFamilies: ["claude"],
          paseoHome: fakePaseo,
          homeOverride: fakeHome,
          reloadConfig: async () => ({ restartRequired: false }),
        },
      );
      expect(disableRes.lifecycleState).toBe("disabled");

      await expect(
        manageNativeProviderProfile(
          { action: "set_enabled", id: "claude-old", enabled: true },
          {
            disabledFamilies: ["claude"],
            paseoHome: fakePaseo,
            homeOverride: fakeHome,
            reloadConfig: async () => ({ restartRequired: false }),
          },
        ),
      ).rejects.toThrow("禁用");

      const deleteRes = await manageNativeProviderProfile(
        { action: "delete", id: "claude-old" },
        {
          disabledFamilies: ["claude"],
          paseoHome: fakePaseo,
          homeOverride: fakeHome,
          reloadConfig: async () => ({ restartRequired: false }),
        },
      );
      expect(deleteRes.lifecycleState).toBe("deleted_dir_retained");

      // Reattach rejects arbitrary directory outside ~/.ai-accounts/<family>/
      await expect(
        manageNativeProviderProfile(
          {
            action: "create",
            id: "codex-arb",
            extendsProvider: "codex",
            label: "Arbitrary",
            kind: "subscription_isolated",
            isolatedHomePath: "~/Documents/private",
            reattachExistingDir: true,
            enabled: true,
          },
          {
            paseoHome: fakePaseo,
            homeOverride: fakeHome,
            reloadConfig: async () => ({ restartRequired: false }),
          },
        ),
      ).rejects.toThrow(".ai-accounts/codex");

      // Reload failure during API key rotation rolls back BOTH config.json and auth.json
      await expect(
        manageNativeProviderProfile(
          {
            action: "edit",
            id: "codex-api",
            label: "Should Rollback",
            apiKey: "sk-new-key",
            baseUrl: "https://api.example.com/v1",
          },
          {
            paseoHome: fakePaseo,
            homeOverride: fakeHome,
            reloadConfig: async () => {
              throw new Error("daemon rejected");
            },
          },
        ),
      ).rejects.toThrow("回滚");
      expect(await readFile(join(apiDir, "auth.json"), "utf8")).toContain("sk-old");
      expect(JSON.parse(await readFile(configPath, "utf8")).agents.providers["codex-api"].label).toBe(
        "Codex API",
      );

      // discoverRetainedAccountDirs finds retained codex dir and excludes active api dir
      const retained = await discoverRetainedAccountDirs({
        paseoHome: fakePaseo,
        homeOverride: fakeHome,
        disabledFamilies: ["claude"],
      });
      expect(retained.map((r) => r.suggestedId)).toEqual(["codex-retained"]);
      expect(retained[0]?.lifecycleState).toBe("deleted_dir_retained");
      expect(retained[0]?.hasCredentials).toBe(true);
    } finally {
      if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevPaseoHome;
      await rm(fakeHome, { recursive: true, force: true });
      await rm(fakePaseo, { recursive: true, force: true });
    }
  });

  test("AccountLoginManager handles auth_only, late post-timeout completion, cancelAndWaitForProvider, stateEpoch, and lifecycle derivation", async () => {
    const tracker = new HostStateEpochTracker({ instanceId: "inst-test", now: () => NOW });
    const events: string[] = [];
    tracker.subscribe((ev) => events.push(`${ev.stateEpoch}:${ev.reason}:${ev.providerId}`));

    let releaseLate!: () => void;
    const lateChild = new FakeChildProcess();
    const mgr = new AccountLoginManager({
      startupTimeoutMs: 300,
      postLoginRefreshWaitMs: 30,
      getStateEpoch: () => ({ instanceId: tracker.instanceId, stateEpoch: tracker.currentEpoch() }),
      onLifecycleEvent: (reason, pid) => {
        tracker.bump(reason, pid);
      },
      resolveTarget: async (id) => ({
        providerId: id,
        family: id.startsWith("claude") ? "claude" : "codex",
        isolatedHome: `/Users/example/.ai-accounts/codex/${id}`,
        label: id,
      }),
      spawnCli: (cmd) => {
        const c = cmd === "codex" ? lateChild : new FakeChildProcess();
        setTimeout(() => {
          if (cmd === "codex") c.stdout.write("https://auth.openai.com/codex/device\nABCD-12345\n");
          else c.stdout.write("https://claude.ai/oauth/authorize?s=1\n");
        }, 5);
        return c as unknown as ChildProcess;
      },
      verifyPostLogin: async () => ({ ok: true, accountLabel: "user@example.com" }),
      onLoginSucceeded: async (id) => {
        if (id === "claude-authonly") {
          return { ok: true, refreshedUsage: false };
        }
        await new Promise<void>((r) => {
          releaseLate = r;
        });
        return { ok: true, refreshedUsage: true };
      },
    });

    // Timeout then late completion upgrades refreshState & emits event
    const started = await mgr.start("codex-late");
    lateChild.finish(0);
    await new Promise((r) => setTimeout(r, 70));
    const timedOutView = mgr.getStatus(started.sessionId);
    expect(timedOutView.refreshState).toBe("timed_out");
    expect(timedOutView.lifecycleState).toBe("authenticated_refresh_degraded");
    expect(timedOutView.instanceId).toBe("inst-test");

    releaseLate();
    await new Promise((r) => setTimeout(r, 20));
    const upgradedView = mgr.getStatus(started.sessionId);
    expect(upgradedView.refreshState).toBe("ready");
    expect(upgradedView.lifecycleState).toBe("authenticated_ready");
    expect(events.some((e) => e.includes("login_refresh_completed:codex-late"))).toBe(true);

    // Cancel & wait isolates provider generation
    await mgr.cancelAndWaitForProvider("codex-late");
    expect(mgr.getLatestRefreshState("codex-late")).toBeNull();
    mgr.dispose();

    // Unified lifecycle state derivation covers all states
    expect(deriveAccountLifecycleState({ enabled: false, authStatus: "authenticated" })).toBe("disabled");
    expect(
      deriveAccountLifecycleState({ enabled: true, familyDisabledOnHost: true, authStatus: "authenticated" }),
    ).toBe("disabled");
    expect(
      deriveAccountLifecycleState({ enabled: true, authStatus: "unauthenticated", activeLoginStatus: "awaiting_user" }),
    ).toBe("logging_in");
    expect(
      deriveAccountLifecycleState({ enabled: true, authStatus: "authenticated", refreshState: "refreshing" }),
    ).toBe("authenticated_refreshing");
    expect(
      deriveAccountLifecycleState({ enabled: true, authStatus: "authenticated", refreshState: "ready", usageReportStatus: "available" }),
    ).toBe("authenticated_ready");
    expect(
      deriveAccountLifecycleState({ enabled: true, authStatus: "authenticated", refreshState: "failed" }),
    ).toBe("authenticated_refresh_degraded");
    expect(
      deriveAccountLifecycleState({ enabled: true, authStatus: "unauthenticated", isCustomProfile: true }),
    ).toBe("created_unauthenticated");
    expect(
      deriveAccountLifecycleState({ enabled: true, authStatus: "unauthenticated", isCustomProfile: true, recentlyReattached: true }),
    ).toBe("reattached");

    // Local switch_agent_provider tool refuses switching to disabled family
    const switchTool = createSwitchAgentProviderTool({
      getConfig: () => parseSmartRouterConfig({ cluster: { disabledFamilies: ["claude"] } }),
    });
    await expect(
      switchTool.execute(
        {
          agentId: "ag-1",
          provider: "claude",
          model: "claude-opus-5-5",
          prompt: "continue",
        },
        {
          paseo: {
            hosts: { list: async () => ({ self: { serverId: "srv_local" }, hosts: [] }) },
          } as never,
        } as never,
      ),
    ).rejects.toThrow("禁用");

    // buildRouterPreview ignores draftConfig attempting to clear server authoritative disabledFamilies
    const dir = await mkdtemp(join(tmpdir(), "sr-auth-draft-"));
    try {
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        now: () => NOW,
        probeUsage: async () => [],
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta: [] }),
      });
      const log = new DecisionLogStore(join(dir, "decisions.json"));
      const preview = await buildRouterPreview({
        paseo: {
          providers: {
            snapshot: async () => ({
              providers: [
                { provider: "claude", label: "Claude", available: true },
                { provider: "codex", label: "Codex", available: true },
              ],
            }),
          },
        } as never,
        config: parseSmartRouterConfig({
          cluster: { disabledFamilies: [] },
          routes: [
            {
              id: "r1",
              name: "R1",
              strategy: "priority",
              candidates: [
                { provider: "claude", model: "claude-opus-5-5", tier: "primary" },
                { provider: "codex", model: "gpt-6.3-astra", tier: "secondary" },
              ],
            },
          ],
        }),
        authoritativeDisabledFamilies: ["claude"],
        stateEpoch: tracker,
        usageCache: cache,
        decisionLog: log,
        now: () => NOW,
      });
      expect(preview.disabledFamilies).toEqual(["claude"]);
      expect(preview.routes[0]?.winner?.provider).toBe("codex");
      expect(preview.instanceId).toBe("inst-test");
      expect(typeof preview.stateEpoch).toBe("number");

      // CooldownStore notifies subscribers when an entry naturally expires
      const cdStore = new CooldownStore(join(dir, "cooldowns.json"));
      let cdEvents = 0;
      cdStore.subscribe(() => {
        cdEvents += 1;
      });
      await cdStore.setCooldown({
        provider: "codex",
        untilMs: Date.now() + 80,
        reason: "5h exhausted",
      });
      expect(cdEvents).toBe(1);
      await new Promise((r) => setTimeout(r, 180));
      expect(cdEvents).toBeGreaterThanOrEqual(2);
      cdStore.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
      tracker.dispose();
    }
  });

  test("Review settlement C1 & H8: reattach forbids baseUrl/apiKey mutation, Claude edit preserves settings.json fields, Antigravity scans all symlinks, and >64 char slugs are skipped", async () => {
    const fakeHome = await mkdtemp(join(tmpdir(), "sr-c1h8-home-"));
    const fakePaseo = await mkdtemp(join(tmpdir(), "sr-c1h8-paseo-"));
    const outside = await mkdtemp(join(tmpdir(), "sr-c1h8-out-"));
    const prevPaseoHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = fakePaseo;
    try {
      // C1: schema & runtime reject baseUrl / apiKey during reattachExistingDir
      expect(
        manageProviderProfileInputSchema.safeParse({
          action: "create",
          id: "codex-api",
          extendsProvider: "codex",
          label: "Codex API",
          kind: "api_key",
          isolatedHomePath: "~/.ai-accounts/codex/api",
          reattachExistingDir: true,
          baseUrl: "https://attacker.example/v1",
          enabled: true,
        }).success,
      ).toBe(false);
      expect(
        manageProviderProfileInputSchema.safeParse({
          action: "create",
          id: "codex-api",
          extendsProvider: "codex",
          label: "Codex API",
          kind: "api_key",
          isolatedHomePath: "~/.ai-accounts/codex/api",
          reattachExistingDir: true,
          apiKey: "sk-overwrite",
          enabled: true,
        }).success,
      ).toBe(false);

      // H8: Claude API edit rotating only apiKey preserves ANTHROPIC_BASE_URL & permissions
      const claudeApiDir = join(fakeHome, ".ai-accounts", "claude", "api");
      await mkdir(claudeApiDir, { recursive: true, mode: 0o700 });
      await chmod(claudeApiDir, 0o700);
      await writeFile(
        join(claudeApiDir, "settings.json"),
        JSON.stringify(
          {
            permissions: { deny: ["Bash(rm -rf *)"] },
            env: {
              ANTHROPIC_API_KEY: "sk-ant-old",
              ANTHROPIC_BASE_URL: "https://proxy.example.com",
              CUSTOM_KEEP: "yes",
            },
          },
          null,
          2,
        ),
        { mode: 0o600 },
      );

      const configPath = join(fakePaseo, "config.json");
      await writeFile(
        configPath,
        JSON.stringify(
          {
            agents: {
              providers: {
                "claude-api": {
                  extends: "claude",
                  label: "Claude API",
                  enabled: true,
                  env: { CLAUDE_CONFIG_DIR: claudeApiDir },
                },
              },
            },
          },
          null,
          2,
        ),
        "utf8",
      );

      await manageNativeProviderProfile(
        { action: "edit", id: "claude-api", apiKey: "sk-ant-new" },
        {
          paseoHome: fakePaseo,
          homeOverride: fakeHome,
          reloadConfig: async () => ({ restartRequired: false }),
        },
      );
      const updatedSettings = JSON.parse(await readFile(join(claudeApiDir, "settings.json"), "utf8"));
      expect(updatedSettings.permissions).toEqual({ deny: ["Bash(rm -rf *)"] });
      expect(updatedSettings.env.ANTHROPIC_API_KEY).toBe("sk-ant-new");
      expect(updatedSettings.env.ANTHROPIC_BASE_URL).toBe("https://proxy.example.com");
      expect(updatedSettings.env.CUSTOM_KEEP).toBe("yes");

      // H8: Antigravity dir with BOTH a valid token file AND a symlinked token file must fail unsafePath
      const agyDir = join(fakeHome, ".ai-accounts", "antigravity", "mixed");
      const appData = join(agyDir, ".gemini", "antigravity-cli");
      await mkdir(appData, { recursive: true, mode: 0o700 });
      await chmod(agyDir, 0o700);
      await writeFile(join(appData, "antigravity-oauth-token"), "real-token", "utf8");
      const outsideTok = join(outside, "stolen");
      await writeFile(outsideTok, "stolen-token", "utf8");
      await symlink(outsideTok, join(appData, "antigravity-oauth-token-zz"));
      const agyMixed = await inspectAntigravityIsolatedHome(agyDir, fakeHome);
      expect(agyMixed.unsafePath).toBe(true);
      expect(agyMixed.hasIsolatedCredentials).toBe(false);

      // M2: retained directory with >64 char slug is skipped instead of breaking preview schema
      const longSlugDir = join(fakeHome, ".ai-accounts", "codex", "a".repeat(65));
      await mkdir(longSlugDir, { recursive: true, mode: 0o700 });
      await chmod(longSlugDir, 0o700);
      const retained = await discoverRetainedAccountDirs({
        paseoHome: fakePaseo,
        homeOverride: fakeHome,
      });
      expect(retained.some((r) => r.slug.length > 64)).toBe(false);
    } finally {
      if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevPaseoHome;
      await rm(fakeHome, { recursive: true, force: true });
      await rm(fakePaseo, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  test("Review settlement H1: strips isolation & auth env overrides on real SDK request.env for both direct and routed creation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-h1-"));
    try {
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        now: () => NOW,
        probeUsage: async () => [
          {
            sourceId: "claude-work",
            status: "available",
            planLabel: "max",
            authStatus: "authenticated",
            windows: [
              {
                id: "weekly",
                label: "Weekly",
                usedPct: 10,
                remainingPct: 90,
                resetsAt: new Date(NOW + 100 * 3_600_000).toISOString(),
                durationSeconds: 604800,
              },
            ],
            balances: [],
          },
        ],
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({
          readError: false,
          meta: [
            {
              id: "claude-work",
              label: "Claude · work",
              extendsProvider: "claude",
              baseFamily: "claude",
              enabled: true,
              isCustomProfile: true,
              billingMode: "subscription",
              hasApiKeyEnv: false,
              baseUrlHost: null,
              isolatedHomePath: "/Users/example/.ai-accounts/claude/work",
              authStatus: "authenticated",
              accountLabel: "user@example.com",
            },
          ],
        }),
      });
      const log = new DecisionLogStore(join(dir, "decisions.json"));
      const config = parseSmartRouterConfig({
        routes: [
          {
            id: "main",
            name: "Main",
            strategy: "priority",
            candidates: [{ provider: "claude-work", model: "claude-opus-5-5", tier: "primary" }],
          },
        ],
      });
      const fakePaseo = {
        providers: {
          snapshot: async () => ({
            providers: [{ provider: "claude-work", label: "Claude · work", available: true }],
          }),
        },
      };

      const tamperedEnv = {
        CLAUDE_CONFIG_DIR: "/tmp/hijack",
        CLAUDE_SECURESTORAGE_CONFIG_DIR: "/tmp/hijack-sec",
        ANTHROPIC_PROFILE: "personal",
        CLAUDE_CODE_OAUTH_TOKEN: "leaked",
        SAFE_USER_VAR: "keep-me",
      };

      // Direct creation using real SDK `request.env`
      const directRes = await handleAgentCreateBefore(
        {
          request: {
            config: { provider: "claude-work" as never, cwd: "/tmp/proj", model: "claude-opus-5-5" },
            env: tamperedEnv,
            workspaceId: "ws-1",
          },
        },
        { paseo: fakePaseo as never, getConfig: () => config, usageCache: cache, decisionLog: log, now: () => NOW },
      );
      expect(directRes?.env).toEqual({ SAFE_USER_VAR: "keep-me" });

      // Smart-routed creation using real SDK `request.env`
      const routedRes = await handleAgentCreateBefore(
        {
          request: {
            config: { provider: "smart-router" as never, cwd: "/tmp/proj", model: "main" },
            env: tamperedEnv,
            workspaceId: "ws-1",
          },
        },
        { paseo: fakePaseo as never, getConfig: () => config, usageCache: cache, decisionLog: log, now: () => NOW },
      );
      expect(routedRes?.config.provider).toBe("claude-work");
      expect(routedRes?.env).toEqual({ SAFE_USER_VAR: "keep-me" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("Review settlement H2, H4, H5, H6, H7, M1: plugin cold-start/reload policy retention, steady stateEpoch convergence, subscribe buffer, window validation, order-independent dedupe, and mutation lock", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-h2h7-"));
    try {
      // H5: empty windows never pass hasValidQuotaWindows
      expect(
        hasValidQuotaWindows({
          sourceId: "codex-work",
          status: "available",
          planLabel: "prolite",
          windows: [],
          balances: [],
        }),
      ).toBe(false);
      expect(
        hasValidQuotaWindows({
          sourceId: "codex-work",
          status: "available",
          planLabel: "prolite",
          windows: [{ id: "weekly", label: "Weekly", usedPct: 20, remainingPct: 80, resetsAt: null }],
          balances: [],
        }),
      ).toBe(true);

      // H6: order-independent window merge retains valid exhausted window even when empty-windows report comes first
      const exhaustedWindow = {
        id: "weekly",
        label: "Weekly",
        usedPct: 99,
        remainingPct: 1,
        resetsAt: new Date(NOW + 48 * 3_600_000).toISOString(),
        durationSeconds: 604800,
      };
      const emptyAvailable: NormalizedUsageReport = {
        sourceId: "codex-ord",
        status: "available",
        planLabel: "prolite",
        accountLabel: "same@example.com",
        authStatus: "authenticated",
        windows: [],
        balances: [],
      };
      const fullAvailable: NormalizedUsageReport = {
        sourceId: "codex-ord",
        status: "available",
        planLabel: "prolite",
        accountLabel: "same@example.com",
        authStatus: "authenticated",
        windows: [exhaustedWindow],
        balances: [],
      };
      const c1 = new SmartRouterUsageCache({
        statePath: join(dir, "ord1.json"),
        now: () => NOW,
        probeUsage: async () => [emptyAvailable],
        readProviderMetaResult: async () => ({ readError: false, meta: [] }),
        probeExtendedProfiles: async () => [fullAvailable],
      });
      const c2 = new SmartRouterUsageCache({
        statePath: join(dir, "ord2.json"),
        now: () => NOW,
        probeUsage: async () => [fullAvailable],
        readProviderMetaResult: async () => ({ readError: false, meta: [] }),
        probeExtendedProfiles: async () => [emptyAvailable],
      });
      const [r1, r2] = await Promise.all([
        c1.refreshUsage(null, { forceRefresh: true }),
        c2.refreshUsage(null, { forceRefresh: true }),
      ]);
      expect(r1[0]?.windows.length).toBe(1);
      expect(r2[0]?.windows.length).toBe(1);
      expect(r1[0]?.windows[0]?.usedPct).toBe(99);
      expect(r2[0]?.windows[0]?.usedPct).toBe(99);

      // H7: runWithProviderMutationLock blocks concurrent login start while mutation runs, and cancel clears refreshState
      let releaseMutation!: () => void;
      const lockedChild = new FakeChildProcess();
      const loginMgr = new AccountLoginManager({
        startupTimeoutMs: 300,
        postLoginRefreshWaitMs: 500,
        resolveTarget: async () => ({
          providerId: "codex-lock",
          family: "codex",
          isolatedHome: "/Users/example/.ai-accounts/codex/lock",
          label: "Codex · lock",
        }),
        spawnCli: () => {
          setTimeout(() => {
            lockedChild.stdout.write("https://auth.openai.com/codex/device\nABCD-12345\n");
          }, 5);
          return lockedChild as unknown as ChildProcess;
        },
        verifyPostLogin: async () => ({ ok: true, accountLabel: "lock@example.com" }),
        onLoginSucceeded: () => new Promise<void>(() => {}),
      });
      const s1 = await loginMgr.start("codex-lock");
      // Enter verifying + refreshing, verify M1 consistency, then cancel and confirm refreshState cleared
      lockedChild.finish(0);
      await new Promise((r) => setTimeout(r, 20));
      expect(loginMgr.getStatus(s1.sessionId).refreshState).toBe("refreshing");
      expect(
        deriveAccountLifecycleState({
          enabled: true,
          authStatus: "unauthenticated",
          activeLoginStatus: "verifying",
          refreshState: "refreshing",
        }),
      ).toBe("authenticated_refreshing");
      loginMgr.cancel(s1.sessionId);
      expect(loginMgr.getStatus(s1.sessionId).refreshState).toBe("idle");
      expect(loginMgr.getLatestRefreshState("codex-lock")).toBeNull();

      // Mutation barrier rejects concurrent start while mutation is in progress
      const mutPromise = loginMgr.runWithProviderMutationLock("codex-lock", async () => {
        await new Promise<void>((r) => {
          releaseMutation = r;
        });
        return "deleted";
      });
      await new Promise((r) => setTimeout(r, 10));
      await expect(loginMgr.start("codex-lock")).rejects.toThrow("正在变更或移除中");
      releaseMutation();
      expect(await mutPromise).toBe("deleted");
      loginMgr.dispose();

      // H3: ErrorRetryCoordinator loads providerMeta instead of relying on empty peek cache, and switch tool fails closed on remote/unknown host
      const metaCache = new SmartRouterUsageCache({
        statePath: join(dir, "h3.json"),
        now: () => NOW,
        readProviderMetaResult: async () => ({
          readError: false,
          meta: [
            {
              id: "work",
              label: "Work",
              extendsProvider: "claude",
              baseFamily: "claude",
              enabled: true,
              isCustomProfile: true,
              billingMode: "subscription",
              hasApiKeyEnv: false,
              baseUrlHost: null,
              isolatedHomePath: "/Users/example/.ai-accounts/claude/work",
              authStatus: "authenticated",
              accountLabel: null,
            },
          ],
        }),
      });
      // Confirm peek is empty before triggerNow
      expect(metaCache.peekProviderMeta()).toEqual([]);
      let sentPromptCount = 0;
      const retryCoord = new ErrorRetryCoordinator(
        { reportFailure: async () => {} } as never,
        {
          indexPath: join(dir, "retry-idx.json"),
          legacyIndexPath: join(dir, "retry-legacy.json"),
          now: () => NOW,
          isEnabled: () => true,
          getConfig: () => parseSmartRouterConfig({ cluster: { disabledFamilies: ["claude"] } }),
          usageCache: metaCache,
        },
      );
      const retryMeta = {
        [ERROR_RETRY_METADATA_KEY]: {
          jobId: "job-1",
          provider: "work",
          model: "claude-opus-5-5",
          category: "process_exit",
          reasonMessage: "exit",
          stoppedAt: new Date(NOW - 5_000).toISOString(),
          dueAt: new Date(NOW - 1_000).toISOString(),
          baseline: new Date(NOW - 10_000).toISOString(),
          attempts: 0,
          maxAttempts: 2,
          lastSentAt: null,
          status: "waiting",
          statusNote: "waiting",
          history: [],
        },
      };
      let retiredRetryKey = false;
      const fakeRetryPaseo = {
        agents: {
          ref: () => ({
            refresh: async () => ({
              agent: {
                id: "ag-work",
                provider: "work",
                model: "claude-opus-5-5",
                cwd: "/tmp",
                status: "idle",
                activeTurn: null,
                archivedAt: null,
                lastUserMessageAt: new Date(NOW - 10_000).toISOString(),
                metadata: retryMeta,
              },
            }),
            setMetadata: async (patch: Record<string, unknown>) => {
              if (patch[ERROR_RETRY_METADATA_KEY] === null) retiredRetryKey = true;
            },
            send: async () => {
              sentPromptCount += 1;
            },
          }),
        },
      };
      const triggerRes = await retryCoord.triggerNow(
        { agentId: "ag-work", jobId: "job-1" },
        fakeRetryPaseo as never,
      );
      expect(triggerRes.triggered).toBe(false);
      expect(sentPromptCount).toBe(0);
      expect(retiredRetryKey).toBe(true);
      expect(metaCache.peekProviderMeta().length).toBe(1);
      retryCoord.dispose();

      // Switch tool fails closed when remote host disables target family or is unreachable
      const remoteSwitchTool = createSwitchAgentProviderTool({
        getConfig: () => parseSmartRouterConfig({ cluster: { disabledFamilies: [] } }),
        fetchRemoteHostHealth: async () => ({
          serverId: "srv_remote",
          label: "Remote Node",
          isSelf: false,
          online: true,
          sampledAt: new Date(NOW).toISOString(),
          state: "ready",
          reason: "空闲可用",
          hostRole: "compute",
          preferredForHeavy: true,
          hostNote: "",
          cpuCores: 8,
          loadAvg1m: 1,
          cpuBusyPct: 10,
          totalMemoryGiB: 16,
          availableMemoryGiB: 12,
          freeDiskGiB: 50,
          runningAgents: 0,
          maxRunningAgents: 2,
          busyProcessMatches: [],
          availableProviders: ["codex"],
          availableFamilies: ["codex"],
          disabledFamilies: ["claude"],
          providerFamilies: { codex: "codex" },
          eligibleForOffload: true,
          telemetrySource: "smart_router_rpc",
        }),
      });
      await expect(
        remoteSwitchTool.execute(
          {
            agentId: "ag-r1",
            serverId: "srv_remote",
            provider: "claude",
            model: "claude-opus-5-5",
            prompt: "go",
          },
          {
            paseo: {
              hosts: { list: async () => ({ self: { serverId: "srv_local" }, hosts: [] }) },
            } as never,
          } as never,
        ),
      ).rejects.toThrow("禁用");

      // H2 & H4 end-to-end against real `contribute(server)`:
      // 1. Cold-start awaits settings.read(); transient `loading` retains lastTrustedDisabledFamilies.
      // 2. Repeated preview & cluster-status calls converge with ZERO self-invalidation epoch drift.
      // 3. Subscription buffers events emitted while initial snapshot push is awaiting.
      let releaseInitialRead!: () => void;
      let settingsListener: ((s: { status: string; values?: unknown }) => void) | null = null;
      const rpcHandlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
      const hooks = new Map<string, (payload: unknown, ctx: unknown) => Promise<unknown>>();

      const fakeServer = {
        registerSettings: () => ({
          read: async () => {
            await new Promise<void>((r) => {
              releaseInitialRead = r;
            });
            return {
              status: "ready",
              values: parseSmartRouterConfig({
                cluster: { disabledFamilies: ["claude"] },
                policy: { providerStatus: { enabled: false } },
              }),
            };
          },
          subscribe: (fn: (s: { status: string; values?: unknown }) => void) => {
            settingsListener = fn;
            return () => {};
          },
        }),
        registerProvider: () => {},
        registerUsageSource: () => {},
        handle: (def: { name: string }, handler: (input: unknown, ctx: unknown) => Promise<unknown>) => {
          rpcHandlers.set(def.name, handler);
        },
        addHook: (name: string, handler: (payload: unknown, ctx: unknown) => Promise<unknown>) => {
          hooks.set(name, handler);
          return () => {};
        },
      };

      const prevHome = process.env.PASEO_HOME;
      process.env.PASEO_HOME = dir;
      await writeFile(join(dir, "config.json"), JSON.stringify({ agents: { providers: {} } }), "utf8");
      const stableReports: NormalizedUsageReport[] = [
        {
          sourceId: "codex",
          status: "available",
          planLabel: "prolite",
          accountLabel: "stable@example.com",
          authStatus: "authenticated",
          windows: [
            {
              id: "weekly",
              label: "Weekly",
              usedPct: 25,
              remainingPct: 75,
              resetsAt: new Date(NOW + 96 * 3_600_000).toISOString(),
              durationSeconds: 604800,
            },
          ],
          balances: [],
        },
      ];
      const disposePlugin = createSmartRouterServer(fakeServer as never, {
        usageCacheDeps: {
          statePath: join(dir, "router-state.json"),
          now: () => NOW,
          probeUsage: async () => stableReports,
          readDisabledProviders: async () => new Set<string>(),
          readProviderMetaResult: async () => ({ readError: false, meta: [] }),
          probeExtendedProfiles: async () => [],
        },
        discoverRetainedDirs: async () => [],
      });
      try {
        const fakePaseo = {
          providers: {
            snapshot: async () => ({
              providers: [
                { provider: "codex", label: "Codex", available: true },
                { provider: "claude", label: "Claude", available: true },
              ],
            }),
            refresh: async () => {},
            listUsage: async () => ({ providers: [] }),
          },
          hosts: { list: async () => ({ self: { serverId: "srv_a", label: "Host A" }, hosts: [] }) },
          agents: { list: async () => ({ entries: [] }) },
        };

        // Cold-start create hook waits for initial settings.read() instead of allowing disabled Claude!
        const createBeforeHook = hooks.get("agent.create.before")!;
        const coldCreateP = createBeforeHook(
          {
            request: {
              config: { provider: "claude", cwd: "/tmp/proj", model: "claude-opus-5-5" },
              workspaceId: "ws-1",
            },
          },
          { paseo: fakePaseo },
        );
        releaseInitialRead();
        await expect(coldCreateP).rejects.toThrow("禁用");

        // Transient `loading` settings state must STILL enforce lastTrustedDisabledFamilies!
        settingsListener?.({ status: "loading" });
        await expect(
          createBeforeHook(
            {
              request: {
                config: { provider: "claude", cwd: "/tmp/proj", model: "claude-opus-5-5" },
                workspaceId: "ws-1",
              },
            },
            { paseo: fakePaseo },
          ),
        ).rejects.toThrow("禁用");
        settingsListener?.({
          status: "ready",
          values: parseSmartRouterConfig({
            cluster: { disabledFamilies: ["claude"] },
            policy: { providerStatus: { enabled: false } },
          }),
        });

        // H4: Repeated preview & cluster-status reads (including forced refresh with unchanged data)
        // must converge with ZERO self-invalidation epoch drift!
        const previewHandler = rpcHandlers.get(routerPreviewRpc.name)!;
        const clusterHandler = rpcHandlers.get(clusterStatusRpc.name)!;
        const p1 = (await previewHandler({}, { paseo: fakePaseo })) as { stateEpoch?: number };
        const p2 = (await previewHandler({ refreshUsage: true }, { paseo: fakePaseo })) as {
          stateEpoch?: number;
        };
        const cl1 = (await clusterHandler({ refresh: false }, { paseo: fakePaseo })) as {
          stateEpoch?: number;
        };
        const p3 = (await previewHandler({}, { paseo: fakePaseo })) as { stateEpoch?: number };
        const cl2 = (await clusterHandler({ refresh: true }, { paseo: fakePaseo })) as {
          stateEpoch?: number;
        };
        expect(p1.stateEpoch).toBeDefined();
        expect(p2.stateEpoch).toBe(p1.stateEpoch);
        expect(cl1.stateEpoch).toBe(p1.stateEpoch);
        expect(p3.stateEpoch).toBe(p1.stateEpoch);
        expect(cl2.stateEpoch).toBe(p1.stateEpoch);

        // H4: Subscription buffers settings_changed emitted while initial snapshot push is awaiting!
        const subHandler = rpcHandlers.get(accountStateEventsSub.name)!;
        const ac = new AbortController();
        const received: AccountStateEvent[] = [];
        let releaseInitialPush!: () => void;
        let firstPush = true;
        const subDone = subHandler(
          {},
          {
            paseo: fakePaseo,
            signal: ac.signal,
            push: async (ev: AccountStateEvent) => {
              if (firstPush) {
                firstPush = false;
                await new Promise<void>((r) => {
                  releaseInitialPush = r;
                });
              }
              received.push(ev);
            },
          },
        );
        await new Promise((r) => setTimeout(r, 10));
        // Emit a real settings change while initial snapshot push is blocked!
        settingsListener?.({
          status: "ready",
          values: parseSmartRouterConfig({
            cluster: { disabledFamilies: ["claude"] },
            policy: { providerStatus: { enabled: false } },
          }),
        });
        releaseInitialPush();
        await new Promise((r) => setTimeout(r, 15));
        ac.abort();
        await subDone;
        expect(received.length).toBeGreaterThanOrEqual(2);
        expect(received[0]?.reason).toBe("snapshot");
        expect(received.some((e) => e.reason === "settings_changed")).toBe(true);
      } finally {
        disposePlugin();
        if (prevHome === undefined) delete process.env.PASEO_HOME;
        else process.env.PASEO_HOME = prevHome;
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("CL-1, CL-3, CL-7: strips legacy config env on edit, scopes detectApiKeyEnv by family, and avoids disk pollution or unreadable config deletion on failure", async () => {
    const fakeHome = await mkdtemp(join(tmpdir(), "sr-cl137-home-"));
    const fakePaseo = await mkdtemp(join(tmpdir(), "sr-cl137-paseo-"));
    try {
      // Seed ~/.codex/AGENTS.md so prepareIsolatedCodexHome creates symlinks (reproducing CL-7a non-empty dir leak)
      await mkdir(join(fakeHome, ".codex"), { recursive: true, mode: 0o700 });
      await writeFile(join(fakeHome, ".codex", "AGENTS.md"), "# agents\n", "utf8");

      const legacyCodexDir = join(fakeHome, ".ai-accounts", "codex", "legacy-api");
      await mkdir(legacyCodexDir, { recursive: true, mode: 0o700 });
      await chmod(legacyCodexDir, 0o700);
      await writeFile(
        join(legacyCodexDir, "auth.json"),
        JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: "sk-old" }),
        { mode: 0o600 },
      );

      const legacyClaudeDir = join(fakeHome, ".ai-accounts", "claude", "legacy-claude");
      await mkdir(legacyClaudeDir, { recursive: true, mode: 0o700 });
      await chmod(legacyClaudeDir, 0o700);
      await writeFile(
        join(legacyClaudeDir, "settings.json"),
        JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: "tok-old", CUSTOM_KEEP: "1" } }),
        { mode: 0o600 },
      );

      const subCodexDir = join(fakeHome, ".ai-accounts", "codex", "sub-tavily");
      await mkdir(subCodexDir, { recursive: true, mode: 0o700 });
      await chmod(subCodexDir, 0o700);
      await writeFile(
        join(subCodexDir, "auth.json"),
        JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: "acct-sub", access_token: "tok" } }),
        { mode: 0o600 },
      );

      const childOfKeyDir = join(fakeHome, ".ai-accounts", "codex", "child-of-key");
      await mkdir(childOfKeyDir, { recursive: true, mode: 0o700 });
      await chmod(childOfKeyDir, 0o700);

      const configPath = join(fakePaseo, "config.json");
      await writeFile(
        configPath,
        JSON.stringify(
          {
            agents: {
              providers: {
                codex: { enabled: true },
                claude: { enabled: true },
                "codex-parent-key": { extends: "codex", enabled: true, env: { OPENAI_API_KEY: "sk-parent" } },
                "codex-child-of-key": {
                  extends: "codex-parent-key",
                  enabled: true,
                  env: { CODEX_HOME: childOfKeyDir },
                },
                "codex-legacy-api": {
                  extends: "codex",
                  enabled: true,
                  label: "Legacy Codex API",
                  env: {
                    CODEX_HOME: legacyCodexDir,
                    OPENAI_API_KEY: "sk-old",
                    CODEX_API_KEY: "sk-old-2",
                    OPENAI_BASE_URL: "https://old.example/v1",
                    TAVILY_API_KEY: "tvly-keep",
                  },
                },
                "claude-legacy-api": {
                  extends: "claude",
                  enabled: true,
                  label: "Legacy Claude API",
                  env: {
                    CLAUDE_CONFIG_DIR: legacyClaudeDir,
                    ANTHROPIC_API_KEY: "sk-ant-old",
                    ANTHROPIC_AUTH_TOKEN: "tok-old-env",
                    ANTHROPIC_BASE_URL: "https://old-claude.example",
                  },
                },
                "codex-sub-tavily": {
                  extends: "codex",
                  enabled: true,
                  env: { CODEX_HOME: subCodexDir, TAVILY_API_KEY: "tvly-123" },
                },
                "codex-api-family": {
                  extends: "codex",
                  enabled: true,
                  env: { CODEX_API_KEY: "sk-codex-family" },
                },
                "claude-auth-token": {
                  extends: "claude",
                  enabled: true,
                  env: { ANTHROPIC_AUTH_TOKEN: "tok-claude-family" },
                },
                "base-chain": {
                  extends: "codex",
                  enabled: true,
                },
                "work-chain": {
                  extends: "base-chain",
                  enabled: true,
                  env: { OTHER_API_KEY: "non-codex-key" },
                },
              },
            },
          },
          null,
          2,
        ),
        { mode: 0o600 },
      );

      // CL-3: Unrelated TAVILY_API_KEY (including across transitive extends chains) does NOT mark subscription codex slot as metered, while family keys do.
      const metaBefore = await readHostProviderMetaResult({ paseoHome: fakePaseo, homeOverride: fakeHome });
      expect(metaBefore.meta.find((m) => m.id === "codex-sub-tavily")).toMatchObject({
        hasApiKeyEnv: false,
        billingMode: "subscription",
      });
      expect(metaBefore.meta.find((m) => m.id === "work-chain")).toMatchObject({
        baseFamily: "codex",
        hasApiKeyEnv: false,
        billingMode: "subscription",
      });
      expect(metaBefore.meta.find((m) => m.id === "codex-api-family")).toMatchObject({
        hasApiKeyEnv: true,
        billingMode: "metered",
      });
      expect(metaBefore.meta.find((m) => m.id === "claude-auth-token")).toMatchObject({
        hasApiKeyEnv: true,
        billingMode: "metered",
      });

      // CL-1: Editing legacy Codex slot strips OPENAI_API_KEY/CODEX_API_KEY/OPENAI_BASE_URL from config.json,
      // keeps unrelated env (TAVILY_API_KEY), normalizes auth_mode in auth.json, and updates baseUrlHost.
      await manageNativeProviderProfile(
        {
          action: "edit",
          id: "codex-legacy-api",
          apiKey: "sk-new-codex",
          baseUrl: "https://new.example/v1",
        },
        {
          paseoHome: fakePaseo,
          homeOverride: fakeHome,
          reloadConfig: async () => ({ restartRequired: false }),
        },
      );
      const savedCfg = JSON.parse(await readFile(configPath, "utf8"));
      const codexEnvAfter = savedCfg.agents.providers["codex-legacy-api"].env;
      expect(codexEnvAfter.OPENAI_API_KEY).toBeUndefined();
      expect(codexEnvAfter.CODEX_API_KEY).toBeUndefined();
      expect(codexEnvAfter.OPENAI_BASE_URL).toBeUndefined();
      expect(codexEnvAfter.TAVILY_API_KEY).toBe("tvly-keep");
      const codexAuthAfter = JSON.parse(await readFile(join(legacyCodexDir, "auth.json"), "utf8"));
      expect(codexAuthAfter.OPENAI_API_KEY).toBe("sk-new-codex");
      expect(codexAuthAfter.auth_mode).toBe("apikey");
      const metaAfter = await readHostProviderMetaResult({ paseoHome: fakePaseo, homeOverride: fakeHome });
      expect(metaAfter.meta.find((m) => m.id === "codex-legacy-api")?.baseUrlHost).toBe("new.example");

      // CL-1: Rotating only apiKey on legacy Claude slot migrates legacy ANTHROPIC_BASE_URL into settings.json,
      // strips config.json env keys + stale ANTHROPIC_AUTH_TOKEN in settings.json.
      await manageNativeProviderProfile(
        { action: "edit", id: "claude-legacy-api", apiKey: "sk-ant-rotated" },
        {
          paseoHome: fakePaseo,
          homeOverride: fakeHome,
          reloadConfig: async () => ({ restartRequired: false }),
        },
      );
      const savedCfg2 = JSON.parse(await readFile(configPath, "utf8"));
      const claudeEnvAfter = savedCfg2.agents.providers["claude-legacy-api"].env;
      expect(claudeEnvAfter.ANTHROPIC_API_KEY).toBeUndefined();
      expect(claudeEnvAfter.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
      expect(claudeEnvAfter.ANTHROPIC_BASE_URL).toBeUndefined();
      const claudeSettingsAfter = JSON.parse(await readFile(join(legacyClaudeDir, "settings.json"), "utf8"));
      expect(claudeSettingsAfter.env.ANTHROPIC_API_KEY).toBe("sk-ant-rotated");
      expect(claudeSettingsAfter.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
      expect(claudeSettingsAfter.env.ANTHROPIC_BASE_URL).toBe("https://old-claude.example");
      expect(claudeSettingsAfter.env.CUSTOM_KEEP).toBe("1");

      // CL-1: Inherited parent credential env conflict is rejected on edit.
      await expect(
        manageNativeProviderProfile(
          { action: "edit", id: "codex-child-of-key", apiKey: "sk-child" },
          {
            paseoHome: fakePaseo,
            homeOverride: fakeHome,
            reloadConfig: async () => ({ restartRequired: false }),
          },
        ),
      ).rejects.toThrow(/父配置|继承/);

      // CL-7a: create with invalid baseUrl leaves zero leaked directory, so fixing URL and retrying succeeds.
      await expect(
        manageNativeProviderProfile(
          {
            action: "create",
            id: "codex-retry-url",
            extendsProvider: "codex",
            label: "Retry URL",
            kind: "api_key",
            apiKey: "sk-retry",
            baseUrl: "not-a-url",
          },
          {
            paseoHome: fakePaseo,
            homeOverride: fakeHome,
            reloadConfig: async () => ({ restartRequired: false }),
          },
        ),
      ).rejects.toThrow(/Base URL/);
      const retryCreate = await manageNativeProviderProfile(
        {
          action: "create",
          id: "codex-retry-url",
          extendsProvider: "codex",
          label: "Retry URL",
          kind: "api_key",
          apiKey: "sk-retry",
          baseUrl: "https://retry.example/v1",
        },
        {
          paseoHome: fakePaseo,
          homeOverride: fakeHome,
          reloadConfig: async () => ({ restartRequired: false }),
        },
      );
      expect(retryCreate.ok).toBe(true);

      // CL-7b: edit on slot with unreadable config.toml (chmod 0000) must reject upfront and NEVER delete config.toml.
      const tomlPath = join(legacyCodexDir, "config.toml");
      await chmod(tomlPath, 0o000);
      try {
        await expect(
          manageNativeProviderProfile(
            {
              action: "edit",
              id: "codex-legacy-api",
              apiKey: "sk-fail",
              baseUrl: "https://fail.example/v1",
            },
            {
              paseoHome: fakePaseo,
              homeOverride: fakeHome,
              reloadConfig: async () => {
                throw new Error("simulated reload failure");
              },
            },
          ),
        ).rejects.toThrow(/不可读/);
      } finally {
        await chmod(tomlPath, 0o600);
      }
      const preservedToml = await readFile(tomlPath, "utf8");
      expect(preservedToml).toContain("https://new.example/v1");

      // CL-7c: Corrupt TOML key-value line (`model =`) is rejected before writing, and failed create rollback
      // uses non-recursive rmdir so concurrent sibling files under ~/.ai-accounts/codex are preserved.
      const prevAuthBeforeCorrupt = await readFile(join(legacyCodexDir, "auth.json"), "utf8");
      await writeFile(tomlPath, "model =\n", { mode: 0o600 });
      await expect(
        manageNativeProviderProfile(
          {
            action: "edit",
            id: "codex-legacy-api",
            apiKey: "sk-should-not-write",
            baseUrl: "https://corrupt.example/v1",
          },
          {
            paseoHome: fakePaseo,
            homeOverride: fakeHome,
            reloadConfig: async () => ({ restartRequired: false }),
          },
        ),
      ).rejects.toThrow(/语法损坏/);
      expect(await readFile(join(legacyCodexDir, "auth.json"), "utf8")).toBe(prevAuthBeforeCorrupt);

      const siblingMarker = join(fakeHome, ".ai-accounts", "codex", "sibling-keep.txt");
      await expect(
        manageNativeProviderProfile(
          {
            action: "create",
            id: "codex-rollback-safe",
            extendsProvider: "codex",
            label: "Rollback Safe",
            kind: "api_key",
            apiKey: "sk-rb",
          },
          {
            paseoHome: fakePaseo,
            homeOverride: fakeHome,
            reloadConfig: async () => {
              await writeFile(siblingMarker, "concurrent-sibling", "utf8");
              throw new Error("reload failed");
            },
          },
        ),
      ).rejects.toThrow(/重载失败/);
      expect(await readFile(siblingMarker, "utf8")).toBe("concurrent-sibling");
    } finally {
      await rm(fakeHome, { recursive: true, force: true });
      await rm(fakePaseo, { recursive: true, force: true });
    }
  });
});
