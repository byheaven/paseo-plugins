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
import { manageProviderProfileInputSchema } from "../shared/rpc";
import { parseSmartRouterConfig } from "../shared/settings";
import { resolveSmartRoute } from "../shared/routing-engine";
import type { NormalizedUsageReport } from "../shared/usage-types";
import { AccountLoginManager } from "./account-login";
import { ClusterHealthCollector } from "./cluster-health";
import { CooldownStore } from "./cooldown-store";
import { DecisionLogStore } from "./decision-log";
import {
  inspectClaudeIsolatedHome,
  probeExtendedProfileUsages,
  probeIsolatedClaudeAuth,
  probeIsolatedClaudeProfile,
} from "./engine-profile-probes";
import {
  discoverRetainedAccountDirs,
  manageNativeProviderProfile,
} from "./provider-profile-store";
import { buildRouterPreview, handleAgentCreateBefore } from "./route-hook";
import { HostStateEpochTracker } from "./state-epoch";
import { createSwitchAgentProviderTool } from "./switch-tool";
import { SmartRouterUsageCache } from "./usage-cache";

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
        const inspected = await inspectClaudeIsolatedHome(claudeDir);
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
      expect((await inspectClaudeIsolatedHome(slotDir, { platform: "darwin" })).authStatus).toBe("unknown");
      expect((await inspectClaudeIsolatedHome(slotDir, { platform: "linux" })).authStatus).toBe("unauthenticated");

      // Empty {} .credentials.json is rejected
      await writeFile(join(slotDir, ".credentials.json"), "{}", "utf8");
      expect((await inspectClaudeIsolatedHome(slotDir, { platform: "darwin" })).authStatus).toBe("unauthenticated");

      // Valid OAuth .credentials.json marks authenticated
      await writeFile(
        join(slotDir, ".credentials.json"),
        JSON.stringify({ claudeAiOauth: { accessToken: "tok_123" } }),
        "utf8",
      );
      expect((await inspectClaudeIsolatedHome(slotDir, { platform: "linux" })).authStatus).toBe("authenticated");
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
});
