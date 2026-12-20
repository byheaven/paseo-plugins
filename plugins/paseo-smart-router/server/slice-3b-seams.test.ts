import { describe, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { ProviderBaseFamily } from "../shared/provider-family";
import { parseSmartRouterConfig } from "../shared/settings";
import type { NormalizedUsageReport } from "../shared/usage-types";
import { AccountLoginManager } from "./account-login";
import { DecisionLogStore } from "./decision-log";
import {
  manageNativeProviderProfile,
  patchCodexConfigToml,
} from "./provider-profile-store";
import { buildRouterPreview } from "./route-hook";
import { HostStateEpochTracker } from "./state-epoch";
import { SmartRouterUsageCache } from "./usage-cache";

class FakeChildProcess extends EventEmitter {
  pid = 77777;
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

async function listTreeSnapshot(root: string): Promise<Array<{ rel: string; mode: number; isSymlink: boolean }>> {
  const out: Array<{ rel: string; mode: number; isSymlink: boolean }> = [];
  const walk = async (dir: string, prefix: string) => {
    const entries = (await readdir(dir)).sort();
    for (const name of entries) {
      const full = join(dir, name);
      const st = await lstat(full);
      const rel = prefix ? `${prefix}/${name}` : name;
      out.push({ rel, mode: st.mode & 0o777, isSymlink: st.isSymbolicLink() });
      if (st.isDirectory() && !st.isSymbolicLink()) {
        await walk(full, rel);
      }
    }
  };
  await walk(root, "");
  return out;
}

describe("Slice 3B server contract & seam regression tests", () => {
  test("H2: queued manageNativeProviderProfile edit re-checks disabledFamilies after acquiring config write lock", async () => {
    const home = await mkdtemp(join(tmpdir(), "sr-h2-lock-"));
    try {
      const paseoDir = join(home, ".paseo");
      await mkdir(paseoDir, { recursive: true, mode: 0o700 });
      const configPath = join(paseoDir, "config.json");
      const codexDir = join(home, ".ai-accounts", "codex", "slot-a");
      const claudeDir = join(home, ".ai-accounts", "claude", "slot-b");
      await mkdir(codexDir, { recursive: true, mode: 0o700 });
      await chmod(codexDir, 0o700);
      await mkdir(claudeDir, { recursive: true, mode: 0o700 });
      await chmod(claudeDir, 0o700);

      await writeFile(
        configPath,
        JSON.stringify(
          {
            agents: {
              providers: {
                "codex-a": {
                  extends: "codex",
                  label: "Codex A",
                  enabled: true,
                  env: { CODEX_HOME: codexDir },
                },
                "claude-b": {
                  extends: "claude",
                  label: "Claude B",
                  enabled: true,
                  env: { CLAUDE_CONFIG_DIR: claudeDir },
                },
              },
            },
          },
          null,
          2,
        ),
        "utf8",
      );

      let disabled: ProviderBaseFamily[] = [];
      let releaseFirstLock!: () => void;
      let firstEnteredLock!: () => void;
      const firstInLock = new Promise<void>((resolve) => {
        firstEnteredLock = resolve;
      });
      const holdFirst = new Promise<void>((resolve) => {
        releaseFirstLock = resolve;
      });

      // First edit holds the config write lock during reloadConfig.
      const firstEdit = manageNativeProviderProfile(
        { action: "edit", id: "codex-a", label: "Codex A Updated" },
        {
          paseoHome: paseoDir,
          homeOverride: home,
          getDisabledFamilies: () => disabled,
          reloadConfig: async () => {
            firstEnteredLock();
            await holdFirst;
            return { restartRequired: false };
          },
        },
      );

      await firstInLock;

      // Queue second edit on claude-b while lock is held and claude is still allowed.
      const secondEdit = manageNativeProviderProfile(
        { action: "edit", id: "claude-b", label: "Should Be Blocked" },
        {
          paseoHome: paseoDir,
          homeOverride: home,
          getDisabledFamilies: () => disabled,
          reloadConfig: async () => ({ restartRequired: false }),
        },
      );

      // Policy disables claude BEFORE the queued edit enters the lock!
      disabled = ["claude"];
      releaseFirstLock();

      await expect(firstEdit).resolves.toMatchObject({ ok: true, id: "codex-a" });
      await expect(secondEdit).rejects.toThrow(/禁用|disabled/i);

      const finalRaw = JSON.parse(await readFile(configPath, "utf8")) as {
        agents: { providers: Record<string, { label?: string }> };
      };
      expect(finalRaw.agents.providers["codex-a"]?.label).toBe("Codex A Updated");
      expect(finalRaw.agents.providers["claude-b"]?.label).toBe("Claude B");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("H2: AccountLoginManager.start aborts before spawning CLI when family becomes disabled during async resolve", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-h2-login-"));
    try {
      const targetHome = join(dir, "claude-work");
      await mkdir(targetHome, { recursive: true, mode: 0o700 });

      let disabled: ProviderBaseFamily[] = [];
      let spawnCount = 0;

      const mgr = new AccountLoginManager({
        getDisabledFamilies: () => disabled,
        resolveTarget: async () => {
          // Simulate host policy flipping mid-flight before session registration & CLI spawn.
          await new Promise((r) => setTimeout(r, 15));
          disabled = ["claude"];
          return {
            providerId: "claude-work",
            family: "claude",
            isolatedHome: targetHome,
            label: "Claude · work",
          };
        },
        spawnCli: () => {
          spawnCount += 1;
          return new FakeChildProcess() as unknown as ChildProcess;
        },
      });

      await expect(mgr.start("claude-work")).rejects.toThrow(/禁用|disabled/i);
      expect(spawnCount).toBe(0);
      mgr.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("H3: Codex safe edit preserves non-credential config.toml keys/sections (including quoted project headers) and auth.json extras", async () => {
    const home = await mkdtemp(join(tmpdir(), "sr-h3-codex-"));
    try {
      const paseoDir = join(home, ".paseo");
      const codexDir = join(home, ".ai-accounts", "codex", "api-slot");
      await mkdir(paseoDir, { recursive: true, mode: 0o700 });
      await mkdir(codexDir, { recursive: true, mode: 0o700 });
      await chmod(codexDir, 0o700);

      const originalToml = [
        "# User-managed Codex settings",
        'model = "gpt-5.4"',
        'approval_policy = "never"',
        'model_provider = "custom"',
        "",
        "[profiles.fast]",
        'model = "gpt-5.4-mini"',
        'reasoning_effort = "low"',
        "",
        '[projects."/workspace/demo-repo"]',
        'trust_level = "trusted"',
        "",
        "[mcp_servers.docs]",
        'command = "node"',
        "args = [",
        '  "--stdio",',
        '  "server.js"',
        "]",
        "",
        "[model_providers.custom]",
        'name = "Old Gateway"',
        'base_url = "https://old.example.com/v1"',
        'wire_api = "responses"',
        "requires_openai_auth = true",
        "",
      ].join("\n");

      await writeFile(join(codexDir, "config.toml"), originalToml, { mode: 0o600 });
      await writeFile(
        join(codexDir, "auth.json"),
        JSON.stringify(
          {
            OPENAI_API_KEY: "sk-old-secret",
            extra_token: "preserve-me",
            nested: { org: "team-demo" },
          },
          null,
          2,
        ),
        { mode: 0o600 },
      );

      const configPath = join(paseoDir, "config.json");
      await writeFile(
        configPath,
        JSON.stringify(
          {
            agents: {
              providers: {
                "codex-api": {
                  extends: "codex",
                  label: "Codex · API",
                  enabled: true,
                  env: { CODEX_HOME: codexDir },
                },
              },
            },
          },
          null,
          2,
        ),
        "utf8",
      );

      // Rotate key & change baseUrl.
      const res1 = await manageNativeProviderProfile(
        {
          action: "edit",
          id: "codex-api",
          apiKey: "sk-new-secret-1",
          baseUrl: "https://new-gateway.example.com/v1",
        },
        { paseoHome: paseoDir, homeOverride: home, reloadConfig: async () => ({ restartRequired: false }) },
      );
      expect(res1.ok).toBe(true);

      const updatedToml1 = await readFile(join(codexDir, "config.toml"), "utf8");
      expect(updatedToml1).toContain('model = "gpt-5.4"');
      expect(updatedToml1).toContain('approval_policy = "never"');
      expect(updatedToml1).toContain("[profiles.fast]");
      expect(updatedToml1).toContain('model = "gpt-5.4-mini"');
      expect(updatedToml1).toContain('[projects."/workspace/demo-repo"]');
      expect(updatedToml1).toContain('trust_level = "trusted"');
      expect(updatedToml1).toContain("[mcp_servers.docs]");
      expect(updatedToml1).toContain('base_url = "https://new-gateway.example.com/v1"');
      expect(updatedToml1).not.toContain("https://old.example.com/v1");

      const updatedAuth1 = JSON.parse(await readFile(join(codexDir, "auth.json"), "utf8")) as Record<
        string,
        unknown
      >;
      expect(updatedAuth1.OPENAI_API_KEY).toBe("sk-new-secret-1");
      expect(updatedAuth1.extra_token).toBe("preserve-me");
      expect(updatedAuth1.nested).toEqual({ org: "team-demo" });

      // Clear baseUrl back to official endpoint while rotating key again.
      const res2 = await manageNativeProviderProfile(
        {
          action: "edit",
          id: "codex-api",
          apiKey: "sk-new-secret-2",
          baseUrl: "",
        },
        { paseoHome: paseoDir, homeOverride: home, reloadConfig: async () => ({ restartRequired: false }) },
      );
      expect(res2.ok).toBe(true);

      const updatedToml2 = await readFile(join(codexDir, "config.toml"), "utf8");
      expect(updatedToml2).toContain('model = "gpt-5.4"');
      expect(updatedToml2).toContain("[profiles.fast]");
      expect(updatedToml2).toContain('[projects."/workspace/demo-repo"]');
      expect(updatedToml2).not.toContain("[model_providers.custom]");
      expect(updatedToml2).not.toContain('model_provider = "custom"');

      // Corrupt TOML or malformed header must be refused without clobbering.
      expect(() => patchCodexConfigToml("[unterminated\nkey = 1\n", "https://a.example.com")).toThrow();
      expect(() => patchCodexConfigToml('args = [\n  "unclosed"\n', "https://a.example.com")).toThrow();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("H4: reattachExistingDir performs strictly ZERO writes, symlinks, or chmods across Codex, Claude, and Antigravity retained dirs", async () => {
    const home = await mkdtemp(join(tmpdir(), "sr-h4-reattach-"));
    try {
      const paseoDir = join(home, ".paseo");
      await mkdir(paseoDir, { recursive: true, mode: 0o700 });
      // Seed default ~/.codex/AGENTS.md and ~/.claude/CLAUDE.md so any stray init symlink logic WOULD trigger!
      const defaultCodex = join(home, ".codex");
      const defaultClaude = join(home, ".claude");
      const defaultAgy = join(home, ".gemini", "antigravity-cli");
      await mkdir(defaultCodex, { recursive: true, mode: 0o700 });
      await mkdir(defaultClaude, { recursive: true, mode: 0o700 });
      await mkdir(defaultAgy, { recursive: true, mode: 0o700 });
      await writeFile(join(defaultCodex, "AGENTS.md"), "# default codex", "utf8");
      await writeFile(join(defaultClaude, "CLAUDE.md"), "# default claude", "utf8");
      await writeFile(join(defaultAgy, "mcp_config.json"), "{}", "utf8");

      const codexRetained = join(home, ".ai-accounts", "codex", "old-codex");
      const claudeRetained = join(home, ".ai-accounts", "claude", "old-claude");
      const agyRetained = join(home, ".ai-accounts", "antigravity", "old-agy");

      for (const dir of [codexRetained, claudeRetained, agyRetained]) {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await chmod(dir, 0o700);
      }
      await writeFile(join(codexRetained, "auth.json"), '{"tokens":{"id_token":"demo"}}', {
        mode: 0o600,
      });
      await writeFile(join(claudeRetained, ".credentials.json"), '{"claudeAiOauth":{"accessToken":"demo"}}', {
        mode: 0o600,
      });
      await writeFile(join(agyRetained, "marker.txt"), "keep", { mode: 0o640 });

      const codexBefore = await listTreeSnapshot(codexRetained);
      const claudeBefore = await listTreeSnapshot(claudeRetained);
      const agyBefore = await listTreeSnapshot(agyRetained);

      const configPath = join(paseoDir, "config.json");
      await writeFile(configPath, JSON.stringify({ agents: { providers: {} } }, null, 2), "utf8");

      const r1 = await manageNativeProviderProfile(
        {
          action: "create",
          id: "codex-reattached",
          extendsProvider: "codex",
          label: "Codex · Reattached",
          kind: "subscription_isolated",
          isolatedHomePath: "~/.ai-accounts/codex/old-codex",
          reattachExistingDir: true,
          enabled: true,
        },
        { paseoHome: paseoDir, homeOverride: home, reloadConfig: async () => ({ restartRequired: false }) },
      );
      expect(r1.reattached).toBe(true);

      const r2 = await manageNativeProviderProfile(
        {
          action: "create",
          id: "claude-reattached",
          extendsProvider: "claude",
          label: "Claude · Reattached",
          kind: "subscription_isolated",
          isolatedHomePath: "~/.ai-accounts/claude/old-claude",
          reattachExistingDir: true,
          enabled: true,
        },
        { paseoHome: paseoDir, homeOverride: home, reloadConfig: async () => ({ restartRequired: false }) },
      );
      expect(r2.reattached).toBe(true);

      const baseline = await readFile(configPath, "utf8");
      const isolated = {
        action: "create", id: "better-paseo-antigravity-fresh", extendsProvider: "better-paseo-antigravity",
        label: "Antigravity", kind: "subscription_isolated",
      } as const;
      const unavailable = {
        paseoHome: paseoDir, homeOverride: home, reloadConfig: async () => ({ restartRequired: false }),
        canRegisterAntigravityProfiles: async () => false,
      };
      await expect(manageNativeProviderProfile(isolated, unavailable)).rejects.toThrow("Antigravity");
      await expect(manageNativeProviderProfile({
        ...isolated, isolatedHomePath: "~/.ai-accounts/antigravity/old-agy", reattachExistingDir: true,
      }, unavailable)).rejects.toThrow("Antigravity");
      expect(await readFile(configPath, "utf8")).toBe(baseline);
      expect(await readdir(join(home, ".ai-accounts", "antigravity"))).toEqual(["old-agy"]);

      const r3 = await manageNativeProviderProfile(
        {
          action: "create",
          id: "better-paseo-antigravity-reattached",
          extendsProvider: "better-paseo-antigravity",
          label: "Antigravity · Reattached",
          kind: "subscription_isolated",
          isolatedHomePath: "~/.ai-accounts/antigravity/old-agy",
          reattachExistingDir: true,
          enabled: true,
        },
        { ...unavailable, canRegisterAntigravityProfiles: async () => true },
      );
      expect(r3.reattached).toBe(true);

      expect(await listTreeSnapshot(codexRetained)).toEqual(codexBefore);
      expect(await listTreeSnapshot(claudeRetained)).toEqual(claudeBefore);
      expect(await listTreeSnapshot(agyRetained)).toEqual(agyBefore);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("H8: buildRouterPreview re-reads live config on mid-flight retry so new stateEpoch never labels stale routes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-h8-preview-"));
    try {
      const beforeConfig = parseSmartRouterConfig({
        routes: [
          {
            id: "before",
            name: "Before Route",
            candidates: [{ provider: "codex", model: "gpt-5", tier: "primary" }],
          },
        ],
      });
      const afterConfig = parseSmartRouterConfig({
        routes: [
          {
            id: "after",
            name: "After Route",
            candidates: [{ provider: "codex", model: "gpt-5", tier: "primary" }],
          },
        ],
      });

      let liveConfig = beforeConfig;
      const stateEpoch = new HostStateEpochTracker({ instanceId: "inst-h8" });
      let probeCalls = 0;

      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        now: () => Date.parse("2026-12-15T12:00:00Z"),
        probeUsage: async () => {
          probeCalls += 1;
          if (probeCalls === 1) {
            // Mutate live config AND bump epoch mid-read!
            liveConfig = afterConfig;
            stateEpoch.bump("config_updated");
          }
          return [];
        },
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta: [] }),
      });

      const fakePaseo = {
        providers: {
          snapshot: async () => ({
            providers: [{ provider: "codex", label: "Codex", available: true }],
          }),
        },
      };

      const preview = await buildRouterPreview({
        paseo: fakePaseo as never,
        config: liveConfig,
        getConfig: () => liveConfig,
        usageCache: cache,
        decisionLog: new DecisionLogStore(join(dir, "decisions.json")),
        stateEpoch,
        refreshUsage: true,
        now: () => Date.parse("2026-12-15T12:00:00Z"),
      });

      expect(preview.stateEpoch).toBe(1);
      expect(preview.routes.map((r) => r.routeId)).toEqual(["after"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("Medium 3: subsequent verified quota probe clears stale timed_out/failed login refresh degradation while pre-login cache does not", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-m3-degraded-"));
    try {
      let nowMs = Date.parse("2026-12-15T12:00:00Z");
      const degradedAtMs = Date.parse("2026-12-15T12:00:10Z");
      let latestRefresh: "timed_out" | null = "timed_out";

      const config = parseSmartRouterConfig({
        routes: [{ id: "main", name: "Main", candidates: [{ provider: "codex-work", model: "gpt-5", tier: "primary" }] }],
      });

      const validReport = (): NormalizedUsageReport => ({
        sourceId: "codex-work",
        status: "available",
        planLabel: "Pro",
        accountLabel: "work@example.com",
        authStatus: "authenticated",
        windows: [{ id: "weekly", label: "周额度", usedPct: 12, remainingPct: 88, resetsAt: null }],
        balances: [],
      });

      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        now: () => nowMs,
        probeUsage: async () => [validReport()],
        probeExtendedProfiles: async () => [],
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({
          readError: false,
          meta: [
            {
              id: "codex-work",
              label: "Codex · work",
              extendsProvider: "codex",
              baseFamily: "codex",
              enabled: true,
              isCustomProfile: true,
              billingMode: "subscription",
              hasApiKeyEnv: false,
              baseUrlHost: null,
              isolatedHomePath: join(dir, "codex-work"),
              authStatus: "authenticated",
              accountLabel: "work@example.com",
            },
          ],
        }),
      });

      const fakePaseo = {
        providers: {
          snapshot: async () => ({
            providers: [{ provider: "codex-work", label: "Codex · work", available: true }],
          }),
        },
      };
      const fakeLogin = {
        getActiveLoginStatus: () => null,
        getLatestRefreshState: () => latestRefresh,
        getLatestRefreshStateUpdatedAt: () => (latestRefresh ? degradedAtMs : null),
        clearProviderRefreshState: () => {
          latestRefresh = null;
        },
      };

      // Step 1: Prime cache at 12:00:00 (BEFORE degradedAtMs 12:00:10).
      await cache.refreshUsage(null, { forceRefresh: true });

      // Step 2: Non-forced preview at 12:00:20 (within 60s FRESH_TTL_MS) serving stale 12:00:00 cache
      // must NOT prematurely clear timed_out!
      nowMs = Date.parse("2026-12-15T12:00:20Z");
      const stalePreview = await buildRouterPreview({
        paseo: fakePaseo as never,
        config,
        usageCache: cache,
        decisionLog: new DecisionLogStore(join(dir, "decisions.json")),
        accountLogin: fakeLogin,
        refreshUsage: false,
        now: () => nowMs,
      });
      expect(stalePreview.providerProfiles[0]?.lifecycleState).toBe("authenticated_refresh_degraded");
      expect(latestRefresh).toBe("timed_out");

      // Step 3: Forced fresh refresh at 12:06 verifies authenticated account + 88% headroom → clears degraded state!
      const freshPreview = await buildRouterPreview({
        paseo: fakePaseo as never,
        config,
        usageCache: cache,
        decisionLog: new DecisionLogStore(join(dir, "decisions.json")),
        accountLogin: fakeLogin,
        refreshUsage: true,
        now: () => nowMs,
      });
      expect(freshPreview.providerProfiles[0]?.lifecycleState).toBe("authenticated_ready");
      expect(latestRefresh).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
